import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import { createHostlessOperationLedger } from '@canopy/core-runtime/node/catalog/plugin-write-hostless';
import {
  MarketplaceProgressRelay,
  type MarketplaceProgressClient,
} from '@canopy/core-runtime/node/catalog/marketplace-progress';
import {
  CORE_CATALOG_PLUGIN_WRITE_CODES,
  CORE_CATALOG_PLUGIN_WRITE_GRANTS,
  CORE_CATALOG_PLUGIN_WRITE_REQUIRED_REVISIONS,
  CORE_CATALOG_PLUGIN_MARKETPLACE_ADD_SHARE_REVISION,
  withPluginMarketplaceRowRevision,
  type CORE_CATALOG_PLUGIN_WRITE_INSTRUCTION_DEFINITIONS,
  type CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CanopySchemaInput,
  type CanopySchemaOutput,
  type CatalogMarketplaceOperationProgress,
} from '@canopy/protocol/canopy-core';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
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
import {
  logMainProcessDebug,
  logMainProcessWarn,
} from './main-process-logging';
import { getDataDir, isSameDataRoot } from './paths';
import { pluginWriteOutageError } from '../plugins/plugin-write-outage';
import { syncDaemonCatalogToken } from '../plugins/plugin-catalog-store';

/**
 * Electron main's `core.catalog.*` plugin/marketplace write route (CAN-3166 S9).
 * Routes all 12 write instructions, and the catalog install alias (CAN-9911
 * I3), on macOS, Linux, and Windows over main's proven
 * peer (`core.catalog.pluginWrite.local`).
 * Session setup failures, another data folder and expired leases refuse
 * before local execution. A preselection hand-back or explicit host decline
 * still requires daemon admission at the service writer. A lost connection
 * after sending throws `same_idempotency_key` unless the
 * session already declined `hostUnattached` for that same operation (CAN-9911
 * T06 D2: the daemon attaches hosts per operation). The harness install
 * writes (`installForHarnesses`, `retryHarnessInstall`,
 * `harnessRecords.update`) have no in-process path: their callers pass a
 * fallback that refuses, so the daemon stays the records' one writer
 * (CAN-9911).
 */

/** Which hosts send plugin/marketplace writes to the daemon. macOS, Linux, and Windows. */
export const DAEMON_PLUGIN_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export type PluginWriteFallbackCode = 'daemon_declined';

export interface DaemonPluginWriteClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<
    ElectronDaemonClient['manifest'],
    'has' | 'schemaRevisions'
  >;
  /** The session's add/refresh progress stream (CAN-9911 S1b). */
  readonly openStream?: MarketplaceProgressClient['openStream'];
}

export interface DaemonPluginWriteRouteOptions {
  readonly platform?: PlatformOperatingSystem | null;
  readonly reachable?: () => boolean;
  readonly session?: (
    sameRootServes?: boolean,
  ) => Promise<DaemonPluginWriteClient | InProcessSession>;
  readonly unreachableReason?: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (code: PluginWriteFallbackCode, reason: string) => void;
  /**
   * Runs once a send reached the daemon, whatever it answered, before the
   * caller sees the outcome (never after a pre-effect decline). The daemon
   * may have published the catalog, so main learns its token (CAN-9911).
   */
  readonly afterSend?: () => Promise<void>;
}

// CAN-9911 I3: the catalog install alias rides the same proven-peer session.
type PluginWriteDefs =
  typeof CORE_CATALOG_PLUGIN_WRITE_INSTRUCTION_DEFINITIONS &
    Pick<
      typeof CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS,
      'core.catalog.plugin.install'
    >;
type PluginWriteOp = keyof PluginWriteDefs;
type OpParams<K extends PluginWriteOp> = CanopySchemaInput<
  PluginWriteDefs[K]['params']
>;
type OpResult<K extends PluginWriteOp> = CanopySchemaOutput<
  PluginWriteDefs[K]['result']
>;
type StripMeta<T> = Omit<T, '_meta'> & { readonly idempotencyKey?: string };

/**
 * Why a write runs in process. `daemonDeclined`: the daemon has no host for
 * the write (`hostUnattached`), so no send of this key ran it (CAN-9911 S1).
 * An admission or per-request decline speaks only for its own send.
 */
export interface InProcessFallback {
  readonly daemonDeclined: boolean;
  /** CAN-9913: the pre-send outage that sent it here, if any. */
  readonly outage?: string;
}

const NOT_DECLINED: InProcessFallback = { daemonDeclined: false };
const DAEMON_DECLINED: InProcessFallback = { daemonDeclined: true };
const outage = (reason: string): InProcessFallback => ({
  daemonDeclined: false,
  outage: reason,
});

export type RoutedOutcome<TDaemon, TInProcess> =
  | { readonly routed: true; readonly result: TDaemon }
  | { readonly routed: false; readonly result: TInProcess };

type ProgressSink = (progress: CatalogMarketplaceOperationProgress) => void;

type OpMethod<K extends PluginWriteOp> = <TInProcess>(
  input: StripMeta<OpParams<K>> &
    (K extends 'core.catalog.recommendedPlugins.apply'
      ? {
          readonly pluginDefaultsPreimage: string;
          readonly expectedCloudAccountId?: string;
        }
      : unknown),
  inProcess: (fallback?: InProcessFallback) => Promise<TInProcess>,
  /** Add and refresh only: the daemon's frames for this write's key. */
  onProgress?: ProgressSink,
) => Promise<RoutedOutcome<OpResult<K>, TInProcess>>;

export interface DaemonPluginWriteRoute {
  addMarketplace: OpMethod<'core.catalog.pluginMarketplace.add'>;
  removeMarketplace: OpMethod<'core.catalog.pluginMarketplace.remove'>;
  updateMarketplace: OpMethod<'core.catalog.pluginMarketplace.update'>;
  refreshMarketplaces: OpMethod<'core.catalog.pluginMarketplace.refresh'>;
  installExternal: OpMethod<'core.catalog.plugin.installExternal'>;
  installBuiltIn: OpMethod<'core.catalog.plugin.installBuiltIn'>;
  installForHarnesses: OpMethod<'core.catalog.plugin.installForHarnesses'>;
  retryHarnessInstall: OpMethod<'core.catalog.plugin.retryHarnessInstall'>;
  /** CAN-9911: every other plugin install record write; main has none. */
  updateHarnessRecords: OpMethod<'core.catalog.plugin.harnessRecords.update'>;
  setCodexCompatDisabled: OpMethod<'core.catalog.plugin.codexCompat.setDisabled'>;
  prepareCodexCompatibility: OpMethod<'core.catalog.plugin.codexCompat.prepare'>;
  applyRecommendedPlugins: OpMethod<'core.catalog.recommendedPlugins.apply'>;
  catalogInstall: OpMethod<'core.catalog.plugin.install'>;
}

const owner = new AbortController();
const IN_PROCESS = Symbol('in process');
type InProcessSession = typeof IN_PROCESS;
const PROGRESS_STREAM = 'core.catalog.pluginMarketplace.progress';
/** One relay for every routed add and refresh: main reads its refresh state. */
export const marketplaceProgressRelay = new MarketplaceProgressRelay();
const PROGRESS_OPERATIONS: Partial<Record<PluginWriteOp, 'add' | 'refresh'>> = {
  'core.catalog.pluginMarketplace.add': 'add',
  'core.catalog.pluginMarketplace.refresh': 'refresh',
};
/**
 * Writes that never touch the plugin catalog (CAN-9911: the per-harness
 * install records), so main does not resync its catalog token after them and
 * a scan already running is not made stale by one.
 */
const NO_CATALOG_EFFECT: ReadonlySet<PluginWriteOp> = new Set([
  'core.catalog.plugin.installForHarnesses',
  'core.catalog.plugin.retryHarnessInstall',
  'core.catalog.plugin.harnessRecords.update',
]);
const UNKNOWN_OUTCOME_KINDS: ReadonlySet<string> = new Set([
  'cancelled',
  'deadline_exceeded',
  'unavailable',
  'internal',
]);

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: a selected host and the daemon not latched unreachable. */
export function selectDaemonPluginWrites(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_PLUGIN_WRITE_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

function defaultNoteFallback(
  code: PluginWriteFallbackCode,
  reason: string,
): void {
  const log =
    reason === CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached
      ? logMainProcessDebug
      : logMainProcessWarn;
  log('Catalog plugin write ran in process', { code, reason });
}

async function defaultAskSession(
  /**
   * Whether a daemon on another spelling of this data folder still serves
   * the write: harness installs and recommendation saves both require the daemon.
   */
  sameRootServes = false,
): Promise<DaemonPluginWriteClient | InProcessSession> {
  getElectronDaemonHealth().setConsumerEnabled('catalog_plugin_writes', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const dataDir = getDataDir();
  if (context.canonicalDataRoot !== dataDir) {
    if (!(await isSameDataRoot(context.canonicalDataRoot, dataDir)))
      throw pluginWriteOutageError('data_root_mismatch');
    // Keep the existing hand-back for an alias of the same directory.
    if (!sameRootServes) return IN_PROCESS;
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:catalog-plugin-writes',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_CATALOG_PLUGIN_WRITE_GRANTS.local],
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

function mayHaveCompleted(idempotencyKey: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      'The plugin change may have completed. Refresh your plugins before trying again.',
    details: { idempotencyKey },
    retry: { kind: 'same_idempotency_key' },
  });
}

function preEffectDeclinedReason(payload: CanopyErrorPayload): string | null {
  // hostDeclined is one request's decline; only hostUnattached marks the
  // session hostless for the operation (CAN-9911 S1).
  if (
    payload.kind === 'capability_unavailable' &&
    (payload.code === CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached ||
      payload.code === CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined)
  ) {
    return payload.code;
  }
  // Only the admission refusal is pre-effect: the lease fence's code-less
  // `not_found` can come after the handler ran, so it stays unknown.
  if (
    payload.kind === 'not_found' &&
    payload.code === undefined &&
    payload.message === DAEMON_LEASE_REQUIRED_MESSAGE
  ) {
    return payload.kind;
  }
  return null;
}

function ipcFailure(payload: CanopyErrorPayload): {
  success: false;
  error: string;
} {
  return { success: false, error: payload.message };
}

function withMeta<T extends { readonly idempotencyKey?: string }>(
  input: T,
): {
  readonly idempotencyKey: string;
  readonly params: Omit<T, 'idempotencyKey'> & {
    readonly _meta: { readonly idempotencyKey: string };
  };
} {
  const { idempotencyKey: provided, ...body } = input;
  const idempotencyKey = provided ?? randomUUID();
  return { idempotencyKey, params: { ...body, _meta: { idempotencyKey } } };
}

export function createDaemonPluginWriteRoute(
  options: DaemonPluginWriteRouteOptions = {},
): DaemonPluginWriteRoute {
  const resolvePlatform = (): PlatformOperatingSystem | null =>
    options.platform === undefined ? hostPlatform() : options.platform;
  const isReachable = (): boolean =>
    options.reachable
      ? options.reachable()
      : !getElectronDaemonHealth().isLatched();
  const getSession = options.session ?? defaultAskSession;
  const getUnreachableReason =
    options.unreachableReason ?? daemonUnreachableReason;
  const noteFallback = options.onFallback ?? defaultNoteFallback;
  const afterCatalogSend =
    options.afterSend ?? ((): Promise<void> => Promise.resolve());
  const hostless = createHostlessOperationLedger<DaemonPluginWriteClient>();

  const outcomeUnknown = (
    client: DaemonPluginWriteClient,
    payload: CanopyErrorPayload | null,
    error: unknown,
  ): boolean => {
    if (client.signal.aborted && !owner.signal.aborted) return true;
    if (payload === null) return getUnreachableReason(error) !== null;
    return (
      payload.retry.kind === 'same_idempotency_key' ||
      UNKNOWN_OUTCOME_KINDS.has(payload.kind) ||
      // A code-less lease fence (expired or moved) can follow the effect.
      ((payload.kind === 'not_found' ||
        payload.kind === 'failed_precondition') &&
        payload.code === undefined)
    );
  };

  async function acquireSession(
    operation: PluginWriteOp,
    minimumRevision = CORE_CATALOG_PLUGIN_WRITE_REQUIRED_REVISIONS[operation] ??
      1,
  ): Promise<DaemonPluginWriteClient | InProcessFallback> {
    const platform = resolvePlatform();
    if (
      platform === null ||
      DAEMON_PLUGIN_WRITE_PLATFORMS[platform] !== true ||
      !isReachable()
    ) {
      // A selected host gets here only when the daemon is latched.
      return platform !== null && DAEMON_PLUGIN_WRITE_PLATFORMS[platform]
        ? outage('latched')
        : NOT_DECLINED;
    }
    let client: DaemonPluginWriteClient | InProcessSession;
    try {
      client = await getSession(
        NO_CATALOG_EFFECT.has(operation) ||
          operation === 'core.catalog.recommendedPlugins.apply',
      );
    } catch (error) {
      const reason = getUnreachableReason(error);
      if (reason === null) throw error;
      getElectronDaemonHealth().noteFallback('catalog_plugin_writes', reason);
      throw pluginWriteOutageError(reason);
    }
    if (client === IN_PROCESS) return NOT_DECLINED;
    // A daemon before CAN-9911 refuses `origin`: those stay in process.
    if (
      !client.manifest.has('operations', operation) ||
      (client.manifest.schemaRevisions?.get(operation) ?? 1) < minimumRevision
    ) {
      noteFallback('daemon_declined', 'not_advertised');
      return NOT_DECLINED;
    }
    return client;
  }

  async function send<K extends PluginWriteOp, TInProcess>(
    operation: K,
    prepared: {
      readonly idempotencyKey: string;
      readonly params: OpParams<K>;
      readonly minimumRevision?: number;
    },
    inProcess: (fallback?: InProcessFallback) => Promise<TInProcess>,
    onRefusal?: (payload: CanopyErrorPayload) => OpResult<K>,
    onProgress?: ProgressSink,
  ): Promise<RoutedOutcome<OpResult<K>, TInProcess>> {
    const client = await acquireSession(operation, prepared.minimumRevision);
    if (!('instruction' in client))
      return { routed: false, result: await inProcess(client) };
    const afterSend = NO_CATALOG_EFFECT.has(operation)
      ? (): Promise<void> => Promise.resolve()
      : afterCatalogSend;
    // CAN-9911 T07: rows past 32 KiB only from a daemon that advertises them.
    const params = withPluginMarketplaceRowRevision(
      operation,
      prepared.params,
      client.manifest.schemaRevisions?.get(operation),
    );
    const instruct = (): Promise<OpResult<K>> =>
      client.instruction(operation, params, { signal: client.signal });
    const progressOperation = PROGRESS_OPERATIONS[operation];
    const { openStream } = client;
    let result: OpResult<K>;
    try {
      // Opened before the send so a fast write's frames reach the caller;
      // a stream that cannot open never fails the write.
      result =
        onProgress &&
        progressOperation &&
        openStream &&
        client.manifest.has('streams', PROGRESS_STREAM)
          ? await marketplaceProgressRelay.run({
              client: {
                openStream: (...args) =>
                  openStream(...args).catch((): { close(): void } => ({
                    close: (): void => undefined,
                  })),
              },
              operation: progressOperation,
              operationId: prepared.idempotencyKey,
              signal: client.signal,
              onProgress,
              send: instruct,
            })
          : await instruct();
    } catch (error) {
      const payload = payloadOf(error);
      const declined =
        payload === null ? null : preEffectDeclinedReason(payload);
      if (declined === null) await afterSend();
      if (payload !== null) {
        if (declined !== null) {
          if (declined === 'not_found')
            throw pluginWriteOutageError('lease_lapsed');
          const unattached =
            declined === CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached;
          if (unattached) hostless.declined(client, operation);
          // TRANSITIONAL (CAN-9911 S1): a typed hand-back names its residual.
          const decline: unknown = Reflect.get(
            Object(payload.details),
            'decline',
          );
          noteFallback(
            'daemon_declined',
            typeof decline === 'string' ? `${declined}:${decline}` : declined,
          );
          return {
            routed: false,
            result: await inProcess(
              unattached ? DAEMON_DECLINED : NOT_DECLINED,
            ),
          };
        }
      }
      if (outcomeUnknown(client, payload, error)) {
        if (hostless.isHostless(client, operation)) {
          noteFallback('daemon_declined', 'hostless_session_lost');
          return { routed: false, result: await inProcess(NOT_DECLINED) };
        }
        throw mayHaveCompleted(prepared.idempotencyKey);
      }
      if (payload !== null) {
        if (onRefusal !== undefined) {
          return { routed: true, result: onRefusal(payload) };
        }
        throw new CanopyOperationError(payload, error);
      }
      throw error;
    }
    await afterSend();
    return { routed: true, result };
  }

  return {
    addMarketplace: (req, fb, onProgress) =>
      send(
        'core.catalog.pluginMarketplace.add',
        {
          ...withMeta(req),
          // CAN-9911 A2: an earlier daemon refuses `fromShare`; main adds it.
          minimumRevision:
            req.fromShare === undefined
              ? undefined
              : CORE_CATALOG_PLUGIN_MARKETPLACE_ADD_SHARE_REVISION,
        },
        fb,
        ipcFailure,
        onProgress,
      ),
    removeMarketplace: (req, fb) =>
      send(
        'core.catalog.pluginMarketplace.remove',
        withMeta(req),
        fb,
        ipcFailure,
      ),
    updateMarketplace: (req, fb) =>
      send(
        'core.catalog.pluginMarketplace.update',
        withMeta(req),
        fb,
        ipcFailure,
      ),
    refreshMarketplaces: (req, fb, onProgress) =>
      send(
        'core.catalog.pluginMarketplace.refresh',
        withMeta(req),
        fb,
        ipcFailure,
        onProgress,
      ),
    installExternal: (req, fb) =>
      send(
        'core.catalog.plugin.installExternal',
        {
          ...withMeta(req),
          minimumRevision: req.origin.kind === 'main' ? 3 : undefined,
        },
        fb,
        ipcFailure,
      ),
    installBuiltIn: (req, fb) =>
      send('core.catalog.plugin.installBuiltIn', withMeta(req), fb, ipcFailure),
    installForHarnesses: (req, fb) =>
      send('core.catalog.plugin.installForHarnesses', withMeta(req), fb),
    retryHarnessInstall: (req, fb) =>
      send('core.catalog.plugin.retryHarnessInstall', withMeta(req), fb),
    updateHarnessRecords: (req, fb) =>
      send('core.catalog.plugin.harnessRecords.update', withMeta(req), fb),
    setCodexCompatDisabled: (req, fb) =>
      send(
        'core.catalog.plugin.codexCompat.setDisabled',
        withMeta(req),
        fb,
        ipcFailure,
      ),
    prepareCodexCompatibility: (req, fb) =>
      send(
        'core.catalog.plugin.codexCompat.prepare',
        withMeta(req),
        fb,
        ipcFailure,
      ),
    applyRecommendedPlugins: (
      { pluginDefaultsPreimage, expectedCloudAccountId, ...req },
      fb,
    ) => {
      const prepared = withMeta(req);
      return send(
        'core.catalog.recommendedPlugins.apply',
        {
          ...prepared,
          params: {
            ...prepared.params,
            _meta: {
              ...prepared.params._meta,
              pluginDefaultsPreimage,
              ...(expectedCloudAccountId && { expectedCloudAccountId }),
            },
          },
        },
        fb,
      );
    },
    catalogInstall: (req, fb) =>
      send('core.catalog.plugin.install', withMeta(req), fb),
  };
}

export const daemonPluginWriteRoute: DaemonPluginWriteRoute =
  createDaemonPluginWriteRoute({ afterSend: syncDaemonCatalogToken });
