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
  readonly afterSend?: () => Promise<void>;
  readonly savedChats?: {
    readonly check: () => Promise<void>;
    readonly prune: (marketplaceId: string) => Promise<void>;
    readonly onIncomplete?: (marketplaceId: string) => void;
  };
}

function marketplaceGone(result: unknown): boolean {
  if (typeof result !== 'object' || result === null) return false;
  const data: unknown = Reflect.get(result, 'data');
  return (
    Reflect.get(result, 'success') === true &&
    typeof data === 'object' &&
    data !== null &&
    Reflect.get(data, 'marketplace') === null
  );
}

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

export interface InProcessFallback {
  readonly daemonDeclined: boolean;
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
  onProgress?: ProgressSink,
  assertCanSend?: () => void,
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
export const marketplaceProgressRelay = new MarketplaceProgressRelay();
const PROGRESS_OPERATIONS: Partial<Record<PluginWriteOp, 'add' | 'refresh'>> = {
  'core.catalog.pluginMarketplace.add': 'add',
  'core.catalog.pluginMarketplace.refresh': 'refresh',
};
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
  if (
    payload.kind === 'capability_unavailable' &&
    (payload.code === CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached ||
      payload.code === CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined)
  ) {
    return payload.code;
  }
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
    assertCanSend?: () => void,
  ): Promise<RoutedOutcome<OpResult<K>, TInProcess>> {
    const client = await acquireSession(operation, prepared.minimumRevision);
    if (!('instruction' in client))
      return { routed: false, result: await inProcess(client) };
    const afterSend = NO_CATALOG_EFFECT.has(operation)
      ? (): Promise<void> => Promise.resolve()
      : afterCatalogSend;
    const params = withPluginMarketplaceRowRevision(
      operation,
      prepared.params,
      client.manifest.schemaRevisions?.get(operation),
    );
    const instruct = (): Promise<OpResult<K>> =>
      client.instruction(operation, params, { signal: client.signal });
    const progressOperation = PROGRESS_OPERATIONS[operation];
    const { openStream } = client;
    assertCanSend?.();
    let result: OpResult<K>;
    try {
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

  const unfinished = new Map<
    string,
    OpResult<'core.catalog.pluginMarketplace.remove'>
  >();
  async function removeMarketplace<TInProcess>(
    req: Parameters<DaemonPluginWriteRoute['removeMarketplace']>[0],
    fb: (fallback?: InProcessFallback) => Promise<TInProcess>,
    onProgress?: ProgressSink,
    assertCanRemove?: () => void,
  ): Promise<
    RoutedOutcome<OpResult<'core.catalog.pluginMarketplace.remove'>, TInProcess>
  > {
    const { savedChats } = options;
    const refused = (
      error: unknown,
    ): OpResult<'core.catalog.pluginMarketplace.remove'> => ({
      success: false,
      error: error instanceof Error ? error.message : String(error),
    });
    try {
      await savedChats?.check();
    } catch (error) {
      return { routed: true, result: refused(error) };
    }
    const outcome = await send(
      'core.catalog.pluginMarketplace.remove',
      withMeta(req),
      fb,
      ipcFailure,
      onProgress,
      assertCanRemove,
    );
    if (!savedChats) return outcome;
    const gone = marketplaceGone(outcome.result);
    const earlier = unfinished.get(req.id);
    const absent =
      outcome.routed &&
      !outcome.result.success &&
      outcome.result.error === `Marketplace "${req.id}" not found.`;
    if (!gone && !(earlier && absent)) return outcome;
    try {
      await savedChats.prune(req.id);
    } catch (error) {
      savedChats.onIncomplete?.(req.id);
      if (!outcome.routed) throw error;
      unfinished.set(
        req.id,
        gone ? outcome.result : (earlier ?? outcome.result),
      );
      return { routed: true, result: refused(error) };
    }
    unfinished.delete(req.id);
    return earlier && absent ? { routed: true, result: earlier } : outcome;
  }

  return {
    addMarketplace: (req, fb, onProgress) =>
      send(
        'core.catalog.pluginMarketplace.add',
        {
          ...withMeta(req),
          minimumRevision:
            req.fromShare === undefined
              ? undefined
              : CORE_CATALOG_PLUGIN_MARKETPLACE_ADD_SHARE_REVISION,
        },
        fb,
        ipcFailure,
        onProgress,
      ),
    removeMarketplace,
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
  createDaemonPluginWriteRoute({
    afterSend: syncDaemonCatalogToken,
    savedChats: {
      check: async () =>
        (
          await import('../plugins/saved-chat-selections')
        ).assertSavedChatsCanFollow(),
      prune: async (marketplaceId) =>
        (
          await import('../plugins/saved-chat-selections')
        ).pruneMarketplaceFromSavedChats(marketplaceId),
      onIncomplete: (marketplaceId) => {
        void import('../plugins/plugin-service').then((module) =>
          module.scheduleSelectionRefsPruneForMarketplace(
            marketplaceId,
            undefined,
          ),
        );
        void import('../plugins/invocable-inventory-service').then((module) =>
          module.refreshInvocableInventoryAfterMutation(
            'plugins:removeMarketplace',
          ),
        );
      },
    },
  });
