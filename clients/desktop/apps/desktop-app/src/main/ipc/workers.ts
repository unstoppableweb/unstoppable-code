import {
  IPC_CHANNELS,
  type WorkerCardData,
} from '@canopy/desktop-shared/types';
import type { WindowAccessors } from './index';
import { registerIpcHandler } from './register';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import {
  PairedChatRefusedError,
  pairedTaskRowOpen,
} from '../remote-control/host/paired-chat-access';
import { sendToWindow } from '../lib/window-send';
import {
  createDaemonWorkersIpcBridge,
  setActiveDaemonWorkersIpcBridge,
} from '../canopy-runtime/daemon-workers-ipc-bridge';
import { onDaemonOwnerQuit } from '../canopy-runtime/electron-daemon-owner';

export function registerWorkerHandlers(
  accessors: Pick<WindowAccessors, 'getMainWindow' | 'getAppAdvisorWindow'>,
): void {
  const daemonBridge = createDaemonWorkersIpcBridge();
  daemonBridge.setSender((channel, payload) => {
    sendToWindow(accessors.getMainWindow(), channel, payload);
    sendToWindow(accessors.getAppAdvisorWindow(), channel, payload);
  });
  setActiveDaemonWorkersIpcBridge(daemonBridge);
  onDaemonOwnerQuit(() => {
    daemonBridge.dispose();
    setActiveDaemonWorkersIpcBridge(undefined);
  });

  registerIpcHandler<[], WorkerCardData[]>(
    IPC_CHANNELS.workersList,
    async (event) => {
      const workers = await daemonBridge.listWorkers();
      return isRemoteBridgeSender(event.sender)
        ? workers.filter(pairedTaskRowOpen)
        : workers;
    },
  );
  const assertWorkerOpen = async (
    sender: { readonly id: number },
    workerId: string,
  ): Promise<void> => {
    if (!isRemoteBridgeSender(sender)) return;
    const workers = await daemonBridge.listWorkers();
    if (
      workers.some(
        (worker) => worker.workerId === workerId && !pairedTaskRowOpen(worker),
      )
    )
      throw new PairedChatRefusedError();
  };
  registerIpcHandler<[string], void>(
    IPC_CHANNELS.workerCancel,
    async (event, workerId) => {
      await assertWorkerOpen(event.sender, workerId);
      await daemonBridge.cancelWorker(workerId);
    },
  );
  registerIpcHandler<[string], void>(
    IPC_CHANNELS.workerRetry,
    async (event, workerId) => {
      await assertWorkerOpen(event.sender, workerId);
      await daemonBridge.retryWorker(workerId);
    },
  );
}
