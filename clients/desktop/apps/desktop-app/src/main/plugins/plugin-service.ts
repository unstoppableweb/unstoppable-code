import type {
  MarketplaceScanRequest,
  MarketplaceScanRow,
} from '@canopy/protocol/canopy-core';
import {
  type ClaudeEntryIdentityLookup,
  type ClaudeEntryIdentity,
  type ResolvedClaudeEntryIdentity,
  resolveClaudeEntryIdentity,
  claudeManifestIdentities,
  registeredClaudeIdentities,
  indexClaudeEntryIdentities,
  isLegacyCodexChatPluginMarketplace,
  isPersistedCodexScanOnlyMarketplace,
  normalizeMarketplaceSourceUrl,
  normalizeMarketplaceSourceType,
  normalizeMarketplaceId,
  manifestText,
  manifestAuthor,
  refillCacheIndex,
  providerStatus,
  priorClaudeInstallationOwners,
  readClaudePluginFacet,
  mergeProviderPluginFacets,
  nowIso,
  isRecord,
  cacheKey,
  LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME,
} from '@canopy/execution-engine/node/plugins/marketplace-facets';
import {
  ClaudeSettingsFileRefusedError,
  readClaudePluginFile,
  readClaudeSettingsFile,
} from '@canopy/core-runtime/node/claude-settings-file';
import * as fs from 'fs';
import {
  BUILT_IN_PLUGIN_MARKETPLACE_REQUIRED_MESSAGE,
  CLAUDE_FACET_UNAVAILABLE_MESSAGE,
  CODEX_FACET_UNAVAILABLE_MESSAGE,
  PLUGIN_NOT_IN_MARKETPLACE_MESSAGE,
  PLUGIN_PROVIDER_REQUIRED_MESSAGE,
  PLUGIN_UNINSTALL_PENDING_MESSAGE,
  UNKNOWN_PLUGIN_PROVIDER_MESSAGE,
} from '@canopy/protocol/plugins/remote-install';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import type { PluginCacheIndex } from '@canopy/execution-engine/node/plugins/catalog-read-health';
import {
  sharedMarketplaceGuardNames,
  spawnedMarketplaceGuardNames,
} from '@canopy/execution-engine/node/plugins/catalog-read-health';
import {
  isUsablePluginCopyAsync,
  matchPluginSources,
  stripPluginSourceCredentials,
} from '@canopy/execution-engine/node/plugins/plugin-copy';
import {
  pluginCopyPathIdentity,
  pluginCopyProtectionIdentity,
} from '@canopy/execution-engine/node/plugins/plugin-copy-references';
import {
  retirePluginCopies,
  sweepRetiredPluginCopies as sweepUnreferencedPluginCopies,
} from './plugin-copy-retirement';
import {
  pluginCopyProviderEvidence,
  openPluginCopySweepEvidence,
  admitsPluginCopySweep,
  readClaudeMarketplaceRegistryEvidence,
  taintPluginCopyEvidence,
  readPluginCopyJson,
  readPluginCopyJsonWithRecovery,
  readPluginCopyProviderFile,
} from './plugin-copy-provider-evidence';
import { BRAND } from '@canopy/brand/current';
import { protectedPluginMarketplaceRefusal } from '@canopy/core-runtime/node/catalog/plugin-write-security';
import {
  CODEX_PINNED_MARKETPLACE_REMOVE_REASON,
  parseHarnessCompatibility,
  type HarnessCompatibility,
} from '@canopy/protocol/plugins';
import { StorageOutcomeUnknownError } from '@canopy/core-runtime/storage';
import {
  claudeMarketplaceNames,
  type InheritedPluginMarketplace,
} from '@canopy/desktop-shared/node/cursor/inherited-cursor-plugins';
import {
  runSerializedPluginMutation,
  enqueueDetachedPluginMutation,
  afterPluginMutationSettled,
} from './plugin-mutation-queue';
import {
  assertPluginCatalogAdmission,
  assertPluginPayloadAdmission,
  assertPluginCatalogHealth,
  assertPluginCatalogHealthAsync,
  observePluginCatalog,
  isPluginCatalogObservationCurrent,
  assertPluginCatalogObservation,
  pluginCatalogReadValidator,
  notePluginCatalogEffects,
  setPluginCatalogChangeListener,
  boundScanDiagnostic,
  scanMarketplaceDisk,
  normalizePluginCatalog,
  normalizePluginCacheIndex,
  publishPluginCatalog,
  publishPluginCachePair,
  updatePluginCatalog,
  readCurrentPluginCatalog,
  readPluginCatalogHealth,
  readPluginCatalogHealthAsync,
  readPluginCatalogHealthState,
  readPluginIndexHealth,
  readPluginIndexHealthAsync,
  withPluginCatalogScan,
} from './plugin-catalog-store';
import { pruneInstalledItemRefs } from '@canopy/core-runtime/node/chat/history-selections';
import { prunePipelinePreferenceSelections } from '@canopy/execution-engine/node/pipelines/plugin-collection-store';
import {
  canonicalInstalledItemRef,
  installedItemKey,
  parseInstalledItemKey,
  type InstalledItemRef,
  type InstalledItemTarget,
} from '@canopy/protocol/installed-items';
import { DEFAULT_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import { CODEX_OFFICIAL_CATALOG_IDS } from '@canopy/ui-shared/lib/unified-plugin-entry';
import { type ShareablePluginRef } from '@canopy/execution-engine/plugin-refs';
import {
  getBundledClaudePluginMarketplaceManifestPath,
  getBundledClaudeBinaryPath,
  getBundledCodexPluginMarketplaceManifestPath,
  getBundledPluginsDir,
  getEnhancedEnv,
} from '../pipelines/config-paths';
import {
  getChatProjectChatTabsFilePath,
  getChatProjectHistoryDir,
  getChatProjectMetaFilePath,
  getChatProjectProjectFilePath,
  getChatProjectsFilePath,
  getCuratedPluginsMarketplaceDir,
  getCodexCompatibilityCacheRootDir,
  getCodexSharedMarketplacesDir,
  getDataDir,
  getPluginCacheDir,
} from '../lib/paths';
import {
  cloneRepo,
  getHeadCommitSha,
  getRemoteHeadCommitSha,
} from '../lib/git';
import { isE2eBuild } from '../lib/e2e-gate';
import {
  projectPreferencesForRuntime,
  readPreferencesFile,
  readPreferencesFileDetailed,
  peekPreferencesLoadError,
  updatePreferencesFile,
} from '../lib/preferences-store';
import { mapWithConcurrency } from '../lib/concurrency';
import { broadcastPreferencesSynced } from '../lib/preferences-broadcast';
import { unionPluginSelections } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { safeReadJson, safeReadJsonAsync } from '../lib/fs-utils';
import { writeFileAtomically } from '../lib/atomic-file';
import { assertChatStorageWriteAllowed } from '@canopy/core-runtime/node/agent/hosting';
import { chatStateConstructionRefusal } from '../services/chat-state-construction-gate';
import {
  claudeInstalledPluginsMap,
  installPathOf,
  isUserScopedInstall,
} from '@canopy/execution-engine/node/claude/claude-enabled-plugins';
import {
  chatStorageScopeIds,
  readChatStorageDiscoveryIndex,
} from '../lib/chat-storage-discovery';
import {
  parseCatalogFrontmatterAndBody,
  parseFrontmatterAndBody,
} from '../lib/frontmatter';
import {
  ContainedPathRefusedError,
  isPathInside,
  withContainedFile,
} from '../lib/path-safety';
import {
  GIT_SUBDIR_INVALID_MESSAGE,
  REVIEWED_REVISION_UNAVAILABLE_MESSAGE,
  materializeGitSubdir,
  type GitSubdirSource,
} from './git-subdir-source';
import {
  addCodexMarketplace as addCodexMarketplaceUnchecked,
  checkCodexPlugins,
  codexInstallOpen,
  codexMarketplaceManifestPath,
  codexPluginInstallConflict,
  installCodexPlugin as installCodexPluginUnchecked,
  isStructuralCodexMarketplaceFailure,
  listCodexPlugins,
  readCuratedCodexInstalledRoots,
  refreshCuratedCodexPlugins,
  readCodexMarketplaceInstallMetadata,
  removeCodexMarketplace as removeCodexMarketplaceUnchecked,
  resolveCodexPluginInstallRoots,
  upgradeCodexMarketplace as upgradeCodexMarketplaceUnchecked,
  type CodexMarketplaceOperationResult,
} from './codex-marketplace-service';
import {
  codexMarketplaceRootFromPath,
  isNetworkPathSpelling,
} from './codex-marketplace-paths';
import { scanPluginDetails } from './plugin-scanner';
import {
  MARKETPLACE_REFRESH_CONCURRENCY,
  builtInMarketplaceBrandNames,
  createBuiltInMarketplaceScan,
  type CodexPluginList,
  type CodexPluginListResult,
} from '@canopy/execution-engine/node/plugins/builtin-marketplace-scan';
import { materializeCodexPluginsOffMain } from './codex-plugin-materialization-runner';
import type { MaterializedCodexPlugin } from './codex-plugin-materialization-protocol';
import { pruneChatHistorySelectionsOnDaemon } from '../canopy-runtime/daemon-chat-history-route';
import { listHistoryChatIds } from '../lib/standalone-history-index';
import { pruneMarketplacePluginRefsFromValue } from './marketplace-plugin-ref-prune';
import {
  automaticInstallRefusal,
  marketplacePluginKeys,
  sharedKeysNameMarketplace,
  sharedPluginKey,
} from './remote-install-source-gate';
import {
  updateWorkspacePlugins,
  WorkspacePluginsRefusedError,
} from '../lib/workspace-plugin-defaults';
import { isErrnoException } from '../lib/type-guards';
import { pruneMarketplaceRefsFromPreferences } from './marketplace-preferences-prune';
import {
  getCuratedPluginMarketplaceName,
  syncCuratedPlugins,
  type CuratedPluginSyncResult,
} from './curated-plugin-sync';
import {
  invalidateCuratedMarketplaceScanCache,
  mergeCuratedMarketplace,
  curatedCodexManifestPath,
  readCuratedMarketplaceFiles,
  scanCuratedMarketplace,
  type CuratedMarketplaceScanDeps,
} from './curated-plugin-marketplace';
import { isCuratedMarketplaceCopyRoot } from './curated-marketplace-copy';
import { recordedClaudeEntryName } from './shared-plugin-identity';
import { runClaudeCliProcessOffMain } from '../agents/claude-process-host-runner';
import { withMarketplaceRefreshLock } from './marketplace-refresh-lock';
import {
  hasManagedMarketplaceReceipt,
  reconcileManagedMarketplaceReceipts,
  recordManagedMarketplaceReceipt,
  type ManagedMarketplaceObservation,
  type ManagedMarketplaceReceiptWrite,
} from './managed-marketplace-ledger';
import {
  BUILTIN_PLUGIN_MARKETPLACE_ID,
  CURATED_PLUGIN_MARKETPLACE_ID,
  isCuratedPluginMarketplaceId,
  type AnyPluginsCache,
  type BuiltInProviderInstallStatus,
  type InstallBuiltInPluginRequest,
  type InstallBuiltInPluginResult,
  type KnownMarketplaceEntry,
  type SelectedOfficialCodexListing,
  type KnownMarketplacesFile,
  type MarketplaceInfo,
  type MarketplaceInfoV1,
  type MarketplaceOperationKind,
  type MarketplaceOperationProgress,
  type MarketplaceProviderStatus,
  type MarketplaceRegistrationResult,
  type MarketplaceRemovalResult,
  type PluginComponentContent,
  type PluginInfo,
  type PluginInfoV1,
  type PluginManifest,
  type PluginProvider,
  type PluginProviderFacet,
  type PluginsCache,
  type PluginsCacheV1,
} from '@canopy/execution-engine/types/plugins';
import type {
  IPCResult,
  IPCResultWithAppError,
} from '@canopy/execution-engine/types/pipeline';
import { reportInstallFailure } from '../lib/install-failure-reporting';
import type { PluginMarketplaceEntry } from '@canopy/execution-engine/node/codex-runtime/generated/v2/PluginMarketplaceEntry';
import type { PluginSummary } from '@canopy/execution-engine/node/codex-runtime/generated/v2/PluginSummary';
import {
  settleAll,
  trackDetachedWork,
} from '@canopy/desktop-shared/node/lib/detached-work';
import { bumpGlobalPluginDefaultsRevision } from './plugin-defaults-revision';

const DEFAULT_MARKETPLACE_REMOVAL_PROVIDERS: PluginProvider[] = [
  'claude',
  'codex',
];
const PLUGIN_CLI_TIMEOUT_MS = 60_000;
const MARKETPLACE_PROVIDER_REFRESH_TTL_MS = 24 * 60 * 60 * 1000;

const providerRevalidation = new AsyncLocalStorage<boolean>();

async function withPluginEffects<T>(effect: () => Promise<T>): Promise<T> {
  assertCatalogHealth({
    allowLegacy: providerRevalidation.getStore() === true,
  });
  notePluginCatalogEffects();
  try {
    return await effect();
  } finally {
    notePluginCatalogEffects();
  }
}

function projectPluginPayloadPath(candidate: string): string {
  const suffix: string[] = [];
  let ancestor = path.resolve(candidate);
  for (;;) {
    try {
      return path.join(fs.realpathSync(ancestor), ...suffix.reverse());
    } catch (error) {
      if (
        typeof error !== 'object' ||
        error === null ||
        !('code' in error) ||
        error.code !== 'ENOENT'
      )
        throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      suffix.push(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

function assertPluginPayloadPathAdmission(candidate: string): void {
  assertPluginPayloadAdmission();
  const managedRoot = path.resolve(getPluginCacheDir());
  const target = path.resolve(candidate);
  const resolvedRoot = projectPluginPayloadPath(managedRoot);
  const resolvedTarget = projectPluginPayloadPath(target);
  const compatibilityRoot = path.resolve(getCodexCompatibilityCacheRootDir());
  const roots = [
    compatibilityRoot,
    projectPluginPayloadPath(compatibilityRoot),
  ];
  const targets = [target, resolvedTarget];
  if (
    roots.some((root) =>
      targets.some(
        (entry) => isPathInside(root, entry) || isPathInside(entry, root),
      ),
    )
  )
    throw new Error('Codex compatibility cache has a separate owner.');
  if (
    target === managedRoot ||
    !isPathInside(managedRoot, target) ||
    resolvedTarget === resolvedRoot ||
    !isPathInside(resolvedRoot, resolvedTarget)
  )
    throw new Error('Plugin cache is outside its managed directory.');
}

function runPluginCacheWrite<T>(work: () => Promise<T>): Promise<T> {
  return runSerializedPluginMutation(() => withMarketplaceRefreshLock(work));
}

export async function sweepRetiredPluginCopies(): Promise<void> {
  await runPluginCacheWrite(() =>
    sweepUnreferencedPluginCopies(
      async (candidate) => {
        assertPluginPayloadPathAdmission(candidate);
        try {
          await fs.promises.rm(candidate, { recursive: true, force: true });
        } finally {
          notePluginCatalogEffects();
        }
      },
      {
        installedPlugins: getClaudeInstalledPluginsPath(),
        knownMarketplaces: getKnownMarketplacesPath(),
      },
    ),
  );
}

async function execPluginCli(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  assertCatalogHealth({
    allowLegacy: providerRevalidation.getStore() === true,
  });
  await withPluginEffects(() =>
    runClaudeCliProcessOffMain({
      command: file,
      args,
      env,
      timeoutMs: PLUGIN_CLI_TIMEOUT_MS,
    }),
  );
  assertCatalogHealth({
    allowLegacy: providerRevalidation.getStore() === true,
  });
}

const SHARED_MARKETPLACE_CODEX_REFUSAL =
  "Codex doesn't add a marketplace that came from a share. Its files could make Codex contact a server the marketplace names.";
const SHARED_MARKETPLACE_CODEX_PREPARE_FAILURE =
  "Codex couldn't get a copy of a marketplace that came from a share. Try again later.";

const SHARED_CODEX_MARKETPLACE_CLONE_TIMEOUT_MS = 120_000;
const SHARED_CODEX_MARKETPLACE_SOURCE =
  /^(?:https:\/\/[^/@\s]+\/[^\s]+|git@[^:/\s]+:[^\s]+)$/;

async function sharedCheckoutHead(checkout: string): Promise<string | null> {
  const isRepository = await fs.promises.stat(path.join(checkout, '.git')).then(
    (stats) => stats.isDirectory(),
    () => false,
  );
  if (!isRepository) return null;
  const head = await getHeadCommitSha(checkout);
  return head !== null && FULL_COMMIT.test(head) ? head : null;
}

const sharedCheckoutQueues = new Map<string, Promise<unknown>>();

async function prepareSharedCodexMarketplace(
  source: string,
  options: { refresh: boolean },
): Promise<{ folder: string; changed: boolean } | undefined> {
  const key = crypto
    .createHash('sha256')
    .update(source.replace(/\/+$/, '').replace(/\.git$/, ''))
    .digest('hex')
    .slice(0, 32);
  const previous = sharedCheckoutQueues.get(key) ?? Promise.resolve();
  const run = previous.then(
    () => prepareSharedCodexCheckout(source, key, options.refresh),
    () => prepareSharedCodexCheckout(source, key, options.refresh),
  );
  const settled = run.catch(() => undefined);
  sharedCheckoutQueues.set(key, settled);
  try {
    return await run;
  } catch {
    return undefined;
  } finally {
    if (sharedCheckoutQueues.get(key) === settled)
      sharedCheckoutQueues.delete(key);
  }
}

async function prepareSharedCodexCheckout(
  source: string,
  key: string,
  refresh: boolean,
): Promise<{ folder: string; changed: boolean } | undefined> {
  const root = getCodexSharedMarketplacesDir();
  const folder = path.join(root, key);
  await fs.promises.mkdir(root, { recursive: true });
  const leftovers = (await fs.promises.readdir(root)).filter(
    (name) =>
      name.startsWith(`.stage-${key}-`) || name.startsWith(`.retired-${key}-`),
  );
  let head = await sharedCheckoutHead(folder);
  for (const name of leftovers) {
    const leftover = path.join(root, name);
    if (
      head === null &&
      name.startsWith('.retired-') &&
      (await sharedCheckoutHead(leftover)) !== null
    ) {
      await fs.promises.rm(folder, { recursive: true, force: true });
      await fs.promises.rename(leftover, folder);
      head = await sharedCheckoutHead(folder);
      continue;
    }
    await fs.promises.rm(leftover, { recursive: true, force: true });
  }
  if (head !== null && !refresh) return { folder, changed: false };
  const kept = head === null ? undefined : { folder, changed: false };
  const random = crypto.randomBytes(8).toString('hex');
  const stage = path.join(root, `.stage-${key}-${random}`);
  try {
    try {
      await cloneRepo(source, stage, {
        followRedirects: false,
        nonInteractive: true,
        timeoutMs: SHARED_CODEX_MARKETPLACE_CLONE_TIMEOUT_MS,
      });
    } catch {
      return kept;
    }
    const staged = await sharedCheckoutHead(stage);
    if (staged === null || staged === head) return kept;
    if (head !== null && codexInstallOpen()) return kept;
    await fs.promises.rm(path.join(stage, '.codex-marketplace-install.json'), {
      force: true,
    });
    const retired = path.join(root, `.retired-${key}-${random}`);
    let moved = false;
    if (head !== null) {
      const parked = await fs.promises.rename(folder, retired).then(
        () => 'parked',
        (error: unknown) =>
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'ENOENT'
            ? 'missing'
            : 'failed',
      );
      if (parked === 'failed') return kept;
      moved = parked === 'parked';
    } else {
      await fs.promises.rm(folder, { recursive: true, force: true });
    }
    try {
      await fs.promises.rename(stage, folder);
    } catch {
      if (!moved) return undefined;
      await fs.promises.rename(retired, folder);
      return kept;
    }
    await fs.promises
      .rm(retired, { recursive: true, force: true })
      .catch(() => undefined);
    return { folder, changed: true };
  } finally {
    await fs.promises
      .rm(stage, { recursive: true, force: true })
      .catch(() => undefined);
  }
}

async function addSharedCodexMarketplace(
  sourceUrl: string,
  refresh: boolean,
  options: Parameters<typeof addCodexMarketplaceUnchecked>[1],
): Promise<
  | {
      checkout: { folder: string; changed: boolean };
      added: CodexMarketplaceOperationResult;
    }
  | { refused: CodexMarketplaceOperationResult }
> {
  const source = normalizeMarketplaceSourceUrl(sourceUrl);
  if (!SHARED_CODEX_MARKETPLACE_SOURCE.test(source))
    return {
      refused: { accepted: false, error: SHARED_MARKETPLACE_CODEX_REFUSAL },
    };
  const checkout = await prepareSharedCodexMarketplace(source, { refresh });
  if (checkout === undefined)
    return {
      refused: {
        accepted: false,
        error: SHARED_MARKETPLACE_CODEX_PREPARE_FAILURE,
      },
    };
  return {
    checkout,
    added: await addCodexMarketplaceUnchecked(checkout.folder, options),
  };
}

async function addCodexMarketplace(
  ...args: Parameters<typeof addCodexMarketplaceUnchecked>
): ReturnType<typeof addCodexMarketplaceUnchecked> {
  return addCodexMarketplaceChecked(args, false);
}

async function addCodexMarketplaceRefreshing(
  sourceUrl: string,
): ReturnType<typeof addCodexMarketplaceUnchecked> {
  return addCodexMarketplaceChecked([sourceUrl], true);
}

async function addCodexMarketplaceChecked(
  args: Parameters<typeof addCodexMarketplaceUnchecked>,
  refresh: boolean,
): ReturnType<typeof addCodexMarketplaceUnchecked> {
  assertCatalogHealth({
    allowLegacy: providerRevalidation.getStore() === true,
  });
  const [sourceUrl, options] = args;
  const verdict = await marketplaceShareVerdict(sourceUrl);
  if (verdict === 'unknown')
    return { accepted: false, error: SHARED_MARKETPLACE_CODEX_REFUSAL };
  const result = await withPluginEffects(async () => {
    if (verdict === 'plain') return addCodexMarketplaceUnchecked(...args);
    const shared = await addSharedCodexMarketplace(sourceUrl, refresh, options);
    return 'refused' in shared ? shared.refused : shared.added;
  });
  assertCatalogHealth({
    allowLegacy: providerRevalidation.getStore() === true,
  });
  return result;
}

async function removeCodexMarketplace(
  ...args: Parameters<typeof removeCodexMarketplaceUnchecked>
): ReturnType<typeof removeCodexMarketplaceUnchecked> {
  assertCatalogHealth({
    allowLegacy: providerRevalidation.getStore() === true,
  });
  const result = await withPluginEffects(() =>
    removeCodexMarketplaceUnchecked(...args),
  );
  assertCatalogHealth({
    allowLegacy: providerRevalidation.getStore() === true,
  });
  return result;
}

async function upgradeCodexMarketplace(
  marketplaceName: string,
  sourceUrl: string | undefined,
): ReturnType<typeof upgradeCodexMarketplaceUnchecked> {
  assertCatalogHealth({
    allowLegacy: providerRevalidation.getStore() === true,
  });
  const verdict = await marketplaceShareVerdict(sourceUrl);
  const unchanged = { accepted: true, alreadySatisfied: true, marketplaceName };
  if (verdict === 'unknown') return unchanged;
  if (verdict === 'named' && sourceUrl !== undefined) {
    const shared = await withPluginEffects(() =>
      addSharedCodexMarketplace(sourceUrl, true, undefined),
    );
    const refreshed =
      'refused' in shared || !shared.added.accepted
        ? unchanged
        : {
            ...shared.added,
            marketplaceName: shared.added.marketplaceName ?? marketplaceName,
            ...(shared.checkout.changed ? {} : { alreadySatisfied: true }),
          };
    assertCatalogHealth({
      allowLegacy: providerRevalidation.getStore() === true,
    });
    return refreshed;
  }
  const upgraded = await withPluginEffects(() =>
    upgradeCodexMarketplaceUnchecked(marketplaceName),
  );
  const result =
    !upgraded.accepted &&
    /not configured as a Git marketplace/i.test(upgraded.error ?? '')
      ? { accepted: true, alreadySatisfied: true, marketplaceName }
      : upgraded;
  assertCatalogHealth({
    allowLegacy: providerRevalidation.getStore() === true,
  });
  return result;
}

async function installCodexPlugin(
  ...args: Parameters<typeof installCodexPluginUnchecked>
): ReturnType<typeof installCodexPluginUnchecked> {
  assertCatalogHealth({
    allowLegacy: providerRevalidation.getStore() === true,
  });
  const result = await withPluginEffects(() =>
    installCodexPluginUnchecked(...args),
  );
  assertCatalogHealth({
    allowLegacy: providerRevalidation.getStore() === true,
  });
  return result;
}

type MarketplaceProgressReporter = (
  progress: MarketplaceOperationProgress,
) => void;

let backgroundSelectionPruneQueue: Promise<void> = Promise.resolve();

const builtInScan = createBuiltInMarketplaceScan({
  ...builtInMarketplaceBrandNames(),
  bundledPluginsDir: getBundledPluginsDir,
  bundledClaudeManifestPath: getBundledClaudePluginMarketplaceManifestPath,
  bundledCodexManifestPath: getBundledCodexPluginMarketplaceManifestPath,
  curatedMarketplaceName: getCuratedPluginMarketplaceName,
  curatedMarketplaceDir: getCuratedPluginsMarketplaceDir,
  claudeInstalledPluginsPath: getClaudeInstalledPluginsPath,
  claudeSettingsPath: getClaudeSettingsPath,
  listCodexPlugins: () => listCodexPlugins(),
  readJsonSync: safeReadJson,
  pathExists: (file) => fs.existsSync(file),
  readManifestJson: readPluginCopyJsonWithRecovery,
  readCatalog: readCacheAsync,
  readClaudeEntryIdentities,
  readCacheIndex,
  resolveCuratedActiveRoots,
});

function getKnownMarketplacesPath(): string {
  return path.join(
    getClaudeConfigDirectory(),
    'plugins',
    'known_marketplaces.json',
  );
}

function getClaudeInstalledPluginsPath(): string {
  return path.join(
    getClaudeConfigDirectory(),
    'plugins',
    'installed_plugins.json',
  );
}

function getClaudeSettingsPath(): string {
  return path.join(getClaudeConfigDirectory(), 'settings.json');
}

function getClaudeConfigDirectory(): string {
  return (
    process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude')
  );
}

export const CLAUDE_MARKETPLACE_IDENTITY_AMBIGUOUS_MESSAGE =
  'Claude marketplace identity is ambiguous. Refresh the installed catalog before changing it.';

export async function readClaudeInstalledItemState(
  marketplace: InheritedPluginMarketplace,
  pluginName: string,
  marketplaces: readonly InheritedPluginMarketplace[],
  options: { strict?: boolean } = {},
): Promise<{ ids: string[]; enabled: boolean; ambiguous?: true }> {
  const strict = options.strict !== false;
  const ambiguousIds: string[] = [];
  const read = async (file: string): Promise<unknown> => {
    try {
      return JSON.parse((await readClaudePluginFile(file)).toString('utf8'));
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') return null;
      throw error;
    }
  };
  const installed = claudeInstalledPluginsMap(
    await read(getClaudeInstalledPluginsPath()),
  );
  const settings = await read(getClaudeSettingsPath());
  const flags =
    isRecord(settings) && isRecord(settings.enabledPlugins)
      ? settings.enabledPlugins
      : {};
  const ids = Object.entries(installed ?? {}).flatMap(([id, raw]) => {
    const separator = id.lastIndexOf('@');
    if (
      id.slice(0, separator).toLowerCase() !== pluginName.toLowerCase() ||
      !claudeMarketplaceNames(marketplace).includes(id.slice(separator + 1))
    )
      return [];
    const entries = Array.isArray(raw) ? raw : [raw];
    if (!entries.some((entry) => isRecord(entry) && isUserScopedInstall(entry)))
      return [];
    const name = id.slice(separator + 1);
    const registeredOwners = marketplaces.filter(
      (candidate) => candidate.providerStatus?.claude?.marketplaceName === name,
    );
    const idOwners = marketplaces.filter((candidate) => candidate.id === name);
    const owners = new Set(
      (registeredOwners.length
        ? registeredOwners
        : idOwners.length
          ? idOwners
          : marketplaces.filter((candidate) => candidate.name === name)
      ).map((candidate) => candidate.id),
    );
    if (!owners.has(marketplace.id)) return [];
    if (owners.size > 1) {
      if (strict)
        throw new Error(CLAUDE_MARKETPLACE_IDENTITY_AMBIGUOUS_MESSAGE);
      ambiguousIds.push(id);
      return [];
    }
    return [id];
  });
  if (ambiguousIds.length)
    return {
      ids: [],
      enabled: [...ids, ...ambiguousIds].every((id) => flags[id] !== false),
      ambiguous: true,
    };
  return { ids, enabled: ids.every((id) => flags[id] !== false) };
}

async function readClaudeEnabledFlag(id: string): Promise<boolean | undefined> {
  try {
    const settings: unknown = JSON.parse(
      (await readClaudeSettingsFile(getClaudeSettingsPath())).toString('utf8'),
    );
    const flag =
      isRecord(settings) && isRecord(settings.enabledPlugins)
        ? settings.enabledPlugins[id]
        : undefined;
    return typeof flag === 'boolean' ? flag : undefined;
  } catch (error) {
    if (error instanceof ClaudeSettingsFileRefusedError) throw error;
    return undefined;
  }
}

async function setClaudeInstalledItemEnabledUnlocked(
  id: string,
  enabled: boolean,
  validateCurrent?: () => Promise<void>,
): Promise<void> {
  if ((await readClaudeEnabledFlag(id)) === enabled) return;
  await validateCurrent?.();
  try {
    await execPluginCli(
      getBundledClaudeBinaryPath(),
      ['plugin', enabled ? 'enable' : 'disable', id, '--scope', 'user'],
      getEnhancedEnv(),
    );
  } catch (error) {
    if (
      error instanceof Error &&
      /\bis already (enabled|disabled)\b/i.test(error.message)
    )
      return;
    throw error;
  }
}

async function readClaudeEntryIdentities(
  knownCache?: AnyPluginsCache | null,
): Promise<ClaudeEntryIdentityLookup> {
  const { known, complete } = await readKnownMarketplacesRegistry();
  const manifests = await mapWithConcurrency(
    Object.entries(known),
    MARKETPLACE_REFRESH_CONCURRENCY,
    async ([id, entry]): Promise<{
      id: string;
      entries: ClaudeEntryIdentity[];
    } | null> => {
      if (!isRecord(entry) || typeof entry.installLocation !== 'string')
        return null;
      const manifest = await readClaudeRegistryJson(
        path.join(entry.installLocation, '.claude-plugin', 'marketplace.json'),
      ).catch(() => undefined);
      const located = isRecord(manifest) && Array.isArray(manifest.plugins);
      if (!located) taintPluginCopyEvidence();
      return located
        ? { id, entries: claudeManifestIdentities(id, manifest) }
        : null;
    },
  );
  const cache = knownCache === undefined ? await readCacheAsync() : knownCache;
  return registeredClaudeIdentities(manifests, cache, complete);
}

const CLAUDE_REGISTRY_FILE_MAX_BYTES = 16 * 1024 * 1024;

async function readClaudeRegistryJson(file: string): Promise<unknown> {
  const handle = await fs.promises.open(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > CLAUDE_REGISTRY_FILE_MAX_BYTES)
      throw new Error(`Skipped a non-regular or oversized file: ${file}`);
    const parsed: unknown = JSON.parse(await handle.readFile('utf8'));
    return parsed;
  } finally {
    await handle.close();
  }
}

function claudeSourceUrl(plugin: PluginInfo | undefined): string | undefined {
  return (plugin?.facets.claude?.externalSource ?? plugin?.externalSource)?.url;
}

function resolveInstalledClaudeEntryIdentity(
  identities: ClaudeEntryIdentityLookup,
  index: PluginCacheIndex,
  marketplaceId: string,
  plugin: PluginInfo | undefined,
  requestedName?: string,
): ResolvedClaudeEntryIdentity | undefined {
  const facet = plugin?.facets.claude;
  if (!facet && requestedName === undefined) return undefined;
  return resolveClaudeEntryIdentity(
    identities,
    marketplaceId,
    {
      entryName: facet ? recordedClaudeEntryName(plugin) : undefined,
      requestedName,
    },
    index,
  );
}

function marketplacePluginRows(
  cache: AnyPluginsCache | null,
  marketplaceId: string,
): PluginInfo[] {
  return cache?.version === 2
    ? (cache.marketplaces.find((entry) => entry.id === marketplaceId)
        ?.plugins ?? [])
    : [];
}

interface PluginInstallTarget {
  currentPlugin: PluginInfo | undefined;
  identity: ResolvedClaudeEntryIdentity | undefined;
  repairEntryName: string | undefined;
  marketplaceEntryName: string;
  key: string;
  prev: PluginCacheIndex['entries'][string] | undefined;
}

function resolvePluginInstallTarget(
  identities: ClaudeEntryIdentityLookup,
  index: PluginCacheIndex,
  plugins: readonly PluginInfo[],
  marketplaceId: string,
  pluginName: string,
  sourceUrl: string,
  repairIdentity: PluginRepairIdentity | undefined,
): PluginInstallTarget {
  const currentPlugin = findRequestedClaudePlugin(plugins, pluginName, {
    sourceUrl,
    listedSourceUrl: identities.entries.find(
      (entry) =>
        entry.marketplaceId === marketplaceId && entry.entryName === pluginName,
    )?.sourceUrl,
  });
  const identity = repairIdentity
    ? resolveClaudeEntryIdentity(
        identities,
        marketplaceId,
        { entryName: repairIdentity.entryName },
        index,
      )
    : resolveInstalledClaudeEntryIdentity(
        identities,
        index,
        marketplaceId,
        currentPlugin,
        currentPlugin?.facets.claude?.name ?? pluginName,
      );
  const repairEntryName = repairIdentity
    ? undefined
    : rowRepairEntryName(identities, index, marketplaceId, currentPlugin);
  const marketplaceEntryName = identity?.entryName ?? pluginName;
  const key = cacheKey(marketplaceId, marketplaceEntryName);
  const prev = identity?.bindingOwned ? index.entries[key] : undefined;
  return {
    currentPlugin,
    identity,
    repairEntryName,
    marketplaceEntryName,
    key,
    prev,
  };
}

const PLUGIN_LISTING_CHANGED_MESSAGE =
  "This plugin's listing changed. Refresh the marketplace and try again.";

function listedInstallName(
  identities: ClaudeEntryIdentityLookup,
  marketplaceId: string,
  pluginName: string,
  sourceUrl: string,
  currentPlugin: PluginInfo | undefined,
): string {
  const requested = (known: string | undefined): boolean =>
    known !== undefined &&
    matchPluginSources(sourceUrl, known, true) !== 'different';
  const listed = identities.entries.filter(
    (entry) =>
      entry.marketplaceId === marketplaceId && entry.sourceUrl !== undefined,
  );
  const named = listed.find((entry) => entry.entryName === pluginName);
  if (
    listed.length === 0 ||
    requested(claudeSourceUrl(currentPlugin)) ||
    requested(named?.sourceUrl)
  )
    return pluginName;
  const sourced = listed.filter((entry) => requested(entry.sourceUrl));
  if (named || sourced.length !== 1 || sourced[0].gitSubdir !== undefined)
    throw new Error(PLUGIN_LISTING_CHANGED_MESSAGE);
  return sourced[0].entryName;
}

async function resolveInstallRequest(
  marketplaceId: string,
  requestedName: string,
  sourceUrl: string,
  repairIdentity: PluginRepairIdentity | undefined,
): Promise<{
  pluginName: string;
  gitSubdir?: GitSubdirSource;
  pinned?: GitSubdirSource;
  sharedPin: SharedPin;
  target: PluginInstallTarget;
}> {
  const index = await readCacheIndex();
  const cache = await readCacheAsync();
  const plugins = marketplacePluginRows(cache, marketplaceId);
  const identities = await readClaudeEntryIdentities();
  const targetFor = (name: string): PluginInstallTarget =>
    resolvePluginInstallTarget(
      identities,
      index,
      plugins,
      marketplaceId,
      name,
      sourceUrl,
      repairIdentity,
    );
  let target = targetFor(requestedName);
  const pluginName = repairIdentity
    ? requestedName
    : listedInstallName(
        identities,
        marketplaceId,
        requestedName,
        sourceUrl,
        target.currentPlugin,
      );
  if (pluginName !== requestedName) target = targetFor(pluginName);
  const sharedPin = readSharedPin(
    index,
    sharedPinKeys(cache, marketplaceId, [
      pluginName,
      target.marketplaceEntryName,
    ]),
  );
  const entry = identities.entries.find(
    (candidate) =>
      candidate.sourceUrl !== undefined &&
      candidate.marketplaceId === marketplaceId &&
      candidate.entryName === target.marketplaceEntryName,
  );
  if (!entry) {
    const shown = target.currentPlugin?.facets.claude?.externalSource;
    if (
      shown?.source === 'git-subdir' ||
      shown?.sha !== undefined ||
      (shown !== undefined && 'ref' in shown && shown.ref != null)
    )
      throw new Error(PLUGIN_LISTING_CHANGED_MESSAGE);
    return { pluginName, sharedPin, target };
  }
  if (entry.pinned === 'invalid') throw new Error(GIT_SUBDIR_INVALID_MESSAGE);
  if (entry.pinned !== undefined) {
    if (entry.pinned.url !== sourceUrl)
      throw new Error(PLUGIN_LISTING_CHANGED_MESSAGE);
    return { pluginName, pinned: entry.pinned, sharedPin, target };
  }
  if (entry.gitSubdir === undefined) return { pluginName, sharedPin, target };
  if (entry.gitSubdir === 'invalid')
    throw new Error(GIT_SUBDIR_INVALID_MESSAGE);
  if (entry.gitSubdir.url !== sourceUrl)
    throw new Error(PLUGIN_LISTING_CHANGED_MESSAGE);
  return { pluginName, gitSubdir: entry.gitSubdir, sharedPin, target };
}

type SharedPin = string | null | undefined;
const FULL_COMMIT = /^[0-9a-f]{40}$/;

function sharedPinKeys(
  cache: AnyPluginsCache | null,
  marketplaceId: string,
  pluginNames: readonly string[],
): readonly string[] {
  const marketplace =
    cache?.version === 2
      ? cache.marketplaces.find((entry) => entry.id === marketplaceId)
      : undefined;
  return marketplace ? marketplacePluginKeys(marketplace, pluginNames) : [];
}

function readSharedPin(
  index: PluginCacheIndex,
  keys: readonly string[],
): SharedPin {
  const pins = new Set(
    keys.flatMap((key) => {
      const revision = index.shared?.[key]?.revision;
      return revision === undefined ? [] : [revision];
    }),
  );
  if (pins.size === 0) return undefined;
  const [pin] = pins;
  return pins.size === 1 && pin !== undefined && FULL_COMMIT.test(pin)
    ? pin
    : null;
}

function sharedPluginRestricted(
  index: PluginCacheIndex,
  cache: AnyPluginsCache | null,
  marketplaceId: string,
  pluginNames: readonly string[],
  sourceUrl: string,
): boolean {
  const shared = index.shared ?? {};
  const marketplace =
    cache?.version === 2
      ? cache.marketplaces.find((entry) => entry.id === marketplaceId)
      : undefined;
  const named =
    index.sharedUnknown === true ||
    (marketplace
      ? marketplacePluginKeys(marketplace, pluginNames).some(
          (key) => shared[key] !== undefined,
        )
      : Object.keys(shared).some((key) =>
          pluginNames.some((name) =>
            key.endsWith(`:${name.trim().toLowerCase()}`),
          ),
        ));
  return (
    named &&
    !Object.entries(index.entries).some(
      ([key, entry]) =>
        key.startsWith(`${marketplaceId}/`) &&
        entry.sourceUrl === sourceUrl &&
        entry.provenance?.remoteSourceRestricted !== true,
    )
  );
}

export async function recordSharedPluginRefs(
  refs: readonly ShareablePluginRef[],
  { refused = false }: { readonly refused?: boolean } = {},
): Promise<void> {
  const keys = new Set(refs.flatMap((ref) => sharedPluginKey(ref) ?? []));
  if (keys.size === 0) return;
  await runSerializedPluginMutation(() =>
    withCacheLock(async () => {
      const index = await readCacheIndex();
      const added = [...keys].filter(
        (key) =>
          index.shared?.[key] === undefined ||
          (refused && index.shared[key].refused !== true),
      );
      if (added.length === 0) return;
      await publishPluginCachePair({
        ...index,
        shared: {
          ...index.shared,
          ...Object.fromEntries(
            added.map((key) => [
              key,
              refused ? { ...index.shared?.[key], refused } : {},
            ]),
          ),
        },
      });
    }),
  );
}

type MarketplaceFetchEnvironment = Readonly<Record<string, string>>;
const NO_LFS_FETCH: MarketplaceFetchEnvironment = { GIT_LFS_SKIP_SMUDGE: '1' };

async function marketplaceFetchEnvironment(
  sourceUrl: string | undefined,
): Promise<MarketplaceFetchEnvironment> {
  return (await marketplaceShareVerdict(sourceUrl)) === 'plain'
    ? {}
    : NO_LFS_FETCH;
}

async function marketplaceShareVerdict(
  sourceUrl: string | undefined,
): Promise<'plain' | 'named' | 'unknown'> {
  if (sourceUrl !== undefined && path.isAbsolute(sourceUrl.trim()))
    return 'plain';
  try {
    const index = await readCacheIndex();
    if (index.sharedUnknown === true) return 'unknown';
    const shared = Object.keys(index.shared ?? {});
    if (shared.length === 0) return 'plain';
    if (sourceUrl === undefined || sourceUrl.trim() === '') return 'unknown';
    const cache = await readCacheAsync();
    return sharedKeysNameMarketplace(
      shared,
      sourceUrl,
      cache?.version === 2 ? cache.marketplaces : [],
    )
      ? 'named'
      : 'plain';
  } catch {
    return 'unknown';
  }
}

export async function readRefusedSharedPlugins(): Promise<ReadonlySet<string>> {
  const { shared = {} } = await readCacheIndex();
  return new Set(
    Object.keys(shared).filter((key) => shared[key]?.refused === true),
  );
}

async function automaticRepairRestricted(
  marketplaceId: string,
  pluginName: string,
  sourceUrl: string,
  options: {
    disableRedirects?: boolean;
    repairIdentity?: PluginRepairIdentity & { sourceUrl: string };
  },
): Promise<boolean> {
  const expected = options.repairIdentity;
  if (
    options.disableRedirects === true ||
    expected?.binding.remoteSourceRestricted === true
  )
    return true;
  const index = await readCacheIndex();
  const cache = await readCacheAsync();
  const plugins = marketplacePluginRows(cache, marketplaceId);
  const identities = await readClaudeEntryIdentities();
  const target = resolvePluginInstallTarget(
    identities,
    index,
    plugins,
    marketplaceId,
    pluginName,
    sourceUrl,
    expected,
  );
  const rows = [
    target.currentPlugin,
    plugins.find((row) => row.name.toLowerCase() === pluginName.toLowerCase()),
  ].filter((row): row is PluginInfo => row !== undefined);
  const keys = new Set<string>();
  const copies = new Set([target.prev?.cachePath]);
  for (const row of rows) {
    const entryName = (
      await resolvePluginRepairIdentity(
        marketplaceId,
        row,
        expected?.userMutationGeneration,
      )
    )?.entryName;
    if (entryName !== undefined) keys.add(cacheKey(marketplaceId, entryName));
    copies.add(row.facets.claude?.cachePath);
    copies.add(row.cachePath);
  }
  if (expected) {
    keys.add(cacheKey(marketplaceId, expected.entryName));
    copies.add(userInstalledCopy(index, expected)?.cachePath);
  }
  return (
    sharedPluginRestricted(
      index,
      cache,
      marketplaceId,
      [pluginName, target.marketplaceEntryName],
      sourceUrl,
    ) ||
    rows.some((row) => pluginRepairBinding(row).remoteSourceRestricted) ||
    Object.entries(index.entries).some(
      ([key, binding]) =>
        binding.provenance?.remoteSourceRestricted === true &&
        (keys.has(key) ||
          copies.has(binding.cachePath) ||
          (key.startsWith(`${marketplaceId}/`) &&
            bindsPluginSource(binding, sourceUrl))),
    )
  );
}

function isLiteralKeyForeign(
  identities: ClaudeEntryIdentityLookup,
  index: PluginCacheIndex,
  marketplaceId: string,
  entryName: string,
  selectedEntryName: string | undefined,
): boolean {
  if (
    entryName !== selectedEntryName &&
    identities.entries.some(
      (entry) =>
        entry.marketplaceId === marketplaceId && entry.entryName === entryName,
    )
  )
    return true;
  return (
    resolveClaudeEntryIdentity(identities, marketplaceId, { entryName }, index)
      ?.bindingOwned !== true
  );
}

function findRequestedClaudePlugin(
  plugins: readonly PluginInfo[],
  requestedName: string,
  install?: {
    sourceUrl: string;
    listedSourceUrl: string | undefined;
  },
): PluginInfo | undefined {
  const named = plugins.filter(
    (plugin) => plugin.name.toLowerCase() === requestedName.toLowerCase(),
  );
  const sourced = named.filter(
    (plugin) =>
      install !== undefined && claudeSourceUrl(plugin) === install.sourceUrl,
  );
  const row = named.length > 1 && sourced.length === 1 ? sourced[0] : named[0];
  const recorded = recordedClaudeEntryName(row);
  const requestsListedEntry =
    !!row &&
    !!install &&
    recorded !== undefined &&
    recorded !== requestedName &&
    install.listedSourceUrl === install.sourceUrl &&
    claudeSourceUrl(row) !== install.sourceUrl;
  return requestsListedEntry
    ? plugins.find(
        (plugin) => recordedClaudeEntryName(plugin) === requestedName,
      )
    : (row ??
        plugins.find(
          (plugin) => recordedClaudeEntryName(plugin) === requestedName,
        ));
}

function checkoutPathOrEmpty(
  value: string,
  marketplace: MarketplaceInfo,
): string {
  if (!path.isAbsolute(value)) return value;
  const inside = (roots: readonly (string | undefined)[]): boolean =>
    roots.some((root) => !!root && isPathInside(root, value));
  return !inside([getPluginCacheDir(), getCodexCompatibilityCacheRootDir()]) &&
    inside([
      marketplace.installLocation,
      marketplace.providerStatus.claude.installLocation,
      marketplace.providerStatus.codex.installLocation,
    ])
    ? value
    : '';
}

interface PluginRepairBinding {
  cachePath?: string;
  installedAt?: string;
  remoteSourceRestricted: boolean;
}

type PluginRepairIdentity = Pick<
  ClaudeEntryIdentity,
  'marketplaceId' | 'entryName'
> & { userMutationGeneration: number; binding: PluginRepairBinding };

function pluginRepairBinding(plugin: PluginInfo): PluginRepairBinding {
  const facet = plugin.facets.claude;
  const provenance = facet?.provenance ?? plugin.provenance;
  return {
    cachePath: facet?.cachePath ?? plugin.cachePath,
    installedAt: provenance?.installedAt,
    remoteSourceRestricted: provenance?.remoteSourceRestricted === true,
  };
}

function samePluginRepairBinding(
  selected: PluginRepairBinding,
  current: PluginRepairBinding,
): boolean {
  return (
    (current.cachePath === undefined ||
      current.cachePath === selected.cachePath) &&
    (selected.installedAt === undefined ||
      current.installedAt === selected.installedAt) &&
    current.remoteSourceRestricted === selected.remoteSourceRestricted
  );
}

let userMutationGeneration = 0;
const entryUserMutationGenerations = new Map<string, number>();

export function getPluginUserMutationGeneration(): number {
  return userMutationGeneration;
}

function notePluginUserMutation(
  marketplaceId: string,
  entryName: string,
): void {
  entryUserMutationGenerations.set(
    JSON.stringify([marketplaceId, entryName]),
    ++userMutationGeneration,
  );
}

function entryChangedSince(
  marketplaceId: string,
  entryName: string,
  generation: number,
): boolean {
  return (
    (entryUserMutationGenerations.get(
      JSON.stringify([marketplaceId, entryName]),
    ) ?? 0) > generation
  );
}

const userInstalledCopies = new Map<
  string,
  { entryName: string; cachePath: string }
>();

function notePluginUserInstall(
  marketplaceId: string,
  notedEntryNames: readonly (string | undefined)[],
  copy: { entryName: string; cachePath: string },
): void {
  for (const entryName of new Set(notedEntryNames)) {
    if (entryName === undefined) continue;
    userInstalledCopies.set(JSON.stringify([marketplaceId, entryName]), copy);
    notePluginUserMutation(marketplaceId, entryName);
  }
}

function userInstalledCopy(
  index: PluginCacheIndex,
  expected: PluginRepairIdentity & { sourceUrl: string },
): PluginCacheIndex['entries'][string] | undefined {
  const copy = userInstalledCopies.get(
    JSON.stringify([expected.marketplaceId, expected.entryName]),
  );
  const indexed = copy
    ? index.entries[cacheKey(expected.marketplaceId, copy.entryName)]
    : undefined;
  return copy &&
    indexed?.cachePath === copy.cachePath &&
    isRequestedPluginCopy(indexed, copy.entryName, expected.sourceUrl)
    ? indexed
    : undefined;
}

function inferRepairClaudeEntryName(
  identities: ClaudeEntryIdentityLookup,
  index: PluginCacheIndex,
  marketplaceId: string,
  input: {
    sourceUrl?: string;
    literalName?: string;
    cachePaths?: readonly (string | undefined)[];
    claimsOccupiedEntry?: (entryName: string) => boolean;
  },
): string | undefined {
  const sourceUrl = input.sourceUrl;
  if (!sourceUrl) return undefined;
  const candidates = identities.entries.filter(
    (entry) => entry.marketplaceId === marketplaceId,
  );
  const compared = candidates.map((entry) => ({
    entry,
    match:
      entry.sourceUrl === undefined
        ? 'different'
        : matchPluginSources(entry.sourceUrl, sourceUrl, true),
  }));
  const exact = compared.filter(({ match }) => match === 'exact');
  const matches =
    exact.length > 0
      ? exact
      : compared.filter(({ match }) => match === 'alias');
  const names = new Set(matches.map(({ entry }) => entry.entryName));
  const inferred = names.size === 1 ? matches[0].entry.entryName : undefined;
  if (inferred === undefined) return undefined;
  const holdsThisCopy = (name: string | undefined): boolean => {
    const binding =
      name === undefined
        ? undefined
        : index.entries[cacheKey(marketplaceId, name)];
    return !!binding && !!input.cachePaths?.includes(binding.cachePath);
  };
  const literalListed = candidates.some(
    (entry) =>
      entry.sourceUrl !== undefined && entry.entryName === input.literalName,
  );
  if (holdsThisCopy(inferred)) return inferred;
  if (literalListed && holdsThisCopy(input.literalName))
    return input.literalName;
  return !index.entries[cacheKey(marketplaceId, inferred)] ||
    input.claimsOccupiedEntry?.(inferred)
    ? inferred
    : undefined;
}

function repairClaudeEntryName(
  identities: ClaudeEntryIdentityLookup,
  index: PluginCacheIndex,
  marketplaceId: string,
  plugin: PluginInfo,
  claimsOccupiedEntry?: (entryName: string) => boolean,
): string | undefined {
  const facet = plugin.facets.claude;
  return (
    recordedClaudeEntryName(plugin) ??
    inferRepairClaudeEntryName(identities, index, marketplaceId, {
      sourceUrl:
        facet?.provenance?.sourceUrl ||
        plugin.provenance?.sourceUrl ||
        facet?.externalSource?.url ||
        plugin.externalSource?.url,
      literalName: plugin.name,
      cachePaths: [facet?.cachePath, plugin.cachePath],
      claimsOccupiedEntry,
    })
  );
}

function rowRepairEntryName(
  identities: ClaudeEntryIdentityLookup,
  index: PluginCacheIndex,
  marketplaceId: string,
  plugin: PluginInfo | undefined,
): string | undefined {
  return plugin
    ? repairClaudeEntryName(identities, index, marketplaceId, plugin)
    : undefined;
}

function noteUserMutationEntries(
  marketplaceId: string,
  entryNames: readonly (string | undefined)[],
): void {
  for (const entryName of new Set(entryNames))
    if (entryName !== undefined)
      notePluginUserMutation(marketplaceId, entryName);
}

export async function resolvePluginRepairIdentity(
  marketplaceId: string,
  plugin: PluginInfo,
  generation = userMutationGeneration,
): Promise<PluginRepairIdentity | undefined> {
  const index = await readCacheIndex();
  const identities = await readClaudeEntryIdentities();
  const copies = [plugin.facets.claude?.cachePath, plugin.cachePath];
  const copyBound = Object.values(index.entries).some((entry) =>
    copies.includes(entry.cachePath),
  );
  const entryName = repairClaudeEntryName(
    identities,
    index,
    marketplaceId,
    plugin,
    (name) => !copyBound && entryChangedSince(marketplaceId, name, generation),
  );
  const identity = resolveClaudeEntryIdentity(
    identities,
    marketplaceId,
    { entryName },
    index,
  );
  return identity
    ? {
        marketplaceId,
        entryName: identity.entryName,
        userMutationGeneration: generation,
        binding: pluginRepairBinding(plugin),
      }
    : undefined;
}

async function removeInstalledPluginCacheUnlocked(
  marketplaceId: string,
  pluginName: string,
  validateCurrent?: () => Promise<void>,
): Promise<void> {
  await withCacheLock(async () => {
    assertCatalogHealth();
    const index = await readCacheIndex();
    const cache = readCache();
    const plugins =
      cache?.version === 2
        ? (cache.marketplaces.find((entry) => entry.id === marketplaceId)
            ?.plugins ?? [])
        : [];
    const identities = await readClaudeEntryIdentities();
    const plugin = findRequestedClaudePlugin(plugins, pluginName);
    let identity = resolveInstalledClaudeEntryIdentity(
      identities,
      index,
      marketplaceId,
      plugin,
    );
    if (!identity) {
      const requestedKey = cacheKey(marketplaceId, pluginName).toLowerCase();
      const storedKeys = Object.keys(index.entries).filter(
        (key) =>
          key.startsWith(`${marketplaceId}/`) &&
          key.toLowerCase() === requestedKey,
      );
      identity = resolveInstalledClaudeEntryIdentity(
        identities,
        index,
        marketplaceId,
        plugin,
        storedKeys.length === 1
          ? storedKeys[0].slice(marketplaceId.length + 1)
          : pluginName,
      );
      if (identity && storedKeys.length > 1) identity.bindingOwned = false;
    }
    const repairEntryName = rowRepairEntryName(
      identities,
      index,
      marketplaceId,
      plugin,
    );
    const key = identity?.bindingOwned
      ? cacheKey(marketplaceId, identity.entryName)
      : undefined;
    const prefix = `${marketplaceId}/`;
    const managedPaths = new Set<string>();
    for (const [storedKey, entry] of Object.entries(index.entries))
      if (
        entry.cachePath &&
        storedKey.startsWith(prefix) &&
        storedKey.slice(prefix.length).toLowerCase() ===
          pluginName.toLowerCase() &&
        !isLiteralKeyForeign(
          identities,
          index,
          marketplaceId,
          storedKey.slice(prefix.length),
          identity?.entryName,
        )
      )
        managedPaths.add(entry.cachePath);
    for (const candidate of [
      key === undefined ? undefined : index.entries[key]?.cachePath,
      plugin?.cachePath,
      plugin?.facets.claude?.cachePath,
    ]) {
      if (candidate) managedPaths.add(candidate);
    }
    await validateCurrent?.();
    const hadBinding = key !== undefined && key in index.entries;
    if (key !== undefined) delete index.entries[key];
    const nextCache: PluginsCache | undefined =
      cache?.version === 2
        ? {
            ...cache,
            marketplaces: cache.marketplaces.map((marketplace) =>
              marketplace.id !== marketplaceId
                ? marketplace
                : {
                    ...marketplace,
                    plugins: marketplace.plugins.map((row) =>
                      row !== plugin
                        ? row
                        : {
                            ...row,
                            sourcePath: checkoutPathOrEmpty(
                              row.sourcePath,
                              marketplace,
                            ),
                            cachePath: undefined,
                            cachedAt: undefined,
                            details: undefined,
                            provenance: undefined,
                            globalInstallStatus: row.globalInstallStatus
                              ? {
                                  ...row.globalInstallStatus,
                                  ...(row.globalInstallStatus.claude
                                    ? {
                                        claude: {
                                          ...row.globalInstallStatus.claude,
                                          installed: false,
                                          installError: undefined,
                                        },
                                      }
                                    : {}),
                                  ...(row.globalInstallStatus.codex
                                    ? {
                                        codex: {
                                          ...row.globalInstallStatus.codex,
                                          installed: false,
                                          installError: undefined,
                                        },
                                      }
                                    : {}),
                                }
                              : undefined,
                            facets: {
                              ...row.facets,
                              codexCompatibility: undefined,
                              claude: row.facets.claude
                                ? {
                                    ...row.facets.claude,
                                    name:
                                      recordedClaudeEntryName(row) ??
                                      row.facets.claude.name,
                                    sourcePath: checkoutPathOrEmpty(
                                      row.facets.claude.sourcePath,
                                      marketplace,
                                    ),
                                    installLocation: checkoutPathOrEmpty(
                                      row.facets.claude.installLocation,
                                      marketplace,
                                    ),
                                    cachePath: undefined,
                                    cachedAt: undefined,
                                    details: undefined,
                                    provenance: undefined,
                                  }
                                : undefined,
                              codex: row.facets.codex
                                ? {
                                    ...row.facets.codex,
                                    sourcePath: checkoutPathOrEmpty(
                                      row.facets.codex.sourcePath,
                                      marketplace,
                                    ),
                                    installLocation: checkoutPathOrEmpty(
                                      row.facets.codex.installLocation,
                                      marketplace,
                                    ),
                                    cachePath: undefined,
                                    cachedAt: undefined,
                                    details: undefined,
                                  }
                                : undefined,
                            },
                          },
                    ),
                  },
            ),
          }
        : undefined;
    retirePluginCopies(index, managedPaths);
    try {
      if (hadBinding || managedPaths.size)
        await publishCatalogRetiringCopies(index, nextCache, hadBinding);
      else if (nextCache) await writeCache(nextCache);
    } finally {
      noteUserMutationEntries(marketplaceId, [
        identity?.entryName,
        repairEntryName,
      ]);
    }
    invalidateManagedMarketplaceScanCache(marketplaceId);
  });
}

function getBuiltInProviderMarketplaceName(): string {
  return builtInMarketplaceBrandNames().builtInMarketplaceName();
}

function assertCatalogHealth(options?: { allowLegacy?: boolean }): void {
  assertPluginCatalogHealth(options?.allowLegacy);
  assertPluginCatalogAdmission();
}

async function assertCatalogHealthAsync(): Promise<void> {
  await assertPluginCatalogHealthAsync();
  assertPluginCatalogAdmission();
}

function scheduleCatalogConsumerRefresh(): void {
  trackDetachedWork(() =>
    (async (): Promise<void> => {
      const { refreshInvocableInventoryAfterMutation } =
        await import('./invocable-inventory-service');
      refreshInvocableInventoryAfterMutation('plugin-catalog:settled-change');
    })().catch((error) => {
      process.stderr.write(
        `[plugins] Catalog consumer refresh failed: ${errorMessage(error)}\n`,
      );
    }),
  );
}

setPluginCatalogChangeListener(() => {
  invalidateBuiltInMarketplaceScanCache();
  invalidateCuratedMarketplaceScanCache();
  afterPluginMutationSettled(scheduleCatalogConsumerRefresh);
});

function readCache(): AnyPluginsCache | null {
  const result = readPluginCatalogHealth();
  return result.state === 'absent' ? null : result.data;
}

async function readCacheAsync(): Promise<AnyPluginsCache | null> {
  const result = await readPluginCatalogHealthAsync();
  return result.state === 'absent' ? null : result.data;
}

function validateCachePayload(cache: PluginsCache): PluginsCache {
  return normalizePluginCatalog(cache);
}

function writeCache(
  cache: PluginsCache,
  revalidatedLegacy = false,
  advanceProviderStamp = false,
  observation?: ReturnType<typeof observePluginCatalog>,
): Promise<PluginsCache> {
  return publishPluginCatalog(cache, {
    allowLegacy: revalidatedLegacy,
    advanceProviderStamp,
    observation,
  });
}

function publishCatalogRetiringCopies(
  index: PluginCacheIndex,
  cache: PluginsCache | undefined,
  bindingChanged: boolean,
): Promise<PluginsCache | undefined> {
  return withCacheLock(async () => {
    const observation = observePluginCatalog();
    try {
      return (await publishPluginCachePair(index, cache, observation)).catalog;
    } catch (error) {
      if (bindingChanged) throw error;
      const fence =
        error instanceof StorageOutcomeUnknownError
          ? { ...observation, generation: observation.generation + 1 }
          : observation;
      if (!isPluginCatalogObservationCurrent(fence)) throw error;
      process.stderr.write(
        `[plugins] Publishing the catalog without a confirmed index write; unrecorded retired copies stay on disk: ${errorMessage(error)}\n`,
      );
      return cache ? writeCache(cache, false, false, fence) : undefined;
    }
  });
}

async function readCacheIndex(
  knownIdentities?: ClaudeEntryIdentityLookup,
  knownCache?: AnyPluginsCache | null,
): Promise<PluginCacheIndex> {
  const result = readPluginIndexHealth();
  if (result.state === 'absent') return { version: 1, entries: {} };
  if (!result.recovered) return result.data;
  const cache = knownCache === undefined ? await readCacheAsync() : knownCache;
  const identities =
    knownIdentities ?? (await readClaudeEntryIdentities(cache));
  return refillCacheIndex(result.data, identities, cache);
}

function validateCacheIndexPayload(index: PluginCacheIndex): PluginCacheIndex {
  return normalizePluginCacheIndex(index);
}

function normalizeLocalMarketplaceRoot(sourceRoot: string): string | null {
  if (!path.isAbsolute(sourceRoot)) {
    return null;
  }
  return path.resolve(sourceRoot);
}

function isKnownMarketplaceEntryManagedRoot(
  marketplaceName: string,
  managedRoot: string,
  entry: KnownMarketplaceEntry,
): boolean {
  return isManagedProviderMarketplaceSource(
    'claude',
    marketplaceName,
    managedRoot,
    entry.installLocation,
  );
}

async function isKnownMarketplaceEntryCuratedCopy(
  marketplaceName: string,
  entry: KnownMarketplaceEntry,
): Promise<boolean> {
  return (
    marketplaceName === getCuratedPluginMarketplaceName() &&
    (await isCuratedMarketplaceCopyRoot(entry.installLocation, {
      marketplaceName,
      ownRoot: getCuratedPluginsMarketplaceDir(),
    }))
  );
}

function isManagedProviderMarketplaceSource(
  provider: PluginProvider,
  marketplaceName: string,
  managedRoot: string,
  sourceRoot: string | null | undefined,
): boolean {
  const normalizedSource = normalizeLocalMarketplaceRoot(sourceRoot ?? '');
  if (!normalizedSource) {
    return false;
  }
  if (normalizedSource === managedRoot) {
    return true;
  }
  if (fs.existsSync(normalizedSource)) {
    return false;
  }
  return hasManagedMarketplaceReceipt({
    provider,
    marketplaceName,
    sourceRoot: normalizedSource,
  });
}

interface ManagedMarketplaceTarget {
  marketplaceName: string;
  root: string;
}

function managedMarketplaceTargets(): ManagedMarketplaceTarget[] {
  return [
    {
      marketplaceName: getBuiltInProviderMarketplaceName(),
      root: path.resolve(getBundledPluginsDir()),
    },
    {
      marketplaceName: getCuratedPluginMarketplaceName(),
      root: path.resolve(getCuratedPluginsMarketplaceDir()),
    },
  ];
}

function claudeRegisteredMarketplaceRoot(
  known: KnownMarketplacesFile,
  marketplaceName: string,
): string | null {
  const entry: unknown = known[marketplaceName];
  return isRecord(entry) && typeof entry.installLocation === 'string'
    ? normalizeLocalMarketplaceRoot(entry.installLocation)
    : null;
}

function claudeManagedMarketplaceObservations(
  known: KnownMarketplacesFile,
): ManagedMarketplaceObservation[] {
  return managedMarketplaceTargets().map(({ marketplaceName, root }) => ({
    provider: 'claude',
    marketplaceName,
    managedRoot: root,
    registeredRoot: claudeRegisteredMarketplaceRoot(known, marketplaceName),
  }));
}

function codexManagedMarketplaceObservations(
  entries: readonly PluginMarketplaceEntry[],
): ManagedMarketplaceObservation[] {
  return managedMarketplaceTargets().flatMap(({ marketplaceName, root }) =>
    entries
      .filter((entry) => entry.name === marketplaceName)
      .map((entry) => ({
        provider: 'codex',
        marketplaceName,
        managedRoot: root,
        registeredRoot: normalizeLocalMarketplaceRoot(
          codexMarketplaceRootFromPath(entry.path) ?? '',
        ),
      })),
  );
}

function logFailedReceiptWrite(
  outcome: ManagedMarketplaceReceiptWrite,
  subject: string,
): void {
  if (outcome.status === 'failed') {
    process.stderr.write(
      `[plugins] Failed to record ${subject}: ${outcome.error}\n`,
    );
  }
}

function recordManagedMarketplaceRegistration(
  provider: PluginProvider,
  marketplaceName: string,
  root: string,
): void {
  logFailedReceiptWrite(
    recordManagedMarketplaceReceipt({
      provider,
      marketplaceName,
      sourceRoot: root,
    }),
    `the ${provider} receipt for the "${marketplaceName}" marketplace`,
  );
}

export function reconcileManagedMarketplaceReceiptsAtStartup(): ManagedMarketplaceReceiptWrite {
  return reconcileManagedMarketplaceReceipts(
    claudeManagedMarketplaceObservations(readKnownMarketplaces()),
  );
}

function legacyCopyKey(cachePath: string): string {
  return pluginCopyProtectionIdentity(
    pluginCopyPathIdentity(cachePath) ?? cachePath,
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAlreadyRegisteredMessage(message: string): boolean {
  return /already (added|exists|installed|registered)/i.test(message);
}

function withCacheLock<T>(work: () => Promise<T> | T): Promise<T> {
  return updatePluginCatalog(work);
}

function mergePreservedCacheState(
  marketplaces: MarketplaceInfo[],
  previousCache: AnyPluginsCache | null,
): MarketplaceInfo[] {
  if (previousCache?.version !== 2) {
    return marketplaces;
  }
  const previousMarketplaces = new Map(
    previousCache.marketplaces.map((marketplace) => [
      marketplace.id,
      marketplace,
    ]),
  );
  return marketplaces.map((marketplace) => {
    const previousMarketplace = previousMarketplaces.get(marketplace.id);
    if (!previousMarketplace) {
      return marketplace;
    }
    const previousPlugins = new Map(
      previousMarketplace.plugins.map((plugin) => [
        plugin.name.toLowerCase(),
        plugin,
      ]),
    );
    let changed = false;
    const plugins = marketplace.plugins.map((plugin) => {
      if (plugin.facets.codex || plugin.facets.codexCompatibility) {
        return plugin;
      }
      const previousPlugin = previousPlugins.get(plugin.name.toLowerCase());
      const codexCompatibility = previousPlugin?.facets.codexCompatibility;
      if (!codexCompatibility) {
        return plugin;
      }
      changed = true;
      return {
        ...plugin,
        providerSupport: {
          ...plugin.providerSupport,
          codex: 'compat' as const,
        },
        facets: {
          ...plugin.facets,
          codexCompatibility,
        },
      };
    });
    return changed ? { ...marketplace, plugins } : marketplace;
  });
}

function isPluginProvider(value: unknown): value is PluginProvider {
  return value === 'claude' || value === 'codex';
}

const NON_GIT_CODEX_MARKETPLACE_SOURCE_TYPES = new Set([
  'codex',
  'local',
  'directory',
  'builtin',
  'curated',
]);

function isGitBackedCodexMarketplaceSource(input: {
  sourceType?: string;
  sourceUrl: string;
}): boolean {
  const sourceType = normalizeMarketplaceSourceType(
    input.sourceType,
    input.sourceUrl,
  );
  return !NON_GIT_CODEX_MARKETPLACE_SOURCE_TYPES.has(sourceType);
}

function knownMarketplaceSourceUrl(
  entry: KnownMarketplaceEntry | null | undefined,
): string {
  return normalizeMarketplaceSourceUrl(
    entry?.source?.repo ?? entry?.source?.url,
  );
}

function knownMarketplaceSourceType(
  entry: KnownMarketplaceEntry | null | undefined,
): string | undefined {
  if (!entry) {
    return undefined;
  }
  return normalizeMarketplaceSourceType(
    entry.source.source,
    knownMarketplaceSourceUrl(entry),
  );
}

function providerSummary(status: MarketplaceProviderStatus): string {
  if (status.accepted && status.pluginCount === 0) {
    return 'accepted, 0 plugins detected';
  }
  if (!status.accepted && status.error) {
    return `rejected (${status.error})`;
  }
  if (!status.accepted) {
    return 'rejected';
  }
  return `${status.pluginCount} plugins detected`;
}

function reportMarketplaceProgress(
  report: MarketplaceProgressReporter | undefined,
  operation: MarketplaceOperationKind,
  input: Omit<MarketplaceOperationProgress, 'operation'>,
): void {
  report?.({ operation, ...input });
}

type ClaudeMarketplaceOperationResult = {
  accepted: boolean;
  error?: string;
};

function readKnownMarketplaces(): KnownMarketplacesFile {
  return safeReadJson<KnownMarketplacesFile>(getKnownMarketplacesPath()) ?? {};
}

function isRegistration(entry: unknown): entry is KnownMarketplaceEntry {
  return (
    isRecord(entry) &&
    isRecord(entry.source) &&
    typeof entry.source.source === 'string' &&
    typeof entry.installLocation === 'string' &&
    path.isAbsolute(entry.installLocation)
  );
}

function isKnownMarketplacesEvidence(
  value: unknown,
): value is KnownMarketplacesFile {
  return isRecord(value) && Object.values(value).every(isRegistration);
}

async function readKnownMarketplacesRegistry(): Promise<{
  known: Record<string, unknown>;
  complete: boolean;
}> {
  try {
    const parsed = await readClaudeRegistryJson(getKnownMarketplacesPath());
    return isRecord(parsed)
      ? { known: parsed, complete: true }
      : { known: {}, complete: false };
  } catch (error) {
    return {
      known: {},
      complete: isErrnoException(error) && error.code === 'ENOENT',
    };
  }
}

async function readKnownMarketplacesForDiscovery(): Promise<KnownMarketplacesFile> {
  const evidence = await readPluginCopyJson(
    getKnownMarketplacesPath(),
    isKnownMarketplacesEvidence,
  );
  if (evidence.state === 'present') return evidence.value;
  if (evidence.state === 'absent') return {};
  const recovered = await safeReadJsonAsync<KnownMarketplacesFile>(
    getKnownMarketplacesPath(),
  );
  if (!isRecord(recovered)) return {};
  return Object.fromEntries(
    Object.entries(recovered).filter(([, entry]) => isRegistration(entry)),
  );
}

function findKnownMarketplaceBySource(
  known: KnownMarketplacesFile,
  sourceUrl: string,
): { id: string; entry: KnownMarketplaceEntry } | null {
  const normalized = normalizeMarketplaceSourceUrl(sourceUrl);
  for (const [id, entry] of Object.entries(known)) {
    if (knownMarketplaceSourceUrl(entry) === normalized) {
      return { id, entry };
    }
  }
  return null;
}

function pluginMetadataFromSummary(summary: PluginSummary | undefined): {
  description: string;
  author: string;
  category: string;
  homepage: string;
  logoUrl?: string;
  displayName?: string;
} {
  return {
    displayName: manifestText(summary?.interface?.displayName) ?? undefined,
    description:
      manifestText(summary?.interface?.shortDescription) ??
      manifestText(summary?.interface?.longDescription) ??
      '',
    author: manifestText(summary?.interface?.developerName) ?? '',
    category: manifestText(summary?.interface?.category) ?? '',
    homepage: manifestText(summary?.interface?.websiteUrl) ?? '',
    logoUrl: manifestText(summary?.interface?.logoUrl) ?? undefined,
  };
}

type CodexListingStatus = NonNullable<PluginInfo['globalInstallStatus']>;
type CodexListingStatuses = Map<PluginProviderFacet, CodexListingStatus>;

function isAnswerableCodexOfficialListing(
  list: CodexPluginList,
  entry: PluginMarketplaceEntry,
  catalogId: string,
): boolean {
  if (!CODEX_OFFICIAL_CATALOG_IDS.has(entry.name)) return false;
  if (catalogId !== entry.name) return false;
  if (!entry.path || isNetworkPathSpelling(entry.path)) return false;
  if (list.marketplaces.filter((row) => row.name === entry.name).length !== 1)
    return false;
  return !hasCodexLoadErrorUnder(entry, list.marketplaceLoadErrors);
}

function hasCodexLoadErrorUnder(
  entry: PluginMarketplaceEntry,
  loadErrors: CodexPluginList['marketplaceLoadErrors'],
): boolean {
  const root = codexMarketplaceRootFromPath(entry.path);
  return (
    root === null ||
    loadErrors.some((failure) => isPathInside(root, failure.marketplacePath))
  );
}

function codexStatusFromListing(
  entry: PluginMarketplaceEntry,
  pluginName: string,
): BuiltInProviderInstallStatus | undefined {
  const matches = entry.plugins.filter(
    (summary) => summary?.name === pluginName,
  );
  const summary = matches.length === 1 ? matches[0] : undefined;
  if (typeof summary?.installed !== 'boolean') return undefined;
  const version = summary.localVersion ?? summary.version;
  return {
    available: true,
    installed: summary.installed,
    ...(typeof summary.enabled === 'boolean'
      ? { enabled: summary.enabled }
      : {}),
    ...(version ? { version } : {}),
  };
}

async function resolveCuratedActiveRoots(
  plugins: PluginInfo[],
  codexResult: CodexPluginListResult | undefined,
): Promise<void> {
  const name = getCuratedPluginMarketplaceName();
  const root = path.resolve(getCuratedPluginsMarketplaceDir());
  let claudeRows: unknown;
  let claudeError: string | undefined;
  if (plugins.some((plugin) => plugin.globalInstallStatus?.claude?.installed)) {
    try {
      claudeRows = await readCuratedClaudeListings();
    } catch (error) {
      claudeError = errorMessage(error);
    }
  }
  const codexMarketplace = codexResult?.success
    ? codexResult.data.marketplaces.find((entry) => entry.name === name)
    : undefined;
  const codexRoot =
    codexMarketplace && codexMarketplaceRootFromPath(codexMarketplace.path);
  const codexInstalledRoots =
    codexRoot && (await sameExistingPluginRoot(codexRoot, root))
      ? await readCuratedCodexInstalledRoots(
          name,
          codexMarketplace?.plugins.filter((entry) => entry.installed) ?? [],
        ).catch(() => new Map<string, string>())
      : new Map<string, string>();
  for (const plugin of plugins) {
    const expected = path.join(root, plugin.name);
    const claude = plugin.globalInstallStatus?.claude;
    if (claude?.installed && !claude.error) {
      const row: unknown = Array.isArray(claudeRows)
        ? claudeRows.find(
            (value: unknown) =>
              isRecord(value) &&
              value.id === `${plugin.name}@${name}` &&
              isUserScopedInstall(value),
          )
        : undefined;
      if (claudeError || !isRecord(row)) {
        claude.error = claudeError ?? 'Incomplete Claude plugin listing.';
      } else if (typeof row.readFromFolder === 'string') {
        if (await sameExistingPluginRoot(row.readFromFolder, expected))
          claude.installPath = expected;
        else
          claude.error =
            'The curated Claude plugin source does not match its managed folder.';
      }
    }
    const codex = plugin.globalInstallStatus?.codex;
    if (codex?.installed && !codex.error) {
      const summary = codexMarketplace?.plugins.find(
        (entry) => entry.name === plugin.name && entry.installed,
      );
      if (
        codexRoot &&
        (await sameExistingPluginRoot(codexRoot, root)) &&
        summary?.source.type === 'local' &&
        (await sameExistingPluginRoot(
          path.resolve(root, summary.source.path),
          expected,
        ))
      ) {
        codex.installPath = codexInstalledRoots.get(plugin.name);
      } else
        codex.error =
          'The curated Codex plugin source is unavailable or incomplete.';
    }
  }
}

async function sameExistingPluginRoot(
  left: string,
  right: string,
): Promise<boolean> {
  try {
    const [actual, expected] = await Promise.all([
      fs.promises.realpath(left),
      fs.promises.realpath(right),
    ]);
    return actual === expected;
  } catch {
    return false;
  }
}

async function readCuratedClaudeListings(): Promise<unknown[]> {
  const root = path.resolve(getCuratedPluginsMarketplaceDir());
  if (
    claudeRegisteredMarketplaceRoot(
      await readKnownMarketplacesForDiscovery(),
      getCuratedPluginMarketplaceName(),
    ) !== root
  )
    throw new Error(
      'The curated Claude marketplace registration is unavailable.',
    );
  const result = await runClaudeCliProcessOffMain({
    command: getBundledClaudeBinaryPath(),
    args: ['plugin', 'list', '--json'],
    env: getEnhancedEnv(),
    timeoutMs: PLUGIN_CLI_TIMEOUT_MS,
  });
  const rows: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(rows))
    throw new Error('Incomplete Claude plugin listing.');
  return rows.map((value: unknown) => value);
}

async function refreshLegacyCuratedClaudeCopies(): Promise<void> {
  const rows = await readCuratedClaudeListings();
  const marketplaceName = getCuratedPluginMarketplaceName();
  const manifest = await builtInScan.readClaudeMarketplaceManifest(
    path.join(
      getCuratedPluginsMarketplaceDir(),
      '.claude-plugin',
      'marketplace.json',
    ),
  );
  for (const entry of manifest?.plugins ?? []) {
    const id = `${entry.name}@${marketplaceName}`;
    const row = rows.find(
      (value) =>
        isRecord(value) && value.id === id && isUserScopedInstall(value),
    );
    if (!isRecord(row) || typeof row.readFromFolder === 'string') continue;
    const installedRoot = installPathOf(row);
    if (!installedRoot) continue;
    const relative = path.join('.claude-plugin', 'canopy-display.json');
    const staged = safeReadJson<unknown>(
      path.join(getCuratedPluginsMarketplaceDir(), entry.name, relative),
    );
    if (
      !staged ||
      JSON.stringify(staged) ===
        JSON.stringify(
          safeReadJson<unknown>(path.join(installedRoot, relative)),
        )
    )
      continue;
    await execPluginCli(
      getBundledClaudeBinaryPath(),
      ['plugin', 'update', id, '--scope', 'user'],
      getEnhancedEnv(),
    );
  }
}

const UNRESOLVED_DIAGNOSTIC_MAX = 1024;

async function codexScanFacts(input: {
  marketplaceName?: string;
  installedRoot?: string;
  listedMarketplace?: PluginMarketplaceEntry;
  addResult?: CodexMarketplaceOperationResult;
  listingStatus?: { checkedAt: string; statuses: CodexListingStatuses };
}): Promise<{
  facts: MarketplaceScanRow['codex'];
  listingStatus?: typeof input.listingStatus;
}> {
  const { marketplaceName, installedRoot, addResult } = input;
  let accepted = addResult ? addResult.accepted : true;
  const name = addResult?.marketplaceName ?? marketplaceName;
  if (!name) {
    return {
      facts: { locations: [], accepted: false, error: addResult?.error },
    };
  }

  let marketplaceEntry: PluginMarketplaceEntry | undefined;
  try {
    marketplaceEntry = input.listedMarketplace;
    if (!marketplaceEntry) {
      const list = await listCodexPlugins();
      marketplaceEntry = list.marketplaces.find((entry) => entry.name === name);
    }
  } catch (error) {
    return {
      facts: {
        locations: [],
        accepted: false,
        marketplaceName: name,
        error: errorMessage(error),
        structurallyInvalidAtRevision:
          addResult?.structurallyInvalidAtRevision ??
          addResult?.structuralRevisionFallback,
      },
    };
  }

  let resolved;
  try {
    resolved = await resolveCodexPluginInstallRoots(name, {
      listedMarketplace: marketplaceEntry,
      installedRoot: addResult?.installedRoot ?? installedRoot,
    });
  } catch (error) {
    return {
      facts: {
        locations: [],
        accepted,
        marketplaceName: name,
        marketplacePath: marketplaceEntry?.path ?? undefined,
        installLocation: addResult?.installedRoot ?? installedRoot,
        error: errorMessage(error),
        structurallyInvalidAtRevision:
          addResult?.structurallyInvalidAtRevision ??
          addResult?.structuralRevisionFallback,
      },
    };
  }

  const listingStatus =
    input.listedMarketplace &&
    !hasCodexLoadErrorUnder(
      input.listedMarketplace,
      resolved.marketplaceLoadErrors,
    )
      ? input.listingStatus
      : undefined;

  const summaryByName = new Map<string, PluginSummary>();
  for (const summary of marketplaceEntry?.plugins ?? []) {
    if (typeof summary?.name === 'string')
      summaryByName.set(summary.name.toLowerCase(), summary);
  }

  const locations = accepted
    ? resolved.locations.map(({ pluginName, installRoot }) => {
        const summary = summaryByName.get(pluginName.toLowerCase());
        return {
          pluginName,
          installRoot,
          ...pluginMetadataFromSummary(summary),
          version: manifestText(summary?.localVersion),
        };
      })
    : [];

  const unresolvedMessages = resolved.unresolved.map(
    (entry) =>
      boundScanDiagnostic(
        `${entry.pluginName}: ${entry.reason}`,
        UNRESOLVED_DIAGNOSTIC_MAX,
      ) ?? '',
  );
  const operationError =
    addResult?.alreadySatisfied && !addResult.structurallyInvalidAtRevision
      ? undefined
      : addResult?.error;
  const structuralError =
    unresolvedMessages.join('; ') ||
    operationError ||
    (locations.length === 0 ? 'No Codex plugins were detected.' : undefined);
  const structuralUnresolvedVerdict =
    resolved.unresolved.length > 0
      ? resolved.unresolved.every((entry) =>
          isStructuralCodexMarketplaceFailure(entry.reason),
        )
      : (accepted || operationError !== undefined) &&
        isStructuralCodexMarketplaceFailure(structuralError);
  let structurallyInvalidAtRevision = addResult?.structurallyInvalidAtRevision;
  if (
    locations.length === 0 &&
    resolved.locations.length === 0 &&
    !structurallyInvalidAtRevision &&
    structuralUnresolvedVerdict
  ) {
    const installMetadata = await readCodexMarketplaceInstallMetadata(name);
    const revisionRoot = addResult?.installedRoot ?? installedRoot;
    const revision =
      addResult?.structuralFailureRevision ??
      installMetadata?.revision ??
      (revisionRoot ? await getHeadCommitSha(revisionRoot) : null);
    if (revision) {
      const removal = await removeCodexMarketplace(name);
      structurallyInvalidAtRevision = revision;
      if (removal.accepted) {
        accepted = false;
      }
    }
  }
  if (locations.length === 0 && !structurallyInvalidAtRevision) {
    structurallyInvalidAtRevision = addResult?.structuralRevisionFallback;
  }

  return {
    listingStatus,
    facts: {
      locations,
      accepted,
      marketplaceName: name,
      marketplacePath: marketplaceEntry?.path ?? undefined,
      installLocation: addResult?.installedRoot ?? installedRoot,
      error:
        locations.length === 0
          ? structuralError
          : unresolvedMessages.length > 0
            ? unresolvedMessages.join('; ')
            : operationError,
      structurallyInvalidAtRevision:
        locations.length === 0 ? structurallyInvalidAtRevision : undefined,
      name: manifestText(marketplaceEntry?.interface?.displayName) ?? name,
    },
  };
}

const BUILTIN_MARKETPLACE_SCAN_TTL_MS = 30_000;
let builtInMarketplaceScanCache: {
  scannedAt: number;
  observation: ReturnType<typeof observePluginCatalog>;
  marketplace: MarketplaceInfo | null;
} | null = null;
let builtInScanGeneration = 0;

function invalidateBuiltInMarketplaceScanCache(): void {
  builtInScanGeneration += 1;
  builtInMarketplaceScanCache = null;
}

export function resetBuiltInMarketplaceScanCacheForTests(): void {
  invalidateBuiltInMarketplaceScanCache();
  invalidateCuratedMarketplaceScanCache();
}

interface ManagedScanSnapshot {
  catalog: AnyPluginsCache | null;
  isCurrent: () => boolean;
}

function currentManagedScanSnapshot(
  snapshot: ManagedScanSnapshot | undefined,
): ManagedScanSnapshot | undefined {
  return snapshot?.isCurrent() ? snapshot : undefined;
}

async function scanBuiltInMarketplace(
  snapshot?: ManagedScanSnapshot,
): Promise<MarketplaceInfo | null> {
  if (
    builtInMarketplaceScanCache &&
    isPluginCatalogObservationCurrent(
      builtInMarketplaceScanCache.observation,
    ) &&
    Date.now() - builtInMarketplaceScanCache.scannedAt <
      BUILTIN_MARKETPLACE_SCAN_TTL_MS
  ) {
    return structuredClone(builtInMarketplaceScanCache.marketplace);
  }
  for (;;) {
    const generation = builtInScanGeneration;
    const observation = observePluginCatalog();
    const current = currentManagedScanSnapshot(snapshot);
    const marketplace = await builtInScan.scanBuiltInMarketplaceUncached(
      undefined,
      current?.catalog,
    );
    if (
      generation !== builtInScanGeneration ||
      !isPluginCatalogObservationCurrent(observation)
    )
      continue;
    builtInMarketplaceScanCache = {
      scannedAt: Date.now(),
      marketplace,
      observation,
    };
    return structuredClone(marketplace);
  }
}

async function mergeBuiltInMarketplace(
  marketplaces: MarketplaceInfo[],
  snapshot?: ManagedScanSnapshot,
): Promise<MarketplaceInfo[]> {
  const scanned = await scanBuiltInMarketplace(snapshot);
  const withoutBuiltIn = marketplaces.filter(
    (marketplace) => marketplace.id !== BUILTIN_PLUGIN_MARKETPLACE_ID,
  );
  return scanned ? [...withoutBuiltIn, scanned] : withoutBuiltIn;
}

async function readCuratedClaudeFacets(
  {
    marketplaceId,
    marketplaceInstallDir,
    pluginEntries,
  }: Parameters<CuratedMarketplaceScanDeps['readClaudeFacets']>[0],
  knownCatalog?: AnyPluginsCache | null,
): Promise<PluginProviderFacet[]> {
  const catalog =
    knownCatalog === undefined ? await readCacheAsync() : knownCatalog;
  const identities = indexClaudeEntryIdentities([
    ...(await readClaudeEntryIdentities(catalog)).entries,
    ...claudeManifestIdentities(marketplaceId, { plugins: pluginEntries }),
  ]);
  const cacheIndex = await readCacheIndex(identities, catalog);
  const priorInstallationOwners = priorClaudeInstallationOwners(
    marketplaceId,
    catalog?.version === 2 ? catalog.marketplaces : [],
    identities,
    cacheIndex,
  );
  const facets = await mapWithConcurrency(
    pluginEntries,
    MARKETPLACE_REFRESH_CONCURRENCY,
    (pluginEntry) =>
      readClaudePluginFacet({
        marketplaceId,
        marketplaceInstallDir,
        pluginEntry,
        cacheIndex,
        identities,
        priorInstallationOwners,
      }),
  );
  return facets.filter((facet): facet is PluginProviderFacet => facet !== null);
}

const curatedMarketplaceScanDeps: CuratedMarketplaceScanDeps = {
  readClaudeFacets: readCuratedClaudeFacets,
  readCodexFacets: (input) => builtInScan.readCodexLocalPluginFacets(input),
  mergeProviderPluginFacets,
  providerStatus,
  readInstallStatuses: ({ plugins, marketplaceName }) =>
    builtInScan.withManagedPluginInstallStatus(plugins, marketplaceName),
};

async function mergeManagedMarketplaces(
  marketplaces: MarketplaceInfo[],
  snapshot: ManagedScanSnapshot,
): Promise<MarketplaceInfo[]> {
  return mergeCuratedMarketplace(
    await mergeBuiltInMarketplace(marketplaces, snapshot),
    {
      ...curatedMarketplaceScanDeps,
      readClaudeFacets: (input) =>
        readCuratedClaudeFacets(
          input,
          currentManagedScanSnapshot(snapshot)?.catalog,
        ),
    },
  );
}

async function scanManagedMarketplace(
  marketplaceId: string,
): Promise<MarketplaceInfo | null> {
  return isCuratedPluginMarketplaceId(marketplaceId)
    ? scanCuratedMarketplace(curatedMarketplaceScanDeps)
    : scanBuiltInMarketplace();
}

async function persistCuratedMarketplaceAfterSync(): Promise<void> {
  const { value: marketplace, observation } = await withPluginCatalogScan(() =>
    scanCuratedMarketplace(curatedMarketplaceScanDeps),
  );
  await withCacheLock(async () => {
    assertPluginCatalogObservation(observation);
    const latestCache = readCache();
    if (!latestCache) {
      if (!marketplace) return;
      await writeCache(
        {
          version: 2,
          lastRefreshed: '',
          marketplaces: [marketplace],
        },
        false,
        false,
        observation,
      );
      return;
    }
    const baseCache =
      latestCache.version === 2
        ? latestCache
        : migrateLegacyCacheForFastLoad(latestCache);
    const marketplaces = baseCache.marketplaces.filter(
      (entry) => !isCuratedPluginMarketplaceId(entry.id),
    );
    if (marketplace) {
      marketplaces.push(
        mergePreservedCacheState([marketplace], latestCache)[0] ?? marketplace,
      );
    }
    await writeCache(
      {
        ...baseCache,
        lastRefreshed: baseCache.lastRefreshed,
        marketplaces,
      },
      false,
      false,
      observation,
    );
  });
}

function invalidateManagedMarketplaceScanCache(marketplaceId: string): void {
  if (isCuratedPluginMarketplaceId(marketplaceId)) {
    invalidateCuratedMarketplaceScanCache();
    return;
  }
  invalidateBuiltInMarketplaceScanCache();
}

export async function scanManagedMarketplacesFresh(): Promise<
  MarketplaceInfo[]
> {
  invalidateBuiltInMarketplaceScanCache();
  invalidateCuratedMarketplaceScanCache();
  const rows = await settleAll([
    scanBuiltInMarketplace(),
    scanCuratedMarketplace(curatedMarketplaceScanDeps),
  ]);
  return rows.filter((row): row is MarketplaceInfo => row !== null);
}

function resolveManagedMarketplaceTarget(
  marketplaceId: string,
): { marketplaceName: string; root: string } | null {
  if (marketplaceId === BUILTIN_PLUGIN_MARKETPLACE_ID) {
    return {
      marketplaceName: getBuiltInProviderMarketplaceName(),
      root: path.resolve(getBundledPluginsDir()),
    };
  }
  if (isCuratedPluginMarketplaceId(marketplaceId)) {
    return {
      marketplaceName: getCuratedPluginMarketplaceName(),
      root: path.resolve(getCuratedPluginsMarketplaceDir()),
    };
  }
  return null;
}

function registration(
  id: string,
  entry: KnownMarketplaceEntry,
): MarketplaceScanRequest['known'][number] {
  return {
    id,
    sourceUrl: knownMarketplaceSourceUrl(entry),
    sourceType: knownMarketplaceSourceType(entry),
    installLocation: entry.installLocation,
    lastUpdated: manifestText(entry.lastUpdated),
  };
}

interface ProviderScanInput {
  id: string;
  sourceUrl: string;
  sourceType?: string;
  knownEntry: KnownMarketplaceEntry | null;
  codexMarketplaceName?: string;
  codexInstalledRoot?: string;
  codexListedMarketplace?: PluginMarketplaceEntry;
  codexListingStatus?: { checkedAt: string; statuses: CodexListingStatuses };
  codexAddResult?: CodexMarketplaceOperationResult;
  claudeResult?: ClaudeMarketplaceOperationResult;
}

async function assembleProviderRows(
  inputs: ProviderScanInput[],
  known: KnownMarketplacesFile,
): Promise<MarketplaceInfo[]> {
  const outcomes = await mapWithConcurrency(
    inputs,
    MARKETPLACE_REFRESH_CONCURRENCY,
    async (input) => {
      const codex = await codexScanFacts({
        marketplaceName:
          input.codexAddResult?.marketplaceName ?? input.codexMarketplaceName,
        installedRoot:
          input.codexAddResult?.installedRoot ?? input.codexInstalledRoot,
        listedMarketplace: input.codexListedMarketplace,
        addResult: input.codexAddResult,
        listingStatus: input.codexListingStatus,
      });

      const row: MarketplaceScanRow = {
        id: input.id,
        sourceUrl: input.sourceUrl,
        sourceType: input.sourceType,
        knownEntry: input.knownEntry
          ? registration(input.id, input.knownEntry)
          : undefined,
        claude: {
          accepted: input.claudeResult?.accepted ?? true,
          error: input.claudeResult?.error,
        },
        codex: codex.facts,
        codexInstalledRoot: input.codexInstalledRoot,
      };
      return {
        row,
        listingStatus: codex.listingStatus,
        listing: input.codexListedMarketplace,
      };
    },
  );
  const result = await scanMarketplaceDisk({
    phase: 'assemble',
    known: Object.entries(known).map(([id, entry]) => registration(id, entry)),
    rows: outcomes.map(({ row }) => row),
  });
  if (
    result.phase !== 'assemble' ||
    result.marketplaces.length !== inputs.length
  )
    throw new Error('Incomplete marketplace scan.');
  for (const [index, marketplace] of result.marketplaces.entries()) {
    const { row, listingStatus, listing } = outcomes[index];
    if (!listingStatus || !listing) continue;
    const byRoot = new Map(
      row.codex.locations.map((location) => [
        location.installRoot,
        location.pluginName,
      ]),
    );
    for (const plugin of marketplace.plugins) {
      const facet = plugin.facets.codex;
      if (!facet) continue;
      const name = byRoot.get(facet.installLocation);
      const codex = name ? codexStatusFromListing(listing, name) : undefined;
      if (codex)
        listingStatus.statuses.set(facet, {
          codex,
          checkedAt: listingStatus.checkedAt,
        });
    }
  }
  return result.marketplaces;
}

async function scanProviderRow(
  input: ProviderScanInput,
  known: KnownMarketplacesFile,
): Promise<MarketplaceInfo> {
  const [marketplace] = await assembleProviderRows([input], known);
  return marketplace;
}

async function recheckMarketplaceProviders(
  input: {
    id: string;
    sourceUrl: string;
    sourceType?: string;
    knownId?: string;
    knownEntry: KnownMarketplaceEntry | null;
    existing?: MarketplaceInfo | null;
    codexMarketplaceName?: string;
    codexInstalledRoot?: string;
    codexScanOnly?: boolean;
  },
  options?: { providerUpdates?: boolean },
): Promise<{
  claude: ClaudeMarketplaceOperationResult;
  codex: CodexMarketplaceOperationResult;
  codexUntouched: boolean;
}> {
  const providerUpdates = options?.providerUpdates !== false;
  const claudeRegistered = !!input.knownEntry || !!input.knownId;
  const claudeName =
    input.knownId ??
    input.existing?.providerStatus.claude.marketplaceName ??
    input.id;
  const codexName =
    input.existing?.providerStatus.codex.marketplaceName ??
    input.existing?.name ??
    input.codexMarketplaceName ??
    input.id;
  const codexRegistered =
    input.existing?.providerStatus.codex.accepted === true ||
    !!input.existing?.providerStatus.codex.marketplaceName ||
    !!input.codexMarketplaceName;
  const codexUpgradeable = isGitBackedCodexMarketplaceSource({
    sourceType: input.sourceType,
    sourceUrl: input.sourceUrl,
  });
  const codexScanOnly =
    !claudeRegistered &&
    (input.codexScanOnly === true || input.sourceType === 'codex');
  const structurallyInvalidAtRevision =
    input.existing?.providerStatus.codex.structurallyInvalidAtRevision;
  const claudePromise = claudeRegistered
    ? providerUpdates
      ? updateClaudeMarketplace(claudeName, input.sourceUrl)
      : Promise.resolve({ accepted: true })
    : codexScanOnly
      ? Promise.resolve({
          accepted: false,
          error: 'Marketplace is available only through Codex.',
        })
      : addClaudeMarketplace(input.sourceUrl);
  let currentRevision: string | null = null;
  if (structurallyInvalidAtRevision) {
    const codexInstallMetadata =
      await readCodexMarketplaceInstallMetadata(codexName);
    currentRevision = codexInstallMetadata?.revision ?? null;
    if (currentRevision === null && providerUpdates) {
      if (claudeRegistered) {
        const claude = await claudePromise;
        if (claude.accepted) {
          const sourceInstallRoot =
            input.knownEntry?.installLocation ??
            input.existing?.installLocation;
          currentRevision = sourceInstallRoot
            ? await getHeadCommitSha(sourceInstallRoot)
            : null;
        }
      } else if (codexScanOnly && codexUpgradeable) {
        currentRevision = await getRemoteHeadCommitSha(input.sourceUrl);
      }
    }
  }
  const skipStructurallyInvalidCodexRevision =
    !!structurallyInvalidAtRevision &&
    (currentRevision === null ||
      currentRevision === structurallyInvalidAtRevision);
  const retryStructurallyInvalidCodexRevision =
    !!structurallyInvalidAtRevision &&
    currentRevision !== null &&
    currentRevision !== structurallyInvalidAtRevision;
  const alreadySatisfiedCodexResult: CodexMarketplaceOperationResult = {
    accepted: true,
    marketplaceName: codexName,
    installedRoot:
      input.codexInstalledRoot ??
      input.existing?.providerStatus.codex.installLocation,
    alreadySatisfied: true,
  };
  const structurallyInvalidCodexResult: CodexMarketplaceOperationResult = {
    accepted: false,
    marketplaceName: codexName,
    installedRoot:
      input.codexInstalledRoot ??
      input.existing?.providerStatus.codex.installLocation,
    alreadySatisfied: true,
    error: input.existing?.providerStatus.codex.error,
    structurallyInvalidAtRevision,
  };

  const [claude, codexResult] = await settleAll([
    claudePromise,
    skipStructurallyInvalidCodexRevision
      ? Promise.resolve(structurallyInvalidCodexResult)
      : retryStructurallyInvalidCodexRevision
        ? addCodexMarketplaceRefreshing(input.sourceUrl)
        : codexRegistered
          ? providerUpdates && codexUpgradeable
            ? upgradeCodexMarketplace(codexName, input.sourceUrl)
            : Promise.resolve(alreadySatisfiedCodexResult)
          : codexScanOnly
            ? Promise.resolve(alreadySatisfiedCodexResult)
            : addCodexMarketplace(input.sourceUrl),
  ]);
  const codex = retryStructurallyInvalidCodexRevision
    ? {
        ...codexResult,
        structuralRevisionFallback: structurallyInvalidAtRevision,
        structuralFailureRevision: currentRevision ?? undefined,
        ...(!codexResult.accepted &&
        !isStructuralCodexMarketplaceFailure(codexResult.error)
          ? { structurallyInvalidAtRevision }
          : {}),
      }
    : codexResult;
  return {
    claude,
    codex,
    codexUntouched:
      codexResult === alreadySatisfiedCodexResult ||
      codexResult === structurallyInvalidCodexResult,
  };
}

async function buildMarketplaces(
  progress: MarketplaceProgressReporter | undefined,
  options: {
    providerUpdates: boolean;
    codexListingStatuses?: CodexListingStatuses;
  },
): Promise<MarketplaceInfo[]> {
  const known = await readKnownMarketplacesForDiscovery();
  const isCatalogCurrent = pluginCatalogReadValidator();
  const cache = await readCacheAsync();
  const managedMarketplaceRootsByName = new Map<string, string>(
    managedMarketplaceTargets().map((target) => [
      target.marketplaceName,
      target.root,
    ]),
  );
  const registrations: MarketplaceScanRequest['known'] = [];
  for (const [id, entry] of Object.entries(known)) {
    const managedRoot = managedMarketplaceRootsByName.get(id);

    const managed =
      managedRoot !== undefined &&
      (isKnownMarketplaceEntryManagedRoot(id, managedRoot, entry) ||
        (await isKnownMarketplaceEntryCuratedCopy(id, entry)));
    registrations.push({ ...registration(id, entry), managed });
  }
  const receiptObservations = claudeManagedMarketplaceObservations(known);

  let listing: CodexPluginList | undefined;
  const listings: Extract<
    MarketplaceScanRequest,
    { phase: 'discover' }
  >['listings'] = [];
  const statusFlagOn = options.codexListingStatuses !== undefined;
  let checkedAt: string | undefined;
  try {
    const codexList = await listCodexPlugins();
    if (statusFlagOn) checkedAt = nowIso();
    receiptObservations.push(
      ...codexManagedMarketplaceObservations(codexList.marketplaces),
    );

    listing = codexList;
    for (const [index, entry] of codexList.marketplaces.entries()) {
      if (entry.name === LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME) continue;
      const installedRoot =
        codexMarketplaceRootFromPath(entry.path) ?? undefined;
      const managedRoot = managedMarketplaceRootsByName.get(entry.name);
      if (
        managedRoot !== undefined &&
        isManagedProviderMarketplaceSource(
          'codex',
          entry.name,
          managedRoot,
          installedRoot,
        )
      )
        continue;
      listings.push({ index, name: entry.name, installedRoot });
    }
  } catch {
    if (statusFlagOn) notePluginCatalogEffects();
  }

  const discovered = await scanMarketplaceDisk({
    phase: 'discover',
    known: registrations,
    listings,
  });
  if (discovered.phase !== 'discover')
    throw new Error('Incomplete marketplace discovery.');
  const sources = discovered.sources.map((source) => ({
    ...source,
    knownEntry:
      source.knownId !== undefined ? (known[source.knownId] ?? null) : null,
    codexListedMarketplace:
      source.listingIndex === undefined
        ? undefined
        : listing?.marketplaces[source.listingIndex],
  }));
  logFailedReceiptWrite(
    reconcileManagedMarketplaceReceipts(receiptObservations),
    'managed marketplace receipts',
  );

  const checkedSources = await mapWithConcurrency(
    sources,
    MARKETPLACE_REFRESH_CONCURRENCY,
    async (source, sourceIndex) => {
      const index = sourceIndex + 1;
      reportMarketplaceProgress(progress, 'refresh', {
        status: 'running',
        currentStep: index,
        totalSteps: Math.max(sources.length, 1),
        marketplaceId: source.id,
        repo: source.sourceUrl,
        message: `Checking ${source.id} with Claude and Codex...`,
      });
      const existing =
        cache?.version === 2
          ? (cache.marketplaces.find(
              (marketplace) => marketplace.id === source.id,
            ) ?? null)
          : null;
      const recheck = await recheckMarketplaceProviders(
        { ...source, existing },
        options,
      );
      return { source, recheck };
    },
  );

  const refreshedKnown = await readKnownMarketplacesForDiscovery();
  const inputs = checkedSources.map(
    ({ source, recheck }): ProviderScanInput => {
      const refreshedKnownMatch =
        source.codexScanOnly === true || source.sourceType === 'codex'
          ? null
          : findKnownMarketplaceBySource(refreshedKnown, source.sourceUrl);
      const fallbackKnownEntry =
        source.v1InstallLocation && source.v1LastUpdated
          ? {
              source: {
                source: source.v1SourceType ?? 'github',
                repo: source.sourceUrl,
              },
              installLocation: source.v1InstallLocation,
              lastUpdated: source.v1LastUpdated,
            }
          : null;
      return {
        ...source,
        knownEntry:
          refreshedKnownMatch?.entry ?? source.knownEntry ?? fallbackKnownEntry,
        codexListingStatus:
          checkedAt !== undefined &&
          options.codexListingStatuses &&
          CODEX_OFFICIAL_CATALOG_IDS.has(source.id) &&
          recheck.codexUntouched &&
          source.codexListedMarketplace !== undefined &&
          listing &&
          isAnswerableCodexOfficialListing(
            listing,
            source.codexListedMarketplace,
            source.id,
          )
            ? { checkedAt, statuses: options.codexListingStatuses }
            : undefined,
        claudeResult: recheck.claude,
        codexAddResult: recheck.codex,
      };
    },
  );
  const marketplaces = await assembleProviderRows(inputs, refreshedKnown);
  return mergeManagedMarketplaces(marketplaces, {
    catalog: cache,
    isCurrent: isCatalogCurrent,
  });
}

export async function loadMarketplaces(
  progress?: MarketplaceProgressReporter,
  neededForMessage?: readonly NeededPlugin[],
): Promise<IPCResult<PluginsCache>> {
  try {
    const result = await loadMarketplacesWithoutDefaults(
      progress,
      neededForMessage,
    );
    if (result.success && result.data) {
      await initializeCuratedPluginDefaults(result.data.marketplaces);
      await assertCatalogHealthAsync();
    }
    return result;
  } catch (error) {
    return { success: false, error: errorMessage(error) };
  }
}

interface NeededPlugin {
  readonly marketplaceId: string;
  readonly pluginName: string;
}

async function defaultPluginsBeforeFirstRefresh(
  needed: readonly NeededPlugin[],
): Promise<IPCResult<PluginsCache> | undefined> {
  if (
    !needed.every(({ marketplaceId }) =>
      isCuratedPluginMarketplaceId(marketplaceId),
    )
  )
    return undefined;
  const saved = await loadMarketplacesCacheOnly();
  if (!saved.success || !saved.data || saved.data.lastRefreshed !== '')
    return undefined;
  const marketplaces =
    saved.data.marketplaces.length > 0
      ? saved.data.marketplaces
      : await savedOrDefaultMarketplaces();
  const listed = new Set(
    marketplaces
      .filter(({ id }) => isCuratedPluginMarketplaceId(id))
      .flatMap(({ plugins }) => plugins.map(({ name }) => name.toLowerCase())),
  );
  if (!needed.every(({ pluginName }) => listed.has(pluginName.toLowerCase())))
    return undefined;
  startFirstRefresh();
  return { success: true, data: { ...saved.data, marketplaces } };
}

let firstRefreshStarted = false;

function startFirstRefresh(): void {
  if (firstRefreshStarted) return;
  firstRefreshStarted = true;
  const failed = (reason: string): void => {
    process.stderr.write(
      `[plugins] The first marketplace refresh failed: ${reason}\n`,
    );
  };
  trackDetachedWork(() =>
    providerRevalidation.run(false, () =>
      enqueueDetachedPluginMutation(() => loadMarketplaces())
        .then((result) => {
          if (!result.success) failed(result.error ?? 'Unknown error');
        })
        .catch((error: unknown) => failed(errorMessage(error)))
        .finally(() => {
          firstRefreshStarted = false;
        }),
    ),
  );
}

export async function projectDaemonLoadedMarketplaces(
  cache: PluginsCache,
  isCatalogCurrent: () => boolean,
): Promise<IPCResult<PluginsCache>> {
  try {
    await assertCatalogHealthAsync();
    const filteredCachedMarketplaces = cache.marketplaces.filter(
      (marketplace) => !isLegacyCodexChatPluginMarketplace(marketplace),
    );
    const nextCache: PluginsCache = isE2eBuild()
      ? { ...cache, marketplaces: filteredCachedMarketplaces }
      : {
          ...cache,
          marketplaces: await mergeManagedMarketplaces(
            filteredCachedMarketplaces,
            { catalog: cache, isCurrent: isCatalogCurrent },
          ),
        };
    const result = await applyCodexCompatDisabledOverlay({
      success: true,
      data: nextCache,
    });
    if (result.success && result.data) {
      await initializeCuratedPluginDefaults(result.data.marketplaces);
      await assertCatalogHealthAsync();
    }
    return result;
  } catch (error) {
    return { success: false, error: errorMessage(error) };
  }
}

async function initializeCuratedPluginDefaults(
  marketplaces: MarketplaceInfo[],
): Promise<void> {
  try {
    await persistCuratedPluginDefaults(marketplaces);
  } catch (error) {
    process.stderr.write(
      `[plugins] Failed to initialize curated defaults: ${errorMessage(error)}\n`,
    );
  }
}

async function persistCuratedPluginDefaults(
  marketplaces: MarketplaceInfo[],
): Promise<void> {
  const names = marketplaces
    .filter((marketplace) => isCuratedPluginMarketplaceId(marketplace.id))
    .flatMap((marketplace) => marketplace.plugins.map((plugin) => plugin.name));
  if (names.length === 0) return;
  const current = await readPreferencesFile();
  const loadError = peekPreferencesLoadError();
  await assertCatalogHealthAsync();
  if (loadError) return;
  const initialized = new Set(current.initializedCuratedPluginDefaults ?? []);
  if (names.every((name) => initialized.has(name))) return;

  let changed = false;
  const preferences = await updatePreferencesFile((latest) => {
    changed = false;
    assertCatalogHealth();
    const seen = new Set(latest.initializedCuratedPluginDefaults ?? []);
    const additions = names.filter((name) => !seen.has(name));
    if (additions.length === 0) return {};
    if (latest.initializedCuratedPluginDefaults === undefined) {
      return { initializedCuratedPluginDefaults: Array.from(new Set(names)) };
    }
    changed = true;
    return {
      initializedCuratedPluginDefaults: Array.from(
        new Set([...Array.from(seen), ...additions]),
      ),
      globalPluginSelections: unionPluginSelections(
        latest.globalPluginSelections ?? {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [],
        },
        {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: additions.map((pluginName) => ({
            marketplaceId: CURATED_PLUGIN_MARKETPLACE_ID,
            pluginName,
          })),
        },
      ),
    };
  });
  if (changed) {
    bumpGlobalPluginDefaultsRevision();
    broadcastPreferencesSynced(preferences, projectPreferencesForRuntime);
  }
}

async function readRefreshedMarketplaces(): Promise<
  IPCResult<PluginsCache> | undefined
> {
  const isCatalogCurrent = pluginCatalogReadValidator();
  const cache = await readCurrentPluginCatalog();
  if (!cache || cache.lastRefreshed === '') return undefined;
  const filteredCachedMarketplaces = cache.marketplaces.filter(
    (marketplace) => !isLegacyCodexChatPluginMarketplace(marketplace),
  );
  if (isE2eBuild()) {
    return applyCodexCompatDisabledOverlay({
      success: true,
      data: { ...cache, marketplaces: filteredCachedMarketplaces },
    });
  }
  const marketplaces = await mergeManagedMarketplaces(
    filteredCachedMarketplaces,
    { catalog: cache, isCurrent: isCatalogCurrent },
  );
  return applyCodexCompatDisabledOverlay({
    success: true,
    data: { ...cache, marketplaces },
  });
}

async function loadMarketplacesWithoutDefaults(
  progress?: MarketplaceProgressReporter,
  neededForMessage?: readonly NeededPlugin[],
): Promise<IPCResult<PluginsCache>> {
  try {
    const ready =
      (await readRefreshedMarketplaces()) ??
      (neededForMessage &&
        (await defaultPluginsBeforeFirstRefresh(neededForMessage)));
    if (ready) return ready;
    reportMarketplaceProgress(progress, 'load', {
      status: 'running',
      currentStep: 1,
      totalSteps: 1,
      message: 'Preparing marketplace cache...',
    });
    return await refreshMarketplaces(progress, {
      providerUpdates: 'always',
      onlyFirst: true,
    });
  } catch (error) {
    return { success: false, error: errorMessage(error) };
  }
}

export async function loadMarketplacesForPresentation(
  progress?: MarketplaceProgressReporter,
  cacheOnly = false,
): Promise<IPCResult<PluginsCache>> {
  const [health, index] = await Promise.all([
    readPluginCatalogHealthState(),
    readPluginIndexHealthAsync(),
  ]);
  if (
    (health.state === 'valid' || health.state === 'absent') &&
    (index.state === 'valid' || index.state === 'absent')
  ) {
    return cacheOnly ? loadMarketplacesCacheOnly() : loadMarketplaces(progress);
  }
  const fallback = await readPluginCatalogHealthAsync();
  return {
    success: true,
    data:
      fallback.state === 'legacy'
        ? migrateLegacyCacheForFastLoad(fallback.data)
        : fallback.state === 'valid'
          ? fallback.data
          : { version: 2, lastRefreshed: '', marketplaces: [] },
  };
}

export async function savedOrDefaultMarketplaces(): Promise<MarketplaceInfo[]> {
  const saved = await readCurrentPluginCatalog();
  if (saved) return saved.marketplaces;
  const marketplace = await readCuratedMarketplaceFiles(
    curatedMarketplaceScanDeps,
  );
  return marketplace ? [marketplace] : [];
}

export async function loadMarketplacesCacheOnly(): Promise<
  IPCResult<PluginsCache>
> {
  try {
    const isCatalogCurrent = pluginCatalogReadValidator();
    const cache = await readCurrentPluginCatalog();
    if (cache) {
      const saved = cache.marketplaces.filter(
        (marketplace) => !isLegacyCodexChatPluginMarketplace(marketplace),
      );
      const builtInLeftOut =
        !isE2eBuild() &&
        cache.lastRefreshed !== '' &&
        !saved.some(({ id }) => id === BUILTIN_PLUGIN_MARKETPLACE_ID);
      return await applyCodexCompatDisabledOverlay({
        success: true,
        data: {
          ...cache,
          marketplaces: builtInLeftOut
            ? await mergeBuiltInMarketplace(saved, {
                catalog: cache,
                isCurrent: isCatalogCurrent,
              })
            : saved,
        },
      });
    }
    return {
      success: true,
      data: {
        version: 2,
        lastRefreshed: '',
        marketplaces: [],
      },
    };
  } catch (error) {
    return { success: false, error: errorMessage(error) };
  }
}

async function refreshInstalledPluginCatalogUnlocked(
  marketplaceId: string,
): Promise<void> {
  const cached = readCache();
  if (cached?.version !== 2 || !cached.lastRefreshed) return;
  invalidateManagedMarketplaceScanCache(marketplaceId);
  const { value: refreshed, observation } = await withPluginCatalogScan(() =>
    loadMarketplacesWithoutDefaults(),
  );
  if (!refreshed.success || !refreshed.data)
    throw new Error('Installed plugin catalog could not be refreshed.');
  const marketplace = refreshed.data.marketplaces.find(
    (row) => row.id === marketplaceId,
  );
  if (!marketplace) return;
  await withCacheLock(async () => {
    assertPluginCatalogObservation(observation);
    const latest = readCache();
    if (latest?.version !== 2) return;
    await writeCache(
      {
        ...latest,
        marketplaces: latest.marketplaces.map((row) =>
          row.id === marketplaceId ? marketplace : row,
        ),
      },
      false,
      false,
      observation,
    );
  });
}

export interface RefreshMarketplacesOptions {
  providerUpdates?: 'always' | 'if-stale';
  includeCodexOfficialStatus?: boolean;
  onlyFirst?: boolean;
}

async function shouldRunProviderUpdates(
  options: RefreshMarketplacesOptions | undefined,
): Promise<boolean> {
  if ((options?.providerUpdates ?? 'if-stale') === 'always') {
    return true;
  }
  const cache = await readCacheAsync();
  const lastProviderRefreshAt =
    cache?.version === 2 ? cache.lastProviderRefreshAt : undefined;
  const lastAt = lastProviderRefreshAt
    ? Date.parse(lastProviderRefreshAt)
    : Number.NaN;
  return (
    !Number.isFinite(lastAt) ||
    Date.now() - lastAt > MARKETPLACE_PROVIDER_REFRESH_TTL_MS
  );
}

async function nudgeManagedProviderMarketplace(
  marketplaceName: string,
  label: string,
): Promise<void> {
  const managedRoot = managedMarketplaceTargets().find(
    (target) => target.marketplaceName === marketplaceName,
  )?.root;
  if (
    managedRoot !== undefined &&
    claudeRegisteredMarketplaceRoot(
      await readKnownMarketplacesForDiscovery(),
      marketplaceName,
    ) === managedRoot
  ) {
    const updated = await updateClaudeMarketplace(marketplaceName, managedRoot);
    if (!updated.accepted) {
      process.stderr.write(
        `[plugins] Failed to refresh the ${label} Claude marketplace: ${
          updated.error ?? 'unknown error'
        }\n`,
      );
    }
    if (
      updated.accepted &&
      marketplaceName === getCuratedPluginMarketplaceName()
    ) {
      await refreshLegacyCuratedClaudeCopies();
      invalidateCuratedMarketplaceScanCache();
    }
  }
}

async function nudgeManagedProviderMarketplaces(options: {
  skipCurated: boolean;
}): Promise<void> {
  const targets: Array<{ name: string; label: string }> = [
    { name: getBuiltInProviderMarketplaceName(), label: 'built-in' },
    ...(options.skipCurated
      ? []
      : [{ name: getCuratedPluginMarketplaceName(), label: 'curated' }]),
  ];
  for (const target of targets) {
    try {
      await nudgeManagedProviderMarketplace(target.name, target.label);
    } catch (error) {
      process.stderr.write(
        `[plugins] Failed to refresh the ${target.label} marketplace: ${errorMessage(
          error,
        )}\n`,
      );
    }
  }
}

export async function syncCuratedPluginsForRefresh(options?: {
  force?: boolean;
  providerNudge?: 'await' | 'background';
}): Promise<CuratedPluginSyncResult | null> {
  try {
    return await runSerializedPluginMutation(() =>
      withMarketplaceRefreshLock(() =>
        syncCuratedPluginsForRefreshUnlocked(options),
      ),
    );
  } catch (error) {
    process.stderr.write(
      `[plugins] Curated plugin sync failed: ${errorMessage(error)}\n`,
    );
    return null;
  }
}

async function syncCuratedPluginsForRefreshUnlocked(options?: {
  force?: boolean;
  providerNudge?: 'await' | 'background';
}): Promise<CuratedPluginSyncResult | null> {
  try {
    await assertCatalogHealthAsync();
    const result = await withPluginEffects(() => syncCuratedPlugins(options));
    await assertCatalogHealthAsync();
    if (result.status === 'synced') invalidateCuratedMarketplaceScanCache();
    if (result.status !== 'skipped') {
      const marketplace = await scanCuratedMarketplace(
        curatedMarketplaceScanDeps,
      );
      if (marketplace) await initializeCuratedPluginDefaults([marketplace]);
    }
    if (result.status !== 'skipped') {
      const refreshed = await withPluginEffects(() =>
        refreshCuratedCodexPlugins(
          getCuratedPluginMarketplaceName(),
          getCuratedPluginsMarketplaceDir(),
        ),
      ).catch((error) => {
        process.stderr.write(
          `[plugins] Curated Codex refresh deferred: ${errorMessage(error)}\n`,
        );
      });
      if (refreshed) {
        invalidateCuratedMarketplaceScanCache();
        await persistCuratedMarketplaceAfterSync();
      }
    }
    if (result.status !== 'synced') return result;
    await persistCuratedMarketplaceAfterSync();
    const nudgeProvider = async (): Promise<void> => {
      await nudgeManagedProviderMarketplace(
        getCuratedPluginMarketplaceName(),
        'curated',
      );
      invalidateCuratedMarketplaceScanCache();
      await persistCuratedMarketplaceAfterSync();
    };
    if (options?.providerNudge === 'background') {
      trackDetachedWork(() =>
        providerRevalidation.run(false, () =>
          enqueueDetachedPluginMutation(() =>
            withMarketplaceRefreshLock(nudgeProvider),
          ).catch((error) => {
            process.stderr.write(
              `[plugins] Failed to refresh the curated marketplace: ${errorMessage(error)}\n`,
            );
          }),
        ),
      );
    } else {
      await nudgeProvider();
    }
    return result;
  } catch (error) {
    process.stderr.write(
      `[plugins] Curated plugin sync failed: ${errorMessage(error)}\n`,
    );
    return null;
  }
}

export async function refreshMarketplaces(
  progress?: MarketplaceProgressReporter,
  options?: RefreshMarketplacesOptions,
): Promise<IPCResult<PluginsCache>> {
  try {
    return await runSerializedPluginMutation(() =>
      withMarketplaceRefreshLock(() =>
        providerRevalidation.run(true, () => {
          const evidence = openPluginCopySweepEvidence({
            marketplaceName: getCuratedPluginMarketplaceName(),
            manifestPath: curatedCodexManifestPath(),
          });
          return pluginCopyProviderEvidence.run(evidence, async () => {
            try {
              assertCatalogHealth({ allowLegacy: true });
              const refreshed = options?.onlyFirst
                ? await readRefreshedMarketplaces()
                : undefined;
              return (
                refreshed ??
                (await refreshMarketplacesUnlocked(progress, options))
              );
            } finally {
              evidence.closed = true;
            }
          });
        }),
      ),
    );
  } catch (error) {
    reportMarketplaceProgress(progress, 'refresh', {
      status: 'error',
      message: errorMessage(error),
    });
    return { success: false, error: errorMessage(error) };
  }
}

async function refreshMarketplacesUnlocked(
  progress?: MarketplaceProgressReporter,
  options?: RefreshMarketplacesOptions,
): Promise<IPCResult<PluginsCache>> {
  try {
    reportMarketplaceProgress(progress, 'refresh', {
      status: 'running',
      currentStep: 1,
      totalSteps: 1,
      message: 'Checking installed marketplaces...',
    });
    assertCatalogHealth({ allowLegacy: true });
    await Promise.all([
      readPluginCatalogHealthAsync(),
      readPluginIndexHealthAsync(),
      readClaudeMarketplaceRegistryEvidence(getKnownMarketplacesPath()),
      readPluginCopyProviderFile(getClaudeInstalledPluginsPath()),
    ]);
    const providerUpdates = await shouldRunProviderUpdates(options);
    const curatedSync = await syncCuratedPluginsForRefreshUnlocked();
    if (providerUpdates) {
      await nudgeManagedProviderMarketplaces({
        skipCurated: curatedSync?.status === 'synced',
      });
    }
    const codexListingStatuses = options?.includeCodexOfficialStatus
      ? new Map<PluginProviderFacet, CodexListingStatus>()
      : undefined;
    const { value: marketplaces, observation } = await withPluginCatalogScan(
      () =>
        buildMarketplaces(progress, { providerUpdates, codexListingStatuses }),
    );
    const result = await withCacheLock<IPCResult<PluginsCache>>(async () => {
      const previousCache = await readCacheAsync();
      const externalMarketplaces = marketplaces.filter(
        (marketplace) =>
          marketplace.id !== BUILTIN_PLUGIN_MARKETPLACE_ID &&
          !isCuratedPluginMarketplaceId(marketplace.id),
      );
      if (
        previousCache?.version === 1 &&
        previousCache.marketplaces.some(
          (marketplace) =>
            marketplace.id !== BUILTIN_PLUGIN_MARKETPLACE_ID &&
            !isCuratedPluginMarketplaceId(marketplace.id) &&
            !isLegacyCodexChatPluginMarketplace(marketplace),
        ) &&
        externalMarketplaces.length > 0 &&
        externalMarketplaces.every(
          (marketplace) => marketplace.validProviders.length === 0,
        )
      ) {
        return {
          success: false,
          error:
            'Unable to migrate the version 1 plugin cache because provider revalidation failed for every marketplace.',
        };
      }
      const mergedMarketplaces = mergePreservedCacheState(
        marketplaces,
        previousCache,
      );
      const cache: PluginsCache = {
        version: 2,
        lastRefreshed: nowIso(),
        ...(providerUpdates ? { lastProviderRefreshAt: nowIso() } : {}),
        marketplaces: mergedMarketplaces,
      };
      const committed = await writeCache(
        cache,
        true,
        providerUpdates,
        observation,
      );
      if (codexListingStatuses?.size) {
        const statuses = new Map(
          marketplaces
            .filter(({ id }) => CODEX_OFFICIAL_CATALOG_IDS.has(id))
            .map((official) => [
              official.id,
              new Map(
                official.plugins.map((plugin) => [
                  plugin.name,
                  !plugin.facets.claude && plugin.facets.codex
                    ? codexListingStatuses.get(plugin.facets.codex)
                    : undefined,
                ]),
              ),
            ]),
        );
        committed.marketplaces = committed.marketplaces.map((marketplace) =>
          CODEX_OFFICIAL_CATALOG_IDS.has(marketplace.id)
            ? {
                ...marketplace,
                plugins: marketplace.plugins.map((plugin) => {
                  const status = statuses.get(marketplace.id)?.get(plugin.name);
                  return status
                    ? { ...plugin, globalInstallStatus: status }
                    : plugin;
                }),
              }
            : marketplace,
        );
      }
      return { success: true, data: committed };
    });
    if (!result.success) {
      return result;
    }
    if (admitsPluginCopySweep()) await sweepRetiredPluginCopies();
    reportMarketplaceProgress(progress, 'refresh', {
      status: 'complete',
      currentStep: 1,
      totalSteps: 1,
      message: 'Marketplace refresh complete.',
    });
    return await applyCodexCompatDisabledOverlay(result);
  } catch (error) {
    reportMarketplaceProgress(progress, 'refresh', {
      status: 'error',
      message: errorMessage(error),
    });
    return { success: false, error: errorMessage(error) };
  }
}

async function addClaudeMarketplace(
  repo: string,
): Promise<{ accepted: boolean; error?: string }> {
  try {
    await execPluginCli(
      getBundledClaudeBinaryPath(),
      ['plugin', 'marketplace', 'add', repo],
      {
        ...getEnhancedEnv({ environment: { runtime: 'canopy' } }),
        ...(await marketplaceFetchEnvironment(repo)),
      },
    );
    return { accepted: true };
  } catch (error) {
    const message = errorMessage(error);
    if (/already (added|exists|installed|registered)/i.test(message)) {
      return { accepted: true, error: message };
    }
    return { accepted: false, error: message };
  }
}

async function updateClaudeMarketplace(
  name: string,
  sourceUrl: string | undefined,
): Promise<{ accepted: boolean; error?: string }> {
  try {
    await execPluginCli(
      getBundledClaudeBinaryPath(),
      ['plugin', 'marketplace', 'update', name],
      {
        ...getEnhancedEnv({ environment: { runtime: 'canopy' } }),
        ...(await marketplaceFetchEnvironment(sourceUrl)),
      },
    );
    return { accepted: true };
  } catch (error) {
    return { accepted: false, error: errorMessage(error) };
  }
}

async function removeClaudeMarketplace(
  name: string,
): Promise<{ removed: boolean; alreadyAbsent: boolean; error?: string }> {
  try {
    await execPluginCli(
      getBundledClaudeBinaryPath(),
      ['plugin', 'marketplace', 'remove', name],
      getEnhancedEnv({ environment: { runtime: 'canopy' } }),
    );
    return { removed: true, alreadyAbsent: false };
  } catch (error) {
    const message = errorMessage(error);
    if (/not found|not installed|unknown marketplace/i.test(message)) {
      return { removed: false, alreadyAbsent: true };
    }
    return { removed: false, alreadyAbsent: false, error: message };
  }
}

export async function addMarketplace(
  ...args: Parameters<typeof addMarketplaceUnlocked>
): ReturnType<typeof addMarketplaceUnlocked> {
  try {
    assertCatalogHealth();
    const result = await runSerializedPluginMutation(() =>
      withMarketplaceRefreshLock(() => addMarketplaceUnlocked(...args)),
    );
    assertCatalogHealth();
    return result;
  } catch (error) {
    return {
      success: false,
      error: errorMessage(error),
      ...reportInstallFailure(error, 'plugin.marketplace.add'),
    };
  }
}

async function addMarketplaceUnlocked(
  repo: string,
  progress?: MarketplaceProgressReporter,
): Promise<IPCResultWithAppError<MarketplaceRegistrationResult>> {
  const id = normalizeMarketplaceId(repo);
  const sourceUrl = normalizeMarketplaceSourceUrl(repo);
  reportMarketplaceProgress(progress, 'add', {
    status: 'running',
    currentStep: 1,
    totalSteps: 3,
    marketplaceId: id,
    repo: sourceUrl,
    message: 'Registering marketplace with Claude and Codex...',
  });
  const [claudeAdd, codexAdd] = await settleAll([
    addClaudeMarketplace(repo),
    addCodexMarketplaceRefreshing(repo),
  ]);

  reportMarketplaceProgress(progress, 'add', {
    status: 'running',
    currentStep: 2,
    totalSteps: 3,
    marketplaceId: id,
    repo: sourceUrl,
    message: 'Scanning detected plugins...',
  });
  const known = await readKnownMarketplacesForDiscovery();
  const knownMatch = findKnownMarketplaceBySource(known, sourceUrl);
  const { value: marketplace, observation } = await withPluginCatalogScan(() =>
    scanProviderRow(
      {
        id: knownMatch?.id ?? id,
        sourceUrl,
        knownEntry: knownMatch?.entry ?? null,
        claudeResult: claudeAdd,
        codexAddResult: codexAdd,
      },
      known,
    ),
  );

  if (marketplace.validProviders.length === 0) {
    reportMarketplaceProgress(progress, 'add', {
      status: 'error',
      currentStep: 2,
      totalSteps: 3,
      marketplaceId: id,
      repo: sourceUrl,
      message: 'No Claude or Codex plugins were detected.',
    });
    return {
      success: false,
      error: `No Claude or Codex plugins were detected in that repository. Claude: ${providerSummary(
        marketplace.providerStatus.claude,
      )}. Codex: ${providerSummary(marketplace.providerStatus.codex)}.`,
    };
  }

  reportMarketplaceProgress(progress, 'add', {
    status: 'running',
    currentStep: 3,
    totalSteps: 3,
    marketplaceId: marketplace.id,
    repo: sourceUrl,
    message: 'Saving marketplace...',
  });
  const committedMarketplace = await withCacheLock(async () => {
    const cache = readCache();
    const marketplaces =
      cache?.version === 2
        ? cache.marketplaces.filter((entry) => entry.id !== marketplace.id)
        : [];
    marketplaces.push(marketplace);
    const nextCache: PluginsCache = {
      version: 2,
      lastRefreshed: nowIso(),
      marketplaces,
    };
    const committed = await writeCache(nextCache, false, false, observation);
    return (
      committed.marketplaces.find((entry) => entry.id === marketplace.id) ??
      marketplace
    );
  });
  reportMarketplaceProgress(progress, 'add', {
    status: 'complete',
    currentStep: 3,
    totalSteps: 3,
    marketplaceId: marketplace.id,
    repo: sourceUrl,
    message: 'Marketplace added.',
  });
  return {
    success: true,
    data: {
      marketplace: committedMarketplace,
      providerOutcomes: committedMarketplace.providerStatus,
    },
  };
}

async function updateMarketplaceUnlocked(
  id: string,
  progress?: MarketplaceProgressReporter,
): Promise<IPCResultWithAppError<MarketplaceInfo>> {
  try {
    assertCatalogHealth();
    const protectedRefusal = protectedPluginMarketplaceRefusal(
      id,
      'update',
      BRAND.displayName,
    );
    if (protectedRefusal !== undefined) {
      return { success: false, error: protectedRefusal };
    }
    if (id === BUILTIN_PLUGIN_MARKETPLACE_ID) {
      const { value: marketplace, observation } = await withPluginCatalogScan(
        scanBuiltInMarketplace,
      );
      if (!marketplace) {
        return {
          success: false,
          error: 'Built-in marketplace resources were not found.',
        };
      }
      const committedMarketplace = await withCacheLock(async () => {
        const latestCache = readCache();
        const marketplaces =
          latestCache?.version === 2
            ? latestCache.marketplaces.filter((entry) => entry.id !== id)
            : [];
        marketplaces.push(marketplace);
        const committed = await writeCache(
          {
            version: 2,
            lastRefreshed: nowIso(),
            marketplaces,
          },
          false,
          false,
          observation,
        );
        return (
          committed.marketplaces.find((entry) => entry.id === id) ?? marketplace
        );
      });
      return { success: true, data: committedMarketplace };
    }
    reportMarketplaceProgress(progress, 'update', {
      status: 'running',
      currentStep: 1,
      totalSteps: 3,
      marketplaceId: id,
      message: 'Checking marketplace providers...',
    });
    const cache = readCache();
    const existing =
      cache?.version === 2
        ? (cache.marketplaces.find((marketplace) => marketplace.id === id) ??
          null)
        : null;
    const known = await readKnownMarketplacesForDiscovery();
    const knownMatch =
      (existing
        ? findKnownMarketplaceBySource(known, existing.sourceUrl)
        : null) ?? (known[id] ? { id, entry: known[id] } : null);
    if (!existing && !knownMatch) {
      return { success: false, error: 'Marketplace not found.' };
    }
    const sourceUrl =
      existing?.sourceUrl || knownMarketplaceSourceUrl(knownMatch?.entry) || id;
    const claudeRegistered = !!knownMatch;
    const codexStructurallyDeregistered =
      !!existing?.providerStatus.codex.structurallyInvalidAtRevision;
    const codexRegistered =
      existing?.providerStatus.codex.accepted === true ||
      !!existing?.providerStatus.codex.marketplaceName;
    const codexName =
      existing?.providerStatus.codex.marketplaceName ?? existing?.name ?? id;
    const codexUpgradeable = isGitBackedCodexMarketplaceSource({
      sourceType: existing?.sourceType,
      sourceUrl,
    });
    const codexScanOnly = existing
      ? isPersistedCodexScanOnlyMarketplace(existing)
      : false;
    const alreadySatisfiedCodexResult: CodexMarketplaceOperationResult = {
      accepted: true,
      marketplaceName: codexName,
      installedRoot: existing?.providerStatus.codex.installLocation,
      alreadySatisfied: true,
    };

    reportMarketplaceProgress(progress, 'update', {
      status: 'running',
      currentStep: 2,
      totalSteps: 3,
      marketplaceId: id,
      repo: sourceUrl,
      message: 'Refreshing Claude and Codex registrations...',
    });
    const [claudeUpdate, codexUpdate] = await settleAll([
      claudeRegistered
        ? updateClaudeMarketplace(
            knownMatch?.id ??
              existing?.providerStatus.claude.marketplaceName ??
              id,
            sourceUrl,
          )
        : codexScanOnly
          ? Promise.resolve({
              accepted: false,
              error: 'Marketplace is available only through Codex.',
            })
          : addClaudeMarketplace(sourceUrl),
      codexStructurallyDeregistered
        ? addCodexMarketplaceRefreshing(sourceUrl)
        : codexRegistered
          ? codexUpgradeable
            ? upgradeCodexMarketplace(codexName, sourceUrl)
            : Promise.resolve(alreadySatisfiedCodexResult)
          : codexScanOnly
            ? Promise.resolve(alreadySatisfiedCodexResult)
            : addCodexMarketplaceRefreshing(sourceUrl),
    ]);
    const refreshedKnown = await readKnownMarketplacesForDiscovery();
    const refreshedKnownMatch = findKnownMarketplaceBySource(
      refreshedKnown,
      sourceUrl,
    );

    const codexRetryTestedRevision = codexStructurallyDeregistered
      ? ((await readCodexMarketplaceInstallMetadata(codexName))?.revision ??
        (codexUpdate.installedRoot
          ? await getHeadCommitSha(codexUpdate.installedRoot)
          : null) ??
        (knownMatch?.entry?.installLocation
          ? await getHeadCommitSha(knownMatch.entry.installLocation)
          : null) ??
        (codexUpgradeable ? await getRemoteHeadCommitSha(sourceUrl) : null))
      : null;

    const codexUpdateWithStructuralState = codexStructurallyDeregistered
      ? {
          ...codexUpdate,
          structuralRevisionFallback:
            existing?.providerStatus.codex.structurallyInvalidAtRevision,
          ...(codexRetryTestedRevision
            ? { structuralFailureRevision: codexRetryTestedRevision }
            : {}),
          ...(!codexUpdate.accepted &&
          !isStructuralCodexMarketplaceFailure(codexUpdate.error)
            ? {
                structurallyInvalidAtRevision:
                  existing?.providerStatus.codex.structurallyInvalidAtRevision,
              }
            : {}),
        }
      : codexUpdate;
    const { value: marketplace, observation } = await withPluginCatalogScan(
      () =>
        scanProviderRow(
          {
            id,
            sourceUrl,
            sourceType: existing?.sourceType,
            knownEntry: refreshedKnownMatch?.entry ?? knownMatch?.entry ?? null,
            codexMarketplaceName:
              existing?.providerStatus.codex.marketplaceName ?? existing?.name,
            codexInstalledRoot: existing?.providerStatus.codex.installLocation,
            claudeResult: claudeUpdate,
            codexAddResult: codexUpdateWithStructuralState,
          },
          refreshedKnown,
        ),
    );
    reportMarketplaceProgress(progress, 'update', {
      status: 'running',
      currentStep: 3,
      totalSteps: 3,
      marketplaceId: id,
      repo: sourceUrl,
      message: 'Saving refreshed marketplace...',
    });
    let savedMarketplace = marketplace;
    await withCacheLock(async () => {
      const latestCache = readCache();
      const marketplaces =
        latestCache?.version === 2
          ? latestCache.marketplaces.filter((entry) => entry.id !== id)
          : [];
      savedMarketplace =
        mergePreservedCacheState([marketplace], latestCache)[0] ?? marketplace;
      marketplaces.push(savedMarketplace);
      const committed = await writeCache(
        {
          version: 2,
          lastRefreshed: nowIso(),
          marketplaces,
        },
        false,
        false,
        observation,
      );
      savedMarketplace =
        committed.marketplaces.find((entry) => entry.id === id) ??
        savedMarketplace;
    });
    reportMarketplaceProgress(progress, 'update', {
      status: 'complete',
      currentStep: 3,
      totalSteps: 3,
      marketplaceId: id,
      repo: sourceUrl,
      message: 'Marketplace refresh complete.',
    });
    return { success: true, data: savedMarketplace };
  } catch (error) {
    reportMarketplaceProgress(progress, 'update', {
      status: 'error',
      marketplaceId: id,
      message: errorMessage(error),
    });
    return {
      success: false,
      error: errorMessage(error),
      ...reportInstallFailure(error, 'plugin.marketplace.update'),
    };
  }
}

export async function updateMarketplace(
  id: string,
  progress?: MarketplaceProgressReporter,
): Promise<IPCResultWithAppError<MarketplaceInfo>> {
  try {
    const result = await runSerializedPluginMutation(async () => {
      const before = await readClaudeEntryIdentities().catch(() => undefined);
      return withMarketplaceRefreshLock(() =>
        updateMarketplaceUnlocked(id, progress),
      ).finally(async () => {
        const after = await readClaudeEntryIdentities().catch(() => undefined);
        for (const entry of [
          ...(before?.entries ?? []),
          ...(after?.entries ?? []),
        ])
          if (entry.marketplaceId === id)
            notePluginUserMutation(id, entry.entryName);
      });
    });
    assertCatalogHealth();
    return result;
  } catch (error) {
    reportMarketplaceProgress(progress, 'update', {
      status: 'error',
      marketplaceId: id,
      message: errorMessage(error),
    });
    return {
      success: false,
      error: errorMessage(error),
      ...reportInstallFailure(error, 'plugin.marketplace.update'),
    };
  }
}

function recomputeMarketplaceFromFacets(
  marketplace: MarketplaceInfo,
  claudeFacets: PluginProviderFacet[],
  codexFacets: PluginProviderFacet[],
): MarketplaceInfo {
  const plugins = mergeProviderPluginFacets({
    marketplaceId: marketplace.id,
    claudePlugins: claudeFacets,
    codexPlugins: codexFacets,
  });
  const claudeStatus = providerStatus('claude', {
    ...marketplace.providerStatus.claude,
    accepted: claudeFacets.length > 0,
    pluginCount: claudeFacets.length,
    marketplacePath:
      claudeFacets.length > 0
        ? marketplace.providerStatus.claude.marketplacePath
        : undefined,
    installLocation:
      claudeFacets.length > 0
        ? marketplace.providerStatus.claude.installLocation
        : undefined,
    error:
      claudeFacets.length > 0
        ? undefined
        : marketplace.providerStatus.claude.error,
  });
  const codexStatus = providerStatus('codex', {
    ...marketplace.providerStatus.codex,
    accepted: codexFacets.length > 0,
    pluginCount: codexFacets.length,
    marketplacePath:
      codexFacets.length > 0
        ? marketplace.providerStatus.codex.marketplacePath
        : undefined,
    installLocation:
      codexFacets.length > 0
        ? marketplace.providerStatus.codex.installLocation
        : undefined,
    error:
      codexFacets.length > 0
        ? undefined
        : marketplace.providerStatus.codex.error,
  });
  const installLocation =
    claudeStatus.installLocation ??
    codexStatus.installLocation ??
    (plugins.length > 0 ? marketplace.installLocation : '');
  return {
    ...marketplace,
    installLocation,
    plugins,
    pluginCount: plugins.length,
    providerStatus: {
      claude: claudeStatus,
      codex: codexStatus,
    },
    validProviders: [
      ...(claudeStatus.state === 'valid' ? (['claude'] as const) : []),
      ...(codexStatus.state === 'valid' ? (['codex'] as const) : []),
    ],
  };
}

function legacyPluginToInfo(
  marketplace: MarketplaceInfoV1,
  plugin: PluginInfoV1,
): PluginInfo {
  const pluginRoot =
    plugin.cachePath ??
    (plugin.sourcePath
      ? path.resolve(marketplace.installLocation, plugin.sourcePath)
      : marketplace.installLocation);
  const externalSource = plugin.externalSource
    ? {
        source: 'github',
        url: plugin.externalSource.url,
        sha: plugin.externalSource.sha,
      }
    : undefined;
  const facet: PluginProviderFacet = {
    provider: 'claude',
    mode: 'native',
    name: plugin.name,
    description: plugin.description,
    version: plugin.version,
    author: plugin.author,
    category: plugin.category,
    homepage: plugin.homepage,
    installLocation: pluginRoot,
    sourcePath: plugin.cachePath ? '' : plugin.sourcePath,
    marketplacePath: path.join(
      marketplace.installLocation,
      '.claude-plugin',
      'marketplace.json',
    ),
    externalSource,
    cachePath: plugin.cachePath ?? undefined,
    cachedAt: plugin.cachedAt ?? undefined,
    details: plugin.details,
  };
  return {
    name: plugin.name,
    description: plugin.description,
    version: plugin.version,
    author: plugin.author,
    category: plugin.category,
    homepage: plugin.homepage,
    sourcePath: plugin.sourcePath,
    marketplaceId: plugin.marketplaceId,
    details: plugin.details,
    externalSource,
    cachePath: plugin.cachePath ?? undefined,
    cachedAt: plugin.cachedAt ?? undefined,
    providerSupport: {
      claude: 'native',
      codex: 'compat',
    },
    facets: {
      claude: facet,
    },
  };
}

function migrateLegacyCacheForFastLoad(cache: PluginsCacheV1): PluginsCache {
  return {
    version: 2,
    lastRefreshed: cache.lastRefreshed,
    marketplaces: cache.marketplaces.map((marketplace) => {
      const plugins = marketplace.plugins.map((plugin) =>
        legacyPluginToInfo(marketplace, plugin),
      );
      const claudeStatus = providerStatus('claude', {
        accepted: plugins.length > 0,
        pluginCount: plugins.length,
        lastCheckedAt: cache.lastRefreshed,
        marketplaceName: marketplace.name,
        marketplacePath: path.join(
          marketplace.installLocation,
          '.claude-plugin',
          'marketplace.json',
        ),
        installLocation: marketplace.installLocation,
        error:
          plugins.length > 0 ? undefined : 'No Claude plugins were detected.',
      });
      const codexStatus = providerStatus('codex', {
        accepted: false,
        pluginCount: 0,
        lastCheckedAt: cache.lastRefreshed,
        error:
          'Codex support has not been checked yet. Refresh the marketplace to check Codex.',
      });
      return {
        id: marketplace.id,
        name: marketplace.name,
        description: marketplace.description,
        sourceType: marketplace.sourceType,
        sourceUrl: marketplace.sourceUrl,
        installLocation: marketplace.installLocation,
        lastUpdated: marketplace.lastUpdated,
        pluginCount: plugins.length,
        plugins,
        providerStatus: {
          claude: claudeStatus,
          codex: codexStatus,
        },
        validProviders:
          claudeStatus.state === 'valid'
            ? (['claude'] as PluginProvider[])
            : [],
      };
    }),
  };
}

async function safeReadDir(
  target: string,
  onFailure: 'best-effort' | 'throw' = 'best-effort',
): Promise<fs.Dirent<string>[]> {
  try {
    return await fs.promises.readdir(target, {
      encoding: 'utf8',
      withFileTypes: true,
    });
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return [];
    if (onFailure === 'throw') throw error;
    process.stderr.write(
      '[plugins] Could not list saved selections for cleanup.\n',
    );
    return [];
  }
}

async function addWorkspaceChatHistoryMetaTargets(
  targets: Set<SelectionPruneTarget>,
  workspaceId: string,
): Promise<void> {
  for (const chatId of await listHistoryChatIds(workspaceId))
    targets.add({ workspaceId, chatId });
}

interface CanonicalChatScopePruneTarget {
  root: string;
  storageKey: string;
}

type SelectionPruneTarget =
  | string
  | { readonly workspaceId: string }
  | { readonly workspaceId: string; readonly chatId: string };

interface SelectionPruneTargets {
  files: SelectionPruneTarget[];
  chatScopes: CanonicalChatScopePruneTarget[];
}

async function addWorkspaceSelectionPruneTargets(
  targets: Set<SelectionPruneTarget>,
  chatScopes: CanonicalChatScopePruneTarget[],
  workspaceDiscovery: 'best-effort' | 'throw',
): Promise<void> {
  const workspacesRoot = path.join(getDataDir(), 'workspaces');
  const entries = await safeReadDir(workspacesRoot, workspaceDiscovery);
  await settleAll(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        const workspaceId = entry.name;
        targets.add({ workspaceId });
        const workspaceRoot = path.join(workspacesRoot, workspaceId);
        let scopeIds: string[] = [];
        try {
          scopeIds = await chatStorageScopeIds(workspaceRoot);
        } catch {}
        for (const scopeId of scopeIds) {
          chatScopes.push({ root: workspaceRoot, storageKey: scopeId });
        }
        const migrated = new Set(scopeIds.map((scopeId) => `${scopeId}.json`));
        const chatsDir = path.join(workspaceRoot, 'chats');
        for (const chatEntry of await safeReadDir(chatsDir)) {
          if (
            chatEntry.isFile() &&
            chatEntry.name.endsWith('.json') &&
            !migrated.has(chatEntry.name)
          ) {
            targets.add(path.join(chatsDir, chatEntry.name));
          }
        }
        try {
          await addWorkspaceChatHistoryMetaTargets(targets, workspaceId);
        } catch (error) {
          if (workspaceDiscovery === 'throw') throw error;
        }
      }),
  );
}

async function discoverStandaloneProjectIds(): Promise<Set<string>> {
  const ids = new Set<string>([DEFAULT_CHAT_PROJECT_ID]);
  try {
    const raw = await fs.promises.readFile(getChatProjectsFilePath(), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && Array.isArray(parsed.projects)) {
      for (const project of parsed.projects) {
        if (isRecord(project) && typeof project.id === 'string') {
          ids.add(project.id);
        }
      }
    }
  } catch {}

  const projectRootEntries = await safeReadDir(
    path.join(getDataDir(), 'standalone-chat', 'projects'),
  );
  for (const entry of projectRootEntries) {
    if (entry.isDirectory()) {
      ids.add(entry.name);
    }
  }
  return ids;
}

async function addStandaloneSelectionPruneTargets(
  targets: Set<SelectionPruneTarget>,
): Promise<void> {
  targets.add(getChatProjectsFilePath());
  const projectIds = await discoverStandaloneProjectIds();
  await settleAll(
    Array.from(projectIds).map(async (projectId) => {
      targets.add(getChatProjectProjectFilePath(projectId));
      targets.add(getChatProjectChatTabsFilePath(projectId));

      const historyEntries = await safeReadDir(
        getChatProjectHistoryDir(projectId),
      );
      for (const entry of historyEntries) {
        if (entry.isDirectory()) {
          targets.add(getChatProjectMetaFilePath(projectId, entry.name));
        }
      }
    }),
  );
}

async function collectSelectionPruneTargets(
  workspaceDiscovery: 'best-effort' | 'throw' = 'best-effort',
): Promise<SelectionPruneTargets> {
  const targets = new Set<SelectionPruneTarget>();
  const chatScopes: CanonicalChatScopePruneTarget[] = [];
  await settleAll([
    addWorkspaceSelectionPruneTargets(targets, chatScopes, workspaceDiscovery),
    addStandaloneSelectionPruneTargets(targets),
  ]);
  return { files: Array.from(targets), chatScopes };
}

async function pruneSelectionRefsInWorkspaceConfig(
  workspaceId: string,
  marketplaceId: string,
  fanOutRequestId: string | undefined,
): Promise<boolean> {
  try {
    await updateWorkspacePlugins({
      workspaceId,
      change: { kind: 'pruneMarketplace', marketplaceId },
      source: 'marketplace_removal',
      fanOutRequestId,
    });
    return true;
  } catch (error) {
    if (
      error instanceof WorkspacePluginsRefusedError &&
      error.reason === 'not-found'
    )
      return true;
    process.stderr.write(
      `[plugins] Could not remove marketplace ${marketplaceId} from project ${workspaceId}: ${errorMessage(error)}\n`,
    );
    return false;
  }
}

async function pruneLegacySelectionFile(
  file: string,
  prune: (value: unknown) => boolean,
  options?: {
    strictWorkspaceDiscovery: boolean;
    validateCurrent?: () => Promise<void>;
  },
): Promise<void> {
  let validating = false;
  try {
    const target = await fs.promises.realpath(file).catch((error: unknown) => {
      if (isErrnoException(error) && error.code === 'ENOENT') return null;
      throw error;
    });
    if (target === null) return;
    const original = await fs.promises.lstat(target, { bigint: true });
    if (!original.isFile()) throw new Error('Expected a selection file');
    const raw = await fs.promises.readFile(target);
    const value: unknown = JSON.parse(raw.toString('utf8'));
    if (!prune(value)) return;

    if (path.basename(path.dirname(file)) === 'chats')
      assertChatStorageWriteAllowed('electron_main');
    await fs.promises.access(target, fs.constants.W_OK);

    await runSerializedPluginMutation(async () => {
      await writeFileAtomically(target, `${JSON.stringify(value, null, 2)}\n`, {
        mode: Number(original.mode) & 0o777,
        durable: true,
        beforeInstall: async () => {
          validating = true;
          await options?.validateCurrent?.();
          validating = false;
          const current = await fs.promises.lstat(target, { bigint: true });
          if (
            !current.isFile() ||
            current.dev !== original.dev ||
            current.ino !== original.ino ||
            current.mode !== original.mode ||
            current.ctimeNs !== original.ctimeNs ||
            (await fs.promises.realpath(file)) !== target ||
            !(await fs.promises.readFile(target)).equals(raw)
          )
            throw new Error('Saved selections changed during cleanup');
        },
      });
    });
  } catch (error) {
    if (validating || options?.strictWorkspaceDiscovery) throw error;
    process.stderr.write('[plugins] Could not prune a saved selection file.\n');
  }
}

async function pruneSelectionRefsInFile(
  target: SelectionPruneTarget,
  marketplaceId: string,
  fanOutRequestId: string | undefined,
): Promise<boolean> {
  if (typeof target !== 'string') {
    if ('chatId' in target) {
      try {
        await pruneChatHistorySelectionsOnDaemon({
          ...target,
          removal: { kind: 'marketplace', marketplaceId },
        });
        return true;
      } catch (error) {
        process.stderr.write(
          `[plugins] Could not remove marketplace ${marketplaceId} from archived chat ${target.chatId} in project ${target.workspaceId}: ${errorMessage(error)}\n`,
        );
        return false;
      }
    }
    return pruneSelectionRefsInWorkspaceConfig(
      target.workspaceId,
      marketplaceId,
      fanOutRequestId,
    );
  }
  await pruneLegacySelectionFile(target, (value) =>
    pruneMarketplacePluginRefsFromValue(value, marketplaceId),
  );
  return true;
}

async function pruneSelectionRefsForMarketplace(
  marketplaceId: string,
  fanOutRequestId: string | undefined,
): Promise<boolean> {
  const targets = await collectSelectionPruneTargets();
  let complete = true;
  const failed = (place: string, error: unknown): void => {
    complete = false;
    process.stderr.write(
      `[plugins] Could not remove marketplace ${marketplaceId} from the ${place}: ${errorMessage(error)}\n`,
    );
  };
  try {
    await pruneMarketplaceRefsFromPreferences(marketplaceId);
  } catch (error) {
    failed('app preferences', error);
  }
  try {
    await prunePipelinePreferenceSelections(
      (entries) => pruneMarketplacePluginRefsFromValue(entries, marketplaceId),
      'electron_main',
    );
  } catch (error) {
    failed('workflow preferences', error);
  }
  for (const target of targets.files) {
    if (
      !(await pruneSelectionRefsInFile(target, marketplaceId, fanOutRequestId))
    )
      complete = false;
  }
  return complete;
}

async function pruneInstalledItemInWorkspaceConfig(
  workspaceId: string,
  ref: InstalledItemRef,
  validateCurrent?: () => Promise<void>,
): Promise<void> {
  try {
    await updateWorkspacePlugins({
      workspaceId,
      change: { kind: 'pruneInstalledItem', ref },
      source: 'marketplace_removal',
      validateCurrent,
    });
  } catch (error) {
    if (
      error instanceof WorkspacePluginsRefusedError &&
      error.reason === 'not-found'
    )
      return;
    throw error;
  }
}

export async function pruneSelectionRefsForInstalledItem(
  ref: InstalledItemRef,
  options: {
    strictWorkspaceDiscovery: boolean;
    validateCurrent?: () => Promise<void>;
  },
): Promise<void> {
  const targets = await collectSelectionPruneTargets(
    options.strictWorkspaceDiscovery ? 'throw' : 'best-effort',
  );
  await prunePipelinePreferenceSelections(
    (entries) => pruneInstalledItemRefs(entries, ref),
    'electron_main',
    options.validateCurrent,
  );
  for (const file of targets.files) {
    if (typeof file !== 'string') {
      if ('chatId' in file) {
        await options.validateCurrent?.();
        await pruneChatHistorySelectionsOnDaemon({
          ...file,
          removal: { kind: 'item', ref },
        });
        continue;
      }
      await pruneInstalledItemInWorkspaceConfig(
        file.workspaceId,
        ref,
        options.validateCurrent,
      );
      continue;
    }
    await pruneLegacySelectionFile(
      file,
      (value) => pruneInstalledItemRefs(value, ref),
      options,
    );
  }
  for (const scope of targets.chatScopes) {
    const index = await readChatStorageDiscoveryIndex(
      scope.root,
      scope.storageKey,
    );
    const stillUsed = index.tabs.some(
      (tab) =>
        typeof tab.id === 'string' &&
        pruneInstalledItemRefs(structuredClone(tab), ref),
    );
    if (stillUsed) throw chatStateConstructionRefusal();
  }
}

export function pruneSelectionRefsForRemovedMarketplace(
  marketplaceId: string,
  fanOutRequestId?: string,
): Promise<boolean> {
  const pruned = backgroundSelectionPruneQueue
    .then(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        }),
    )
    .then(() =>
      pruneSelectionRefsForMarketplace(marketplaceId, fanOutRequestId),
    )
    .catch((error: unknown) => {
      process.stderr.write(
        `[plugins] Failed to prune saved plugin selections for ${marketplaceId}: ${errorMessage(
          error,
        )}\n`,
      );
      return false;
    });
  backgroundSelectionPruneQueue = pruned.then(() => undefined);
  return pruned;
}

export function scheduleSelectionRefsPruneForMarketplace(
  marketplaceId: string,
  fanOutRequestId: string | undefined,
): void {
  void pruneSelectionRefsForRemovedMarketplace(marketplaceId, fanOutRequestId);
}

export function flushMarketplaceSelectionPruneForTests(): Promise<void> {
  return backgroundSelectionPruneQueue;
}

export async function removeMarketplace(
  ...args: Parameters<typeof removeMarketplaceUnlocked>
): ReturnType<typeof removeMarketplaceUnlocked> {
  try {
    assertCatalogHealth();
    const result = await runSerializedPluginMutation(() =>
      withMarketplaceRefreshLock(() => removeMarketplaceUnlocked(...args)),
    );
    assertCatalogHealth();
    return result;
  } catch (error) {
    return {
      success: false,
      error: errorMessage(error),
      ...reportInstallFailure(error, 'plugin.marketplace.remove'),
    };
  }
}

export interface CodexPinnableRow {
  readonly name: string;
  readonly providerStatus?: unknown;
}

export function codexMarketplaceName(marketplace: CodexPinnableRow): string {
  const status = marketplace.providerStatus;
  if (typeof status === 'object' && status !== null && 'codex' in status) {
    const codex = status.codex;
    if (
      typeof codex === 'object' &&
      codex !== null &&
      'marketplaceName' in codex &&
      typeof codex.marketplaceName === 'string'
    )
      return codex.marketplaceName;
  }
  return marketplace.name;
}

export async function codexPinnedMarketplaceNames(): Promise<
  ReadonlySet<string>
> {
  return new Set([
    ...(await sharedMarketplaceGuardNames({
      environment: process.env,
      dataDir: getDataDir,
    })),
    ...spawnedMarketplaceGuardNames(),
  ]);
}

function removesFromCodex(
  providers: readonly PluginProvider[] | undefined,
): boolean {
  return (
    providers === undefined ||
    providers.length === 0 ||
    providers.includes('codex')
  );
}

export async function codexPinnedRemoveRefusal(
  id: string,
  providers: readonly PluginProvider[] | undefined,
): Promise<string | undefined> {
  if (!removesFromCodex(providers)) return undefined;
  const pinned = await codexPinnedMarketplaceNames();
  if (pinned.size === 0) return undefined;
  const cache = readCache();
  const marketplace =
    cache?.version === 2
      ? cache.marketplaces.find((entry) => entry.id === id)
      : undefined;
  return marketplace !== undefined &&
    pinned.has(codexMarketplaceName(marketplace))
    ? CODEX_PINNED_MARKETPLACE_REMOVE_REASON
    : undefined;
}

async function removeMarketplaceUnlocked(
  id: string,
  options?: {
    providers?: PluginProvider[];
    fanOutRequestId?: string;
    assertCanRemove?: () => void;
  },
  progress?: MarketplaceProgressReporter,
): Promise<IPCResultWithAppError<MarketplaceRemovalResult>> {
  const protectedRefusal = protectedPluginMarketplaceRefusal(
    id,
    'remove',
    BRAND.displayName,
  );
  if (protectedRefusal !== undefined) {
    return { success: false, error: protectedRefusal };
  }
  const cache = readCache();
  if (cache?.version !== 2) {
    return { success: false, error: 'Plugin cache is not initialized.' };
  }
  const marketplace = cache.marketplaces.find((entry) => entry.id === id);
  if (!marketplace) {
    return { success: false, error: `Marketplace "${id}" not found.` };
  }
  if (
    removesFromCodex(options?.providers) &&
    (await codexPinnedMarketplaceNames()).has(codexMarketplaceName(marketplace))
  ) {
    return { success: false, error: CODEX_PINNED_MARKETPLACE_REMOVE_REASON };
  }

  const requestedProviders =
    options?.providers && options.providers.length > 0
      ? options.providers
      : DEFAULT_MARKETPLACE_REMOVAL_PROVIDERS;
  const requested = new Set(requestedProviders);
  const outcomes: MarketplaceRemovalResult['providerOutcomes'] = {
    claude: { removed: false, alreadyAbsent: false },
    codex: { removed: false, alreadyAbsent: false },
  };

  reportMarketplaceProgress(progress, 'remove', {
    status: 'running',
    currentStep: 1,
    totalSteps: 2,
    marketplaceId: id,
    message: 'Removing marketplace from providers...',
  });
  const claudeMarketplaceName =
    marketplace.providerStatus.claude.marketplaceName ?? marketplace.id;
  const identities = await readClaudeEntryIdentities(cache);
  options?.assertCanRemove?.();
  if (requested.has('claude')) {
    outcomes.claude = await removeClaudeMarketplace(claudeMarketplaceName);
  }
  if (requested.has('codex')) {
    const result = await removeCodexMarketplace(
      marketplace.providerStatus.codex.marketplaceName ?? marketplace.name,
    );
    outcomes.codex = {
      removed: result.accepted && !result.alreadySatisfied,
      alreadyAbsent: result.alreadySatisfied === true,
      error: result.accepted ? undefined : result.error,
    };
  }

  const removedProviders = (['claude', 'codex'] as const).filter((provider) => {
    const outcome = outcomes[provider];
    return (
      requested.has(provider) && (outcome.removed || outcome.alreadyAbsent)
    );
  });
  const hasError = (['claude', 'codex'] as const).some(
    (provider) => requested.has(provider) && outcomes[provider].error,
  );

  reportMarketplaceProgress(progress, 'remove', {
    status: 'running',
    currentStep: 2,
    totalSteps: 2,
    marketplaceId: id,
    message: 'Updating marketplace cache...',
  });
  const cacheUpdate = await withCacheLock(async () => {
    const latestCache = readCache();
    const latestMarketplace =
      latestCache?.version === 2
        ? (latestCache.marketplaces.find((entry) => entry.id === id) ??
          marketplace)
        : marketplace;
    let claudeFacets = latestMarketplace.plugins
      .map((plugin) => plugin.facets.claude)
      .filter((facet): facet is PluginProviderFacet => !!facet);
    let codexFacets = latestMarketplace.plugins
      .map((plugin) => plugin.facets.codex)
      .filter((facet): facet is PluginProviderFacet => !!facet);
    if (removedProviders.includes('claude')) {
      claudeFacets = [];
    }
    if (removedProviders.includes('codex')) {
      codexFacets = [];
    }

    const updated = recomputeMarketplaceFromFacets(
      latestMarketplace,
      claudeFacets,
      codexFacets,
    );
    for (const provider of ['claude', 'codex'] as const) {
      const error = outcomes[provider].error;
      if (requested.has(provider) && error) {
        updated.providerStatus[provider] = {
          ...updated.providerStatus[provider],
          error,
        };
      }
    }
    const deleteMarketplace =
      updated.validProviders.length === 0 &&
      !hasError &&
      Array.from(requested).every((provider) => {
        const outcome = outcomes[provider];
        return outcome.removed || outcome.alreadyAbsent;
      });

    const marketplaces =
      latestCache?.version === 2
        ? latestCache.marketplaces.filter((entry) => entry.id !== id)
        : [];
    if (!deleteMarketplace) {
      marketplaces.push(updated);
    }
    const unbindCopies =
      deleteMarketplace || removedProviders.includes('claude');
    const index = await readCacheIndex();
    let indexChanged = false;
    let unbound = false;
    if (unbindCopies) {
      const copies = latestMarketplace.plugins
        .flatMap((plugin) => [
          plugin.cachePath,
          plugin.facets.claude?.cachePath,
        ])
        .filter((entry): entry is string => !!entry);
      const entryNames = new Set([
        ...identities.entries
          .filter((entry) => entry.marketplaceId === id)
          .map((entry) => entry.entryName),
        ...latestMarketplace.plugins.flatMap((plugin) => {
          const entryName = recordedClaudeEntryName(plugin);
          return plugin.facets.claude && entryName !== undefined
            ? [entryName]
            : [];
        }),
        ...Object.entries(index.entries).flatMap(([key, entry]) => {
          const name = entry.provenance?.marketplaceEntryName;
          return name !== undefined && key === cacheKey(id, name) ? [name] : [];
        }),
      ]);
      const legacyKept = new Set(
        identities.legacyOwnershipKnown
          ? []
          : Object.values(index.entries).flatMap((entry) =>
              entry.provenance?.marketplaceEntryName === undefined
                ? [legacyCopyKey(entry.cachePath)]
                : [],
            ),
      );
      for (const entryName of entryNames) {
        if (
          !resolveClaudeEntryIdentity(identities, id, { entryName }, index)
            ?.bindingOwned
        )
          continue;
        const key = cacheKey(id, entryName);
        const entry = index.entries[key];
        if (!entry) continue;
        if (
          !identities.legacyOwnershipKnown &&
          entry.provenance?.marketplaceEntryName === undefined
        )
          continue;
        copies.push(entry.cachePath);
        delete index.entries[key];
        unbound = true;
      }
      const retiring = copies.filter(
        (copy) => !legacyKept.has(legacyCopyKey(copy)),
      );
      if (retiring.length > 0) retirePluginCopies(index, retiring);
      indexChanged = unbound || retiring.length > 0;
    }
    const nextCache: PluginsCache = {
      version: 2,
      lastRefreshed: nowIso(),
      marketplaces,
    };
    const committed = indexChanged
      ? await publishCatalogRetiringCopies(index, nextCache, unbound)
      : await writeCache(nextCache);
    return {
      shouldDelete: deleteMarketplace,
      marketplace: deleteMarketplace
        ? null
        : (committed?.marketplaces.find((entry) => entry.id === id) ?? updated),
    };
  });
  const { shouldDelete } = cacheUpdate;
  if (shouldDelete) {
    scheduleSelectionRefsPruneForMarketplace(id, options?.fanOutRequestId);
  }

  reportMarketplaceProgress(progress, 'remove', {
    status: 'complete',
    currentStep: 2,
    totalSteps: 2,
    marketplaceId: id,
    message: shouldDelete
      ? 'Marketplace removed. Saved plugin selections will be cleaned up in the background.'
      : 'Marketplace updated.',
  });
  return {
    success: true,
    data: {
      marketplace: cacheUpdate.marketplace,
      removedProviders,
      providerOutcomes: outcomes,
    },
  };
}

export async function prepareCodexCompatibilityPlugin(
  marketplaceId: string,
  pluginName: string,
): Promise<IPCResult<PluginInfo>> {
  try {
    const result = await runSerializedPluginMutation(() =>
      prepareCodexCompatibilityPluginUnlocked(marketplaceId, pluginName),
    );
    assertCatalogHealth();
    return result;
  } catch (error) {
    return { success: false, error: errorMessage(error) };
  }
}

async function prepareCodexCompatibilityPluginUnlocked(
  marketplaceId: string,
  pluginName: string,
): Promise<IPCResult<PluginInfo>> {
  try {
    assertCatalogHealth();
    return await withCacheLock(async () => {
      assertCatalogHealth();
      const cache = readCache();
      if (cache?.version !== 2) {
        return { success: false, error: 'Plugin cache is not initialized.' };
      }

      const marketplace = cache.marketplaces.find(
        (entry) => entry.id === marketplaceId,
      );
      const plugin = marketplace?.plugins.find(
        (entry) => entry.name.toLowerCase() === pluginName.toLowerCase(),
      );
      if (!marketplace || !plugin) {
        return { success: false, error: 'Plugin not found.' };
      }
      if (plugin.facets.codex) {
        return { success: true, data: plugin };
      }
      const claudeFacet = plugin.facets.claude;
      if (!claudeFacet) {
        return {
          success: false,
          error: 'Codex compatibility requires a Claude plugin facet.',
        };
      }
      if (plugin.facets.codexCompatibility) {
        return { success: true, data: plugin };
      }

      const nativeProjectionRoot = await fs.promises.mkdtemp(
        path.join(getDataDir(), 'codex-capability-build-'),
      );
      let compatibility: MaterializedCodexPlugin | undefined;
      try {
        assertCatalogHealth();
        const materialized = await withPluginEffects(() =>
          materializeCodexPluginsOffMain({
            nativeProjectionRoot,
            plugins: [
              {
                pluginName: claudeFacet.name,
                pluginPath:
                  claudeFacet.cachePath ?? claudeFacet.installLocation,
                marketplaceId,
                category: claudeFacet.category ?? plugin.category ?? '',
                provider: 'claude',
                mode: 'compat',
                removeMcpServers: false,
                includeMcpServers: true,
                scanDetails: true,
              },
            ],
            skills: [],
          }),
        );
        compatibility = materialized.selectedPlugins[0];
        if (!compatibility) {
          return {
            success: false,
            error: 'Codex compatibility projection produced no plugin.',
          };
        }
      } finally {
        try {
          await fs.promises.rm(nativeProjectionRoot, {
            recursive: true,
            force: true,
          });
        } catch {}
      }
      const details = compatibility.details;
      if (!details) {
        return {
          success: false,
          error:
            'Codex compatibility projection did not return plugin details.',
        };
      }
      const facet: PluginProviderFacet = {
        provider: 'codex',
        mode: 'compat',
        name: compatibility.pluginName,
        description: claudeFacet.description,
        version: claudeFacet.version,
        author: claudeFacet.author,
        category: compatibility.category || claudeFacet.category,
        homepage: claudeFacet.homepage,
        installLocation: compatibility.cacheDir,
        sourcePath: '',
        marketplacePath: claudeFacet.marketplacePath,
        cachePath: compatibility.cacheDir,
        cachedAt: nowIso(),
        details,
      };

      const updatedPlugin: PluginInfo = {
        ...plugin,
        providerSupport: {
          ...plugin.providerSupport,
          codex: 'compat',
        },
        facets: {
          ...plugin.facets,
          codexCompatibility: facet,
        },
      };
      const updatedMarketplace: MarketplaceInfo = {
        ...marketplace,
        plugins: marketplace.plugins.map((entry) =>
          entry.name.toLowerCase() === pluginName.toLowerCase()
            ? updatedPlugin
            : entry,
        ),
      };
      const committed = await writeCache({
        version: 2,
        lastRefreshed: nowIso(),
        marketplaces: cache.marketplaces.map((entry) =>
          entry.id === marketplaceId ? updatedMarketplace : entry,
        ),
      });
      return {
        success: true,
        data:
          committed.marketplaces
            .find((entry) => entry.id === marketplaceId)
            ?.plugins.find(
              (entry) => entry.name.toLowerCase() === pluginName.toLowerCase(),
            ) ?? updatedPlugin,
      };
    });
  } catch (error) {
    return { success: false, error: errorMessage(error) };
  }
}

function addFacetTrustedRoots(
  roots: Set<string>,
  marketplace: MarketplaceInfo,
  facet: PluginProviderFacet,
): void {
  if (facet.installLocation) {
    roots.add(path.resolve(facet.installLocation));
  }
  if (facet.cachePath) {
    roots.add(path.resolve(facet.cachePath));
  }
  if (!facet.sourcePath) {
    return;
  }
  if (path.isAbsolute(facet.sourcePath)) {
    roots.add(path.normalize(facet.sourcePath));
  } else if (facet.installLocation) {
    const resolved = path.resolve(facet.installLocation, facet.sourcePath);
    if (isPathInside(facet.installLocation, resolved)) {
      roots.add(resolved);
    }
  } else if (marketplace.installLocation) {
    const resolved = path.resolve(
      marketplace.installLocation,
      facet.sourcePath,
    );
    if (isPathInside(marketplace.installLocation, resolved)) {
      roots.add(resolved);
    }
  }
}

function collectTrustedRoots(cache: AnyPluginsCache | null): string[] {
  if (cache?.version !== 2) {
    return fs.existsSync(getBundledPluginsDir())
      ? [path.resolve(getBundledPluginsDir())]
      : [];
  }
  const roots = new Set<string>();
  if (fs.existsSync(getBundledPluginsDir())) {
    roots.add(path.resolve(getBundledPluginsDir()));
  }
  for (const marketplace of cache.marketplaces) {
    if (marketplace.installLocation && marketplace.validProviders.length > 0) {
      roots.add(path.resolve(marketplace.installLocation));
    }
    for (const status of [
      marketplace.providerStatus.claude,
      marketplace.providerStatus.codex,
    ]) {
      if (status.state === 'valid' && status.installLocation) {
        roots.add(path.resolve(status.installLocation));
      }
    }
    for (const plugin of marketplace.plugins) {
      for (const facet of [
        plugin.facets.claude,
        plugin.facets.codex,
        plugin.facets.codexCompatibility,
      ]) {
        if (!facet) {
          continue;
        }
        addFacetTrustedRoots(roots, marketplace, facet);
      }
    }
  }
  return Array.from(roots);
}

export function buildCodexCompatDisabledKey(
  marketplaceId: string,
  pluginName: string,
): string {
  return `${marketplaceId}/${pluginName.toLowerCase()}`;
}

function overlayCodexCompatDisabled(
  cache: PluginsCache,
  disabled: ReadonlySet<string>,
): PluginsCache {
  const marketplaces = cache.marketplaces.map((marketplace) => ({
    ...marketplace,
    plugins: marketplace.plugins.map((plugin) => ({
      ...plugin,
      codexCompatDisabled: disabled.has(
        buildCodexCompatDisabledKey(marketplace.id, plugin.name),
      ),
    })),
  }));
  return { ...cache, marketplaces };
}

async function applyCodexCompatDisabledOverlay(
  result: IPCResult<PluginsCache>,
): Promise<IPCResult<PluginsCache>> {
  if (!result.success || !result.data) {
    return result;
  }
  const preferences = await readPreferencesFile();
  await assertCatalogHealthAsync();
  const disabled = new Set<string>(
    preferences.codexCompatDisabledPlugins ?? [],
  );
  const data = result.data;
  const parked = new Set(
    (preferences.parkedCodexPlugins ?? []).flatMap((entry) => {
      const ref = parseInstalledItemKey(entry.key);
      return ref
        ? [installedItemKey(canonicalInstalledItemRef(ref, data.marketplaces))]
        : [];
    }),
  );
  const cache = overlayCodexCompatDisabled(result.data, disabled);
  return {
    success: true,
    data: {
      ...cache,
      marketplaces: cache.marketplaces.map((marketplace) => ({
        ...marketplace,
        plugins: marketplace.plugins.map((plugin) => ({
          ...plugin,
          parked:
            parked.has(
              installedItemKey({
                kind: 'plugin',
                marketplaceId: marketplace.id,
                pluginName: plugin.name,
              }),
            ) || undefined,
        })),
      })),
    },
  };
}

export async function setCodexCompatDisabled(
  marketplaceId: string,
  pluginName: string,
  disabled: boolean,
): Promise<IPCResult<PluginInfo>> {
  try {
    const marketplaceResult = await loadMarketplaces();
    if (!marketplaceResult.success || !marketplaceResult.data) {
      return {
        success: false,
        error: marketplaceResult.success
          ? 'Plugin cache is not initialized.'
          : marketplaceResult.error,
      };
    }
    const marketplace = marketplaceResult.data.marketplaces.find(
      (entry) => entry.id === marketplaceId,
    );
    const plugin = marketplace?.plugins.find(
      (entry) => entry.name.toLowerCase() === pluginName.toLowerCase(),
    );
    if (!marketplace || !plugin) {
      return { success: false, error: 'Plugin not found.' };
    }

    const key = buildCodexCompatDisabledKey(marketplaceId, plugin.name);
    await updatePreferencesFile((latest) => {
      assertCatalogHealth();
      const current = new Set<string>(latest.codexCompatDisabledPlugins ?? []);
      if (disabled) {
        current.add(key);
      } else {
        current.delete(key);
      }
      return {
        codexCompatDisabledPlugins: Array.from(current),
      };
    });
    assertCatalogHealth();

    const updated: PluginInfo = { ...plugin, codexCompatDisabled: disabled };
    return { success: true, data: updated };
  } catch (error) {
    return { success: false, error: errorMessage(error) };
  }
}

export async function readComponentContent(
  installLocation: string,
  pluginSourcePath: string,
  componentFile: string,
  mode?: 'catalog-checkout',
): Promise<IPCResult<PluginComponentContent & { truncated?: true }>> {
  try {
    if (typeof installLocation !== 'string' || !installLocation) {
      return { success: false, error: 'Missing install location.' };
    }
    if (typeof pluginSourcePath !== 'string') {
      return {
        success: false,
        error: 'Missing plugin source path. Try refreshing the marketplace.',
      };
    }
    if (typeof componentFile !== 'string' || !componentFile) {
      return { success: false, error: 'Missing component file path.' };
    }

    const cached = readCache();
    const knownRoots = collectTrustedRoots(cached);
    const cacheRoot = path.resolve(getPluginCacheDir());
    const resolvedLocation = path.resolve(installLocation);
    const isTrusted =
      knownRoots.some((root) => isPathInside(root, resolvedLocation)) ||
      isPathInside(cacheRoot, resolvedLocation);
    if (!isTrusted) {
      return { success: false, error: 'Invalid install location.' };
    }

    const pluginDir = path.isAbsolute(pluginSourcePath)
      ? path.resolve(pluginSourcePath)
      : path.resolve(installLocation, pluginSourcePath);
    if (
      !knownRoots.some((root) => isPathInside(root, pluginDir)) &&
      !isPathInside(installLocation, pluginDir)
    ) {
      return { success: false, error: 'Invalid plugin path.' };
    }

    const filePath = path.resolve(pluginDir, componentFile);
    if (!isPathInside(pluginDir, filePath)) {
      return { success: false, error: 'Invalid component path.' };
    }
    if (mode === 'catalog-checkout') {
      let containmentRoot: string | null = null;
      for (const root of [...knownRoots, cacheRoot]) {
        if (
          isPathInside(root, resolvedLocation) &&
          (containmentRoot === null || isPathInside(root, containmentRoot))
        ) {
          containmentRoot = root;
        }
      }
      if (containmentRoot === null) {
        return { success: false, error: 'Invalid install location.' };
      }
      try {
        const limit = 256 * 1024;
        const data = await withContainedFile(
          containmentRoot,
          filePath,
          async (
            handle,
          ): Promise<PluginComponentContent & { truncated?: true }> => {
            const bytes = Buffer.alloc(limit + 1);
            let length = 0;
            while (length < bytes.length) {
              const { bytesRead } = await handle.read(
                bytes,
                length,
                bytes.length - length,
                length,
              );
              if (bytesRead === 0) break;
              length += bytesRead;
            }
            const truncated = length > limit;
            const raw = new TextDecoder().decode(
              bytes.subarray(0, Math.min(length, limit)),
              { stream: truncated },
            );
            return {
              ...parseCatalogFrontmatterAndBody(raw),
              ...(truncated ? { truncated: true } : {}),
            };
          },
        );
        return { success: true, data };
      } catch (error) {
        if (error instanceof ContainedPathRefusedError)
          return { success: false, error: 'Invalid component path.' };
        if (isErrnoException(error) && error.code === 'ENOENT')
          return { success: false, error: 'Component file not found.' };
        throw error;
      }
    }
    if (!fs.existsSync(filePath)) {
      return { success: false, error: 'Component file not found.' };
    }

    const raw = fs.readFileSync(filePath, 'utf-8');
    return { success: true, data: parseFrontmatterAndBody(raw) };
  } catch (error) {
    return { success: false, error: errorMessage(error) };
  }
}

function findBuiltInPlugin(
  marketplace: MarketplaceInfo | null,
  pluginName: string,
): PluginInfo | null {
  return (
    marketplace?.plugins.find(
      (plugin) => plugin.name.toLowerCase() === pluginName.toLowerCase(),
    ) ?? null
  );
}

async function evaluateClaudeBuiltInMarketplaceConflict(
  marketplaceName: string,
  bundledRoot: string,
  existing: KnownMarketplaceEntry,
): Promise<{ accepted: boolean; removed?: boolean; error?: string }> {
  const existingLocation = normalizeLocalMarketplaceRoot(
    existing.installLocation ?? '',
  );
  if (!existingLocation) {
    return {
      accepted: false,
      error: `Claude marketplace "${marketplaceName}" already exists without a valid local source. Remove it from Claude or choose another marketplace name.`,
    };
  }

  if (existingLocation === bundledRoot) {
    recordManagedMarketplaceRegistration(
      'claude',
      marketplaceName,
      bundledRoot,
    );
    return { accepted: true };
  }

  if (fs.existsSync(existingLocation)) {
    return {
      accepted: false,
      error: `Claude marketplace "${marketplaceName}" already exists with a different source. Remove it from Claude or choose another marketplace name.`,
    };
  }

  if (
    !hasManagedMarketplaceReceipt({
      provider: 'claude',
      marketplaceName,
      sourceRoot: existingLocation,
    })
  ) {
    return {
      accepted: false,
      error: `Claude marketplace "${marketplaceName}" already exists with a missing different source that ${BRAND.displayName} did not previously register. Remove it from Claude or choose another marketplace name.`,
    };
  }

  const removed = await removeClaudeMarketplace(marketplaceName);
  if (removed.error) {
    return { accepted: false, error: removed.error };
  }
  return { accepted: false, removed: true };
}

async function ensureClaudeLocalManagedMarketplaceRegistered(
  target: { marketplaceName: string; root: string },
  attempt = 0,
): Promise<{
  accepted: boolean;
  error?: string;
}> {
  const { marketplaceName, root: sourceRoot } = target;
  const known = await readKnownMarketplacesForDiscovery();
  const existing = known[marketplaceName];
  if (existing) {
    const evaluated = await evaluateClaudeBuiltInMarketplaceConflict(
      marketplaceName,
      sourceRoot,
      existing,
    );
    if (evaluated.accepted) {
      return { accepted: true };
    }
    if (!evaluated.removed) {
      return { accepted: false, error: evaluated.error };
    }
  }

  try {
    await execPluginCli(
      getBundledClaudeBinaryPath(),
      ['plugin', 'marketplace', 'add', sourceRoot, '--scope', 'user'],
      getEnhancedEnv(),
    );
    recordManagedMarketplaceRegistration('claude', marketplaceName, sourceRoot);
    return { accepted: true };
  } catch (error) {
    const message = errorMessage(error);
    if (isAlreadyRegisteredMessage(message)) {
      const refreshedExisting = (await readKnownMarketplacesForDiscovery())[
        marketplaceName
      ];
      if (!refreshedExisting) {
        return {
          accepted: false,
          error: `Claude marketplace "${marketplaceName}" is already registered, but ${BRAND.displayName} could not verify that it points at the managed marketplace. Remove it from Claude or choose another marketplace name.`,
        };
      }
      const evaluated = await evaluateClaudeBuiltInMarketplaceConflict(
        marketplaceName,
        sourceRoot,
        refreshedExisting,
      );
      if (evaluated.accepted) {
        return { accepted: true };
      }
      if (evaluated.removed) {
        if (attempt >= 1) {
          return {
            accepted: false,
            error: `The "${marketplaceName}" marketplace could not be re-registered after repair.`,
          };
        }
        return ensureClaudeLocalManagedMarketplaceRegistered(
          target,
          attempt + 1,
        );
      }
      return { accepted: false, error: evaluated.error ?? message };
    }
    return { accepted: false, error: message };
  }
}

async function installClaudeLocalManagedPlugin(input: {
  pluginName: string;
  marketplaceName: string;
  root: string;
}): Promise<{ installed: boolean; error?: string }> {
  const { pluginName, marketplaceName } = input;
  const registered = await ensureClaudeLocalManagedMarketplaceRegistered({
    marketplaceName,
    root: input.root,
  });
  if (!registered.accepted) {
    return { installed: false, error: registered.error };
  }
  try {
    await execPluginCli(
      getBundledClaudeBinaryPath(),
      [
        'plugin',
        'install',
        `${pluginName}@${marketplaceName}`,
        '--scope',
        'user',
      ],
      getEnhancedEnv(),
    );
    return { installed: true };
  } catch (error) {
    const message = errorMessage(error);
    if (isAlreadyRegisteredMessage(message)) {
      const status = await builtInScan.readClaudeBuiltInPluginInstallStatus(
        pluginName,
        undefined,
        marketplaceName,
      );
      if (status.installed) {
        return { installed: true };
      }
      return {
        installed: false,
        error:
          status.error ??
          `Claude reported that "${pluginName}" is already installed, but ${BRAND.displayName} could not verify the installed plugin.`,
      };
    }
    return { installed: false, error: message };
  }
}

async function installCodexLocalManagedPlugin(input: {
  pluginName: string;
  marketplaceName: string;
  root: string;
}): Promise<{ installed: boolean; error?: string }> {
  const { pluginName, marketplaceName, root: sourceRoot } = input;
  const conflict = codexPluginInstallConflict(pluginName);
  if (conflict) return { installed: false, error: conflict.message };
  const added = await addCodexMarketplace(sourceRoot, {
    repairEquivalentSourceConflict: true,
    repairMissingLocalSourceConflict: (conflict) =>
      conflict.marketplaceName === marketplaceName &&
      hasManagedMarketplaceReceipt({
        provider: 'codex',
        marketplaceName,
        sourceRoot: conflict.existingSource,
      }),
  });
  if (!added.accepted) {
    return {
      installed: false,
      error:
        added.error ??
        `Codex marketplace "${marketplaceName}" could not be registered.`,
    };
  }
  recordManagedMarketplaceRegistration(
    'codex',
    added.marketplaceName ?? marketplaceName,
    sourceRoot,
  );
  try {
    const outcome = await installCodexPlugin(
      {
        remoteMarketplaceName: null,
        marketplacePath: codexMarketplaceManifestPath(sourceRoot),
        pluginName,
      },
      added.codexProcess,
    );
    if (outcome.kind === 'answered') return { installed: true };
    if (outcome.kind !== 'failed')
      return { installed: false, error: outcome.error.message };
    throw outcome.error;
  } catch (error) {
    const message = errorMessage(error);
    if (isAlreadyRegisteredMessage(message)) {
      const status = await builtInScan.readCodexBuiltInPluginInstallStatus(
        pluginName,
        undefined,
        undefined,
        marketplaceName,
      );
      if (status.installed) {
        return { installed: true };
      }
      return {
        installed: false,
        error:
          status.error ??
          `Codex reported that "${pluginName}" is already installed, but ${BRAND.displayName} could not verify the installed plugin.`,
      };
    }
    return { installed: false, error: message };
  }
}

async function installBuiltInPluginUnlocked(
  request: InstallBuiltInPluginRequest,
  progress?: MarketplaceProgressReporter,
): Promise<IPCResultWithAppError<InstallBuiltInPluginResult>> {
  const marketplaceId =
    isRecord(request) && typeof request.marketplaceId === 'string'
      ? request.marketplaceId
      : undefined;
  let mutationEntryName: string | undefined;
  try {
    assertCatalogHealth();
    if (
      !isRecord(request) ||
      typeof request.marketplaceId !== 'string' ||
      typeof request.pluginName !== 'string' ||
      !Array.isArray(request.providers)
    ) {
      return {
        success: false,
        error: 'Invalid built-in plugin install request.',
      };
    }
    const pluginName = request.pluginName;
    const target = marketplaceId
      ? resolveManagedMarketplaceTarget(marketplaceId)
      : null;
    if (!marketplaceId || !target) {
      return {
        success: false,
        error: BUILT_IN_PLUGIN_MARKETPLACE_REQUIRED_MESSAGE,
      };
    }
    const providerValues = Array.from(new Set(request.providers));
    if (providerValues.length === 0) {
      return { success: false, error: PLUGIN_PROVIDER_REQUIRED_MESSAGE };
    }
    if (!providerValues.every(isPluginProvider)) {
      return { success: false, error: UNKNOWN_PLUGIN_PROVIDER_MESSAGE };
    }
    const providers: PluginProvider[] = providerValues;

    reportMarketplaceProgress(progress, 'install-built-in-plugin', {
      status: 'running',
      currentStep: 1,
      totalSteps: 3,
      marketplaceId,
      message: 'Scanning marketplace...',
    });
    const marketplace = await scanManagedMarketplace(marketplaceId);
    const plugin = findBuiltInPlugin(marketplace, pluginName);
    if (!marketplace || !plugin) {
      return { success: false, error: PLUGIN_NOT_IN_MARKETPLACE_MESSAGE };
    }

    mutationEntryName =
      recordedClaudeEntryName(plugin) ?? plugin.facets.claude?.name;
    const providerOutcomes: InstallBuiltInPluginResult['providerOutcomes'] = {};
    reportMarketplaceProgress(progress, 'install-built-in-plugin', {
      status: 'running',
      currentStep: 2,
      totalSteps: 3,
      marketplaceId,
      message: 'Installing the plugin in selected providers...',
    });
    if (providers.includes('claude')) {
      providerOutcomes.claude = plugin.facets.claude
        ? await installClaudeLocalManagedPlugin({
            pluginName: plugin.facets.claude.name,
            ...target,
          })
        : { installed: false, error: CLAUDE_FACET_UNAVAILABLE_MESSAGE };
    }
    if (providers.includes('codex')) {
      providerOutcomes.codex = plugin.facets.codex
        ? await installCodexLocalManagedPlugin({
            pluginName: plugin.facets.codex.name,
            ...target,
          })
        : { installed: false, error: CODEX_FACET_UNAVAILABLE_MESSAGE };
    }

    const successes = Object.values(providerOutcomes).filter(
      (outcome) => outcome?.installed,
    );
    invalidateManagedMarketplaceScanCache(marketplaceId);
    const { value: refreshed, observation } = await withPluginCatalogScan(() =>
      scanManagedMarketplace(marketplaceId),
    );
    assertCatalogHealth();
    let refreshedPlugin = findBuiltInPlugin(refreshed, pluginName) ?? plugin;
    if (refreshed) {
      await withCacheLock(async () => {
        const latestCache = readCache();
        const marketplaces =
          latestCache?.version === 2
            ? latestCache.marketplaces.filter(
                (entry) => entry.id !== marketplaceId,
              )
            : [];
        marketplaces.push(refreshed);
        const committed = await writeCache(
          {
            version: 2,
            lastRefreshed: nowIso(),
            marketplaces,
          },
          false,
          false,
          observation,
        );
        refreshedPlugin =
          committed.marketplaces
            .find((entry) => entry.id === marketplaceId)
            ?.plugins.find(
              (entry) => entry.name.toLowerCase() === pluginName.toLowerCase(),
            ) ?? refreshedPlugin;
      });
    }

    if (successes.length === 0) {
      const error = Object.entries(providerOutcomes)
        .map(
          ([provider, outcome]) => `${provider}: ${outcome?.error ?? 'failed'}`,
        )
        .join('; ');
      return {
        success: false,
        error,
        data: { plugin: refreshedPlugin, providerOutcomes },
      };
    }

    reportMarketplaceProgress(progress, 'install-built-in-plugin', {
      status: 'complete',
      currentStep: 3,
      totalSteps: 3,
      marketplaceId,
      message: 'Plugin install complete.',
    });
    return {
      success: true,
      data: { plugin: refreshedPlugin, providerOutcomes },
    };
  } catch (error) {
    if (marketplaceId) invalidateManagedMarketplaceScanCache(marketplaceId);
    reportMarketplaceProgress(progress, 'install-built-in-plugin', {
      status: 'error',
      ...(marketplaceId ? { marketplaceId } : {}),
      message: errorMessage(error),
    });
    return {
      success: false,
      error: errorMessage(error),
      ...reportInstallFailure(error, 'plugin.install_built_in'),
    };
  } finally {
    if (marketplaceId && mutationEntryName !== undefined)
      notePluginUserMutation(marketplaceId, mutationEntryName);
  }
}

async function recordBuiltInPluginInstallErrorUnlocked(
  target: { marketplaceId: string; pluginName: string },
  provider: PluginProvider,
  error: string,
): Promise<void> {
  await withCacheLock(async () => {
    const cache = readCache();
    if (cache?.version !== 2) return;
    let changed = false;
    const marketplaces = cache.marketplaces.map((marketplace) => {
      if (marketplace.id !== target.marketplaceId) return marketplace;
      return {
        ...marketplace,
        plugins: marketplace.plugins.map((plugin) => {
          const current = plugin.globalInstallStatus?.[provider];
          if (
            plugin.name !== target.pluginName ||
            !plugin.globalInstallStatus ||
            !current
          )
            return plugin;
          changed = true;
          return {
            ...plugin,
            globalInstallStatus: {
              ...plugin.globalInstallStatus,
              [provider]: { ...current, installError: error },
            },
          };
        }),
      };
    });
    if (changed) await writeCache({ ...cache, marketplaces });
  });
  invalidateManagedMarketplaceScanCache(target.marketplaceId);
}

async function installPluginUnlocked(
  marketplaceId: string,
  requestedName: string,
  sourceUrl: string,
  options?: {
    disableRedirects?: boolean;
    skipRefresh?: boolean;
    repairIdentity?: PluginRepairIdentity & {
      sourceUrl: string;
    };
    automaticRepair?: boolean;
    reviewedRevision?: string;
    movesToListing?: boolean;
  },
): Promise<IPCResultWithAppError<PluginInfo>> {
  try {
    assertCatalogHealth();
    if (!marketplaceId || !requestedName || !sourceUrl) {
      return { success: false, error: 'Missing required parameters.' };
    }

    const { pluginName, gitSubdir, pinned, sharedPin, target } =
      await resolveInstallRequest(
        marketplaceId,
        requestedName,
        sourceUrl,
        options?.repairIdentity,
      );
    const listed = gitSubdir ?? pinned;
    const recordedPin =
      options?.reviewedRevision !== undefined ||
      options?.movesToListing === true
        ? undefined
        : sharedPin;
    if (recordedPin === null)
      throw new Error(REVIEWED_REVISION_UNAVAILABLE_MESSAGE);
    const reviewed = options?.reviewedRevision ?? recordedPin;
    if (reviewed !== undefined && !FULL_COMMIT.test(reviewed))
      throw new Error(REVIEWED_REVISION_UNAVAILABLE_MESSAGE);
    const revision: GitSubdirSource | undefined =
      reviewed === undefined
        ? listed
        : {
            url: sourceUrl,
            path: listed?.path ?? '',
            sha: reviewed,
            reachableFrom: listed?.ref ?? listed?.sha ?? 'HEAD',
          };
    if (
      options?.reviewedRevision !== undefined &&
      options.disableRedirects === true
    ) {
      const kept = await keptSharePinnedCopy(
        target,
        options.reviewedRevision,
        sharedPin,
        sourceUrl,
        listed,
      );
      if (kept) return { success: true, data: kept };
    }
    const randomId = crypto.randomBytes(4).toString('hex');
    const safeName = pluginName.replace(/[^a-zA-Z0-9_-]/g, '-');
    const cacheDir = path.join(getPluginCacheDir(), `${safeName}-${randomId}`);
    const stageDir = `${cacheDir}.stage`;
    assertPluginPayloadPathAdmission(cacheDir);
    if (revision) assertPluginPayloadPathAdmission(stageDir);
    let commit: string | null | undefined;
    await withPluginEffects(async () => {
      fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
      if (revision) {
        commit = await materializeGitSubdir(revision, stageDir, cacheDir, {
          followRedirects: options?.disableRedirects !== true,
        });
        return;
      }
      await cloneRepo(sourceUrl, cacheDir, {
        followRedirects: options?.disableRedirects !== true,
      });
    });

    if (!revision) {
      try {
        commit = await getHeadCommitSha(cacheDir);
      } catch (error) {
        process.stderr.write(
          `[plugins] Could not record downloaded HEAD: ${errorMessage(error)}\n`,
        );
      }
    }
    assertCatalogHealth();
    const observation = observePluginCatalog();
    const pluginManifest = safeReadJson<PluginManifest>(
      path.join(cacheDir, '.claude-plugin', 'plugin.json'),
    );
    const details = scanPluginDetails(cacheDir, pluginManifest);
    const cachedAt = nowIso();

    const committedPlugin = await withCacheLock(async () => {
      const index = await readCacheIndex();
      const cache = readCache();
      const plugins = marketplacePluginRows(cache, marketplaceId);
      const identities = await readClaudeEntryIdentities();
      const {
        currentPlugin,
        identity,
        repairEntryName,
        marketplaceEntryName,
        key,
        prev,
      } = resolvePluginInstallTarget(
        identities,
        index,
        plugins,
        marketplaceId,
        pluginName,
        sourceUrl,
        options?.repairIdentity,
      );
      const provenance = {
        sourceUrl: stripPluginSourceCredentials(sourceUrl),
        sourceIdentityComplete:
          stripPluginSourceCredentials(sourceUrl) === sourceUrl,
        commit: commit || undefined,
        manifestRequired:
          !!pluginManifest &&
          typeof pluginManifest === 'object' &&
          !Array.isArray(pluginManifest),
        installedAt: cachedAt,
        marketplaceEntryName,
        installedName: manifestText(pluginManifest?.name) || pluginName,
        reinstalled: !!prev,
        remoteSourceRestricted:
          options?.disableRedirects === true ? true : undefined,
      };
      index.entries[key] = {
        cachePath: cacheDir,
        sourceUrl,
        cachedAt,
        provenance,
      };
      const pinKeys =
        reviewed !== undefined || options?.movesToListing === true
          ? sharedPinKeys(cache, marketplaceId, [
              pluginName,
              marketplaceEntryName,
            ])
          : [];
      const shared = { ...index.shared };
      const recordedKeys = pinKeys.filter((key) => shared[key] !== undefined);
      for (const sharedKey of recordedKeys.length > 0
        ? recordedKeys
        : pinKeys) {
        const recorded = shared[sharedKey];
        if (reviewed !== undefined)
          shared[sharedKey] = { ...recorded, revision: reviewed };
        else if (recorded?.revision !== undefined)
          shared[sharedKey] =
            recorded.refused === undefined ? {} : { refused: recorded.refused };
      }
      if (pinKeys.length > 0) index.shared = shared;
      const previousPaths = new Set([
        prev?.cachePath,
        currentPlugin?.cachePath,
        currentPlugin?.facets.claude?.cachePath,
      ]);
      for (const previousPath of previousPaths) {
        if (!previousPath || previousPath === cacheDir) continue;
        try {
          assertPluginPayloadPathAdmission(previousPath);
          retirePluginCopies(index, [previousPath]);
        } catch (error) {
          process.stderr.write(
            `[plugins] Leaving previous plugin copy outside managed storage (${previousPath}): ${errorMessage(error)}\n`,
          );
        }
      }

      const facet: PluginProviderFacet = {
        provider: 'claude',
        mode: 'native',
        name: manifestText(pluginManifest?.name) || pluginName,
        description: manifestText(pluginManifest?.description) || '',
        version: manifestText(pluginManifest?.version) || '',
        author: manifestAuthor(pluginManifest?.author) || '',
        category: '',
        homepage: manifestText(pluginManifest?.homepage) || '',
        installLocation: cacheDir,
        sourcePath: cacheDir,
        externalSource: gitSubdir
          ? {
              source: 'git-subdir',
              url: sourceUrl,
              sha:
                reviewed !== undefined
                  ? (commit ?? undefined)
                  : (gitSubdir.sha ??
                    (gitSubdir.ref === undefined
                      ? undefined
                      : (commit ?? undefined))),
            }
          : pinned
            ? { source: 'github', url: sourceUrl, sha: commit ?? undefined }
            : { source: 'github', url: sourceUrl },
        cachePath: cacheDir,
        cachedAt,
        provenance,
        details,
      };
      const replaced = new Set(
        plugins.filter(
          (row) =>
            row === currentPlugin ||
            row.name.toLowerCase() === facet.name.toLowerCase(),
        ),
      );
      const codexFacets = [...replaced].flatMap((row) =>
        row.facets.codex ? [row.facets.codex] : [],
      );
      const merged = mergeProviderPluginFacets({
        marketplaceId,
        claudePlugins: [facet],
        codexPlugins: codexFacets,
      });
      const pluginInfo =
        merged.find((row) => row.facets.claude === facet) ?? merged[0];

      let persisted: PluginsCache | undefined;
      if (cache?.version === 2) {
        persisted = {
          ...cache,
          marketplaces: cache.marketplaces.map((entry) => {
            if (entry.id !== marketplaceId) return entry;
            let placed = false;
            const rows = entry.plugins.flatMap((existing) => {
              if (!replaced.has(existing)) return [existing];
              if (placed) return [];
              placed = true;
              return merged;
            });
            return { ...entry, plugins: placed ? rows : [...rows, pluginInfo] };
          }),
        };
      }

      const validatedIndex = validateCacheIndexPayload(index);
      const validatedCache = persisted
        ? validateCachePayload(persisted)
        : undefined;
      const notedEntryNames = [identity?.entryName, repairEntryName];
      const userCopy = { entryName: marketplaceEntryName, cachePath: cacheDir };
      const committed = await publishPluginCachePair(
        validatedIndex,
        validatedCache,
        observation,
      ).then(
        (published) => {
          if (!options?.repairIdentity)
            notePluginUserInstall(marketplaceId, notedEntryNames, userCopy);
          return published;
        },
        async (error: unknown) => {
          if (options?.repairIdentity) throw error;
          const landed = await readCacheIndex().then(
            (published) => published.entries[key]?.cachePath === cacheDir,
            () => undefined,
          );
          if (landed)
            notePluginUserInstall(marketplaceId, notedEntryNames, userCopy);
          else if (landed === undefined)
            noteUserMutationEntries(marketplaceId, notedEntryNames);
          throw error;
        },
      );

      return (
        committed.catalog?.marketplaces
          .find((entry) => entry.id === marketplaceId)
          ?.plugins.find((entry) => entry.cachePath === pluginInfo.cachePath) ??
        pluginInfo
      );
    });

    if (options?.skipRefresh !== true) {
      trackDetachedWork(() =>
        providerRevalidation.run(false, () =>
          enqueueDetachedPluginMutation(() => refreshMarketplaces()),
        ),
      );
    }
    const presentedPlugin: PluginInfo = {
      ...committedPlugin,
      details: committedPlugin.details
        ? {
            ...committedPlugin.details,
            lspServers: committedPlugin.details.lspServers.map((server) => ({
              ...server,
              args: server.args,
              languages: server.languages,
            })),
          }
        : committedPlugin.details,
    };
    return { success: true, data: presentedPlugin };
  } catch (error) {
    return {
      success: false,
      error: errorMessage(error),
      ...reportInstallFailure(error, 'plugin.install'),
    };
  }
}

export function installPlugin(
  ...args: Parameters<typeof installPluginUnlocked>
): ReturnType<typeof installPluginUnlocked> {
  return runPluginCacheWrite(async () => {
    try {
      assertCatalogHealth();
      const [marketplaceId, pluginName, sourceUrl, options] = args;
      const expected = options?.repairIdentity;
      let disableRedirects = options?.disableRedirects;
      if (expected) {
        const cache = await readCacheAsync();
        const current =
          cache?.version === 2
            ? cache.marketplaces
                .find((entry) => entry.id === marketplaceId)
                ?.plugins.find(
                  (entry) =>
                    entry.name.toLowerCase() === pluginName.toLowerCase(),
                )
            : undefined;
        const repair = await pluginRepairStatus(
          marketplaceId,
          expected,
          current,
        );
        if (repair.status === 'replaced') return { success: true };
        if (repair.status === 'rebound') {
          if (await pluginUninstallPending(marketplaceId, pluginName))
            return { success: true };
          const copy = await verifiedClaudeCopy(current, repair.copy);
          if (copy) return { success: true, data: copy };
          if (!repair.slotBound) return { success: true };
        }
      }
      if (await pluginUninstallPending(marketplaceId, pluginName)) {
        return {
          success: false,
          error: PLUGIN_UNINSTALL_PENDING_MESSAGE,
        };
      }
      if (
        (expected || options?.automaticRepair === true) &&
        (await automaticRepairRestricted(
          marketplaceId,
          pluginName,
          sourceUrl,
          options ?? {},
        ))
      ) {
        const refusal = await automaticInstallRefusal(sourceUrl);
        if (refusal !== undefined) return { success: false, error: refusal };
        disableRedirects = true;
      }
      const result = await installPluginUnlocked(
        marketplaceId,
        pluginName,
        sourceUrl,
        options && { ...options, disableRedirects },
      );
      assertCatalogHealth();
      return result;
    } catch (error) {
      return {
        success: false,
        error: errorMessage(error),
        ...reportInstallFailure(error, 'plugin.install'),
      };
    }
  });
}

export function installBuiltInPlugin(
  ...args: Parameters<typeof installBuiltInPluginUnlocked>
): ReturnType<typeof installBuiltInPluginUnlocked> {
  return runPluginCacheWrite(async () => {
    try {
      assertCatalogHealth();
      if (
        await pluginUninstallPending(
          args[0]?.marketplaceId,
          args[0]?.pluginName,
        )
      ) {
        return {
          success: false,
          error: PLUGIN_UNINSTALL_PENDING_MESSAGE,
        };
      }
      const result = await installBuiltInPluginUnlocked(...args);
      assertCatalogHealth();
      return result;
    } catch (error) {
      return {
        success: false,
        error: errorMessage(error),
        ...reportInstallFailure(error, 'plugin.install_built_in'),
      };
    }
  });
}

export function selectedOfficialCodexListing(
  request: unknown,
): SelectedOfficialCodexListing | null {
  if (!isRecord(request) || typeof request.pluginName !== 'string') return null;
  const { providers, selectedOfficialCodexListing: selection } = request;
  if (!isDeepStrictEqual(providers, ['codex']) || !isRecord(selection))
    return null;
  const { marketplacePath, marketplaceName, pluginName } = selection;
  return typeof marketplacePath === 'string' &&
    typeof marketplaceName === 'string' &&
    typeof pluginName === 'string' &&
    request.marketplaceId === marketplaceName &&
    CODEX_OFFICIAL_CATALOG_IDS.has(marketplaceName)
    ? { marketplacePath, marketplaceName, pluginName }
    : null;
}

const CODEX_ADD_TURNED_OFF =
  'This plugin is turned off. Turn it on instead of adding it again.';

async function codexAddSettingsRefusal(
  ...names: readonly string[]
): Promise<string | null> {
  const { authority, preferences } = await readPreferencesFileDetailed();
  if (authority === 'unreadable')
    return "This plugin wasn't added because the app's settings couldn't be read. Try again, or restart the app.";
  const selected = new Set(names.map((name) => name.toLowerCase()));
  const namesSelected = (item: InstalledItemTarget | null): boolean =>
    item?.kind === 'plugin' && selected.has(item.pluginName.toLowerCase());
  const removals = preferences.pendingInstalledItemUninstalls ?? [];
  if (
    removals.some((entry) => [entry.target, ...entry.refs].some(namesSelected))
  )
    return PLUGIN_UNINSTALL_PENDING_MESSAGE;
  const parked = preferences.parkedCodexPlugins ?? [];
  const keys = [
    ...(preferences.disabledInstalledItems ?? []),
    ...parked.map(({ key }) => key),
  ];
  return keys.some((key) => namesSelected(parseInstalledItemKey(key))) ||
    parked.some(({ pluginName }) => selected.has(pluginName.toLowerCase()))
    ? CODEX_ADD_TURNED_OFF
    : null;
}

async function selectedOfficialStatus(
  list: CodexPluginList,
  selection: SelectedOfficialCodexListing,
): Promise<BuiltInProviderInstallStatus | null> {
  const entry = list.marketplaces.find(
    ({ name }) => name === selection.marketplaceName,
  );
  const root = codexMarketplaceRootFromPath(entry?.path);
  if (
    !entry ||
    !root ||
    entry.path !== selection.marketplacePath ||
    !isAnswerableCodexOfficialListing(list, entry, entry.name)
  )
    return null;
  const status = codexStatusFromListing(entry, selection.pluginName);
  if (!status || (status.installed && status.enabled === undefined))
    return null;
  const metadata = await readPluginCopyJson(
    path.join(root, '.codex-marketplace-install.json'),
  );
  return metadata.state === 'absent' ? status : null;
}

export function installOfficialCodexPlugin(
  pluginName: string,
  selection: SelectedOfficialCodexListing,
): Promise<IPCResultWithAppError<InstallBuiltInPluginResult>> {
  type Result = IPCResultWithAppError<InstallBuiltInPluginResult>;
  const refuse = (
    error = 'The Codex listing for this plugin changed. Refresh the marketplace and try again.',
  ): Result => ({ success: false, error });
  return runSerializedPluginMutation(async () => {
    try {
      assertCatalogHealth();
      const refusal =
        codexPluginInstallConflict(selection.pluginName)?.message ??
        (await codexAddSettingsRefusal(pluginName, selection.pluginName));
      if (refusal) return refuse(refusal);
      const cache = readCache();
      const marketplaces = cache?.version === 2 ? cache.marketplaces : [];
      const plugin = findBuiltInPlugin(
        marketplaces.find(({ id }) => id === selection.marketplaceName) ?? null,
        pluginName,
      );
      if (plugin?.facets.codex?.name !== selection.pluginName) return refuse();
      const installed = (codex?: BuiltInProviderInstallStatus): Result => ({
        success: true,
        data: {
          plugin: {
            ...plugin,
            globalInstallStatus: codex && { codex, checkedAt: nowIso() },
          },
          providerOutcomes: { codex: { installed: true } },
        },
      });
      const { listing, codexProcess } = await checkCodexPlugins();
      const before = await selectedOfficialStatus(listing, selection);
      if (!before) return refuse();
      if (before.installed)
        return before.enabled
          ? installed(before)
          : refuse(CODEX_ADD_TURNED_OFF);
      const outcome = await withPluginEffects(() =>
        installCodexPluginUnchecked(
          {
            remoteMarketplaceName: null,
            marketplacePath: selection.marketplacePath,
            pluginName: selection.pluginName,
          },
          codexProcess,
        ),
      );
      if (outcome.kind === 'dropped') return refuse(outcome.error.message);
      const after = await checkCodexPlugins()
        .then((check) => selectedOfficialStatus(check.listing, selection))
        .catch(() => null);
      const added = after
        ? after.installed && after.enabled
        : outcome.kind === 'answered';
      if (!added)
        return refuse(
          outcome.kind === 'failed'
            ? `Codex couldn't add this plugin: ${outcome.error.message}`
            : 'Codex may still be adding this plugin, or may have added it already. Refresh the marketplace to check.',
        );
      await import('../installed-items/installed-item-events')
        .then((events) => events.notifyInstalledItemsChanged())
        .catch(() => undefined);
      return installed(after ?? undefined);
    } catch (error) {
      return {
        success: false,
        error: errorMessage(error),
        ...reportInstallFailure(error, 'plugin.install_built_in'),
      };
    }
  });
}

type PluginCopyBinding = Pick<
  PluginCacheIndex['entries'][string],
  'cachePath' | 'provenance'
>;

interface PluginRepairRebound {
  status: 'rebound';
  copy?: PluginCopyBinding;
  slotBound: boolean;
}

async function pluginRepairStatus(
  marketplaceId: string,
  expected: PluginRepairIdentity & { sourceUrl: string },
  current: PluginInfo | undefined,
): Promise<{ status: 'current' | 'replaced' } | PluginRepairRebound> {
  const identity = current
    ? await resolvePluginRepairIdentity(marketplaceId, current)
    : undefined;
  const source =
    current?.facets.claude?.externalSource ?? current?.externalSource;
  const userChanged = entryChangedSince(
    expected.marketplaceId,
    expected.entryName,
    expected.userMutationGeneration,
  );
  if (
    !identity ||
    identity.marketplaceId !== expected.marketplaceId ||
    !source?.url ||
    expected.sourceUrl !== source.url
  )
    return { status: 'replaced' };
  const index = await readCacheIndex();
  const slots = [expected.entryName, identity.entryName].map(
    (entryName) => index.entries[cacheKey(marketplaceId, entryName)],
  );
  const rebound = (copy?: PluginCopyBinding): PluginRepairRebound => ({
    status: 'rebound',
    copy,
    slotBound: !!copy || slots.every((slot) => slot !== undefined),
  });
  const userCopy = userInstalledCopy(index, expected);
  if (userCopy) return rebound(userCopy);
  if (identity.entryName !== expected.entryName)
    return userChanged ? rebound() : { status: 'replaced' };
  return userChanged ||
    !samePluginRepairBinding(expected.binding, identity.binding)
    ? rebound()
    : { status: 'current' };
}

function isRequestedPluginCopy(
  indexed: PluginCacheIndex['entries'][string],
  entryName: string,
  sourceUrl: string,
): boolean {
  return (
    indexed.provenance?.marketplaceEntryName === entryName &&
    bindsPluginSource(indexed, sourceUrl)
  );
}

function bindsPluginSource(
  indexed: PluginCacheIndex['entries'][string],
  sourceUrl: string,
): boolean {
  const provenance = indexed.provenance;
  return (
    indexed.sourceUrl === sourceUrl ||
    (provenance !== undefined &&
      matchPluginSources(
        provenance.sourceUrl,
        sourceUrl,
        provenance.sourceIdentityComplete === true,
      ) !== 'different')
  );
}

async function keptSharePinnedCopy(
  target: PluginInstallTarget,
  revision: string,
  sharedPin: SharedPin,
  sourceUrl: string,
  listed: GitSubdirSource | undefined,
): Promise<PluginInfo | undefined> {
  const binding = target.prev;
  const claude = target.currentPlugin?.facets.claude;
  if (
    sharedPin !== revision ||
    (listed !== undefined && listed.path !== '') ||
    binding?.provenance?.remoteSourceRestricted !== true ||
    binding.provenance.commit?.toLowerCase() !== revision ||
    !isRequestedPluginCopy(binding, target.marketplaceEntryName, sourceUrl) ||
    claude?.cachePath !== binding.cachePath ||
    !claude.details ||
    (await getHeadCommitSha(binding.cachePath))?.toLowerCase() !== revision
  )
    return undefined;
  return verifiedClaudeCopy(target.currentPlugin, binding);
}

async function verifiedClaudeCopy(
  plugin: PluginInfo | undefined,
  binding: PluginCopyBinding | undefined = plugin?.facets.claude?.cachePath
    ? {
        cachePath: plugin.facets.claude.cachePath,
        provenance: plugin.facets.claude.provenance,
      }
    : undefined,
): Promise<PluginInfo | undefined> {
  const copy = binding?.cachePath;
  return plugin &&
    copy &&
    (await fs.promises.stat(copy).then(
      (stat) => stat.isDirectory(),
      () => false,
    )) &&
    (await isUsablePluginCopyAsync(copy, binding.provenance))
    ? { ...plugin, cachePath: copy }
    : undefined;
}

async function pluginUninstallPending(
  marketplaceId: unknown,
  pluginName: unknown,
): Promise<boolean> {
  if (typeof marketplaceId !== 'string' || typeof pluginName !== 'string')
    return false;
  const pending =
    (await readPreferencesFile()).pendingInstalledItemUninstalls ?? [];
  if (!pending.length) return false;
  const cache = readCache();
  const marketplaces = cache?.version === 2 ? cache.marketplaces : [];
  const key = installedItemKey(
    canonicalInstalledItemRef(
      { kind: 'plugin', marketplaceId, pluginName },
      marketplaces,
    ),
  );
  return pending.some(
    (entry) =>
      entry.target.kind === 'plugin' &&
      installedItemKey(
        canonicalInstalledItemRef(entry.target, marketplaces),
      ) === key,
  );
}

export function removeInstalledPluginCache(
  ...args: Parameters<typeof removeInstalledPluginCacheUnlocked>
): ReturnType<typeof removeInstalledPluginCacheUnlocked> {
  return runPluginCacheWrite(async () => {
    assertCatalogHealth();
    return removeInstalledPluginCacheUnlocked(...args);
  });
}

export function refreshInstalledPluginCatalog(
  ...args: Parameters<typeof refreshInstalledPluginCatalogUnlocked>
): ReturnType<typeof refreshInstalledPluginCatalogUnlocked> {
  return runSerializedPluginMutation(async () => {
    assertCatalogHealth();
    return refreshInstalledPluginCatalogUnlocked(...args);
  });
}

export function recordBuiltInPluginInstallError(
  ...args: Parameters<typeof recordBuiltInPluginInstallErrorUnlocked>
): ReturnType<typeof recordBuiltInPluginInstallErrorUnlocked> {
  return runSerializedPluginMutation(async () => {
    assertCatalogHealth();
    return recordBuiltInPluginInstallErrorUnlocked(...args);
  });
}

export function setClaudeInstalledItemEnabled(
  ...args: Parameters<typeof setClaudeInstalledItemEnabledUnlocked>
): ReturnType<typeof setClaudeInstalledItemEnabledUnlocked> {
  return runSerializedPluginMutation(async () => {
    assertCatalogHealth();
    return setClaudeInstalledItemEnabledUnlocked(...args);
  });
}

export interface ManagedPluginCatalogEntry {
  name: string;
  description: string;
  marketplaceName: string;
  claudeSupported: boolean;
  codexSupported: boolean;
  harnessCompatibility?: HarnessCompatibility;
}

export async function readActiveManagedPluginEntries(): Promise<
  ReadonlyMap<string, ManagedPluginCatalogEntry>
> {
  const rows = await settleAll([
    scanBuiltInMarketplace(),
    scanCuratedMarketplace(curatedMarketplaceScanDeps),
  ]);
  const result = new Map<string, ManagedPluginCatalogEntry>();
  for (const marketplace of rows) {
    if (!marketplace) continue;
    for (const plugin of marketplace.plugins) {
      const harnessCompatibility = parseHarnessCompatibility(
        plugin.harnessCompatibility,
      );
      result.set(`${marketplace.id}/${plugin.name}`, {
        name: plugin.name,
        description: plugin.description ?? '',
        marketplaceName: marketplace.name,
        claudeSupported: plugin.providerSupport.claude === 'native',
        codexSupported: plugin.providerSupport.codex !== 'none',
        ...(harnessCompatibility ? { harnessCompatibility } : {}),
      });
    }
  }
  return result;
}
