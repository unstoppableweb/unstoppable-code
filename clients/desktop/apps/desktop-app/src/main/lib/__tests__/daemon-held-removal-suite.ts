import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import { markCanopyAnswer } from '@canopy/core-client/outcome';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import { lifecycleJournalSlotName } from '@canopy/core-runtime/node/w5/destructive-journal';
import {
  CANOPY_DAEMON_OWNER_PRINCIPAL_ID,
  CoreWorktreeRecoveryJournalWriteResultSchema,
  WORKTREE_RECOVERY_JOURNAL_GRANTS,
  type CoreWorktreeRecoveryJournalWriteParams,
  type CoreWorktreeRecoveryJournalWriteResult,
} from '@canopy/protocol/canopy-core';
import type * as DaemonJournalHost from '../../../../../core-daemon/src/w5-destructive-journal-host';
import type {
  TakenRemovalRecord,
  WorktreeRemovalSlot,
} from '../../../../../core-daemon/src/worktree-removal-slots';
import { destructiveJournalTransport } from '../../canopy-runtime/daemon-destructive-journal-client';
import {
  getDataDir,
  getW5DestructiveLifecycleDir,
  getWorkspaceDir,
} from '../paths';
import { readArchiveJournalOperations } from '../stranded-archive-journals';
import {
  assertNoDestructiveRecovery,
  assertWorktreeNotHeldByDaemon,
  canAdmitInterruptedArchive,
  canResumeInterruptedArchive,
  destructiveStep,
  inFlightDestructiveOperationIds,
  isDestructiveRecoveryOwnerless,
  readDestructiveRecovery,
  readInFlightWorktreeDestructiveOperations,
  reportDestructiveRecovery,
  withDestructiveLifecycle,
} from '../w5-destructive-recovery';

const WRITE = 'core.worktree.recovery.journal.write';
const WORKSPACE = 'held-project';
const WORKTREE = 'held-worktree';
const CREATED_AT = '2026-12-28T10:00:00.000Z';
const HELD = 'This worktree is being archived. Retry after archiving finishes.';

export function registerDaemonHeldRemovalSuite(): void {
  describe('CAN-9912 a worktree removal that core-daemon owns', () => {
    let journal: DaemonJournalHost.DaemonDestructiveJournal;
    let asks: jest.SpiedFunction<
      typeof destructiveJournalTransport.heldRemovals
    >;

    beforeEach(async () => {
      const host =
        await import('../../../../../core-daemon/src/w5-destructive-journal-host');
      await mkdir(getWorkspaceDir(WORKSPACE), { recursive: true });
      journal = host.createDaemonDestructiveJournal({ dataRoot: getDataDir() });
      const module = host.createDaemonDestructiveJournalModule({
        dataRoot: getDataDir(),
        journal,
      });
      const write = module.handlers.instructions[WRITE] as (
        params: CoreWorktreeRecoveryJournalWriteParams,
        context: CanopyHandlerContext,
      ) => Promise<unknown>;
      jest
        .spyOn(destructiveJournalTransport, 'write')
        .mockImplementation(
          async (params): Promise<CoreWorktreeRecoveryJournalWriteResult> => {
            try {
              return CoreWorktreeRecoveryJournalWriteResultSchema.parse(
                await write(params, {
                  requestId: randomUUID(),
                  caller: {
                    principalId: CANOPY_DAEMON_OWNER_PRINCIPAL_ID,
                    clientInstanceId: 'electron-main:owner',
                    authorityId: 'authority',
                    interfaceKind: 'desktop',
                    grants: [WORKTREE_RECOVERY_JOURNAL_GRANTS.write],
                  },
                  metadata: {},
                  signal: new AbortController().signal,
                  lease: { leaseId: 'lease-1' },
                }),
              );
            } catch (error) {
              if (!(error instanceof CanopyOperationError)) throw error;
              throw markCanopyAnswer(new CanopyClientError(error.payload));
            }
          },
        );
      asks = jest
        .spyOn(destructiveJournalTransport, 'heldRemovals')
        .mockImplementation((workspaceId) =>
          Promise.resolve(
            journal.slots
              .list(workspaceId)
              .map(({ operationId }) => operationId),
          ),
        );
    });
    afterEach(() => {
      journal.slots.close();
      jest.restoreAllMocks();
    });

    const older = (): void => {
      asks.mockResolvedValue([]);
    };
    const removal = async (): Promise<TakenRemovalRecord> => {
      const { dev, ino, birthtimeMs } = await lstat(getWorkspaceDir(WORKSPACE));
      return {
        version: 1,
        operationId: randomUUID(),
        operation: 'worktree-archive',
        trigger: 'auto-delete',
        workspaceId: WORKSPACE,
        worktreeId: WORKTREE,
        createdAt: CREATED_AT,
        directoryIdentity: `${dev}:${ino}:${birthtimeMs}`,
        state: 'active',
        steps: [{ phase: 'teardown-script', state: 'pending' }],
        ownedPaths: [],
      };
    };
    const saved = (): Promise<string> =>
      readFile(
        join(
          getW5DestructiveLifecycleDir(),
          lifecycleJournalSlotName(WORKSPACE, WORKTREE),
        ),
        'utf8',
      );
    const archive = (effect: () => Promise<void>): Promise<void> =>
      withDestructiveLifecycle(
        {
          operation: 'worktree-archive',
          workspaceId: WORKSPACE,
          worktreeId: WORKTREE,
          createdAt: CREATED_AT,
        },
        () => destructiveStep('live-state-teardown', effect),
      );
    const deleteProject = (effect: () => Promise<void>): Promise<void> =>
      withDestructiveLifecycle(
        { operation: 'workspace-delete', workspaceId: WORKSPACE },
        () => destructiveStep('canonical-index-removal', effect),
      );

    test('an older app neither resumes nor retries it, and changes nothing at start-up', async () => {
      older();
      const slot = await journal.slots.take(await removal());
      const before = await saved();
      const record = await readDestructiveRecovery(WORKSPACE, WORKTREE);
      if (!record) throw new Error('The held record is missing.');
      expect(canResumeInterruptedArchive(record)).toBe(false);
      await expect(
        canAdmitInterruptedArchive(record, {
          operation: 'worktree-archive',
          worktreeId: WORKTREE,
          createdAt: CREATED_AT,
        }),
      ).resolves.toBe(false);
      const effect = jest.fn(() => Promise.resolve());
      await expect(archive(effect)).rejects.toMatchObject({
        reason: 'recovery-required',
      });
      await expect(
        readInFlightWorktreeDestructiveOperations(
          WORKSPACE,
          'workspace-delete',
        ),
      ).rejects.toMatchObject({ reason: 'recovery-required' });
      await expect(deleteProject(effect)).rejects.toMatchObject({
        code: 'journal-unavailable',
      });
      expect(await reportDestructiveRecovery()).toHaveLength(1);
      expect(effect).not.toHaveBeenCalled();
      expect(await saved()).toBe(before);
      expect(await readdir(getW5DestructiveLifecycleDir())).toEqual([
        lifecycleJournalSlotName(WORKSPACE, WORKTREE),
      ]);
      await slot.release();
    });

    test('an older app that was already removing it stops before its first effect', async () => {
      older();
      const effect = jest.fn(() => Promise.resolve());
      let slot: WorktreeRemovalSlot | undefined;
      const record = await removal();
      await expect(
        withDestructiveLifecycle(
          {
            operation: 'worktree-archive',
            workspaceId: WORKSPACE,
            worktreeId: WORKTREE,
            createdAt: CREATED_AT,
          },
          async () => {
            slot = await journal.slots.take(record);
            await destructiveStep('live-state-teardown', effect);
          },
        ),
      ).rejects.toMatchObject({ code: 'journal-unavailable' });
      expect(effect).not.toHaveBeenCalled();
      expect(JSON.parse(await saved())).toMatchObject({
        operationId: record.operationId,
        state: 'active',
      });
      await slot?.release();
    });

    test('once core-daemon lets go, the app resumes it as it does today', async () => {
      older();
      const slot = await journal.slots.take(await removal());
      await slot.release();
      const record = await readDestructiveRecovery(WORKSPACE, WORKTREE);
      if (!record) throw new Error('The released record is missing.');
      expect(canResumeInterruptedArchive(record)).toBe(true);
      const effect = jest.fn(() => Promise.resolve());
      await archive(effect);
      expect(effect).toHaveBeenCalledTimes(1);
      expect(JSON.parse(await saved())).toMatchObject({
        state: 'completed',
        supersedesArchives: [record.operationId],
      });
    });

    test('an app that can ask treats it as being archived, not as crashed', async () => {
      const taken = await removal();
      const slot = await journal.slots.take(taken);
      const before = await saved();
      const record = await readDestructiveRecovery(WORKSPACE, WORKTREE);
      if (!record) throw new Error('The held record is missing.');
      expect(isDestructiveRecoveryOwnerless(record)).toBe(false);
      expect(inFlightDestructiveOperationIds()).toContain(taken.operationId);
      expect(
        canResumeInterruptedArchive({ ...record, steps: taken.steps }),
      ).toBe(false);
      for (const refused of [
        assertWorktreeNotHeldByDaemon(WORKSPACE, WORKTREE),
        assertNoDestructiveRecovery(WORKSPACE, WORKTREE),
      ])
        await expect(refused).rejects.toMatchObject({
          name: 'WorktreeArchiveRefusedError',
          reason: 'busy',
          message: HELD,
        });
      await expect(
        readInFlightWorktreeDestructiveOperations(
          WORKSPACE,
          'workspace-delete',
        ),
      ).resolves.toMatchObject([{ operationId: taken.operationId }]);
      expect(await reportDestructiveRecovery()).toMatchObject([
        { operationId: taken.operationId, state: 'active' },
      ]);
      expect(await saved()).toBe(before);

      await slot.release();
      const { operations } = await readArchiveJournalOperations(WORKSPACE);
      expect(inFlightDestructiveOperationIds().size).toBe(0);
      expect(operations).toHaveLength(1);
      expect(canResumeInterruptedArchive(operations[0].record)).toBe(true);
      await expect(
        assertWorktreeNotHeldByDaemon(WORKSPACE, WORKTREE),
      ).resolves.toBeUndefined();
    });

    test('an app that gets no answer still cannot resume it', async () => {
      asks.mockRejectedValue(new Error('The background service is away.'));
      const slot = await journal.slots.take(await removal());
      const effect = jest.fn(() => Promise.resolve());
      await expect(archive(effect)).rejects.toMatchObject({
        reason: 'recovery-required',
      });
      expect(effect).not.toHaveBeenCalled();
      await slot.release();
    });
  });
}
