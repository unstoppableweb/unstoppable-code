import { randomUUID } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import {
  buildCodeReviewScopeKey,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import { z } from 'zod';
import { inProcessPlanWriteRoute } from '../../__tests__/helpers/in-process-plan-writes';
import * as ledgerRoute from '../../ledger/daemon-ledger-lifecycle-route';
import { purgeExpiredArchivedContainersForWorkspace } from '../archived-container-retention';
import { restoreArchivedContainer } from '../archived-container-restore';
import * as archivedContainers from '../archived-containers';
import * as planWriteRoute from '../daemon-plan-write-route';
import {
  getArchivedContainerDir,
  getArchivedContainerExecutionsDir,
  getCodeReviewRegistryFilePath,
  getPlanExploreChatTabsFilePath,
  getPlanExploreRegistryFilePath,
  getWorkspaceWorktreesFilePath,
  getWorktreeAttachmentsDir,
} from '../paths';
import { removePlanExploreChatsForWorktree } from '../plan-explore-cleanup';
import { createTrackedPlan, listTrackedPlans } from '../plan-persistence';
import { removePlanAndReviewChatsOfProject } from '../project-worktree-chats';
import { resolveTrackedPlansFilePath } from '../resolve-worktree';
import * as workspacePersistence from '../workspace-persistence';
import {
  readWorkspaceWorktrees,
  updateWorkspaceWorktrees,
} from '../workspace-persistence';
import { describeWorktreeDiscard, discardWorktree } from '../worktree-discard';
import { archiveSingleRepoWorktree } from '../worktree-service';
import type { Scope } from './archive-restore-daemon-chats-suite';

const TIMEOUT_MS = 120_000;
const DAY_MS = 24 * 60 * 60 * 1_000;
const REVIEW_CHAT = 'old-review';
const PLAN_CHAT = 'old-plan';
const PLAN_ID = 'plan-1';
const UNLISTED_PLAN = 'plan-2';
const DAMAGED_RUN = 'damaged-run';

export interface OldChatsContext {
  readonly root: () => string;
  readonly repositoryPath: () => string;
  readonly directoryOf: (scope: Scope) => string;
  readonly addChat: (scope: Scope, chatId: string) => Promise<unknown>;
  readonly createWorktree: () => Promise<Scope>;
  readonly archiveWorktree: (scope: Scope) => Promise<void>;
}

interface OldChat {
  readonly owner: string | null;
  readonly saved: boolean;
}

export interface OldChats {
  readonly review: OldChat;
  readonly plan: OldChat;
}

export const keptBy = (worktreeId: string): OldChats => ({
  review: { owner: worktreeId, saved: true },
  plan: { owner: worktreeId, saved: true },
});

export const GONE: OldChats = {
  review: { owner: null, saved: false },
  plan: { owner: null, saved: false },
};

type Kind = keyof OldChats;

interface OldChatKind {
  readonly registry: () => string;
  readonly chatId: string;
  readonly scopeOf: (scope: Scope) => Scope;
}

const registrySchema = z.object({
  targets: z.record(
    z.string(),
    z.object({ projectId: z.string(), worktreeId: z.string() }),
  ),
});

interface Registry {
  readonly targets: Record<string, Scope | undefined>;
}

interface OldChatsHelpers {
  readonly archivedWithOldChats: (
    beforeArchive?: (scope: Scope) => Promise<void>,
  ) => Promise<Scope>;
  readonly addOldChats: (scope: Scope) => Promise<void>;
  readonly oldChats: () => Promise<OldChats>;
  readonly leaveDamagedRun: (scope: Scope) => Promise<void>;
  readonly restoredInPart: (scope: Scope) => Promise<void>;
  readonly stoppedBeforeMark: (scope: Scope) => Promise<void>;
  readonly archiveIds: (scope: Scope) => Promise<string[]>;
}

async function registryOf(filePath: string): Promise<Registry> {
  const raw = await readFile(filePath, 'utf8').catch(() => '{"targets":{}}');
  return registrySchema.parse(JSON.parse(raw));
}

async function holds(directory: string, text: string): Promise<boolean> {
  const entries = await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  }).catch(() => []);
  for (const entry of entries)
    if (
      entry.isFile() &&
      (await readFile(path.join(entry.parentPath, entry.name))).includes(text)
    )
      return true;
  return false;
}

export function oldChatsOf(context: OldChatsContext): OldChatsHelpers {
  const kinds: Record<Kind, OldChatKind> = {
    review: {
      registry: getCodeReviewRegistryFilePath,
      chatId: REVIEW_CHAT,
      scopeOf: ({ projectId, worktreeId }: Scope): Scope => ({
        projectId: CODE_REVIEW_CHAT_PROJECT_ID,
        worktreeId: buildCodeReviewScopeKey(projectId, worktreeId),
      }),
    },
    plan: {
      registry: getPlanExploreRegistryFilePath,
      chatId: PLAN_CHAT,
      scopeOf: (): Scope => ({
        projectId: PLAN_EXPLORE_CHAT_PROJECT_ID,
        worktreeId: PLAN_ID,
      }),
    },
  };
  const stored = {
    review: { id: '', folder: '' },
    plan: { id: '', folder: '' },
  };

  async function addOldChats(scope: Scope): Promise<void> {
    for (const kind of ['review', 'plan'] as const) {
      const { registry, chatId, scopeOf } = kinds[kind];
      const chatScope = scopeOf(scope);
      const id = chatScope.worktreeId;
      await mkdir(path.dirname(registry()), { recursive: true });
      await writeFile(
        registry(),
        JSON.stringify({ version: 1, targets: { [id]: scope } }),
      );
      const folder = context.directoryOf(chatScope);
      await mkdir(folder, { recursive: true });
      await context.addChat(chatScope, chatId);
      stored[kind] = { id, folder };
    }
    expect(await oldChats()).toEqual(keptBy(scope.worktreeId));
  }

  async function oldChat(kind: Kind): Promise<OldChat> {
    const { targets } = await registryOf(kinds[kind].registry());
    const { id, folder } = stored[kind];
    return {
      owner: targets[id]?.worktreeId ?? null,
      saved: await holds(folder, `said in ${kinds[kind].chatId}`),
    };
  }

  const oldChats = async (): Promise<OldChats> => ({
    review: await oldChat('review'),
    plan: await oldChat('plan'),
  });

  async function archivedWithOldChats(
    beforeArchive?: (scope: Scope) => Promise<void>,
  ): Promise<Scope> {
    const scope = await context.createWorktree();
    await addOldChats(scope);
    await beforeArchive?.(scope);
    await context.archiveWorktree(scope);
    expect(await readWorkspaceWorktrees(scope.projectId)).toEqual([]);
    expect(await oldChats()).toEqual(keptBy(scope.worktreeId));
    return scope;
  }

  async function leaveDamagedRun({
    projectId,
    worktreeId,
  }: Scope): Promise<void> {
    const runs = getArchivedContainerExecutionsDir(projectId, worktreeId);
    await mkdir(runs, { recursive: true });
    await writeFile(path.join(runs, `${DAMAGED_RUN}.json`), '{');
  }

  async function restoredInPart(scope: Scope): Promise<void> {
    const { projectId, worktreeId } = scope;
    await leaveDamagedRun(scope);
    const { restoredWorktreeId, warnings } = await restoreArchivedContainer(
      projectId,
      worktreeId,
    );
    await settleDetachedWork();
    expect(restoredWorktreeId).toBe(worktreeId);
    expect(warnings.join('\n')).toContain(
      `Workflow executions failed to restore: ${DAMAGED_RUN}`,
    );
    const manifest = await archivedContainers.readArchivedContainerManifest(
      projectId,
      worktreeId,
    );
    expect(manifest.restoredTo?.id).toBe(worktreeId);
    expect(await oldChats()).toEqual(keptBy(worktreeId));
  }

  async function stoppedBeforeMark(scope: Scope): Promise<void> {
    const archive = getArchivedContainerDir(scope.projectId, scope.worktreeId);
    const atStop = path.join(context.root(), 'archive-at-stop');
    const commitArchive = archivedContainers.commitArchivedContainer;
    let stopped = false;
    const commit = jest
      .spyOn(archivedContainers, 'commitArchivedContainer')
      .mockImplementation(async (manifest, operation) => {
        if (manifest.restoredTo && !stopped) {
          stopped = true;
          await cp(archive, atStop, { recursive: true });
        }
        return commitArchive(manifest, operation);
      });
    await restoredInPart(scope);
    commit.mockRestore();
    await archivedContainers.withArchivedContainerOperationLock(
      scope.projectId,
      scope.worktreeId,
      async () => {
        await rm(archive, { recursive: true });
        await cp(atStop, archive, { recursive: true });
      },
    );
    const manifest = await archivedContainers.readArchivedContainerManifest(
      scope.projectId,
      scope.worktreeId,
    );
    expect(manifest.restoredTo).toBeUndefined();
  }

  return {
    archivedWithOldChats,
    addOldChats,
    oldChats,
    leaveDamagedRun,
    restoredInPart,
    stoppedBeforeMark,
    archiveIds: async ({ projectId }) =>
      (await archivedContainers.listArchivedContainerManifests(projectId)).map(
        ({ id }) => id,
      ),
  };
}

export function registerArchiveDeleteLiveWorktreeSuite(
  context: OldChatsContext,
): void {
  describe('the review and plan chats of a worktree that has the ID of a deleted archive', () => {
    const {
      archivedWithOldChats,
      addOldChats,
      oldChats,
      restoredInPart,
      stoppedBeforeMark,
      archiveIds,
    } = oldChatsOf(context);

    beforeEach(() => {
      jest
        .spyOn(ledgerRoute, 'recordLedgerIntentOnDaemon')
        .mockResolvedValue('not_needed');
    });

    type Removal = 'deleted for good' | 'expired';
    const removals: Record<Removal, (scope: Scope) => Promise<boolean>> = {
      'deleted for good': ({ projectId, worktreeId }) =>
        archivedContainers.purgeArchivedContainer(projectId, worktreeId, {
          operation: 'core.archive.container.delete',
        }),
      expired: async ({ projectId }) =>
        (await purgeExpiredArchivedContainersForWorkspace(
          projectId,
          Date.now() + 400 * DAY_MS,
        )) === 1,
    };
    const REMOVALS = ['deleted for good', 'expired'] as const;

    async function expectRemoved(
      removal: Removal,
      scope: Scope,
      chats: OldChats,
    ): Promise<void> {
      expect(await archiveIds(scope)).toEqual([scope.worktreeId]);
      const removed = await removals[removal](scope);
      await settleDetachedWork();
      expect({
        removed,
        archives: await archiveIds(scope),
        chats: await oldChats(),
      }).toEqual({ removed: true, archives: [], chats });
    }

    async function listUnderNewId({
      projectId,
      worktreeId,
    }: Scope): Promise<string> {
      const [row] = await readWorkspaceWorktrees(projectId);
      if (row?.uuid !== worktreeId) throw new Error('Expected the worktree');
      const uuid = randomUUID();
      await updateWorkspaceWorktrees(projectId, () => []);
      await updateWorkspaceWorktrees(projectId, () => [
        { ...row, uuid, storageKey: worktreeId, replica: undefined },
      ]);
      return uuid;
    }

    it.each(REMOVALS)(
      'stay when an archive is %s whose restore left a workflow run behind',
      async (removal) => {
        const scope = await archivedWithOldChats();
        await restoredInPart(scope);
        await expectRemoved(removal, scope, keptBy(scope.worktreeId));
        const rows = await readWorkspaceWorktrees(scope.projectId);
        expect(rows.map(({ uuid }) => uuid)).toEqual([scope.worktreeId]);
      },
      TIMEOUT_MS,
    );

    it.each(REMOVALS)(
      'stay when an archive is %s that has no restored mark, because the app stopped before it',
      async (removal) => {
        const scope = await archivedWithOldChats();
        await stoppedBeforeMark(scope);
        await expectRemoved(removal, scope, keptBy(scope.worktreeId));
        const rows = await readWorkspaceWorktrees(scope.projectId);
        expect(rows.map(({ uuid }) => uuid)).toEqual([scope.worktreeId]);
      },
      TIMEOUT_MS,
    );

    it(
      'stay when the worktree has that ID as its older name',
      async () => {
        const scope = await archivedWithOldChats();
        await stoppedBeforeMark(scope);
        const uuid = await listUnderNewId(scope);
        await expectRemoved(
          'deleted for good',
          scope,
          keptBy(scope.worktreeId),
        );
        const rows = await readWorkspaceWorktrees(scope.projectId);
        expect(rows.map((row) => row.uuid)).toEqual([uuid]);
      },
      TIMEOUT_MS,
    );

    it.each([
      ['the list of worktrees', '{'],
      ['one row of it', '{"version":2,"worktrees":[{}]}'],
    ])(
      'stay when %s cannot be read',
      async (_, damaged) => {
        const scope = await archivedWithOldChats();
        await stoppedBeforeMark(scope);
        const list = getWorkspaceWorktreesFilePath(scope.projectId);
        const whole = await readFile(list);
        await writeFile(list, damaged);
        try {
          await expectRemoved(
            'deleted for good',
            scope,
            keptBy(scope.worktreeId),
          );
        } finally {
          await writeFile(list, whole);
        }
      },
      TIMEOUT_MS,
    );

    it.each(REMOVALS)(
      'go with an archive that is %s when no worktree has its ID',
      async (removal) => {
        const scope = await archivedWithOldChats();
        await expectRemoved(removal, scope, GONE);
      },
      TIMEOUT_MS,
    );

    it.each(['a listed worktree', 'an archive'])(
      'go when a person discards %s whose repository is gone',
      async (what) => {
        const listed = what === 'a listed worktree';
        const scope = listed
          ? await context.createWorktree()
          : await archivedWithOldChats();
        if (listed) await addOldChats(scope);
        await rm(context.repositoryPath(), { recursive: true });
        const target = {
          workspaceId: scope.projectId,
          worktreeId: scope.worktreeId,
          retainedArchives: true,
        };
        const described = await describeWorktreeDiscard(
          target.workspaceId,
          target.worktreeId,
          { retainedArchives: true },
        );
        expect(described.status).toBe('discardable');
        const result = await discardWorktree({
          ...target,
          confirmation: described.confirmation,
          source: 'desktop-ui',
        });
        await settleDetachedWork();
        expect({
          status: result.status,
          worktrees: await readWorkspaceWorktrees(scope.projectId),
          archives: await archiveIds(scope),
          chats: await oldChats(),
        }).toEqual({
          status: 'discarded',
          worktrees: [],
          archives: [],
          chats: GONE,
        });
      },
      TIMEOUT_MS,
    );
  });

  describe('the plan chats of an archive that is restored under another ID', () => {
    const {
      archivedWithOldChats,
      oldChats,
      leaveDamagedRun,
      stoppedBeforeMark,
      archiveIds,
    } = oldChatsOf(context);
    const REMOVED = { owner: null, saved: false };
    type First = 'in use' | 'gone';

    beforeEach(() => {
      jest
        .spyOn(ledgerRoute, 'recordLedgerIntentOnDaemon')
        .mockResolvedValue('not_needed');
      const plans = inProcessPlanWriteRoute();
      jest
        .spyOn(planWriteRoute, 'createPlanOnDaemon')
        .mockImplementation(plans.createPlanOnDaemon);
      jest
        .spyOn(planWriteRoute, 'writePlanRecordOnDaemon')
        .mockImplementation(plans.writePlanRecordOnDaemon);
    });

    const planChat = async (): Promise<OldChat> => (await oldChats()).plan;
    const ownedBy = ({ worktreeId }: Scope): OldChat => ({
      owner: worktreeId,
      saved: true,
    });
    const listedIds = async ({ projectId }: Scope): Promise<string[]> =>
      (await readWorkspaceWorktrees(projectId)).map(({ uuid }) => uuid).sort();
    const idsOf = (...scopes: Scope[]): string[] =>
      scopes.map(({ worktreeId }) => worktreeId).sort();
    const archiveFolder = ({ projectId, worktreeId }: Scope): string =>
      getArchivedContainerDir(projectId, worktreeId);
    const savedArchive = (): string => path.join(context.root(), 'saved');

    const recordOwner = (owner: Scope): Promise<void> =>
      writeFile(
        getPlanExploreRegistryFilePath(),
        JSON.stringify({ version: 1, targets: { [PLAN_ID]: owner } }),
      );

    const dropRuns = ({ projectId, worktreeId }: Scope): Promise<void> =>
      rm(getArchivedContainerExecutionsDir(projectId, worktreeId), {
        recursive: true,
      });

    const swapArchive = (
      scope: Scope,
      swap: () => Promise<void>,
    ): Promise<void> =>
      archivedContainers.withArchivedContainerOperationLock(
        scope.projectId,
        scope.worktreeId,
        swap,
      );

    const putArchiveBack = (scope: Scope): Promise<void> =>
      swapArchive(scope, async () => {
        await rm(archiveFolder(scope), { recursive: true });
        await cp(savedArchive(), archiveFolder(scope), { recursive: true });
      });

    async function archiveWhoseWorktreeIs(first: First): Promise<Scope> {
      const scope = await archivedWithOldChats(async (worktree) => {
        for (const id of [PLAN_ID, UNLISTED_PLAN])
          await createTrackedPlan({
            ...worktree,
            id,
            source: 'claude',
            content: '# Plan',
          });
      });
      if (first === 'in use') {
        await stoppedBeforeMark(scope);
        return scope;
      }
      await leaveDamagedRun(scope);
      const leftover = getWorktreeAttachmentsDir(
        scope.projectId,
        scope.worktreeId,
      );
      await mkdir(leftover, { recursive: true });
      await writeFile(path.join(leftover, 'left.txt'), 'left');
      return scope;
    }

    async function restoredToAnother(
      scope: Scope,
    ): Promise<{ second: Scope; warnings: string }> {
      const { restoredWorktreeId, warnings } = await restoreArchivedContainer(
        scope.projectId,
        scope.worktreeId,
      );
      await settleDetachedWork();
      if (!restoredWorktreeId || restoredWorktreeId === scope.worktreeId)
        throw new Error('Expected a worktree with another ID');
      return {
        second: { projectId: scope.projectId, worktreeId: restoredWorktreeId },
        warnings: warnings.join('\n'),
      };
    }

    function whenMarked(run: () => Promise<void>): void {
      const commitArchive = archivedContainers.commitArchivedContainer;
      let marked = false;
      jest
        .spyOn(archivedContainers, 'commitArchivedContainer')
        .mockImplementation(async (manifest, operation) => {
          await commitArchive(manifest, operation);
          if (!manifest.restoredTo || marked) return;
          marked = true;
          await run();
        });
    }

    async function stoppedAfterMark(scope: Scope): Promise<Scope> {
      whenMarked(() =>
        cp(archiveFolder(scope), savedArchive(), { recursive: true }),
      );
      const { second } = await restoredToAnother(scope);
      await putArchiveBack(scope);
      await recordOwner(scope);
      const manifest = await archivedContainers.readArchivedContainerManifest(
        scope.projectId,
        scope.worktreeId,
      );
      expect(manifest.restoredTo?.id).toBe(second.worktreeId);
      expect(await planChat()).toEqual(ownedBy(scope));
      await dropRuns(scope);
      return second;
    }

    async function deleteWorktree({
      projectId,
      worktreeId,
    }: Scope): Promise<void> {
      await archiveSingleRepoWorktree({
        archiveTrigger: 'internal-rollback',
        workspaceId: projectId,
        worktreeId,
        retainAsArchivedContainer: false,
        deleteBranch: false,
      });
      await settleDetachedWork();
    }

    it.each(['once', 'twice'])(
      'stay with the worktree still in use when its archive is restored %s more and the copies are deleted',
      async (times) => {
        const first = await archiveWhoseWorktreeIs('in use');
        const copies: Scope[] = [];
        if (times === 'twice') {
          await swapArchive(first, () =>
            cp(archiveFolder(first), savedArchive(), { recursive: true }),
          );
          copies.push((await restoredToAnother(first)).second);
          expect(await oldChats()).toEqual(keptBy(first.worktreeId));
          await putArchiveBack(first);
        }
        await dropRuns(first);
        copies.push((await restoredToAnother(first)).second);
        expect({
          chats: await oldChats(),
          worktrees: await listedIds(first),
          archives: await archiveIds(first),
        }).toEqual({
          chats: keptBy(first.worktreeId),
          worktrees: idsOf(first, ...copies),
          archives: [],
        });
        for (const copy of copies) await deleteWorktree(copy);
        expect({
          chats: await oldChats(),
          worktrees: await listedIds(first),
        }).toEqual({
          chats: keptBy(first.worktreeId),
          worktrees: idsOf(first),
        });
        await deleteWorktree(first);
        expect(await oldChats()).toEqual(GONE);
      },
      TIMEOUT_MS,
    );

    it.each([
      ['left a workflow run behind', 'run'],
      ['stopped before it reached the plan chats', 'stop'],
    ])(
      'stay with the worktree still in use when a second restore that %s is finished later',
      async (_, interruption) => {
        const first = await archiveWhoseWorktreeIs('in use');
        let second: Scope;
        if (interruption === 'run') {
          ({ second } = await restoredToAnother(first));
          expect(await oldChats()).toEqual(keptBy(first.worktreeId));
          await dropRuns(first);
        } else second = await stoppedAfterMark(first);
        expect(await archiveIds(first)).toEqual(idsOf(first));
        expect((await restoredToAnother(first)).second).toEqual(second);
        expect({
          chats: await oldChats(),
          worktrees: await listedIds(first),
          archives: await archiveIds(first),
        }).toEqual({
          chats: keptBy(first.worktreeId),
          worktrees: idsOf(first, second),
          archives: [],
        });
      },
      TIMEOUT_MS,
    );

    it.each(['at once', 'after a stop'])(
      'go to the restored worktree %s when the old one is gone, and are deleted with it',
      async (when) => {
        const first = await archiveWhoseWorktreeIs('gone');
        if (when === 'at once') await dropRuns(first);
        else await stoppedAfterMark(first);
        const { second } = await restoredToAnother(first);
        expect({
          chat: await planChat(),
          worktrees: await listedIds(first),
          archives: await archiveIds(first),
        }).toEqual({
          chat: ownedBy(second),
          worktrees: idsOf(second),
          archives: [],
        });
        await deleteWorktree(second);
        expect(await planChat()).toEqual(REMOVED);
      },
      TIMEOUT_MS,
    );

    it.each([
      ['in use', 'a restore'],
      ['in use', 'the finish of a stopped restore'],
      ['gone', 'a restore'],
      ['gone', 'the finish of a stopped restore'],
    ] as const)(
      'wait with the archive while the list of worktrees cannot be read, and are settled by the next try (old worktree %s, %s)',
      async (state, step) => {
        const first = await archiveWhoseWorktreeIs(state);
        let unreadable = false;
        if (step === 'a restore') {
          await dropRuns(first);
          whenMarked(() => {
            unreadable = true;
            return Promise.resolve();
          });
        } else {
          await stoppedAfterMark(first);
          unreadable = true;
        }
        const read = workspacePersistence.readWorkspaceWorktreesDetailed;
        jest
          .spyOn(workspacePersistence, 'readWorkspaceWorktreesDetailed')
          .mockImplementation(async (...args) =>
            unreadable
              ? { worktrees: [], authority: 'unreadable' }
              : await read(...args),
          );
        const { second, warnings } = await restoredToAnother(first);
        expect({
          chat: await planChat(),
          archives: await archiveIds(first),
        }).toEqual({ chat: ownedBy(first), archives: idsOf(first) });
        expect(warnings).toContain('The plan chats of this archive');

        unreadable = false;
        const again = await restoredToAnother(first);
        expect(again).toEqual({ second, warnings: '' });
        expect({
          chat: await planChat(),
          archives: await archiveIds(first),
        }).toEqual({
          chat: ownedBy(state === 'in use' ? first : second),
          archives: [],
        });
      },
      TIMEOUT_MS,
    );

    it.each(['a second restore', 'the finish of a stopped one'])(
      'stay with the worktree still in use when %s is refused over a damaged list of worktrees',
      async (step) => {
        const first = await archiveWhoseWorktreeIs('in use');
        if (step === 'a second restore') await dropRuns(first);
        else await stoppedAfterMark(first);
        const list = getWorkspaceWorktreesFilePath(first.projectId);
        const whole = await readFile(list);
        await writeFile(list, '{');
        try {
          await expect(
            restoreArchivedContainer(first.projectId, first.worktreeId),
          ).rejects.toThrow();
          await settleDetachedWork();
        } finally {
          await writeFile(list, whole);
        }
        expect({
          chats: await oldChats(),
          archives: await archiveIds(first),
        }).toEqual({
          chats: keptBy(first.worktreeId),
          archives: idsOf(first),
        });
      },
      TIMEOUT_MS,
    );

    describe('when two worktrees have the same plan', () => {
      const unlistedChatIsSaved = (): Promise<boolean> =>
        readFile(getPlanExploreChatTabsFilePath(UNLISTED_PLAN)).then(
          () => true,
          () => false,
        );

      async function archiveWithUnlistedChat(): Promise<Scope> {
        const first = await archiveWhoseWorktreeIs('in use');
        await dropRuns(first);
        await writeFile(
          getPlanExploreChatTabsFilePath(UNLISTED_PLAN),
          JSON.stringify({ version: 1, tabs: [] }),
        );
        return first;
      }

      async function twoWithThePlans(): Promise<{
        first: Scope;
        second: Scope;
      }> {
        const first = await archiveWithUnlistedChat();
        const { second } = await restoredToAnother(first);
        expect(await listedIds(first)).toEqual(idsOf(first, second));
        for (const { projectId, worktreeId } of [first, second])
          expect(
            (await listTrackedPlans(projectId, worktreeId))
              .map(({ id }) => id)
              .sort(),
          ).toEqual([PLAN_ID, UNLISTED_PLAN]);
        expect(await unlistedChatIsSaved()).toBe(true);
        return { first, second };
      }

      it(
        'a chat with a recorded owner stays when the second worktree is deleted, and goes with the first',
        async () => {
          const { first, second } = await twoWithThePlans();
          await recordOwner(first);
          await deleteWorktree(second);
          expect({
            chat: await planChat(),
            worktrees: await listedIds(first),
          }).toEqual({ chat: ownedBy(first), worktrees: idsOf(first) });
          await deleteWorktree(first);
          expect(await planChat()).toEqual(REMOVED);
        },
        TIMEOUT_MS,
      );

      it(
        'an older chat that no list names stays when the second worktree is deleted, and goes with the first',
        async () => {
          const { first, second } = await twoWithThePlans();
          await deleteWorktree(second);
          expect({
            saved: await unlistedChatIsSaved(),
            worktrees: await listedIds(first),
          }).toEqual({ saved: true, worktrees: idsOf(first) });
          await deleteWorktree(first);
          expect(await unlistedChatIsSaved()).toBe(false);
        },
        TIMEOUT_MS,
      );

      it(
        'an older chat that no list names stays when a second restore fails and is taken back',
        async () => {
          const first = await archiveWithUnlistedChat();
          const commitArchive = archivedContainers.commitArchivedContainer;
          jest
            .spyOn(archivedContainers, 'commitArchivedContainer')
            .mockImplementation((manifest, operation) =>
              manifest.restoredTo
                ? Promise.reject(new Error('The restore failed'))
                : commitArchive(manifest, operation),
            );
          await expect(
            restoreArchivedContainer(first.projectId, first.worktreeId),
          ).rejects.toThrow('The restore failed');
          await settleDetachedWork();
          expect({
            saved: await unlistedChatIsSaved(),
            worktrees: await listedIds(first),
          }).toEqual({ saved: true, worktrees: idsOf(first) });
        },
        TIMEOUT_MS,
      );

      it(
        'an older chat that no list names stays for an archive with the plan, and goes with that archive',
        async () => {
          const { first, second } = await twoWithThePlans();
          await context.archiveWorktree(first);
          await deleteWorktree(second);
          expect({
            saved: await unlistedChatIsSaved(),
            worktrees: await listedIds(first),
            archives: await archiveIds(first),
          }).toEqual({ saved: true, worktrees: [], archives: idsOf(first) });
          await archivedContainers.purgeArchivedContainer(
            first.projectId,
            first.worktreeId,
            { operation: 'core.archive.container.delete' },
          );
          await settleDetachedWork();
          expect(await unlistedChatIsSaved()).toBe(false);
        },
        TIMEOUT_MS,
      );

      it.each([
        [
          'the list of worktrees',
          ({ projectId }: Scope): string =>
            getWorkspaceWorktreesFilePath(projectId),
        ],
        [
          'the plans of the first worktree',
          ({ projectId, worktreeId }: Scope): string =>
            resolveTrackedPlansFilePath(projectId, worktreeId),
        ],
      ])(
        'an older chat that no list names stays when the second worktree goes and %s cannot be read',
        async (_, fileOf) => {
          const { first, second } = await twoWithThePlans();
          const file = fileOf(first);
          const whole = await readFile(file);
          await writeFile(file, '{');
          try {
            await removePlanExploreChatsForWorktree(
              second.projectId,
              second.worktreeId,
              [UNLISTED_PLAN],
            );
          } finally {
            await writeFile(file, whole);
          }
          expect(await unlistedChatIsSaved()).toBe(true);
        },
        TIMEOUT_MS,
      );

      it(
        'both chats go when the whole project is deleted',
        async () => {
          const { first, second } = await twoWithThePlans();
          await removePlanAndReviewChatsOfProject(first.projectId, {
            live: idsOf(first, second),
            archived: [],
          });
          expect({
            chat: await planChat(),
            saved: await unlistedChatIsSaved(),
          }).toEqual({ chat: REMOVED, saved: false });
        },
        TIMEOUT_MS,
      );
    });
  });
}
