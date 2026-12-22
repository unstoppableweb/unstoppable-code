import {
  IPC_CHANNELS,
  type WorkerCardData,
} from '@canopy/desktop-shared/types';
import type { WindowAccessors } from './index';
import { registerIpcHandler } from './register';
import { sendToWindow } from '../lib/window-send';
import { getClaudeWorkerSessionService } from '../integration/claude-worker-session-service';
import {
  createDaemonWorkersIpcBridge,
  setActiveDaemonWorkersIpcBridge,
} from '../canopy-runtime/daemon-workers-ipc-bridge';
import { onDaemonOwnerQuit } from '../canopy-runtime/electron-daemon-owner';

export function registerWorkerHandlers(
  accessors: Pick<WindowAccessors, 'getMainWindow' | 'getAppAdvisorWindow'>,
): void {
  const service = getClaudeWorkerSessionService();
  const daemonBridge = createDaemonWorkersIpcBridge({ local: service });
  daemonBridge.setSender((channel, payload) => {
    sendToWindow(accessors.getMainWindow(), channel, payload);
    sendToWindow(accessors.getAppAdvisorWindow(), channel, payload);
  });
  service.setEventSender((channel, payload) => {
    daemonBridge.forwardLocalEvent(channel, payload);
  });
  setActiveDaemonWorkersIpcBridge(daemonBridge);
  onDaemonOwnerQuit(() => {
    daemonBridge.dispose();
    setActiveDaemonWorkersIpcBridge(undefined);
  });

  registerIpcHandler<[], WorkerCardData[]>(IPC_CHANNELS.workersList, () =>
    daemonBridge.listWorkers(),
  );
  registerIpcHandler<[string], void>(
    IPC_CHANNELS.workerCancel,
    async (_event, workerId) => {
      await daemonBridge.cancelWorker(workerId);
    },
  );
  registerIpcHandler<[string], void>(
    IPC_CHANNELS.workerRetry,
    async (_event, workerId) => {
      await daemonBridge.retryWorker(workerId);
    },
  );
}
