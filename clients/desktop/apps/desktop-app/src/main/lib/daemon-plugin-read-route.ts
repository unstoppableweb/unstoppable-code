import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CATALOG_GRANTS,
  CORE_CATALOG_PLUGIN_READ_CODES as CODES,
  type CORE_CATALOG_PLUGIN_READ_QUERY_DEFINITIONS,
  type CanopySchemaOutput,
  type CatalogMarketplaceOperationProgress,
} from '@canopy/protocol/canopy-core';
import {
  type PluginComponentContent,
  type PluginManifestPreviewResult,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import type {
  InspectRecommendedPluginsResponse,
  RemoteControlPluginCatalog,
} from '@canopy/desktop-shared/types';
import type { IPCResult } from '@canopy/execution-engine/types/pipeline';
import type {
  MarketplaceOperationProgress,
  PluginsCache,
  ResolvePortablePluginRefsResponse,
} from '@canopy/execution-engine/types/plugins';
import { catalogRefreshState } from '../canopy-runtime/core-catalog-mutation-host';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type {
  ELECTRON_DAEMON_DEFINITIONS,
  ElectronDaemonClient,
} from '../canopy-runtime/electron-daemon-host';
import {
  pluginCatalogReadValidator,
  projectComponentReadTarget,
} from '../plugins/plugin-catalog-store';
import {
  daemonPortablePluginRefsNeedFallback,
  daemonPortableEnableRefNeedsFallback,
  projectDaemonManifestPreview,
  projectDaemonMarketplacesCache,
  projectDaemonPluginCatalog,
  projectDaemonRecommendedPluginsResult,
} from '../services/catalog-account-mcp-rows';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir, isSameDataRoot } from './paths';
import { loadWorkspaceWorktreeCheckoutRoot } from './workspace-persistence';

/** CAN-3166 S8: Electron main's daemon route for `core.catalog.plugin.*` reads. */
export const DAEMON_PLUGIN_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export type PluginReadFallbackCode =
  | 'refresh_running'
  | 'refresh_changed'
  | 'data_root_mismatch'
  | 'daemon_unreachable'
  | 'daemon_declined'
  | 'desktop_fallback';

type Q = (typeof ELECTRON_DAEMON_DEFINITIONS)['queries'];
type ReadOp = keyof typeof CORE_CATALOG_PLUGIN_READ_QUERY_DEFINITIONS;
type Params<K extends ReadOp> = CanopySchemaOutput<Q[K]['params']>;
type Result<K extends ReadOp> = CanopySchemaOutput<Q[K]['result']>;
type Fallback<T> = (outage?: boolean) => Promise<T>; // outage: latched, unreachable, dropped or lapsed (CAN-9913 PR 7.11v)
type IpcPromise<T> = Promise<IPCResult<T>>;
type ComponentResult = PluginComponentContent & { truncated?: true };

const owner = new AbortController();
const IN_PROCESS = Symbol();
const UNAVAILABLE = 'core.catalog.pluginReadUnavailable';
const COMPONENT_FALLBACK = ['core.catalog.pluginComponentInvalid', UNAVAILABLE];

/** Reads only local state: a selected host and the daemon not latched unreachable. */
export function selectDaemonPluginReads(): boolean {
  try {
    return (
      DAEMON_PLUGIN_READ_PLATFORMS[hostPlatformOperatingSystem()] &&
      !getElectronDaemonHealth().isLatched()
    );
  } catch {
    return false;
  }
}

function unreachableReason(error: unknown): string | null {
  const reason = daemonUnreachableReason(error);
  if (reason)
    getElectronDaemonHealth().noteFallback('catalog_plugin_reads', reason);
  return reason;
}

async function runInDaemon<TResult>(
  operation: string,
  call: (session: ElectronDaemonClient) => Promise<TResult | typeof IN_PROCESS>,
  inProcess: Fallback<TResult>,
  fallbackCodes: readonly string[],
): Promise<TResult> {
  const fall = (
    code: PluginReadFallbackCode,
    reason: string,
    outage?: boolean,
  ): Promise<TResult> => {
    logMainProcessWarn('Plugin read ran in process', {
      operation,
      code,
      reason,
    });
    return inProcess(outage);
  };
  if (!selectDaemonPluginReads()) {
    return inProcess(getElectronDaemonHealth().isLatched());
  }
  const before = catalogRefreshState();
  if (before.running) {
    return fall('refresh_running', 'a catalog refresh is running');
  }
  // Null on a data root mismatch: that fallback runs after the try, so its
  // in-process failure is never taken for an unreachable daemon.
  let session: ElectronDaemonClient | null;
  try {
    getElectronDaemonHealth().setConsumerEnabled('catalog_plugin_reads', true);
    let context: { authorityId: string; canonicalDataRoot: string };
    try {
      context = await getElectronDaemonFilesContext();
    } catch (error) {
      throw markUnreachable(error, 'host_unavailable');
    }
    session = !(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))
      ? null
      : (
          await getElectronDaemonConnections().get(
            {
              principalId: 'local-desktop-user',
              clientInstanceId: 'electron-main:catalog-plugin-reads',
              authorityId: context.authorityId,
              interfaceKind: 'desktop',
              grants: [CATALOG_GRANTS.read],
            },
            owner.signal,
          )
        ).client;
  } catch (error) {
    const reason = unreachableReason(error);
    if (reason) return fall('daemon_unreachable', reason, true);
    throw error;
  }
  if (session === null) {
    return fall('data_root_mismatch', 'another data root spelling');
  }

  let answer: TResult | typeof IN_PROCESS;
  try {
    answer = await call(session);
  } catch (error) {
    const wrapped = session.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
    const reason = unreachableReason(wrapped);
    if (reason) return fall('daemon_unreachable', reason, true);
    const payload =
      wrapped instanceof CanopyClientError ||
      wrapped instanceof CanopyOperationError
        ? wrapped.payload
        : undefined;
    if (
      payload?.kind === 'capability_unavailable' ||
      (payload?.kind === 'not_found' && payload.code === undefined)
    ) {
      const lapsed = payload.message === DAEMON_LEASE_REQUIRED_MESSAGE;
      return fall('daemon_declined', payload.kind, lapsed);
    }
    if (payload?.code !== undefined && fallbackCodes.includes(payload.code)) {
      return fall('desktop_fallback', payload.code);
    }
    throw wrapped instanceof CanopyClientError
      ? new CanopyOperationError(wrapped.payload, wrapped)
      : wrapped;
  }
  if (answer === IN_PROCESS) return inProcess();
  if (catalogRefreshState().generation !== before.generation) {
    return fall('refresh_changed', 'a catalog refresh started or ended');
  }
  return answer;
}

function queryDaemon<K extends ReadOp, TResult>(
  operation: K,
  params: Params<K>,
  project: (
    result: Result<K>,
  ) => TResult | typeof IN_PROCESS | Promise<TResult | typeof IN_PROCESS>,
  inProcess: Fallback<TResult>,
  fallbackCodes: readonly string[],
): Promise<TResult> {
  return runInDaemon(
    operation,
    async (session) => project(await session.query(operation, params)),
    inProcess,
    fallbackCodes,
  );
}

/** Best-effort progress stream subscription for the duration of a read. */
export async function subscribePluginOperationProgressInDaemon(
  session: ElectronDaemonClient,
  onProgress: (progress: MarketplaceOperationProgress) => void,
  operation: CatalogMarketplaceOperationProgress['operation'],
): Promise<() => void> {
  try {
    const handle = await session.openStream(
      'core.catalog.plugin.operationProgress.events',
      { cursor: null, operation },
    );
    let closed = false;
    const unsub = handle.onFrame((f) => {
      if (!closed && f.kind === 'item') onProgress(f.item.progress);
    });
    return (): void => {
      closed = true;
      unsub();
      handle.close();
    };
  } catch {
    return (): void => undefined;
  }
}

export const loadPluginMarketplacesInDaemon = (
  onProgress: ((progress: MarketplaceOperationProgress) => void) | undefined,
  inProcess: Fallback<IPCResult<PluginsCache>>,
): IpcPromise<PluginsCache> =>
  runInDaemon(
    'core.catalog.plugin.marketplaces.load',
    async (session) => {
      const isCatalogCurrent = pluginCatalogReadValidator();
      const stop = onProgress
        ? await subscribePluginOperationProgressInDaemon(
            session,
            onProgress,
            'load',
          )
        : undefined;
      try {
        return (
          (await projectDaemonMarketplacesCache(
            await session.query('core.catalog.plugin.marketplaces.load', {}),
            isCatalogCurrent,
          )) ?? IN_PROCESS
        );
      } finally {
        stop?.();
      }
    },
    inProcess,
    CODES.load,
  );

export const loadPluginMarketplacesCacheOnlyInDaemon = (
  inProcess: Fallback<IPCResult<PluginsCache>>,
): IpcPromise<PluginsCache> =>
  queryDaemon(
    'core.catalog.plugin.marketplaces.loadCacheOnly',
    {},
    async (res) => (await projectDaemonMarketplacesCache(res)) ?? IN_PROCESS,
    inProcess,
    CODES.load,
  );

export async function readPluginComponentInDaemon(
  params: {
    readonly installLocation: string;
    readonly pluginSourcePath: string;
    readonly componentFile: string;
    readonly mode?: 'catalog-checkout';
  },
  inProcess: Fallback<IPCResult<ComponentResult>>,
): IpcPromise<ComponentResult> {
  try {
    return await runInDaemon(
      'core.catalog.plugin.component.read',
      async (session) => {
        const target = await projectComponentReadTarget(
          getDataDir(),
          params.installLocation,
          params.pluginSourcePath,
        );
        if (target === null) return IN_PROCESS;
        const { frontmatter, body, truncated } = await session.query(
          'core.catalog.plugin.component.read',
          {
            target,
            componentFile: params.componentFile,
            mode: params.mode,
          },
        );
        return {
          success: true,
          data: {
            frontmatter,
            body,
            ...(truncated ? { truncated: true as const } : {}),
          },
        };
      },
      inProcess,
      COMPONENT_FALLBACK,
    );
  } catch (error) {
    return error instanceof CanopyOperationError
      ? { success: false, error: error.payload.message }
      : inProcess();
  }
}

export const previewPluginManifestInDaemon = (
  params: Params<'core.catalog.plugin.manifest.preview'>,
  inProcess: Fallback<IPCResult<PluginManifestPreviewResult>>,
): IpcPromise<PluginManifestPreviewResult> =>
  queryDaemon(
    'core.catalog.plugin.manifest.preview',
    params,
    (res) => projectDaemonManifestPreview(res) ?? IN_PROCESS,
    inProcess,
    [UNAVAILABLE],
  );

export const resolvePortablePluginRefsInDaemon = (
  params: Params<'core.catalog.plugin.portableRefs.resolve'>,
  inProcess: Fallback<IPCResult<ResolvePortablePluginRefsResponse>>,
): IpcPromise<ResolvePortablePluginRefsResponse> =>
  queryDaemon(
    'core.catalog.plugin.portableRefs.resolve',
    params,
    async (data) =>
      (await daemonPortablePluginRefsNeedFallback(data))
        ? IN_PROCESS
        : { success: true, data },
    inProcess,
    CODES.resolvePortableRefs,
  );

export const resolvePortableEnableRefInDaemon = (
  params: Params<'core.catalog.plugin.portableEnableRef.resolve'>,
  inProcess: Fallback<IPCResult<ShareablePluginRef | null>>,
): IpcPromise<ShareablePluginRef | null> =>
  queryDaemon(
    'core.catalog.plugin.portableEnableRef.resolve',
    params,
    async (res) =>
      (await daemonPortableEnableRefNeedsFallback(params, res))
        ? IN_PROCESS
        : { success: true, data: res.ref },
    inProcess,
    CODES.resolvePortableEnableRef,
  );

export async function listPluginCatalogInDaemon(
  projectId: string,
  inProcess: Fallback<RemoteControlPluginCatalog>,
): Promise<RemoteControlPluginCatalog> {
  return queryDaemon(
    'core.catalog.plugin.catalog.list',
    { projectId },
    async (result) => (await projectDaemonPluginCatalog(result)) ?? IN_PROCESS,
    inProcess,
    CODES.listCatalog,
  );
}

export const inspectRecommendedPluginsInDaemon = async (
  params: Params<'core.catalog.plugin.recommended.inspect'>,
  inProcess: Fallback<InspectRecommendedPluginsResponse>,
): Promise<InspectRecommendedPluginsResponse> => {
  // The projection derives the checkout path synchronously; load the
  // workspace's recorded checkout root first so a `worktrees.noindex`
  // workspace does not resolve to `worktrees/`.
  await loadWorkspaceWorktreeCheckoutRoot(params.workspaceId);
  return queryDaemon(
    'core.catalog.plugin.recommended.inspect',
    params,
    async (res) =>
      (await projectDaemonRecommendedPluginsResult(params, res)) ?? IN_PROCESS,
    inProcess,
    CODES.inspectRecommended,
  );
};
