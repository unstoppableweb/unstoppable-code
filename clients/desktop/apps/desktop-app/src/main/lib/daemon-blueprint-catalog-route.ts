import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  DesktopBlueprintCatalogEntry,
  DesktopBlueprintCatalogResponse,
} from '@canopy/desktop-shared/types';
import {
  CATALOG_GRANTS,
  type CanopyCallerDescriptor,
  type CatalogBlueprintListParams,
  type CatalogBlueprintListResult,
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
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { daemonHostPlatform, declinedKind } from './daemon-mcp-curated-route';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir, isSameDataRoot } from './paths';

/**
 * Electron main's daemon route for the curated Cowork blueprint catalog
 * (`core.catalog.blueprint.list` and `core.catalog.blueprint.refresh`, CAN-9199 S38).
 *
 * Core-daemon is the sole writer and reader of `<data>/blueprint-catalog-cache.json`.
 * Electron main never reads or writes that file directly: an unselected host, a
 * latched or unreachable daemon, another data root, a closed session, or a
 * daemon that declines the operation returns the typed unavailable response
 * (`{ blueprints: [], available: false }`) rather than falling back to a second
 * local writer.
 */

export const DAEMON_BLUEPRINT_CATALOG_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export type BlueprintSeedResolution =
  | { status: 'verified'; blueprints: DesktopBlueprintCatalogEntry[] }
  | { status: 'unavailable' };

type BlueprintFallbackCode =
  | 'platform_unselected'
  | 'data_root_mismatch'
  | 'daemon_unreachable'
  | 'daemon_declined';

const READ_GRANTS = [CATALOG_GRANTS.read] as const;
const WRITE_GRANTS = [CATALOG_GRANTS.read, CATALOG_GRANTS.write] as const;
const UNAVAILABLE_RESPONSE: CatalogBlueprintListResult = {
  blueprints: [],
  available: false,
};

const owner = new AbortController();
const UNAVAILABLE = Symbol('unavailable');

type CallerGrants = readonly CanopyCallerDescriptor['grants'][number][];

export function selectDaemonBlueprintCatalog(): boolean {
  const platform = daemonHostPlatform();
  return (
    platform !== null &&
    DAEMON_BLUEPRINT_CATALOG_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

function noteUnavailable(code: BlueprintFallbackCode, reason: string): void {
  logMainProcessWarn('Blueprint catalog daemon operation unavailable', {
    code,
    reason,
  });
}

async function onDaemonSession<T>(
  run: (session: ElectronDaemonClient) => Promise<T | typeof UNAVAILABLE>,
  grants: CallerGrants,
): Promise<T | typeof UNAVAILABLE> {
  getElectronDaemonHealth().setConsumerEnabled('catalog_mcp_curated', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    noteUnavailable('data_root_mismatch', 'another data root spelling');
    return UNAVAILABLE;
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:catalog-blueprints',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [...grants],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  try {
    return await run(session);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

async function callDaemonBlueprintCatalog(
  grants: CallerGrants,
  run: (
    session: ElectronDaemonClient,
  ) => Promise<CatalogBlueprintListResult | typeof UNAVAILABLE>,
): Promise<CatalogBlueprintListResult> {
  if (!selectDaemonBlueprintCatalog()) {
    noteUnavailable(
      'platform_unselected',
      getElectronDaemonHealth().isLatched()
        ? 'daemon_latched'
        : 'host_platform_unselected',
    );
    return UNAVAILABLE_RESPONSE;
  }
  try {
    const answer = await onDaemonSession(run, grants);
    return answer === UNAVAILABLE ? UNAVAILABLE_RESPONSE : answer;
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('catalog_mcp_curated', reason);
      noteUnavailable('daemon_unreachable', reason);
      return UNAVAILABLE_RESPONSE;
    }
    const declined = declinedKind(error);
    if (declined !== null) {
      noteUnavailable('daemon_declined', declined);
      return UNAVAILABLE_RESPONSE;
    }
    noteUnavailable('daemon_declined', 'unexpected_error');
    return UNAVAILABLE_RESPONSE;
  }
}

export async function listBlueprintsInDaemon(
  params?: Pick<CatalogBlueprintListParams, 'allowStaleCache'>,
): Promise<CatalogBlueprintListResult> {
  return callDaemonBlueprintCatalog(READ_GRANTS, (session) =>
    session.query(
      'core.catalog.blueprint.list',
      params?.allowStaleCache !== undefined
        ? { allowStaleCache: params.allowStaleCache }
        : {},
    ),
  );
}

export async function refreshBlueprintsInDaemon(): Promise<DesktopBlueprintCatalogResponse> {
  const result = await callDaemonBlueprintCatalog(WRITE_GRANTS, (session) => {
    if (!session.manifest.has('operations', 'core.catalog.blueprint.refresh')) {
      noteUnavailable('daemon_declined', 'operation_not_advertised');
      return Promise.resolve(UNAVAILABLE);
    }
    return session.instruction('core.catalog.blueprint.refresh', {});
  });
  return {
    blueprints: result.blueprints,
    available: result.available,
  };
}

/** Startup prefetch through core-daemon; returns false when refresh did not succeed. */
export async function prefetchBlueprintsInDaemon(): Promise<boolean> {
  const result = await listBlueprintsInDaemon();
  return result.available && result.staleFallback !== true;
}

/** Resolve cached or refreshed blueprints for curated Cowork seeding. */
export async function resolveBlueprintsForSeedingInDaemon(): Promise<BlueprintSeedResolution> {
  const result = await listBlueprintsInDaemon({ allowStaleCache: true });
  return result.available
    ? { status: 'verified', blueprints: result.blueprints }
    : { status: 'unavailable' };
}
