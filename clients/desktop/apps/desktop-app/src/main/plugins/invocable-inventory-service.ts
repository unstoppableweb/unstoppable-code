import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BrowserWindow } from 'electron';
import { INVOCABLE_INVENTORY_CHANNELS } from '@canopy/desktop-shared/constants/invocable-inventory-channels';
import { isOrganizationSkillSourceId } from '@canopy/desktop-shared/lib/organization-capabilities';
import type { PipelinePackageSourceDescriptor } from '@canopy/desktop-shared/node/pipelines/package-analyzer';
import type {
  InvocableInventoryCache,
  InvocableInventoryEntry,
  ListInvocableInventoryRequest,
  ListInvocableInventoryResponse,
  ResolveInvocableSelectionRequest,
  ResolveInvocableSelectionResponse,
} from '@canopy/desktop-shared/types';
import { parseClaudeJsonFile } from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import type { IPCResult } from '@canopy/execution-engine/types/pipeline';
import type { PluginProviderFacet } from '@canopy/execution-engine/types/plugins';
import type {
  CatalogInvocableInventoryResolveParams,
  InvocableInventoryClaudeProjectScope,
} from '@canopy/protocol/canopy-core';
import { readCollectionConfig } from '../collections/collection-store';
import { readInstalledItemPolicy } from '../installed-items/installed-item-policy';
import {
  loadInvocableInventoryInDaemon,
  refreshInvocableInventoryInDaemon,
  resolveInvocableSelectionInDaemon,
} from '../lib/daemon-invocable-inventory-route';
import { sendToWebContents } from '../lib/web-contents-send';
import { organizationSkillAllowed } from '../organization-capabilities/service';
import { getSkillDir, isBuiltinSourceId } from '../skills/paths';
import {
  assertSkillContextSnapshot,
  skillContextSnapshot,
  skillResourceContextEnabled,
} from '../skills/resource-lanes';
import { assertStoredSkillContext } from '../skills/skill-install-context';
import { loadMarketplacesCacheOnly } from './plugin-service';

/*
 * Thin Electron main facade for the desktop slash-invocable inventory
 * (CAN-9911). `core-daemon` is the single writer of
 * `<data>/invocable-inventory-cache.json` and executes cache reads, rebuilds,
 * and per-tab selection resolution. Electron main keeps only:
 * - BrowserWindow `invocable-inventory:changed` push fan-out and in-process
 *   subscription listeners,
 * - live Codex CLI disabled-plugin policy observation (`readInstalledItemPolicy`),
 * - unconditional organization skill authorization (`organizationSkillAllowed`)
 *   and, when `skillResourceContextEnabled()` is true, hosted workspace skill
 *   context admission (`assertStoredSkillContext`) plus Collection authorization,
 * - path-free Claude project scope hashing (`projectPathHash` + merged
 *   `.claude/settings[.local].json` overrides) when `projectPath` is given,
 * - local source-root projection for `loadPipelinePackageInventorySources()`.
 */

const MAX_CLAUDE_PROJECT_PLUGINS = 512;
const MAX_CLAUDE_PLUGIN_KEY_LENGTH = 512;
const MAX_EXTRA_DISABLED_PLUGIN_REFS = 4_096;

const inventoryChangeListeners = new Set<() => void>();
let backgroundCatchupInFlight: Promise<void> | null = null;
let lastObservedBuiltAt: string | undefined;

function success<T>(data: T): IPCResult<T> {
  return { success: true, data };
}

function failure<T>(error: string): IPCResult<T> {
  return { success: false, error };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractExtraDisabledPluginRefs(
  disabledPluginRefs: readonly {
    readonly marketplaceId: string;
    readonly pluginName: string;
  }[],
): Array<{ marketplaceId: string; pluginName: string }> {
  const seen = new Set<string>();
  const refs: Array<{ marketplaceId: string; pluginName: string }> = [];
  for (const ref of disabledPluginRefs) {
    const marketplaceId = ref.marketplaceId.trim();
    const pluginName = ref.pluginName.trim();
    if (
      !marketplaceId ||
      !pluginName ||
      marketplaceId.length > MAX_CLAUDE_PLUGIN_KEY_LENGTH ||
      pluginName.length > MAX_CLAUDE_PLUGIN_KEY_LENGTH
    ) {
      continue;
    }
    const key = `${marketplaceId}\u0000${pluginName.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (refs.length >= MAX_EXTRA_DISABLED_PLUGIN_REFS) {
      throw new Error(
        `Disabled plugin policy exceeds the ${MAX_EXTRA_DISABLED_PLUGIN_REFS}-entry protocol limit.`,
      );
    }
    refs.push({ marketplaceId, pluginName });
  }
  return refs;
}

export async function readExtraDisabledPluginRefs(): Promise<
  Array<{ marketplaceId: string; pluginName: string }>
> {
  const policy = await readInstalledItemPolicy();
  return extractExtraDisabledPluginRefs(policy.disabledPluginRefs);
}

function readClaudeProjectScope(
  projectPath: string,
): InvocableInventoryClaudeProjectScope {
  let canonical: string;
  try {
    canonical = fs.realpathSync(projectPath);
  } catch {
    canonical = path.resolve(projectPath);
  }
  const projectPathHash = createHash('sha256').update(canonical).digest('hex');
  const readEnabledPlugins = (filePath: string): Record<string, boolean> => {
    try {
      const parsed = parseClaudeJsonFile(fs.readFileSync(filePath));
      if (!isRecord(parsed) || !isRecord(parsed.enabledPlugins)) return {};
      const out: Record<string, boolean> = {};
      for (const [key, value] of Object.entries(parsed.enabledPlugins)) {
        if (
          typeof value === 'boolean' &&
          key.length > 0 &&
          key.length <= MAX_CLAUDE_PLUGIN_KEY_LENGTH
        ) {
          out[key] = value;
        }
      }
      return out;
    } catch {
      return {};
    }
  };
  const merged = {
    ...readEnabledPlugins(path.join(canonical, '.claude', 'settings.json')),
    ...readEnabledPlugins(
      path.join(canonical, '.claude', 'settings.local.json'),
    ),
  };
  const enabledPlugins: Record<string, boolean> = {};
  let count = 0;
  for (const [key, value] of Object.entries(merged)) {
    if (count >= MAX_CLAUDE_PROJECT_PLUGINS) break;
    enabledPlugins[key] = value;
    count += 1;
  }
  return {
    projectPathHash,
    enabledPlugins,
  };
}

async function filterEntriesForSkillContext(
  entries: InvocableInventoryEntry[],
): Promise<InvocableInventoryEntry[]> {
  const scopedContext = skillResourceContextEnabled();
  const snapshot = scopedContext ? await skillContextSnapshot() : null;
  const allowed = await Promise.all(
    entries.map(async (entry): Promise<boolean> => {
      if (entry.enableRef.kind !== 'skill') return true;
      return authorizeSkillRef(entry.enableRef, scopedContext);
    }),
  );
  if (snapshot !== null) {
    await assertSkillContextSnapshot(snapshot);
  }
  return entries.filter((_entry, index) => allowed[index]);
}

/**
 * The `<sourceId>/<skillName>` keys of `refs` main refuses (CAN-9911
 * chatList): organization skills it does not allow and, under the hosted
 * resource context, skills outside it; as the list filter applies them.
 */
export async function excludedInventorySkillKeys(
  refs: readonly { sourceId: string; skillName: string }[],
): Promise<string[]> {
  const scopedContext = skillResourceContextEnabled();
  const snapshot = scopedContext ? await skillContextSnapshot() : null;
  const allowed = await Promise.all(
    refs.map((ref) => authorizeSkillRef(ref, scopedContext)),
  );
  if (snapshot !== null) await assertSkillContextSnapshot(snapshot);
  return refs.flatMap((ref, index) =>
    allowed[index] ? [] : [`${ref.sourceId}/${ref.skillName}`],
  );
}

function scheduleBackgroundCatchup(priorBuiltAt: string | undefined): void {
  if (backgroundCatchupInFlight) return;
  backgroundCatchupInFlight = (async (): Promise<void> => {
    try {
      const extraDisabledPluginRefs = await readExtraDisabledPluginRefs();
      const refreshed = await refreshInvocableInventoryInDaemon({
        force: false,
        reason: 'background-catchup',
        ...(extraDisabledPluginRefs.length > 0
          ? { extraDisabledPluginRefs }
          : {}),
      });
      if (refreshed.builtAt && refreshed.builtAt !== priorBuiltAt) {
        lastObservedBuiltAt = refreshed.builtAt;
        notifyInvocableInventoryChanged();
      }
    } catch {
      // Observational only; callers still hold the last response.
    } finally {
      backgroundCatchupInFlight = null;
    }
  })();
}

export async function loadCachedInventory(): Promise<InvocableInventoryCache | null> {
  const response = await loadInvocableInventoryInDaemon({
    providerType: null,
    allowBackgroundRebuild: false,
    includeDisabled: true,
  });
  if (!response.builtAt) return null;
  return {
    version: 6,
    builtAt: response.builtAt,
    entries: response.entries,
    ...(response.inheritedFingerprint
      ? { inheritedFingerprint: response.inheritedFingerprint }
      : {}),
  };
}

export async function listInvocableInventory(
  request: ListInvocableInventoryRequest,
): Promise<IPCResult<ListInvocableInventoryResponse>> {
  try {
    const extraDisabledPluginRefs = await readExtraDisabledPluginRefs();
    const response = await loadInvocableInventoryInDaemon({
      providerType: request.providerType,
      ...(extraDisabledPluginRefs.length > 0
        ? { extraDisabledPluginRefs }
        : {}),
    });
    if (response.builtAt) {
      lastObservedBuiltAt = response.builtAt;
    }
    if (response.rebuilding || response.inheritedRecheckPending) {
      scheduleBackgroundCatchup(response.builtAt ?? lastObservedBuiltAt);
    }
    const entries = await filterEntriesForSkillContext(response.entries);
    return success({
      entries,
      stale: response.stale,
      rebuilding: response.rebuilding,
      ...(response.builtAt ? { builtAt: response.builtAt } : {}),
    });
  } catch (error) {
    return failure(errorMessage(error));
  }
}

export async function refreshInvocableInventory(
  reason = 'manual',
): Promise<IPCResult<ListInvocableInventoryResponse>> {
  try {
    const priorBuiltAt = lastObservedBuiltAt;
    const extraDisabledPluginRefs = await readExtraDisabledPluginRefs();
    const response = await refreshInvocableInventoryInDaemon({
      reason,
      force: true,
      ...(extraDisabledPluginRefs.length > 0
        ? { extraDisabledPluginRefs }
        : {}),
    });
    if (response.builtAt && response.builtAt !== priorBuiltAt) {
      lastObservedBuiltAt = response.builtAt;
      notifyInvocableInventoryChanged();
    }
    const entries = await filterEntriesForSkillContext(response.entries);
    return success({
      entries,
      stale: response.stale,
      rebuilding: response.rebuilding,
      ...(response.builtAt ? { builtAt: response.builtAt } : {}),
    });
  } catch (error) {
    return failure(errorMessage(error));
  }
}

function facetRoot(facet: PluginProviderFacet): string | null {
  const installedRoot = facet.cachePath || facet.installLocation;
  if (installedRoot) return path.resolve(installedRoot);
  return facet.sourcePath && path.isAbsolute(facet.sourcePath)
    ? path.resolve(facet.sourcePath)
    : null;
}

function memberPathForEntry(
  entry: InvocableInventoryEntry,
  facet: PluginProviderFacet,
): string | null {
  const details = facet.details;
  if (!details) return null;
  if (entry.kind === 'plugin_skill') {
    const skill = details.skills.find((item) => item.name === entry.name);
    return skill?.path ?? null;
  }
  const sourceName = entry.sourceName ?? entry.name;
  return (
    details.commands.find((item) => item.name === sourceName)?.filePath ?? null
  );
}

/**
 * The invocable inventory a package analysis resolves against: refreshed when
 * missing or stale, with the skills this person's resource context refuses
 * removed. Also what the load asked the daemon for, so core-daemon's own
 * analysis (CAN-9911 `analyzeSubject`) reads the same inventory.
 */
export async function loadPipelinePackageInventory(): Promise<{
  inventory: InvocableInventoryCache;
  includeDisabled: boolean;
  extraDisabledPluginRefs: Array<{ marketplaceId: string; pluginName: string }>;
}> {
  const scopedContext = skillResourceContextEnabled();
  const extraDisabledPluginRefs = scopedContext
    ? await readExtraDisabledPluginRefs()
    : [];
  const priorBuiltAt = lastObservedBuiltAt;
  let response = await loadInvocableInventoryInDaemon({
    providerType: null,
    allowBackgroundRebuild: false,
    includeDisabled: !scopedContext,
    ...(extraDisabledPluginRefs.length > 0 ? { extraDisabledPluginRefs } : {}),
  });
  if (!response.builtAt || response.stale) {
    const refreshed = await refreshInvocableInventoryInDaemon({
      reason: 'pipeline-package-analysis',
      force: true,
      ...(extraDisabledPluginRefs.length > 0
        ? { extraDisabledPluginRefs }
        : {}),
    });
    if (refreshed.builtAt && refreshed.builtAt !== priorBuiltAt) {
      lastObservedBuiltAt = refreshed.builtAt;
      notifyInvocableInventoryChanged();
    }
    response = scopedContext
      ? refreshed
      : await loadInvocableInventoryInDaemon({
          providerType: null,
          allowBackgroundRebuild: false,
          includeDisabled: true,
        });
  }
  const entries = await filterEntriesForSkillContext(response.entries);
  return {
    inventory: {
      version: 6,
      builtAt: response.builtAt ?? new Date().toISOString(),
      entries,
      ...(response.inheritedFingerprint
        ? { inheritedFingerprint: response.inheritedFingerprint }
        : {}),
    },
    includeDisabled: !scopedContext,
    extraDisabledPluginRefs,
  };
}

/**
 * Resolve the cached invocation inventory to authoritative local source roots.
 * These paths stay in Electron main and are never serialized to the renderer.
 */
export async function loadPipelinePackageInventorySources(): Promise<{
  inventory: InvocableInventoryCache;
  sources: Record<string, PipelinePackageSourceDescriptor>;
}> {
  const { inventory } = await loadPipelinePackageInventory();
  const sources: Record<string, PipelinePackageSourceDescriptor> = {};
  const marketplacesResult = await loadMarketplacesCacheOnly();
  const marketplaces = marketplacesResult.success
    ? (marketplacesResult.data?.marketplaces ?? [])
    : [];

  for (const entry of inventory.entries) {
    if (entry.enableRef.kind === 'skill') {
      const builtin = isBuiltinSourceId(entry.enableRef.sourceId);
      sources[entry.id] = {
        sourceRoot: getSkillDir(
          entry.enableRef.sourceId,
          entry.enableRef.skillName,
        ),
        memberPath: '.',
        sourceVisibility: builtin ? 'builtin' : 'local',
        runtimeKind: 'standalone_skill',
        rootName: entry.enableRef.skillName,
      };
      continue;
    }
    if (entry.enableRef.kind === 'none') continue;

    const pluginRef = entry.enableRef;
    const marketplace = marketplaces.find(
      (item) => item.id === pluginRef.marketplaceId,
    );
    const plugin = marketplace?.plugins.find(
      (item) => item.name.toLowerCase() === pluginRef.pluginName.toLowerCase(),
    );
    if (!marketplace || !plugin) continue;
    const facet =
      entry.provider === 'codex'
        ? (plugin.facets.codex ?? plugin.facets.codexCompatibility)
        : plugin.facets.claude;
    if (!facet) continue;
    const sourceRoot = facetRoot(facet);
    const memberPath = memberPathForEntry(entry, facet);
    if (!sourceRoot || !memberPath) continue;
    sources[entry.id] = {
      sourceRoot,
      memberPath: path.isAbsolute(memberPath)
        ? path.relative(sourceRoot, memberPath)
        : memberPath,
      sourceVisibility: plugin.builtIn
        ? 'builtin'
        : plugin.curated
          ? 'public'
          : 'private',
      runtimeKind: 'plugin_fragment',
      rootName: facet.name || plugin.name,
    };
  }
  return { inventory, sources };
}

export function refreshInvocableInventoryAfterMutation(reason: string): void {
  void refreshInvocableInventory(reason).catch(() => {
    // Daemon preserves the last good cache when a rebuild fails.
  });
}

/**
 * Main-process counterpart of the renderer `invocable-inventory:changed`
 * push: fires after every completed rebuild so services that mirror the
 * inventory elsewhere (the cloud inventory sync, CAN-2830) can react without
 * a BrowserWindow. Listener failures never affect the rebuild.
 */
export function subscribeInvocableInventoryChanges(
  listener: () => void,
): () => void {
  inventoryChangeListeners.add(listener);
  return (): void => {
    inventoryChangeListeners.delete(listener);
  };
}

export function notifyInvocableInventoryChanged(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      sendToWebContents(
        window.webContents,
        INVOCABLE_INVENTORY_CHANNELS.CHANGED,
      );
    }
  }
  inventoryChangeListeners.forEach((listener): void => {
    try {
      listener();
    } catch {
      // Observational only; see subscribeInvocableInventoryChanges.
    }
  });
}

async function authorizeSkillRef(
  ref: {
    readonly sourceId: string;
    readonly skillName: string;
  },
  scopedContext: boolean,
): Promise<boolean> {
  if (isOrganizationSkillSourceId(ref.sourceId)) {
    return organizationSkillAllowed(undefined, {
      sourceId: ref.sourceId,
      skillName: ref.skillName,
    });
  }
  if (!scopedContext) return true;
  try {
    await assertStoredSkillContext(`${ref.sourceId}/${ref.skillName}`);
    return true;
  } catch {
    return false;
  }
}

function entryKindMatchesEnableRef(entry: InvocableInventoryEntry): boolean {
  if (entry.kind === 'skill') return entry.enableRef.kind === 'skill';
  if (entry.kind === 'plugin_skill' || entry.kind === 'plugin_command') {
    return entry.enableRef.kind === 'plugin';
  }
  if (entry.kind === 'inherited_skill' || entry.kind === 'inherited_command') {
    return entry.enableRef.kind === 'none';
  }
  return false;
}

export async function resolveInvocableSelection(
  request: ResolveInvocableSelectionRequest,
): Promise<IPCResult<ResolveInvocableSelectionResponse>> {
  try {
    return success(
      await resolveInvocableSelectionInDaemon(
        await invocableResolveParams(request),
      ),
    );
  } catch (error) {
    return failure(errorMessage(error));
  }
}

/** The daemon resolve request for one row from what only main reads (CAN-9911); throws when refused. */
export async function invocableResolveParams(
  request: ResolveInvocableSelectionRequest,
): Promise<CatalogInvocableInventoryResolveParams> {
  // The block keeps the body as resolveInvocableSelection wrote it.
  {
    if (!entryKindMatchesEnableRef(request.entry)) {
      throw new Error('Inventory row kind does not match its reference.');
    }

    const policy = await readInstalledItemPolicy();
    const extraDisabledPluginRefs = extractExtraDisabledPluginRefs(
      policy.disabledPluginRefs,
    );

    const scopedContext = skillResourceContextEnabled();
    const snapshot = scopedContext ? await skillContextSnapshot() : null;

    if (request.entry.enableRef.kind === 'skill') {
      const entryAllowed = await authorizeSkillRef(
        request.entry.enableRef,
        scopedContext,
      );
      if (!entryAllowed) {
        throw new Error('Selected skill is not available in this context.');
      }
    }

    // Expand selected Collections through the trusted Electron host
    // (`readCollectionConfig`) so hosted Collection authorization,
    // shared-source access, disabled-collection policy, and skill context
    // admission all apply before the request reaches `core-daemon`.
    // Preserve session collision ordering: direct selections, then the
    // selected entry (matching `withSelectionEntry`), then enabled Collection
    // members.
    const rawCollectionIds = Array.from(
      new Set([
        ...(request.selections.collectionIds ?? []),
        ...(request.selections.bundleIds ?? []),
      ]),
    );
    const mergedSkillRefs: Array<{ sourceId: string; skillName: string }> = [
      ...request.selections.skillRefs.map((ref) => ({
        sourceId: ref.sourceId,
        skillName: ref.skillName,
      })),
    ];
    const mergedPluginRefs: Array<{
      marketplaceId: string;
      pluginName: string;
    }> = [
      ...request.selections.pluginRefs.map((ref) => ({
        marketplaceId: ref.marketplaceId,
        pluginName: ref.pluginName,
      })),
    ];
    const seenSkillKeys = new Set(
      mergedSkillRefs.map((ref) => `${ref.sourceId}/${ref.skillName}`),
    );
    const seenPluginKeys = new Set(
      mergedPluginRefs.map(
        (ref) => `${ref.marketplaceId}\u0000${ref.pluginName.toLowerCase()}`,
      ),
    );
    if (request.entry.enableRef.kind === 'skill') {
      const key = `${request.entry.enableRef.sourceId}/${request.entry.enableRef.skillName}`;
      if (!seenSkillKeys.has(key)) {
        seenSkillKeys.add(key);
        mergedSkillRefs.push({
          sourceId: request.entry.enableRef.sourceId,
          skillName: request.entry.enableRef.skillName,
        });
      }
    } else if (request.entry.enableRef.kind === 'plugin') {
      const key = `${request.entry.enableRef.marketplaceId}\u0000${request.entry.enableRef.pluginName.toLowerCase()}`;
      if (!seenPluginKeys.has(key)) {
        seenPluginKeys.add(key);
        mergedPluginRefs.push({
          marketplaceId: request.entry.enableRef.marketplaceId,
          pluginName: request.entry.enableRef.pluginName,
        });
      }
    }

    for (const collectionId of rawCollectionIds) {
      if (policy.isDisabled({ kind: 'collection', collectionId })) continue;
      let config;
      try {
        config = await readCollectionConfig(collectionId);
      } catch {
        continue;
      }
      if (!config) continue;
      for (const ref of config.collection.skills) {
        const key = `${ref.sourceId}/${ref.skillName}`;
        if (seenSkillKeys.has(key)) continue;
        seenSkillKeys.add(key);
        mergedSkillRefs.push({
          sourceId: ref.sourceId,
          skillName: ref.skillName,
        });
      }
      for (const ref of config.collection.plugins) {
        const key = `${ref.marketplaceId}\u0000${ref.pluginName.toLowerCase()}`;
        if (seenPluginKeys.has(key)) continue;
        seenPluginKeys.add(key);
        mergedPluginRefs.push({
          marketplaceId: ref.marketplaceId,
          pluginName: ref.pluginName,
        });
      }
    }

    const excludedSkillKeys: string[] = [];
    const authorizedSkillRefs: Array<{ sourceId: string; skillName: string }> =
      [];
    for (const ref of mergedSkillRefs) {
      const key = `${ref.sourceId}/${ref.skillName}`;
      if (await authorizeSkillRef(ref, scopedContext)) {
        authorizedSkillRefs.push(ref);
      } else {
        excludedSkillKeys.push(key);
      }
    }
    if (snapshot !== null) {
      await assertSkillContextSnapshot(snapshot);
    }

    const claudeProjectScope = request.projectPath
      ? readClaudeProjectScope(request.projectPath)
      : undefined;
    return {
      providerType: request.providerType,
      entry: request.entry,
      selections: {
        collectionIds: [],
        skillRefs: authorizedSkillRefs,
        pluginRefs: mergedPluginRefs,
        ...(request.selections.mcpServerRefs
          ? { mcpServerRefs: request.selections.mcpServerRefs }
          : {}),
        ...(request.selections.mcpHttpAuthPreferences
          ? {
              mcpHttpAuthPreferences: request.selections.mcpHttpAuthPreferences,
            }
          : {}),
        ...(request.selections.unresolvedCapabilities
          ? {
              unresolvedCapabilities: request.selections.unresolvedCapabilities,
            }
          : {}),
      },
      ...(request.chatTombstones
        ? { chatTombstones: request.chatTombstones }
        : {}),
      ...(claudeProjectScope ? { claudeProjectScope } : {}),
      ...(excludedSkillKeys.length > 0 ? { excludedSkillKeys } : {}),
      ...(extraDisabledPluginRefs.length > 0
        ? { extraDisabledPluginRefs }
        : {}),
    };
  }
}
