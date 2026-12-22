import {
  ShareOperationError,
  runClassifiedShare,
  withShareStage,
} from '../sharing/share-operation-result';
import { CanopyCloudClientError } from '../canopy-cloud/client';
import { CanopyOperationError } from '@canopy/core-runtime';
import { PLUGINS_CHANNELS } from '@canopy/desktop-shared/constants/plugin-channels';
import { PluginInstallRefreshTokenSchema } from '@canopy/protocol/remote-control';
import { isCompanionSource } from '@canopy/ui-shared/lib/plugin-companions';
import { CANOPY_CLOUD_SERVER_ID } from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  isCuratedPluginMarketplaceId,
  type InstallBuiltInPluginRequest,
  type ListSharedPluginsResponse,
  type ListSharedPluginsRequest,
  type MarketplaceOperationProgress,
  type PluginProvider,
  type SharedPluginCreateRequest,
  type SharedPluginDeleteRequest,
  type SharedPluginDetail,
  type SharedPluginGetRequest,
  type SharedPluginPublicShareInfo,
  type SharedPluginSummary,
  type SharedPluginUpdateRequest,
  type ResolvePortablePluginRefsRequest,
  type ResolvePortablePluginRefsResponse,
  type ResolvePortableEnableRefRequest,
  type AnalyzeSharedPluginReferenceRequest,
} from '@canopy/execution-engine/types/plugins';
import {
  computePluginShareableRef,
  getShareablePluginRefKey,
  isShareablePluginRef,
  normalizeShareablePluginRef,
} from '@canopy/execution-engine/plugin-refs';
import type { ShareablePluginRef } from '@canopy/execution-engine/plugin-refs';
import { normalizePinnedShareablePluginRef } from '@canopy/protocol';
import { SHARED_PLUGIN_PIN_UNAVAILABLE } from '@canopy/desktop-shared/lib/shared-import/port';
import {
  loadShareablePluginCatalog,
  resolveShareablePluginRefs,
} from './shareable-plugin-resolution';
import type { IPCResult } from '@canopy/execution-engine/types/pipeline';
import type { IpcMainInvokeEvent } from 'electron';
import { registerIpcHandler } from '../ipc/register';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { reportCuratedPluginInstalled } from './curated-plugin-events';
import { refreshInvocableInventoryAfterMutation } from './invocable-inventory-service';
import { syncPreferencesFromAuthority } from '../lib/preferences-store';
import { validateId } from '../lib/validation';
import {
  ITEM_HARNESS_COMPANIONS_MAX,
  ITEM_INSTALL_HARNESSES,
  harnessInstallItemKey,
  isItemInstallHarness,
  isPluginRevision,
  parseHarnessInstallItemRef,
  parseItemHarnessCompanions,
  parseItemHarnessInstalls,
  parsePluginStandInCandidate,
  pluginNeedsInstall,
  type HarnessCompatibilityHarness,
  type HarnessInstallItemRef,
  type InstallItemForHarnessesRequest,
  type ItemHarnessCompanion,
  type ItemHarnessCompanionOutcome,
  type ItemHarnessInstalls,
  type MarketplaceInfo,
  type PluginInfo,
  type RetryItemHarnessInstallRequest,
  type PluginManifestPreviewResult,
} from '@canopy/protocol/plugins';
import { withPluginHarnessInstalls } from './harness-installs';
import {
  companionDecision,
  companionServedHarnesses,
  harnessRecordsUnavailable,
  itemHarnessInstallStore,
  itemUninstallGeneration,
  linkItemCompanions,
  runHarnessAdd,
  assertHarnessAddAllowed,
  releaseCompanionLinksOnDaemon,
  resyncHarnessInstallsAfterUpdate,
  restoreForRetry,
  withConfirmedSetUp,
  beginCompanionInstall,
  companionInstallInFlight,
  companionRemovalPending,
  directPluginAddGeneration,
  endCompanionInstall,
  noteCompanionClaim,
  releasePluginCompanionLinks,
  snapshotCompanionOwnership,
  servedPluginHarnessInstalls,
  uninstallItemCompanions,
} from './harness-install-runtime';
import * as service from './plugin-service';
import {
  installImportedPlugin,
  installImportedBuiltIn,
} from './plugin-import-install';
import type { CodexPinnableRow } from './plugin-service';
import {
  CatalogPublicationError,
  CatalogPublicationOutageError,
  isPluginCatalogObservationCurrent,
  observePluginCatalog,
} from './plugin-catalog-store';
import {
  hasOwnPluginCopy,
  hostedPluginFilesMissing,
  installPluginForPrincipal,
  marketplacePluginKeys,
  REMOTE_PLUGIN_SOURCE_MISMATCH,
  sharedKeysNameMarketplace,
  sharedPluginKey,
  storedPluginSourceUrl,
  strictSourceRefused,
} from './remote-install-source-gate';
import { UNRESOLVED_PLUGIN_HOST_MESSAGE } from './external-plugin-url';
import { REVIEWED_REVISION_UNAVAILABLE_MESSAGE } from './git-subdir-source';
import { listedPluginName, sharedPluginNames } from './shared-plugin-identity';
import { remoteInstallFailureReason } from '@canopy/core-runtime/node/catalog/plugin-write-security';
import {
  isRemoteBridgeSender,
  listGoneRemoteBridgeIds,
  resolveRemoteBridgeSender,
} from '../remote-control/host/bridge-window';
import {
  assertResourceContext,
  assertResourceContextSnapshot,
  resourceContextEnabled,
  resourceContextSnapshot,
} from '../lib/resource-context';
import {
  assertSharedPluginsSupported,
  createSharedPlugin,
  deleteSharedPlugin,
  getSharedPlugin,
  listSharedPlugins,
  publishPluginPublicShare,
  revokePluginPublicShare,
  updateSharedPlugin,
  type SharedPluginLaneConditionalResult,
} from './canopy-server-client';
import {
  daemonPluginSharedCreate,
  daemonPluginSharedDelete,
  daemonPluginSharedGet,
  daemonPluginSharedList,
  daemonPluginSharedPublishToPublic,
  daemonPluginSharedRevokePublic,
  daemonPluginSharedUpdate,
  PluginSharedOutageError,
} from '../lib/daemon-plugin-shared-route';
import { sendToWebContents } from '../lib/web-contents-send';
import {
  loadPluginMarketplacesCacheOnlyInDaemon,
  loadPluginMarketplacesInDaemon,
  previewPluginManifestInDaemon,
  readPluginComponentInDaemon,
  resolvePortableEnableRefInDaemon,
  resolvePortablePluginRefsInDaemon,
} from '../lib/daemon-plugin-read-route';
import { failClosedReadFallback } from '../lib/daemon-mcp-curated-route';
import {
  CATALOG_PLUGIN_PORTABLE_REFS_MAX,
  type CanopyJsonValue,
  type PluginWriteOrigin,
} from '@canopy/protocol/canopy-core';
import {
  runMarketplaceWrite,
  type MarketplaceSession,
} from '../lib/daemon-marketplace-progress';
import { daemonPluginWriteRoute } from '../lib/daemon-plugin-write-route';
import {
  parseRoutedBuiltInInstallResult,
  parseRoutedPluginIpcResult,
  parseRoutedSharedPluginDetail,
  parseRoutedSharedPluginList,
  parseRoutedSharedPluginPublicShare,
  routeSharedPluginLane,
} from './routed-plugin-result';
import {
  analyzeSubjectPackageOnDaemon,
  beginSubjectPackageAnalysis,
} from '../pipelines/subject-package-analysis';
import type { PipelinePackageAnalysisSummary } from '@canopy/execution-engine/types/pipeline';
import {
  failClosedForSender,
  isWriteOutage,
  pluginWriteOutageError,
} from './plugin-write-outage';

/** A catalog's marketplace or plugin name: a short, non-empty string. */
function isCatalogName(value: unknown): value is string {
  return (
    typeof value === 'string' && value.trim() !== '' && value.length <= 256
  );
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Plugin marketplace IPC channel registration.
 *
 * Channel signatures (renderer ↔ main) — see `PluginsAPI` in
 * `@canopy/execution-engine/types/plugins` for the typed contract:
 *
 * - `plugins:load`               input: void
 *                                output: IPCResult<PluginsCache>
 * - `plugins:loadCacheOnly`      input: void
 *                                output: IPCResult<PluginsCache>
 *                                (cache-only; never refreshes)
 * - `plugins:refreshMarketplaces` input: void
 *                                output: IPCResult<PluginsCache>
 * - `plugins:addMarketplace`     input: repo: string
 *                                output: IPCResult<MarketplaceRegistrationResult>
 * - `plugins:updateMarketplace`  input: id: string
 *                                output: IPCResult<MarketplaceInfo>
 * - `plugins:removeMarketplace`  input: { id: string; providers?: PluginProvider[] }
 *                                output: IPCResult<MarketplaceRemovalResult>
 * - `plugins:read-component`     input: installLocation, pluginSourcePath, componentFile
 *                                output: IPCResult<PluginComponentContent>
 * - `plugins:install-plugin`     input: marketplaceId, pluginName, sourceUrl
 *                                output: IPCResult<PluginInfo>
 * - `plugins:prepare-codex-compatibility` input: marketplaceId, pluginName
 *                                output: IPCResult<PluginInfo>
 * - `plugins:set-codex-compat-disabled` input: marketplaceId, pluginName, disabled
 *                                output: IPCResult<PluginInfo>
 * - `plugins:install-built-in-plugin` input: InstallBuiltInPluginRequest
 *                                output: IPCResult<InstallBuiltInPluginResult>
 * - `plugins:shared-*`           input/output: portable shared-plugin registry
 *                                contracts from `@canopy/protocol/plugins`
 *
 * Handler contract requirements:
 * - All handlers must serialize result shapes through the existing
 *   `IPCResult` envelope without leaking non-cloneable values (e.g., wrap
 *   `Error` objects into `{ message, code? }`).
 * - The `removeMarketplace` handler accepts `{ id, providers? }`; the
 *   service applies the default full-removal provider list when omitted.
 */
/**
 * Run a mutating plugin/marketplace operation and, on success, kick the
 * invocable-inventory rebuild. Shared by the renderer IPC handlers below and
 * the portal mutation adapters so every mutation path refreshes the inventory
 * the same way. Catalog effects/publications also schedule settled invalidation
 * in plugin-service, independently of this success-only compatibility hook.
 */
export async function refreshAfterSuccess<T>(
  reason: string,
  operation: () => Promise<IPCResult<T>> | IPCResult<T>,
): Promise<IPCResult<T>> {
  const result = await operation();
  if (result.success) {
    refreshInvocableInventoryAfterMutation(reason);
  }
  return result;
}

/**
 * Best-effort curated-install telemetry, shared by the renderer IPC handler
 * and the portal install adapter. Curated installs are the only user action
 * that carries adoption intent. Deliberately not awaited: telemetry must
 * never delay or fail an install that already succeeded in the provider.
 */
export function reportCuratedPluginInstallBestEffort(
  marketplaceId: string,
  pluginName: string,
): void {
  if (!isCuratedPluginMarketplaceId(marketplaceId)) {
    return;
  }
  try {
    void reportCuratedPluginInstalled(pluginName).catch(() => undefined);
  } catch {
    // Contain both synchronous mock failures and async rejections.
  }
}

type MarketplaceProgress = (progress: MarketplaceOperationProgress) => void;

/*
 * The window's marketplace and install calls as owners, so App Advisor's
 * shared imports in Electron main make the same ones (CAN-6003). The window's
 * handlers pass the progress callback and whether the sender is a remote
 * bridge; a main caller passes neither, as the window's own sender would.
 */

export function addMarketplaceForCaller(
  repo: string,
  progress?: MarketplaceProgress,
): Promise<Awaited<ReturnType<typeof service.addMarketplace>>> {
  return refreshAfterSuccess('plugins:addMarketplace', () =>
    service.addMarketplace(repo, progress),
  );
}

const SHARED_MARKETPLACE_NOT_NAMED =
  "This marketplace isn't added. The share doesn't name a plugin from it.";

/**
 * CAN-9985: a share adding the marketplace its plugin `ref` names records the
 * ref first, so the add and every later update read it and fetch with Git LFS
 * off. Only adds restriction. A ref that doesn't name this marketplace is
 * refused, in words without the address.
 */
/**
 * The pre-send outage that stopped a share's record (CAN-9913): the store
 * wraps it in its publication error. Only when nothing may have installed;
 * any other failure keeps its own identity.
 */
function sharePreflightOutage(
  error: unknown,
): CatalogPublicationOutageError | null {
  if (error instanceof CatalogPublicationOutageError) return error;
  return error instanceof CatalogPublicationError &&
    error.cause instanceof CatalogPublicationOutageError &&
    error.outcomes.every((outcome) => outcome.state === 'not_installed')
    ? error.cause
    : null;
}

export async function recordMarketplaceShare(
  fromShare: unknown,
  repo: string,
): Promise<{ success: false; error: string } | undefined> {
  let key: string | undefined;
  let ref: ShareablePluginRef;
  try {
    ref = normalizeShareablePluginRef(fromShare);
    key = sharedPluginKey(ref);
  } catch {
    return { success: false, error: SHARED_MARKETPLACE_NOT_NAMED };
  }
  if (key === undefined || !sharedKeysNameMarketplace([key], repo, []))
    return { success: false, error: SHARED_MARKETPLACE_NOT_NAMED };
  // Rejects when it can't be saved: nothing is fetched then.
  await service.recordSharedPluginRefs([ref]);
  return undefined;
}

export async function installBuiltInPluginForCaller(
  request: InstallBuiltInPluginRequest,
  progress?: MarketplaceProgress,
  /** Set only by the install handler, for this computer's own window. */
  official?: ReturnType<typeof service.selectedOfficialCodexListing>,
): Promise<Awaited<ReturnType<typeof service.installBuiltInPlugin>>> {
  const result = await refreshAfterSuccess(
    'plugins:install-built-in-plugin',
    () =>
      official
        ? service.installOfficialCodexPlugin(request.pluginName, official)
        : service.installBuiltInPlugin(request, progress),
  );
  if (result.success)
    await releasePluginCompanionLinks({
      kind: 'plugin',
      marketplaceId: request.marketplaceId,
      pluginName: request.pluginName,
    });
  if (result.success) {
    reportCuratedPluginInstallBestEffort(
      request.marketplaceId,
      request.pluginName,
    );
  }
  return result;
}

export function installBuiltInPluginForImport(
  request: InstallBuiltInPluginRequest,
): ReturnType<typeof installBuiltInPluginForCaller> {
  return installImportedBuiltIn(
    request,
    () => installBuiltInPluginForCaller(request),
    () => {
      refreshInvocableInventoryAfterMutation('plugins:install-built-in-plugin');
      reportCuratedPluginInstallBestEffort(
        request.marketplaceId,
        request.pluginName,
      );
    },
  );
}

/** A plugin's source as this computer's marketplace cache records it. */
async function cachedPluginSource(
  marketplaceId: string,
  pluginName: string,
): Promise<string | undefined> {
  const { data } = await service.loadMarketplacesForPresentation(
    undefined,
    true,
  );
  const plugin = data?.marketplaces
    .find((marketplace) => marketplace.id === marketplaceId)
    ?.plugins.find((entry) => entry.name === pluginName);
  return plugin === undefined ? undefined : storedPluginSourceUrl(plugin);
}

export async function installPluginForCaller(
  request: {
    marketplaceId: string;
    pluginName: string;
    sourceUrl: string;
    remote: boolean;
    /** The commit a shared Bot pinned (CAN-9546). */
    revision?: string;
    /** The person's own Install or Update (CAN-10046). */
    movesToListing?: boolean;
  },
  /** A native copy another item's Add brings along, not the user's own. */
  options: { readonly asCompanion?: boolean } = {},
): Promise<Awaited<ReturnType<typeof service.installPlugin>>> {
  const result = await refreshAfterSuccess('plugins:install-plugin', () =>
    installPluginForPrincipal(
      request,
      service.installPlugin,
      cachedPluginSource,
    ),
  );
  // Installed on its own, the plugin is the user's: no item that brought it
  // along as a copy removes it any more.
  if (result.success && options.asCompanion !== true)
    await releasePluginCompanionLinks({
      kind: 'plugin',
      marketplaceId: request.marketplaceId,
      pluginName: request.pluginName,
    });
  // Installing an installed plugin again is its update (CAN-6817).
  if (result.success)
    await resyncHarnessInstallsAfterUpdate({
      plugins: {
        marketplaceId: request.marketplaceId,
        name: request.pluginName,
      },
    });
  return result;
}

/**
 * `plugins:install-plugin`'s install: core-daemon's when it serves plugin
 * writes, else in process. `origin` (CAN-9911) goes to the daemon only; the
 * in-process install reads the caller from `remote`.
 */
async function installExternalForCaller(
  request: {
    marketplaceId: string;
    pluginName: string;
    sourceUrl: string;
    remote: boolean;
  },
  origin: PluginWriteOrigin,
): Promise<Awaited<ReturnType<typeof installPluginForCaller>>> {
  return withServedPluginHarnessInstalls(
    await installImportedPlugin(
      request,
      () => installPluginForCaller({ ...request, movesToListing: true }),
      origin,
    ),
  );
}

/** Shared Bot, organization and shared-plugin imports keep their caller's
 * source gate on a hand-back, including a reviewed revision. */
export function installPluginForImport(
  request: Parameters<typeof installPluginForCaller>[0],
): ReturnType<typeof installPluginForCaller> {
  return installImportedPlugin(request, () => installPluginForCaller(request));
}

/** Why a plugin a share named wasn't installed. Never names its address. */
export const SHARED_PLUGIN_SOURCE_REFUSAL =
  "This plugin isn't installed. Plugins from a share must come from a public https address, with no sign-in details and no redirects. To use it anyway, install it from Customize.";
export const SHARED_PLUGIN_NOT_LISTED =
  "This plugin isn't installed. Its marketplace doesn't list the plugin the share names.";
const SHARED_PLUGIN_FILES_MISSING =
  "This plugin isn't installed. Its marketplace doesn't have the plugin's files.";
const SHARED_PLUGIN_SOURCE_MISMATCH =
  "This plugin's marketplace changed. Refresh it, then try again.";

/**
 * CAN-10044: a share's plugin ref, and apart from it the commit it pins
 * (CAN-9546), which only a GitHub marketplace's plugin can name. The pin is
 * never part of the ref's identity, so `ref` is what is keyed and recorded.
 * Throws on an invalid ref or pin: a pin is never dropped.
 */
export function readSharedPluginPin(fromShare: unknown): {
  ref: ShareablePluginRef;
  revision?: string;
} {
  const pinned = normalizePinnedShareablePluginRef(fromShare);
  if (pinned.type === 'plugin') {
    const { revision, ...ref } = pinned;
    return revision === undefined ? { ref } : { ref, revision };
  }
  if (pinned.type === 'claude_plugin') {
    const { revision, ...ref } = pinned;
    return revision === undefined ? { ref } : { ref, revision };
  }
  return { ref: pinned };
}

/**
 * CAN-9986: the one install a share starts (a shared Collection, a public
 * plugin link, or App Advisor importing one), and the one record of a plugin
 * its marketplace hosts (CAN-10027). The ref must name the plugin it
 * installs. It is recorded through `recordSharedPluginRefs` first, so a later
 * automatic install is strict too (CAN-9968). The person's own copy stays
 * theirs, as a shared Bot leaves it; otherwise the download takes the strict
 * path a shared Bot's does: the stored address, public https, no credentials,
 * no redirects. Every failure is worded without the address.
 *
 * CAN-10044: a ref that pins a commit downloads exactly that commit, reachable
 * from the listing's branch, or refuses; never the default branch.
 */
export async function installSharedPluginForCaller(
  fromShare: unknown,
  target: { marketplaceId: string; pluginName: string; sourceUrl: string },
): Promise<Awaited<ReturnType<typeof installPluginForCaller>>> {
  const refused = (error: string) => ({ success: false, error }) as const;
  let ref: ShareablePluginRef;
  let revision: string | undefined;
  try {
    ({ ref, revision } = readSharedPluginPin(fromShare));
  } catch {
    return refused(SHARED_PLUGIN_NOT_LISTED);
  }
  const key = sharedPluginKey(ref);
  const { data } = await service.loadMarketplacesForPresentation(
    undefined,
    true,
  );
  if (data === undefined)
    return refused(
      "This plugin isn't installed. Its marketplace couldn't be read. Try again.",
    );
  const marketplace = data.marketplaces.find(
    (entry) => entry.id === target.marketplaceId,
  );
  // The flows pass the row's own name, as `cachedPluginSource` reads it.
  const plugin = marketplace?.plugins.find(
    (entry) => entry.name === target.pluginName,
  );
  if (
    ref.type === 'skill' ||
    key === undefined ||
    marketplace === undefined ||
    plugin === undefined ||
    !marketplacePluginKeys(marketplace, sharedPluginNames(plugin)).includes(key)
  )
    return refused(SHARED_PLUGIN_NOT_LISTED);
  // Rejects when it can't be saved: nothing is downloaded then.
  await service.recordSharedPluginRefs([ref]);
  // CAN-10027: the marketplace hosts it, so nothing downloads and the record
  // is the install. A later change to a download is then strict too.
  if (plugin.externalSource === undefined)
    // CAN-9546 R5: a pinned plugin is never taken from the marketplace's own
    // copy, which is at whatever commit the marketplace was added at.
    return revision !== undefined
      ? refused(SHARED_PLUGIN_PIN_UNAVAILABLE)
      : (await hostedPluginFilesMissing(plugin))
        ? refused(SHARED_PLUGIN_FILES_MISSING)
        : withServedPluginHarnessInstalls({ success: true, data: plugin });
  // A usable copy of their own: as a shared Bot leaves it (CAN-9968).
  if (!pluginNeedsInstall(plugin) && (await hasOwnPluginCopy(plugin)))
    return withServedPluginHarnessInstalls({ success: true, data: plugin });
  const result = await withServedPluginHarnessInstalls(
    await installPluginForImport({
      ...target,
      remote: true,
      ...(revision === undefined ? {} : { revision }),
    }),
  );
  if (result.success) return result;
  const error = result.error ?? '';
  if (strictSourceRefused(error)) {
    // As listed, as the Bot path records it (CAN-9966). A failed write
    // still refuses.
    await service
      .recordSharedPluginRefs(
        [{ ...ref, plugin_name: listedPluginName(plugin) }],
        {
          refused: true,
        },
      )
      .catch(() => undefined);
    return refused(SHARED_PLUGIN_SOURCE_REFUSAL);
  }
  if (error === REMOTE_PLUGIN_SOURCE_MISMATCH)
    return refused(SHARED_PLUGIN_SOURCE_MISMATCH);
  if (error.endsWith(UNRESOLVED_PLUGIN_HOST_MESSAGE))
    return refused(
      `This plugin isn't installed. ${UNRESOLVED_PLUGIN_HOST_MESSAGE}`,
    );
  if (error.endsWith(REVIEWED_REVISION_UNAVAILABLE_MESSAGE))
    return refused(SHARED_PLUGIN_PIN_UNAVAILABLE);
  return refused(
    `This plugin isn't installed because ${remoteInstallFailureReason(error)}.`,
  );
}

export async function refreshMarketplacesForCaller(
  providerUpdates: 'always' | 'if-stale' | undefined,
  progress?: MarketplaceProgress,
  options?: Pick<
    service.RefreshMarketplacesOptions,
    'includeCodexOfficialStatus'
  >,
): Promise<Awaited<ReturnType<typeof service.refreshMarketplaces>>> {
  let publication: ReturnType<typeof observePluginCatalog> | undefined;
  const observeProgress: MarketplaceProgress = (update) => {
    if (update.operation === 'refresh' && update.status === 'complete')
      publication = observePluginCatalog();
    progress?.(update);
  };
  const result = await refreshAfterSuccess('plugins:refreshMarketplaces', () =>
    service.refreshMarketplaces(
      options?.includeCodexOfficialStatus ? observeProgress : progress,
      {
        providerUpdates: providerUpdates === 'always' ? 'always' : 'if-stale',
        ...options,
      },
    ),
  );
  // A refresh the user asked for updates every marketplace (CAN-6817).
  if (result.success && providerUpdates === 'always')
    await resyncHarnessInstallsAfterUpdate({ plugins: {} });
  if (!options?.includeCodexOfficialStatus) return result;

  // Only a committed catalog change (a publication, an install, or a
  // provider effect, whatever its outcome) overtakes this refresh; reads never
  // do. An overtaken refresh answers with the catalog served now, which states
  // no listing status, rather than its own older rows. The check follows the
  // harness reads, so a change committed while they run overtakes it too.
  const served = await withServedHarnessInstalls(result);
  if (
    served.success &&
    publication &&
    !isPluginCatalogObservationCurrent(publication)
  )
    return servedCurrentCatalog();
  return served;
}

const SERVED_CATALOG_READ_ATTEMPTS = 3;
/** CAN-10134: the Share dialog's extra public-link read never holds it long. */
const PUBLIC_LINK_PIN_READ_TIMEOUT_MS = 4_000;

/**
 * The catalog served now, with its harness records. Held to the same rule as
 * the refresh it replaces: a change committed before it is answered voids it.
 */
async function servedCurrentCatalog(): Promise<
  Awaited<ReturnType<typeof service.loadMarketplacesForPresentation>>
> {
  for (let attempt = 0; attempt < SERVED_CATALOG_READ_ATTEMPTS; attempt += 1) {
    const observation = observePluginCatalog();
    const served = await withServedHarnessInstalls(
      await service.loadMarketplacesForPresentation(undefined, true),
    );
    if (!served.success || isPluginCatalogObservationCurrent(observation))
      return served;
  }
  return {
    success: false,
    error: 'Marketplaces changed while loading. Try again.',
  };
}

/** A marketplace update, for the window and App Advisor alike. */
export async function updateMarketplaceForCaller(
  id: string,
  progress?: MarketplaceProgress,
): Promise<Awaited<ReturnType<typeof service.updateMarketplace>>> {
  const result = await refreshAfterSuccess('plugins:updateMarketplace', () =>
    service.updateMarketplace(id, progress),
  );
  // Every harness copy of its plugins is rebuilt from the update (CAN-6817).
  if (result.success)
    await resyncHarnessInstallsAfterUpdate({ plugins: { marketplaceId: id } });
  return result;
}

/**
 * Adds the CAN-6816 records and the CAN-10137 Codex pin to rows served to a
 * window; never persisted.
 */
async function withServedHarnessInstalls<
  T extends { success: boolean; data?: { marketplaces: MarketplaceInfo[] } },
>(result: T): Promise<T> {
  if (!result.success || result.data === undefined) return result;
  const records = await itemHarnessInstallStore
    .read()
    .catch((): Record<string, never> => ({}));
  return withCodexPinnedRows({
    ...result,
    data: withPluginHarnessInstalls(
      result.data,
      await servedPluginHarnessInstalls(records, result.data.marketplaces),
    ),
  });
}

/**
 * The served row with its CAN-10137 Codex pin: an add, update or refresh
 * answer replaces the window's row, which would otherwise offer Remove again.
 */
async function withCodexPinnedRow<
  T extends { success: boolean; data?: CodexPinnableRow },
>(result: T): Promise<T> {
  if (!result.success || result.data === undefined) return result;
  const pinned = await service.codexPinnedMarketplaceNames();
  return pinned.has(service.codexMarketplaceName(result.data))
    ? { ...result, data: { ...result.data, codexPinned: true } }
    : result;
}

/** An add answer's row with its CAN-10137 Codex pin. */
async function withCodexPinnedAddedRow<
  T extends { success: boolean; data?: { marketplace: CodexPinnableRow } },
>(result: T): Promise<T> {
  if (!result.success || result.data === undefined) return result;
  const pinned = await service.codexPinnedMarketplaceNames();
  return pinned.has(service.codexMarketplaceName(result.data.marketplace))
    ? {
        ...result,
        data: {
          ...result.data,
          marketplace: { ...result.data.marketplace, codexPinned: true },
        },
      }
    : result;
}

/** The served rows with their CAN-10137 Codex pins. */
async function withCodexPinnedRows<
  T extends { success: boolean; data?: { marketplaces: CodexPinnableRow[] } },
>(result: T): Promise<T> {
  if (!result.success || result.data === undefined) return result;
  const pinned = await service.codexPinnedMarketplaceNames();
  if (pinned.size === 0) return result;
  return {
    ...result,
    data: {
      ...result.data,
      marketplaces: result.data.marketplaces.map((marketplace) =>
        pinned.has(service.codexMarketplaceName(marketplace))
          ? { ...marketplace, codexPinned: true }
          : marketplace,
      ),
    },
  };
}

async function servedPluginHarnessInstallForRow(plugin: {
  readonly name: string;
  readonly marketplaceId: string;
}): Promise<ItemHarnessInstalls | undefined> {
  const records = await itemHarnessInstallStore
    .read()
    .catch((): Record<string, never> => ({}));
  const key = harnessInstallItemKey({
    kind: 'plugin',
    marketplaceId: plugin.marketplaceId,
    pluginName: plugin.name,
  });
  const record = Object.prototype.hasOwnProperty.call(records, key)
    ? records[key]
    : undefined;
  if (record === undefined) return undefined;
  return (
    (await servedPluginRecord(key, record, plugin.marketplaceId)) ?? record
  );
}

/**
 * Adds the CAN-6816 record to one plugin row a handler answers with, so a
 * window that replaces its row with this one keeps the record. Never
 * persisted.
 */
async function withServedPluginHarnessInstalls<
  T extends { success: boolean; data?: PluginInfo },
>(result: T): Promise<T> {
  const plugin = result.data;
  if (!result.success || plugin === undefined) return result;
  const served = await servedPluginHarnessInstallForRow(plugin);
  return served === undefined
    ? result
    : { ...result, data: { ...plugin, harnessInstalls: served } };
}

function parseRoutedCompanionOutcomes(
  value: unknown,
): readonly ItemHarnessCompanionOutcome[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const outcomes: ItemHarnessCompanionOutcome[] = [];
  const items: readonly unknown[] = value;
  for (const entry of items.slice(0, ITEM_HARNESS_COMPANIONS_MAX)) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      continue;
    }
    const outcome: unknown = Reflect.get(entry, 'outcome');
    if (outcome !== 'added' && outcome !== 'kept' && outcome !== 'failed') {
      continue;
    }
    const [companion] = parseItemHarnessCompanions([
      Reflect.get(entry, 'companion'),
    ]);
    if (companion === undefined) continue;
    outcomes.push({ companion, outcome });
  }
  return outcomes.length > 0 ? outcomes : undefined;
}

/** Validates a daemon-routed harness-install record at the main-process boundary. */
function parseRoutedHarnessInstalls(value: unknown): ItemHarnessInstalls {
  const parsed = parseItemHarnessInstalls(value);
  if (parsed === undefined) {
    throw new Error('Invalid harness install record from daemon.');
  }
  const companionOutcomes =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? parseRoutedCompanionOutcomes(Reflect.get(value, 'companionOutcomes'))
      : undefined;
  return companionOutcomes === undefined
    ? parsed
    : { ...parsed, companionOutcomes };
}

/** One plugin's record with outside changes flagged (CAN-6817). */
async function servedPluginRecord(
  key: string,
  record: ItemHarnessInstalls,
  marketplaceId: string,
): Promise<ItemHarnessInstalls | undefined> {
  const cache = await service.loadMarketplacesCacheOnly();
  const marketplace = cache.success
    ? cache.data?.marketplaces.find((entry) => entry.id === marketplaceId)
    : undefined;
  if (marketplace === undefined) return undefined;
  return (await servedPluginHarnessInstalls({ [key]: record }, [marketplace]))[
    key
  ];
}

function parseHarnessList(value: unknown): HarnessCompatibilityHarness[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > ITEM_INSTALL_HARNESSES.length)
    throw new Error('Invalid harness list.');
  if (!value.every(isItemInstallHarness)) throw new Error('Unknown harness.');
  return value;
}

function parseItemRef(value: unknown): HarnessInstallItemRef {
  const item = parseHarnessInstallItemRef(value);
  // The record key and the cache lookup are the only uses; a skill folder
  // is resolved inside the skills root.
  if (item === undefined) throw new Error('Invalid plugin or skill.');
  return item;
}

function parseInstallForHarnessesRequest(
  value: unknown,
): InstallItemForHarnessesRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Invalid install request.');
  const request: Record<string, unknown> = { ...value };
  const pendingHarnesses = parseHarnessList(request.pendingHarnesses);
  if (
    request.mode !== undefined &&
    request.mode !== 'add' &&
    request.mode !== 'catch-up'
  )
    throw new Error('Invalid install mode.');
  const item = parseItemRef(request.item);
  // The publisher's MCP server for a plugin's ChatGPT app (CAN-6818). Main
  // installs it only when the catalog lists that endpoint.
  const standIn =
    request.standIn === undefined
      ? undefined
      : parsePluginStandInCandidate(request.standIn);
  if (request.standIn !== undefined && standIn === undefined)
    throw new Error('Invalid stand-in MCP server.');
  if (standIn !== undefined && item.kind !== 'plugin')
    throw new Error('Only a plugin has a stand-in MCP server.');
  // Native copies come only from main's own catalog read
  // (`companionDecisionFromCatalog`, CAN-9832); a caller never names them.
  return {
    item,
    harnesses: parseHarnessList(request.harnesses),
    ...(pendingHarnesses.length > 0 ? { pendingHarnesses } : {}),
    ...(request.mode !== undefined ? { mode: request.mode } : {}),
    ...(standIn !== undefined ? { standIn } : {}),
  };
}

/**
 * The plugins this Add must leave alone (every plugin already installed
 * that no item brought along as a copy), this item's linked copies, and
 * every item's copies (shared, so this item links them too). A copy the user
 * installed themselves is never linked, so removing the item never removes
 * it. Undefined when the installed list can't be read; then no copy is
 * added.
 */
async function companionInstallState(
  item: HarnessInstallItemRef,
): Promise<
  | { independent: Set<string>; linked: Set<string>; managed: Set<string> }
  | undefined
> {
  try {
    const { listInstalledPluginRefs } =
      await import('../installed-items/installed-item-service');
    const [plugins, records] = await Promise.all([
      listInstalledPluginRefs(),
      itemHarnessInstallStore.read(),
    ]);
    const linked = new Set(
      (records[harnessInstallItemKey(item)]?.companions ?? []).map((entry) =>
        harnessInstallItemKey(entry.item),
      ),
    );
    // Copies any item brought along: another item's copy is shared, not the
    // user's own, so this item links it too.
    const managed = new Set(
      Object.values(records).flatMap((record) =>
        (record.companions ?? []).map((entry) =>
          harnessInstallItemKey(entry.item),
        ),
      ),
    );
    // A record with no harness belongs to an uninstalled item that still
    // links a copy it could not remove (CAN-9832): not an installed item.
    const installed = [
      ...plugins.map(harnessInstallItemKey),
      ...Object.entries(records).flatMap(([key, record]) =>
        Object.keys(record.harnesses).length > 0 ? [key] : [],
      ),
    ];
    // A copy whose removal is still queued is claimed again, not taken for
    // the user's own.
    return {
      independent: new Set(
        installed.filter(
          (key) =>
            !managed.has(key) &&
            !companionInstallInFlight(key) &&
            !companionRemovalPending(key),
        ),
      ),
      linked,
      managed,
    };
  } catch {
    return undefined;
  }
}

/**
 * Installs each companion copy for its harnesses, the way one Add installs
 * any plugin, and links the ones that landed on the item's record so they
 * show on its Works with rows and go when it is uninstalled. A copy already
 * installed on its own is left as it is, and a companion that fails leaves
 * the item's own install as it is.
 */
async function installCompanions(
  item: HarnessInstallItemRef,
  companions: readonly ItemHarnessCompanion[],
  mode: InstallItemForHarnessesRequest['mode'],
  remote: boolean,
  origin: PluginWriteOrigin,
  /** When the item's Add was admitted, unadjusted: the copies' own writes (CAN-9911). */
  startedAt: string,
  /** The item's own `startedAt`, floored past its last forget: its link writes. */
  itemStartedAt: string,
): Promise<CompanionInstallResult> {
  const inFlight: string[] = [];
  // Every selected copy reports once; anything not settled below failed.
  const outcomes = new Map<string, ItemHarnessCompanionOutcome['outcome']>(
    companions.map((companion) => [
      harnessInstallItemKey(companion.item),
      'failed',
    ]),
  );
  try {
    const record = await installAndLinkCompanions(
      item,
      companions,
      mode,
      remote,
      origin,
      startedAt,
      itemStartedAt,
      inFlight,
      outcomes,
    );
    return {
      record,
      outcomes: companions.map((companion) => ({
        companion,
        outcome:
          outcomes.get(harnessInstallItemKey(companion.item)) ?? 'failed',
      })),
    };
  } finally {
    for (const key of inFlight) endCompanionInstall(key);
  }
}

interface CompanionInstallResult {
  /** The item's record with the new links, when any landed. */
  readonly record: ItemHarnessInstalls | undefined;
  readonly outcomes: readonly ItemHarnessCompanionOutcome[];
}

async function installAndLinkCompanions(
  item: HarnessInstallItemRef,
  companions: readonly ItemHarnessCompanion[],
  mode: InstallItemForHarnessesRequest['mode'],
  remote: boolean,
  origin: PluginWriteOrigin,
  startedAt: string,
  itemStartedAt: string,
  /** The copies this Add marked in flight; the caller ends them. */
  inFlight: string[],
  /** Each selected copy's outcome by key, `failed` until settled here. */
  outcomes: Map<string, ItemHarnessCompanionOutcome['outcome']>,
): Promise<ItemHarnessInstalls | undefined> {
  // A copy this Add removes again stops being in flight first: a queued
  // removal leaves in-flight copies to the Add adopting them.
  const releaseInFlight = (copies: readonly ItemHarnessCompanion[]): void => {
    for (const copy of copies) {
      const index = inFlight.indexOf(harnessInstallItemKey(copy.item));
      if (index === -1) continue;
      endCompanionInstall(inFlight[index] ?? '');
      inFlight.splice(index, 1);
    }
  };
  if (companions.length === 0 || item.kind !== 'plugin') return undefined;
  const itemKey = harnessInstallItemKey(item);
  // An uninstall of the item while its copies install removes the copies
  // this Add brought instead of leaving them behind unlinked.
  const generation = itemUninstallGeneration(itemKey);
  const directAdds = new Map(
    companions.map((companion) => {
      const key = harnessInstallItemKey(companion.item);
      return [key, directPluginAddGeneration(key)];
    }),
  );
  const addedOnItsOwn = (companion: ItemHarnessCompanion): boolean => {
    const key = harnessInstallItemKey(companion.item);
    return directPluginAddGeneration(key) !== directAdds.get(key);
  };
  const state = await companionInstallState(item);
  if (state === undefined) return undefined;
  const linked: ItemHarnessCompanion[] = [];
  for (const companion of companions) {
    if (itemUninstallGeneration(itemKey) !== generation) break;
    if (state.independent.has(harnessInstallItemKey(companion.item))) {
      // The user's own copy: left as it is, never linked.
      outcomes.set(harnessInstallItemKey(companion.item), 'kept');
      continue;
    }
    // A removal queued before now leaves the copy this Add relies on, and
    // until the link lands another Add counts it as an item's copy.
    noteCompanionClaim(harnessInstallItemKey(companion.item));
    beginCompanionInstall(harnessInstallItemKey(companion.item));
    inFlight.push(harnessInstallItemKey(companion.item));
    // Whether this Add fetched the copy or wrote its record: a copy it
    // brought that serves none of its harnesses goes again, so it never
    // stays behind unowned and a later Add can retry it.
    let touched = false;
    let served = false;
    // Whether this Add fetched the copy's content: then it is `added`, even
    // where an item's link already named it.
    let fetched = false;
    try {
      await assertHarnessAddAllowed(companion.item);
      const before = await itemHarnessInstallStore
        .read()
        .then((records) => records[harnessInstallItemKey(companion.item)])
        .catch((): undefined => undefined);
      // Installed the way Add installs any plugin, through the same source
      // gate, then recorded for its harnesses.
      // The trust rule again on this fresh read: a marketplace that stopped
      // being a verified official catalog since the Add began brings nothing.
      const cache = await service.loadMarketplacesCacheOnly();
      const marketplace = cache.success
        ? cache.data?.marketplaces.find(
            (entry) => entry.id === companion.item.marketplaceId,
          )
        : undefined;
      const listed =
        marketplace !== undefined && isCompanionSource(marketplace)
          ? marketplace.plugins.find(
              (entry) =>
                entry.name.toLowerCase() ===
                companion.item.pluginName.toLowerCase(),
            )
          : undefined;
      if (listed === undefined) continue;
      // A marketplace plugin's content is already local; only an external
      // listing that hasn't been fetched yet is cloned first, the way its
      // plugin page installs it.
      if (pluginNeedsInstall(listed)) {
        const added = await installPluginForCaller(
          {
            remote,
            marketplaceId: companion.item.marketplaceId,
            pluginName: listed.name,
            sourceUrl:
              typeof listed.externalSource === 'string'
                ? listed.externalSource
                : (listed.externalSource?.url ?? ''),
          },
          { asCompanion: true },
        );
        if (!added.success) continue;
        touched = true;
        fetched = true;
      }
      // Only the harnesses this copy serves for the item: the item itself
      // (or another copy) already covers the rest. The copy itself is
      // staged for its harnesses as it is, on the daemon.
      const record = await installForHarnessesOnDaemon(
        {
          item: companion.item,
          harnesses: companion.harnesses,
          ...(mode !== undefined ? { mode } : {}),
          startedAt,
        },
        remote,
        origin,
      ).catch((error: unknown) => {
        // A reply lost after the daemon may have written the copy's record:
        // treated as written, so a copy that serves nothing goes again.
        if (
          error instanceof CanopyOperationError &&
          error.payload.retry.kind === 'same_idempotency_key'
        )
          touched = true;
        throw error;
      });
      touched ||= record !== null;
      const installed = companion.harnesses.filter(
        (harness) => record?.harnesses[harness]?.status === 'installed',
      );
      if (installed.length > 0) {
        served = true;
        linked.push({ item: companion.item, harnesses: installed });
        // `kept` only when every harness it now serves was installed
        // before this Add and nothing was fetched.
        outcomes.set(
          harnessInstallItemKey(companion.item),
          !fetched &&
            installed.every(
              (harness) => before?.harnesses[harness]?.status === 'installed',
            )
            ? 'kept'
            : 'added',
        );
      }
    } catch {
      // The item itself is installed; the companion row says nothing more.
    }
    if (
      touched &&
      !served &&
      !state.managed.has(harnessInstallItemKey(companion.item)) &&
      !addedOnItsOwn(companion)
    ) {
      releaseInFlight([companion]);
      uninstallItemCompanions([companion], snapshotCompanionOwnership());
    }
  }
  // A copy the user added on its own meanwhile is theirs, never linked.
  for (const companion of linked)
    if (addedOnItsOwn(companion))
      outcomes.set(harnessInstallItemKey(companion.item), 'kept');
  const owned = linked.filter((companion) => !addedOnItsOwn(companion));
  if (owned.length === 0) return undefined;
  const added = owned.filter(
    (companion) => !state.linked.has(harnessInstallItemKey(companion.item)),
  );
  // Joined to the copies an earlier Add linked, on the daemon, so adding one
  // harness's copy later never drops another's. A link the daemon refuses
  // leaves the copies this Add brought unowned, so they go again like an
  // uninstall race's, and a retry starts clean.
  const linking = owned.filter((companion) => !addedOnItsOwn(companion));
  let record =
    linking.length === 0
      ? undefined
      : await linkItemCompanions(item, linking, itemStartedAt).catch(
          (): undefined => {
            logMainProcessWarn(
              '[harness-installs]',
              "Could not link an Add's native copies.",
            );
            return undefined;
          },
        );
  // A copy the user added on its own while the link was on its way is theirs:
  // the daemon lets go of it again, so removing this item never removes it.
  const adopted = linking.filter((companion) => addedOnItsOwn(companion));
  // Released whether or not the link's reply came back: a link that landed
  // with its reply lost must not keep the user's copy either.
  if (adopted.length > 0) {
    for (const companion of adopted) {
      outcomes.set(harnessInstallItemKey(companion.item), 'kept');
      await releaseCompanionLinksOnDaemon(companion.item);
    }
    if (record !== undefined)
      record =
        (await itemHarnessInstallStore
          .read()
          .then((records) => records[itemKey])
          .catch((): undefined => undefined)) ?? record;
  }
  if (record === undefined || itemUninstallGeneration(itemKey) !== generation) {
    const orphaned = added.filter((companion) => !addedOnItsOwn(companion));
    // Another item's copy keeps that link and stays installed.
    for (const companion of orphaned)
      if (!state.managed.has(harnessInstallItemKey(companion.item)))
        outcomes.set(harnessInstallItemKey(companion.item), 'failed');
    if (orphaned.length > 0) {
      releaseInFlight(orphaned);
      uninstallItemCompanions(orphaned, snapshotCompanionOwnership());
    }
    return undefined;
  }
  return record;
}

/**
 * New Customize's one Add for every harness (CAN-6816), the single entry
 * every Add goes through: a plugin page, a Browse row and the Portal. It
 * records what each set-up harness loads from the item, then (with
 * `AUTOMATIC_COMPANION_INSTALLS`) installs the native copies, resolved here
 * from the catalog, for the harnesses it can't serve, and tells every window and the Portal that installed items changed.
 */
export async function addItemForHarnesses(
  request: InstallItemForHarnessesRequest,
  remote: boolean,
  origin: PluginWriteOrigin,
): Promise<ItemHarnessInstalls | null> {
  // One read of the rule (CAN-9832 fix 2): the harnesses a native copy
  // serves are recorded `skipped`, never converted, and the same candidates
  // then install for them. Read before staging, from the rows the Works
  // with promise read; the daemon stages and records the rest.
  return runHarnessAdd(
    request.item,
    async () => ({
      decision: await companionDecision(request.item),
      confirmed: await withConfirmedSetUp(request),
    }),
    async ({ decision, confirmed }, startedAt, admittedAt) => {
      const copyServed =
        decision?.served ?? new Set<HarnessCompatibilityHarness>();
      const own = await installForHarnessesOnDaemon(
        {
          ...confirmed,
          ...(copyServed.size > 0 ? { companionServed: [...copyServed] } : {}),
          startedAt,
        },
        remote,
        origin,
      ).catch(async (error: unknown) => {
        // A reply lost after the daemon may have saved the Add: the plugin is
        // the user's own either way, so no item keeps it as a copy.
        if (
          request.mode !== 'catch-up' &&
          error instanceof CanopyOperationError &&
          error.payload.retry.kind === 'same_idempotency_key'
        )
          await releasePluginCompanionLinks(request.item);
        throw error;
      });
      if (own !== null && request.mode !== 'catch-up')
        await releasePluginCompanionLinks(request.item);
      let record = own;
      let companionOutcomes: readonly ItemHarnessCompanionOutcome[] = [];
      // Only a user's Add brings copies: a background catch-up has nobody to
      // tell what each copy did.
      if (
        decision !== undefined &&
        own !== null &&
        request.mode !== 'catch-up'
      ) {
        // Only the harnesses handed to a copy that the record holds (set up, or
        // still checking): a copy serves those, the item the rest.
        const handed = (harness: HarnessCompatibilityHarness): boolean =>
          copyServed.has(harness) &&
          own.harnesses[harness] !== undefined &&
          own.harnesses[harness]?.status !== 'installed';
        const companions = decision.candidates.flatMap((companion) => {
          const harnesses = companion.harnesses.filter(handed);
          return harnesses.length === 0 ? [] : [{ ...companion, harnesses }];
        });
        // A copy is its own item: its writes keep the unadjusted admission
        // time, so the item's forget floor never overrides the copy's own
        // uninstall during setup.
        const result = await installCompanions(
          request.item,
          companions,
          request.mode,
          remote,
          origin,
          admittedAt,
          startedAt,
        );
        record = result.record ?? own;
        companionOutcomes = result.outcomes;
      }
      const { notifyInstalledItemsChanged } =
        await import('../installed-items/installed-item-events');
      notifyInstalledItemsChanged();
      if (record === null) return null;
      const served = await servedItemRecord(request.item, record);
      return companionOutcomes.length > 0
        ? { ...served, companionOutcomes }
        : served;
    },
  );
}

/**
 * One Add for every harness of one item, on the daemon (CAN-9911): it checks
 * each harness and writes the record. Main has no in-process writer, so a
 * daemon it can't reach, an earlier one or one without the host refuses.
 */
async function installForHarnessesOnDaemon(
  request: InstallItemForHarnessesRequest & {
    readonly companionServed?: readonly HarnessCompatibilityHarness[];
    readonly startedAt?: string;
  },
  remote: boolean,
  origin: PluginWriteOrigin,
): Promise<ItemHarnessInstalls | null> {
  const outcome = await daemonPluginWriteRoute.installForHarnesses(
    {
      item: request.item,
      harnesses: [...request.harnesses],
      ...(request.pendingHarnesses !== undefined
        ? { pendingHarnesses: [...request.pendingHarnesses] }
        : {}),
      ...(request.mode !== undefined ? { mode: request.mode } : {}),
      ...(request.standIn !== undefined ? { standIn: request.standIn } : {}),
      ...(request.companionServed !== undefined
        ? { companionServed: [...request.companionServed] }
        : {}),
      ...(request.startedAt !== undefined
        ? { startedAt: request.startedAt }
        : {}),
      remote,
      origin,
    },
    (fallback): Promise<never> =>
      Promise.reject(harnessRecordsUnavailable(fallback)),
  );
  // Runtime validation of the daemon wire record.
  return outcome.result.record === null
    ? null
    : parseRoutedHarnessInstalls(outcome.result.record);
}

/**
 * A record an install or Try again answers with, served the way rows are
 * (outside changes and stand-ins, CAN-6817 and CAN-6818), so the window that
 * asked shows it without reloading. Never persisted.
 */
async function servedItemRecord(
  item: HarnessInstallItemRef,
  record: ItemHarnessInstalls,
): Promise<ItemHarnessInstalls> {
  if (item.kind !== 'plugin') return record;
  const served = await servedPluginRecord(
    harnessInstallItemKey(item),
    record,
    item.marketplaceId,
  ).catch((): undefined => undefined);
  return served ?? record;
}

function parseRetryHarnessInstallRequest(
  value: unknown,
): RetryItemHarnessInstallRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Invalid retry request.');
  const request: Record<string, unknown> = { ...value };
  if (!isItemInstallHarness(request.harness))
    throw new Error('Unknown harness.');
  return { item: parseItemRef(request.item), harness: request.harness };
}

/**
 * Who asked for a caller-dependent plugin write (CAN-9911): the IPC sender's
 * own window, or the paired device whose Remote Control bridge sent it. Built
 * from Electron's sender ID and the bridge registry, never renderer input.
 */
function pluginWriteOrigin(
  senderId: number,
  controllerDeviceId: string | null,
): PluginWriteOrigin {
  return controllerDeviceId === null
    ? { kind: 'window', clientInstanceId: `electron-web-contents:${senderId}` }
    : {
        kind: 'remoteDevice',
        deviceId: controllerDeviceId,
        clientInstanceId: `remote-bridge:${senderId}`,
      };
}

export function registerPluginHandlers(
  marketplaceSession?: MarketplaceSession,
): void {
  registerIpcHandler(
    PLUGINS_CHANNELS.SHARED_REFERENCE_ANALYZE,
    async (
      _event,
      request: AnalyzeSharedPluginReferenceRequest,
    ): Promise<IPCResult<PipelinePackageAnalysisSummary>> => {
      const order = beginSubjectPackageAnalysis();
      try {
        if (!request || !isShareablePluginRef(request.ref)) {
          throw new Error('Portable plugin reference is invalid.');
        }
        const [match] = resolveShareablePluginRefs(
          [request.ref],
          await loadShareablePluginCatalog(),
        );
        const selections: ResolvePortablePluginRefsResponse['selections'] = {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [],
          mcpServerRefs: [],
        };
        if (match?.matchState === 'matched') {
          if (match.selection.kind === 'skill') {
            selections.skillRefs.push({
              sourceId: match.selection.sourceId,
              skillName: match.selection.skillName,
            });
          } else {
            selections.pluginRefs.push({
              marketplaceId: match.selection.marketplaceId,
              pluginName: match.selection.pluginName,
            });
          }
        }
        // CAN-9911: analyzed and registered by core-daemon.
        return {
          success: true,
          data: await analyzeSubjectPackageOnDaemon({
            subject: {
              kind: 'plugin-reference',
              id: getShareablePluginRefKey(request.ref),
            },
            order,
            rawContent: JSON.stringify(request.ref),
            selections,
            mode: 'reference',
          }),
        };
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
    },
  );
  registerIpcHandler(
    PLUGINS_CHANNELS.RESOLVE_PORTABLE_ENABLE_REF,
    async (
      event,
      request: ResolvePortableEnableRefRequest,
    ): Promise<IPCResult<ShareablePluginRef | null>> => {
      try {
        const enableRef = request?.enableRef;
        if (
          !enableRef ||
          (enableRef.kind !== 'skill' && enableRef.kind !== 'plugin')
        )
          throw new Error('Plugin selection is invalid.');
        const inProcess = async (): Promise<
          IPCResult<ShareablePluginRef | null>
        > => {
          const catalog = await loadShareablePluginCatalog();
          if (enableRef.kind === 'skill') {
            const skill = catalog.skills.find(
              (candidate) =>
                candidate.sourceId === enableRef.sourceId &&
                candidate.name === enableRef.skillName,
            );
            return {
              success: true,
              data: skill?.shareableSource
                ? {
                    type: 'skill',
                    source: skill.shareableSource,
                    skill_name: skill.name,
                  }
                : null,
            };
          }
          const marketplace = catalog.marketplaces.find(
            (candidate) => candidate.id === enableRef.marketplaceId,
          );
          const plugin = marketplace?.plugins.find(
            (candidate) => candidate.name === enableRef.pluginName,
          );
          const portable =
            marketplace && plugin
              ? computePluginShareableRef(plugin, marketplace)
              : undefined;
          return { success: true, data: portable ?? null };
        };
        return await resolvePortableEnableRefInDaemon(
          {
            enableRef,
            // Undefined is dropped on the wire, as the spread did.
            providerType: request.providerType,
          },
          failClosedReadFallback(event.sender, inProcess),
        );
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
    },
  );
  registerIpcHandler(
    PLUGINS_CHANNELS.RESOLVE_PORTABLE_REFS,
    async (
      event,
      request: ResolvePortablePluginRefsRequest,
    ): Promise<IPCResult<ResolvePortablePluginRefsResponse>> => {
      try {
        if (
          !request ||
          !Array.isArray(request.refs) ||
          !request.refs.every(isShareablePluginRef)
        ) {
          throw new Error('Portable plugin references are invalid.');
        }
        const inProcess = async (): Promise<
          IPCResult<ResolvePortablePluginRefsResponse>
        > => {
          const matches = resolveShareablePluginRefs(
            request.refs,
            await loadShareablePluginCatalog(),
            { providerType: request.providerType },
          );
          const selections: ResolvePortablePluginRefsResponse['selections'] = {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
            mcpServerRefs: [],
          };
          const unresolved: ResolvePortablePluginRefsResponse['unresolved'] =
            [];
          for (const match of matches) {
            if (match.matchState === 'unmatched') {
              unresolved.push({
                ref: match.ref,
                displayName: match.displayName,
                displaySource: match.displaySource,
              });
            } else if (match.selection.kind === 'skill') {
              selections.skillRefs.push({
                sourceId: match.selection.sourceId,
                skillName: match.selection.skillName,
              });
            } else {
              selections.pluginRefs.push({
                marketplaceId: match.selection.marketplaceId,
                pluginName: match.selection.pluginName,
              });
            }
          }
          return { success: true, data: { selections, unresolved } };
        };
        if (request.refs.length > CATALOG_PLUGIN_PORTABLE_REFS_MAX) {
          return await inProcess();
        }
        return await resolvePortablePluginRefsInDaemon(
          {
            refs: request.refs,
            // Undefined is dropped on the wire, as the spread did.
            providerType: request.providerType,
          },
          failClosedReadFallback(event.sender, inProcess),
        );
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
    },
  );
  const progressFor = (
    event: IpcMainInvokeEvent,
  ): ((progress: MarketplaceOperationProgress) => void) => {
    return (progress) => {
      sendToWebContents(
        event.sender,
        PLUGINS_CHANNELS.OPERATION_PROGRESS,
        progress,
      );
    };
  };

  // Plugin reads from this computer's own windows fail closed on a daemon
  // outage (unavailable); Remote Control keeps its path (CAN-9913 PR 7.11v).
  registerIpcHandler(PLUGINS_CHANNELS.LOAD, async (event) => {
    const progress = progressFor(event);
    return withServedHarnessInstalls(
      await loadPluginMarketplacesInDaemon(
        progress,
        failClosedReadFallback(event.sender, () =>
          service.loadMarketplacesForPresentation(progress),
        ),
      ),
    );
  });
  registerIpcHandler(PLUGINS_CHANNELS.LOAD_CACHE_ONLY, async (event) =>
    withServedHarnessInstalls(
      await loadPluginMarketplacesCacheOnlyInDaemon(
        failClosedReadFallback(event.sender, () =>
          service.loadMarketplacesForPresentation(undefined, true),
        ),
      ),
    ),
  );
  // An install changes what the installed-items snapshot lists, so every
  // window rereads statuses; without it a fresh Add read "Unavailable" (not
  // in the installed list) until something else refreshed the snapshot.
  const installedItemsChanged = (): void => {
    void import('../installed-items/installed-item-events')
      .then(({ notifyInstalledItemsChanged }) => notifyInstalledItemsChanged())
      .catch(() => undefined);
  };
  // One Add for every harness, for plugins and skills (CAN-6816). The
  // renderer calls these only while the `customize-discovery` Labs
  // experiment is on. The record file and the installed items change; the
  // window that asked reloads the rows it shows, and every window rereads
  // installed-item status.
  registerIpcHandler(
    PLUGINS_CHANNELS.INSTALL_FOR_HARNESSES,
    async (event, request: unknown) => {
      const parsed = parseInstallForHarnessesRequest(request);
      const device = resolveRemoteBridgeSender(event.sender);
      // The daemon records each harness (and each native copy's); main reads
      // the set-up checks and the companion rule, and fetches the copies.
      // Served with outside changes (CAN-6817); every window rereads status.
      return addItemForHarnesses(
        parsed,
        device !== null,
        pluginWriteOrigin(event.sender.id, device),
      );
    },
  );
  registerIpcHandler(
    PLUGINS_CHANNELS.RETRY_HARNESS_INSTALL,
    async (event, request: unknown) => {
      const parsed = parseRetryHarnessInstallRequest(request);
      const device = resolveRemoteBridgeSender(event.sender);
      const remote = device !== null;
      // Try again is also the repair for a copy removed outside the app
      // (CAN-6817): main puts it back first, for this computer's own window
      // only (a remote caller can check again but never fetch a plugin's
      // source). The daemon then checks and records the harness.
      const record = await runHarnessAdd(
        parsed.item,
        () => companionServedHarnesses(parsed.item),
        async (companionServed, startedAt) => {
          const outcome = await daemonPluginWriteRoute.retryHarnessInstall(
            {
              item: parsed.item,
              harness: parsed.harness,
              ...(companionServed !== undefined && companionServed.length > 0
                ? { companionServed }
                : {}),
              startedAt,
              remote,
              origin: pluginWriteOrigin(event.sender.id, device),
            },
            (fallback): Promise<never> =>
              Promise.reject(harnessRecordsUnavailable(fallback)),
          );
          return parseRoutedHarnessInstalls(outcome.result.record);
        },
        remote
          ? undefined
          : (): Promise<void> => restoreForRetry(parsed.item, parsed.harness),
      );
      // Unlike Add, Try again must answer with a record or a refusal.
      if (record === null)
        throw harnessRecordsUnavailable({
          daemonDeclined: false,
          outage: 'latched',
        });
      installedItemsChanged();
      return servedItemRecord(parsed.item, record);
    },
  );
  // `providerUpdates` is caller-supplied rather than pinned to 'always'.
  // This channel has several renderer callers and not all are user gestures -
  // `PipelineTriggerModal` refreshes catalogs on the window `focus` event, so
  // pinning 'always' here made every alt-tab force a full provider recheck and
  // bypass the 24h TTL entirely. Deliberate gestures (Refresh button, the
  // invalid-marketplace Retry) opt in explicitly; everything else inherits the
  // TTL-respecting default.
  registerIpcHandler(
    PLUGINS_CHANNELS.REFRESH,
    async (event, providerUpdates?: 'always' | 'if-stale') => {
      const progress = progressFor(event);
      const outcome = await runMarketplaceWrite(
        marketplaceSession,
        'refresh',
        progress,
        (route, idempotencyKey) =>
          route.refreshMarketplaces(
            {
              idempotencyKey,
              ...(providerUpdates !== undefined ? { providerUpdates } : {}),
              includeCodexOfficialStatus: true,
            },
            failClosedForSender(event.sender, () =>
              refreshMarketplacesForCaller(providerUpdates, progress, {
                includeCodexOfficialStatus: true,
              }),
            ),
            progress,
          ),
      );
      if (outcome.routed && outcome.result.success) {
        refreshInvocableInventoryAfterMutation('plugins:refreshMarketplaces');
        if (providerUpdates === 'always')
          await resyncHarnessInstallsAfterUpdate({ plugins: {} });
      }
      return withCodexPinnedRows(outcome.result);
    },
  );
  registerIpcHandler(
    PLUGINS_CHANNELS.ADD,
    async (event, repo: string, fromShare?: unknown) => {
      const progress = progressFor(event);
      // A share's add names its ref (CAN-9985), recorded before any fetch:
      // by the daemon (CAN-9911 A2), or here when main runs the add.
      const inProcess = async (): Promise<
        | Awaited<ReturnType<typeof addMarketplaceForCaller>>
        | { success: false; error: string }
      > => {
        if (fromShare !== undefined) {
          let refused: { success: false; error: string } | undefined;
          try {
            refused = await recordMarketplaceShare(fromShare, repo);
          } catch (error) {
            const outage = sharePreflightOutage(error);
            if (outage && resolveRemoteBridgeSender(event.sender) === null)
              throw pluginWriteOutageError(outage.outage);
            throw error;
          }
          if (refused) return refused;
        }
        return addMarketplaceForCaller(repo, progress);
      };
      const outcome = await runMarketplaceWrite(
        marketplaceSession,
        'add',
        progress,
        (route, idempotencyKey) =>
          route.addMarketplace(
            {
              repo,
              idempotencyKey,
              // Checked by the daemon's schema; main's own add reads it too.
              ...(fromShare !== undefined && {
                fromShare: fromShare as CanopyJsonValue,
              }),
            },
            failClosedForSender(event.sender, inProcess),
            progress,
          ),
      );
      if (outcome.routed && outcome.result.success) {
        refreshInvocableInventoryAfterMutation('plugins:addMarketplace');
      }
      return withCodexPinnedAddedRow(outcome.result);
    },
  );
  registerIpcHandler(PLUGINS_CHANNELS.UPDATE, async (event, id: string) => {
    const outcome = await daemonPluginWriteRoute.updateMarketplace(
      { id },
      failClosedForSender(event.sender, () =>
        updateMarketplaceForCaller(id, progressFor(event)),
      ),
    );
    if (outcome.routed && outcome.result.success) {
      refreshInvocableInventoryAfterMutation('plugins:updateMarketplace');
      // As updateMarketplaceForCaller: harness copies follow the update.
      await resyncHarnessInstallsAfterUpdate({
        plugins: { marketplaceId: id },
      });
    }
    return withCodexPinnedRow(outcome.result);
  });
  registerIpcHandler(
    PLUGINS_CHANNELS.REMOVE,
    async (event, payload: { id: string; providers?: PluginProvider[] }) => {
      const id = payload?.id ?? '';
      // Before the daemon route too: its remove has no pin check.
      const pinnedRefusal = await service.codexPinnedRemoveRefusal(
        id,
        payload?.providers,
      );
      if (pinnedRefusal !== undefined)
        return { success: false, error: pinnedRefusal };
      const outcome = await daemonPluginWriteRoute.removeMarketplace(
        {
          id,
          // In process, an empty list means the default providers; the wire
          // schema needs at least one, so send none instead.
          ...(payload?.providers !== undefined && payload.providers.length > 0
            ? { providers: payload.providers }
            : {}),
        },
        failClosedForSender(event.sender, () =>
          refreshAfterSuccess('plugins:removeMarketplace', () =>
            service.removeMarketplace(
              id,
              { providers: payload?.providers },
              progressFor(event),
            ),
          ),
        ),
      );
      if (outcome.routed && outcome.result.success) {
        refreshInvocableInventoryAfterMutation('plugins:removeMarketplace');
        // CAN-9911 S4: the prune stays main's, after a row the daemon deleted.
        if (outcome.result.data?.marketplace === null)
          service.scheduleSelectionRefsPruneForMarketplace(id, undefined);
      }
      return outcome.result;
    },
  );
  registerIpcHandler(
    PLUGINS_CHANNELS.READ_COMPONENT,
    (
      event,
      installLocation: string,
      pluginSourcePath: string,
      componentFile: string,
      mode?: 'catalog-checkout',
    ) => {
      const inProcess = (): ReturnType<typeof service.readComponentContent> =>
        service.readComponentContent(
          installLocation,
          pluginSourcePath,
          componentFile,
          mode,
        );
      if (
        typeof installLocation !== 'string' ||
        !installLocation ||
        typeof pluginSourcePath !== 'string' ||
        typeof componentFile !== 'string' ||
        !componentFile
      ) {
        return inProcess();
      }
      return readPluginComponentInDaemon(
        {
          installLocation,
          pluginSourcePath,
          componentFile,
          ...(mode === 'catalog-checkout' ? { mode } : {}),
        },
        failClosedReadFallback(event.sender, inProcess),
      );
    },
  );
  registerIpcHandler(
    PLUGINS_CHANNELS.PREVIEW_MANIFEST,
    async (
      event,
      marketplaceId: unknown,
      pluginName: unknown,
      options?: unknown,
    ): Promise<IPCResult<PluginManifestPreviewResult>> => {
      if (!isCatalogName(marketplaceId) || !isCatalogName(pluginName))
        return {
          success: false,
          error: 'A preview needs a marketplace and a plugin name.',
        };
      // Only an explicit `{ retry: true }` reads a failed preview again.
      const retry =
        typeof options === 'object' &&
        options !== null &&
        Reflect.get(options, 'retry') === true;
      // CAN-10045: a preview at a commit names a full one; the value is
      // never echoed back.
      const requested: unknown =
        typeof options === 'object' && options !== null
          ? Reflect.get(options, 'revision')
          : undefined;
      if (requested !== undefined && !isPluginRevision(requested))
        return { success: false, error: 'A preview needs a full commit.' };
      const revision = isPluginRevision(requested) ? requested : undefined;
      // Remote Control never reaches this channel (blocked), so every caller
      // is this computer's own window and fails closed (CAN-9913 PR 7.11v).
      return previewPluginManifestInDaemon(
        {
          marketplaceId,
          pluginName,
          // The daemon's preview ignores retry, so false equals omitted.
          retry,
          ...(revision !== undefined ? { revision } : {}),
        },
        // Every fallback keeps the commit.
        failClosedReadFallback(event.sender, async () => {
          const { previewPluginManifest } =
            await import('./plugin-manifest-preview');
          return {
            success: true,
            data: await previewPluginManifest(marketplaceId, pluginName, {
              retry,
              ...(revision !== undefined ? { revision } : {}),
            }),
          };
        }),
      );
    },
  );
  registerIpcHandler(
    PLUGINS_CHANNELS.INSTALL_PLUGIN,
    async (
      event,
      marketplaceId: string,
      pluginName: string,
      sourceUrl: string,
      bridgeInstallRefreshToken?: unknown,
      fromShare?: unknown,
    ) => {
      const senderId = event.sender.id;
      const device = resolveRemoteBridgeSender(event.sender);
      const remote = device !== null;
      const token = remote
        ? PluginInstallRefreshTokenSchema.safeParse(bridgeInstallRefreshToken)
        : undefined;
      // CAN-9986: an install a share starts names the share's ref, and main
      // holds it to the strict source rule. Nothing the window sends turns
      // that off.
      const result =
        fromShare === undefined
          ? await installExternalForCaller(
              { marketplaceId, pluginName, sourceUrl, remote },
              pluginWriteOrigin(senderId, device),
            )
          : await installSharedPluginForCaller(fromShare, {
              marketplaceId,
              pluginName,
              sourceUrl,
            });
      // Remote Add needs a snapshot refresh, not a chat defaults invalidation.
      if (remote && result.success) {
        void import('../installed-items/installed-item-events')
          .then(({ notifyInstalledItemSnapshotChanged }) =>
            notifyInstalledItemSnapshotChanged(
              token?.success
                ? { senderId, installRefreshToken: token.data }
                : undefined,
            ),
          )
          .catch(() => undefined);
      }
      return result;
    },
  );
  registerIpcHandler(
    PLUGINS_CHANNELS.PREPARE_CODEX_COMPATIBILITY,
    async (event, marketplaceId: string, pluginName: string) => {
      const inProcess = async (): Promise<IPCResult<PluginInfo>> =>
        withServedPluginHarnessInstalls(
          await refreshAfterSuccess('plugins:prepare-codex-compatibility', () =>
            service.prepareCodexCompatibilityPlugin(marketplaceId, pluginName),
          ),
        );
      const outcome = await daemonPluginWriteRoute.prepareCodexCompatibility(
        { marketplaceId, pluginName },
        failClosedForSender(event.sender, inProcess),
      );
      if (!outcome.routed) return outcome.result;
      const routed = parseRoutedPluginIpcResult(outcome.result);
      if (routed.success) {
        refreshInvocableInventoryAfterMutation(
          'plugins:prepare-codex-compatibility',
        );
      }
      return withServedPluginHarnessInstalls(routed);
    },
  );
  registerIpcHandler(
    PLUGINS_CHANNELS.SET_CODEX_COMPAT_DISABLED,
    async (
      event,
      marketplaceId: string,
      pluginName: string,
      disabled: boolean,
    ) => {
      const inProcess = async (): Promise<IPCResult<PluginInfo>> =>
        withServedPluginHarnessInstalls(
          await refreshAfterSuccess('plugins:set-codex-compat-disabled', () =>
            service.setCodexCompatDisabled(marketplaceId, pluginName, disabled),
          ),
        );
      // CAN-9911 B1: the daemon saves the preference; main's cached view,
      // which the Codex projection reads, syncs before the refresh, and after
      // a reply lost once the save may have run.
      const sync = (): Promise<void> =>
        syncPreferencesFromAuthority().catch(() => undefined);
      const outcome = await daemonPluginWriteRoute
        .setCodexCompatDisabled(
          { marketplaceId, pluginName, disabled },
          failClosedForSender(event.sender, inProcess),
        )
        .catch(async (error: unknown) => {
          if (!isWriteOutage(error)) await sync();
          throw error;
        });
      if (!outcome.routed) return outcome.result;
      const routed = parseRoutedPluginIpcResult(outcome.result);
      if (routed.success) {
        await sync();
        refreshInvocableInventoryAfterMutation(
          'plugins:set-codex-compat-disabled',
        );
      }
      return withServedPluginHarnessInstalls(routed);
    },
  );
  registerIpcHandler(
    PLUGINS_CHANNELS.INSTALL_BUILT_IN_PLUGIN,
    async (event, request: InstallBuiltInPluginRequest) => {
      const providers = Array.isArray(request?.providers)
        ? [...request.providers]
        : [];
      const marketplaceId = request?.marketplaceId ?? '';
      const pluginName = request?.pluginName ?? '';
      // Only this computer's own window, not a bridge or one that just closed.
      // The daemon has no Codex connection and can't tell who asked (CAN-7546).
      const official =
        resolveRemoteBridgeSender(event.sender) === null &&
        !listGoneRemoteBridgeIds().includes(event.sender.id)
          ? service.selectedOfficialCodexListing(request)
          : null;
      const inProcess = async (): ReturnType<
        typeof installBuiltInPluginForCaller
      > => {
        const result = await installBuiltInPluginForCaller(
          request,
          progressFor(event),
          official,
        );
        if (result.data === undefined) return result;
        const served = await withServedPluginHarnessInstalls({
          success: true,
          data: result.data.plugin,
        });
        return served.data === undefined
          ? result
          : { ...result, data: { ...result.data, plugin: served.data } };
      };
      if (official) return inProcess();
      const outcome = await daemonPluginWriteRoute.installBuiltIn(
        { marketplaceId, pluginName, providers },
        failClosedForSender(event.sender, inProcess),
      );
      if (!outcome.routed) return outcome.result;
      const routed = parseRoutedBuiltInInstallResult(outcome.result);
      if (routed.success) {
        refreshInvocableInventoryAfterMutation(
          'plugins:install-built-in-plugin',
        );
        // CAN-9911 I2: main keeps the companion links (Q2), as in process.
        await releasePluginCompanionLinks({
          kind: 'plugin',
          marketplaceId,
          pluginName,
        });
        reportCuratedPluginInstallBestEffort(marketplaceId, pluginName);
      }
      if (routed.data === undefined) return routed;
      const served = await withServedPluginHarnessInstalls({
        success: true,
        data: routed.data.plugin,
      });
      return served.data === undefined
        ? routed
        : { ...routed, data: { ...routed.data, plugin: served.data } };
    },
  );
  /** Carries a lane's in-process read out of the daemon lane route. */
  class SharedPluginLaneInProcessResult extends Error {
    constructor(readonly result: SharedPluginLaneConditionalResult) {
      super('Shared plugin lane read in process.');
    }
  }

  function toClassifiedShareError(error: unknown): unknown {
    // A window's write the daemon couldn't take before anything was sent: a
    // retryable failure that published nothing (CAN-9913 7.11aq).
    if (error instanceof PluginSharedOutageError) {
      return new ShareOperationError('connection', error.message, 'access');
    }
    if (!(error instanceof CanopyOperationError)) return error;
    const { kind, message, details } = error.payload;
    const detailObj =
      typeof details === 'object' && details !== null && !Array.isArray(details)
        ? details
        : undefined;
    const strField = (key: string): string | undefined => {
      const value = detailObj?.[key];
      return typeof value === 'string' ? value : undefined;
    };
    const httpStatus = detailObj?.['httpStatus'];
    const retryAfterMs = detailObj?.['retryAfterMs'];
    if (typeof httpStatus === 'number') {
      return new CanopyCloudClientError(
        'http-error',
        message,
        httpStatus,
        strField('serverCode'),
        undefined,
        detailObj?.['validatedServerError'] === true,
        typeof retryAfterMs === 'number' ? retryAfterMs : undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        strField('serverReason'),
        strField('requestId'),
        strField('serverOrganizationId'),
      );
    }
    if (kind === 'unauthenticated') {
      return new CanopyCloudClientError('missing-api-key', message);
    }
    if (kind === 'capability_unavailable') {
      return new CanopyCloudClientError('unsupported-capability', message);
    }
    if (kind === 'permission_denied') {
      return new ShareOperationError('permission', message);
    }
    if (kind === 'invalid_argument') {
      return new ShareOperationError('unknown', message);
    }
    return new CanopyCloudClientError('network-error', message);
  }

  type WindowGate = (() => Promise<void>) | undefined;
  /**
   * A call from this computer's own window (CAN-9913 7.11aq) gets main's
   * capability check as its gate: the route fails the call closed on a
   * pre-send daemon outage and runs the check only once the daemon has
   * admitted the call or it runs in process. Remote Control bridge senders,
   * and callers with no sender, get none and check before routing.
   */
  const windowGate = (
    event?: { sender?: { id: number } },
    staged = false,
  ): WindowGate =>
    event?.sender != null && !isRemoteBridgeSender(event.sender)
      ? staged
        ? () => withShareStage('access', assertSharedPluginsSupported)
        : assertSharedPluginsSupported
      : undefined;
  /** The capability check a call makes before routing: a window's waits. */
  const checkUnlessGated = (gate: WindowGate): Promise<void> =>
    gate ? Promise.resolve() : assertSharedPluginsSupported();
  /** A write guard's read: its write's gate has already run. */
  const gated = (): Promise<void> => Promise.resolve();

  function daemonWriteAccessGuard(
    remoteId: string,
    gate: WindowGate,
    staged = false,
  ): (() => Promise<void>) | undefined {
    if (!resourceContextEnabled()) return undefined;
    const check = async (): Promise<void> => {
      try {
        await getSharedPluginViaDaemon(remoteId, gate && gated);
      } catch (error) {
        throw toClassifiedShareError(error);
      }
    };
    return staged ? () => withShareStage('access', check) : check;
  }

  /**
   * CAN-10044 rule L1: a request's ref pinned from main's own catalog, before
   * it goes to the daemon or the in-process client; the pin rides in the
   * ref's `revision`, which an older server drops.
   */
  async function reviewedRequestRef(
    request: SharedPluginCreateRequest,
  ): Promise<SharedPluginCreateRequest['ref']> {
    const { reviewedSharedPluginRef } =
      await import('./workspace-template-authoring');
    return reviewedSharedPluginRef(request.ref);
  }

  /**
   * CAN-10134 rule P3: the Share dialog's detail also reads as out of date
   * when this computer would now pin its public link to another commit
   * (`pluginShareLinkUpToDate`, rule P1). Only SHARED_GET's own result, never
   * `getSharedPluginViaDaemon` (the write guards' read). The public read is
   * bounded by its timeout; a failed public or catalog read keeps the web's
   * answer.
   */
  async function withLocalPinFreshness(
    detail: SharedPluginDetail,
  ): Promise<SharedPluginDetail> {
    const link = detail.publicShare;
    if (!link?.upToDate) return detail;
    const [{ pluginShareLinkUpToDate }, { getPublicPluginShareSnapshot }] =
      await Promise.all([
        import('./workspace-template-authoring'),
        import('../canopy-cloud/public-share-client'),
      ]);
    const upToDate = await pluginShareLinkUpToDate(link, () =>
      getPublicPluginShareSnapshot(
        detail.externalId,
        AbortSignal.timeout(PUBLIC_LINK_PIN_READ_TIMEOUT_MS),
      ),
    );
    return upToDate
      ? detail
      : { ...detail, publicShare: { ...link, upToDate } };
  }

  function sharedMutationParams(
    request: SharedPluginCreateRequest,
  ): Parameters<typeof daemonPluginSharedCreate>[0] {
    return {
      ref: request.ref,
      name: request.name,
      description: request.description,
      shareScope: request.shareScope,
      teamId: request.teamId,
      organizationId: request.organizationId,
    };
  }

  async function getSharedPluginViaDaemon(
    remoteId: string,
    gate: WindowGate,
  ): Promise<SharedPluginDetail> {
    const snapshot = resourceContextEnabled()
      ? await resourceContextSnapshot()
      : undefined;
    const routed = await daemonPluginSharedGet(
      { remoteId },
      () => getSharedPlugin(remoteId),
      gate,
    );
    if (!routed.routed) return routed.result;
    const detail = parseRoutedSharedPluginDetail(routed.result);
    if (snapshot !== undefined) {
      await assertResourceContext({ owner: detail.owner });
      await assertResourceContextSnapshot(snapshot);
    }
    return detail;
  }

  async function runClassifiedPluginMutation(
    access: () => Promise<void>,
    execute: () => Promise<
      | { readonly routed: true; readonly result: unknown }
      | { readonly routed: false; readonly result: SharedPluginDetail }
    >,
  ): Promise<IPCResult<SharedPluginDetail>> {
    const outcome = await runClassifiedShare(async () => {
      await withShareStage('access', async () => {
        try {
          await access();
        } catch (error) {
          throw toClassifiedShareError(error);
        }
      });
      try {
        const routed = await execute();
        return routed.routed
          ? parseRoutedSharedPluginDetail(routed.result)
          : routed.result;
      } catch (error) {
        throw toClassifiedShareError(error);
      }
    });
    return outcome.ok
      ? { success: true, data: outcome.value }
      : {
          success: false,
          error: toErrorMessage(outcome.error),
          failure: outcome.failure,
        };
  }

  registerIpcHandler(
    PLUGINS_CHANNELS.SHARED_LIST,
    async (
      event,
      request?: ListSharedPluginsRequest,
    ): Promise<IPCResult<ListSharedPluginsResponse>> => {
      const gate = windowGate(event);
      try {
        await checkUnlessGated(gate);
        let data: SharedPluginSummary[];
        if (resourceContextEnabled()) {
          data = await listSharedPlugins(
            request ?? {},
            async (lane, etag, inProcess) => {
              try {
                // Sends the lane's cached ETag; an older daemon that refuses
                // `ifNoneMatch` is read once more without it.
                return await routeSharedPluginLane(
                  etag,
                  async (conditional) => {
                    const routed = await daemonPluginSharedList(
                      {
                        createdBy: request?.createdBy,
                        query: request?.query,
                        shareScope:
                          lane.kind === 'personal' ? 'private' : 'organization',
                        ...(lane.kind === 'organization'
                          ? { organizationId: lane.organizationId }
                          : {}),
                        ...conditional,
                      },
                      inProcess,
                      gate,
                    );
                    if (!routed.routed) {
                      throw new SharedPluginLaneInProcessResult(routed.result);
                    }
                    return routed.result;
                  },
                );
              } catch (error) {
                // This lane was not daemon-routed: keep its in-process read.
                if (error instanceof SharedPluginLaneInProcessResult) {
                  return error.result;
                }
                throw error;
              }
            },
            gate !== undefined,
          );
        } else {
          const routed = await daemonPluginSharedList(
            { createdBy: request?.createdBy, query: request?.query },
            () => listSharedPlugins(request),
            gate,
          );
          data = routed.routed
            ? parseRoutedSharedPluginList(routed.result)
            : routed.result;
        }
        return {
          success: true,
          data: { serverId: CANOPY_CLOUD_SERVER_ID, data },
        };
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
    },
  );
  registerIpcHandler(
    PLUGINS_CHANNELS.SHARED_GET,
    async (
      event,
      request: SharedPluginGetRequest,
    ): Promise<IPCResult<SharedPluginDetail>> => {
      const gate = windowGate(event);
      try {
        validateId(request.remoteId, 'remoteId');
        await checkUnlessGated(gate);
        return {
          success: true,
          data: await withLocalPinFreshness(
            await getSharedPluginViaDaemon(request.remoteId, gate),
          ),
        };
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
    },
  );
  registerIpcHandler(
    PLUGINS_CHANNELS.SHARED_CREATE,
    (event, request: SharedPluginCreateRequest) => {
      const gate = windowGate(event, true);
      return runClassifiedPluginMutation(
        () => checkUnlessGated(gate),
        async () => {
          const reviewed: SharedPluginCreateRequest = {
            ...request,
            ref: await reviewedRequestRef(request),
          };
          return daemonPluginSharedCreate(
            sharedMutationParams(reviewed),
            () => createSharedPlugin(reviewed),
            gate,
          );
        },
      );
    },
  );
  registerIpcHandler(
    PLUGINS_CHANNELS.SHARED_UPDATE,
    (event, request: SharedPluginUpdateRequest) => {
      const gate = windowGate(event, true);
      return runClassifiedPluginMutation(
        async () => {
          validateId(request.remoteId, 'remoteId');
          await checkUnlessGated(gate);
        },
        async () => {
          const reviewed: SharedPluginUpdateRequest = {
            ...request,
            ref: await reviewedRequestRef(request),
          };
          return daemonPluginSharedUpdate(
            { remoteId: reviewed.remoteId, ...sharedMutationParams(reviewed) },
            () => updateSharedPlugin(reviewed),
            daemonWriteAccessGuard(reviewed.remoteId, gate, true),
            gate,
          );
        },
      );
    },
  );
  registerIpcHandler(
    PLUGINS_CHANNELS.SHARED_DELETE,
    async (event, request: SharedPluginDeleteRequest): Promise<IPCResult> => {
      const gate = windowGate(event);
      try {
        validateId(request.remoteId, 'remoteId');
        await checkUnlessGated(gate);
        await daemonPluginSharedDelete(
          { remoteId: request.remoteId },
          () => deleteSharedPlugin(request.remoteId),
          daemonWriteAccessGuard(request.remoteId, gate),
          gate,
        );
        return { success: true };
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
    },
  );
  registerIpcHandler(
    PLUGINS_CHANNELS.SHARED_PUBLIC_PUBLISH,
    async (
      event,
      remoteId: string,
    ): Promise<IPCResult<SharedPluginPublicShareInfo>> => {
      const gate = windowGate(event);
      try {
        validateId(remoteId, 'remoteId');
        await checkUnlessGated(gate);
        const routed = await daemonPluginSharedPublishToPublic(
          { remoteId },
          () => publishPluginPublicShare(remoteId),
          daemonWriteAccessGuard(remoteId, gate),
          gate,
        );
        return {
          success: true,
          data: routed.routed
            ? parseRoutedSharedPluginPublicShare(routed.result)
            : routed.result,
        };
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
    },
  );
  registerIpcHandler(
    PLUGINS_CHANNELS.SHARED_PUBLIC_REVOKE,
    async (event, remoteId: string): Promise<IPCResult> => {
      const gate = windowGate(event);
      try {
        validateId(remoteId, 'remoteId');
        await checkUnlessGated(gate);
        await daemonPluginSharedRevokePublic(
          { remoteId },
          () => revokePluginPublicShare(remoteId),
          daemonWriteAccessGuard(remoteId, gate),
          gate,
        );
        return { success: true };
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
    },
  );
}
