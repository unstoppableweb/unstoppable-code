import {
  CanopyClientError,
  type CanopyClientQueryOptions,
  type CanopyClientStreamFrame,
  type CanopyClientStreamHandle,
  type CanopyClientStreamOptions,
} from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  canopyUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import {
  type CanopyHandlerContext,
  type CanopyStreamSink,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { DAEMON_OPERATION_LEDGER_PLATFORMS } from '@canopy/core-runtime/node/operations/ledger-path';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import {
  OPERATION_GRANTS,
  type CanopyCallerDescriptor,
  type CanopySchemaOutput,
  type CoreOperationEventsEndSchema,
  type CoreOperationEventsItem,
  type CoreOperationEventsParams,
  type CoreOperationGetParams,
  type CoreOperationGetResult,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';

const GET = 'core.operation.get';
const EVENTS = 'core.operation.events';

type EventsEnd = CanopySchemaOutput<typeof CoreOperationEventsEndSchema>;
type OperationEventsFrame = CanopyClientStreamFrame<
  CoreOperationEventsItem,
  EventsEnd
>;
type OperationEventsHandle = CanopyClientStreamHandle<
  CoreOperationEventsItem,
  EventsEnd
>;

export interface DaemonOperationReadClient {
  query(
    name: typeof GET,
    params: CoreOperationGetParams,
    options?: CanopyClientQueryOptions,
  ): Promise<CoreOperationGetResult>;
  openStream(
    name: typeof EVENTS,
    params: CoreOperationEventsParams,
    options?: CanopyClientStreamOptions<OperationEventsFrame>,
  ): Promise<OperationEventsHandle>;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
  readonly signal: ElectronDaemonClient['signal'];
}

export interface DaemonOperationReadRouteOptions {
  readonly reachable?: () => boolean;
  readonly session: () => Promise<DaemonOperationReadClient>;
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
}

export type OperationGetHandler = (
  params: CoreOperationGetParams,
  context: CanopyHandlerContext,
) => Promise<CoreOperationGetResult> | CoreOperationGetResult;

export type OperationEventsHandler = (
  params: CoreOperationEventsParams,
  context: CanopyHandlerContext,
  sink: CanopyStreamSink<CoreOperationEventsItem>,
) => Promise<(() => void) | void>;

export interface DaemonOperationReadHandlers {
  readonly get: OperationGetHandler;
  readonly events: OperationEventsHandler;
}

export interface DaemonOperationReadRoute {
  get(
    params: CoreOperationGetParams,
    context: CanopyHandlerContext,
    inProcess: () => Promise<CoreOperationGetResult> | CoreOperationGetResult,
  ): Promise<CoreOperationGetResult>;
  events(
    params: CoreOperationEventsParams,
    context: CanopyHandlerContext,
    sink: CanopyStreamSink<CoreOperationEventsItem>,
    inProcess: () => Promise<(() => void) | void>,
  ): Promise<(() => void) | void>;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function operationReadUnavailable(): CanopyOperationError {
  return canopyUnavailableError('Operation records are unavailable.');
}

function toOperationError(error: unknown): unknown {
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

const LEASE_REQUIRED_MESSAGE =
  'This operation requires a live client lease on this connection.';

function isLeaseRefusal(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return (
    payload?.kind === 'not_found' &&
    payload.code === undefined &&
    payload.message === LEASE_REQUIRED_MESSAGE
  );
}

export function createDaemonOperationReadRoute(
  options: DaemonOperationReadRouteOptions,
): DaemonOperationReadRoute {
  const platform = hostPlatform();
  const selected =
    platform !== null && DAEMON_OPERATION_LEDGER_PLATFORMS[platform] === true;

  async function acquire(
    section: 'operations' | 'streams',
    operation: typeof GET | typeof EVENTS,
  ): Promise<DaemonOperationReadClient | null> {
    if (!selected) return null;
    if (options.reachable?.() === false) throw operationReadUnavailable();
    let client: DaemonOperationReadClient;
    try {
      client = await options.session();
    } catch (error) {
      const reason = options.unreachableReason(error);
      if (reason === null) throw toOperationError(error);
      options.onFallback?.(reason);
      throw operationReadUnavailable();
    }
    if (!client.manifest.has(section, operation)) return null;
    return client;
  }

  return {
    async get(params, context, inProcess) {
      const client = await acquire('operations', GET);
      if (!client) return inProcess();
      try {
        return await client.query(GET, params, { signal: context.signal });
      } catch (error) {
        if (isLeaseRefusal(error)) throw operationReadUnavailable();
        if (client.signal.aborted) options.onFallback?.('connection_lost');
        throw toOperationError(error);
      }
    },

    async events(params, context, sink, inProcess) {
      const client = await acquire('streams', EVENTS);
      if (!client) return inProcess();

      let ended = false;
      let handle: OperationEventsHandle | null = null;
      let closeEarly = false;

      const onDisconnect = (): void => {
        if (ended) return;
        ended = true;
        client.signal.removeEventListener('abort', onDisconnect);
        options.onFallback?.('connection_lost');
        sink.end('error', operationReadUnavailable().payload);
        handle?.close();
      };

      const finish = (action: () => void): void => {
        if (ended) return;
        ended = true;
        client.signal.removeEventListener('abort', onDisconnect);
        action();
        if (handle) handle.close();
        else closeEarly = true;
      };

      const onFrame = (frame: OperationEventsFrame): void => {
        if (ended) return;
        if (frame.kind === 'item') {
          if (sink.emitAt(frame.cursor, frame.item) === null)
            finish(() => undefined);
          return;
        }
        finish(() => {
          sink.endAt(frame.cursor, frame.outcome, frame.error ?? undefined);
        });
      };

      try {
        handle = await client.openStream(EVENTS, params, {
          signal: context.signal,
          onFrame,
        });
      } catch (error) {
        ended = true;
        throw toOperationError(error);
      }

      if (closeEarly || context.signal.aborted) {
        ended = true;
        handle.close();
        return;
      }

      client.signal.addEventListener('abort', onDisconnect, { once: true });
      if (client.signal.aborted) {
        onDisconnect();
        return;
      }

      return (): void => {
        if (ended) return;
        ended = true;
        client.signal.removeEventListener('abort', onDisconnect);
        handle?.close();
      };
    },
  };
}

const owner = new AbortController();

async function defaultSession(): Promise<DaemonOperationReadClient> {
  getElectronDaemonHealth().setConsumerEnabled('operation_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:operation-reads',
    authorityId,
    interfaceKind: 'desktop',
    grants: [OPERATION_GRANTS.read],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

export function daemonOperationReads(
  handlers: DaemonOperationReadHandlers,
): DaemonOperationReadHandlers {
  const route = createDaemonOperationReadRoute({
    reachable: () => !getElectronDaemonHealth().isLatched(),
    session: defaultSession,
    unreachableReason: daemonUnreachableReason,
    onFallback: (reason) =>
      getElectronDaemonHealth().noteFallback('operation_reads', reason),
  });
  return {
    get: (params, context) =>
      route.get(params, context, () => handlers.get(params, context)),
    events: (params, context, sink) =>
      route.events(params, context, sink, () =>
        handlers.events(params, context, sink),
      ),
  };
}
