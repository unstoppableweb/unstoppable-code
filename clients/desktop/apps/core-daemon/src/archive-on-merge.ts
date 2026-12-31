import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { RuntimeModule } from '@canopy/core-runtime';
import type { AutomationStore } from '@canopy/core-runtime/node/automation/module';
import { scheduleTargets } from '@canopy/core-runtime/node/automation/workflow-schedule-facts';
import type {
  GitRepositoryReader,
  GitRepositoryWritePort,
} from '@canopy/core-runtime/node/git';
import type {
  PrPollerAdvancePorts,
  PrReadIdentity,
} from '@canopy/core-runtime/node/github';
import {
  isErrnoException,
  isRecord,
} from '@canopy/core-runtime/node/type-guards';
import {
  lifecycleJournalSlotName,
  readDestructiveJournal,
} from '@canopy/core-runtime/node/w5/destructive-journal';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { DESTRUCTIVE_JOURNAL_DIRECTORY } from '@canopy/core-runtime/node/w5/destructive-journal-store';
import {
  createW5RecordImageReaders,
  w5IndexImagePath,
  w5WorktreesImagePath,
} from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  worktreeCheckoutNameOfRow,
  worktreeSavedReferencesOfRow,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  createArchiveOnMergeArmer,
  type ArchiveOnMergePorts,
  type ArchiveOnMergeTarget,
} from '@canopy/core-runtime/node/work-entries/auto-delete-on-merge';
import {
  createCoreWorkEntryAutoDeleteModule,
  createWorkEntryAutoDeleteStore,
  type WorkEntryAutoDeleteStoreDeps,
} from '@canopy/core-runtime/node/work-entries/auto-delete-store';
import {
  readWorkspaceIndex,
  readWorktreeList,
  type WorkspaceWorktreeReadRow,
} from '@canopy/core-runtime/node/workspace/read-formats';
import { worktreeCheckoutPathOf } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { PreferencesData } from '@canopy/protocol/preferences';

const GIT_READ_TIMEOUT_MS = 30_000;
const SCHEDULE_READ_TIMEOUT_MS = 10_000;

export interface DaemonArchiveOnMergeOptions {
  readonly dataRoot: string;
  readonly readPreferences: () =>
    | Promise<{
        readonly preferences: Pick<PreferencesData, 'archiveOnMerge'>;
        readonly authority: 'ok' | 'absent' | 'unreadable';
      }>
    | undefined;
  readonly git: () =>
    | {
        readonly git: Pick<GitRepositoryReader, 'read'>;
        readonly writes: GitRepositoryWritePort;
      }
    | undefined;
  readonly automations: Pick<AutomationStore, 'get'>;
  readonly isSplitLocked: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<boolean>;
  readonly info: (message: string) => void;
  readonly warn: (message: string, error?: unknown) => void;
}

function unreadable(what: string): Error {
  return new Error(`The ${what} could not be read.`);
}

export function createDaemonArchiveOnMergePorts(
  options: DaemonArchiveOnMergeOptions,
): ArchiveOnMergePorts {
  const { dataRoot } = options;
  const root = join(dataRoot, 'workspaces');
  const manifests = createW5RecordImageReaders({
    root: () => root,
    store: { read: readNodeW5File },
  }).manifest();

  async function projectType(workspaceId: string): Promise<string | null> {
    const index = readWorkspaceIndex(
      await readNodeW5File(w5IndexImagePath(root)),
      () => undefined,
    );
    const entry = index.entries.find(({ id }) => id === workspaceId);
    if (entry) return entry.type;
    if (index.authority === 'unreadable' || index.authority === 'partial')
      throw unreadable('project list');
    return null;
  }

  async function readRow(
    workspaceId: string,
    worktreeId: string,
  ): Promise<WorkspaceWorktreeReadRow | null> {
    const list = readWorktreeList(
      await readNodeW5File(w5WorktreesImagePath(root, workspaceId)),
      workspaceId,
    );
    if (list.authority === 'absent') return null;
    if (list.authority === 'unreadable') throw unreadable('worktree list');
    const row = list.worktrees.find((entry) =>
      worktreeSavedReferencesOfRow(entry).includes(worktreeId),
    );
    if (!row && !list.complete) throw unreadable('worktree list');
    return row ?? null;
  }

  async function hasUnfinishedRemoval(
    target: ArchiveOnMergeTarget,
  ): Promise<boolean> {
    for (const reference of target.savedReferences) {
      const path = join(
        dataRoot,
        DESTRUCTIVE_JOURNAL_DIRECTORY,
        lifecycleJournalSlotName(target.workspaceId, reference),
      );
      let journal: Awaited<ReturnType<typeof readDestructiveJournal>>;
      try {
        journal = await readDestructiveJournal(path);
      } catch (error) {
        if (isErrnoException(error) && error.code === 'ENOENT') continue;
        throw error;
      }
      if (
        journal.workspaceId !== target.workspaceId ||
        journal.worktreeId !== reference ||
        journal.createdAt === undefined ||
        journal.createdAt === target.createdAt ||
        journal.state !== 'completed' ||
        journal.cleanupRequired === true
      )
        return true;
    }
    return false;
  }

  async function recurringSchedule(
    target: ArchiveOnMergeTarget,
  ): Promise<string | undefined> {
    const { state } = await options.automations.get(
      AbortSignal.timeout(SCHEDULE_READ_TIMEOUT_MS),
    );
    for (const activity of state?.activities ?? []) {
      if (
        !isRecord(activity) ||
        activity.enabled !== true ||
        !isRecord(activity.schedule) ||
        activity.schedule.kind !== 'cron'
      )
        continue;
      const name = typeof activity.name === 'string' ? activity.name : '';
      const id = typeof activity.id === 'string' ? activity.id : 'unknown';
      const { targets, understood } = scheduleTargets(activity.action);
      if (!understood)
        return `the scheduled workflow ${name && `“${name}” `}with ID ${id} runs repeatedly but could not be understood`;
      if (
        !targets.some(
          ({ projectId, worktreeId }) =>
            (projectId === undefined || projectId === target.workspaceId) &&
            target.savedReferences.includes(worktreeId),
        )
      )
        continue;
      return `the scheduled workflow “${name}” runs repeatedly in this worktree`;
    }
    return undefined;
  }

  return {
    readSetting: async () => {
      const read = await options.readPreferences();
      return read === undefined || read.authority === 'unreadable'
        ? null
        : read.preferences.archiveOnMerge;
    },
    readTarget: async (workspaceId, worktreeId) => {
      if (isBotProjectId(workspaceId)) return null;
      const type = await projectType(workspaceId);
      if (type === null || type === 'cowork') return null;
      const row = await readRow(workspaceId, worktreeId);
      if (!row) return null;
      const manifest = await manifests.read(workspaceId);
      if (manifest.authority !== 'ok') throw unreadable('project settings');
      return {
        workspaceId,
        targetId: row.uuid,
        savedReferences: worktreeSavedReferencesOfRow(row),
        branchName: row.branchName,
        createdAt: row.createdAt,
        singleRepo:
          type === 'single-repo' &&
          manifest.document.type !== 'multi-repo' &&
          manifest.document.type !== 'cowork',
        needsRepair:
          Boolean(row.healthIssue) ||
          Boolean(row.splitRecoveryRequired) ||
          row.setupPhase === 'git-pending',
        checkoutPath: worktreeCheckoutPathOf(
          dataRoot,
          workspaceId,
          manifest.document,
          worktreeCheckoutNameOfRow(row),
        ),
      };
    },
    heldReason: async (target) => {
      if (await hasUnfinishedRemoval(target))
        return 'the worktree has an unfinished removal or recovery operation';
      if (await options.isSplitLocked(target.workspaceId, target.targetId))
        return 'the worktree is locked by a split operation';
      return recurringSchedule(target);
    },
    checkoutState: async ({ checkoutPath }, mergedHead) => {
      try {
        await lstat(join(checkoutPath, '.git'));
      } catch (error) {
        return isErrnoException(error) &&
          (error.code === 'ENOENT' || error.code === 'ENOTDIR')
          ? 'mismatch'
          : 'unknown';
      }
      const host = options.git();
      if (!host) return 'unknown';
      try {
        const signal = AbortSignal.timeout(GIT_READ_TIMEOUT_MS);
        const head = await host.git.read(
          { kind: 'head-commit' },
          checkoutPath,
          {
            signal,
            environment: undefined,
          },
        );
        if (head.trim() !== mergedHead) return 'mismatch';
        const status = await host.writes.run(
          { kind: 'status' },
          checkoutPath,
          undefined,
          signal,
        );
        if (status.exitCode !== 0) return 'unknown';
        return status.stdout.trim().length === 0 ? 'match' : 'mismatch';
      } catch {
        return 'unknown';
      }
    },
    listTargets: async (workspaceId) => {
      const list = readWorktreeList(
        await readNodeW5File(w5WorktreesImagePath(root, workspaceId)),
        workspaceId,
      );
      return list.authority === 'ok' && list.complete
        ? list.worktrees.map(({ uuid, createdAt }) => ({
            targetId: uuid,
            createdAt,
          }))
        : null;
    },
    info: options.info,
    warn: options.warn,
  };
}

export interface DaemonWorkEntryAutoDelete {
  readonly module: RuntimeModule;
  readonly armArchiveOnMerge: PrPollerAdvancePorts<PrReadIdentity>['armArchiveOnMerge'];
}

export function createDaemonWorkEntryAutoDelete(options: {
  readonly store: WorkEntryAutoDeleteStoreDeps;
  readonly merge: DaemonArchiveOnMergeOptions;
}): DaemonWorkEntryAutoDelete {
  const store = createWorkEntryAutoDeleteStore(options.store);
  const armer = createArchiveOnMergeArmer({
    store,
    ports: createDaemonArchiveOnMergePorts(options.merge),
    ...(options.store.nowIso && { nowIso: options.store.nowIso }),
  });
  return {
    module: createCoreWorkEntryAutoDeleteModule({
      store,
      armer,
      touchLease: options.store.touchLease,
    }),
    armArchiveOnMerge: async ({
      workspaceId,
      worktreeId,
      state,
      mergedHead,
      mergedAt,
      stands,
    }) => {
      if (state !== 'merged' || mergedAt === null) return;
      await armer.arm(
        { workspaceId, worktreeId, mergedHead, mergedAt },
        {},
        stands,
      );
    },
  };
}
