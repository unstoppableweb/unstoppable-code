import { BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import {
  IPC_CHANNELS,
  type CopilotConnectionStatus,
} from '@canopy/desktop-shared/types';
import {
  COPILOT_SERVICE_REPAIRS,
  type CopilotServiceRepair,
} from '@canopy/desktop-shared/types/copilot-connection';
import type { WorkerAgentCopilotConnectionAction } from '@canopy/protocol/canopy-core';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import { readCopilotSetupStep } from '@canopy/desktop-shared/node/copilot/setup-step';
import { registerIpcHandler } from './register';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { sendToWebContents } from '../lib/web-contents-send';
import {
  getCopilotConnectionDaemonRoute,
  peekCopilotConnectionDaemonRoute,
} from '../copilot/daemon-copilot-connection-access';
import type { CopilotServiceRepairs } from '../copilot/service-repair';
import { broadcastModelRegistryUpdated } from '../models/model-registry';
import { notifyModelCatalogChanged } from '../remote-projection/agent-catalog-compatibility';

const running = new Set<Promise<unknown>>();
const serviceRepairsEnd = new AbortController();
let shuttingDown = false;

function assertOwner(event: IpcMainInvokeEvent): void {
  if (
    shuttingDown ||
    event.sender.isDestroyed() ||
    event.senderFrame !== event.sender.mainFrame ||
    !BrowserWindow.fromWebContents(event.sender)
  )
    throw new Error('Copilot setup window is unavailable.');
}

function ownerKey(event: IpcMainInvokeEvent): string {
  return `window:${event.sender.id}`;
}

function serviceRepair(value: unknown): CopilotServiceRepair {
  const repair = COPILOT_SERVICE_REPAIRS.find((known) => known === value);
  if (!repair) throw new Error('Unknown background service repair.');
  return repair;
}

async function serviceRepairs(): Promise<CopilotServiceRepairs> {
  const { getCopilotServiceRepairs } =
    await import('../copilot/service-repair-access');
  return getCopilotServiceRepairs(serviceRepairsEnd.signal);
}

async function owned<T>(
  event: IpcMainInvokeEvent,
  action: WorkerAgentCopilotConnectionAction,
  run: (
    signal: AbortSignal,
    progress: (status: CopilotConnectionStatus) => void,
  ) => Promise<T>,
): Promise<T> {
  assertOwner(event);
  const owner = event.sender;
  const gone = new AbortController();
  const stop = (): void => gone.abort();
  owner.once('destroyed', stop);
  owner.once('render-process-gone', stop);
  owner.once('did-start-navigation', stop);
  const done = getCopilotConnectionDaemonRoute().run(
    ownerKey(event),
    action,
    (signal) => {
      assertOwner(event);
      return run(signal, (status) => {
        if (!owner.isDestroyed() && !signal.aborted)
          sendToWebContents(
            owner,
            IPC_CHANNELS.copilotConnectionProgress,
            status,
          );
      });
    },
    { stop: gone.signal },
  );
  const tracked = done.catch(() => undefined);
  running.add(tracked);
  try {
    return await done;
  } finally {
    running.delete(tracked);
    owner.off('destroyed', stop);
    owner.off('render-process-gone', stop);
    owner.off('did-start-navigation', stop);
  }
}

const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,39}$/;

function logConnectFailure(error: unknown, change: boolean): void {
  try {
    const name: unknown = Reflect.get(Object(error), 'name');
    if (name === 'AbortError') return;
    const code: unknown = Reflect.get(Object(error), 'code');
    const cause: unknown = Reflect.get(Object(error), 'cause');
    const causeName: unknown =
      cause === undefined ? undefined : Reflect.get(Object(cause), 'name');
    logMainProcessWarn('[copilot] connect failed', {
      action: change ? 'change-account' : 'connect',
      step: readCopilotSetupStep(error) ?? 'preparing',
      outcome: readErrorClassification(error)?.code ?? 'unexpected',
      name:
        typeof name === 'string' && ERROR_NAME.test(name) ? name : undefined,
      code:
        typeof code === 'string' && ERROR_CODE.test(code) ? code : undefined,
      causeName:
        typeof causeName === 'string' && ERROR_NAME.test(causeName)
          ? causeName
          : undefined,
    });
  } catch {}
}

function publish(): void {
  broadcastModelRegistryUpdated();
  void notifyModelCatalogChanged().catch(() => undefined);
}

export async function shutdownCopilotConnections(): Promise<void> {
  shuttingDown = true;
  serviceRepairsEnd.abort();
  const stopping = peekCopilotConnectionDaemonRoute()?.abortAll();
  const { shutdownCopilotRuntimes } = await import('../copilot/connection');
  await Promise.allSettled([
    shutdownCopilotRuntimes(),
    stopping,
    ...Array.from(running),
  ]);
}

export function registerCopilotConnectionHandlers(): void {
  registerIpcHandler(IPC_CHANNELS.copilotConnectionStatus, async (event) => {
    assertOwner(event);
    const { copilotConnectionStatus } = await import('../copilot/connection');
    return copilotConnectionStatus();
  });
  registerIpcHandler(IPC_CHANNELS.copilotConnectionModels, (event) =>
    owned(event, 'models', async (signal) => {
      const { listCopilotModels } = await import('../copilot/connection');
      const models = await listCopilotModels(signal);
      publish();
      return models;
    }),
  );
  registerIpcHandler(IPC_CHANNELS.copilotConnectionAccount, (event) =>
    owned(event, 'account', async () => {
      const { readCopilotAccount } = await import('../copilot/connection');
      return readCopilotAccount();
    }),
  );
  const connect = (
    event: IpcMainInvokeEvent,
    change: boolean,
  ): Promise<CopilotConnectionStatus> =>
    owned(
      event,
      change ? 'changeAccount' : 'connect',
      async (signal, progress) => {
        const { connectCopilot, listCopilotModels } =
          await import('../copilot/connection');
        try {
          const status = await connectCopilot(signal, progress, change);
          await listCopilotModels(signal).catch(() => undefined);
          return status;
        } catch (error) {
          logConnectFailure(error, change);
          throw error;
        } finally {
          publish();
        }
      },
    );
  registerIpcHandler(IPC_CHANNELS.copilotConnectionConnect, (event) =>
    connect(event, false),
  );
  registerIpcHandler(IPC_CHANNELS.copilotConnectionChangeAccount, (event) =>
    connect(event, true),
  );
  registerIpcHandler(IPC_CHANNELS.copilotConnectionCancel, async (event) => {
    assertOwner(event);
    await getCopilotConnectionDaemonRoute().cancel(ownerKey(event));
  });
  registerIpcHandler(
    IPC_CHANNELS.copilotConnectionRepairCheck,
    async (event, value: unknown) => {
      assertOwner(event);
      const repair = serviceRepair(value);
      return (await serviceRepairs()).check(repair);
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.copilotConnectionRepair,
    async (event, value: unknown) => {
      assertOwner(event);
      const repair = serviceRepair(value);
      const pending = serviceRepairs().then((repairs) =>
        repairs.repair(repair),
      );
      running.add(pending);
      try {
        const outcome = await pending;
        if (outcome === 'done') publish();
        return outcome;
      } finally {
        running.delete(pending);
      }
    },
  );
  registerIpcHandler(IPC_CHANNELS.copilotConnectionDisconnect, (event) =>
    owned(event, 'disconnect', async () => {
      const { disconnectCopilot } = await import('../copilot/connection');
      await disconnectCopilot();
      publish();
    }),
  );
}
