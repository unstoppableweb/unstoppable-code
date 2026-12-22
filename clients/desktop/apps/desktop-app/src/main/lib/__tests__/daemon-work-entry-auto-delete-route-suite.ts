import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { CanopyClientError } from '@canopy/core-client';
import { connectCanopyClient } from '@canopy/core-client/node';
import { createCanopyDesktopPeerProof } from '@canopy/core-transport';
import {
  CanopyOperationError,
  createCanopyDispatcher,
} from '@canopy/core-runtime';
import {
  createCoreWorkEntryAutoDeleteModule,
  createWorkEntryAutoDeleteStore,
  type AutoDeleteResolveBranchResult,
  type WorkEntryAutoDeleteStore,
} from '@canopy/core-runtime/node/work-entries/auto-delete-store';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES,
  CORE_WORK_ENTRY_AUTO_DELETE_GRANTS,
  CORE_WORK_ENTRY_AUTO_DELETE_INSTRUCTION_DEFINITIONS,
  CORE_WORK_ENTRY_AUTO_DELETE_QUERY_DEFINITIONS,
  CoreClientLeaseSchema,
  WORK_ENTRY_AUTO_DELETE_MAX_HANDLED_MERGES,
  WorkEntryAutoDeleteArmSchema,
  type CoreWorkEntryAutoDeleteArm,
  type CoreWorkEntryAutoDeleteDisarmResult,
  type CoreWorkEntryAutoDeleteResolveBranchResult,
} from '@canopy/protocol/canopy-core';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  startCanopyDaemon,
  type RunningCanopyDaemon,
} from '../../../../../core-daemon/src/daemon';
import {
  DAEMON_WORK_ENTRY_AUTO_DELETE_PLATFORMS,
  setDaemonWorkEntryAutoDeleteSenderForTests,
  workEntryAutoDeleteSender,
  type DaemonWorkEntryAutoDeleteSender,
} from '../daemon-work-entry-auto-delete-route';
import {
  guardArmsFile,
  readArms,
  writeArms,
} from '../work-entry-auto-delete/store';
import {
  readArchiveOnMerge,
  writeArchiveOnMerge,
} from '../work-entry-auto-delete/archive-on-merge';
import {
  disarmWorkEntryAutoDeleteByUser,
  listWorkEntryAutoDeleteSnapshots,
  resolveWorkEntryAutoDeleteBranch,
  startWorkEntryAutoDeleteScheduler,
} from '../work-entry-auto-delete';
import { publishAutoDeleteActivity } from '../work-entry-auto-delete/activity';
import { registerWorkEntryAutoDeleteHandlers } from '../../ipc/work-entry-auto-delete';
import * as autoArchive from '../auto-archive';
import * as coworkWorkEntriesFile from '../cowork-work-entries-file';
import * as sidebarItems from '../sidebar-items';
import * as windowSend from '../window-send';
import { getAppAdvisorWatcherService } from '../../app-advisor/watchers';
import { getChatStateService } from '../../services/chat-state-service';
import { getAutomationsService } from '../../automations/service';
import { getResumeQueue } from '../../services/resume-queue-host';

const TEST_TIMEOUT_MS = 60_000;
const posix = process.platform === 'win32' ? describe.skip : describe;

const WORKSPACE_ID = 'proj-auto-delete';
const TARGET_ID = 'wt-alpha';
const CONFIRMATION_ID = randomUUID();
const MERGED_HEAD = 'a'.repeat(40);
const ISO_NOW = '2026-12-18T11:00:00.000Z';

type StoreArm = Awaited<
  ReturnType<WorkEntryAutoDeleteStore['list']>
>['arms'][number];
type StoreDisarmResult = Awaited<
  ReturnType<WorkEntryAutoDeleteStore['disarm']>
>;

function toWireArm(arm: StoreArm): CoreWorkEntryAutoDeleteArm {
  const {
    forceBranchPins: pins,
    branchConfirmation: confirm,
    unmergedBranches: unmerged,
    ...rest
  } = arm;
  return {
    ...rest,
    ...(pins && { forceBranchPins: pins.map((pin) => ({ ...pin })) }),
    ...(confirm && {
      branchConfirmation: confirm.map((pin) => ({ ...pin })),
    }),
    ...(unmerged && { unmergedBranches: [...unmerged] }),
  };
}

function toWireDisarm(
  result: StoreDisarmResult,
): CoreWorkEntryAutoDeleteDisarmResult {
  return {
    disarmed: result.disarmed,
    previousArm: result.previousArm && toWireArm(result.previousArm),
  };
}

function toWireResolveBranch(
  result: AutoDeleteResolveBranchResult,
): CoreWorkEntryAutoDeleteResolveBranchResult {
  switch (result.status) {
    case 'disarmed':
      return {
        status: 'disarmed',
        previousArm: result.previousArm && toWireArm(result.previousArm),
      };
    case 'resolved':
      return { status: 'resolved', arm: toWireArm(result.arm) };
    case 'confirmation-changed':
      return {
        status: 'confirmation-changed',
        legacyReset: result.legacyReset,
      };
    case 'noop':
      return { status: 'noop' };
  }
}

function sampleChatArm(
  overrides: Partial<
    Extract<CoreWorkEntryAutoDeleteArm, { armedBy: unknown }>
  > = {},
): Extract<CoreWorkEntryAutoDeleteArm, { armedBy: unknown }> {
  return {
    targetId: TARGET_ID,
    targetKind: 'worktree',
    mode: 'archive',
    teardown: 'error',
    unmergedLocalBranchDelete: 'ask',
    state: 'armed',
    armedAt: ISO_NOW,
    armedBy: { chatId: 'chat-root-1' },
    identity: {
      createdAt: ISO_NOW,
      branchName: 'feat/auto-delete',
      uuid: TARGET_ID,
    },
    ...overrides,
  };
}

function sampleMergeArm(
  overrides: Partial<
    Extract<CoreWorkEntryAutoDeleteArm, { mergedHead: string }>
  > = {},
): Extract<CoreWorkEntryAutoDeleteArm, { mergedHead: string }> {
  return {
    targetId: 'wt-merged',
    targetKind: 'worktree',
    mode: 'archive',
    teardown: 'error',
    unmergedLocalBranchDelete: 'ask',
    state: 'armed',
    armedAt: ISO_NOW,
    mergedHead: MERGED_HEAD,
    identity: {
      createdAt: ISO_NOW,
      branchName: 'feat/merged',
      uuid: 'wt-merged',
    },
    ...overrides,
  };
}

export function registerDaemonWorkEntryAutoDeleteRouteSuite(): void {
  describe('work entry auto-delete daemon route (CAN-9905)', () => {
    it('enables daemon routing on darwin, linux, and win32', () => {
      expect(DAEMON_WORK_ENTRY_AUTO_DELETE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    describe('core-runtime single-writer store, cancel-before-install, bot guard, and IPC routing', () => {
      let dataRoot: string;
      let originalDataDir: string | undefined;
      const spies: jest.SpyInstance[] = [];

      beforeEach(async () => {
        dataRoot = await realpath(
          await mkdtemp(join(tmpdir(), 'canopy-autodel-store-')),
        );
        originalDataDir = process.env.CANOPY_DATA_DIR;
        process.env.CANOPY_DATA_DIR = dataRoot;
      });

      afterEach(async () => {
        setDaemonWorkEntryAutoDeleteSenderForTests(undefined);
        for (const spy of spies.splice(0)) spy.mockRestore();
        if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = originalDataDir;
        await rm(dataRoot, { recursive: true, force: true, maxRetries: 5 });
      });

      function makeStoreSender(
        store: ReturnType<typeof createWorkEntryAutoDeleteStore>,
      ): DaemonWorkEntryAutoDeleteSender {
        const withAbort = async <T>(
          signal: AbortSignal | undefined,
          run: () => Promise<T>,
        ): Promise<T> => {
          signal?.throwIfAborted();
          try {
            return await run();
          } catch (error) {
            signal?.throwIfAborted();
            throw error;
          }
        };
        return {
          list: (workspaceId, opts) =>
            withAbort(opts?.signal, async () =>
              (
                await store.list(
                  {
                    workspaceId,
                    ...(opts?.checkBotStorage ? { checkBotStorage: true } : {}),
                  },
                  opts?.signal ? { signal: opts.signal } : {},
                )
              ).arms.map(toWireArm),
            ),
          replaceWorkspace: (workspaceId, arms, signal) =>
            withAbort(signal, async () =>
              (
                await store.set(
                  { mode: 'replace-workspace', workspaceId, arms: [...arms] },
                  signal ? { signal } : {},
                )
              ).arms.map(toWireArm),
            ),
          upsert: (workspaceId, targetId, arm, signal) =>
            withAbort(signal, async () =>
              (
                await store.set(
                  { mode: 'upsert', workspaceId, targetId, arm },
                  signal ? { signal } : {},
                )
              ).arms.map(toWireArm),
            ),
          disarm: (workspaceId, targetId, signal) =>
            withAbort(signal, async () =>
              toWireDisarm(
                await store.disarm(
                  { workspaceId, targetId },
                  signal ? { signal } : {},
                ),
              ),
            ),
          resolveBranch: (request, signal) =>
            withAbort(signal, async () =>
              toWireResolveBranch(
                await store.resolveBranch(request, signal ? { signal } : {}),
              ),
            ),
          getArchiveOnMerge: () => store.getArchiveOnMerge(),
          setArchiveOnMerge: (since, handled) =>
            store.setArchiveOnMerge(since, handled),
          recordMergeAndArm: (request) => store.recordMergeAndArm(request),
        };
      }

      function mountStore(
        guardBotStorage: (
          workspaceId: string,
          targets: readonly string[],
        ) => Promise<void> = () => Promise.resolve(),
      ): ReturnType<typeof createWorkEntryAutoDeleteStore> {
        const store = createWorkEntryAutoDeleteStore({
          dataRoot,
          platform: process.platform,
          guardBotStorage,
          warn: () => undefined,
        });
        setDaemonWorkEntryAutoDeleteSenderForTests(makeStoreSender(store));
        return store;
      }

      it('recordMergeAndArm installs the arm before its handled key, is idempotent by merge key, and keeps a chat arm', async () => {
        let failArchiveRename = true;
        const store = createWorkEntryAutoDeleteStore({
          dataRoot,
          platform: process.platform,
          guardBotStorage: () => Promise.resolve(),
          renameFile: async (from, to) => {
            if (failArchiveRename && to.endsWith('archive-on-merge.json'))
              throw new Error('EIO');
            await rename(from, to);
          },
          warn: () => undefined,
        });
        const arm = sampleMergeArm();
        const key = `${WORKSPACE_ID}/wt-merged/${ISO_NOW}/${MERGED_HEAD}`;
        const request = {
          workspaceId: WORKSPACE_ID,
          targetId: 'wt-merged',
          mergeKey: key,
          since: ISO_NOW,
          dropHandled: [],
          arm,
        };

        // The arm lands first; a failed handled-key write leaves the merge
        // unrecorded, never a recorded merge without its arm, and reports
        // outcomeUnknown because the arm already committed.
        await expect(store.recordMergeAndArm(request)).rejects.toMatchObject({
          payload: { kind: 'unavailable', code: CANOPY_OUTCOME_UNKNOWN_CODE },
        });
        expect((await store.list({ workspaceId: WORKSPACE_ID })).arms).toEqual([
          arm,
        ]);
        expect(await store.getArchiveOnMerge()).toBeNull();

        // The same request repeated records the key over the existing arm.
        failArchiveRename = false;
        expect(await store.recordMergeAndArm(request)).toEqual({
          status: 'recorded',
          armed: true,
        });
        expect(await store.getArchiveOnMerge()).toEqual({
          version: 1,
          since: ISO_NOW,
          handled: [key],
        });

        // After the key is recorded a repeat writes nothing, even once the
        // user has disarmed the target.
        expect(await store.recordMergeAndArm(request)).toEqual({
          status: 'already-handled',
          armed: true,
        });
        await store.disarm({
          workspaceId: WORKSPACE_ID,
          targetId: 'wt-merged',
        });
        expect(await store.recordMergeAndArm(request)).toEqual({
          status: 'already-handled',
          armed: false,
        });
        expect((await store.list({ workspaceId: WORKSPACE_ID })).arms).toEqual(
          [],
        );

        // A chat's own arm is kept; the merge is still recorded, and dropped
        // keys leave the handled list.
        const chatArm = sampleChatArm({ targetId: 'wt-chat' });
        await store.set({
          mode: 'upsert',
          workspaceId: WORKSPACE_ID,
          targetId: 'wt-chat',
          arm: chatArm,
        });
        const chatKey = `${WORKSPACE_ID}/wt-chat/${ISO_NOW}/${MERGED_HEAD}`;
        expect(
          await store.recordMergeAndArm({
            workspaceId: WORKSPACE_ID,
            targetId: 'wt-chat',
            mergeKey: chatKey,
            since: ISO_NOW,
            dropHandled: [key],
            arm: { ...arm, targetId: 'wt-chat' },
          }),
        ).toEqual({ status: 'recorded', armed: false });
        expect((await store.list({ workspaceId: WORKSPACE_ID })).arms).toEqual([
          chatArm,
        ]);
        expect((await store.getArchiveOnMerge())?.handled).toEqual([chatKey]);

        // A merge key naming another target or merged head is refused.
        await expect(
          store.recordMergeAndArm({
            ...request,
            mergeKey: `${WORKSPACE_ID}/wt-other/${ISO_NOW}/${MERGED_HEAD}`,
          }),
        ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
        await expect(
          store.recordMergeAndArm({
            ...request,
            mergeKey: `${WORKSPACE_ID}/wt-merged/${ISO_NOW}/${'b'.repeat(40)}`,
          }),
        ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });

        // A full handled list refuses before writing the arm.
        await store.setArchiveOnMerge(
          ISO_NOW,
          Array.from(
            { length: WORK_ENTRY_AUTO_DELETE_MAX_HANDLED_MERGES },
            (_, index) => `${WORKSPACE_ID}/wt-old/${ISO_NOW}/${index}`,
          ),
        );
        await expect(store.recordMergeAndArm(request)).rejects.toMatchObject({
          payload: {
            code: CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES.handledMergeLimit,
          },
        });
        expect((await store.list({ workspaceId: WORKSPACE_ID })).arms).toEqual([
          chatArm,
        ]);

        // #1: arm lands, both key writes fail, user disarms -> next refresh must not re-arm.
        await store.setArchiveOnMerge(ISO_NOW, []);
        const arm2 = sampleMergeArm({ targetId: 'wt-merged-2' });
        const req2 = {
          ...request,
          targetId: 'wt-merged-2',
          mergeKey: `${WORKSPACE_ID}/wt-merged-2/${ISO_NOW}/${MERGED_HEAD}`,
          arm: arm2,
        };
        failArchiveRename = true;
        // The first call installs the arm, so its key failure is
        // outcomeUnknown; the repeat finds the arm and writes none, so the raw
        // key failure surfaces.
        await expect(store.recordMergeAndArm(req2)).rejects.toMatchObject({
          payload: { kind: 'unavailable', code: CANOPY_OUTCOME_UNKNOWN_CODE },
        });
        await expect(store.recordMergeAndArm(req2)).rejects.toThrow('EIO');
        failArchiveRename = false;
        expect(
          await store.disarm({
            workspaceId: WORKSPACE_ID,
            targetId: 'wt-merged-2',
          }),
        ).toEqual({ disarmed: true, previousArm: arm2 });
        expect(await store.recordMergeAndArm(req2)).toEqual({
          status: 'already-handled',
          armed: false,
        });

        // #2: lease revocation via signal aborts archive-on-merge key write.
        const leaseController = new AbortController();
        let leaseRevoked = false;
        const leaseStore = createWorkEntryAutoDeleteStore({
          dataRoot: join(dataRoot, 'lease-test'),
          platform: process.platform,
          guardBotStorage: () => Promise.resolve(),
          renameFile: async (from, to) => {
            await rename(from, to);
            if (to.endsWith('work-entry-auto-delete.json')) leaseRevoked = true;
          },
          warn: () => undefined,
        });
        await expect(
          leaseStore.recordMergeAndArm(request, {
            signal: leaseController.signal,
            checkLease: () => {
              if (leaseRevoked) leaseController.abort();
            },
          }),
        ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
        expect(await leaseStore.getArchiveOnMerge()).toBeNull();
      });

      it('reports valid legacy v1 arms over the wire bounds in list and disarms them by target', async () => {
        const store = mountStore();
        const oversize = {
          ...sampleChatArm({ targetId: 'wt-legacy' }),
          forceBranchPins: Array.from({ length: 300 }, (_, index) => ({
            repoId: `repo-${index}`,
            branchName: 'main',
          })),
        };
        const diskPath = join(
          dataRoot,
          'workspaces',
          WORKSPACE_ID,
          'work-entry-auto-delete.json',
        );
        await mkdir(dirname(diskPath), { recursive: true });
        await writeFile(
          diskPath,
          JSON.stringify({ version: 1, arms: [oversize, sampleChatArm()] }),
        );

        // #3: default v1 list omits legacyOversize so strict v1 clients parse it cleanly.
        const strictV1List = z.strictObject({
          arms: z.array(WorkEntryAutoDeleteArmSchema),
        });
        const defaultList = await store.list({ workspaceId: WORKSPACE_ID });
        expect(strictV1List.safeParse(defaultList).success).toBe(true);
        expect(defaultList).toEqual({ arms: [sampleChatArm()] });
        expect(
          await store.list({
            workspaceId: WORKSPACE_ID,
            includeLegacyOversize: true,
          }),
        ).toEqual({
          arms: [sampleChatArm()],
          legacyOversize: { count: 1, targetIds: ['wt-legacy'] },
        });
        // An "Archive on merge" arm never replaces a chat's legacy arm.
        expect(
          await store.recordMergeAndArm({
            workspaceId: WORKSPACE_ID,
            targetId: 'wt-legacy',
            mergeKey: `${WORKSPACE_ID}/wt-legacy/${ISO_NOW}/${MERGED_HEAD}`,
            since: ISO_NOW,
            dropHandled: [],
            arm: sampleMergeArm({ targetId: 'wt-legacy' }),
          }),
        ).toEqual({ status: 'recorded', armed: false });
        // An unrelated mutation keeps the legacy arm on disk.
        await store.disarm({ workspaceId: WORKSPACE_ID, targetId: TARGET_ID });
        expect(
          (
            await store.list({
              workspaceId: WORKSPACE_ID,
              includeLegacyOversize: true,
            })
          ).legacyOversize,
        ).toEqual({ count: 1, targetIds: ['wt-legacy'] });

        // Minor (a): legacy-only user disarm returns true and broadcasts.
        const broadcasts: string[] = [];
        spies.push(
          jest
            .spyOn(sidebarItems, 'readAllSidebarItemsSnapshot')
            .mockResolvedValue({
              file: { version: 1, items: [] },
              indexedWorkspaceIds: [WORKSPACE_ID],
              indexedCoworkWorkspaceIds: [],
              authority: 'ok',
              indexAuthority: 'ok',
              workspaceReads: new Map(),
              storedFields: [],
            }),
          jest
            .spyOn(windowSend, 'sendToAllWindows')
            .mockImplementation((channel, payload) => {
              if (
                channel === IPC_CHANNELS.workEntryAutoDeleteChanged &&
                typeof payload === 'object' &&
                payload !== null
              )
                broadcasts.push(String(Reflect.get(payload, 'workspaceId')));
            }),
        );
        expect(
          await disarmWorkEntryAutoDeleteByUser({
            workspaceId: WORKSPACE_ID,
            targetId: 'wt-legacy',
          }),
        ).toBe(true);
        expect(broadcasts).toContain(WORKSPACE_ID);
        expect(await store.list({ workspaceId: WORKSPACE_ID })).toEqual({
          arms: [],
        });
        expect(JSON.parse(await readFile(diskPath, 'utf8')) as unknown).toEqual(
          {
            version: 1,
            arms: [],
          },
        );
      });

      it('persists arms under workspaces/ and app-workspaces/, honors cancel-before-install, and enforces custom Bot storage guards', async () => {
        const abortOnWrite = new AbortController();
        let shouldAbort = false;
        const customBotId = 'bot--01arz3ndektsv4rrffq69g5fav';
        let refuseBot = true;

        mountStore((workspaceId) => {
          if (workspaceId === customBotId && refuseBot)
            return Promise.reject(
              new Error('/private/secret/bot-folder: EACCES'),
            );
          if (shouldAbort) abortOnWrite.abort();
          return Promise.resolve();
        });

        // Aborted before atomic rename leaves nothing persisted.
        shouldAbort = true;
        await expect(
          writeArms(WORKSPACE_ID, [sampleChatArm()], abortOnWrite.signal),
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(await readArms(WORKSPACE_ID)).toEqual([]);

        // Clean write persists under workspaces/<id>/work-entry-auto-delete.json.
        shouldAbort = false;
        await writeArms(WORKSPACE_ID, [sampleChatArm(), sampleMergeArm()]);
        expect(await readArms(WORKSPACE_ID)).toEqual([
          sampleChatArm(),
          sampleMergeArm(),
        ]);
        const diskPath = join(
          dataRoot,
          'workspaces',
          WORKSPACE_ID,
          'work-entry-auto-delete.json',
        );
        expect(JSON.parse(await readFile(diskPath, 'utf8'))).toMatchObject({
          version: 1,
          arms: [{ targetId: TARGET_ID }, { targetId: 'wt-merged' }],
        });

        // Default Bot (`app-advisor`) persists under app-workspaces/app-advisor/.
        const botArm = sampleChatArm({
          targetId: 'entry-1',
          targetKind: 'work-entry',
        });
        await writeArms('app-advisor', [botArm]);
        const advisorPath = join(
          dataRoot,
          'app-workspaces',
          'app-advisor',
          'work-entry-auto-delete.json',
        );
        expect(JSON.parse(await readFile(advisorPath, 'utf8'))).toMatchObject({
          version: 1,
          arms: [{ targetId: 'entry-1' }],
        });

        // Custom Bot storage refusal fails closed with botStorageUnavailable
        // and never leaks raw native paths from unexpected guard errors.
        await expect(guardArmsFile(customBotId)).rejects.toMatchObject({
          payload: {
            kind: 'failed_precondition',
            code: CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES.botStorageUnavailable,
            message: 'Bot storage is unavailable.',
          },
        });
        await expect(writeArms(customBotId, [botArm])).rejects.toMatchObject({
          payload: {
            kind: 'failed_precondition',
            code: CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES.botStorageUnavailable,
            message: 'Bot storage is unavailable.',
          },
        });
        refuseBot = false;
        await expect(guardArmsFile(customBotId)).resolves.toBeUndefined();

        // Legacy v1 disk files with unknown extra fields stay readable.
        await writeFile(
          diskPath,
          `${JSON.stringify({
            version: 1,
            arms: [{ ...sampleChatArm(), legacyExtraField: 'keep-readable' }],
          })}\n`,
          'utf8',
        );
        expect(await readArms(WORKSPACE_ID)).toEqual([sampleChatArm()]);

        // Archive-on-merge persists under <dataRoot>/archive-on-merge.json,
        // tolerates unknown v1 fields, and restarts on malformed JSON.
        expect(await readArchiveOnMerge()).toBeUndefined();
        await writeArchiveOnMerge(ISO_NOW, [
          `${WORKSPACE_ID}/${TARGET_ID}/${ISO_NOW}/${MERGED_HEAD}`,
        ]);
        expect(await readArchiveOnMerge()).toEqual({
          version: 1,
          since: ISO_NOW,
          handled: [`${WORKSPACE_ID}/${TARGET_ID}/${ISO_NOW}/${MERGED_HEAD}`],
        });
        await writeFile(
          join(dataRoot, 'archive-on-merge.json'),
          `${JSON.stringify({
            version: 1,
            since: ISO_NOW,
            handled: [`${WORKSPACE_ID}/${TARGET_ID}/${ISO_NOW}/${MERGED_HEAD}`],
            legacyNote: 'extra',
          })}\n`,
          'utf8',
        );
        expect(await readArchiveOnMerge()).toEqual({
          version: 1,
          since: ISO_NOW,
          handled: [`${WORKSPACE_ID}/${TARGET_ID}/${ISO_NOW}/${MERGED_HEAD}`],
        });

        // Symlinked workspace directory is refused without writing outside dataRoot.
        if (process.platform !== 'win32') {
          const outside = await realpath(
            await mkdtemp(join(tmpdir(), 'canopy-autodel-outside-')),
          );
          try {
            const linkedId = 'proj-symlink-escape';
            await symlink(outside, join(dataRoot, 'workspaces', linkedId));
            await expect(readArms(linkedId)).rejects.toMatchObject({
              payload: { kind: 'permission_denied' },
            });
            await expect(
              writeArms(linkedId, [sampleChatArm()]),
            ).rejects.toMatchObject({
              payload: { kind: 'permission_denied' },
            });
            await expect(
              stat(join(outside, 'work-entry-auto-delete.json')),
            ).rejects.toMatchObject({ code: 'ENOENT' });
          } finally {
            await rm(outside, { recursive: true, force: true, maxRetries: 5 });
          }
        }
        await writeFile(join(dataRoot, 'archive-on-merge.json'), '{ malformed');
        expect(await readArchiveOnMerge()).toBeUndefined();

        // Legacy v1 archive-on-merge files exceeding the wire cap read as
        // absent (never a truncated tail under the old cutoff, which could
        // re-arm a merge the user already disarmed), so the caller restarts
        // with a fresh `since` cutoff.
        const oversizedHandled = Array.from(
          { length: WORK_ENTRY_AUTO_DELETE_MAX_HANDLED_MERGES + 5 },
          (_, index) => `${WORKSPACE_ID}/wt-${index}/${ISO_NOW}/${MERGED_HEAD}`,
        );
        await writeFile(
          join(dataRoot, 'archive-on-merge.json'),
          `${JSON.stringify({
            version: 1,
            since: ISO_NOW,
            handled: oversizedHandled,
          })}\n`,
          'utf8',
        );
        expect(await readArchiveOnMerge()).toBeUndefined();
      });

      it('routes work-entry-auto-delete:list, :disarm, and :resolve-branch IPC handlers through core-daemon', async () => {
        const store = mountStore();
        const handlers = new Map<
          string,
          (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
        >();
        spies.push(
          jest
            .spyOn(ipcMain, 'handle')
            .mockImplementation((channel, handler) => {
              handlers.set(channel, handler);
            }),
          jest
            .spyOn(windowSend, 'sendToAllWindows')
            .mockImplementation(() => undefined),
          jest
            .spyOn(autoArchive, 'workspaceTargetBusyReasons')
            .mockResolvedValue([]),
          jest
            .spyOn(getChatStateService(), 'getCompatibilityTabs')
            .mockResolvedValue({ version: 1, activeTabId: '', tabs: [] }),
          jest
            .spyOn(getAppAdvisorWatcherService(), 'deliverSystemMessage')
            .mockResolvedValue(undefined),
          jest
            .spyOn(sidebarItems, 'readAllSidebarItemsSnapshot')
            .mockResolvedValue({
              file: {
                version: 1,
                items: [
                  {
                    id: WORKSPACE_ID,
                    name: 'Auto Delete Project',
                    type: 'single-repo',
                    repoPath: join(dataRoot, 'repo'),
                    color: 'blue',
                    collapsed: false,
                    order: 0,
                    worktrees: [
                      {
                        uuid: TARGET_ID,
                        displayName: 'Auto Delete Worktree',
                        branchName: 'feat/auto-delete',
                        createdAt: ISO_NOW,
                      },
                    ],
                  },
                ],
              },
              authority: 'ok',
              indexAuthority: 'ok',
              indexedWorkspaceIds: [WORKSPACE_ID],
              indexedCoworkWorkspaceIds: [],
              workspaceReads: new Map([
                [WORKSPACE_ID, { manifest: 'ok', worktrees: 'ok' }],
              ]),
              storedFields: [],
            }),
        );

        registerWorkEntryAutoDeleteHandlers();
        const invoke = async (
          channel: string,
          arg?: unknown,
        ): Promise<unknown> => {
          const handler = handlers.get(channel);
          if (!handler) throw new Error(`Missing handler for ${channel}`);
          return await handler({} as IpcMainInvokeEvent, arg);
        };

        // Seed an arm awaiting branch confirmation through the daemon store.
        await store.set({
          mode: 'upsert',
          workspaceId: WORKSPACE_ID,
          targetId: TARGET_ID,
          arm: sampleChatArm({
            state: 'awaiting-branch-confirmation',
            confirmationId: CONFIRMATION_ID,
            unmergedBranches: ['feat/auto-delete'],
            branchConfirmation: [
              { repoId: 'primary', branchName: 'feat/auto-delete' },
            ],
          }),
        });

        // work-entry-auto-delete:list reads from the daemon store.
        const snapshots = await invoke(IPC_CHANNELS.workEntryAutoDeleteList);
        expect(Array.isArray(snapshots)).toBe(true);
        const snapshotList: readonly unknown[] = Array.isArray(snapshots)
          ? snapshots
          : [];
        const projectSnapshot = snapshotList.find(
          (entry): entry is Record<string, unknown> =>
            typeof entry === 'object' &&
            entry !== null &&
            Reflect.get(entry, 'workspaceId') === WORKSPACE_ID,
        );
        expect(projectSnapshot).toMatchObject({
          workspaceId: WORKSPACE_ID,
          targets: {
            [TARGET_ID]: {
              mode: 'archive',
              state: 'awaiting-branch-confirmation',
              confirmationId: CONFIRMATION_ID,
              unmergedBranches: ['feat/auto-delete'],
            },
          },
        });

        // Mismatched confirmationId is refused and keeps the arm awaiting confirmation.
        await expect(
          invoke(IPC_CHANNELS.workEntryAutoDeleteResolveBranch, {
            workspaceId: WORKSPACE_ID,
            targetId: TARGET_ID,
            answer: 'delete-branch',
            confirmationId: randomUUID(),
          }),
        ).rejects.toThrow('The branch confirmation changed. Review it again.');
        expect(
          (await store.list({ workspaceId: WORKSPACE_ID })).arms[0]?.state,
        ).toBe('awaiting-branch-confirmation');

        // Matching confirmationId transitions to armed with branchAnswer recorded.
        await invoke(IPC_CHANNELS.workEntryAutoDeleteResolveBranch, {
          workspaceId: WORKSPACE_ID,
          targetId: TARGET_ID,
          answer: 'keep-branch',
          confirmationId: CONFIRMATION_ID,
        });
        expect(
          (await store.list({ workspaceId: WORKSPACE_ID })).arms,
        ).toMatchObject([
          {
            targetId: TARGET_ID,
            state: 'armed',
            branchAnswer: 'keep-branch',
          },
        ]);

        // work-entry-auto-delete:disarm removes the arm and returns true, then false.
        expect(
          await invoke(IPC_CHANNELS.workEntryAutoDeleteDisarm, {
            workspaceId: WORKSPACE_ID,
            targetId: TARGET_ID,
          }),
        ).toBe(true);
        expect((await store.list({ workspaceId: WORKSPACE_ID })).arms).toEqual(
          [],
        );
        expect(
          await invoke(IPC_CHANNELS.workEntryAutoDeleteDisarm, {
            workspaceId: WORKSPACE_ID,
            targetId: TARGET_ID,
          }),
        ).toBe(false);
      });

      it('fails closed without touching disk when the daemon is latched or unreachable', async () => {
        const latched = workEntryAutoDeleteSender({
          selected: () => true,
          connections: () => ({
            get: (): Promise<never> =>
              Promise.reject(new Error('should not connect when latched')),
          }),
          filesContext: () =>
            Promise.resolve({
              authorityId: 'desktop-test',
              canonicalDataRoot: dataRoot,
            }),
          sameDataRoot: () => Promise.resolve(true),
          health: {
            isLatched: () => true,
            enableConsumer: () => undefined,
            noteFallback: () => undefined,
          },
          onLeaseActive: () => (): void => undefined,
          adoptOwner: () => Promise.resolve(null),
          isAnotherBuild: () => false,
        });
        setDaemonWorkEntryAutoDeleteSenderForTests(latched);

        await expect(readArms(WORKSPACE_ID)).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        await expect(
          writeArms(WORKSPACE_ID, [sampleChatArm()]),
        ).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        await expect(readArchiveOnMerge()).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        await expect(writeArchiveOnMerge(ISO_NOW, [])).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });

        await expect(
          stat(
            join(
              dataRoot,
              'workspaces',
              WORKSPACE_ID,
              'work-entry-auto-delete.json',
            ),
          ),
        ).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(
          stat(join(dataRoot, 'archive-on-merge.json')),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      });

      it('keeps startup discovery open after a degraded sidebar projection and discovers a reappearing workspace', async () => {
        const store = mountStore();
        const visibleWs = 'proj-visible';
        const omittedWs = 'proj-omitted';
        await store.set({
          mode: 'upsert',
          workspaceId: omittedWs,
          targetId: 'wt-omitted',
          arm: sampleChatArm({
            targetId: 'wt-omitted',
            identity: {
              createdAt: ISO_NOW,
              branchName: 'feat/omitted',
              uuid: 'wt-omitted',
            },
          }),
        });

        const visibleItem = {
          id: visibleWs,
          name: 'Visible Project',
          type: 'single-repo' as const,
          repoPath: join(dataRoot, 'repo-visible'),
          color: 'blue' as const,
          collapsed: false,
          order: 0,
          worktrees: [],
        };
        const omittedItem = {
          id: omittedWs,
          name: 'Omitted Project',
          type: 'single-repo' as const,
          repoPath: join(dataRoot, 'repo-omitted'),
          color: 'green' as const,
          collapsed: false,
          order: 1,
          worktrees: [
            {
              uuid: 'wt-omitted',
              displayName: 'Omitted Worktree',
              branchName: 'feat/omitted',
              createdAt: ISO_NOW,
            },
          ],
        };

        let degraded = true;
        const broadcasts: unknown[] = [];
        const currentSnapshot = (): sidebarItems.SidebarItemsSnapshot =>
          degraded
            ? {
                file: { version: 1, items: [visibleItem] },
                authority: 'partial',
                indexAuthority: 'ok',
                indexedWorkspaceIds: [visibleWs, omittedWs],
                indexedCoworkWorkspaceIds: [],
                workspaceReads: new Map([
                  [visibleWs, { manifest: 'ok', worktrees: 'ok' }],
                  [omittedWs, { manifest: 'unreadable' }],
                ]),
                storedFields: [],
              }
            : {
                file: { version: 1, items: [visibleItem, omittedItem] },
                authority: 'ok',
                indexAuthority: 'ok',
                indexedWorkspaceIds: [visibleWs, omittedWs],
                indexedCoworkWorkspaceIds: [],
                workspaceReads: new Map([
                  [visibleWs, { manifest: 'ok', worktrees: 'ok' }],
                  [omittedWs, { manifest: 'ok', worktrees: 'ok' }],
                ]),
                storedFields: [],
              };
        let markDegradedPassDone: (() => void) | undefined;
        const degradedPassDone = new Promise<void>((resolve) => {
          markDegradedPassDone = resolve;
        });
        spies.push(
          jest
            .spyOn(sidebarItems, 'readAllSidebarItemsSnapshot')
            .mockImplementation(() => Promise.resolve(currentSnapshot())),
          jest
            .spyOn(sidebarItems, 'readAllSidebarItems')
            .mockImplementation(() => Promise.resolve(currentSnapshot().file)),
          jest
            .spyOn(windowSend, 'sendToAllWindows')
            .mockImplementation((channel, payload) => {
              if (channel === IPC_CHANNELS.workEntryAutoDeleteChanged) {
                broadcasts.push(payload);
                if (degraded) markDegradedPassDone?.();
              }
            }),
          jest
            .spyOn(autoArchive, 'workspaceTargetBusyReasons')
            .mockResolvedValue(['agent']),
          jest
            .spyOn(getAutomationsService(), 'list')
            .mockResolvedValue({ activities: [], recentRuns: [] }),
          jest
            .spyOn(getResumeQueue(), 'initialize')
            .mockResolvedValue(undefined),
          jest.spyOn(getResumeQueue(), 'snapshot').mockReturnValue({
            version: 1,
            revision: 0,
            paused: false,
            entries: [],
          }),
          jest
            .spyOn(getChatStateService(), 'getCompatibilityTabs')
            .mockResolvedValue({ version: 1, activeTabId: '', tabs: [] }),
        );

        const scheduler = startWorkEntryAutoDeleteScheduler();
        try {
          // Wait deterministically for the degraded first discovery pass to
          // finish and broadcast the ready workspace.
          await degradedPassDone;
          expect(
            broadcasts.some(
              (entry) =>
                typeof entry === 'object' &&
                entry !== null &&
                Reflect.get(entry, 'workspaceId') === omittedWs,
            ),
          ).toBe(false);

          // Recover sidebar projection and let the 1s discovery backoff fire.
          degraded = false;
          const deadline = Date.now() + 5_000;
          while (
            Date.now() < deadline &&
            !broadcasts.some(
              (entry) =>
                typeof entry === 'object' &&
                entry !== null &&
                Reflect.get(entry, 'workspaceId') === omittedWs,
            )
          ) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }

          const recoveredBroadcast = broadcasts.find(
            (entry): entry is Record<string, unknown> =>
              typeof entry === 'object' &&
              entry !== null &&
              Reflect.get(entry, 'workspaceId') === omittedWs,
          );
          expect(recoveredBroadcast).toMatchObject({
            workspaceId: omittedWs,
            targets: {
              'wt-omitted': {
                mode: 'archive',
                state: 'armed',
              },
            },
          });
        } finally {
          await scheduler.stop();
          await store.disarm({
            workspaceId: omittedWs,
            targetId: 'wt-omitted',
          });
        }
      });

      it('isolates per-workspace read failures, backs off without a 1ms retry loop, and still evaluates sibling workspaces', async () => {
        const store = mountStore();
        const failingWs = 'proj-read-fail';
        const healthyWs = 'proj-read-healthy';
        await store.set({
          mode: 'upsert',
          workspaceId: failingWs,
          targetId: 'wt-fail',
          arm: sampleChatArm({
            targetId: 'wt-fail',
            identity: {
              createdAt: ISO_NOW,
              branchName: 'feat/fail',
              uuid: 'wt-fail',
            },
          }),
        });
        await store.set({
          mode: 'upsert',
          workspaceId: healthyWs,
          targetId: 'wt-healthy',
          arm: sampleChatArm({
            targetId: 'wt-healthy',
            identity: {
              createdAt: ISO_NOW,
              branchName: 'feat/healthy',
              uuid: 'wt-healthy',
            },
          }),
        });

        let failTargetReads = false;
        let failingListCalls = 0;
        let healthyListCalls = 0;
        const wrappedSender: DaemonWorkEntryAutoDeleteSender = {
          list: async (workspaceId, opts) => {
            if (workspaceId === failingWs) {
              failingListCalls += 1;
              if (failTargetReads) throw new Error('daemon read outage');
            }
            if (workspaceId === healthyWs) healthyListCalls += 1;
            return (
              await store.list(
                {
                  workspaceId,
                  ...(opts?.checkBotStorage ? { checkBotStorage: true } : {}),
                },
                opts?.signal ? { signal: opts.signal } : {},
              )
            ).arms.map(toWireArm);
          },
          replaceWorkspace: async (workspaceId, arms, signal) =>
            (
              await store.set(
                { mode: 'replace-workspace', workspaceId, arms: [...arms] },
                signal ? { signal } : {},
              )
            ).arms.map(toWireArm),
          upsert: async (workspaceId, targetId, arm, signal) =>
            (
              await store.set(
                { mode: 'upsert', workspaceId, targetId, arm },
                signal ? { signal } : {},
              )
            ).arms.map(toWireArm),
          disarm: async (workspaceId, targetId, signal) =>
            toWireDisarm(
              await store.disarm(
                { workspaceId, targetId },
                signal ? { signal } : {},
              ),
            ),
          resolveBranch: async (request, signal) =>
            toWireResolveBranch(
              await store.resolveBranch(request, signal ? { signal } : {}),
            ),
          getArchiveOnMerge: () => store.getArchiveOnMerge(),
          setArchiveOnMerge: (since, handled) =>
            store.setArchiveOnMerge(since, handled),
          recordMergeAndArm: (request) => store.recordMergeAndArm(request),
        };
        setDaemonWorkEntryAutoDeleteSenderForTests(wrappedSender);

        const items = [
          {
            id: failingWs,
            name: 'Failing Project',
            type: 'single-repo' as const,
            repoPath: join(dataRoot, 'repo-fail'),
            color: 'blue' as const,
            collapsed: false,
            order: 0,
            worktrees: [
              {
                uuid: 'wt-fail',
                displayName: 'Fail Worktree',
                branchName: 'feat/fail',
                createdAt: ISO_NOW,
              },
            ],
          },
          {
            id: healthyWs,
            name: 'Healthy Project',
            type: 'single-repo' as const,
            repoPath: join(dataRoot, 'repo-healthy'),
            color: 'green' as const,
            collapsed: false,
            order: 1,
            worktrees: [
              {
                uuid: 'wt-healthy',
                displayName: 'Healthy Worktree',
                branchName: 'feat/healthy',
                createdAt: ISO_NOW,
              },
            ],
          },
        ];

        let timeOffsetMs = 0;
        const realDateNow = Date.now.bind(Date);
        const broadcasts: string[] = [];
        const setTimeoutDelays: number[] = [];
        const realSetTimeout = global.setTimeout;
        spies.push(
          jest
            .spyOn(Date, 'now')
            .mockImplementation(() => realDateNow() + timeOffsetMs),
          jest
            .spyOn(global, 'setTimeout')
            .mockImplementation((handler, timeout, ...args) => {
              if (typeof timeout === 'number') setTimeoutDelays.push(timeout);
              const effectiveDelay =
                typeof timeout === 'number' &&
                timeout >= 10_000 &&
                !failTargetReads
                  ? 20
                  : timeout;
              return realSetTimeout(handler, effectiveDelay, ...args);
            }),
          jest
            .spyOn(sidebarItems, 'readAllSidebarItemsSnapshot')
            .mockResolvedValue({
              file: { version: 1, items },
              authority: 'ok',
              indexAuthority: 'ok',
              indexedWorkspaceIds: [failingWs, healthyWs],
              indexedCoworkWorkspaceIds: [],
              workspaceReads: new Map([
                [failingWs, { manifest: 'ok', worktrees: 'ok' }],
                [healthyWs, { manifest: 'ok', worktrees: 'ok' }],
              ]),
              storedFields: [],
            }),
          jest
            .spyOn(sidebarItems, 'readAllSidebarItems')
            .mockResolvedValue({ version: 1, items }),
          jest
            .spyOn(windowSend, 'sendToAllWindows')
            .mockImplementation((channel, payload) => {
              if (
                channel === IPC_CHANNELS.workEntryAutoDeleteChanged &&
                typeof payload === 'object' &&
                payload !== null
              ) {
                const ws: unknown = Reflect.get(payload, 'workspaceId');
                if (typeof ws === 'string') broadcasts.push(ws);
              }
            }),
          jest
            .spyOn(autoArchive, 'workspaceTargetBusyReasons')
            .mockImplementation((candidate) =>
              // Keep healthy busy so it doesn't try real git removal, while
              // failingWs becomes idle so its settle timer becomes due.
              Promise.resolve(
                candidate.workspaceId === failingWs ? [] : ['agent'],
              ),
            ),
          jest
            .spyOn(getAutomationsService(), 'list')
            .mockResolvedValue({ activities: [], recentRuns: [] }),
          jest
            .spyOn(getResumeQueue(), 'initialize')
            .mockResolvedValue(undefined),
          jest.spyOn(getResumeQueue(), 'snapshot').mockReturnValue({
            version: 1,
            revision: 0,
            paused: false,
            entries: [],
          }),
          jest
            .spyOn(getChatStateService(), 'getCompatibilityTabs')
            .mockResolvedValue({ version: 1, activeTabId: '', tabs: [] }),
        );

        let armReadCount = 0;
        setDaemonWorkEntryAutoDeleteSenderForTests({
          ...wrappedSender,
          list: async (workspaceId, opts) => {
            if (workspaceId === failingWs) {
              armReadCount += 1;
              // Allow discovery (1), evaluation (2), and initial broadcast (3),
              // then jump the clock past 15s and fail on the due-window read (4+).
              if (armReadCount >= 4) {
                failTargetReads = true;
                timeOffsetMs = 20_000;
                failingListCalls += 1;
                throw new Error('daemon read outage');
              }
            }
            if (workspaceId === healthyWs && failTargetReads) {
              healthyListCalls += 1;
            }
            return (
              await store.list(
                {
                  workspaceId,
                  ...(opts?.checkBotStorage ? { checkBotStorage: true } : {}),
                },
                opts?.signal ? { signal: opts.signal } : {},
              )
            ).arms.map(toWireArm);
          },
        });

        const scheduler = startWorkEntryAutoDeleteScheduler();
        try {
          // Wait for the compressed settle timer to trigger the failing sweep,
          // then observe for 300ms to prove there is NO 1ms busy-spin loop.
          const failDeadline = realDateNow() + 3_000;
          while (realDateNow() < failDeadline && failingListCalls === 0) {
            await new Promise((resolve) => realSetTimeout(resolve, 25));
          }
          await new Promise((resolve) => realSetTimeout(resolve, 300));

          // Failing workspace was attempted once and backed off (>= 1000ms),
          // NOT retried in a 1ms loop, while sibling healthyWs was still
          // evaluated and broadcast in the same sweep.
          expect(failingListCalls).toBe(1);
          expect(healthyListCalls).toBeGreaterThanOrEqual(1);
          expect(broadcasts).toContain(healthyWs);
          expect(setTimeoutDelays.filter((ms) => ms < 50)).toEqual([]);
          expect(setTimeoutDelays.some((ms) => ms >= 900 && ms <= 1_100)).toBe(
            true,
          );
        } finally {
          await scheduler.stop();
          await store.disarm({ workspaceId: failingWs, targetId: 'wt-fail' });
          await store.disarm({
            workspaceId: healthyWs,
            targetId: 'wt-healthy',
          });
        }
      });

      it('returns committed user and branch-confirmation disarms even when display-name lookup and post-commit broadcast fail, then publishes the cleared row on recovery', async () => {
        const store = mountStore();
        const wsUser = 'proj-disarm-user';
        const wsBranch = 'proj-disarm-branch';
        await store.set({
          mode: 'upsert',
          workspaceId: wsUser,
          targetId: 'wt-user-last',
          arm: sampleChatArm({
            targetId: 'wt-user-last',
            identity: {
              createdAt: ISO_NOW,
              branchName: 'feat/user-last',
              uuid: 'wt-user-last',
            },
          }),
        });
        await store.set({
          mode: 'upsert',
          workspaceId: wsBranch,
          targetId: 'wt-branch-last',
          arm: sampleChatArm({
            targetId: 'wt-branch-last',
            state: 'awaiting-branch-confirmation',
            confirmationId: CONFIRMATION_ID,
            unmergedBranches: ['feat/branch-last'],
            identity: {
              createdAt: ISO_NOW,
              branchName: 'feat/branch-last',
              uuid: 'wt-branch-last',
            },
          }),
        });

        const disconnectedAfterDisarm = new Set<string>();
        let failSidebarRead = false;
        setDaemonWorkEntryAutoDeleteSenderForTests({
          list: async (workspaceId, opts) => {
            if (disconnectedAfterDisarm.has(workspaceId))
              throw new Error('daemon disconnected after commit');
            return (
              await store.list(
                {
                  workspaceId,
                  ...(opts?.checkBotStorage ? { checkBotStorage: true } : {}),
                },
                opts?.signal ? { signal: opts.signal } : {},
              )
            ).arms.map(toWireArm);
          },
          replaceWorkspace: async (workspaceId, arms, signal) =>
            (
              await store.set(
                { mode: 'replace-workspace', workspaceId, arms: [...arms] },
                signal ? { signal } : {},
              )
            ).arms.map(toWireArm),
          upsert: async (workspaceId, targetId, arm, signal) =>
            (
              await store.set(
                { mode: 'upsert', workspaceId, targetId, arm },
                signal ? { signal } : {},
              )
            ).arms.map(toWireArm),
          disarm: async (workspaceId, targetId, signal) => {
            const result = await store.disarm(
              { workspaceId, targetId },
              signal ? { signal } : {},
            );
            disconnectedAfterDisarm.add(workspaceId);
            failSidebarRead = true;
            return toWireDisarm(result);
          },
          resolveBranch: async (request, signal) => {
            const result = await store.resolveBranch(
              request,
              signal ? { signal } : {},
            );
            if (result.status === 'disarmed') {
              disconnectedAfterDisarm.add(request.workspaceId);
              failSidebarRead = true;
            }
            return toWireResolveBranch(result);
          },
          getArchiveOnMerge: () => store.getArchiveOnMerge(),
          setArchiveOnMerge: (since, handled) =>
            store.setArchiveOnMerge(since, handled),
          recordMergeAndArm: (request) => store.recordMergeAndArm(request),
        });

        const broadcasts: Array<{
          workspaceId: string;
          targetIds: string[];
        }> = [];
        const deliveredMessages: string[] = [];
        spies.push(
          jest
            .spyOn(sidebarItems, 'readAllSidebarItemsSnapshot')
            .mockImplementation(() => {
              if (failSidebarRead)
                return Promise.reject(new Error('sidebar lookup failed'));
              return Promise.resolve({
                file: { version: 1, items: [] },
                authority: 'ok',
                indexAuthority: 'ok',
                indexedWorkspaceIds: [],
                indexedCoworkWorkspaceIds: [],
                workspaceReads: new Map(),
                storedFields: [],
              });
            }),
          jest
            .spyOn(sidebarItems, 'readAllSidebarItems')
            .mockImplementation(() => {
              if (failSidebarRead)
                return Promise.reject(new Error('sidebar lookup failed'));
              return Promise.resolve({ version: 1, items: [] });
            }),
          jest
            .spyOn(windowSend, 'sendToAllWindows')
            .mockImplementation((channel, payload) => {
              if (
                channel === IPC_CHANNELS.workEntryAutoDeleteChanged &&
                typeof payload === 'object' &&
                payload !== null
              ) {
                const ws: unknown = Reflect.get(payload, 'workspaceId');
                const targets: unknown = Reflect.get(payload, 'targets');
                if (
                  typeof ws === 'string' &&
                  typeof targets === 'object' &&
                  targets !== null
                ) {
                  broadcasts.push({
                    workspaceId: ws,
                    targetIds: Object.keys(targets),
                  });
                }
              }
            }),
          jest
            .spyOn(getChatStateService(), 'getCompatibilityTabs')
            .mockResolvedValue({
              version: 1,
              activeTabId: 'chat-root-1',
              tabs: [
                {
                  id: 'chat-root-1',
                  title: 'Root Chat',
                  messages: [],
                  createdAt: ISO_NOW,
                },
              ],
            }),
          jest
            .spyOn(getAppAdvisorWatcherService(), 'deliverSystemMessage')
            .mockImplementation((_scope, text) => {
              deliveredMessages.push(text);
              return Promise.resolve();
            }),
        );

        const scheduler = startWorkEntryAutoDeleteScheduler();
        try {
          await new Promise((resolve) => setTimeout(resolve, 50));

          // Disarm both workspaces while display-name lookup throws AND the
          // daemon disconnects immediately after commit before broadcast().
          await expect(
            disarmWorkEntryAutoDeleteByUser({
              workspaceId: wsUser,
              targetId: 'wt-user-last',
            }),
          ).resolves.toBe(true);
          failSidebarRead = false;
          await expect(
            resolveWorkEntryAutoDeleteBranch({
              workspaceId: wsBranch,
              targetId: 'wt-branch-last',
              answer: 'disarm',
              confirmationId: CONFIRMATION_ID,
            }),
          ).resolves.toBeUndefined();

          expect(deliveredMessages).toEqual(
            expect.arrayContaining([
              expect.stringContaining('work entry “wt-user-last”'),
              expect.stringContaining('work entry “wt-branch-last”'),
            ]),
          );
          expect((await store.list({ workspaceId: wsUser })).arms).toEqual([]);
          expect((await store.list({ workspaceId: wsBranch })).arms).toEqual(
            [],
          );

          // Now recover both daemon reads and sidebar lookup; the scheduler's
          // pending-broadcast retry must publish empty targets for BOTH
          // workspaces even though neither has any remaining armed keys.
          failSidebarRead = false;
          disconnectedAfterDisarm.clear();
          const deadline = Date.now() + 5_000;
          while (
            Date.now() < deadline &&
            (!broadcasts.some(
              (b) => b.workspaceId === wsUser && b.targetIds.length === 0,
            ) ||
              !broadcasts.some(
                (b) => b.workspaceId === wsBranch && b.targetIds.length === 0,
              ))
          ) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }

          expect(broadcasts).toEqual(
            expect.arrayContaining([
              { workspaceId: wsUser, targetIds: [] },
              { workspaceId: wsBranch, targetIds: [] },
            ]),
          );
        } finally {
          await scheduler.stop();
        }
      });

      it('preserves already-discovered arms during degraded sidebar reads and only prunes on authoritative absence', async () => {
        const store = mountStore();
        const ws = 'proj-degraded-sidebar';
        const arm = sampleChatArm({
          targetId: 'wt-keep',
          identity: {
            createdAt: ISO_NOW,
            branchName: 'feat/keep',
            uuid: 'wt-keep',
          },
        });
        await store.set({
          mode: 'replace-workspace',
          workspaceId: ws,
          arms: [arm],
        });
        await store.setArchiveOnMerge(ISO_NOW, []);

        let sidebarMode: 'healthy' | 'degraded' | 'absent' = 'healthy';
        let disarmCalls = 0;
        const baseSender = makeStoreSender(store);
        setDaemonWorkEntryAutoDeleteSenderForTests({
          ...baseSender,
          disarm: async (workspaceId, targetId, signal) => {
            disarmCalls += 1;
            return baseSender.disarm(workspaceId, targetId, signal);
          },
        });

        const healthyItem = {
          id: ws,
          name: 'Degraded Guard Project',
          type: 'single-repo' as const,
          repoPath: join(dataRoot, 'repo-degraded'),
          color: 'blue' as const,
          collapsed: false,
          order: 0,
          worktrees: [
            {
              uuid: 'wt-keep',
              displayName: 'Keep Worktree',
              branchName: 'feat/keep',
              createdAt: ISO_NOW,
            },
          ],
        };
        let markInitialBroadcast: (() => void) | undefined;
        const initialBroadcast = new Promise<void>((resolve) => {
          markInitialBroadcast = resolve;
        });
        let degradedReadCount = 0;
        let markDegradedEvalSeen: (() => void) | undefined;
        const degradedEvalSeen = new Promise<void>((resolve) => {
          markDegradedEvalSeen = resolve;
        });
        spies.push(
          jest
            .spyOn(sidebarItems, 'readAllSidebarItemsSnapshot')
            .mockImplementation(() => {
              if (sidebarMode === 'degraded') {
                degradedReadCount += 1;
                if (degradedReadCount >= 2) markDegradedEvalSeen?.();
                return Promise.resolve({
                  file: { version: 1, items: [], stale: true },
                  authority: 'partial',
                  indexAuthority: 'partial',
                  indexedWorkspaceIds: [ws],
                  indexedCoworkWorkspaceIds: [],
                  workspaceReads: new Map([
                    [ws, { manifest: 'unreadable', worktrees: 'unreadable' }],
                  ]),
                  storedFields: [],
                });
              }
              if (sidebarMode === 'absent') {
                return Promise.resolve({
                  file: { version: 1, items: [] },
                  authority: 'ok',
                  indexAuthority: 'ok',
                  indexedWorkspaceIds: [],
                  indexedCoworkWorkspaceIds: [],
                  workspaceReads: new Map(),
                  storedFields: [],
                });
              }
              return Promise.resolve({
                file: { version: 1, items: [healthyItem] },
                authority: 'ok',
                indexAuthority: 'ok',
                indexedWorkspaceIds: [ws],
                indexedCoworkWorkspaceIds: [],
                workspaceReads: new Map([
                  [ws, { manifest: 'ok', worktrees: 'ok' }],
                ]),
                storedFields: [],
              });
            }),
          jest
            .spyOn(windowSend, 'sendToAllWindows')
            .mockImplementation((channel, payload) => {
              if (
                channel === IPC_CHANNELS.workEntryAutoDeleteChanged &&
                typeof payload === 'object' &&
                payload !== null &&
                Reflect.get(payload, 'workspaceId') === ws
              ) {
                markInitialBroadcast?.();
              }
            }),
          jest
            .spyOn(autoArchive, 'workspaceTargetBusyReasons')
            .mockResolvedValue(['agent']),
          jest
            .spyOn(getAutomationsService(), 'list')
            .mockResolvedValue({ activities: [], recentRuns: [] }),
          jest
            .spyOn(getResumeQueue(), 'initialize')
            .mockResolvedValue(undefined),
          jest.spyOn(getResumeQueue(), 'snapshot').mockReturnValue({
            version: 1,
            revision: 0,
            paused: false,
            entries: [],
          }),
          jest
            .spyOn(getChatStateService(), 'getCompatibilityTabs')
            .mockResolvedValue({ version: 1, activeTabId: '', tabs: [] }),
        );

        const scheduler = startWorkEntryAutoDeleteScheduler();
        try {
          await initialBroadcast;

          // Switch sidebar reads to degraded: listing snapshots must retain the
          // arm without pruning, and scheduler evaluation must not disarm it.
          sidebarMode = 'degraded';
          const degradedSnapshots = await listWorkEntryAutoDeleteSnapshots();
          const wsSnapshot = degradedSnapshots.find(
            (entry) => entry.workspaceId === ws,
          );
          expect(wsSnapshot?.targets['wt-keep']).toMatchObject({
            mode: 'archive',
            state: 'armed',
          });
          publishAutoDeleteActivity(
            'test-degraded-sidebar',
            new Set([`${ws}\0wt-keep`]),
          );
          await degradedEvalSeen;
          expect(disarmCalls).toBe(0);
          expect((await store.list({ workspaceId: ws })).arms).toEqual([arm]);

          // Once sidebar reads confirm authoritative absence, scheduler
          // evaluation prunes the arm cleanly on its backoff retry.
          sidebarMode = 'absent';
          const deadline = Date.now() + 5_000;
          while (
            Date.now() < deadline &&
            (await store.list({ workspaceId: ws })).arms.length > 0
          ) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          expect((await store.list({ workspaceId: ws })).arms).toEqual([]);
          expect(disarmCalls).toBeGreaterThan(0);
        } finally {
          await scheduler.stop();
        }
      });

      it('broadcasts an empty snapshot when a disarm commits on the daemon but its reply is lost', async () => {
        const store = mountStore();
        const ws = 'proj-lost-reply';
        const arm = sampleChatArm({
          targetId: 'wt-lost-reply',
          identity: {
            createdAt: ISO_NOW,
            branchName: 'feat/lost-reply',
            uuid: 'wt-lost-reply',
          },
        });
        await store.set({
          mode: 'replace-workspace',
          workspaceId: ws,
          arms: [arm],
        });
        await store.setArchiveOnMerge(ISO_NOW, []);

        let daemonDown = false;
        const baseSender = makeStoreSender(store);
        setDaemonWorkEntryAutoDeleteSenderForTests({
          ...baseSender,
          list: async (workspaceId, opts) => {
            if (daemonDown && workspaceId === ws)
              throw new Error('daemon disconnected');
            return baseSender.list(workspaceId, opts);
          },
          disarm: async (workspaceId, targetId, signal) => {
            // Commit the disarm on the daemon, then lose the reply before
            // Electron receives it.
            await baseSender.disarm(workspaceId, targetId, signal);
            daemonDown = true;
            throw new Error('daemon disconnected after commit');
          },
        });

        const item = {
          id: ws,
          name: 'Lost Reply Project',
          type: 'single-repo' as const,
          repoPath: join(dataRoot, 'repo-lost-reply'),
          color: 'blue' as const,
          collapsed: false,
          order: 0,
          worktrees: [
            {
              uuid: 'wt-lost-reply',
              displayName: 'Lost Reply Worktree',
              branchName: 'feat/lost-reply',
              createdAt: ISO_NOW,
            },
          ],
        };
        const broadcasts: Array<{
          workspaceId: string;
          targetIds: string[];
        }> = [];
        let markInitialBroadcast: (() => void) | undefined;
        const initialBroadcast = new Promise<void>((resolve) => {
          markInitialBroadcast = resolve;
        });
        spies.push(
          jest
            .spyOn(sidebarItems, 'readAllSidebarItemsSnapshot')
            .mockResolvedValue({
              file: { version: 1, items: [item] },
              authority: 'ok',
              indexAuthority: 'ok',
              indexedWorkspaceIds: [ws],
              indexedCoworkWorkspaceIds: [],
              workspaceReads: new Map([
                [ws, { manifest: 'ok', worktrees: 'ok' }],
              ]),
              storedFields: [],
            }),
          jest
            .spyOn(windowSend, 'sendToAllWindows')
            .mockImplementation((channel, payload) => {
              if (
                channel === IPC_CHANNELS.workEntryAutoDeleteChanged &&
                typeof payload === 'object' &&
                payload !== null
              ) {
                const workspaceId: unknown = Reflect.get(
                  payload,
                  'workspaceId',
                );
                const targets: unknown = Reflect.get(payload, 'targets');
                if (
                  typeof workspaceId === 'string' &&
                  typeof targets === 'object' &&
                  targets !== null
                ) {
                  broadcasts.push({
                    workspaceId,
                    targetIds: Object.keys(targets),
                  });
                  if (workspaceId === ws) markInitialBroadcast?.();
                }
              }
            }),
          jest
            .spyOn(autoArchive, 'workspaceTargetBusyReasons')
            .mockResolvedValue(['agent']),
          jest
            .spyOn(getAutomationsService(), 'list')
            .mockResolvedValue({ activities: [], recentRuns: [] }),
          jest
            .spyOn(getResumeQueue(), 'initialize')
            .mockResolvedValue(undefined),
          jest.spyOn(getResumeQueue(), 'snapshot').mockReturnValue({
            version: 1,
            revision: 0,
            paused: false,
            entries: [],
          }),
          jest
            .spyOn(getChatStateService(), 'getCompatibilityTabs')
            .mockResolvedValue({ version: 1, activeTabId: '', tabs: [] }),
        );

        const scheduler = startWorkEntryAutoDeleteScheduler();
        try {
          await initialBroadcast;
          await expect(
            disarmWorkEntryAutoDeleteByUser({
              workspaceId: ws,
              targetId: 'wt-lost-reply',
            }),
          ).rejects.toThrow('daemon disconnected after commit');

          // Daemon recovers: scheduler reads empty arms, removes the last key
          // from armedKeys, and must publish the empty workspace snapshot.
          daemonDown = false;
          const deadline = Date.now() + 5_000;
          while (
            Date.now() < deadline &&
            !broadcasts.some(
              (entry) =>
                entry.workspaceId === ws && entry.targetIds.length === 0,
            )
          ) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          expect(broadcasts).toContainEqual({
            workspaceId: ws,
            targetIds: [],
          });
        } finally {
          await scheduler.stop();
        }
      });

      it('backs off exponentially across repeated evaluation and broadcast failures without resetting to 1s', async () => {
        const store = mountStore();
        const ws = 'proj-eval-backoff';
        await store.set({
          mode: 'replace-workspace',
          workspaceId: ws,
          arms: [
            sampleChatArm({
              targetId: 'wt-eval-backoff',
              identity: {
                createdAt: ISO_NOW,
                branchName: 'feat/eval-backoff',
                uuid: 'wt-eval-backoff',
              },
            }),
          ],
        });
        await store.setArchiveOnMerge(ISO_NOW, []);

        const realSetTimeout = global.setTimeout;
        const realDateNow = Date.now.bind(Date);
        let timeOffsetMs = 0;
        const recordedDelays: number[] = [];
        let failSidebar = false;
        let evalFailures = 0;

        const healthyItem = {
          id: ws,
          name: 'Eval Backoff Project',
          type: 'single-repo' as const,
          repoPath: join(dataRoot, 'repo-eval-backoff'),
          color: 'blue' as const,
          collapsed: false,
          order: 0,
          worktrees: [
            {
              uuid: 'wt-eval-backoff',
              displayName: 'Eval Backoff Worktree',
              branchName: 'feat/eval-backoff',
              createdAt: ISO_NOW,
            },
          ],
        };
        spies.push(
          jest
            .spyOn(Date, 'now')
            .mockImplementation(() => realDateNow() + timeOffsetMs),
          jest
            .spyOn(global, 'setTimeout')
            .mockImplementation((handler, timeout, ...args) => {
              if (typeof timeout === 'number' && failSidebar) {
                recordedDelays.push(timeout);
                // Advance virtual clock by the scheduled backoff and fire fast.
                timeOffsetMs += timeout + 5;
                return realSetTimeout(handler, 10, ...args);
              }
              return realSetTimeout(handler, timeout, ...args);
            }),
          jest
            .spyOn(sidebarItems, 'readAllSidebarItemsSnapshot')
            .mockImplementation(() => {
              if (failSidebar) {
                evalFailures += 1;
                return Promise.resolve({
                  file: { version: 1, items: [], stale: true },
                  authority: 'partial',
                  indexAuthority: 'partial',
                  indexedWorkspaceIds: [ws],
                  indexedCoworkWorkspaceIds: [],
                  workspaceReads: new Map([
                    [ws, { manifest: 'unreadable', worktrees: 'unreadable' }],
                  ]),
                  storedFields: [],
                });
              }
              return Promise.resolve({
                file: { version: 1, items: [healthyItem] },
                authority: 'ok',
                indexAuthority: 'ok',
                indexedWorkspaceIds: [ws],
                indexedCoworkWorkspaceIds: [],
                workspaceReads: new Map([
                  [ws, { manifest: 'ok', worktrees: 'ok' }],
                ]),
                storedFields: [],
              });
            }),
          jest
            .spyOn(windowSend, 'sendToAllWindows')
            .mockImplementation(() => undefined),
          jest
            .spyOn(autoArchive, 'workspaceTargetBusyReasons')
            .mockResolvedValue(['agent']),
          jest
            .spyOn(getAutomationsService(), 'list')
            .mockResolvedValue({ activities: [], recentRuns: [] }),
          jest
            .spyOn(getResumeQueue(), 'initialize')
            .mockResolvedValue(undefined),
          jest.spyOn(getResumeQueue(), 'snapshot').mockReturnValue({
            version: 1,
            revision: 0,
            paused: false,
            entries: [],
          }),
          jest
            .spyOn(getChatStateService(), 'getCompatibilityTabs')
            .mockResolvedValue({ version: 1, activeTabId: '', tabs: [] }),
        );

        let readCount = 0;
        const baseSender = makeStoreSender(store);
        setDaemonWorkEntryAutoDeleteSenderForTests({
          ...baseSender,
          list: async (workspaceId, opts) => {
            if (workspaceId === ws) {
              readCount += 1;
              // Succeed discovery + initial evaluate + initial broadcast (1..3),
              // then keep readArms succeeding while sidebar evaluation fails.
              if (readCount >= 4) failSidebar = true;
            }
            return baseSender.list(workspaceId, opts);
          },
        });

        const scheduler = startWorkEntryAutoDeleteScheduler();
        try {
          // Trigger evaluation sweeps after initial discovery by calling disarm
          // on a non-existent target (or letting the first failure schedule).
          const triggerDeadline = Date.now() + 2_000;
          while (realDateNow() < triggerDeadline && readCount < 3) {
            await new Promise((resolve) => realSetTimeout(resolve, 20));
          }
          failSidebar = true;
          // Kick a sweep via a failed broadcast/evaluation cycle.
          await disarmWorkEntryAutoDeleteByUser({
            workspaceId: ws,
            targetId: 'wt-missing',
          }).catch(() => undefined);
          // Re-run via attention or list is not needed; start a second failing
          // trigger by waiting for the backoff timer once evalFailures starts.
          const startReal = realDateNow();
          publishAutoDeleteActivity(
            'test-eval-backoff',
            new Set([`${ws}\0wt-eval-backoff`]),
          );

          while (
            realDateNow() - startReal < 5_000 &&
            recordedDelays.length < 3
          ) {
            await new Promise((resolve) => realSetTimeout(resolve, 20));
          }
          expect(evalFailures).toBeGreaterThanOrEqual(3);
          expect(recordedDelays[0]).toBeGreaterThanOrEqual(900);
          expect(recordedDelays[0]).toBeLessThanOrEqual(1_100);
          expect(recordedDelays[1]).toBeGreaterThanOrEqual(1_800);
          expect(recordedDelays[1]).toBeLessThanOrEqual(2_200);
          expect(recordedDelays[2]).toBeGreaterThanOrEqual(3_600);
          expect(recordedDelays[2]).toBeLessThanOrEqual(4_400);
        } finally {
          failSidebar = false;
          await scheduler.stop();
        }
      });

      it('bounds concurrent daemon list requests in listWorkEntryAutoDeleteSnapshots', async () => {
        const store = mountStore();
        const workspaceIds = Array.from(
          { length: 25 },
          (_, index) => `proj-fanout-${index}`,
        );
        const items = workspaceIds.map((id, index) => ({
          id,
          name: `Fanout ${index}`,
          type: 'single-repo' as const,
          repoPath: join(dataRoot, `repo-fanout-${index}`),
          color: 'blue' as const,
          collapsed: false,
          order: index,
          worktrees: [],
        }));
        spies.push(
          jest
            .spyOn(sidebarItems, 'readAllSidebarItemsSnapshot')
            .mockResolvedValue({
              file: { version: 1, items },
              authority: 'ok',
              indexAuthority: 'ok',
              indexedWorkspaceIds: workspaceIds,
              indexedCoworkWorkspaceIds: [],
              workspaceReads: new Map(
                workspaceIds.map((id) => [
                  id,
                  { manifest: 'ok' as const, worktrees: 'ok' as const },
                ]),
              ),
              storedFields: [],
            }),
        );

        let inFlight = 0;
        let maxInFlight = 0;
        const baseSender = makeStoreSender(store);
        setDaemonWorkEntryAutoDeleteSenderForTests({
          ...baseSender,
          list: async (workspaceId, opts) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 10));
            try {
              return await baseSender.list(workspaceId, opts);
            } finally {
              inFlight -= 1;
            }
          },
        });

        const snapshots = await listWorkEntryAutoDeleteSnapshots();
        expect(snapshots.length).toBe(workspaceIds.length + 1);
        expect(maxInFlight).toBeLessThanOrEqual(8);
        expect(maxInFlight).toBeGreaterThan(1);
      });

      it('keeps the arm persisted when pre-removal snapshot list fails transiently during evaluation and recovers immediately', async () => {
        const store = mountStore();
        const ws = 'proj-transient-snapshot';
        const wsWake = 'proj-transient-wake';
        const targetId = 'wt-keep-on-list-fail';
        const arm = sampleChatArm({
          targetId,
          targetKind: 'work-entry',
          identity: { createdAt: ISO_NOW },
        });
        const wakeArm = sampleChatArm({
          targetId: 'wt-wake',
          targetKind: 'work-entry',
          state: 'awaiting-branch-confirmation',
          confirmationId: CONFIRMATION_ID,
          identity: { createdAt: ISO_NOW },
        });
        await store.set({
          mode: 'replace-workspace',
          workspaceId: ws,
          arms: [arm],
        });
        await store.set({
          mode: 'replace-workspace',
          workspaceId: wsWake,
          arms: [wakeArm],
        });
        await store.setArchiveOnMerge(ISO_NOW, []);

        let disarmCalls = 0;
        let failNextSnapshotList = false;
        let snapshotListFailed = false;
        let markSnapshotListFailed: (() => void) | undefined;
        const snapshotListFailedPromise = new Promise<void>((resolve) => {
          markSnapshotListFailed = resolve;
        });
        const baseSender = makeStoreSender(store);
        setDaemonWorkEntryAutoDeleteSenderForTests({
          ...baseSender,
          list: async (workspaceId, opts) => {
            if (workspaceId === ws && failNextSnapshotList) {
              failNextSnapshotList = false;
              snapshotListFailed = true;
              markSnapshotListFailed?.();
              throw new CanopyOperationError({
                kind: 'unavailable',
                message: 'transient daemon list failure before removal',
                retry: { kind: 'same_request', delayMs: 1_000 },
              });
            }
            return baseSender.list(workspaceId, opts);
          },
          disarm: async (workspaceId, id, signal) => {
            disarmCalls += 1;
            return baseSender.disarm(workspaceId, id, signal);
          },
        });

        let busyCalls = 0;
        const realNow = Date.now.bind(Date);
        let clockOffsetMs = 0;
        spies.push(
          jest
            .spyOn(Date, 'now')
            .mockImplementation(() => realNow() + clockOffsetMs),
          jest
            .spyOn(coworkWorkEntriesFile, 'readWorkEntriesFile')
            .mockImplementation((workspaceId) =>
              Promise.resolve({
                version: 1,
                entries:
                  workspaceId === ws
                    ? [
                        {
                          id: targetId,
                          title: 'Transient Snapshot Entry',
                          createdAt: ISO_NOW,
                        },
                      ]
                    : workspaceId === wsWake
                      ? [
                          {
                            id: 'wt-wake',
                            title: 'Wake Entry',
                            createdAt: ISO_NOW,
                          },
                        ]
                      : [],
              }),
            ),
          jest
            .spyOn(sidebarItems, 'readAllSidebarItemsSnapshot')
            .mockResolvedValue({
              file: {
                version: 1,
                items: [
                  {
                    id: ws,
                    name: 'Cowork',
                    type: 'cowork',
                    color: 'blue',
                    collapsed: false,
                    order: 0,
                  },
                  {
                    id: wsWake,
                    name: 'Wake',
                    type: 'cowork',
                    color: 'blue',
                    collapsed: false,
                    order: 1,
                  },
                ],
              },
              authority: 'ok',
              indexAuthority: 'ok',
              indexedWorkspaceIds: [ws, wsWake],
              indexedCoworkWorkspaceIds: [ws, wsWake],
              workspaceReads: new Map([
                [ws, { manifest: 'ok', worktrees: 'ok' }],
                [wsWake, { manifest: 'ok', worktrees: 'ok' }],
              ]),
              storedFields: [],
            }),
          jest
            .spyOn(windowSend, 'sendToAllWindows')
            .mockImplementation(() => undefined),
          jest
            .spyOn(autoArchive, 'workspaceTargetBusyReasons')
            .mockImplementation(() => {
              busyCalls += 1;
              // Pass 1 evaluate() calls waitingFor (1), Pass 2 evaluate()
              // calls waitingFor (2), attemptRemoval() calls waitingFor (3),
              // then late waitingFor (4) right before snapshot().
              if (busyCalls === 4) failNextSnapshotList = true;
              return Promise.resolve([]);
            }),
          jest
            .spyOn(getAutomationsService(), 'list')
            .mockResolvedValue({ activities: [], recentRuns: [] }),
          jest
            .spyOn(getResumeQueue(), 'initialize')
            .mockResolvedValue(undefined),
          jest.spyOn(getResumeQueue(), 'snapshot').mockReturnValue({
            version: 1,
            revision: 0,
            paused: false,
            entries: [],
          }),
        );

        const scheduler = startWorkEntryAutoDeleteScheduler();
        try {
          await new Promise((resolve) => setTimeout(resolve, 150));
          clockOffsetMs = 120_000;
          publishAutoDeleteActivity(
            'test-transient-snapshot',
            new Set([`${wsWake}\0wt-wake`]),
          );
          await Promise.race([
            snapshotListFailedPromise,
            new Promise((_resolve, reject) =>
              setTimeout(
                () =>
                  reject(
                    new Error('timed out waiting for pre-removal list failure'),
                  ),
                5_000,
              ),
            ),
          ]);
          await new Promise((resolve) => setTimeout(resolve, 100));

          expect(snapshotListFailed).toBe(true);
          expect(disarmCalls).toBe(0);
          expect((await store.list({ workspaceId: ws })).arms).toEqual([arm]);
        } finally {
          await scheduler.stop();
        }
      });
    });

    posix('real core-daemon socket authorization and round-trip', () => {
      const OWNER_SECRET = randomBytes(32);
      const OPERATIONS = [
        'core.workEntry.autoDelete.archiveOnMerge.get',
        'core.workEntry.autoDelete.archiveOnMerge.set',
        'core.workEntry.autoDelete.cancel',
        'core.workEntry.autoDelete.disarm',
        'core.workEntry.autoDelete.list',
        'core.workEntry.autoDelete.recordMergeAndArm',
        'core.workEntry.autoDelete.resolveBranch',
        'core.workEntry.autoDelete.set',
      ];
      let dataRoot: string;

      beforeEach(async () => {
        dataRoot = await realpath(
          await mkdtemp(join(tmpdir(), 'canopy-autodel-daemon-')),
        );
        await mkdir(join(dataRoot, 'workspaces', WORKSPACE_ID), {
          recursive: true,
        });
      });

      afterEach(async () => {
        await rm(dataRoot, { recursive: true, force: true, maxRetries: 5 });
      });

      const dataRootHash = (): string =>
        createHash('sha256').update(dataRoot).digest('hex');

      const start = (
        extra?: Pick<
          Parameters<typeof startCanopyDaemon>[0],
          'workEntryAutoDeleteBotGuard' | 'workEntryAutoDeleteConfinementLstat'
        >,
      ): Promise<RunningCanopyDaemon> =>
        startCanopyDaemon({
          dataRoot,
          runtimeMode: 'dev',
          buildVersion: 'test',
          brandId: 'canopy',
          secureDataRoot: join(dataRoot, 'secure'),
          coworkManagedDirName: '.canopy',
          environment: process.env,
          ownerSecret: OWNER_SECRET,
          ...extra,
        });

      async function connectPeer(
        descriptor: RunningCanopyDaemon['descriptor'],
        {
          desktopPeer = true,
          leased = true,
          leaseTag,
        }: { desktopPeer?: boolean; leased?: boolean; leaseTag?: string } = {},
      ): ReturnType<typeof connectCanopyClient> {
        const client = await connectCanopyClient({
          endpoint: {
            kind: 'socket',
            path: descriptor.endpoint.path,
            auth: {
              secret: await readFile(descriptor.tokenRef, 'utf8'),
              dataRootHash: dataRootHash(),
            },
          },
          ...(desktopPeer && {
            desktopPeerProof: (connectionId: string): string =>
              createCanopyDesktopPeerProof(
                OWNER_SECRET,
                connectionId,
                dataRootHash(),
              ),
          }),
          clientName: 'work-entry-auto-delete-golden',
          clientVersion: '0',
          definitions: {
            queries: {
              ...CORE_WORK_ENTRY_AUTO_DELETE_QUERY_DEFINITIONS,
            },
            instructions: {
              ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
              ...CORE_WORK_ENTRY_AUTO_DELETE_INSTRUCTION_DEFINITIONS,
            },
            streams: {},
          },
        });
        if (!leased) return client;
        const tag = leaseTag ?? (desktopPeer ? 'peer' : 'ordinary');
        CoreClientLeaseSchema.parse(
          await client.instruction('core.client.lease.acquire', {
            clientInstanceId: `work-entry-auto-delete-${tag}`,
            interfaceKind: 'desktop',
            label: 'Work entry auto-delete golden',
            interactive: false,
            foreground: false,
            renewalIntervalMs: 1000,
            _meta: {
              idempotencyKey: `work-entry-auto-delete-lease-${tag}`,
            },
          }),
        );
        return client;
      }

      it(
        'offers all eight core.workEntry.autoDelete.* operations only to the launching desktop peer, enforces leases on every query/instruction, and writes 0600 atomically',
        async () => {
          const daemon = await start();
          try {
            const desktop = await connectPeer(daemon.descriptor, {
              desktopPeer: true,
              leased: true,
            });
            const ordinary = await connectPeer(daemon.descriptor, {
              desktopPeer: false,
              leased: true,
            });
            const unleased = await connectPeer(daemon.descriptor, {
              desktopPeer: true,
              leased: false,
            });
            try {
              const offered = (client: {
                manifest: { operations: Iterable<string> };
              }): string[] =>
                [...client.manifest.operations]
                  .filter((name) =>
                    name.startsWith('core.workEntry.autoDelete.'),
                  )
                  .sort();

              // Handshake (`core.runtime.initialize`) precedes lease acquisition:
              // proven desktop peers see the operations; ordinary peers see none.
              expect(offered(desktop)).toEqual(OPERATIONS);
              expect(offered(unleased)).toEqual(OPERATIONS);
              expect(offered(ordinary)).toEqual([]);

              // Ordinary peer is refused before any read or write.
              await expect(
                ordinary.query('core.workEntry.autoDelete.list', {
                  workspaceId: WORKSPACE_ID,
                }),
              ).rejects.toThrow();
              await expect(
                ordinary.instruction('core.workEntry.autoDelete.set', {
                  mode: 'upsert',
                  workspaceId: WORKSPACE_ID,
                  targetId: TARGET_ID,
                  arm: sampleChatArm(),
                }),
              ).rejects.toThrow();

              // Unleased proven desktop peer is refused by the lease guard on
              // both queries and instructions.
              await expect(
                unleased.query('core.workEntry.autoDelete.list', {
                  workspaceId: WORKSPACE_ID,
                }),
              ).rejects.toThrow();
              await expect(
                unleased.query(
                  'core.workEntry.autoDelete.archiveOnMerge.get',
                  {},
                ),
              ).rejects.toThrow();
              await expect(
                unleased.instruction('core.workEntry.autoDelete.set', {
                  mode: 'upsert',
                  workspaceId: WORKSPACE_ID,
                  targetId: TARGET_ID,
                  arm: sampleChatArm(),
                }),
              ).rejects.toThrow();
              await expect(
                unleased.instruction('core.workEntry.autoDelete.cancel', {
                  requestId: randomUUID(),
                }),
              ).rejects.toThrow();

              // Proven leased desktop peer round-trips list, set, resolveBranch, disarm, and archiveOnMerge.
              expect(
                await desktop.query('core.workEntry.autoDelete.list', {
                  workspaceId: WORKSPACE_ID,
                }),
              ).toEqual({ arms: [] });

              const awaitingArm = sampleChatArm({
                state: 'awaiting-branch-confirmation',
                confirmationId: CONFIRMATION_ID,
                unmergedBranches: ['feat/auto-delete'],
              });
              await expect(
                desktop.instruction('core.workEntry.autoDelete.set', {
                  mode: 'upsert',
                  workspaceId: WORKSPACE_ID,
                  targetId: TARGET_ID,
                  arm: awaitingArm,
                }),
              ).resolves.toEqual({ arms: [awaitingArm] });

              const armsFile = join(
                dataRoot,
                'workspaces',
                WORKSPACE_ID,
                'work-entry-auto-delete.json',
              );
              expect((await stat(armsFile)).mode & 0o777).toBe(0o600);

              // Resolve branch confirmation atomically on the daemon.
              await expect(
                desktop.instruction('core.workEntry.autoDelete.resolveBranch', {
                  workspaceId: WORKSPACE_ID,
                  targetId: TARGET_ID,
                  answer: 'delete-branch',
                  confirmationId: CONFIRMATION_ID,
                }),
              ).resolves.toMatchObject({
                status: 'resolved',
                arm: {
                  targetId: TARGET_ID,
                  state: 'armed',
                  branchAnswer: 'delete-branch',
                },
              });

              // Disarm removes the arm and returns previousArm.
              await expect(
                desktop.instruction('core.workEntry.autoDelete.disarm', {
                  workspaceId: WORKSPACE_ID,
                  targetId: TARGET_ID,
                }),
              ).resolves.toMatchObject({
                disarmed: true,
                previousArm: {
                  targetId: TARGET_ID,
                  branchAnswer: 'delete-branch',
                },
              });
              expect(
                await desktop.query('core.workEntry.autoDelete.list', {
                  workspaceId: WORKSPACE_ID,
                }),
              ).toEqual({ arms: [] });

              // Archive-on-merge records round-trip with mode 0600.
              expect(
                await desktop.query(
                  'core.workEntry.autoDelete.archiveOnMerge.get',
                  {},
                ),
              ).toEqual({ records: null });
              await expect(
                desktop.instruction(
                  'core.workEntry.autoDelete.archiveOnMerge.set',
                  {
                    since: ISO_NOW,
                    handled: [
                      `${WORKSPACE_ID}/${TARGET_ID}/${ISO_NOW}/${MERGED_HEAD}`,
                    ],
                  },
                ),
              ).resolves.toEqual({
                records: {
                  version: 1,
                  since: ISO_NOW,
                  handled: [
                    `${WORKSPACE_ID}/${TARGET_ID}/${ISO_NOW}/${MERGED_HEAD}`,
                  ],
                },
              });
              const mergeFile = join(dataRoot, 'archive-on-merge.json');
              expect((await stat(mergeFile)).mode & 0o777).toBe(0o600);

              // Releasing the proven peer's lease immediately revokes dispatch.
              await desktop.instruction('core.client.lease.release', {
                reason: 'normal_shutdown',
              });
              await expect(
                desktop.query('core.workEntry.autoDelete.list', {
                  workspaceId: WORKSPACE_ID,
                }),
              ).rejects.toThrow();
              await expect(
                desktop.instruction('core.workEntry.autoDelete.set', {
                  mode: 'upsert',
                  workspaceId: WORKSPACE_ID,
                  targetId: TARGET_ID,
                  arm: sampleChatArm(),
                }),
              ).rejects.toThrow();
            } finally {
              await unleased.close();
              await ordinary.close();
              await desktop.close();
            }
          } finally {
            await daemon.stop('test');
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'cancels an in-flight write paused inside rename confinement over the real daemon socket and preserves the previous arm',
        async () => {
          const armsFile = join(
            dataRoot,
            'workspaces',
            WORKSPACE_ID,
            'work-entry-auto-delete.json',
          );
          let pauseOnRenameConfinement = false;
          let markEnteredConfinement: (() => void) | undefined;
          const enteredConfinement = new Promise<void>((resolve) => {
            markEnteredConfinement = resolve;
          });
          let releaseConfinement: (() => void) | undefined;
          const allowConfinementToFinish = new Promise<void>((resolve) => {
            releaseConfinement = resolve;
          });

          const daemon = await start({
            workEntryAutoDeleteConfinementLstat: async (targetPath) => {
              const stats = await lstat(targetPath);
              if (pauseOnRenameConfinement && targetPath === armsFile) {
                const entries = await readdir(dirname(targetPath));
                if (entries.some((name) => name.endsWith('.tmp'))) {
                  pauseOnRenameConfinement = false;
                  markEnteredConfinement?.();
                  await allowConfinementToFinish;
                }
              }
              return stats;
            },
          });
          try {
            const desktop = await connectPeer(daemon.descriptor, {
              desktopPeer: true,
              leased: true,
            });
            try {
              const initialArm = sampleChatArm();
              let markCancelAcked: (() => void) | undefined;
              const cancelAcked = new Promise<void>((resolve) => {
                markCancelAcked = resolve;
              });
              const observedInstruction: typeof desktop.instruction = async (
                ...args
              ) => {
                const result = await desktop.instruction(...args);
                if (args[0] === 'core.workEntry.autoDelete.cancel')
                  markCancelAcked?.();
                return result;
              };
              const observedClient = {
                identity: desktop.identity,
                signal: desktop.signal,
                close: (): Promise<void> => desktop.close(),
                manifest: desktop.manifest,
                query: desktop.query.bind(desktop),
                instruction: observedInstruction,
              };
              const session = {
                signal: desktop.signal,
                client: observedClient,
                lease: {
                  state: 'active' as const,
                  lease: null,
                  register: () => (): void => undefined,
                },
                close: (): Promise<void> => desktop.close(),
              };
              const route = workEntryAutoDeleteSender({
                selected: () => true,
                connections: () => ({
                  get: (): Promise<typeof session> => Promise.resolve(session),
                }),
                filesContext: () =>
                  Promise.resolve({
                    authorityId: 'desktop-test',
                    canonicalDataRoot: dataRoot,
                  }),
                sameDataRoot: () => Promise.resolve(true),
                health: {
                  isLatched: () => false,
                  enableConsumer: () => undefined,
                  noteFallback: () => undefined,
                },
                onLeaseActive: () => (): void => undefined,
                adoptOwner: () => Promise.resolve(null),
                isAnotherBuild: () => false,
              });

              await route.replaceWorkspace(WORKSPACE_ID, [initialArm]);
              expect(await route.list(WORKSPACE_ID)).toEqual([initialArm]);

              // Pause the second write inside rename confinement (after the
              // `.tmp` file is staged and after the pre-confinement check
              // passed), send wire cancel over the real socket, wait for the
              // daemon to ack the cancel, then let confinement finish: the
              // final post-confinement check before rename() must abort and
              // leave the previous arm intact with no leftover temp file.
              pauseOnRenameConfinement = true;
              const abortController = new AbortController();
              const cancelledArm = sampleChatArm({ targetId: 'wt-cancelled' });
              const pendingWrite = route.upsert(
                WORKSPACE_ID,
                'wt-cancelled',
                cancelledArm,
                abortController.signal,
              );
              await enteredConfinement;
              abortController.abort();
              await cancelAcked;
              releaseConfinement?.();

              await expect(pendingWrite).rejects.toMatchObject({
                name: 'AbortError',
              });
              expect(await route.list(WORKSPACE_ID)).toEqual([initialArm]);
              const remainingFiles = await readdir(dirname(armsFile));
              expect(
                remainingFiles.filter((name) => name.endsWith('.tmp')),
              ).toEqual([]);

              // Local connection teardown (`cancelled` without the dedicated
              // `cancelledBeforeCommit` code) while callerSignal is aborted
              // must report core.runtime.outcomeUnknown, never AbortError.
              let teardownReject: ((error: unknown) => void) | undefined;
              const makeSyntheticRoute = (
                runNonCancel: () => Promise<never>,
              ): DaemonWorkEntryAutoDeleteSender => {
                const syntheticInstruction: typeof desktop.instruction = (
                  ...args
                ) => {
                  if (args[0] === 'core.workEntry.autoDelete.cancel')
                    return desktop.instruction(...args);
                  return runNonCancel();
                };
                const syntheticClient = {
                  identity: desktop.identity,
                  signal: desktop.signal,
                  close: (): Promise<void> => Promise.resolve(),
                  manifest: desktop.manifest,
                  query: desktop.query.bind(desktop),
                  instruction: syntheticInstruction,
                };
                const syntheticSession = {
                  signal: desktop.signal,
                  client: syntheticClient,
                  lease: {
                    state: 'active' as const,
                    lease: null,
                    register: () => (): void => undefined,
                  },
                  close: (): Promise<void> => Promise.resolve(),
                };
                return workEntryAutoDeleteSender({
                  selected: () => true,
                  connections: () => ({
                    get: (): Promise<typeof syntheticSession> =>
                      Promise.resolve(syntheticSession),
                  }),
                  filesContext: () =>
                    Promise.resolve({
                      authorityId: 'desktop-test',
                      canonicalDataRoot: dataRoot,
                    }),
                  sameDataRoot: () => Promise.resolve(true),
                  health: {
                    isLatched: () => false,
                    enableConsumer: () => undefined,
                    noteFallback: () => undefined,
                  },
                  onLeaseActive: () => (): void => undefined,
                  adoptOwner: () => Promise.resolve(null),
                  isAnotherBuild: () => false,
                });
              };
              const teardownAbort = new AbortController();
              const teardownRoute = makeSyntheticRoute(
                () =>
                  new Promise<never>((_resolve, reject) => {
                    teardownReject = reject;
                  }),
              );
              const pendingTeardown = teardownRoute.upsert(
                WORKSPACE_ID,
                'wt-teardown',
                sampleChatArm({ targetId: 'wt-teardown' }),
                teardownAbort.signal,
              );
              await new Promise((resolve) => setTimeout(resolve, 10));
              teardownAbort.abort();
              teardownReject?.(
                new CanopyClientError({
                  kind: 'cancelled',
                  message: 'Desktop connection owner is closed.',
                  retry: { kind: 'never' },
                }),
              );
              await expect(pendingTeardown).rejects.toMatchObject({
                payload: {
                  kind: 'unavailable',
                  code: CANOPY_OUTCOME_UNKNOWN_CODE,
                  retry: { kind: 'never' },
                },
              });

              // Pre-submit lease release and lease moved refusals on an open
              // socket remain retryable `unavailable`, never outcomeUnknown.
              const leaseReleasedRoute = makeSyntheticRoute(() =>
                Promise.reject(
                  new CanopyClientError({
                    kind: 'cancelled',
                    message: 'The client lease was released.',
                    retry: { kind: 'never' },
                  }),
                ),
              );
              await expect(
                leaseReleasedRoute.upsert(
                  WORKSPACE_ID,
                  'wt-lease-rel',
                  sampleChatArm({ targetId: 'wt-lease-rel' }),
                ),
              ).rejects.toMatchObject({
                payload: {
                  kind: 'unavailable',
                  retry: { kind: 'same_request' },
                },
              });
              const leaseMovedRoute = makeSyntheticRoute(() =>
                Promise.reject(
                  new CanopyClientError({
                    kind: 'failed_precondition',
                    message: 'The client lease moved to another connection.',
                    retry: { kind: 'never' },
                  }),
                ),
              );
              await expect(
                leaseMovedRoute.upsert(
                  WORKSPACE_ID,
                  'wt-lease-moved',
                  sampleChatArm({ targetId: 'wt-lease-moved' }),
                ),
              ).rejects.toMatchObject({
                payload: {
                  kind: 'unavailable',
                  retry: { kind: 'same_request' },
                },
              });
            } finally {
              await desktop.close();
            }
          } finally {
            await daemon.stop('test');
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'aborts an in-flight write before rename if the admitting lease is released during confinement',
        async () => {
          const armsFile = join(
            dataRoot,
            'workspaces',
            WORKSPACE_ID,
            'work-entry-auto-delete.json',
          );
          let pauseOnRenameConfinement = false;
          let markEnteredConfinement: (() => void) | undefined;
          const enteredConfinement = new Promise<void>((resolve) => {
            markEnteredConfinement = resolve;
          });
          let releaseConfinement: (() => void) | undefined;
          const allowConfinementToFinish = new Promise<void>((resolve) => {
            releaseConfinement = resolve;
          });

          const daemon = await start({
            workEntryAutoDeleteConfinementLstat: async (targetPath) => {
              const stats = await lstat(targetPath);
              if (pauseOnRenameConfinement && targetPath === armsFile) {
                const entries = await readdir(dirname(targetPath));
                if (entries.some((name) => name.endsWith('.tmp'))) {
                  pauseOnRenameConfinement = false;
                  markEnteredConfinement?.();
                  await allowConfinementToFinish;
                }
              }
              return stats;
            },
          });
          try {
            const desktop = await connectPeer(daemon.descriptor, {
              desktopPeer: true,
              leased: true,
            });
            try {
              const initialArm = sampleChatArm();
              await desktop.instruction('core.workEntry.autoDelete.set', {
                mode: 'replace-workspace',
                workspaceId: WORKSPACE_ID,
                arms: [initialArm],
              });

              pauseOnRenameConfinement = true;
              const pendingWrite = desktop.instruction(
                'core.workEntry.autoDelete.set',
                {
                  mode: 'upsert',
                  workspaceId: WORKSPACE_ID,
                  targetId: 'wt-lease-lost',
                  arm: sampleChatArm({ targetId: 'wt-lease-lost' }),
                },
              );
              await enteredConfinement;
              await desktop.instruction('core.client.lease.release', {
                reason: 'normal_shutdown',
              });
              releaseConfinement?.();

              await expect(pendingWrite).rejects.toThrow();

              const verifier = await connectPeer(daemon.descriptor, {
                desktopPeer: true,
                leased: true,
                leaseTag: 'verifier',
              });
              try {
                // `list` awaits the store's FIFO write queue, guaranteeing the
                // aborted write's catch/rm cleanup has completed on the daemon.
                expect(
                  await verifier.query('core.workEntry.autoDelete.list', {
                    workspaceId: WORKSPACE_ID,
                  }),
                ).toEqual({ arms: [initialArm] });
              } finally {
                await verifier.close();
              }
              const remainingFiles = await readdir(dirname(armsFile));
              expect(
                remainingFiles.filter((name) => name.endsWith('.tmp')),
              ).toEqual([]);
            } finally {
              await desktop.close();
            }
          } finally {
            await daemon.stop('test');
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'admits wire cancel via bounded headroom on a saturated socket while keeping lease and peer checks intact',
        async () => {
          const armsFile = join(
            dataRoot,
            'workspaces',
            WORKSPACE_ID,
            'work-entry-auto-delete.json',
          );
          let pauseOnRenameConfinement = false;
          let markEnteredConfinement: (() => void) | undefined;
          const enteredConfinement = new Promise<void>((resolve) => {
            markEnteredConfinement = resolve;
          });
          let releaseConfinement: (() => void) | undefined;
          const allowConfinementToFinish = new Promise<void>((resolve) => {
            releaseConfinement = resolve;
          });

          const daemon = await start({
            workEntryAutoDeleteConfinementLstat: async (targetPath) => {
              const stats = await lstat(targetPath);
              if (pauseOnRenameConfinement && targetPath === armsFile) {
                const entries = await readdir(dirname(targetPath));
                if (entries.some((name) => name.endsWith('.tmp'))) {
                  pauseOnRenameConfinement = false;
                  markEnteredConfinement?.();
                  await allowConfinementToFinish;
                }
              }
              return stats;
            },
          });
          try {
            const desktop = await connectPeer(daemon.descriptor, {
              desktopPeer: true,
              leased: true,
            });
            const unleasedDesktop = await connectPeer(daemon.descriptor, {
              desktopPeer: true,
              leased: false,
            });
            try {
              // Unleased desktop peer must still be refused on cancel even
              // though cancel has limit-exempt headroom.
              await expect(
                unleasedDesktop.instruction(
                  'core.workEntry.autoDelete.cancel',
                  {
                    requestId: randomUUID(),
                  },
                ),
              ).rejects.toMatchObject({
                payload: { kind: 'not_found' },
              });

              const initialArm = sampleChatArm();
              let markCancelAcked: (() => void) | undefined;
              const cancelAcked = new Promise<void>((resolve) => {
                markCancelAcked = resolve;
              });
              const observedInstruction: typeof desktop.instruction = async (
                ...args
              ) => {
                const result = await desktop.instruction(...args);
                if (args[0] === 'core.workEntry.autoDelete.cancel')
                  markCancelAcked?.();
                return result;
              };
              const observedClient = {
                identity: desktop.identity,
                signal: desktop.signal,
                close: (): Promise<void> => desktop.close(),
                manifest: desktop.manifest,
                query: desktop.query.bind(desktop),
                instruction: observedInstruction,
              };
              const session = {
                signal: desktop.signal,
                client: observedClient,
                lease: {
                  state: 'active' as const,
                  lease: null,
                  register: () => (): void => undefined,
                },
                close: (): Promise<void> => desktop.close(),
              };
              const route = workEntryAutoDeleteSender({
                selected: () => true,
                connections: () => ({
                  get: (): Promise<typeof session> => Promise.resolve(session),
                }),
                filesContext: () =>
                  Promise.resolve({
                    authorityId: 'desktop-test',
                    canonicalDataRoot: dataRoot,
                  }),
                sameDataRoot: () => Promise.resolve(true),
                health: {
                  isLatched: () => false,
                  enableConsumer: () => undefined,
                  noteFallback: () => undefined,
                },
                onLeaseActive: () => (): void => undefined,
                adoptOwner: () => Promise.resolve(null),
                isAnotherBuild: () => false,
              });

              await route.replaceWorkspace(WORKSPACE_ID, [initialArm]);

              // Pause a second write inside rename confinement (1 active
              // request holding the store's FIFO write queue), then saturate
              // the connection with 127 queued `list` requests (= 128 total,
              // matching DEFAULT_MAX_ACTIVE_REQUESTS).
              pauseOnRenameConfinement = true;
              const abortController = new AbortController();
              const pendingWrite = route.upsert(
                WORKSPACE_ID,
                'wt-saturated-cancel',
                sampleChatArm({ targetId: 'wt-saturated-cancel' }),
                abortController.signal,
              );
              await enteredConfinement;

              const queuedLists = Array.from({ length: 127 }, () =>
                desktop.query('core.workEntry.autoDelete.list', {
                  workspaceId: WORKSPACE_ID,
                }),
              );
              // Confirm the socket is genuinely saturated for ordinary ops.
              let overflowRejected = false;
              const deadline = Date.now() + 5_000;
              while (Date.now() < deadline && !overflowRejected) {
                try {
                  await desktop.query('core.workEntry.autoDelete.list', {
                    workspaceId: WORKSPACE_ID,
                  });
                } catch (error) {
                  if (
                    typeof error === 'object' &&
                    error !== null &&
                    Reflect.get(Reflect.get(error, 'payload') ?? {}, 'kind') ===
                      'resource_exhausted'
                  ) {
                    overflowRejected = true;
                    break;
                  }
                  throw error;
                }
              }
              expect(overflowRejected).toBe(true);

              // Cancel must still be served on the saturated socket and abort
              // the paused write before rename().
              abortController.abort();
              await cancelAcked;
              releaseConfinement?.();

              await expect(pendingWrite).rejects.toMatchObject({
                name: 'AbortError',
              });
              const listResults = await Promise.all(queuedLists);
              expect(listResults[0]).toEqual({ arms: [initialArm] });
              expect(await route.list(WORKSPACE_ID)).toEqual([initialArm]);
              const remainingFiles = await readdir(dirname(armsFile));
              expect(
                remainingFiles.filter((name) => name.endsWith('.tmp')),
              ).toEqual([]);
            } finally {
              await unleasedDesktop.close();
              await desktop.close();
            }
          } finally {
            await daemon.stop('test');
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'distinguishes pre-submit deadline_exceeded from post-submit core.runtime.outcomeUnknown across rename()',
        async () => {
          const armsFile = join(
            dataRoot,
            'workspaces',
            WORKSPACE_ID,
            'work-entry-auto-delete.json',
          );
          let pausePhase: 'none' | 'confinement' | 'rename' = 'none';
          let renameCalls = 0;
          let markPaused: (() => void) | undefined;
          let paused = new Promise<void>((resolve) => {
            markPaused = resolve;
          });
          let releasePaused: (() => void) | undefined;
          let allowResume = new Promise<void>((resolve) => {
            releasePaused = resolve;
          });
          const resetPause = (): void => {
            paused = new Promise<void>((resolve) => {
              markPaused = resolve;
            });
            allowResume = new Promise<void>((resolve) => {
              releasePaused = resolve;
            });
          };

          const module = createCoreWorkEntryAutoDeleteModule({
            dataRoot,
            platform: process.platform,
            guardBotStorage: () => Promise.resolve(),
            warn: () => undefined,
            confinementLstat: async (targetPath) => {
              const stats = await lstat(targetPath);
              if (pausePhase === 'confinement' && targetPath === armsFile) {
                const entries = await readdir(dirname(targetPath));
                if (entries.some((name) => name.endsWith('.tmp'))) {
                  pausePhase = 'none';
                  markPaused?.();
                  await allowResume;
                }
              }
              return stats;
            },
            renameFile: async (from, to) => {
              renameCalls += 1;
              if (pausePhase === 'rename' && to === armsFile) {
                pausePhase = 'none';
                markPaused?.();
                await allowResume;
              }
              await rename(from, to);
            },
          });
          const dispatcher = createCanopyDispatcher({
            profile: 'core',
            definitions: module.definitions,
            handlers: module.handlers,
          });
          const desktopCaller = {
            principalId: 'desktop-main',
            clientInstanceId: 'electron-main:test',
            authorityId: 'desktop-test',
            interfaceKind: 'desktop' as const,
            dispatchTagPrincipal: 'local-desktop',
            grants: [
              CORE_WORK_ENTRY_AUTO_DELETE_GRANTS.read,
              CORE_WORK_ENTRY_AUTO_DELETE_GRANTS.write,
            ],
          };

          const initialArm = sampleChatArm();
          await dispatcher.instruction(
            'core.workEntry.autoDelete.set',
            {
              mode: 'replace-workspace',
              workspaceId: WORKSPACE_ID,
              arms: [initialArm],
            },
            { caller: desktopCaller },
          );

          // 1. Pre-submit deadline expiry (paused during confinement before
          //    rename): returns deadline_exceeded, rename never runs, prior
          //    arm survives, temp file is cleaned up.
          const renamesBeforePreSubmit = renameCalls;
          resetPause();
          pausePhase = 'confinement';
          const preSubmitWrite = dispatcher.instruction(
            'core.workEntry.autoDelete.set',
            {
              mode: 'upsert',
              workspaceId: WORKSPACE_ID,
              targetId: 'wt-pre-submit-deadline',
              arm: sampleChatArm({ targetId: 'wt-pre-submit-deadline' }),
            },
            {
              caller: desktopCaller,
              metadata: {
                deadlineAt: new Date(Date.now() + 200).toISOString(),
              },
            },
          );
          await paused;
          await expect(preSubmitWrite).rejects.toMatchObject({
            payload: { kind: 'deadline_exceeded' },
          });
          releasePaused?.();
          expect(
            await dispatcher.query(
              'core.workEntry.autoDelete.list',
              { workspaceId: WORKSPACE_ID },
              { caller: desktopCaller },
            ),
          ).toEqual({ arms: [initialArm] });
          expect(renameCalls).toBe(renamesBeforePreSubmit);
          expect(
            (await readdir(dirname(armsFile))).filter((name) =>
              name.endsWith('.tmp'),
            ),
          ).toEqual([]);

          // 2. Post-submit deadline expiry (paused inside rename after
          //    markDispatched): returns unavailable /
          //    core.runtime.outcomeUnknown (retry: never) instead of
          //    deadline_exceeded, and once rename completes the new arm is
          //    persisted so callers reconcile against disk.
          const committedArm = sampleChatArm({
            targetId: 'wt-post-submit-deadline',
          });
          resetPause();
          pausePhase = 'rename';
          const postSubmitWrite = dispatcher.instruction(
            'core.workEntry.autoDelete.set',
            {
              mode: 'upsert',
              workspaceId: WORKSPACE_ID,
              targetId: 'wt-post-submit-deadline',
              arm: committedArm,
            },
            {
              caller: desktopCaller,
              metadata: {
                deadlineAt: new Date(Date.now() + 200).toISOString(),
              },
            },
          );
          await paused;
          await expect(postSubmitWrite).rejects.toMatchObject({
            payload: {
              kind: 'unavailable',
              code: CANOPY_OUTCOME_UNKNOWN_CODE,
              retry: { kind: 'never' },
            },
          });
          releasePaused?.();
          expect(
            await dispatcher.query(
              'core.workEntry.autoDelete.list',
              { workspaceId: WORKSPACE_ID },
              { caller: desktopCaller },
            ),
          ).toEqual({ arms: [initialArm, committedArm] });
        },
        TEST_TIMEOUT_MS,
      );
    });
  });
}
