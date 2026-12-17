import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { LedgerStorageHostError } from '@canopy/core-runtime/node/ledger/storage-host';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type { LedgerCallerBinding } from '@canopy/core-runtime/node/ledger/caller-bindings';
import type { LedgerPausedPipelineAgent } from '@canopy/core-runtime/node/ledger/pipeline-agent-owners';
import {
  ledgerOperationError,
  type LedgerOperation,
} from '@canopy/core-runtime/node/ledger/service-errors';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  LEDGER_GRANTS,
  LEDGER_HOST_GRANT,
  LEDGER_STORE_GRANT,
  type CanopyCallerDescriptor,
  type CanopyRequestMetadata,
  type LedgerHostChange,
  type LedgerHostRequest,
  type LedgerHostResponse,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  onElectronDaemonConnectionsDisposed,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { logMainProcessWarn } from '../lib/main-process-logging';

/*
 * Electron main's route to the Agent Ledger on core-daemon (CAN-9905 LG-2a,
 * Ruling 12:23 UK Dec 14). The daemon is the only writer of `<data>/ledger/`:
 * the database and its intent journals, on macOS, Linux and Windows. Since
 * LG-3b2 the whole engine runs there; main sends only the database probe on
 * its store connection, and nothing else reaches the store. Main opens
 * nothing under `<data>/ledger/` and has no in-process fallback: a daemon
 * that cannot take a call refuses it as STORAGE_UNAVAILABLE.
 */

/**
 * Which hosts run the Agent Ledger on the daemon, its store (LG-2a) and its
 * service (LG-3a): every one.
 */
export const DAEMON_LEDGER_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  // Windows main is the proven peer of the daemon it spawned (CAN-5771 D19).
  win32: true,
};

const CONSUMER = 'ledger_store';
const CLIENT_INSTANCE_ID = 'electron-main:ledger-store';
const owner = new AbortController();

function unavailable(): LedgerStorageHostError {
  return new LedgerStorageHostError(
    'STORAGE_UNAVAILABLE',
    'The Agent Ledger store is unavailable',
  );
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Main's store connection, and its Ledger connection (LG-3a). */
const CONNECTIONS = {
  store: { clientInstanceId: CLIENT_INSTANCE_ID, grants: [LEDGER_STORE_GRANT] },
  ledger: {
    clientInstanceId: 'electron-main:ledger',
    grants: [
      LEDGER_HOST_GRANT,
      LEDGER_GRANTS.read,
      LEDGER_GRANTS.write,
      LEDGER_GRANTS.publishSummary,
    ],
  },
} as const;

async function acquireSession(
  operation: string,
  connection: keyof typeof CONNECTIONS = 'store',
  kind: 'operations' | 'streams' = 'operations',
): Promise<ElectronDaemonClient> {
  const platform = hostPlatform();
  if (platform === null || !DAEMON_LEDGER_PLATFORMS[platform])
    throw unavailable();
  const health = getElectronDaemonHealth();
  health.setConsumerEnabled(CONSUMER, true);
  if (health.isLatched()) throw unavailable();
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    authorityId,
    interfaceKind: 'desktop',
    clientInstanceId: CONNECTIONS[connection].clientInstanceId,
    grants: [...CONNECTIONS[connection].grants],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  // A daemon from before the cutover holds no store: nothing is sent.
  if (!session.manifest.has(kind, operation)) throw unavailable();
  return session;
}

/** An outage or refusal as the engine's typed store error. */
function storeError(
  error: unknown,
  session?: ElectronDaemonClient,
): LedgerStorageHostError {
  if (error instanceof LedgerStorageHostError) return error;
  const wrapped =
    session !== undefined && session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  const reason = daemonUnreachableReason(wrapped);
  if (reason !== null) getElectronDaemonHealth().noteFallback(CONSUMER, reason);
  // A refusal (grant, validation) is no store answer either: nothing ran.
  if (reason === null && !(wrapped instanceof CanopyClientError)) throw wrapped;
  return unavailable();
}

/** One call on main's store or Ledger session; outages as STORAGE_UNAVAILABLE. */
export async function onLedgerStore<T>(
  operation: string,
  call: (session: ElectronDaemonClient) => Promise<T>,
  connection: keyof typeof CONNECTIONS = 'store',
): Promise<T> {
  let session: ElectronDaemonClient;
  try {
    session = await acquireSession(operation, connection);
  } catch (error) {
    throw storeError(error);
  }
  try {
    return await call(session);
  } catch (error) {
    throw storeError(error, session);
  }
}

/** The daemon's database probe; rejects when it cannot tell. */
export async function statLedgerDatabaseOnDaemon(): Promise<{
  isFile(): boolean;
}> {
  const { mayExist } = await onLedgerStore(
    'core.ledger.store.exists',
    (session) =>
      session.query('core.ledger.store.exists', {}, { signal: session.signal }),
  );
  return { isFile: (): boolean => mayExist };
}

/*
 * CAN-9905 LG-3a (Ruling 16:18 UK Dec 14): the daemon runs the Ledger
 * service. Main forwards each `core.ledger.*` call its dispatcher admitted,
 * with the caller binding it resolved for that call as host-reserved
 * metadata (Q4), and answers the daemon's host channel. A daemon that cannot
 * take a call refuses it as `core.ledger.storageUnavailable`; nothing runs
 * in process.
 */

/**
 * The request metadata main forwards with a Ledger call, built only from the
 * dispatch context its dispatcher admitted (CAN-9905 LG-3a n1), never from
 * the caller's `params._meta`. Only transport members pass: deadline, trace
 * and, for a command, the idempotency key. Host-reserved members are main's
 * to set: `ledgerCallerBinding` comes from main's registry, and no other
 * host-reserved member (`dispatchId` included) is ever forwarded, since the
 * daemon would scope or trust it as main's own.
 */
function forwardedMetadata(
  context: CanopyHandlerContext,
  mode: 'query' | 'command',
): Partial<CanopyRequestMetadata> {
  const { deadlineAt, traceparent, tracestate } = context.metadata;
  const idempotencyKey =
    mode === 'command' ? context.metadata.idempotencyKey : undefined;
  return {
    ...(deadlineAt !== undefined && { deadlineAt }),
    ...(traceparent !== undefined && { traceparent }),
    ...(tracestate !== undefined && { tracestate }),
    ...(idempotencyKey !== undefined && { idempotencyKey }),
  };
}

/**
 * One forwarded `core.ledger.*` call, as the caller main bound for it. The
 * binding comes only from main's registry; a call with none is refused as
 * forbidden here and never reaches the daemon.
 */
export async function forwardLedgerCallToDaemon(
  operation: LedgerOperation,
  params: { readonly _meta?: CanopyRequestMetadata },
  context: CanopyHandlerContext,
  binding: LedgerCallerBinding | undefined,
): Promise<unknown> {
  const mode = operation in QUERY_OPERATIONS ? 'query' : 'command';
  if (binding === undefined)
    throw ledgerOperationError('FORBIDDEN', { operation, mode });
  // The caller's own `_meta` is never forwarded (n1).
  const rest: Record<string, unknown> = { ...params };
  delete rest._meta;
  const metadata = {
    ...forwardedMetadata(context, mode),
    ledgerCallerBinding: JSON.stringify({
      binding,
      interfaceKind: context.caller.interfaceKind,
      authorityId: context.caller.authorityId,
    }),
  };
  let session: ElectronDaemonClient | undefined;
  try {
    session = await acquireSession(operation, 'ledger');
    const options = { metadata, signal: context.signal };
    // The dispatcher already validated the params against these definitions.
    const send = session as unknown as Record<
      'query' | 'instruction',
      (name: string, params: object, sent: object) => Promise<unknown>
    >;
    return await (mode === 'query'
      ? send.query(operation, rest, options)
      : send.instruction(operation, rest, options));
  } catch (error) {
    if (error instanceof CanopyClientError && !isOutage(error, session))
      throw new CanopyOperationError(error.payload, error);
    if (!(error instanceof LedgerStorageHostError)) storeError(error, session);
    throw ledgerOperationError('STORAGE_UNAVAILABLE', { operation, mode });
  }
}

const QUERY_OPERATIONS = {
  'core.ledger.entries.search': true,
  'core.ledger.entry.get': true,
  'core.ledger.owners.list': true,
  'core.ledger.changes.list': true,
  'core.ledger.rollups.list': true,
  'core.ledger.workSummary.get': true,
};

function isOutage(
  error: unknown,
  session: ElectronDaemonClient | undefined,
): boolean {
  const wrapped =
    session !== undefined && session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  return daemonUnreachableReason(wrapped) !== null;
}

/** Main's answer to one host request, on the session it came on. */
async function answer(
  session: ElectronDaemonClient,
  request: LedgerHostRequest,
  respond: (request: LedgerHostRequest) => Promise<unknown>,
): Promise<void> {
  let response: LedgerHostResponse;
  try {
    const value = await respond(request);
    response = { ok: true, valueJson: JSON.stringify(value ?? null) };
  } catch {
    response = { ok: false, reason: 'failed' };
  }
  await session
    .instruction('core.ledger.hostRequest.respond', {
      requestId: request.requestId,
      response,
    })
    .catch(() => undefined);
}

/** Sends main's paused pipeline agents to the daemon (gap fix 1). */
export async function replaceLedgerPipelineAgentsOnDaemon(
  generation: number,
  agents: readonly LedgerPausedPipelineAgent[],
): Promise<void> {
  const session = await acquireSession(
    'core.ledger.pipelineAgents.replace',
    'ledger',
  );
  await session.instruction('core.ledger.pipelineAgents.replace', {
    generation,
    agents: [...agents],
  });
}

const REATTACH_MIN_MS = 500;
const REATTACH_MAX_MS = 30_000;

/**
 * Follows one of the daemon's Ledger streams while main runs: a dropped
 * stream reattaches with backoff. `onItem` gets the session the item came on,
 * so an answer goes back on the same connection.
 */
function followLedgerDaemonStream<Item>(
  stream: 'core.ledger.hostRequests' | 'core.ledger.changes',
  onItem: (item: Item, session: ElectronDaemonClient) => void,
  onAttached?: () => void,
): () => void {
  let closed = false;
  let connecting = false;
  let delayMs = REATTACH_MIN_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: { close(): void } | undefined;

  const scheduleReattach = (): void => {
    if (closed || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      attach();
    }, delayMs);
    timer.unref?.();
    delayMs = Math.min(delayMs * 2, REATTACH_MAX_MS);
  };
  const detach = (): void => {
    const current = active;
    active = undefined;
    current?.close();
  };

  function attach(): void {
    if (closed || connecting || active) return;
    connecting = true;
    void acquireSession(stream, 'ledger', 'streams')
      .then(async (session) => {
        const handle = await session.openStream(stream, {
          cursor: null,
        });
        if (closed || session.signal.aborted) {
          handle.close();
          scheduleReattach();
          return;
        }
        let unsubscribe = (): void => undefined;
        const onAbort = (): void => {
          if (active?.close !== close) return;
          detach();
          scheduleReattach();
        };
        const close = (): void => {
          session.signal.removeEventListener('abort', onAbort);
          unsubscribe();
          handle.close();
        };
        active = { close };
        session.signal.addEventListener('abort', onAbort, { once: true });
        unsubscribe = handle.onFrame((frame) => {
          if (active?.close !== close) return;
          if (frame.kind === 'item') {
            onItem(frame.item as unknown as Item, session);
            return;
          }
          detach();
          scheduleReattach();
        });
        delayMs = REATTACH_MIN_MS;
        onAttached?.();
      })
      .catch(() => {
        scheduleReattach();
      })
      .finally(() => {
        connecting = false;
      });
  }

  // A teardown of main's daemon sessions drops the stream; reattach after it.
  // Without the hook the stream still reattaches when its frames end.
  let stopDispose = (): void => undefined;
  try {
    stopDispose = onElectronDaemonConnectionsDisposed(() => {
      detach();
      scheduleReattach();
    });
  } catch (error) {
    logMainProcessWarn(
      `[ledger] ${stream}: following without the session teardown hook`,
      error,
    );
  }
  attach();
  return (): void => {
    closed = true;
    clearTimeout(timer);
    timer = undefined;
    stopDispose();
    detach();
  };
}

const hostChannelAttachedListeners = new Set<() => void>();

/**
 * Hears each time main's Ledger host channel (re)attaches, as after a
 * core-daemon restart, which forgets what main told it. Returns the stop.
 */
export function onLedgerHostChannelAttached(listener: () => void): () => void {
  const entry = (): void => listener();
  hostChannelAttachedListeners.add(entry);
  return (): void => {
    hostChannelAttachedListeners.delete(entry);
  };
}

function noteLedgerHostChannelAttached(): void {
  for (const listener of [...hostChannelAttachedListeners]) {
    try {
      listener();
    } catch (error) {
      logMainProcessWarn('[ledger] host channel attach listener threw', error);
    }
  }
}

export interface LedgerDaemonChannelHandlers {
  /** Answers one host request; a throw answers `failed`. */
  readonly respond: (request: LedgerHostRequest) => Promise<unknown>;
  readonly onChange: (change: LedgerHostChange) => void;
  /** The host request stream (re)attached: resend main's snapshots. */
  readonly onAttached: () => void;
}

/** Follows the daemon's host requests and changes until the returned stop. */
export function followLedgerDaemonChannel(
  handlers: LedgerDaemonChannelHandlers,
): () => void {
  const stopRequests = followLedgerDaemonStream<LedgerHostRequest>(
    'core.ledger.hostRequests',
    (request, session) => void answer(session, request, handlers.respond),
    () => {
      try {
        handlers.onAttached();
      } finally {
        noteLedgerHostChannelAttached();
      }
    },
  );
  const stopChanges = followLedgerDaemonStream<LedgerHostChange>(
    'core.ledger.changes',
    (change) => handlers.onChange(change),
  );
  return (): void => {
    stopRequests();
    stopChanges();
  };
}
