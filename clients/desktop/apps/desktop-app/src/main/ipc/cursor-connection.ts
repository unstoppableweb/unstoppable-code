import { CursorModelAuthenticationError } from '../cursor/model-discovery-error';
import { getObservabilityService } from '../observability';
import { BrowserWindow, type WebContents } from 'electron';
import {
  IPC_CHANNELS,
  initCursorModels,
  type CursorAccount,
  type CursorAccountIntent,
  type CursorConnectionStatus,
  type CursorModelEntry,
  type CursorSignInClient,
} from '@canopy/desktop-shared/types';
import { registerIpcHandler } from './register';
import { broadcastModelRegistryUpdated } from '../models/model-registry';
import { refreshCursorRuntimeAvailability } from '../cursor/runtime-availability';
import { sendToWebContents } from '../lib/web-contents-send';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { resolveRemoteBridgeSender } from '../remote-control/host/bridge-window';
import {
  assertCursorSignInReachable,
  readCursorSignInOptions,
  type CursorSignInOptions,
} from '../cursor/sign-in-link';
let shuttingDown = false;
async function stopModelDiscovery(): Promise<void> {
  getObservabilityService().invalidateCursorUsage();
  const { invalidateCursorModels } = await import('../cursor/models');
  await invalidateCursorModels();
}
const active = new Map<
  number,
  { controller: AbortController; done: Promise<CursorConnectionStatus> }
>();
const probes = new Set<{
  controller: AbortController;
  done: Promise<unknown>;
}>();
interface SharedAccountRead {
  controller: AbortController;
  done: Promise<CursorAccount | null>;
  waiters: number;
}
let accountRead: SharedAccountRead | undefined;

function startAccountRead(
  read: (signal: AbortSignal) => Promise<CursorAccount | null>,
): SharedAccountRead {
  const controller = new AbortController();
  const shared: SharedAccountRead = {
    controller,
    done: read(
      AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
    ),
    waiters: 0,
  };
  probes.add(shared);
  accountRead = shared;
  void shared.done
    .finally(() => {
      probes.delete(shared);
      if (accountRead === shared) accountRead = undefined;
    })
    .catch(() => undefined);
  return shared;
}

function waitForAccountRead(
  shared: SharedAccountRead,
  owner: WebContents,
): Promise<CursorAccount | null> {
  shared.waiters += 1;
  return new Promise((resolve, reject) => {
    let waiting = true;
    const leave = (): void => {
      if (!waiting) return;
      waiting = false;
      shared.waiters -= 1;
      owner.off('destroyed', gone);
      owner.off('render-process-gone', gone);
      owner.off('did-start-navigation', gone);
    };
    const gone = (): void => {
      if (!waiting) return;
      leave();
      if (shared.waiters === 0) shared.controller.abort();
      reject(new Error('Cursor setup window unavailable.'));
    };
    owner.once('destroyed', gone);
    owner.once('render-process-gone', gone);
    owner.once('did-start-navigation', gone);
    shared.done.then(
      (account) => {
        if (!waiting) return;
        leave();
        resolve(account);
      },
      (error: unknown) => {
        if (!waiting) return;
        leave();
        reject(
          error instanceof Error
            ? error
            : new Error('Could not check the Cursor sign-in.'),
        );
      },
    );
  });
}
function assertOwner(
  sender: WebContents,
  frame: Electron.WebFrameMain | null,
): void {
  if (
    shuttingDown ||
    sender.isDestroyed() ||
    frame !== sender.mainFrame ||
    !BrowserWindow.fromWebContents(sender)
  )
    throw new Error('Cursor setup window unavailable.');
}
async function refreshCursorReadiness(): Promise<void> {
  await refreshCursorRuntimeAvailability();
  const setup = await import('../remote-projection/provider-setup-status');
  if (setup.isProviderSetupWatched())
    void setup.refreshCursorSetupFacts().catch((error: unknown) => {
      logMainProcessWarn('[cursor] Remote Control setup refresh failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
}
async function cancel(senderId: number): Promise<void> {
  const operation = active.get(senderId);
  operation?.controller.abort();
  await operation?.done.catch(() => undefined);
}
export async function shutdownCursorConnections(): Promise<void> {
  shuttingDown = true;
  for (const probe of Array.from(probes)) probe.controller.abort();
  await Promise.allSettled([
    ...Array.from(active.keys()).map(cancel),
    ...Array.from(probes).map((probe) => probe.done.catch(() => undefined)),
    stopModelDiscovery(),
  ]);
  probes.clear();
}
export function registerCursorConnectionHandlers(): void {
  registerIpcHandler<[], CursorModelEntry[]>(
    IPC_CHANNELS.cursorConnectionModels,
    async (event) => {
      const owner = event.sender;
      assertOwner(owner, event.senderFrame);
      const { listCursorModels, invalidateCursorModels } =
        await import('../cursor/models');
      const { getCursorAccountGeneration } =
        await import('../cursor/connection');
      const { peekCursorSignInRequired } =
        await import('../cursor/sign-in-state');
      const accountGeneration = getCursorAccountGeneration();
      assertOwner(owner, event.senderFrame);
      const stop = (): void => {
        void invalidateCursorModels();
      };
      owner.once('destroyed', stop);
      owner.once('render-process-gone', stop);
      owner.once('did-start-navigation', stop);
      try {
        const models = await listCursorModels();
        initCursorModels(models);
        broadcastModelRegistryUpdated();
        return models;
      } catch (error) {
        if (
          error instanceof CursorModelAuthenticationError &&
          accountGeneration === getCursorAccountGeneration() &&
          peekCursorSignInRequired()
        ) {
          initCursorModels([]);
          broadcastModelRegistryUpdated();
        }
        throw error;
      } finally {
        owner.off('destroyed', stop);
        owner.off('render-process-gone', stop);
        owner.off('did-start-navigation', stop);
      }
    },
  );
  registerIpcHandler<[], CursorConnectionStatus>(
    IPC_CHANNELS.cursorConnectionStatus,
    async () => {
      try {
        const { cursorConnectionStatus } =
          await import('../cursor/runtime-status');
        return await cursorConnectionStatus();
      } finally {
        try {
          const setup =
            await import('../remote-projection/provider-setup-status');
          setup.publishCursorReadinessIfChanged();
        } catch {}
      }
    },
  );
  const remoteSignInOptions = (
    event: Electron.IpcMainInvokeEvent,
    client: unknown,
  ): CursorSignInOptions =>
    readCursorSignInOptions(
      resolveRemoteBridgeSender(event.sender) !== null,
      client,
    );
  const runOwned = async (
    event: Electron.IpcMainInvokeEvent,
    operation: (
      signal: AbortSignal,
      progress: (status: CursorConnectionStatus) => void,
    ) => Promise<CursorConnectionStatus>,
  ): Promise<CursorConnectionStatus> => {
    const owner = event.sender;
    assertOwner(owner, event.senderFrame);
    if (active.size) throw new Error('Cursor setup is already running.');
    const controller = new AbortController();
    const stop = (): void => controller.abort();
    owner.once('destroyed', stop);
    owner.once('render-process-gone', stop);
    owner.once('did-start-navigation', stop);
    const done = (async (): Promise<CursorConnectionStatus> => {
      while (probes.size) {
        const draining = Array.from(probes);
        for (const probe of draining) probe.controller.abort();
        await Promise.allSettled(
          draining.map((probe) => probe.done.catch(() => undefined)),
        );
      }
      assertOwner(owner, event.senderFrame);
      return operation(
        AbortSignal.any([controller.signal, AbortSignal.timeout(10 * 60_000)]),
        (status) => {
          if (!owner.isDestroyed() && !controller.signal.aborted)
            sendToWebContents(
              owner,
              IPC_CHANNELS.cursorConnectionProgress,
              status,
            );
        },
      );
    })();
    active.set(owner.id, { controller, done });
    try {
      return await done;
    } finally {
      active.delete(owner.id);
      owner.off('destroyed', stop);
      owner.off('render-process-gone', stop);
      owner.off('did-start-navigation', stop);
    }
  };
  const republishCursorModels = async (
    signal: AbortSignal,
    status: CursorConnectionStatus,
  ): Promise<void> => {
    if (!signal.aborted && status.enabled)
      void getObservabilityService().refreshProviderUsage('cursor');
    if (
      signal.aborted ||
      !status.enabled ||
      !status.supported ||
      !status.installed
    ) {
      await refreshCursorReadiness();
      return;
    }
    const { listCursorModels, invalidateCursorModels } =
      await import('../cursor/models');
    const abortDiscovery = (): void => {
      void invalidateCursorModels();
    };
    signal.addEventListener('abort', abortDiscovery, { once: true });
    try {
      await invalidateCursorModels();
      if (!signal.aborted) initCursorModels(await listCursorModels());
    } catch {
      initCursorModels([]);
    } finally {
      signal.removeEventListener('abort', abortDiscovery);
    }
    await refreshCursorReadiness();
    broadcastModelRegistryUpdated();
  };
  registerIpcHandler<[CursorSignInClient?], CursorConnectionStatus>(
    IPC_CHANNELS.cursorConnectionConnect,
    async (event, client) => {
      const signInOptions = remoteSignInOptions(event, client);
      assertCursorSignInReachable(signInOptions);
      return runOwned(event, async (signal, progress) => {
        await stopModelDiscovery();
        initCursorModels([]);
        broadcastModelRegistryUpdated();
        const { connectCursor } = await import('../cursor/connection');
        let status: CursorConnectionStatus;
        try {
          status = await connectCursor(signal, progress, signInOptions);
        } catch (error) {
          await refreshCursorReadiness().catch(() => undefined);
          throw error;
        }
        await republishCursorModels(signal, status);
        return status;
      });
    },
  );
  registerIpcHandler<
    [CursorAccountIntent, CursorSignInClient?],
    CursorConnectionStatus
  >(
    IPC_CHANNELS.cursorConnectionChangeAccount,
    async (event, intent, client) => {
      if (intent !== 'change' && intent !== 'sign-in')
        throw new Error('Unknown Cursor account operation.');
      const signInOptions = remoteSignInOptions(event, client);
      assertCursorSignInReachable(signInOptions);
      return runOwned(event, async (signal, progress) => {
        const { changeCursorAccount } = await import('../cursor/connection');
        const status = await changeCursorAccount(
          signal,
          progress,
          intent,
          async () => {
            await stopModelDiscovery();
            initCursorModels([]);
            broadcastModelRegistryUpdated();
          },
          signInOptions,
        );
        await republishCursorModels(signal, status);
        return status;
      });
    },
  );
  registerIpcHandler<[], CursorAccount | null>(
    IPC_CHANNELS.cursorConnectionAccount,
    async (event) => {
      const owner = event.sender;
      assertOwner(owner, event.senderFrame);
      if (active.size) throw new Error('Cursor setup is already running.');
      const { readCursorAccount } = await import('../cursor/connection');
      assertOwner(owner, event.senderFrame);
      if (active.size) throw new Error('Cursor setup is already running.');
      return await waitForAccountRead(
        accountRead ?? startAccountRead(readCursorAccount),
        owner,
      );
    },
  );
  registerIpcHandler<[], void>(IPC_CHANNELS.cursorConnectionCancel, (event) => {
    assertOwner(event.sender, event.senderFrame);
    return cancel(event.sender.id);
  });
  registerIpcHandler<[], void>(
    IPC_CHANNELS.cursorConnectionDisconnect,
    async (event) => {
      assertOwner(event.sender, event.senderFrame);
      await cancel(event.sender.id);
      if (active.size)
        throw new Error('Cursor setup is running in another window.');
      const { disconnectCursor } = await import('../cursor/connection');
      const signIn = await import('../cursor/sign-in-state');
      const disconnectObservation = signIn.beginCursorSignInObservation();
      await disconnectCursor();
      await stopModelDiscovery();
      initCursorModels([]);
      await refreshCursorReadiness();
      signIn.settleCursorSignIn(disconnectObservation, false);
      broadcastModelRegistryUpdated();
    },
  );
}
