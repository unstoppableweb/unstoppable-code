import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  WATCHER_STORE_GRANT,
  type WatcherStoreAdmissionRequest,
  type WatcherStoreCommitParams,
  type WatcherStoreCommitResult,
  type WatcherStoreReadResult,
  type WatcherStoreReadScope,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  ensureDaemonPipelineOwnerSettlement,
  onDaemonPipelineOwnerClosed,
  setDaemonPipelineOwnerScopeHandler,
} from '../pipelines/daemon-pipeline-owner';

export const DAEMON_WATCHER_STORE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const lifetime = new AbortController();

export type WatcherAdmissionVerifyOutcome =
  | { readonly outcome: 'admitted' }
  | {
      readonly outcome: 'refused';
      readonly rowIds?: readonly string[];
      readonly botIds?: readonly string[];
    };

export type WatcherAdmissionVerifier = (
  stage: 'canonical' | 'legacy',
) => WatcherAdmissionVerifyOutcome;

const activeVerifiers = new Map<string, WatcherAdmissionVerifier>();
let admissionStreamState: {
  client: ElectronDaemonClient;
  ready: Promise<void>;
  close: () => void;
} | null = null;

function abortReasonError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException('Aborted', 'AbortError');
}

function awaitWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(abortReasonError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortReasonError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * No connection was obtained, so nothing reached the daemon: a commit that
 * fails this way certainly did not land.
 */
export class WatcherStoreNotSent extends CanopyOperationError {}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'AbortError'
  );
}

async function connectStore(
  signal?: AbortSignal,
): Promise<ElectronDaemonClient> {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  }
  const platform = hostPlatformOperatingSystem();
  if (!platform || !DAEMON_WATCHER_STORE_PLATFORMS[platform]) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'Watcher storage is unavailable on this platform.',
      retry: { kind: 'never' },
    });
  }
  getElectronDaemonHealth().setConsumerEnabled('pipelines', true);
  try {
    const { authorityId } = await awaitWithSignal(
      getElectronDaemonFilesContext(),
      signal,
    );
    const { client } = await awaitWithSignal(
      getElectronDaemonConnections().get(
        {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:watcher-store',
          authorityId,
          interfaceKind: 'desktop',
          grants: [WATCHER_STORE_GRANT],
        },
        lifetime.signal,
      ),
      signal,
    );
    return client;
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    if (error instanceof CanopyOperationError) throw error;
    throw new WatcherStoreNotSent(
      {
        kind: 'unavailable',
        message: 'The watcher storage service is unavailable.',
        retry: { kind: 'never' },
      },
      error,
    );
  }
}

async function sendStore<T>(
  send: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    if (error instanceof CanopyOperationError) throw error;
    if (error instanceof CanopyClientError) {
      throw new CanopyOperationError(error.payload, error);
    }
    throw new CanopyOperationError(
      {
        kind: 'unavailable',
        message: 'The watcher storage service is unavailable.',
        retry: { kind: 'never' },
      },
      error,
    );
  }
}

async function ensureAdmissionStream(
  client: ElectronDaemonClient,
  signal?: AbortSignal,
): Promise<void> {
  const existing = admissionStreamState;
  if (existing?.client === client) {
    await sendStore(() => awaitWithSignal(existing.ready, signal), signal);
    return;
  }
  const previous = admissionStreamState;
  admissionStreamState = null;
  previous?.close();
  const handleItem = (request: WatcherStoreAdmissionRequest): void => {
    const verifier = activeVerifiers.get(request.admissionToken);
    let response:
      | { outcome: 'admitted' }
      | {
          outcome: 'refused';
          rowIds?: string[];
          botIds?: string[];
        }
      | { outcome: 'unavailable' };
    if (!verifier) {
      response = { outcome: 'unavailable' };
    } else {
      try {
        const verified = verifier(request.stage);
        response =
          verified.outcome === 'admitted'
            ? { outcome: 'admitted' }
            : {
                outcome: 'refused',
                ...(verified.rowIds ? { rowIds: [...verified.rowIds] } : {}),
                ...(verified.botIds ? { botIds: [...verified.botIds] } : {}),
              };
      } catch {
        response = { outcome: 'refused' };
      }
    }
    void client
      .instruction('core.initiatedWork.watcher.store.admission.respond', {
        requestId: request.requestId,
        ...response,
      })
      .catch(() => undefined);
  };

  let closed = false;
  let activeHandle: { close: () => void | Promise<void> } | null = null;
  const state: {
    client: ElectronDaemonClient;
    ready: Promise<void>;
    close: () => void;
  } = {
    client,
    ready: Promise.resolve(),
    close: (): void => {
      if (closed) return;
      closed = true;
      if (admissionStreamState === state) admissionStreamState = null;
      const handle = activeHandle;
      activeHandle = null;
      if (handle) {
        void Promise.resolve(handle.close()).catch(() => undefined);
      }
    },
  };
  const clearIfCurrent = (): void => {
    if (admissionStreamState === state) admissionStreamState = null;
  };
  state.ready = client
    .openStream(
      'core.initiatedWork.watcher.store.admissionRequests',
      { cursor: null },
      {},
    )
    .then(
      (handle) => {
        if (closed) {
          void Promise.resolve(handle.close()).catch(() => undefined);
          return;
        }
        activeHandle = handle;
        handle.onFrame((frame) => {
          if (frame.kind === 'item') {
            handleItem(frame.item);
          } else {
            activeHandle = null;
            clearIfCurrent();
          }
        });
      },
      (error: unknown) => {
        clearIfCurrent();
        throw error;
      },
    );
  admissionStreamState = state;
  await sendStore(() => awaitWithSignal(state.ready, signal), signal);
}

/**
 * Registers a request-scoped live admission verifier invoked by the daemon
 * before every Bot-fenced atomic rename attempt.
 */
export function registerWatcherAdmissionVerifier(
  verify: WatcherAdmissionVerifier,
): { readonly token: string; readonly dispose: () => void } {
  const token = randomUUID();
  activeVerifiers.set(token, verify);
  return {
    token,
    dispose: (): void => {
      activeVerifiers.delete(token);
    },
  };
}

export async function readWatcherStore(
  scope: WatcherStoreReadScope = 'both',
  signal?: AbortSignal,
): Promise<WatcherStoreReadResult> {
  const client = await connectStore(signal);
  return sendStore(
    () =>
      client.query(
        'core.initiatedWork.watcher.store.read',
        { scope },
        signal ? { signal } : undefined,
      ),
    signal,
  );
}

/**
 * Commits paired or legacy watcher store updates through `core-daemon`, the
 * sole writer of `app-advisor-watchers.json` and
 * `app-advisor-watchers-canonical.json`. `beforeSend` runs OUTSIDE transport
 * error translation so local admission refusals (`WatcherRowPublishRefused`,
 * `DiscoveryError`) propagate untouched.
 */
export async function commitWatcherStore(
  params: WatcherStoreCommitParams,
  beforeSend?: () => void,
  signal?: AbortSignal,
): Promise<WatcherStoreCommitResult> {
  const client = await connectStore(signal);
  if (params.admissionToken !== undefined) {
    await ensureAdmissionStream(client, signal);
  }
  beforeSend?.();
  return sendStore(
    () =>
      client.instruction(
        'core.initiatedWork.watcher.store.commit',
        params,
        signal ? { signal } : undefined,
      ),
    signal,
  );
}

/**
 * Commits a canonical-only update (e.g. delivery authority receipt release)
 * through `core-daemon` without reading or touching `app-advisor-watchers.json`.
 */
export async function commitCanonicalWatcherStore(
  params: Pick<
    WatcherStoreCommitParams,
    | 'expectedCanonicalRevision'
    | 'canonicalRows'
    | 'canonicalBotFences'
    | 'admissionToken'
  >,
  beforeSend?: () => void,
  signal?: AbortSignal,
): Promise<WatcherStoreCommitResult> {
  const client = await connectStore(signal);
  if (params.admissionToken !== undefined) {
    await ensureAdmissionStream(client, signal);
  }
  beforeSend?.();
  return sendStore(
    () =>
      client.instruction(
        'core.initiatedWork.watcher.store.commit',
        params,
        signal ? { signal } : undefined,
      ),
    signal,
  );
}

export type WatcherSchedulerTickPass = (
  req: { watcherIds: readonly string[]; revision: string | null },
  sig: AbortSignal,
) => Promise<{ status: 'done' | 'busy' | 'not_ready'; nextCheckInMs?: number }>;
let stopTickOwner: (() => void) | null = null;
/** Serves `owner.watcher.scheduler.tick` (`core:watchers`); main holds no timer. */
export function serveWatcherSchedulerTicks(
  pass: WatcherSchedulerTickPass | null,
): void {
  stopTickOwner = (stopTickOwner?.(), null);
  setDaemonPipelineOwnerScopeHandler('core:watchers', null);
  const os = hostPlatformOperatingSystem();
  if (!pass || !os || !DAEMON_WATCHER_STORE_PLATFORMS[os]) return;
  const ac = new AbortController();
  let [live, delay] = [true, 1_000];
  let retry: ReturnType<typeof setTimeout> | null = null;
  const drop = (): void => void (retry && clearTimeout(retry), (retry = null));
  const arm = (): void => {
    if (!live || retry) return;
    retry = setTimeout(() => ((retry = null), open()), delay);
    retry.unref?.();
    delay = Math.min(30_000, delay * 2);
  };
  const open = (): void => {
    if (!live) return;
    drop();
    void ensureDaemonPipelineOwnerSettlement().then(() => (delay = 1_000), arm);
  };
  const h = getElectronDaemonHealth();
  const off = h.onStatusChanged((st) => st.state === 'ok' && open());
  stopTickOwner = (): void => ((live = false), drop(), off(), ac.abort());
  const BAD = { status: 'failure' as const, failureReason: null, outputs: {} };
  const set = setDaemonPipelineOwnerScopeHandler;
  set('core:watchers', async ({ request }, s) => {
    if (request.action !== 'owner.watcher.scheduler.tick') {
      const message = `Unsupported watcher request ${request.action}.`;
      return { result: { ...BAD, message } };
    }
    const cAc = new AbortController();
    const offC = onDaemonPipelineOwnerClosed(() => cAc.abort());
    try {
      const sig = AbortSignal.any([s, ac.signal, cAc.signal]);
      const { status, nextCheckInMs: r } = await pass(request, sig);
      const ok = r !== undefined && Number.isFinite(r);
      const ms = ok ? Math.min(86_400_000, Math.max(0, Math.trunc(r))) : null;
      const kind = 'watcher.scheduler.tick' as const;
      const value = { kind, status, ...(ms !== null && { nextCheckInMs: ms }) };
      return { result: { status: 'owner', value } };
    } finally {
      offC();
    }
  });
  open();
}
