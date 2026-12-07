import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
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
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir } from './paths';

/**
 * Electron main's `core.catalog.source.list` on the daemon (CAN-9057). On a
 * selected host main's own callers read the plugin cache's sources from the
 * daemon, which reads the same cache file without a reader lease. Only main
 * knows which refreshes run, so a read while one runs, or one that a refresh
 * starts or ends under, reads in process. So do a host that isn't selected, a
 * daemon latched or found unreachable, a data root main spells differently,
 * a session that closes under the read, a lapsed lease and an older daemon
 * without the operation. Any other refusal is the answer. Each in-process
 * fallback is logged with its code and reason only.
 */

type SourceListHandler = CanopyDispatcherHandlerMap<
  typeof CORE_CATALOG_SOURCE_QUERY_DEFINITIONS
>['core.catalog.source.list'];
type CatalogSourceListParams = Parameters<SourceListHandler>[0];
type CatalogSourceListResult = Awaited<ReturnType<SourceListHandler>>;

/** Which hosts read catalog sources from the daemon. Windows stays in process. */
export const DAEMON_CATALOG_SOURCE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: false,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: a selected host and the daemon not latched unreachable. */
export function selectDaemonCatalogSourceList(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_CATALOG_SOURCE_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

/** Why a selected read ran in process; logged with nothing else. */
export type CatalogSourceFallbackCode =
  | 'refresh_running'
  | 'refresh_changed'
  | 'data_root_mismatch'
  | 'daemon_unreachable'
  | 'daemon_declined';

function noteFallback(code: CatalogSourceFallbackCode, reason: string): void {
  logMainProcessWarn('Catalog source list read in process', { code, reason });
}

const owner = new AbortController();
const IN_PROCESS = Symbol('in process');

async function askDaemon(
  params: CatalogSourceListParams,
): Promise<CatalogSourceListResult | typeof IN_PROCESS> {
  getElectronDaemonHealth().setConsumerEnabled('catalog_source_list', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (context.canonicalDataRoot !== getDataDir()) {
    noteFallback('data_root_mismatch', 'another data root spelling');
    return IN_PROCESS;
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

/** A lapsed lease, or an older daemon without the operation. */
function declinedKind(error: unknown): string | null {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return payload?.kind === 'not_found' ||
    payload?.kind === 'capability_unavailable'
    ? payload.kind
    : null;
}

/** The source list: the daemon's answer where selected, else `inProcess`. */
export async function readCatalogSourcesInDaemon(
  params: CatalogSourceListParams,
  inProcess: () => Promise<CatalogSourceListResult>,
): Promise<CatalogSourceListResult> {
  if (!selectDaemonCatalogSourceList()) return inProcess();
  const before = catalogRefreshState();
  if (before.running) {
    noteFallback('refresh_running', 'a catalog refresh is running');
    return inProcess();
  }
  let answer: CatalogSourceListResult | typeof IN_PROCESS;
  try {
    answer = await askDaemon(params);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('catalog_source_list', reason);
      noteFallback('daemon_unreachable', reason);
      return inProcess();
    }
    const declined = declinedKind(error);
    if (declined !== null) {
      noteFallback('daemon_declined', declined);
      return inProcess();
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  if (answer === IN_PROCESS) return inProcess();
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
