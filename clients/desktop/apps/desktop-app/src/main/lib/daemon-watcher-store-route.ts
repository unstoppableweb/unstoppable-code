import { randomUUID } from 'node:crypto';
import {
  CANOPY_CONNECTION_DEFAULTS,
  CanopyClientError,
} from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  withWatcherRowChanges,
  type WatcherStoreRows,
} from '@canopy/core-runtime/node/initiated-work/watcher-row-changes';
import { deepFreeze } from '@canopy/core-runtime/node/initiated-work/watcher-store-codec';
import {
  CORE_INITIATED_WORK_WATCHER_GRANTS,
  WATCHER_STORE_COMMIT_OPERATION,
  WATCHER_STORE_COMMIT_ROW_CHANGES_REVISION,
  WATCHER_STORE_GRANT,
  WATCHER_STORE_READ_KNOWN_REVISION,
  WATCHER_STORE_READ_OPERATION,
  type WatcherAgentOwnerOutcome,
  type WatcherCreateParams,
  type WatcherBotTurn,
  type WatcherCreateRequest,
  type WatcherDeleteParams,
  type WatcherDeliveryAcknowledgeParams,
  type WatcherDeliveryAcknowledgeResult,
  type WatcherFiringHoldParams,
  type WatcherFiringHoldResult,
  type WatcherListParams,
  type WatcherRecipient,
  type WatcherReport,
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
import { logMainProcessWarn } from './main-process-logging';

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

async function connectControl(
  signal?: AbortSignal,
): Promise<ElectronDaemonClient> {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  }
  const platform = hostPlatformOperatingSystem();
  if (!platform || !DAEMON_WATCHER_STORE_PLATFORMS[platform]) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'Watcher control is unavailable on this platform.',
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
          clientInstanceId: 'electron-main:watcher-control',
          authorityId,
          interfaceKind: 'desktop',
          grants: [
            WATCHER_STORE_GRANT,
            CORE_INITIATED_WORK_WATCHER_GRANTS.read,
            CORE_INITIATED_WORK_WATCHER_GRANTS.write,
          ],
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
        message: 'The watcher control service is unavailable.',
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
    if (error instanceof CanopyOperationError) throw error;
    if (error instanceof CanopyClientError) {
      throw new CanopyOperationError(error.payload, error);
    }
    if (isAbortError(error, signal)) throw error;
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

type HeldWatcherStore = Pick<WatcherStoreReadResult, 'legacy' | 'canonical'>;

interface SharedRead {
  readonly result: Promise<WatcherStoreReadResult>;
  readonly abort: AbortController;
  callers: number;
}

let held: HeldWatcherStore = {};
const heldFrom = { legacy: 0, canonical: 0 };
let requestsSent = 0;
const unsentReads = new Map<WatcherStoreReadScope, SharedRead>();
const lastReads = new Map<WatcherStoreReadScope, Promise<unknown>>();

function hold(files: HeldWatcherStore, request: number): void {
  deepFreeze(files);
  const { legacy, canonical } = files;
  if (legacy && request > heldFrom.legacy) {
    held = { ...held, legacy };
    heldFrom.legacy = request;
  }
  if (canonical && request > heldFrom.canonical) {
    held = { ...held, canonical };
    heldFrom.canonical = request;
  }
}

function servesRevision(
  client: ElectronDaemonClient,
  operation: string,
  revision: number,
): boolean {
  return (client.manifest.schemaRevisions?.get(operation) ?? 1) >= revision;
}

export async function readWatcherStore(
  scope: WatcherStoreReadScope = 'both',
  signal?: AbortSignal,
): Promise<WatcherStoreReadResult> {
  if (signal?.aborted) throw abortReasonError(signal);
  const read = unsentReads.get(scope) ?? startSharedRead(scope);
  read.callers += 1;
  try {
    return await awaitWithSignal(read.result, signal);
  } finally {
    read.callers -= 1;
    if (read.callers === 0) {
      if (unsentReads.get(scope) === read) unsentReads.delete(scope);
      read.abort.abort();
    }
  }
}

async function waitForEarlierRead(
  earlier: Promise<unknown> | undefined,
  signal: AbortSignal,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, CANOPY_CONNECTION_DEFAULTS.deliveryTimeoutMs);
  });
  try {
    await awaitWithSignal(Promise.race([earlier, limit]), signal);
  } finally {
    clearTimeout(timer);
  }
}

function startSharedRead(scope: WatcherStoreReadScope): SharedRead {
  const abort = new AbortController();
  const { signal } = abort;
  const earlier = lastReads.get(scope);
  const result = (async (): Promise<WatcherStoreReadResult> => {
    await waitForEarlierRead(earlier, signal);
    const client = await connectStore(signal);
    signal.throwIfAborted();
    unsentReads.delete(scope);
    return sendRead(client, scope, signal);
  })();
  const read: SharedRead = { result, abort, callers: 0 };
  unsentReads.set(scope, read);
  lastReads.set(
    scope,
    result.then(
      () => undefined,
      () => {
        if (unsentReads.get(scope) === read) unsentReads.delete(scope);
      },
    ),
  );
  return read;
}

async function sendRead(
  client: ElectronDaemonClient,
  scope: WatcherStoreReadScope,
  signal: AbortSignal,
): Promise<WatcherStoreReadResult> {
  const sent = held;
  const request = ++requestsSent;
  const known = {
    ...(scope !== 'canonical' &&
      sent.legacy?.revision && { legacy: sent.legacy.revision }),
    ...(scope !== 'legacy' &&
      sent.canonical?.revision && { canonical: sent.canonical.revision }),
  };
  const servesKnown = servesRevision(
    client,
    WATCHER_STORE_READ_OPERATION,
    WATCHER_STORE_READ_KNOWN_REVISION,
  );
  const { unchanged = [], ...changed } = await sendStore(
    () =>
      client.query(
        'core.initiatedWork.watcher.store.read',
        {
          scope,
          ...(servesKnown && Object.keys(known).length > 0 ? { known } : {}),
        },
        { signal },
      ),
    signal,
  );
  const result: HeldWatcherStore = {
    ...changed,
    ...(unchanged.includes('legacy') && { legacy: sent.legacy }),
    ...(unchanged.includes('canonical') && { canonical: sent.canonical }),
  };
  hold(result, request);
  return result;
}

async function sendCommit(
  client: ElectronDaemonClient,
  params: WatcherStoreCommitParams,
  stored: WatcherStoreRows | undefined,
  signal?: AbortSignal,
): Promise<WatcherStoreCommitResult> {
  const sent =
    stored &&
    servesRevision(
      client,
      WATCHER_STORE_COMMIT_OPERATION,
      WATCHER_STORE_COMMIT_ROW_CHANGES_REVISION,
    )
      ? withWatcherRowChanges(params, stored)
      : params;
  const request = ++requestsSent;
  const result = await sendStore(
    () =>
      client.instruction(
        'core.initiatedWork.watcher.store.commit',
        sent,
        signal ? { signal } : undefined,
      ),
    signal,
  );
  const { legacyRevision, legacyRaw, canonicalRevision } = result;
  const savedRows = params.promotedCanonicalRows
    ? undefined
    : params.canonicalRows;
  hold(
    {
      ...(params.legacy &&
        legacyRevision !== null && {
          legacy: { revision: legacyRevision, raw: legacyRaw },
        }),
      ...(savedRows &&
        canonicalRevision !== null && {
          canonical: { revision: canonicalRevision, rows: savedRows },
        }),
    },
    request,
  );
  return result;
}

export async function commitWatcherStore(
  params: WatcherStoreCommitParams,
  beforeSend?: () => void,
  signal?: AbortSignal,
  stored?: WatcherStoreRows,
): Promise<WatcherStoreCommitResult> {
  const client = await connectStore(signal);
  if (params.admissionToken !== undefined) {
    await ensureAdmissionStream(client, signal);
  }
  beforeSend?.();
  return sendCommit(client, params, stored, signal);
}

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
  stored?: WatcherStoreRows,
): Promise<WatcherStoreCommitResult> {
  const client = await connectStore(signal);
  if (params.admissionToken !== undefined) {
    await ensureAdmissionStream(client, signal);
  }
  beforeSend?.();
  return sendCommit(client, params, stored, signal);
}

export type WatcherSchedulerTickPass = (
  req: { watcherIds: readonly string[]; revision: string | null },
  sig: AbortSignal,
) => Promise<{ status: 'done' | 'busy' | 'not_ready'; nextCheckInMs?: number }>;

export interface WatcherControlOwnerHandler {
  listWatchers(
    req: {
      readonly recipient: WatcherRecipient;
      readonly searchJson: string;
      readonly botTurn?: true;
    },
    sig: AbortSignal,
  ): Promise<WatcherAgentOwnerOutcome>;
  createWatchers(
    req: {
      readonly recipient: WatcherRecipient;
      readonly request:
        | { readonly kind: 'setup'; readonly inputJson: string }
        | {
            readonly kind: 'github';
            readonly inputJson: string;
            readonly repoId?: string;
          }
        | Extract<WatcherCreateRequest, { kind: 'command' | 'wakeup' }>;
      readonly createdBy?: string;
      readonly chatTurn: boolean;
      readonly botTurn?: WatcherBotTurn;
    },
    sig: AbortSignal,
  ): Promise<WatcherAgentOwnerOutcome>;
  deleteWatchers(
    req: {
      readonly recipient: WatcherRecipient;
      readonly watcherIds: readonly string[];
    },
    sig: AbortSignal,
  ): Promise<WatcherAgentOwnerOutcome>;
  setFiringHold(req: WatcherFiringHoldParams): Promise<void> | void;
  releaseFiringHold(req: WatcherFiringHoldParams): Promise<void>;
  acknowledgeDelivery(
    req: WatcherDeliveryAcknowledgeParams,
  ):
    | Promise<{ readonly acknowledged: boolean }>
    | { readonly acknowledged: boolean };
  hasPendingDelivery?(
    watcherId: string,
    deliveryId: string,
  ): Promise<boolean> | boolean;
  getPendingDeliveryToken?(
    watcherId: string,
    deliveryId: string,
  ): Promise<number | null> | number | null;
}

let activeSchedulerTickPass: WatcherSchedulerTickPass | null = null;
let activeControlHandler: WatcherControlOwnerHandler | null = null;
let stopWatchersOwner: (() => void) | null = null;

function createDefaultWatcherControlHandler(): WatcherControlOwnerHandler {
  return {
    listWatchers: async (req, sig) => {
      const { executeDesktopWatcherAgentList } =
        await import('../canopy-runtime/core-watcher-adapter');
      return executeDesktopWatcherAgentList(req, sig);
    },
    createWatchers: async (req, sig) => {
      const { executeDesktopWatcherAgentCreate } =
        await import('../canopy-runtime/core-watcher-adapter');
      return executeDesktopWatcherAgentCreate(req, sig);
    },
    deleteWatchers: async (req, sig) => {
      const { executeDesktopWatcherAgentDelete } =
        await import('../canopy-runtime/core-watcher-adapter');
      return executeDesktopWatcherAgentDelete(req, sig);
    },
    setFiringHold: async (req) => {
      const { getAppAdvisorWatcherService } =
        await import('../app-advisor/watchers');
      getAppAdvisorWatcherService().holdChatFiring(req);
    },
    releaseFiringHold: async (req) => {
      const { getAppAdvisorWatcherService } =
        await import('../app-advisor/watchers');
      await getAppAdvisorWatcherService().releaseChatFiring(req);
    },
    acknowledgeDelivery: async (req) => {
      const { getAppAdvisorWatcherService } =
        await import('../app-advisor/watchers');
      return {
        acknowledged:
          getAppAdvisorWatcherService().acknowledgeWatcherMessageDelivery(
            req.watcherId,
            req.deliveryId,
            {
              stage: req.stage,
              ok: req.ok,
              error: req.error,
            },
          ),
      };
    },
    hasPendingDelivery: async (watcherId, deliveryId) => {
      const { getAppAdvisorWatcherService } =
        await import('../app-advisor/watchers');
      return getAppAdvisorWatcherService().hasPendingWatcherMessageDelivery(
        watcherId,
        deliveryId,
      );
    },
    getPendingDeliveryToken: async (watcherId, deliveryId) => {
      const { getAppAdvisorWatcherService } =
        await import('../app-advisor/watchers');
      return getAppAdvisorWatcherService().getPendingWatcherMessageDeliveryToken(
        watcherId,
        deliveryId,
      );
    },
  };
}

function syncWatchersOwnerScope(): void {
  const os = hostPlatformOperatingSystem();
  const hasAny =
    activeSchedulerTickPass !== null || activeControlHandler !== null;
  if (!hasAny || !os || !DAEMON_WATCHER_STORE_PLATFORMS[os]) {
    if (stopWatchersOwner) {
      stopWatchersOwner();
      stopWatchersOwner = null;
    }
    setDaemonPipelineOwnerScopeHandler('core:watchers', null);
    return;
  }
  if (stopWatchersOwner) return;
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
    void ensureDaemonPipelineOwnerSettlement().then(async () => {
      await Promise.all([
        flushPendingFiringReleases(),
        flushPendingDeliveryAcks(),
      ]);
      if (pendingFiringReleases.size === 0 && pendingDeliveryAcks.size === 0) {
        delay = 1_000;
      }
    }, arm);
  };
  armWatchersOwnerRetry = arm;
  const h = getElectronDaemonHealth();
  const off = h.onStatusChanged((st) => st.state === 'ok' && open());
  stopWatchersOwner = (): void => {
    live = false;
    armWatchersOwnerRetry = null;
    drop();
    off();
    ac.abort();
  };
  const BAD = { status: 'failure' as const, failureReason: null, outputs: {} };
  setDaemonPipelineOwnerScopeHandler(
    'core:watchers',
    async ({ request }, s) => {
      const cAc = new AbortController();
      const offC = onDaemonPipelineOwnerClosed(() => cAc.abort());
      try {
        const sig = AbortSignal.any([s, ac.signal, cAc.signal]);
        switch (request.action) {
          case 'owner.watcher.scheduler.tick': {
            const pass = activeSchedulerTickPass;
            if (!pass) {
              return {
                result: {
                  ...BAD,
                  message: 'Watcher scheduler tick handler is not active.',
                },
              };
            }
            const { status, nextCheckInMs: r } = await pass(request, sig);
            const ok = r !== undefined && Number.isFinite(r);
            const ms = ok
              ? Math.min(86_400_000, Math.max(0, Math.trunc(r)))
              : null;
            const kind = 'watcher.scheduler.tick' as const;
            const value = {
              kind,
              status,
              ...(ms !== null && { nextCheckInMs: ms }),
            };
            return { result: { status: 'owner', value } };
          }
          case 'owner.watcher.agent.list': {
            const handler = activeControlHandler;
            if (!handler) {
              return {
                result: {
                  ...BAD,
                  message: 'Watcher control handler is not active.',
                },
              };
            }
            const outcome = await handler.listWatchers(request, sig);
            return {
              result: {
                status: 'owner',
                value: { kind: 'watcher.agent.list' as const, outcome },
              },
            };
          }
          case 'owner.watcher.agent.create': {
            const handler = activeControlHandler;
            if (!handler) {
              return {
                result: {
                  ...BAD,
                  message: 'Watcher control handler is not active.',
                },
              };
            }
            const outcome = await handler.createWatchers(request, sig);
            return {
              result: {
                status: 'owner',
                value: { kind: 'watcher.agent.create' as const, outcome },
              },
            };
          }
          case 'owner.watcher.agent.delete': {
            const handler = activeControlHandler;
            if (!handler) {
              return {
                result: {
                  ...BAD,
                  message: 'Watcher control handler is not active.',
                },
              };
            }
            const outcome = await handler.deleteWatchers(request, sig);
            return {
              result: {
                status: 'owner',
                value: { kind: 'watcher.agent.delete' as const, outcome },
              },
            };
          }
          case 'owner.watcher.firingHold.set': {
            const handler = activeControlHandler;
            if (!handler) {
              return {
                result: {
                  ...BAD,
                  message: 'Watcher control handler is not active.',
                },
              };
            }
            await handler.setFiringHold(request);
            return {
              result: {
                status: 'owner',
                value: { kind: 'watcher.firingHold.set' as const, ok: true },
              },
            };
          }
          case 'owner.watcher.firingHold.release': {
            const handler = activeControlHandler;
            if (!handler) {
              return {
                result: {
                  ...BAD,
                  message: 'Watcher control handler is not active.',
                },
              };
            }
            await handler.releaseFiringHold(request);
            return {
              result: {
                status: 'owner',
                value: {
                  kind: 'watcher.firingHold.release' as const,
                  ok: true,
                },
              },
            };
          }
          case 'owner.watcher.delivery.acknowledge': {
            const handler = activeControlHandler;
            if (!handler) {
              return {
                result: {
                  ...BAD,
                  message: 'Watcher control handler is not active.',
                },
              };
            }
            const ackKey = deliveryAckRouteKey(request);
            const expectedReplayToken = activeReplayAckTokenByKey.get(ackKey);
            if (
              expectedReplayToken !== undefined &&
              (inFlightLiveAckCountByKey.get(ackKey) ?? 0) === 0
            ) {
              const currentToken = await currentPendingDeliveryToken(
                request.watcherId,
                request.deliveryId,
              );
              if (currentToken !== expectedReplayToken) {
                return {
                  result: {
                    status: 'owner',
                    value: {
                      kind: 'watcher.delivery.acknowledge' as const,
                      acknowledged: false,
                    },
                  },
                };
              }
            }
            const { acknowledged } = await handler.acknowledgeDelivery(request);
            return {
              result: {
                status: 'owner',
                value: {
                  kind: 'watcher.delivery.acknowledge' as const,
                  acknowledged,
                },
              },
            };
          }
          default: {
            const message = `Unsupported watcher request ${request.action}.`;
            return { result: { ...BAD, message } };
          }
        }
      } finally {
        offC();
      }
    },
  );
  open();
}

export function serveWatcherSchedulerTicks(
  pass: WatcherSchedulerTickPass | null,
): void {
  activeSchedulerTickPass = pass;
  syncWatchersOwnerScope();
}

export function serveWatcherControlRequests(
  handler: WatcherControlOwnerHandler | null,
): void {
  activeControlHandler = handler;
  if (handler === null) {
    pendingFiringReleases.clear();
    firingHoldIntentGenByKey.clear();
    inFlightHoldOpsByKey.clear();
    pendingDeliveryAcks.clear();
    activeReplayAckTokenByKey.clear();
    inFlightLiveAckCountByKey.clear();
  }
  syncWatchersOwnerScope();
}

const MAX_PENDING_FIRING_RELEASES = 512;
const LOCAL_RELEASE_QUEUE_FULL_CODE =
  'core.initiatedWork.watcher.release_queue_full';
const MAX_PENDING_DELIVERY_ACKS = 512;
let armWatchersOwnerRetry: (() => void) | null = null;
let firingHoldIntentSeq = 0;
let flushingPendingFiringReleases = false;
let flushingPendingDeliveryAcks = false;
const firingHoldIntentGenByKey = new Map<string, number>();
const inFlightHoldOpsByKey = new Map<string, number>();
const pendingFiringReleases = new Map<
  string,
  {
    readonly params: WatcherFiringHoldParams;
    readonly gen: number;
    readonly onSettled?: () => void;
  }
>();
interface QueuedDeliveryAck {
  readonly params: WatcherDeliveryAcknowledgeParams;
  readonly token: number;
}
const pendingDeliveryAcks = new Map<string, QueuedDeliveryAck>();
const activeReplayAckTokenByKey = new Map<string, number>();
const inFlightLiveAckCountByKey = new Map<string, number>();

function firingHoldRouteKey(params: WatcherFiringHoldParams): string {
  return JSON.stringify([
    params.scope,
    params.projectId,
    params.worktreeId,
    params.chatId,
  ]);
}

function beginHoldOp(key: string): () => void {
  inFlightHoldOpsByKey.set(key, (inFlightHoldOpsByKey.get(key) ?? 0) + 1);
  let ended = false;
  return (): void => {
    if (ended) return;
    ended = true;
    const remaining = (inFlightHoldOpsByKey.get(key) ?? 1) - 1;
    if (remaining <= 0) {
      inFlightHoldOpsByKey.delete(key);
    } else {
      inFlightHoldOpsByKey.set(key, remaining);
    }
    if (!pendingFiringReleases.has(key) && !inFlightHoldOpsByKey.has(key)) {
      firingHoldIntentGenByKey.delete(key);
    }
  };
}

function pruneHoldIntentKey(key: string): void {
  if (!pendingFiringReleases.has(key) && !inFlightHoldOpsByKey.has(key)) {
    firingHoldIntentGenByKey.delete(key);
  }
}

function isRetryableReleaseError(error: unknown): boolean {
  if (error instanceof CanopyOperationError) {
    const { kind, code } = error.payload;
    if (
      kind === 'unavailable' ||
      kind === 'deadline_exceeded' ||
      kind === 'cancelled'
    ) {
      return true;
    }
    if (kind === 'resource_exhausted') {
      return code !== LOCAL_RELEASE_QUEUE_FULL_CODE;
    }
    return (
      kind === 'failed_precondition' &&
      code === 'core.initiatedWork.watcher.unavailable'
    );
  }
  return true;
}

function isReleaseIntentCurrent(key: string, expectedGen: number): boolean {
  return (
    activeControlHandler !== null &&
    firingHoldIntentGenByKey.get(key) === expectedGen
  );
}

async function sendFiringRelease(
  params: WatcherFiringHoldParams,
  signal?: AbortSignal,
  expected?: { readonly key: string; readonly gen: number },
): Promise<WatcherFiringHoldResult> {
  if (expected && !isReleaseIntentCurrent(expected.key, expected.gen)) {
    return { ok: true };
  }
  await ensureWatcherControlOwnerReady(signal);
  if (expected && !isReleaseIntentCurrent(expected.key, expected.gen)) {
    return { ok: true };
  }
  const client = await connectControl(signal);
  if (expected && !isReleaseIntentCurrent(expected.key, expected.gen)) {
    return { ok: true };
  }
  return sendStore(
    () =>
      client.instruction(
        'core.initiatedWork.watcher.firingHold.release',
        params,
        signal ? { signal } : undefined,
      ),
    signal,
  );
}

async function flushPendingFiringReleases(): Promise<void> {
  if (
    flushingPendingFiringReleases ||
    pendingFiringReleases.size === 0 ||
    !activeControlHandler
  ) {
    return;
  }
  flushingPendingFiringReleases = true;
  let transientFailure = false;
  try {
    for (const [key, entry] of Array.from(pendingFiringReleases.entries())) {
      if (!activeControlHandler) break;
      if (
        !isReleaseIntentCurrent(key, entry.gen) ||
        pendingFiringReleases.get(key)?.gen !== entry.gen
      ) {
        if (pendingFiringReleases.get(key)?.gen === entry.gen) {
          pendingFiringReleases.delete(key);
        }
        pruneHoldIntentKey(key);
        continue;
      }
      const endOp = beginHoldOp(key);
      try {
        await sendFiringRelease(entry.params, undefined, {
          key,
          gen: entry.gen,
        });
        if (pendingFiringReleases.get(key)?.gen === entry.gen) {
          pendingFiringReleases.delete(key);
        }
        if (isReleaseIntentCurrent(key, entry.gen)) {
          entry.onSettled?.();
        }
      } catch (error) {
        if (!isRetryableReleaseError(error)) {
          if (pendingFiringReleases.get(key)?.gen === entry.gen) {
            pendingFiringReleases.delete(key);
          }
          logMainProcessWarn(
            'Dropping non-retryable queued watcher firing release.',
            error,
          );
          if (isReleaseIntentCurrent(key, entry.gen)) {
            entry.onSettled?.();
          }
          continue;
        }
        transientFailure = true;
        armWatchersOwnerRetry?.();
        break;
      } finally {
        endOp();
      }
    }
  } finally {
    flushingPendingFiringReleases = false;
    if (
      !transientFailure &&
      pendingFiringReleases.size > 0 &&
      activeControlHandler
    ) {
      void flushPendingFiringReleases();
    }
  }
}

function deliveryAckRouteKey(params: WatcherDeliveryAcknowledgeParams): string {
  return `${params.watcherId}\0${params.deliveryId}`;
}

async function currentPendingDeliveryToken(
  watcherId: string,
  deliveryId: string,
): Promise<number | null> {
  const handler = activeControlHandler;
  if (!handler) return null;
  if (typeof handler.getPendingDeliveryToken === 'function') {
    return await handler.getPendingDeliveryToken(watcherId, deliveryId);
  }
  if (typeof handler.hasPendingDelivery === 'function') {
    return (await handler.hasPendingDelivery(watcherId, deliveryId)) ? 0 : null;
  }
  return 0;
}

async function queuePendingDeliveryAck(
  params: WatcherDeliveryAcknowledgeParams,
  token: number,
): Promise<void> {
  if (!activeControlHandler) return;
  const key = deliveryAckRouteKey(params);
  const existing = pendingDeliveryAcks.get(key);
  if (
    existing &&
    existing.token === token &&
    existing.params.stage !== 'received' &&
    params.stage === 'received'
  ) {
    return;
  }
  if (!existing && pendingDeliveryAcks.size >= MAX_PENDING_DELIVERY_ACKS) {
    for (const [queuedKey, queued] of Array.from(
      pendingDeliveryAcks.entries(),
    )) {
      const activeToken = await currentPendingDeliveryToken(
        queued.params.watcherId,
        queued.params.deliveryId,
      );
      if (activeToken !== queued.token) {
        if (pendingDeliveryAcks.get(queuedKey) === queued) {
          pendingDeliveryAcks.delete(queuedKey);
        }
      }
      if (!activeControlHandler) return;
    }
    if (
      !pendingDeliveryAcks.has(key) &&
      pendingDeliveryAcks.size >= MAX_PENDING_DELIVERY_ACKS
    ) {
      let evictKey: string | null = null;
      for (const [queuedKey, queued] of pendingDeliveryAcks.entries()) {
        if (queued.params.stage === 'received') {
          evictKey = queuedKey;
          break;
        }
      }
      if (evictKey !== null) {
        pendingDeliveryAcks.delete(evictKey);
      } else if (params.stage === 'received') {
        return;
      } else {
        throw new CanopyOperationError({
          kind: 'resource_exhausted',
          message:
            'Too many pending watcher delivery acknowledgements are queued.',
          retry: { kind: 'never' },
        });
      }
    }
  }
  if (!activeControlHandler) return;
  const current = pendingDeliveryAcks.get(key);
  if (
    current &&
    current.token === token &&
    current.params.stage !== 'received' &&
    params.stage === 'received'
  ) {
    return;
  }
  pendingDeliveryAcks.delete(key);
  pendingDeliveryAcks.set(key, { params, token });
}

async function sendDeliveryAck(
  params: WatcherDeliveryAcknowledgeParams,
  signal?: AbortSignal,
): Promise<WatcherDeliveryAcknowledgeResult> {
  await ensureWatcherControlOwnerReady(signal);
  const client = await connectControl(signal);
  return sendStore(
    () =>
      client.instruction(
        'core.initiatedWork.watcher.delivery.acknowledge',
        params,
        signal ? { signal } : undefined,
      ),
    signal,
  );
}

async function flushPendingDeliveryAcks(): Promise<void> {
  if (
    flushingPendingDeliveryAcks ||
    pendingDeliveryAcks.size === 0 ||
    !activeControlHandler
  ) {
    return;
  }
  flushingPendingDeliveryAcks = true;
  let transientFailure = false;
  let skippedLive = false;
  try {
    for (const [key, entry] of Array.from(pendingDeliveryAcks.entries())) {
      if (!activeControlHandler) break;
      if (pendingDeliveryAcks.get(key) !== entry) continue;
      if ((inFlightLiveAckCountByKey.get(key) ?? 0) > 0) {
        skippedLive = true;
        continue;
      }
      const activeToken = await currentPendingDeliveryToken(
        entry.params.watcherId,
        entry.params.deliveryId,
      );
      if (activeToken !== entry.token) {
        if (pendingDeliveryAcks.get(key) === entry) {
          pendingDeliveryAcks.delete(key);
        }
        continue;
      }
      if (!activeControlHandler) break;
      if (pendingDeliveryAcks.get(key) !== entry) continue;
      activeReplayAckTokenByKey.set(key, entry.token);
      try {
        await sendDeliveryAck(entry.params);
        if (pendingDeliveryAcks.get(key) === entry) {
          pendingDeliveryAcks.delete(key);
        }
      } catch (error) {
        if (!isRetryableReleaseError(error)) {
          if (pendingDeliveryAcks.get(key) === entry) {
            pendingDeliveryAcks.delete(key);
          }
          continue;
        }
        transientFailure = true;
        armWatchersOwnerRetry?.();
        break;
      } finally {
        if (activeReplayAckTokenByKey.get(key) === entry.token) {
          activeReplayAckTokenByKey.delete(key);
        }
      }
    }
  } finally {
    flushingPendingDeliveryAcks = false;
    if (
      !transientFailure &&
      !skippedLive &&
      pendingDeliveryAcks.size > 0 &&
      activeControlHandler
    ) {
      void flushPendingDeliveryAcks();
    }
  }
}

async function ensureWatcherControlOwnerReady(
  signal?: AbortSignal,
): Promise<void> {
  if (!activeControlHandler) {
    serveWatcherControlRequests(createDefaultWatcherControlHandler());
  }
  try {
    await awaitWithSignal(ensureDaemonPipelineOwnerSettlement(), signal);
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    throw new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.initiatedWork.watcher.unavailable',
        message: 'The desktop watcher owner is not connected.',
        retry: { kind: 'never' },
      },
      error,
    );
  }
}

export async function listWatchersInDaemon(
  params: WatcherListParams,
  signal?: AbortSignal,
): Promise<WatcherReport> {
  await ensureWatcherControlOwnerReady(signal);
  const client = await connectControl(signal);
  return sendStore(
    () =>
      client.query(
        'core.initiatedWork.watcher.list',
        params,
        signal ? { signal } : undefined,
      ),
    signal,
  );
}

export async function createWatcherInDaemon(
  params: WatcherCreateParams,
  idempotencyKey: string,
  signal?: AbortSignal,
  markDispatched?: () => void,
): Promise<WatcherReport> {
  await ensureWatcherControlOwnerReady(signal);
  const client = await connectControl(signal);
  return sendStore(
    () =>
      client.instruction('core.initiatedWork.watcher.create', params, {
        metadata: { idempotencyKey },
        ...(signal ? { signal } : {}),
        ...(markDispatched ? { markDispatched } : {}),
      }),
    signal,
  );
}

export async function deleteWatchersInDaemon(
  params: WatcherDeleteParams,
  idempotencyKey: string,
  signal?: AbortSignal,
  markDispatched?: () => void,
): Promise<WatcherReport> {
  await ensureWatcherControlOwnerReady(signal);
  const client = await connectControl(signal);
  return sendStore(
    () =>
      client.instruction('core.initiatedWork.watcher.delete', params, {
        metadata: { idempotencyKey },
        ...(signal ? { signal } : {}),
        ...(markDispatched ? { markDispatched } : {}),
      }),
    signal,
  );
}

export async function holdWatcherFiringInDaemon(
  params: WatcherFiringHoldParams,
  signal?: AbortSignal,
): Promise<WatcherFiringHoldResult> {
  const key = firingHoldRouteKey(params);
  const endOp = beginHoldOp(key);
  try {
    firingHoldIntentGenByKey.set(key, ++firingHoldIntentSeq);
    pendingFiringReleases.delete(key);
    await ensureWatcherControlOwnerReady(signal);
    const client = await connectControl(signal);
    return await sendStore(
      () =>
        client.instruction(
          'core.initiatedWork.watcher.firingHold.set',
          params,
          signal ? { signal } : undefined,
        ),
      signal,
    );
  } finally {
    endOp();
  }
}

export async function releaseWatcherFiringInDaemon(
  params: WatcherFiringHoldParams,
  signal?: AbortSignal,
  onSettled?: () => void,
): Promise<WatcherFiringHoldResult> {
  const key = firingHoldRouteKey(params);
  const endOp = beginHoldOp(key);
  const gen = ++firingHoldIntentSeq;
  try {
    firingHoldIntentGenByKey.set(key, gen);
    pendingFiringReleases.delete(key);
    if (!activeControlHandler) {
      serveWatcherControlRequests(createDefaultWatcherControlHandler());
    }
    try {
      const result = await sendFiringRelease(params, signal, { key, gen });
      if (pendingFiringReleases.get(key)?.gen === gen) {
        pendingFiringReleases.delete(key);
      }
      if (isReleaseIntentCurrent(key, gen)) {
        onSettled?.();
      }
      return result;
    } catch (error) {
      if (isRetryableReleaseError(error) && isReleaseIntentCurrent(key, gen)) {
        if (
          !pendingFiringReleases.has(key) &&
          pendingFiringReleases.size >= MAX_PENDING_FIRING_RELEASES
        ) {
          throw new CanopyOperationError(
            {
              kind: 'resource_exhausted',
              code: LOCAL_RELEASE_QUEUE_FULL_CODE,
              message: 'Too many pending watcher firing releases are queued.',
              retry: { kind: 'never' },
            },
            error,
          );
        }
        pendingFiringReleases.set(key, {
          params,
          gen,
          ...(onSettled ? { onSettled } : {}),
        });
        armWatchersOwnerRetry?.();
      }
      throw error;
    }
  } finally {
    endOp();
  }
}

export async function acknowledgeWatcherMessageDeliveryInDaemon(
  params: WatcherDeliveryAcknowledgeParams,
  signal?: AbortSignal,
): Promise<WatcherDeliveryAcknowledgeResult> {
  const key = deliveryAckRouteKey(params);
  if (!activeControlHandler) {
    serveWatcherControlRequests(createDefaultWatcherControlHandler());
  }
  const initialToken = await currentPendingDeliveryToken(
    params.watcherId,
    params.deliveryId,
  );
  const queued = pendingDeliveryAcks.get(key);
  if (queued && initialToken !== null && queued.token !== initialToken) {
    pendingDeliveryAcks.delete(key);
  }
  inFlightLiveAckCountByKey.set(
    key,
    (inFlightLiveAckCountByKey.get(key) ?? 0) + 1,
  );
  let queuedHere = false;
  try {
    const result = await sendDeliveryAck(params, signal);
    const after = pendingDeliveryAcks.get(key);
    if (
      after &&
      (params.stage !== 'received' ||
        after.params === params ||
        (initialToken !== null && after.token !== initialToken))
    ) {
      pendingDeliveryAcks.delete(key);
    }
    return result;
  } catch (error) {
    if (
      isRetryableReleaseError(error) &&
      activeControlHandler !== null &&
      initialToken !== null
    ) {
      const currentToken = await currentPendingDeliveryToken(
        params.watcherId,
        params.deliveryId,
      );
      if (currentToken === initialToken) {
        await queuePendingDeliveryAck(params, initialToken);
        queuedHere = true;
        armWatchersOwnerRetry?.();
      }
    }
    throw error;
  } finally {
    const remaining = (inFlightLiveAckCountByKey.get(key) ?? 1) - 1;
    if (remaining <= 0) {
      inFlightLiveAckCountByKey.delete(key);
      if (!queuedHere && pendingDeliveryAcks.has(key) && activeControlHandler) {
        void flushPendingDeliveryAcks();
      }
    } else {
      inFlightLiveAckCountByKey.set(key, remaining);
    }
  }
}
