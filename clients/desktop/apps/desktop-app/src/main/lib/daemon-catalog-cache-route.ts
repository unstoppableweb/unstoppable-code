import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  WORKER_CATALOG_CACHE_CODES,
  type WorkerMarketplaceScanParamsSchema,
  type WorkerMarketplaceScanResultSchema,
  WORKER_CATALOG_CACHE_GRANTS,
  readWorkerCatalogCacheRefusalDetails,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CanopySchemaInput,
  type CanopySchemaOutput,
  type WORKER_CATALOG_CACHE_INSTRUCTION_DEFINITIONS,
  type WorkerCatalogCacheOutcome,
  type WorkerCatalogCacheToken,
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
import { getDataDir, isSameDataRoot } from './paths';

/**
 * Electron main's only route to the plugin catalog documents (CAN-9911 T03).
 * The daemon is their single writer; this route never falls back to a main
 * writer. A refusal before the send is `not_sent`; a reply is the daemon's
 * own settlement; a lost reply after the send is `outcome_unknown`.
 */

/** Hosts that publish through the daemon: every supported desktop. */
export const DAEMON_CATALOG_CACHE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

type Definitions = typeof WORKER_CATALOG_CACHE_INSTRUCTION_DEFINITIONS;
type Operation = keyof Definitions;
type Params<K extends Operation> = Omit<
  CanopySchemaInput<Definitions[K]['params']>,
  '_meta'
>;
/** Both publications settle with the daemon's token and outcomes. */
type Result = CanopySchemaOutput<
  Definitions['worker.catalog.cache.publish']['result']
>;

export interface DaemonCatalogCacheClient {
  readonly query: ElectronDaemonClient['query'];
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export type CatalogCacheSettlement =
  | { readonly kind: 'published'; readonly result: Result }
  | {
      /** The daemon answered with a refusal; nothing beyond `outcomes` landed. */
      readonly kind: 'refused';
      readonly payload: CanopyErrorPayload;
      readonly token: WorkerCatalogCacheToken | null;
      readonly outcomes: readonly WorkerCatalogCacheOutcome[];
    }
  | {
      /** Nothing reached the daemon; nothing was written. */
      readonly kind: 'not_sent';
      readonly message: string;
      /** Pre-send daemon outage reason, when proven before dispatch. */
      readonly outage?: string;
    }
  | {
      /** Sent, and the reply was lost: either document may be installed. */
      readonly kind: 'outcome_unknown';
      readonly message: string;
    };

export interface DaemonCatalogCacheRouteOptions {
  readonly platform?: PlatformOperatingSystem | null;
  readonly session?: () => Promise<DaemonCatalogCacheClient>;
  readonly reachable?: () => boolean;
}

/**
 * Runs after the session is ready and immediately before the send; a throw
 * settles `not_sent` with its message. It keeps the caller's own fences as
 * close to the daemon's install as the round trip allows.
 */
export type CatalogCacheSendGuard = () => void;

export interface DaemonCatalogCacheRoute {
  scan(
    params: CanopySchemaInput<typeof WorkerMarketplaceScanParamsSchema>,
  ): Promise<CanopySchemaOutput<typeof WorkerMarketplaceScanResultSchema>>;

  publish(
    params: Params<'worker.catalog.cache.publish'>,
    guard?: CatalogCacheSendGuard,
  ): Promise<CatalogCacheSettlement>;
  publishPair(
    params: Params<'worker.catalog.cache.publishPair'>,
    guard?: CatalogCacheSendGuard,
  ): Promise<CatalogCacheSettlement>;
  /** The daemon store's current token, or `null` when it can't be read. */
  token(): Promise<WorkerCatalogCacheToken | null>;
}

const owner = new AbortController();
const UNAVAILABLE =
  "Couldn't save the plugin catalog because the background service isn't available. The existing file hasn't changed.";

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

class CatalogCacheNotSentError extends Error {
  public readonly outage?: string;

  public constructor(message: string, outage?: string) {
    super(message);
    this.name = 'CatalogCacheNotSentError';
    if (outage !== undefined) this.outage = outage;
  }
}

async function defaultSession(): Promise<DaemonCatalogCacheClient> {
  getElectronDaemonHealth().setConsumerEnabled('catalog_cache_writes', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    // Host setup failed before any connection: an outage, as for plugin writes.
    throw markUnreachable(error, 'host_unavailable');
  }
  // The daemon resolves the data root itself; another folder here would
  // publish one root while main reads another. A symlinked spelling of the
  // same folder (`/var` and `/private/var`) is the same root.
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir())))
    throw new CatalogCacheNotSentError(
      "Couldn't save the plugin catalog because the background service uses another data folder. The existing file hasn't changed.",
      'data_root_mismatch',
    );
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:catalog-cache',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [
      WORKER_CATALOG_CACHE_GRANTS.write,
      WORKER_CATALOG_CACHE_GRANTS.scan,
    ],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

function payloadOf(error: unknown): CanopyErrorPayload | null {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : null;
}

/** A transport or lifecycle settlement of the request, not the daemon's answer. */
function isLostReply(payload: CanopyErrorPayload): boolean {
  if (payload.code === WORKER_CATALOG_CACHE_CODES.outcomeUnknown) return false;
  return (
    payload.kind === 'cancelled' ||
    payload.kind === 'deadline_exceeded' ||
    (payload.kind === 'unavailable' &&
      readWorkerCatalogCacheRefusalDetails(payload.details) === null)
  );
}

export function createDaemonCatalogCacheRoute(
  options: DaemonCatalogCacheRouteOptions = {},
): DaemonCatalogCacheRoute {
  const getSession = options.session ?? defaultSession;
  const reachable =
    options.reachable ??
    ((): boolean => !getElectronDaemonHealth().isLatched());

  async function sessionFor(
    operation:
      | Operation
      | 'worker.catalog.marketplace.scan'
      | 'worker.catalog.cache.token',
  ): Promise<DaemonCatalogCacheClient> {
    const platform =
      options.platform === undefined ? hostPlatform() : options.platform;
    if (!platform || !DAEMON_CATALOG_CACHE_PLATFORMS[platform])
      throw new CatalogCacheNotSentError(UNAVAILABLE);
    if (!reachable())
      throw new CatalogCacheNotSentError(UNAVAILABLE, 'latched');
    const client = await getSession();
    if (!client.manifest.has('operations', operation))
      throw new CatalogCacheNotSentError(UNAVAILABLE);
    return client;
  }

  async function send(
    operation: Operation,
    guard: CatalogCacheSendGuard | undefined,
    call: (
      client: DaemonCatalogCacheClient,
      idempotencyKey: string,
    ) => Promise<Result>,
  ): Promise<CatalogCacheSettlement> {
    let client: DaemonCatalogCacheClient;
    try {
      client = await sessionFor(operation);
    } catch (error) {
      if (error instanceof CatalogCacheNotSentError) {
        return {
          kind: 'not_sent',
          message: error.message,
          ...(error.outage !== undefined ? { outage: error.outage } : {}),
        };
      }
      const reason = daemonUnreachableReason(error);
      return {
        kind: 'not_sent',
        message: UNAVAILABLE,
        ...(reason !== null ? { outage: reason } : {}),
      };
    }
    try {
      guard?.();
    } catch (error) {
      return {
        kind: 'not_sent',
        message: error instanceof Error ? error.message : String(error),
      };
    }
    const idempotencyKey = randomUUID();
    try {
      const result = await call(client, idempotencyKey);
      return { kind: 'published', result };
    } catch (error) {
      const payload = payloadOf(error);
      if (payload === null || isLostReply(payload))
        return {
          kind: 'outcome_unknown',
          message:
            'The plugin catalog may have been saved. Refresh your plugins before trying again.',
        };
      const details = readWorkerCatalogCacheRefusalDetails(payload.details);
      return {
        kind: 'refused',
        payload,
        token: details?.token ?? null,
        outcomes: details?.outcomes ?? [],
      };
    }
  }

  return {
    scan: async (params) => {
      const client = await sessionFor('worker.catalog.marketplace.scan');
      return client.query('worker.catalog.marketplace.scan', params, {
        signal: client.signal,
      });
    },
    token: async () => {
      try {
        const client = await sessionFor('worker.catalog.cache.token');
        return (
          await client.query(
            'worker.catalog.cache.token',
            {},
            { signal: client.signal },
          )
        ).token;
      } catch {
        return null;
      }
    },
    publish: (params, guard) =>
      send('worker.catalog.cache.publish', guard, (client, idempotencyKey) =>
        client.instruction(
          'worker.catalog.cache.publish',
          { ...params, _meta: { idempotencyKey } },
          { signal: client.signal },
        ),
      ),
    publishPair: (params, guard) =>
      send(
        'worker.catalog.cache.publishPair',
        guard,
        (client, idempotencyKey) =>
          client.instruction(
            'worker.catalog.cache.publishPair',
            { ...params, _meta: { idempotencyKey } },
            { signal: client.signal },
          ),
      ),
  };
}

export const daemonCatalogCacheRoute: DaemonCatalogCacheRoute =
  createDaemonCatalogCacheRoute();
