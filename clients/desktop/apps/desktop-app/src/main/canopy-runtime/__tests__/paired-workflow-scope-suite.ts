import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import * as watcherService from '../../app-advisor/watchers';
import { respondToLiveChatQuestion } from '../../chat-questions/respond';
import * as chatWaits from '../../chat-waits/desktop-chat-waits';
import { registerAppAdvisorWatcherHandlers } from '../../ipc/app-advisor-watchers';
import { registerIpcHandler } from '../../ipc/register';
import { registerWorkerHandlers } from '../../ipc/workers';
import * as watcherStoreRoute from '../../lib/daemon-watcher-store-route';
import { pairedPushPayload } from '../../remote-control/host/paired-chat-access';
import * as delegationControl from '../daemon-delegation-control-route';
import * as workersBridge from '../daemon-workers-ipc-bridge';
import * as daemonOwner from '../electron-daemon-owner';
import {
  describePairedDevice,
  SCOPE,
  WORKFLOW,
  type Fields,
} from './paired-device-fixture';

export function registerPairedWorkflowScopeSuite(): void {
  describePairedDevice(
    "a workflow assistant's task and a paired device (CAN-9910)",
    (device) => {
      const { handlers, ownWindow, invoke } = device;

      it("keeps a workflow assistant's helpers, workers, watchers and questions on this computer", async () => {
        const chat = (scope: object): Fields => ({
          kind: 'worktree_chat',
          ...scope,
          chatId: 'chat-1',
        });
        const workers = [
          { workerId: 'own', ...WORKFLOW },
          { workerId: 'shop', ...SCOPE },
        ];
        const watchers = [
          { id: 'own', target: chat(SCOPE), destination: chat(WORKFLOW) },
          { id: 'shop', target: chat(SCOPE), destination: chat(SCOPE) },
        ];
        const cancelWorker = jest.fn(() => Promise.resolve());
        const deleteWatcher = jest.fn(() => Promise.resolve(true));
        const nothing = (): void => undefined;
        jest.spyOn(daemonOwner, 'onDaemonOwnerQuit').mockReturnValue(undefined);
        jest
          .spyOn(watcherStoreRoute, 'serveWatcherControlRequests')
          .mockReturnValue(undefined);
        jest
          .spyOn(workersBridge, 'createDaemonWorkersIpcBridge')
          .mockReturnValue({
            setSender: nothing,
            listWorkers: () => Promise.resolve(workers),
            cancelWorker,
          } as never);
        jest
          .spyOn(watcherService, 'getAppAdvisorWatcherService')
          .mockReturnValue({
            configure: nothing,
            list: () => Promise.resolve(watchers),
            deleteWatcher,
          } as never);
        jest.spyOn(chatWaits, 'getDesktopChatWaits').mockReturnValue({
          observe: nothing,
          scopeOf: () => ({
            workspaceId: WORKFLOW.projectId,
            worktreeId: WORKFLOW.worktreeId,
            chatId: 'chat-1',
          }),
        } as never);
        const stop = jest
          .spyOn(delegationControl, 'stopDelegationInDaemon')
          .mockResolvedValue({ ok: true });
        jest
          .spyOn(delegationControl, 'selectDaemonDelegationControl')
          .mockReturnValue(true);
        const windows = {
          getMainWindow: (): null => null,
          getAppAdvisorWindow: (): null => null,
        };
        registerWorkerHandlers(windows);
        registerAppAdvisorWatcherHandlers(windows as never);

        await expect(invoke(IPC_CHANNELS.workersList)).resolves.toEqual([
          workers[1],
        ]);
        await expect(
          invoke(IPC_CHANNELS.workerCancel, 'own'),
        ).rejects.toThrow();
        await invoke(IPC_CHANNELS.workerCancel, 'shop');
        expect(cancelWorker.mock.calls).toEqual([['shop']]);
        await expect(
          invoke(IPC_CHANNELS.appAdvisorWatchersList),
        ).resolves.toEqual([watchers[1]]);
        await expect(
          invoke(IPC_CHANNELS.appAdvisorWatcherDelete, { watcherId: 'own' }),
        ).resolves.toMatchObject({ ok: false });
        expect(deleteWatcher).not.toHaveBeenCalled();
        await expect(
          respondToLiveChatQuestion(
            'own',
            { kind: 'dismiss' },
            { remoteController: true },
          ),
        ).resolves.toEqual({ status: 'not_found' });
        const stopped = { chatId: 'chat-1', delegationId: 'del-1' };
        await expect(
          invoke(IPC_CHANNELS.managedDelegationStop, {
            ...WORKFLOW,
            ...stopped,
          }).catch(() => ({ ok: false })),
        ).resolves.toMatchObject({ ok: false });
        expect(stop).not.toHaveBeenCalled();
        await invoke(IPC_CHANNELS.managedDelegationStop, {
          ...SCOPE,
          ...stopped,
        });
        expect(stop).toHaveBeenCalledTimes(1);
        expect(pairedPushPayload(watchers)).toEqual({ payload: [watchers[1]] });
      });

      it.each<[string, readonly unknown[]]>([
        ['at the top', [WORKFLOW]],
        [
          'in other letters',
          [{ worktreeId: WORKFLOW.worktreeId.toUpperCase() }],
        ],
        ['by itself', ['shop', WORKFLOW.worktreeId]],
        ['in a second argument', [SCOPE, { target: WORKFLOW }]],
        ['in a batch', [{ worktrees: [SCOPE, WORKFLOW] }]],
        ['as a source', [{ ...SCOPE, sourceWorktreeId: WORKFLOW.worktreeId }]],
      ])(
        "refuses a paired device any channel that names a workflow assistant's task %s",
        async (_where, args) => {
          const served = jest.fn(() => 'served');
          registerIpcHandler('test:any', served);
          const call = (from: object, ...sent: readonly unknown[]): unknown =>
            handlers.get('test:any')?.({ sender: from }, ...sent);
          await expect(call(device.sender, ...args)).rejects.toThrow(
            "isn't available",
          );
          expect(served).not.toHaveBeenCalled();
          await expect(call(device.sender, SCOPE)).resolves.toBe('served');
          await expect(call(ownWindow, { scope: WORKFLOW })).resolves.toBe(
            'served',
          );
        },
      );
    },
  );
}
