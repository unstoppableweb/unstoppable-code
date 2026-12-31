import {
  CanopyClientError,
  createCanopyEventSubscription,
  runAgentHostRead,
  type AgentHostReadAttempt,
} from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  canopyCancelledError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  selectAgentHostRoute,
  type AgentHostRoute,
} from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  CORE_SEARCH_EVENT_FAMILY,
  CORE_SEARCH_GRANTS,
  CORE_SEARCH_INDEX_CHANGED_EVENT,
  type CanopyQueryParams,
  type CanopyQueryRequestMetadata,
  type CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import {
  validateCoreSearchParams,
  type CoreSearchAdapter,
} from './core-search-adapter';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { markUnreachable } from './electron-daemon-connection';
import type { ElectronDaemonClient } from './electron-daemon-host';

export const DAEMON_SEARCH_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export interface DaemonSearchReads {
  query(
    params: CanopyQueryParams<'core.search.query'>,
    attempt: AgentHostReadAttempt,
    signal?: AbortSignal,
    metadata?: CanopyQueryRequestMetadata,
  ): Promise<CanopyQueryResult<'core.search.query'>>;
}

export interface CoreSearchReadRoute {
  readonly route?: () => AgentHostRoute;
  readonly daemon?: DaemonSearchReads;
}

export function selectDaemonSearchRoute(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
  platform?: PlatformOperatingSystem | null,
): AgentHostRoute {
  let os = platform;
  if (os === undefined) {
    try {
      os = hostPlatformOperatingSystem();
    } catch {
      return 'in_process';
    }
  }
  return os !== null && DAEMON_SEARCH_PLATFORMS[os]
    ? selectAgentHostRoute(rows)
    : 'in_process';
}

function unavailableDaemonError(error: unknown): CanopyClientError {
  return error instanceof CanopyClientError
    ? error
    : new CanopyClientError({
        kind: 'unavailable',
        message: 'The search service is unavailable.',
        retry: { kind: 'same_request', delayMs: 1_000 },
      });
}

const owner = new AbortController();

async function searchSession(
  attempt: AgentHostReadAttempt,
): Promise<ElectronDaemonClient> {
  let client: ElectronDaemonClient;
  let stage: 'host_unavailable' | 'connection_lost' = 'host_unavailable';
  try {
    const { authorityId } = await getElectronDaemonFilesContext();
    stage = 'connection_lost';
    client = (
      await getElectronDaemonConnections().get(
        {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:search-reads',
          authorityId,
          interfaceKind: 'desktop',
          grants: [CORE_SEARCH_GRANTS.read],
        },
        owner.signal,
      )
    ).client;
  } catch (error) {
    throw markUnreachable(unavailableDaemonError(error), stage);
  }
  attempt.markReached();
  return client;
}

export async function daemonSearchCatalog(
  params: CanopyQueryParams<'core.search.catalog'>,
): Promise<CanopyQueryResult<'core.search.catalog'>> {
  return runAgentHostRead({
    operation: 'core.search.catalog',
    daemon: async (attempt) => {
      const client = await searchSession(attempt);
      return client.query('core.search.catalog', params);
    },
  });
}

export async function daemonPaletteQuery(
  params: CanopyQueryParams<'core.search.query'>,
): Promise<CanopyQueryResult<'core.search.query'>> {
  return runAgentHostRead({
    operation: 'core.search.query',
    daemon: (attempt) => electronDaemonSearchReads.query(params, attempt),
  });
}

type PaletteResult = NonNullable<
  CanopyQueryResult<'core.search.query'>['results']
>[number];

export async function daemonResultsWithoutBotMemory(
  hits: readonly PaletteResult[],
  query: string,
): Promise<readonly PaletteResult[]> {
  const { results } = await daemonPaletteQuery({
    query,
    limit: 1,
    cursor: null,
    sources: [],
    scope: {},
    palette: { linkedPersonalWorkspaceIds: [], withoutBotMemory: [...hits] },
  });
  return results ?? [];
}

const electronDaemonSearchReads: DaemonSearchReads = {
  query: async (params, attempt, signal, metadata) => {
    const client = await searchSession(attempt);
    try {
      return await client.query('core.search.query', params, {
        signal,
        metadata,
      });
    } catch (error) {
      throw !(error instanceof CanopyClientError) &&
        client.signal.aborted &&
        !owner.signal.aborted
        ? unavailableDaemonError(error)
        : error;
    }
  },
};

const SEARCH_UPDATES_RETRY_MS = 5_000;

export function followDaemonSearchUpdates(
  notify: () => void,
  route: () => AgentHostRoute = () => selectDaemonSearchRoute(),
): () => void {
  const stop = new AbortController();
  const subscription = createCanopyEventSubscription({
    families: [CORE_SEARCH_EVENT_FAMILY],
    signal: stop.signal,
    snapshot: () => {
      notify();
      return Promise.resolve(null);
    },
    handle: (delivery) => {
      if (
        delivery.kind === 'gap' ||
        delivery.event.name === CORE_SEARCH_INDEX_CHANGED_EVENT
      )
        notify();
      return Promise.resolve();
    },
  });
  let attached: ElectronDaemonClient | null = null;
  const follow = async (): Promise<void> => {
    if (stop.signal.aborted || route() !== 'daemon') return;
    const authority = attached?.identity.authorityId;
    if (
      attached &&
      !attached.signal.aborted &&
      authority &&
      subscription.state(authority) === 'open'
    )
      return;
    try {
      const { authorityId } = await getElectronDaemonFilesContext();
      const client = (
        await getElectronDaemonConnections().get(
          {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:search-updates',
            authorityId,
            interfaceKind: 'desktop',
            grants: ['core.events.read'],
          },
          stop.signal,
        )
      ).client;
      attached = client;
      await subscription.attach(client);
    } catch {}
  };
  const timer = setInterval(() => void follow(), SEARCH_UPDATES_RETRY_MS);
  timer.unref?.();
  void follow();
  return () => {
    clearInterval(timer);
    stop.abort();
    void subscription.close();
  };
}

export function routeCoreSearchQueries(
  inProcess: CoreSearchAdapter,
  options: CoreSearchReadRoute = {},
): CoreSearchAdapter {
  const route =
    options.route ?? ((): AgentHostRoute => selectDaemonSearchRoute());
  const daemon = options.daemon ?? electronDaemonSearchReads;
  return {
    queries: {
      'core.search.query': async (
        params: CanopyQueryParams<'core.search.query'>,
        context: CanopyHandlerContext,
      ): Promise<CanopyQueryResult<'core.search.query'>> => {
        if (params.palette !== undefined)
          throw canopyInvalidArgumentError(
            'Palette hints require the desktop search handler.',
          );
        if (route() !== 'daemon') {
          return inProcess.queries['core.search.query'](params, context);
        }
        validateCoreSearchParams(params);
        if (context.signal.aborted) throw canopyCancelledError();
        const scope = { ...params.scope };
        delete scope.authorityId;
        const { deadlineAt, traceparent, tracestate } = context.metadata;
        const metadata: CanopyQueryRequestMetadata = {
          ...(deadlineAt !== undefined && { deadlineAt }),
          ...(traceparent !== undefined && { traceparent }),
          ...(tracestate !== undefined && { tracestate }),
        };
        try {
          return await runAgentHostRead({
            operation: 'core.search.query',
            daemon: (attempt) =>
              daemon.query(
                { ...params, scope },
                attempt,
                context.signal,
                metadata,
              ),
          });
        } catch (error) {
          if (error instanceof CanopyClientError) {
            const { kind, message, details, retry } = error.payload;
            throw new CanopyOperationError(
              {
                kind,
                message,
                ...(details !== undefined && { details }),
                retry:
                  retry.kind === 'same_idempotency_key'
                    ? { kind: 'never' }
                    : retry,
              },
              error,
            );
          }
          throw error;
        }
      },
    },
  };
}
