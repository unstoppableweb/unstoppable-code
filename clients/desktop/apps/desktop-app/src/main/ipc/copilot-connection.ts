import { BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import {
  IPC_CHANNELS,
  type CopilotConnectionStatus,
} from '@canopy/desktop-shared/types';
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
import { broadcastModelRegistryUpdated } from '../models/model-registry';
import { notifyModelCatalogChanged } from '../remote-projection/agent-catalog-compatibility';

/*
 * CAN-9909 (Option A): core-daemon admits, serializes, cancels and times out
 * every Copilot setup and read attempt (`worker.agent.copilotConnection.*`);
 * a status read stays main's own read of its connection record. Main runs
 * each attempt only under the daemon's ticket, through
 * `copilot/connection.ts`, and stays the only holder of the Copilot
 * credential. See `copilot/daemon-copilot-connection-route.ts`.
 */

const running = new Set<Promise<unknown>>();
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

/** The window's key on the daemon: an id, never a credential. */
function ownerKey(event: IpcMainInvokeEvent): string {
  return `window:${event.sender.id}`;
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

/**
 * One `main.log` line for a connect that ended without connecting
 * (CAN-7884): the step it stopped at, its catalog code when it is a known
 * outcome, the names of the error and its cause, and its system code. Never
 * the message, which can carry a path or a provider response, and never a
 * token. A cancel leaves no line.
 */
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
  } catch {
    /* Logging must never change the rejection. */
  }
}

function publish(): void {
  broadcastModelRegistryUpdated();
  void notifyModelCatalogChanged().catch(() => undefined);
}

export async function shutdownCopilotConnections(): Promise<void> {
  shuttingDown = true;
  const stopping = peekCopilotConnectionDaemonRoute()?.abortAll();
  const { shutdownCopilotRuntimes } = await import('../copilot/connection');
  await Promise.allSettled([
    shutdownCopilotRuntimes(),
    stopping,
    ...Array.from(running),
  ]);
}

export function registerCopilotConnectionHandlers(): void {
  // Status stays in main: it reads only main's own connection record, which
  // the daemon never refuses, so it answers as before while the daemon is
  // unreachable (CAN-9909 review I5).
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
          // A temporary catalog failure does not undo a confirmed account sign-in.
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
  registerIpcHandler(IPC_CHANNELS.copilotConnectionDisconnect, (event) =>
    owned(event, 'disconnect', async () => {
      const { disconnectCopilot } = await import('../copilot/connection');
      await disconnectCopilot();
      publish();
    }),
  );
}
