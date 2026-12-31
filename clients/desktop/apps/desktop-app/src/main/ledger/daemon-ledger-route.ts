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
  LEDGER_ENTRY_GET_SCHEMA_REVISION,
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

export const DAEMON_LEDGER_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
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
  if (!session.manifest.has(kind, operation)) throw unavailable();
  return session;
}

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
  if (reason === null && !(wrapped instanceof CanopyClientError)) throw wrapped;
  return unavailable();
}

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

export async function forwardLedgerCallToDaemon(
  operation: LedgerOperation,
  params: { readonly _meta?: CanopyRequestMetadata },
  context: CanopyHandlerContext,
  binding: LedgerCallerBinding | undefined,
): Promise<unknown> {
  const mode = operation in QUERY_OPERATIONS ? 'query' : 'command';
  if (binding === undefined)
    throw ledgerOperationError('FORBIDDEN', { operation, mode });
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
    if (
      operation === 'core.ledger.entry.get' &&
      (session.manifest.schemaRevisions?.get(operation) ?? 1) <
        LEDGER_ENTRY_GET_SCHEMA_REVISION
    )
      delete rest.revision;
    const options = { metadata, signal: context.signal };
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
  readonly respond: (request: LedgerHostRequest) => Promise<unknown>;
  readonly onChange: (change: LedgerHostChange) => void;
  readonly onAttached: () => void;
}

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
