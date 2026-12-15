import { pluginHarnessCompatibility } from '@canopy/plugin-interop/harness-compatibility';
import {
  companionKeysLinkedElsewhere,
  harnessInstallItemKey,
  type HarnessInstallItemRef,
  type ItemCompanionLinks,
  type ItemHarnessCompanion,
  type ItemHarnessInstalls,
  type MarketplaceInfo,
  type PluginInfo,
  UNINSTALL_REMOVES_COMPANIONS,
} from '@canopy/protocol/plugins';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { confirmSetUpHarnesses } from '../lib/confirm-set-up-harnesses';
import {
  forgetHarnessCopyFingerprints,
  harnessCopyFingerprint,
} from '../lib/harness-copy-fingerprint';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  createItemHarnessInstallStore,
  createItemHarnessStagers,
  pluginSessionFacts,
  noteItemUninstalled,
  resyncItemHarnessInstalls,
  servedItemHarnessInstalls,
  skillFolderOrNull,
  type HarnessCopy,
  type HarnessCopyFacts,
  type ItemHarnessInstallDeps,
  type ItemHarnessInstallStore,
  type PluginMemberCounter,
  type StagedItem,
  type StagedPlugin,
  withPluginHarnessInstalls,
} from './harness-installs';
import {
  AUTOMATIC_COMPANION_INSTALLS,
  companionDecisionFromCatalog,
  companionRelatedKeys,
  type CompanionDecision,
} from './plugin-companions';
import {
  cursorSkillSourceDir,
  discoverCursorPluginMembers,
  loadPluginManifest,
  readPluginMcpConfigObjects,
  resolvePluginInfoPath,
  resolveSelectedSkillDirectory,
} from './plugin-resolver';
import { discoverPluginSkills } from './plugin-members';
import { sessionHttpMcpHost } from './stand-ins';
import {
  forgetPluginStandIn,
  pluginStandInHooks,
  withServedStandIns,
} from './stand-in-runtime';
import { loadMarketplacesCacheOnly } from './plugin-service';
import { enqueueDetachedPluginMutation } from './plugin-mutation-queue';

// ---------------------------------------------------------------------------
// Production wiring for one Add for every harness, for plugins and skills
// (CAN-6816): reads an installed item the way each harness's session reads
// it. Nothing here installs, downloads or writes anything but the record.
// ---------------------------------------------------------------------------

export { withPluginHarnessInstalls };

/** Shared by the IPC handlers and the Claude session resolver. */
export const itemHarnessInstallStore: ItemHarnessInstallStore =
  createItemHarnessInstallStore();

const countPluginMembers: PluginMemberCounter = (
  pluginPath,
  provider,
  target,
) => {
  const manifest = loadPluginManifest(pluginPath, provider);
  const mcpServers = Object.keys(
    readPluginMcpConfigObjects(pluginPath, manifest),
  ).length;
  const members =
    target === 'claude'
      ? discoverPluginSkills(pluginPath, manifest).length
      : discoverCursorPluginMembers(pluginPath, provider).length;
  return members + mcpServers;
};

/**
 * The hosts of the http MCP servers an installed copy bundles, read from its
 * own manifest and MCP table the way a session reads them (CAN-6818). A copy
 * that is missing, or whose table can't be read, loads none in a session
 * either (the resolver reads it the same way), so none stands in.
 */
function installedMcpHosts(
  folder: string | null,
  provider: 'claude' | 'codex',
): string[] {
  if (folder === null) return [];
  try {
    const servers = readPluginMcpConfigObjects(
      folder,
      loadPluginManifest(folder, provider),
    );
    return Object.values(servers).flatMap((server) => {
      const host = sessionHttpMcpHost(server);
      return host === undefined ? [] : [host];
    });
  } catch {
    return [];
  }
}

function loadStagedSkill(item: {
  sourceId: string;
  skillName: string;
}): StagedItem | undefined {
  const warnings: string[] = [];
  const dir = resolveSelectedSkillDirectory(item, warnings);
  const folder = dir === null ? null : skillFolderOrNull(dir);
  if (folder === null) return undefined;
  return {
    kind: 'skill',
    dir: folder,
    cursorDir: cursorSkillSourceDir(item, warnings),
  };
}

/**
 * A plugin row as each harness's session finds it on disk. `install` lets
 * the resolver put back an external plugin's missing copy, as a session
 * does; otherwise nothing is installed and a missing copy stays missing.
 */
async function stagedPluginFrom(
  plugin: PluginInfo,
  marketplace: MarketplaceInfo,
  install = false,
  /**
   * Serving rows (CAN-6817): a plugin whose every copy is gone is still
   * staged, with no folders, so its harnesses read as removed. Installing
   * and checking treat it as not installed.
   */
  keepWithoutCopies = false,
): Promise<StagedPlugin | undefined> {
  const folder = async (
    provider: 'claude' | 'codex',
  ): Promise<string | null> =>
    plugin.facets[provider]
      ? resolvePluginInfoPath(plugin, marketplace, [], install, provider)
      : null;
  const [claudePath, codexPath] = await Promise.all([
    folder('claude'),
    folder('codex'),
  ]);
  if (claudePath === null && codexPath === null && !keepWithoutCopies)
    return undefined;
  return {
    kind: 'plugin',
    claudePath,
    codexPath,
    codexCompatDisabled: plugin.codexCompatDisabled === true,
    ...pluginSessionFacts(plugin),
    mcpHosts: {
      claude: installedMcpHosts(claudePath, 'claude'),
      codex: installedMcpHosts(codexPath, 'codex'),
    },
    compatibility: pluginHarnessCompatibility(plugin),
  };
}

async function findPluginRow(item: {
  marketplaceId: string;
  pluginName: string;
}): Promise<{ plugin: PluginInfo; marketplace: MarketplaceInfo } | undefined> {
  const result = await loadMarketplacesCacheOnly();
  const marketplace = result.success
    ? result.data?.marketplaces.find((entry) => entry.id === item.marketplaceId)
    : undefined;
  const plugin = marketplace?.plugins.find(
    (entry) => entry.name.toLowerCase() === item.pluginName.toLowerCase(),
  );
  return marketplace && plugin ? { plugin, marketplace } : undefined;
}

async function loadStagedItem(
  item: HarnessInstallItemRef,
): Promise<StagedItem | undefined> {
  if (item.kind === 'skill') return loadStagedSkill(item);
  const row = await findPluginRow(item);
  return row === undefined
    ? undefined
    : stagedPluginFrom(row.plugin, row.marketplace);
}

/**
 * The version a copy's manifest names, and its digest (CAN-6817). `fresh`
 * for a digest that is saved; serving rows may reuse a recent one.
 */
function readCopyFacts(
  copy: HarnessCopy,
  fresh: boolean,
): HarnessCopyFacts | undefined {
  const fingerprint = harnessCopyFingerprint(copy.folder, { fresh });
  if (fingerprint === undefined) return undefined;
  if (copy.provider === 'skill') return { fingerprint };
  let version: string | undefined;
  try {
    const named = loadPluginManifest(copy.folder, copy.provider)?.version;
    version = typeof named === 'string' && named.trim() ? named : undefined;
  } catch {
    version = undefined;
  }
  return { fingerprint, ...(version !== undefined ? { version } : {}) };
}

const describeCopy = (copy: HarnessCopy): HarnessCopyFacts | undefined =>
  readCopyFacts(copy, true);
const describeServedCopy = (copy: HarnessCopy): HarnessCopyFacts | undefined =>
  readCopyFacts(copy, false);

/** Try again's repair: an external plugin's copy, put back (CAN-6817). */
async function restoreItem(item: HarnessInstallItemRef): Promise<void> {
  if (item.kind !== 'plugin') return;
  try {
    const row = await findPluginRow(item);
    if (row !== undefined)
      await stagedPluginFrom(row.plugin, row.marketplace, true);
  } catch (error) {
    // The check after this records what is still missing.
    logMainProcessWarn(
      '[harness-installs]',
      `Could not restore a plugin's files: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    forgetHarnessCopyFingerprints();
  }
}

/**
 * Main's companion decision for one plugin (CAN-9832), from the served
 * snapshot the renderer's load channels return (records included), so its
 * rows are the ones the Works with promise read. Undefined with the flag
 * off, for a skill, or when the catalog or records can't be read: then the
 * item is staged for every harness and no copy is chosen.
 */
export async function companionDecision(
  item: HarnessInstallItemRef,
): Promise<CompanionDecision | undefined> {
  if (!AUTOMATIC_COMPANION_INSTALLS || item.kind !== 'plugin') return undefined;
  try {
    const cache = await loadMarketplacesCacheOnly();
    if (!cache.success || cache.data === undefined) return undefined;
    const { marketplaces } = cache.data;
    const records = await itemHarnessInstallStore.read();
    // Served the way the load channels serve them, for the listings the rule
    // reads (the item and its same-name copies); the rest go as saved.
    const related = companionRelatedKeys(marketplaces, item);
    const served = await servedPluginHarnessInstalls(
      Object.fromEntries(
        Object.entries(records).filter(([key]) => related.has(key)),
      ),
      marketplaces,
    );
    return companionDecisionFromCatalog(
      withPluginHarnessInstalls(cache.data, { ...records, ...served })
        .marketplaces,
      item,
      records,
    );
  } catch (error) {
    // Fails open to staging every harness, as before CAN-9832.
    logMainProcessWarn(
      '[harness-installs]',
      `Could not read the native copies for an Add: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

export const itemHarnessInstallDeps: ItemHarnessInstallDeps = {
  store: itemHarnessInstallStore,
  loadItem: loadStagedItem,
  stagers: createItemHarnessStagers(countPluginMembers),
  now: () => new Date().toISOString(),
  confirmedSetUpHarnesses: confirmSetUpHarnesses,
  describeCopy,
  restoreItem,
  standIns: pluginStandInHooks,
  companionServed: async (item) =>
    (await companionDecision(item))?.served ?? new Set(),
};

// ---------------------------------------------------------------------------
// Keeping records in sync (CAN-6817).
// ---------------------------------------------------------------------------

/**
 * The records to serve with plugin rows: each one with copies changed or
 * removed outside the app flagged (see `servedItemHarnessInstalls`). For a
 * row that cannot be read, records go as saved.
 */
export async function servedPluginHarnessInstalls(
  records: Readonly<Record<string, ItemHarnessInstalls>>,
  marketplaces: readonly MarketplaceInfo[],
): Promise<Record<string, ItemHarnessInstalls>> {
  const served: Record<string, ItemHarnessInstalls> = { ...records };
  const staged = new Map<string, StagedPlugin>();
  if (Object.keys(records).length === 0) return served;
  for (const marketplace of marketplaces)
    for (const plugin of marketplace.plugins) {
      const key = harnessInstallItemKey({
        kind: 'plugin',
        marketplaceId: marketplace.id,
        pluginName: plugin.name,
      });
      const record = Object.prototype.hasOwnProperty.call(records, key)
        ? records[key]
        : undefined;
      if (record === undefined) continue;
      try {
        const current = await stagedPluginFrom(
          plugin,
          marketplace,
          false,
          true,
        );
        if (current !== undefined) staged.set(key, current);
        served[key] = servedItemHarnessInstalls(
          record,
          current,
          describeServedCopy,
        );
      } catch (error) {
        // Unknown is not changed: the record goes as saved.
        logMainProcessWarn(
          '[harness-installs]',
          `Could not check a plugin's copies: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  // What the publisher's MCP server did where it stands in for a ChatGPT
  // app (CAN-6818).
  return withServedStandIns(served, staged);
}

/**
 * After an update the user started (CAN-6817): every recorded harness of
 * these items is checked against the version now installed. `plugins` picks
 * the installed plugins to sync by marketplace (`undefined` for every
 * marketplace). Errors are logged, never thrown: the update itself already
 * succeeded, and the row shows any copy left out of date with Try again.
 */
export async function resyncHarnessInstallsAfterUpdate(target: {
  readonly plugins?: {
    readonly marketplaceId?: string;
    readonly name?: string;
  };
  readonly skills?: readonly { sourceId: string; skillName: string }[];
}): Promise<void> {
  try {
    // Rows served next read the updated copies, not a digest from before.
    forgetHarnessCopyFingerprints();
    const items: HarnessInstallItemRef[] = (target.skills ?? []).map(
      (skill) => ({ kind: 'skill', ...skill }),
    );
    if (target.plugins !== undefined) {
      const { marketplaceId, name } = target.plugins;
      const result = await loadMarketplacesCacheOnly();
      // Unreadable is not empty: say so, and leave the records as they are
      // (the rows show any copy left out of date).
      if (!result.success || result.data === undefined)
        logMainProcessWarn(
          '[harness-installs]',
          'Could not read the plugin catalog to update install records.',
        );
      for (const marketplace of result.success
        ? (result.data?.marketplaces ?? [])
        : [])
        if (marketplaceId === undefined || marketplace.id === marketplaceId)
          for (const plugin of marketplace.plugins)
            if (
              name === undefined ||
              plugin.name.toLowerCase() === name.toLowerCase()
            )
              items.push({
                kind: 'plugin',
                marketplaceId: marketplace.id,
                pluginName: plugin.name,
              });
    }
    for (const item of items)
      await resyncItemHarnessInstalls(itemHarnessInstallDeps, item).catch(
        (error: unknown) => {
          logMainProcessWarn(
            '[harness-installs]',
            `Could not update an install record: ${error instanceof Error ? error.message : String(error)}`,
          );
        },
      );
  } catch (error) {
    logMainProcessWarn(
      '[harness-installs]',
      `Could not update install records after an update: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** What one item's uninstall did with the copies its Add linked (CAN-9832). */
export interface CompanionRemovalReport {
  /** Copies uninstalled with the item, or found already gone. */
  readonly removed: readonly ItemHarnessCompanion['item'][];
  /** Copies still installed; their links stay on the item's record. */
  readonly failed: readonly ItemHarnessCompanion['item'][];
}

/** The parent uninstall's authority, carried into each copy's uninstall. */
export interface CompanionRemovalAdmission {
  readonly context?: WorkspaceContext;
  readonly validateCurrent?: () => Promise<void>;
  /**
   * The copies the uninstall confirmation listed. Only these may go; every
   * other copy stays installed as its own item. Never carried into a copy's
   * own uninstall.
   */
  readonly companions?: readonly ItemHarnessCompanion['item'][];
}

const NO_COMPANION_REMOVALS: CompanionRemovalReport = {
  removed: [],
  failed: [],
};

// Items whose forget is running, by record key. The serialized slot runs one
// uninstall chain at a time, so a copy that links its own parent back (P→X→P)
// finds that parent here and leaves it to the uninstall already removing it.
const forgettingItems = new Set<string>();

/**
 * An uninstalled plugin or skill is uninstalled for every harness, so its
 * record goes too (CAN-6817). Checks still running for it discard their
 * results; a removal the disk refuses is retried, and until it lands every
 * read in this process leaves the record out. With
 * `UNINSTALL_REMOVES_COMPANIONS` on, the linked copies the confirmation
 * listed (`admission.companions`) are removed in this same serialized slot
 * (CAN-9832) and the report says which ones went and which stayed. Never
 * throws: the uninstall itself already happened.
 */
export async function forgetItemHarnessInstalls(
  item: HarnessInstallItemRef,
  admission: CompanionRemovalAdmission = {},
): Promise<CompanionRemovalReport> {
  const key = harnessInstallItemKey(item);
  // Taken before the record is read: a copy the user adds on its own, or an
  // Add claims again, after this point keeps its install when the copies
  // are removed.
  const ownership = snapshotCompanionOwnership();
  const records = await itemHarnessInstallStore
    .read()
    .catch((): undefined => undefined);
  const cascades = UNINSTALL_REMOVES_COMPANIONS && item.kind === 'plugin';
  const confirmed = new Set(
    (cascades ? (admission.companions ?? []) : []).map(harnessInstallItemKey),
  );
  const links = (records?.[key]?.companions ?? []).filter((entry) =>
    confirmed.has(harnessInstallItemKey(entry.item)),
  );
  noteItemUninstalled(key);
  // Only an MCP server the plugin added for its ChatGPT app goes with it.
  if (item.kind === 'plugin') await forgetPluginStandIn(key);
  let report = NO_COMPANION_REMOVALS;
  if (records === undefined) {
    logMainProcessWarn(
      '[harness-installs]',
      'Could not read install records; linked copies stay installed.',
    );
    // Unknown links: every confirmed copy stays and is reported, and the
    // record keeps all its links.
    if (cascades) {
      report = { removed: [], failed: admission.companions ?? [] };
      await settleCompanionRemovals(key, 'all');
      return report;
    }
  }
  forgettingItems.add(key);
  try {
    if (links.length > 0)
      report = await removeItemCompanions(key, links, ownership, admission);
  } finally {
    forgettingItems.delete(key);
  }
  // A plugin that was another item's copy is gone, so no item links it.
  if (item.kind === 'plugin')
    for (const [recordKey, record] of Object.entries(records ?? {}))
      if (
        recordKey !== key &&
        (record.companions ?? []).some(
          (entry) => harnessInstallItemKey(entry.item) === key,
        )
      )
        await settleCompanionLinks(recordKey, (link) => link !== key);
  await settleCompanionRemovals(
    key,
    new Set(report.failed.map(harnessInstallItemKey)),
  );
  return report;
}

/**
 * The linked copies an uninstall of `item` would send as its `companions`,
 * for an agent's approval prompt (CAN-9864): the copies its saved links name
 * that no other item links, with no Add of their own in flight, installed by
 * a provider or by their own record, in key order. The same reads
 * `removeItemCompanions` repeats inside the slot, so main never removes a
 * copy outside this list; it may still keep one (claimed since). `undefined`
 * when the records or installed plugins can't be read: the caller cannot say
 * what the uninstall removes. Empty for anything but a plugin, or with
 * `UNINSTALL_REMOVES_COMPANIONS` off.
 */
export async function linkedCopiesForUninstall(
  item: HarnessInstallItemRef,
): Promise<ItemHarnessCompanion[] | undefined> {
  if (!UNINSTALL_REMOVES_COMPANIONS || item.kind !== 'plugin') return [];
  const key = harnessInstallItemKey(item);
  const records = await itemHarnessInstallStore
    .read()
    .catch((): undefined => undefined);
  if (records === undefined) return undefined;
  const links = records[key]?.companions ?? [];
  if (links.length === 0) return [];
  const { listInstalledPluginRefs } =
    await import('../installed-items/installed-item-service');
  const installed = await listInstalledPluginRefs().catch(
    (): undefined => undefined,
  );
  if (installed === undefined) return undefined;
  const installedKeys = new Set(installed.map(harnessInstallItemKey));
  const linkedElsewhere = companionKeysLinkedElsewhere(
    key,
    companionLinksOf(records),
  );
  const copies = new Map<string, ItemHarnessCompanion>();
  for (const link of links) {
    const copyKey = harnessInstallItemKey(link.item);
    if (
      copyKey === key ||
      copies.has(copyKey) ||
      linkedElsewhere.has(copyKey) ||
      companionInstallInFlight(copyKey) ||
      !(
        installedKeys.has(copyKey) ||
        Object.keys(records[copyKey]?.harnesses ?? {}).length > 0
      )
    )
      continue;
    copies.set(copyKey, link);
  }
  return [...copies]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, link]) => link);
}

/**
 * Removes an uninstalled item's linked copies, one at a time in key order,
 * inline in the item's serialized slot: never through
 * `enqueueDetachedPluginMutation`, which the slot would wait on forever.
 * Right before each copy it re-reads who links it and whether it is still
 * installed. A copy the item no longer links, another item links, or one
 * claimed since `ownership` (the user's own Add, or an Add adopting it), is
 * kept and its link is let go. Each copy's uninstall carries the parent's
 * scope and authority, never its confirmed copies.
 */
async function removeItemCompanions(
  parentKey: string,
  links: readonly ItemHarnessCompanion[],
  ownership: CompanionOwnershipSnapshot,
  admission: CompanionRemovalAdmission,
): Promise<CompanionRemovalReport> {
  const { installedItemService, listInstalledPluginRefs } =
    await import('../installed-items/installed-item-service');
  const own: CompanionRemovalAdmission = {
    ...(admission.context !== undefined ? { context: admission.context } : {}),
    ...(admission.validateCurrent !== undefined
      ? { validateCurrent: admission.validateCurrent }
      : {}),
  };
  const copies = new Map(
    links.map((entry) => [harnessInstallItemKey(entry.item), entry.item]),
  );
  const removed: ItemHarnessCompanion['item'][] = [];
  const failed: ItemHarnessCompanion['item'][] = [];
  for (const [key, copy] of [...copies].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    if (forgettingItems.has(key)) continue;
    const records = await itemHarnessInstallStore
      .read()
      .catch((): undefined => undefined);
    const installed = await listInstalledPluginRefs().catch(
      (): undefined => undefined,
    );
    // Unreadable state keeps the copy and its link.
    if (records === undefined || installed === undefined) {
      failed.push(copy);
      continue;
    }
    if (
      !(records[parentKey]?.companions ?? []).some(
        (entry) => harnessInstallItemKey(entry.item) === key,
      ) ||
      claimedSince(key, ownership) ||
      companionInstallInFlight(key) ||
      companionKeysLinkedElsewhere(parentKey, companionLinksOf(records)).has(
        key,
      )
    )
      continue;
    if (!installed.some((ref) => harnessInstallItemKey(ref) === key)) {
      // Installed only through its own record (an inline marketplace listing
      // no provider installed): the record is the install, so forgetting it
      // is the uninstall, the same forget an item's uninstall ends with.
      if (Object.keys(records[key]?.harnesses ?? {}).length > 0) {
        // Admission is re-checked right before the forget, as the provider
        // path's uninstall does: a scope change mid-uninstall keeps the copy.
        try {
          await admission.validateCurrent?.();
        } catch {
          failed.push(copy);
          continue;
        }
        await forgetItemHarnessInstalls(copy, own);
        const after = await itemHarnessInstallStore
          .read()
          .catch((): undefined => undefined);
        (after !== undefined && after[key] === undefined
          ? removed
          : failed
        ).push(copy);
        continue;
      }
      // Already gone: nothing to uninstall (a scoped uninstall refuses an
      // absent target).
      removed.push(copy);
      continue;
    }
    try {
      const result = await installedItemService.uninstall(
        {
          target: {
            kind: 'plugin',
            marketplaceId: copy.marketplaceId,
            pluginName: copy.pluginName,
          },
          ...(admission.context !== undefined
            ? { context: admission.context }
            : {}),
        },
        admission.validateCurrent
          ? {
              requestedScope: admission.context ?? null,
              validateCurrent: admission.validateCurrent,
            }
          : undefined,
      );
      // Its own target, not any copy its own uninstall removed in turn.
      (result.removed.some(
        (target) =>
          target.kind === 'plugin' && harnessInstallItemKey(target) === key,
      )
        ? removed
        : failed
      ).push(copy);
    } catch {
      failed.push(copy);
    }
  }
  if (failed.length > 0)
    logMainProcessWarn(
      '[harness-installs]',
      `${failed.length} linked copies of an uninstalled item stay installed.`,
    );
  return { removed, failed };
}

/** Every record's links, by record key, for `companionKeysLinkedElsewhere`. */
function companionLinksOf(
  records: Readonly<Record<string, ItemHarnessInstalls>>,
): ItemCompanionLinks[] {
  return Object.entries(records).map(
    ([recordKey, record]): ItemCompanionLinks => [
      recordKey,
      (record.companions ?? []).map((entry) =>
        harnessInstallItemKey(entry.item),
      ),
    ],
  );
}

/**
 * The one write that ends an item's uninstall: its record goes, unless it
 * must keep links (`kept`: copies that could not be removed, or `'all'`
 * when the records could not be read). Then the record keeps only those
 * links, and no harness (the item serves nothing now), so each copy's own
 * uninstall or a new Add of the item can still settle it.
 */
async function settleCompanionRemovals(
  key: string,
  kept: ReadonlySet<string> | 'all',
): Promise<void> {
  // A refused write would leave the item's harnesses readable, so the item
  // would read as installed: drop the record then (the copies stay as their
  // own items), with `remove`'s retry and in-process mask.
  if (
    (kept === 'all' || kept.size > 0) &&
    (await settleCompanionLinks(
      key,
      (link) => kept === 'all' || kept.has(link),
      true,
    ))
  )
    return;
  const removed = await itemHarnessInstallStore
    .remove(key)
    .catch((): boolean => false);
  if (!removed)
    logMainProcessWarn(
      '[harness-installs]',
      'Could not remove an install record from disk; it is ignored until a later write removes it.',
    );
}

/**
 * The one writer that lets go of companion links: keeps the record's links
 * `keep` accepts. A record that then has no harness and no link says
 * nothing, so it goes. Recomputed from the current record, so a repeat is
 * harmless. Never throws: resolves whether the write landed; a refused write
 * leaves the links (the safe side).
 */
async function settleCompanionLinks(
  recordKey: string,
  keep: (companionKey: string) => boolean,
  itemUninstalled = false,
): Promise<boolean> {
  return itemHarnessInstallStore
    .update(recordKey, (existing) => {
      if (existing === undefined) return undefined;
      const companions = (existing.companions ?? []).filter((entry) =>
        keep(harnessInstallItemKey(entry.item)),
      );
      const harnesses = itemUninstalled ? {} : existing.harnesses;
      if (companions.length === 0 && Object.keys(harnesses).length === 0)
        return undefined;
      return {
        ...existing,
        harnesses,
        companions: companions.length > 0 ? companions : undefined,
      };
    })
    .then(
      (): boolean => true,
      (): boolean => {
        logMainProcessWarn(
          '[harness-installs]',
          'Could not update the links of an install record.',
        );
        return false;
      },
    );
}

// Direct Adds this process has seen, per plugin key (Sergii's QA): a plugin
// the user adds on its own is theirs, so an item that brought it along as a
// copy neither links it afterwards nor removes it.
const directPluginAddGenerations = new Map<string, number>();

export function directPluginAddGeneration(key: string): number {
  return directPluginAddGenerations.get(key) ?? 0;
}

/** Marks a plugin as added on its own, before its old links are released. */
export function noteDirectPluginAdd(key: string): void {
  directPluginAddGenerations.set(key, directPluginAddGeneration(key) + 1);
}

// Adds about to install a plugin as a copy, per plugin key: a removal
// queued before such an Add leaves the copy that Add now relies on.
const companionClaimGenerations = new Map<string, number>();

/** Marks a plugin as claimed as a copy by an Add about to install it. */
export function noteCompanionClaim(key: string): void {
  companionClaimGenerations.set(
    key,
    (companionClaimGenerations.get(key) ?? 0) + 1,
  );
}

// Copies an Add is installing and hasn't linked yet, per plugin key: their
// own record can land before the link, and another Add reading in between
// must still count them as an item's copy, not the user's own.
const companionInstallsInFlight = new Map<string, number>();

export function beginCompanionInstall(key: string): void {
  companionInstallsInFlight.set(
    key,
    (companionInstallsInFlight.get(key) ?? 0) + 1,
  );
}

export function endCompanionInstall(key: string): void {
  const left = (companionInstallsInFlight.get(key) ?? 1) - 1;
  if (left > 0) companionInstallsInFlight.set(key, left);
  else companionInstallsInFlight.delete(key);
}

export function companionInstallInFlight(key: string): boolean {
  return (companionInstallsInFlight.get(key) ?? 0) > 0;
}

// Copies whose removal is queued, per plugin key: an Add meanwhile claims
// them again instead of taking them for the user's own.
const pendingCompanionRemovals = new Map<string, number>();

export function companionRemovalPending(key: string): boolean {
  return (pendingCompanionRemovals.get(key) ?? 0) > 0;
}

/** Who may claim each copy, as of when a removal took its list. */
export interface CompanionOwnershipSnapshot {
  readonly directAdds: ReadonlyMap<string, number>;
  readonly claims: ReadonlyMap<string, number>;
}

export function snapshotCompanionOwnership(): CompanionOwnershipSnapshot {
  return {
    directAdds: new Map(directPluginAddGenerations),
    claims: new Map(companionClaimGenerations),
  };
}

function claimedSince(key: string, since: CompanionOwnershipSnapshot): boolean {
  return (
    directPluginAddGeneration(key) !== (since.directAdds.get(key) ?? 0) ||
    (companionClaimGenerations.get(key) ?? 0) !== (since.claims.get(key) ?? 0)
  );
}

/**
 * Uninstalls copies an Add fetched but could not link (its rollback), through
 * the installed-item service, queued behind that Add (and any mutation
 * already waiting), never inside its slot. Inside the queued slot, a copy the
 * user has since added on its own, an Add has claimed again, or any item
 * links is left as it is. Never throws; a copy that stays shows as installed.
 */
export function uninstallItemCompanions(
  companions: readonly ItemHarnessCompanion[],
  /** Taken when the caller read the companion list. */
  since: CompanionOwnershipSnapshot,
): void {
  const keys = companions.map((companion) =>
    harnessInstallItemKey(companion.item),
  );
  for (const key of keys)
    pendingCompanionRemovals.set(
      key,
      (pendingCompanionRemovals.get(key) ?? 0) + 1,
    );
  void enqueueDetachedPluginMutation(async (): Promise<void> => {
    try {
      const { installedItemService } =
        await import('../installed-items/installed-item-service');
      // A copy another item still links stays (`companionKeysLinkedElsewhere`,
      // the rule the uninstall confirmation and Works with apply too).
      // Unreadable records keep every copy.
      const records = await itemHarnessInstallStore
        .read()
        .catch((): undefined => undefined);
      if (records === undefined) return;
      const stillLinked = companionKeysLinkedElsewhere(
        undefined,
        companionLinksOf(records),
      );
      for (const companion of companions) {
        const key = harnessInstallItemKey(companion.item);
        // A copy another Add is still adopting is that Add's to link, or
        // to remove if it fails.
        if (
          claimedSince(key, since) ||
          stillLinked.has(key) ||
          companionInstallInFlight(key)
        )
          continue;
        try {
          await installedItemService.uninstall({
            target: {
              kind: 'plugin',
              marketplaceId: companion.item.marketplaceId,
              pluginName: companion.item.pluginName,
            },
          });
        } catch (error) {
          logMainProcessWarn(
            '[harness-installs]',
            `Could not remove a companion copy: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    } finally {
      for (const key of keys) {
        const left = (pendingCompanionRemovals.get(key) ?? 1) - 1;
        if (left > 0) pendingCompanionRemovals.set(key, left);
        else pendingCompanionRemovals.delete(key);
      }
    }
  });
}

/**
 * A plugin the user adds on its own is theirs: every other item that
 * brought it along as a copy lets go of it, so removing that item no longer
 * removes this one. A catch-up for a newly set-up harness isn't such an Add.
 */
export async function releasePluginCompanionLinks(
  item: HarnessInstallItemRef,
): Promise<void> {
  const key = harnessInstallItemKey(item);
  // Bumped first, so an Add whose copies were already installing when this
  // one landed doesn't link this plugin afterwards.
  noteDirectPluginAdd(key);
  const records = await itemHarnessInstallStore
    .read()
    .catch((): Readonly<Record<string, ItemHarnessInstalls>> => ({}));
  for (const [parentKey, record] of Object.entries(records))
    if (
      parentKey !== key &&
      (record.companions ?? []).some(
        (entry) => harnessInstallItemKey(entry.item) === key,
      )
    )
      await settleCompanionLinks(parentKey, (link) => link !== key);
}
