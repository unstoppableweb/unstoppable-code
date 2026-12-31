import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  type CanopyDispatcherHandlerMap,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CATALOG_GRANTS,
  type CORE_CATALOG_SOURCE_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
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
import { isDaemonRoutableCaller } from '../canopy-runtime/daemon-routable-caller';
import {
  daemonHostPlatform,
  daemonNotOfferedError,
  daemonUnavailableError,
  declinedKind,
  selectDaemonMcpCurated,
} from './daemon-mcp-curated-route';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir, isSameDataRoot } from './paths';

/**
 * Electron main's `core.catalog.source.list` on the daemon (CAN-9057). On a
 * selected host main's own callers read the plugin cache's sources from the
 * daemon, which reads the same cache file without a reader lease. Only main
 * knows which refreshes run, so a read while one runs, or one that a refresh
 * starts or ends under, reads in process. A host that isn't selected, a
 * daemon latched or found unreachable, another data root (compared as real
 * paths, then by device and inode; case is never folded by name), a session that closes under the read and a lapsed lease throw retryable
 * `unavailable`; a daemon without the operation throws `capability_unavailable`
 * with `retry: never`. Any other refusal is the answer. Each is logged with
 * its code and reason only.
 */

type SourceListHandler = CanopyDispatcherHandlerMap<
  typeof CORE_CATALOG_SOURCE_QUERY_DEFINITIONS
>['core.catalog.source.list'];
type CatalogSourceListParams = Parameters<SourceListHandler>[0];
type CatalogSourceListResult = Awaited<ReturnType<SourceListHandler>>;

/** Which hosts read catalog sources from the daemon. macOS, Linux and Windows. */
export const DAEMON_CATALOG_SOURCE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** Reads only local state: a selected host and the daemon not latched unreachable. */
export function selectDaemonCatalogSourceList(): boolean {
  return selectDaemonMcpCurated(DAEMON_CATALOG_SOURCE_PLATFORMS);
}

/** Why the catalog source read logged a fallback or threw unavailable. */
export type CatalogSourceFallbackCode =
  | 'refresh_running'
  | 'refresh_changed'
  | 'data_root_mismatch'
  | 'daemon_unreachable'
  | 'daemon_declined';

function noteFallback(code: CatalogSourceFallbackCode, reason: string): void {
  logMainProcessWarn('Catalog source list unavailable', { code, reason });
}

function unavailableSourceError(): CanopyOperationError {
  return daemonUnavailableError();
}

const owner = new AbortController();

async function askDaemon(
  params: CatalogSourceListParams,
): Promise<CatalogSourceListResult> {
  getElectronDaemonHealth().setConsumerEnabled('catalog_source_list', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    noteFallback('data_root_mismatch', 'another data root spelling');
    throw unavailableSourceError();
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:catalog-source-list',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CATALOG_GRANTS.read],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  try {
    return await session.query('core.catalog.source.list', params);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

/** The source list: the daemon's answer where selected, else `inProcess` for refresh gates. */
export async function readCatalogSourcesInDaemon(
  params: CatalogSourceListParams,
  inProcess: () => Promise<CatalogSourceListResult>,
): Promise<CatalogSourceListResult> {
  if (!selectDaemonCatalogSourceList()) throw unavailableSourceError();
  const before = catalogRefreshState();
  if (before.running) {
    noteFallback('refresh_running', 'a catalog refresh is running');
    return inProcess();
  }
  let answer: CatalogSourceListResult;
  try {
    answer = await askDaemon(params);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('catalog_source_list', reason);
      noteFallback('daemon_unreachable', reason);
      throw unavailableSourceError();
    }
    const declined = declinedKind(error);
    if (declined !== null) {
      noteFallback('daemon_declined', declined);
      throw declined === 'capability_unavailable'
        ? daemonNotOfferedError()
        : unavailableSourceError();
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  if (catalogRefreshState().generation !== before.generation) {
    noteFallback('refresh_changed', 'a catalog refresh started or ended');
    return inProcess();
  }
  return answer;
}

/** The source list with main's own callers routed to the daemon where selected. */
export function withDaemonCatalogSourceList(
  inProcess: SourceListHandler,
): SourceListHandler {
  return (params, context) =>
    isDaemonRoutableCaller(context?.caller)
      ? readCatalogSourcesInDaemon(params, async () =>
          inProcess(params, context),
        )
      : inProcess(params, context);
}

/**
 * The catalog source daemon route gateway returned by the Lane 7 seam
 * (CAN-9913). Each field is a function already owned by this module; callers
 * resolving the gateway through `DAEMON_DOMAIN_IDS.catalog` get the same
 * route helpers without coupling directly to this module.
 */
export interface CatalogSourceDaemonRoute {
  selectDaemonCatalogSourceList: typeof selectDaemonCatalogSourceList;
  readCatalogSourcesInDaemon: typeof readCatalogSourcesInDaemon;
  withDaemonCatalogSourceList: typeof withDaemonCatalogSourceList;
}

/**
 * Returns the catalog source daemon route gateway when this platform routes
 * `core.catalog.source.list` through the daemon, or `null` on ineligible
 * platforms (CAN-9913). Gate is `DAEMON_CATALOG_SOURCE_PLATFORMS`.
 */
export function createCatalogSourceDaemonRoute(): CatalogSourceDaemonRoute | null {
  const platform = daemonHostPlatform();
  if (platform === null || !DAEMON_CATALOG_SOURCE_PLATFORMS[platform])
    return null;
  return {
    selectDaemonCatalogSourceList,
    readCatalogSourcesInDaemon,
    withDaemonCatalogSourceList,
  };
}
