import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CORE_WORKTREE_REPAIR_INSTRUCTION_DEFINITIONS,
  CoreWorktreeRepairResultSchema,
  type CoreWorktreeRepairParams,
  type CoreWorktreeRepairResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeInstructionGuard,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import { createW5KeyedOperationRunner } from '../keyed-operation';
import {
  W5CommitRefusedError,
  W5FileWriteRefusedError,
} from '../commit-log/errors';
import { W5RevisionConflictError } from '../commit-log-file-store';
import { setW5CommitOutcome, type W5CommitOptions } from '../commit-scope';
import type { W5RepositoryLock } from '../repository-locks';
import { w5RecordPathFor } from '../record-port/contract';
import {
  daemonPlacesRepairTargets,
  sameRepositoryPath,
  memberCheckoutRepairTargets,
  type MemberCheckoutRepairTarget,
} from '../../workspace/member-checkouts';
import { nodeWorkspaceRootFiles } from '../../workspace/root-files-node';
import {
  REGULAR_FILE_MAX_BYTES,
  RepairFileRefusedError,
} from '../../workspace/regular-file-io';
import {
  workspaceRootRepairManifest,
  type WorkspaceRootRepairPorts,
} from '../../workspace/root-files';
import { overlaySourceRepos } from '../../workspace/source-overlay';
import type { WorkspaceConfigNormalizer } from '../../workspace/workspace-config-normalizer';
import type { WorkspaceConfigFile } from '../../workspace/workspace-config-types';
import { CoreWorkspaceAddressRefusedError } from '../../workspace/metadata-wire-errors';
import {
  CoreLifecycleRefusedError,
  toCoreLifecycleWireError,
} from '../../workspace/source-composition-wire-errors';
import {
  createDaemonWorktreeLifecycleHost,
  type DaemonWorktreeLifecycleHostOptions,
  type DaemonWorktreeRow,
} from '../../worktree/daemon-lifecycle-host';
import type { WorktreeCreateTarget } from '../../worktree/create-orchestration';
import {
  isRetainedWorktreeCreation,
  repairWorktree,
  type WorktreeRepairCheckout,
  type WorktreeRepairRow,
} from '../../worktree/repair';
import { admitW5Workspace } from './branch-rename-module';
import {
  createW5DaemonMetadataBinding,
  W5_READ_ONLY_SCOPE_MESSAGE,
  W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID,
  type W5DaemonMetadataBinding,
  type W5DaemonMetadataBindingOptions,
} from './daemon-binding';
import { w5DaemonReceiptCaller } from './receipt-caller';
import type { W5WorktreeLifecycleRow } from './worktree-row-update';

/*
 * `core.worktree.repair` on the daemon's W5 host (CAN-10303): the desktop's
 * worktree repair, run by `repairWorktree` over the daemon's lifecycle host.
 * It serves the launching desktop's proven peer only. A keyed attempt is
 * admitted (read-only scope, the workspace once in the index, the row in a
 * readable list) and fenced before its key is used; the first effect is the
 * worktree's metadata directory. The checkouts' Git work runs as the caller,
 * each row decision is its own W5 commit, and the receipt rides a last one.
 * A checkout folder no configured member owns is refused at admission, since
 * the daemon's add places a member checkout by its configured id only;
 * Electron keeps such a repair, and one with no listed row, in process.
 * A row with a retained creation is refused at admission too, and again at
 * core's first row read, still before any effect (`completion-unrouted`):
 * completing a deferred create, with its ready
 * event, stays with Electron main's in-process repair until worktree
 * create's daemon lane (CAN-10304) takes it, so the daemon answers only
 * plain repairs.
 *
 * The keyed contract (main's route keeps the other half):
 * - Created: the caller names the key. It is reserved only once admission
 *   passes; an admission refusal is typed and reserves nothing.
 * - Freed (not started): a refusal before the first effect, or a call already
 *   cancelled or past its deadline when it reaches the first effect, releases
 *   the reservation, so the same key runs anew.
 * - Kept (started): from the first effect the call is marked dispatched, so a
 *   later cancel or deadline is an unknown outcome to the caller. It ends in
 *   a saved answer, or in recovery-required, which the key keeps answering.
 * - Unknown: a receipt-carrying commit that fails after its work, other than
 *   a W5 refusal, answers `unavailable` with `same_idempotency_key`; the key
 *   then replays the answer if it landed, or answers recovery-required.
 * - Overlap: the key while its attempt runs answers in-progress
 *   (`unavailable`, `same_idempotency_key`).
 * - Deadline: the dispatcher's signal or `metadata.deadlineAt`, whichever
 *   comes first; the signal's deadline timer may not have fired yet.
 */

/** The daemon-hosted worktree repair operation (CAN-10303). */
export const W5_HOSTED_WORKTREE_REPAIR_OPERATIONS: readonly string[] = [
  'core.worktree.repair',
];

const REPAIR = 'core.worktree.repair';

export interface W5HostedWorktreeRepairModuleOptions extends W5DaemonMetadataBindingOptions {
  /** The daemon's instruction guard, acquired once a new key is admitted. */
  readonly guard?: RuntimeInstructionGuard;
  /**
   * The lifecycle host's daemon reach; the row update, the receipts and the
   * root files are this module's.
   */
  readonly lifecycle: Omit<
    DaemonWorktreeLifecycleHostOptions,
    'updateRow' | 'getReceiptStore' | 'rootFiles'
  >;
  /** The workspace settings read, as the desktop normalizes `workspace.json`. */
  readonly normalizeWorkspaceConfig: WorkspaceConfigNormalizer['normalizeWorkspaceConfig'];
  /**
   * The source repository's reference checkout; its Git read runs with
   * the call's forwarded execution.
   */
  resolveReferenceRepoPath(
    sourceRepoPath: string,
    context: CanopyHandlerContext,
  ): Promise<string>;
  /** A directory's project config, `null` when absent; throws an invalid one. */
  readProjectConfig(dir: string): Promise<Record<string, unknown> | null>;
  writeProjectConfig(dir: string, file: Record<string, unknown>): Promise<void>;
  /** The brand's project config file name at `root` (CAN-9604). */
  configFileName(root: string): string;
  /** The host's platform, for instruction file aliases. */
  readonly platform: NodeJS.Platform;
  /**
   * Admits making the worktree's metadata directory through the worktree's
   * data fence: refused while its data is held for deletion, or, when the
   * directory is missing, once the worktree is gone. The returned release
   * runs once the directory is made.
   */
  admitDataDir(
    workspaceId: string,
    worktreeId: string,
    storageKey: string,
  ): Promise<() => void>;
  /** Makes the worktree's metadata directory for its storage key. */
  ensureDataDir(workspaceId: string, storageKey: string): Promise<void>;
  /** Whether a checkout folder exists, as the desktop reads one. */
  folderExists(path: string): Promise<boolean>;
  /** Whether `path` is a registered worktree of the target's repository. */
  checkoutRegistered(
    target: WorktreeCreateTarget,
    path: string,
    context: CanopyHandlerContext,
  ): Promise<boolean>;
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The source's member entries, as its validated project config lists them. */
function manifestReposOf(
  file: Record<string, unknown>,
): { id: string; url?: string }[] {
  const repos = Array.isArray(file.repos) ? file.repos : [];
  const entries: { id: string; url?: string }[] = [];
  for (const entry of repos) {
    if (!isRecord(entry) || typeof entry.id !== 'string') continue;
    entries.push({
      id: entry.id,
      ...(typeof entry.url === 'string' && { url: entry.url }),
    });
  }
  return entries;
}

/** A repository repair restores a checkout from. */
interface MemberRepository {
  readonly id: string;
  readonly name: string;
  readonly repoPath: string;
}

/** The row as the lifecycle decisions read it; unknown creation fields ride along. */
function daemonRowOf(row: W5WorktreeLifecycleRow): DaemonWorktreeRow {
  const setupPhase = text(row.setupPhase);
  const creation = isRecord(row.creation) ? row.creation : undefined;
  const operationId = text(creation?.operationId);
  const state = text(creation?.state);
  const phase = text(creation?.phase);
  return {
    uuid: row.uuid,
    createdAt: row.createdAt,
    branchName: row.branchName,
    ...(setupPhase !== undefined && { setupPhase }),
    ...(creation && {
      creation: {
        ...creation,
        ...(operationId !== undefined && { operationId }),
        ...(state !== undefined && { state }),
        ...(phase !== undefined && { phase }),
      },
    }),
  };
}

/** `row` with a decision's lifecycle fields; the row itself when unchanged. */
function withDaemonRow(
  row: W5WorktreeLifecycleRow,
  read: DaemonWorktreeRow,
  next: DaemonWorktreeRow,
): W5WorktreeLifecycleRow {
  if (next === read) return row;
  return { ...row, setupPhase: next.setupPhase, creation: next.creation };
}

type RepairRow = WorktreeRepairRow & {
  readonly includedRepoIds?: readonly string[];
  readonly storageKey?: string;
  readonly creation?: DaemonWorktreeRow['creation'];
};

function repairRowOf(row: W5WorktreeLifecycleRow): RepairRow {
  const read = daemonRowOf(row);
  return {
    ...read,
    ...(Array.isArray(row.includedRepoIds) && {
      includedRepoIds: row.includedRepoIds.filter(
        (id): id is string => typeof id === 'string',
      ),
    }),
    ...(typeof row.storageKey === 'string' && { storageKey: row.storageKey }),
  };
}

/**
 * A receipt-carrying commit that failed without a refusal may have landed:
 * unknown, so the caller resends under the same key to read its answer.
 */
const unknownCompletions = new WeakSet<object>();
function completionOutcomeUnknown(cause: unknown): CanopyOperationError {
  const error = new CanopyOperationError(
    {
      kind: 'unavailable',
      message:
        'The worktree repair may have completed. Check this worktree before trying again.',
      retry: { kind: 'same_idempotency_key' },
    },
    cause,
  );
  unknownCompletions.add(error);
  return error;
}

/** A failure the repair names, kept for the wire with its message. */
/** A promise with its settle functions, as `Promise.withResolvers` gives. */
function settleable(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
} {
  let resolve: () => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<void>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** `setTimeout` runs any delay above this after 1 ms; a longer wait re-arms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Runs `run` at wall-clock time `at` (milliseconds since the epoch), however
 * far away, re-arming past {@link MAX_TIMER_MS}; returns a cancel function.
 * Every timer this repair sets from a request's deadline goes through it
 * (core-platform's git-read runner has the monotonic twin, which core-runtime
 * does not import).
 */
function timerAt(at: number, run: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    const wait = at - Date.now();
    timer = setTimeout(
      () => (wait > MAX_TIMER_MS ? arm() : run()),
      Math.min(Math.max(0, wait), MAX_TIMER_MS),
    );
  };
  arm();
  return () => clearTimeout(timer);
}

/**
 * Waits for `previous` to settle, or rejects once `signal` aborts or
 * `deadlineAt` passes, whichever comes first.
 */
function waitForTurn(
  previous: Promise<void>,
  signal: AbortSignal,
  deadlineAt: string | undefined,
): Promise<void> {
  const deadline =
    deadlineAt === undefined ? Number.NaN : Date.parse(deadlineAt);
  const turn = settleable();
  const onAbort = (): void => turn.reject(new Error('Repair cancelled.'));
  const cancelTimer = Number.isFinite(deadline)
    ? timerAt(deadline, () => turn.reject(new Error('Repair deadline passed.')))
    : undefined;
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  void previous.then(() => turn.resolve());
  return turn.promise.finally(() => {
    cancelTimer?.();
    signal.removeEventListener('abort', onAbort);
  });
}

function repairFailure(error: unknown): unknown {
  if (
    error instanceof CoreLifecycleRefusedError ||
    error instanceof CoreWorkspaceAddressRefusedError ||
    (typeof error === 'object' &&
      error !== null &&
      unknownCompletions.has(error))
  )
    return error;
  const message =
    error instanceof CanopyOperationError
      ? error.payload.message
      : error instanceof Error
        ? error.message
        : undefined;
  return message === undefined
    ? error
    : new CoreLifecycleRefusedError('repair-failed', message, error);
}

/**
 * A row with a retained creation, refused before any effect: completing a
 * deferred create stays in Electron main's process until CAN-10304.
 */
function completionUnrouted(): CoreLifecycleRefusedError {
  return new CoreLifecycleRefusedError(
    'completion-unrouted',
    'This worktree completes its creation in the app.',
  );
}

async function admitRow(
  binding: W5DaemonMetadataBinding,
  workspaceId: string,
  worktreeId: string,
): Promise<W5WorktreeLifecycleRow> {
  let row: W5WorktreeLifecycleRow | undefined;
  try {
    // The whole list: the daemon's Git add refuses a list with rows it can't
    // read, so a repair that may add a checkout is refused before any effect.
    row = await binding.worktreeRows.read(workspaceId, worktreeId, {
      complete: true,
    });
  } catch (error) {
    throw new CoreLifecycleRefusedError(
      'worktrees-unavailable',
      "Couldn't read this project's worktrees. Try again.",
      error,
    );
  }
  if (row === undefined)
    throw new CoreLifecycleRefusedError(
      'not-found',
      `Worktree ${worktreeId} not found.`,
    );
  return row;
}

/** `core.worktree.repair` on the daemon's W5 host (CAN-10303). */
export function createW5HostedWorktreeRepairModule(
  options: W5HostedWorktreeRepairModuleOptions,
): RuntimeModule {
  const binding = createW5DaemonMetadataBinding(options);
  /*
   * One repair of a worktree at a time (CAN-10303 R14). Repairs under
   * different keys may name the same worktree, and its root files are read,
   * changed and written back, so each waits for the one before it, from its
   * row read to its receipt. A waiter that is cancelled or passes its
   * deadline leaves without starting; one after it still waits for the
   * repair that is running. Every exit releases the turn.
   *
   * Invariant: the map entry always points at the newest tail; only that
   * tail's settlement removes it, and a waiter leaving never shortens the chain.
   */
  const turns = new Map<string, Promise<void>>();
  const takeTurn = async (
    params: CoreWorktreeRepairParams,
    context: CanopyHandlerContext,
  ): Promise<() => void> => {
    const key = JSON.stringify([params.workspaceId, params.worktreeId]);
    const previous = turns.get(key) ?? Promise.resolve();
    const mine = settleable();
    const tail = previous.then(() => mine.promise);
    turns.set(key, tail);
    void tail.then(() => {
      if (turns.get(key) === tail) turns.delete(key);
    });
    const leave = (): void => mine.resolve();
    try {
      await waitForTurn(previous, context.signal, context.metadata.deadlineAt);
    } catch (error) {
      leave();
      throw error;
    }
    return leave;
  };
  /** The worktree list's lock, which every row decision takes. */
  const worktreeListLock = (workspaceId: string): W5RepositoryLock => ({
    kind: 'list',
    path: w5RecordPathFor(binding.root, { kind: 'worktrees', workspaceId }),
  });
  /**
   * A commit that carries the receipt (a completion's, or the last one). A
   * failure after its work, other than a W5 refusal, may have landed it: the
   * outcome is unknown, answered `unavailable` with `same_idempotency_key`.
   */
  const receiptCommit = async <T>(
    commitOptions: W5CommitOptions,
    work: () => Promise<T>,
  ): Promise<T> => {
    let decided = false;
    try {
      return await binding.store.withCommit(commitOptions, async () => {
        const value = await work();
        decided = true;
        return value;
      });
    } catch (error) {
      if (
        !decided ||
        error instanceof W5CommitRefusedError ||
        error instanceof W5FileWriteRefusedError ||
        error instanceof W5RevisionConflictError
      )
        throw error;
      throw completionOutcomeUnknown(error);
    }
  };
  /** The workspace's own settings; an unreadable file refuses the repair. */
  const readConfig = async (
    workspaceId: string,
  ): Promise<WorkspaceConfigFile> => {
    const detail = options.normalizeWorkspaceConfig(
      await binding.readManifest(workspaceId),
    );
    if (detail.authority === 'unreadable')
      throw new CoreLifecycleRefusedError(
        'configuration-unavailable',
        "Couldn't read this project's settings. Try again.",
      );
    return detail.config;
  };
  /**
   * The configured members and the repositories the workspace serves, as the
   * desktop's `readEffectiveWorkspaceConfig` overlays the source's project
   * config.
   */
  const members = async (
    workspaceId: string,
    context: CanopyHandlerContext,
  ): Promise<{
    readonly configured: WorkspaceConfigFile['repos'];
    readonly effective: readonly MemberRepository[];
  }> => {
    const config = await readConfig(workspaceId);
    if (config.type === 'single-repo' || !config.sourceRepoPath)
      return { configured: config.repos, effective: config.repos };
    const source = await options.readProjectConfig(
      await options.resolveReferenceRepoPath(config.sourceRepoPath, context),
    );
    if (
      source === null ||
      !Object.prototype.hasOwnProperty.call(source, 'repos')
    )
      return { configured: config.repos, effective: config.repos };
    return {
      configured: config.repos,
      effective: overlaySourceRepos(config, { repos: manifestReposOf(source) })
        .repos,
    };
  };
  const rootFiles = (
    target: WorktreeCreateTarget,
    context: CanopyHandlerContext,
  ): WorkspaceRootRepairPorts<Record<string, unknown>> => ({
    ...nodeWorkspaceRootFiles<Record<string, unknown>>(
      {
        configFileName: (root) => options.configFileName(root),
        readConfig: (root) => options.readProjectConfig(root),
        writeConfig: (root, manifest) =>
          options.writeProjectConfig(root, manifest),
      },
      options.platform,
    ),
    readSettings: async () => {
      const config = await readConfig(target.workspaceId);
      return {
        ...(config.sourceRepoPath !== undefined && {
          sourceRepoPath: config.sourceRepoPath,
        }),
        repairManifest: workspaceRootRepairManifest(config.repos),
      };
    },
    resolveReferenceRepoPath: (sourceRepoPath: string) =>
      options.resolveReferenceRepoPath(sourceRepoPath, context),
    readReferenceManifest: (referenceRepoPath: string) =>
      options.readProjectConfig(referenceRepoPath).catch(() => null),
  });
  /**
   * Best-effort (TOCTOU) admission check: a root `.gitignore` or project
   * config the root-file repair would refuse is refused before any effect;
   * that repair's own refusal stays the real guard.
   */
  const refuseUnrepairableRootFiles = async (
    params: CoreWorktreeRepairParams,
    context: CanopyHandlerContext,
  ): Promise<void> => {
    const root = await host
      .forCall(context)
      .locate({
        workspaceId: params.workspaceId,
        worktreeId: params.worktreeId,
      })
      .then(
        (at) => at.path,
        () => undefined,
      );
    if (root === undefined) return;
    for (const name of ['.gitignore', options.configFileName(root)]) {
      const entry = await stat(join(root, name)).catch(() => undefined);
      if (entry && (!entry.isFile() || entry.size > REGULAR_FILE_MAX_BYTES))
        throw new CoreLifecycleRefusedError(
          'repair-failed',
          new RepairFileRefusedError(
            name,
            entry.isFile() ? 'too-large' : 'not-regular',
          ).message,
        );
    }
  };
  const runKeyed = createW5KeyedOperationRunner({
    getReceiptStore: () =>
      options.getReceiptStore?.(binding.store) ?? binding.store,
  });
  const host = createDaemonWorktreeLifecycleHost({
    ...options.lifecycle,
    rootFiles,
    getReceiptStore: (store) => options.getReceiptStore?.(store) ?? store,
    updateRow: async (target, apply) => {
      const outcome = await binding.worktreeRows.update(
        target.workspaceId,
        target.worktreeId,
        REPAIR,
        (row) => {
          const read = daemonRowOf(row);
          const next = apply(read);
          return next === null ? null : withDaemonRow(row, read, next);
        },
      );
      return {
        found: outcome.found,
        row: outcome.row === null ? null : daemonRowOf(outcome.row),
      };
    },
  });
  const definition = CORE_WORKTREE_REPAIR_INSTRUCTION_DEFINITIONS[REPAIR];

  /**
   * The folders repair restores and the configured members, as `checkouts`
   * hands them to core; admission checks the daemon places each one.
   */
  const repairTargets = async (
    workspaceId: string,
    row: RepairRow | undefined,
    context: CanopyHandlerContext,
  ): Promise<{
    readonly configured: WorkspaceConfigFile['repos'];
    readonly targets: MemberCheckoutRepairTarget<MemberRepository>[];
  }> => {
    const served = await members(workspaceId, context);
    const included = row?.includedRepoIds;
    return {
      configured: served.configured,
      targets: memberCheckoutRepairTargets(
        served.configured,
        served.effective.filter(
          (repo) => included === undefined || included.includes(repo.id),
        ),
        row?.creation,
      ),
    };
  };

  /** A plain repair's wire answer: it completes no creation. */
  const resultOf = (
    params: CoreWorktreeRepairParams,
  ): CoreWorktreeRepairResult =>
    CoreWorktreeRepairResultSchema.parse({
      workspaceId: params.workspaceId,
      worktreeId: params.worktreeId,
      branchName: params.branchName,
    });

  /** Runs a plain repair; the caller saves the receipt in a last commit. */
  async function repair(
    params: CoreWorktreeRepairParams,
    context: CanopyHandlerContext,
    beforeEffects: () => void,
  ): Promise<CoreWorktreeRepairResult> {
    const { workspaceId, worktreeId } = params;
    const ports = host.forCall(context);
    const record = { workspaceId, worktreeId };
    // Each checkout's configured repository, by the target objects
    // `checkouts` hands core (as the desktop's binding keeps them).
    const repositories = new Map<WorktreeCreateTarget, string>();
    const repositoryOf = (target: WorktreeCreateTarget): string => {
      const repository = repositories.get(target);
      if (repository === undefined) throw new Error('Unknown repair checkout.');
      return repository;
    };
    const path = async (target: WorktreeCreateTarget): Promise<string> =>
      (await ports.locate(target)).path;
    // The add and the registration read find a checkout's repository by its
    // configured id, as the records hold it when Git runs; the desktop hands
    // Git the path it saved. So each is followed by a check that the id still
    // names the repository repair saved, else nothing is recorded (repair's
    // checkouts all fail before any provenance is written).
    const sameRepository = async <T>(
      target: WorktreeCreateTarget,
      value: T,
    ): Promise<T> => {
      const configured = (await readConfig(workspaceId)).repos.find(
        (repo) => repo.id === target.repoId,
      );
      if (
        typeof configured?.repoPath !== 'string' ||
        !sameRepositoryPath(configured.repoPath, repositoryOf(target))
      )
        throw new Error(
          `Repo "${target.repoId ?? ''}" changed its repository during the repair.`,
        );
      return value;
    };
    let lastRow: RepairRow | undefined;
    let firstRead = true;
    // Its outcome names a completed creation only, which admission refuses
    // (`completion-unrouted`), so the answer is the plain repair's.
    await repairWorktree<RepairRow, { blocking: boolean; message: string }>(
      {
        readRow: async () => {
          const row = await binding.worktreeRows.read(workspaceId, worktreeId);
          lastRow = row === undefined ? undefined : repairRowOf(row);
          // Core decides from its first read whether repair completes a
          // creation, before any effect: a row retained since admission is
          // refused there too, so main completes it in process.
          const decisive = firstRead;
          firstRead = false;
          if (decisive && lastRow && isRetainedWorktreeCreation(lastRow))
            throw completionUnrouted();
          return lastRow;
        },
        ensureDataDir: async () => {
          const storageKey = lastRow?.storageKey ?? worktreeId;
          // Before any effect: a worktree whose data was removed since core's
          // read is refused, so repair never makes its directory again.
          const release = await options
            .admitDataDir(workspaceId, worktreeId, storageKey)
            .catch((error: unknown) => {
              throw new CoreLifecycleRefusedError(
                'not-found',
                error instanceof CanopyOperationError
                  ? error.payload.message
                  : 'This worktree no longer exists.',
                error,
              );
            });
          try {
            beforeEffects();
            await options.ensureDataDir(workspaceId, storageKey);
          } finally {
            release();
          }
        },
        rootFiles: {
          repair: (target, restore) => ports.rootFiles.repair(target, restore),
        },
        // Placement was admitted before any effect; the settings may have
        // changed since, so what repair restores now is placed again.
        checkouts: async (row): Promise<WorktreeRepairCheckout[]> => {
          const { configured, targets } = await repairTargets(
            workspaceId,
            row,
            context,
          );
          if (!daemonPlacesRepairTargets(configured, targets))
            throw new Error(
              'A checkout folder of this worktree belongs to no configured repository.',
            );
          return targets.map(({ dirName, repo, members: memberFolders }) => {
            const target = { workspaceId, worktreeId, repoId: dirName };
            repositories.set(target, repo.repoPath);
            return {
              target,
              repoId: repo.id,
              name: repo.name,
              members: memberFolders.map((member) => {
                const memberTarget = {
                  workspaceId,
                  worktreeId,
                  repoId: member.dirName,
                };
                repositories.set(memberTarget, member.repo.repoPath);
                return { target: memberTarget, name: member.repo.name };
              }),
            };
          });
        },
        folders: {
          exists: async (target) => options.folderExists(await path(target)),
          isRegistered: async (target, checkout) =>
            sameRepository(
              checkout.target,
              await options.checkoutRegistered(
                checkout.target,
                await path(target),
                context,
              ),
            ),
        },
        dirs: { prepareParent: (target) => ports.dirs.prepareParent(target) },
        branchFacts: ports.branchFacts,
        git: {
          // Before too: an id already reassigned never reaches Git. Only a
          // reassignment during the worker's own resolve remains (Known limits).
          add: async (target, branch, mode) => {
            await sameRepository(target, undefined);
            return sameRepository(
              target,
              await ports.git.add(target, branch, mode),
            );
          },
        },
        decisions: {
          recordCheckoutRepository: async (checkout, createdAt) => {
            const outcome = await ports.decisions.applyRecoveryDecision(
              record,
              {
                kind: 'recovery.record-checkout-repository',
                createdAt,
                checkoutPath: await path(checkout.target),
                repositoryPath: repositoryOf(checkout.target),
              },
            );
            // The row was removed or replaced (another incarnation) during
            // the repair: no success is saved, so the key needs recovery
            // instead of replaying one (the desktop discards this status).
            if (outcome.status === 'not-found')
              throw new CoreLifecycleRefusedError(
                'not-found',
                'This worktree was removed or replaced during the repair.',
              );
          },
          // Admission refuses a retained creation (`completion-unrouted`), so
          // core never asks for its completion here.
          completeSourceRootRepair: () =>
            Promise.reject(
              new Error('A retained creation completes in Electron main.'),
            ),
        },
      },
      {
        workspaceId,
        worktreeId,
        branchName: params.branchName,
        ...(params.existingBranch !== undefined && {
          existingBranch: params.existingBranch,
        }),
        restoreClaudeMd: params.restoreClaudeMd ?? true,
        ...(params.trackedRepoBaseBranches !== undefined && {
          trackedRepoBaseBranches: params.trackedRepoBaseBranches,
        }),
      },
    ).catch((error: unknown) => {
      throw repairFailure(error);
    });
    return resultOf(params);
  }

  return defineRuntimeModule({
    name: REPAIR,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: { [REPAIR]: definition },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        [REPAIR]: async (
          params,
          context,
        ): Promise<CoreWorktreeRepairResult> => {
          const releases: (() => void)[] = [];
          try {
            return await runKeyed(
              {
                caller: w5DaemonReceiptCaller(
                  context.caller.principalId,
                  'desktop',
                ),
                operation: REPAIR,
                idempotencyKey: params._meta.idempotencyKey,
                parameters: {
                  workspaceId: params.workspaceId,
                  worktreeId: params.worktreeId,
                  branchName: params.branchName,
                  ...(params.existingBranch !== undefined && {
                    existingBranch: params.existingBranch,
                  }),
                  ...(params.restoreClaudeMd !== undefined && {
                    restoreClaudeMd: params.restoreClaudeMd,
                  }),
                  ...(params.trackedRepoBaseBranches !== undefined && {
                    trackedRepoBaseBranches: params.trackedRepoBaseBranches,
                  }),
                },
                admit: async () => {
                  if (
                    params.workspaceId ===
                    W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID
                  )
                    throw new CoreLifecycleRefusedError(
                      'read-only-scope',
                      W5_READ_ONLY_SCOPE_MESSAGE,
                    );
                  await admitW5Workspace(binding, params.workspaceId);
                  const row = await admitRow(
                    binding,
                    params.workspaceId,
                    params.worktreeId,
                  );
                  // Completing a deferred create stays in Electron main's
                  // process (CAN-10304); refused before any effect, so main
                  // runs it there.
                  if (isRetainedWorktreeCreation(repairRowOf(row)))
                    throw completionUnrouted();
                  // The daemon's add places a member checkout by its
                  // configured id only: a folder no configured member owns
                  // is refused before any effect, never after root files.
                  const { configured, targets } = await repairTargets(
                    params.workspaceId,
                    repairRowOf(row),
                    context,
                  ).catch((error: unknown) => {
                    if (error instanceof CoreLifecycleRefusedError) throw error;
                    throw new CoreLifecycleRefusedError(
                      'configuration-unavailable',
                      "Couldn't read this project's settings. Try again.",
                      error,
                    );
                  });
                  if (!daemonPlacesRepairTargets(configured, targets))
                    throw new CoreLifecycleRefusedError(
                      'repair-failed',
                      'A checkout folder of this worktree belongs to no configured repository.',
                    );
                  await refuseUnrepairableRootFiles(params, context);
                  const release = await options.guard?.(
                    REPAIR,
                    params,
                    context,
                  );
                  if (release) releases.push(release);
                },
                isPreEffectRefusal: (error) =>
                  error instanceof CoreLifecycleRefusedError ||
                  error instanceof CoreWorkspaceAddressRefusedError,
              },
              (value) => CoreWorktreeRepairResultSchema.parse(value),
              async (commitOptions, attempt) => {
                const stopped = (): Error =>
                  attempt.validationError(
                    new Error(
                      'The worktree repair was stopped before it began.',
                    ),
                  );
                const leave = await takeTurn(params, context).catch(() => {
                  throw stopped();
                });
                try {
                  const result = await repair(params, context, () => {
                    // A call already answered (cancelled or past its
                    // deadline) starts nothing; once started, its answer is
                    // an unknown outcome, never a definite failure. The
                    // deadline is read too: its timer may not have fired.
                    const { deadlineAt } = context.metadata;
                    if (
                      context.signal.aborted ||
                      (deadlineAt !== undefined &&
                        Date.parse(deadlineAt) <= Date.now())
                    )
                      throw stopped();
                    context.markDispatched?.();
                    attempt.beforeEffects();
                  });
                  // Every decision committed on its own; the receipt rides last.
                  return await receiptCommit(
                    {
                      ...commitOptions,
                      locks: [worktreeListLock(params.workspaceId)],
                    },
                    () => {
                      setW5CommitOutcome(result);
                      return Promise.resolve(result);
                    },
                  );
                } finally {
                  leave();
                }
              },
            );
          } catch (error) {
            throw toCoreLifecycleWireError(definition, REPAIR, error);
          } finally {
            for (const release of releases) release();
          }
        },
      },
      streams: {},
    },
  });
}
