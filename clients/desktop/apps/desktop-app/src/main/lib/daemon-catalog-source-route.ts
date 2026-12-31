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
import { marketplaceRefreshState } from './daemon-marketplace-progress';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir, isSameDataRoot } from './paths';

type SourceListHandler = CanopyDispatcherHandlerMap<
  typeof CORE_CATALOG_SOURCE_QUERY_DEFINITIONS
>['core.catalog.source.list'];
type CatalogSourceListParams = Parameters<SourceListHandler>[0];
type CatalogSourceListResult = Awaited<ReturnType<SourceListHandler>>;

export const DAEMON_CATALOG_SOURCE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function selectDaemonCatalogSourceList(): boolean {
  return selectDaemonMcpCurated(DAEMON_CATALOG_SOURCE_PLATFORMS);
}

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

async function readCatalogSourcesInDaemon(
  params: CatalogSourceListParams,
  inProcess: () => Promise<CatalogSourceListResult>,
): Promise<CatalogSourceListResult> {
  if (!selectDaemonCatalogSourceList()) throw unavailableSourceError();
  const before = marketplaceRefreshState();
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
  if (marketplaceRefreshState().generation !== before.generation) {
    noteFallback('refresh_changed', 'a catalog refresh started or ended');
    return inProcess();
  }
  return answer;
}

function withDaemonCatalogSourceList(
  inProcess: SourceListHandler,
): SourceListHandler {
  return (params, context) =>
    isDaemonRoutableCaller(context?.caller)
      ? readCatalogSourcesInDaemon(params, async () =>
          inProcess(params, context),
        )
      : inProcess(params, context);
}

export interface CatalogSourceDaemonRoute {
  withDaemonCatalogSourceList: typeof withDaemonCatalogSourceList;
}

export function createCatalogSourceDaemonRoute(): CatalogSourceDaemonRoute | null {
  const platform = daemonHostPlatform();
  if (platform === null || !DAEMON_CATALOG_SOURCE_PLATFORMS[platform])
    return null;
  return { withDaemonCatalogSourceList };
}
