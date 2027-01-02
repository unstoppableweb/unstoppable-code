import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { forgetHarnessCopyFingerprints } from '@canopy/core-runtime/node/catalog/harness-copy-fingerprint';
import {
  retryNeedsRestore,
  type StagedItem,
  type StagedPlugin,
} from '@canopy/core-runtime/node/catalog/plugin-harness-install';
import {
  readHarnessCopyFacts,
  stagedItemFrom,
  stagedPluginFrom,
  type SkillFolders,
} from '@canopy/execution-engine/node/plugins/plugin-harness-staging';
import {
  PLUGIN_HARNESS_RESYNC_ITEMS_MAX,
  type CatalogPluginHarnessRecordsUpdateResult,
  type PluginHarnessRecordChange,
} from '@canopy/protocol/canopy-core';
import {
  companionKeysLinkedElsewhere,
  harnessInstallItemKey,
  ITEM_INSTALL_HARNESSES,
  type HarnessCompatibilityHarness,
  type HarnessInstallItemRef,
  type ItemCompanionLinks,
  type ItemHarnessCompanion,
  type ItemHarnessInstalls,
  type MarketplaceInfo,
  UNINSTALL_REMOVES_COMPANIONS,
} from '@canopy/protocol/plugins';
import { confirmSetUpHarnesses } from '../lib/confirm-set-up-harnesses';
import {
  daemonPluginWriteRoute,
  type InProcessFallback,
} from '../lib/daemon-plugin-write-route';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { readPreferencesFileDetailed } from '../lib/preferences-store';
import { getBundledSkillsDir } from '../pipelines/config-paths';
import {
  getSkillDir,
  getSkillsRootDir,
  isBuiltinSourceId,
} from '../skills/paths';
import {
  createPendingAwareHarnessInstallReader,
  pendingHarnessReleases,
  servedItemHarnessInstalls,
  withPluginHarnessInstalls,
} from './harness-installs';

export { withPluginHarnessInstalls };
import {
  AUTOMATIC_COMPANION_INSTALLS,
  companionDecisionFromCatalog,
  companionRelatedKeys,
  type CompanionDecision,
} from './plugin-companions';
import { resolvePluginInfoPath } from './plugin-resolver';
import { withServedStandIns } from './stand-in-runtime';
import { loadMarketplacesCacheOnly } from './plugin-service';
import {
  enqueueDetachedPluginMutation,
  runSerializedPluginMutation,
} from './plugin-mutation-queue';
import { pluginWriteOutageError } from './plugin-write-outage';

export const itemHarnessInstallStore = createPendingAwareHarnessInstallReader();

const skillFolders: SkillFolders = {
  get skillsRoot() {
    return getSkillsRootDir();
  },
  get bundledSkillsRoot() {
    return getBundledSkillsDir();
  },
  isBuiltinSourceId,
  skillDir: getSkillDir,
};

async function cachedCatalogRows(): Promise<
  readonly MarketplaceInfo[] | undefined
> {
  const result = await loadMarketplacesCacheOnly();
  return result.success ? (result.data?.marketplaces ?? []) : undefined;
}

export function loadStagedItem(
  item: HarnessInstallItemRef,
): Promise<StagedItem | undefined> {
  return stagedItemFrom(item, cachedCatalogRows, skillFolders);
}

export function harnessRecordsUnavailable(
  fallback?: InProcessFallback,
): CanopyOperationError {
  if (fallback?.outage !== undefined)
    return pluginWriteOutageError(fallback.outage);
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.catalog.pluginWrite.hostUnattached',
    message:
      "The background service can't save this install right now. Restart the app and try again.",
    retry: { kind: 'never' },
  });
}

export async function updateHarnessRecords(
  change: PluginHarnessRecordChange,
): Promise<CatalogPluginHarnessRecordsUpdateResult> {
  await flushPendingHarnessWrites();
  return sendHarnessRecords(change);
}

async function sendHarnessRecords(
  change: PluginHarnessRecordChange,
  idempotencyKey?: string,
): Promise<CatalogPluginHarnessRecordsUpdateResult> {
  const outcome = await daemonPluginWriteRoute.updateHarnessRecords(
    {
      change,
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    },
    (fallback): Promise<never> =>
      Promise.reject(harnessRecordsUnavailable(fallback)),
  );
  return outcome.result;
}

export async function withConfirmedSetUp<
  T extends {
    readonly harnesses: readonly HarnessCompatibilityHarness[];
    readonly pendingHarnesses?: readonly HarnessCompatibilityHarness[];
  },
>(request: T): Promise<T> {
  const checked = await confirmSetUpHarnesses();
  const harnesses = ITEM_INSTALL_HARNESSES.filter(
    (harness) =>
      request.harnesses.includes(harness) ||
      checked.confirmed.includes(harness),
  );
  const pending = ITEM_INSTALL_HARNESSES.filter(
    (harness) =>
      !harnesses.includes(harness) &&
      ((request.pendingHarnesses ?? []).includes(harness) ||
        checked.pending.includes(harness)),
  );
  return {
    ...request,
    harnesses,
    ...(pending.length > 0 ? { pendingHarnesses: pending } : {}),
  };
}

export async function companionDecision(
  item: HarnessInstallItemRef,
): Promise<CompanionDecision | undefined> {
  if (!AUTOMATIC_COMPANION_INSTALLS || item.kind !== 'plugin') return undefined;
  try {
    const cache = await loadMarketplacesCacheOnly();
    if (!cache.success || cache.data === undefined) return undefined;
    const { marketplaces } = cache.data;
    const records = await itemHarnessInstallStore.read();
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
    logMainProcessWarn(
      '[harness-installs]',
      `Could not read the native copies for an Add: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

export async function companionServedHarnesses(
  item: HarnessInstallItemRef,
): Promise<HarnessCompatibilityHarness[] | undefined> {
  const served = (await companionDecision(item))?.served;
  return served === undefined ? undefined : [...served];
}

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
        const current = await stagedPluginFrom(plugin, marketplace, true);
        if (current !== undefined) staged.set(key, current);
        served[key] = await servedItemHarnessInstalls(
          record,
          current,
          readHarnessCopyFacts,
        );
      } catch (error) {
        logMainProcessWarn(
          '[harness-installs]',
          `Could not check a plugin's copies: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  return withServedStandIns(served, staged);
}

export async function restoreForRetry(
  item: HarnessInstallItemRef,
  harness: HarnessCompatibilityHarness,
): Promise<void> {
  if (item.kind !== 'plugin') return;
  try {
    const records = await itemHarnessInstallStore.read();
    if (
      !retryNeedsRestore(
        records[harnessInstallItemKey(item)],
        harness,
        await loadStagedItem(item),
      )
    )
      return;
    const marketplaces = await cachedCatalogRows();
    const marketplace = marketplaces?.find(
      (entry) => entry.id === item.marketplaceId,
    );
    const plugin = marketplace?.plugins.find(
      (entry) => entry.name.toLowerCase() === item.pluginName.toLowerCase(),
    );
    if (marketplace === undefined || plugin === undefined) return;
    await Promise.all(
      (['claude', 'codex'] as const).map((provider) =>
        plugin.facets[provider]
          ? resolvePluginInfoPath(plugin, marketplace, [], true, provider)
          : Promise.resolve(null),
      ),
    );
  } catch (error) {
    logMainProcessWarn(
      '[harness-installs]',
      `Could not restore a plugin's files: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    forgetHarnessCopyFingerprints();
  }
}

export async function resyncHarnessInstallsAfterUpdate(target: {
  readonly plugins?: {
    readonly marketplaceId?: string;
    readonly name?: string;
  };
  readonly skills?: readonly { sourceId: string; skillName: string }[];
}): Promise<void> {
  try {
    forgetHarnessCopyFingerprints();
    const records = await itemHarnessInstallStore.read();
    if (Object.keys(records).length === 0) return;
    const items: HarnessInstallItemRef[] = (target.skills ?? []).map(
      (skill) => ({ kind: 'skill', ...skill }),
    );
    if (target.plugins !== undefined) {
      const { marketplaceId, name } = target.plugins;
      const marketplaces = await cachedCatalogRows();
      if (marketplaces === undefined)
        logMainProcessWarn(
          '[harness-installs]',
          'Could not read the plugin catalog to update install records.',
        );
      for (const marketplace of marketplaces ?? [])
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
    const entries: Extract<
      PluginHarnessRecordChange,
      { kind: 'resync' }
    >['items'][number][] = [];
    for (const item of items) {
      const record = records[harnessInstallItemKey(item)];
      if (record === undefined) continue;
      const mayBeCopy = ITEM_INSTALL_HARNESSES.some(
        (harness) =>
          record.harnesses[harness] !== undefined &&
          record.harnesses[harness]?.status !== 'installed',
      );
      const companionServed =
        mayBeCopy && item.kind === 'plugin'
          ? await companionServedHarnesses(item)
          : undefined;
      entries.push({
        item,
        ...(companionServed !== undefined ? { companionServed } : {}),
      });
    }
    for (
      let start = 0;
      start < entries.length;
      start += PLUGIN_HARNESS_RESYNC_ITEMS_MAX
    )
      await updateHarnessRecords({
        kind: 'resync',
        items: entries.slice(start, start + PLUGIN_HARNESS_RESYNC_ITEMS_MAX),
      });
  } catch (error) {
    logMainProcessWarn(
      '[harness-installs]',
      `Could not update install records after an update: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

const uninstallGenerations = new Map<string, number>();

export function itemUninstallGeneration(key: string): number {
  return uninstallGenerations.get(key) ?? 0;
}

function noteItemUninstalled(key: string): void {
  uninstallGenerations.set(key, itemUninstallGeneration(key) + 1);
}

const forgettingItems = new Set<string>();

const FORGET_ATTEMPTS = 3;

const queuedForgets = new Map<
  string,
  {
    readonly item: HarnessInstallItemRef;
    readonly idempotencyKey: string;
  }
>();

const harnessOperations = new Map<string, Promise<void>>();

function runHarnessMutation<T>(
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  return runSerializedPluginMutation(() => {
    const result = (harnessOperations.get(key) ?? Promise.resolve()).then(work);
    const settled = (): void => {
      if (harnessOperations.get(key) === tail) harnessOperations.delete(key);
    };
    const tail = result.then(settled, settled);
    harnessOperations.set(key, tail);
    return result;
  });
}

export function harnessForgetQueued(item: HarnessInstallItemRef): boolean {
  const key = harnessInstallItemKey(item);
  return queuedForgets.has(key) || forgettingItems.has(key);
}

export async function assertHarnessAddAllowed(
  item: HarnessInstallItemRef,
): Promise<void> {
  const key = harnessInstallItemKey(item);
  const { authority, preferences } = await readPreferencesFileDetailed();
  const journaled = preferences.pendingInstalledItemUninstalls?.some(
    ({ target, refs }) =>
      [target, ...refs].some(
        (ref) =>
          (ref.kind === 'plugin' || ref.kind === 'skill') &&
          harnessInstallItemKey(ref) === key,
      ),
  );
  if (authority === 'unreadable' || journaled || harnessForgetQueued(item))
    throw harnessRecordsUnavailable({
      daemonDeclined: false,
      outage: 'latched',
    });
}

export async function runHarnessAdd<T>(
  item: HarnessInstallItemRef,
  prepare: () => Promise<T>,
  commit: (
    prepared: T,
    startedAt: string,
    admittedAt: string,
  ) => Promise<ItemHarnessInstalls | null>,
  repair?: () => Promise<void>,
): Promise<ItemHarnessInstalls | null> {
  const key = harnessInstallItemKey(item);
  const admission = await runHarnessMutation(key, async () => {
    await retryQueuedForget(key);
    await assertHarnessAddAllowed(item);
    return {
      generation: itemUninstallGeneration(key),
      ...harnessAddStamps(key),
    };
  });
  await flushPendingHarnessWrites();
  const stillAllowed = async (): Promise<boolean> => {
    await assertHarnessAddAllowed(item);
    return itemUninstallGeneration(key) === admission.generation;
  };
  if (repair) {
    const repaired = await runHarnessMutation(key, async () => {
      if (!(await stillAllowed())) return false;
      await repair();
      return true;
    });
    if (!repaired) return null;
  }
  const prepared = await prepare();
  return runHarnessMutation(key, async () => {
    if (!(await stillAllowed())) return null;
    return commit(prepared, admission.startedAt, admission.admittedAt);
  });
}

const FORGET_CLOCK_TICK_WAIT_MS = 50;

const FORGET_STAMP_FLOOR_RETENTION_MS = 10 * 60 * 1000;

const forgetStampFloors = new Map<
  string,
  { readonly repliedAt: number; readonly recordedAt: number }
>();

function pruneForgetStampFloors(now: number, monotonicNow: number): void {
  for (const [itemKey, floor] of forgetStampFloors) {
    if (
      now - floor.repliedAt > FORGET_STAMP_FLOOR_RETENTION_MS &&
      monotonicNow - floor.recordedAt > FORGET_STAMP_FLOOR_RETENTION_MS
    )
      forgetStampFloors.delete(itemKey);
  }
}

function recordForgetStampFloor(itemKey: string, repliedAt: number): void {
  const recordedAt = performance.now();
  pruneForgetStampFloors(repliedAt, recordedAt);
  const floor = forgetStampFloors.get(itemKey);
  if (floor === undefined || repliedAt >= floor.repliedAt)
    forgetStampFloors.set(itemKey, { repliedAt, recordedAt });
}

function harnessAddStamps(itemKey: string): {
  readonly startedAt: string;
  readonly admittedAt: string;
} {
  const now = Date.now();
  pruneForgetStampFloors(now, performance.now());
  const floor = forgetStampFloors.get(itemKey)?.repliedAt;
  return {
    startedAt: new Date(
      floor === undefined || now > floor ? now : floor + 1,
    ).toISOString(),
    admittedAt: new Date(now).toISOString(),
  };
}

async function sendForget(
  item: HarnessInstallItemRef,
  key: string,
): Promise<boolean> {
  const result = await sendHarnessRecords(
    { kind: 'forget', item, keep: [] },
    key,
  );
  if (result.removed !== true) return false;
  const repliedAt = Date.now();
  recordForgetStampFloor(harnessInstallItemKey(item), repliedAt);
  const waitUntil = performance.now() + FORGET_CLOCK_TICK_WAIT_MS;
  do {
    await delay(1);
  } while (Date.now() <= repliedAt && performance.now() < waitUntil);
  return true;
}

async function forgetOnDaemon(
  item: HarnessInstallItemRef,
): Promise<{ readonly removed: boolean; readonly idempotencyKey: string }> {
  let key = randomUUID();
  for (let attempt = 1; attempt <= FORGET_ATTEMPTS; attempt += 1) {
    try {
      if (await sendForget(item, key))
        return { removed: true, idempotencyKey: key };
      key = randomUUID();
      if (attempt === FORGET_ATTEMPTS)
        logMainProcessWarn(
          '[harness-installs]',
          'The daemon could not remove an install record from disk yet.',
        );
    } catch (error) {
      if (attempt === FORGET_ATTEMPTS)
        logMainProcessWarn(
          '[harness-installs]',
          `Could not remove an install record: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
  }
  return { removed: false, idempotencyKey: key };
}

async function retryQueuedForget(key: string): Promise<void> {
  const queued = queuedForgets.get(key);
  if (!queued) return;
  try {
    if (await sendForget(queued.item, queued.idempotencyKey)) {
      queuedForgets.delete(key);
    } else {
      queuedForgets.set(key, { ...queued, idempotencyKey: randomUUID() });
    }
  } catch {}
}

export async function flushPendingHarnessWrites(): Promise<void> {
  for (const key of [...queuedForgets.keys()]) {
    await runHarnessMutation(key, () => retryQueuedForget(key));
  }
  for (const [key, item] of [...pendingHarnessReleases]) {
    try {
      await sendHarnessRecords({ kind: 'releaseLinks', item });
      if (pendingHarnessReleases.get(key) === item)
        pendingHarnessReleases.delete(key);
    } catch {}
  }
}

export async function forgetItemHarnessInstalls(
  item: HarnessInstallItemRef,
): Promise<void> {
  const key = harnessInstallItemKey(item);
  await runHarnessMutation(key, async () => {
    noteItemUninstalled(key);
    queuedForgets.delete(key);
    const { removed, idempotencyKey } = await forgetOnDaemon(item);
    if (!removed) queuedForgets.set(key, { item, idempotencyKey });
  });
}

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

export async function linkItemCompanions(
  item: Extract<HarnessInstallItemRef, { kind: 'plugin' }>,
  companions: readonly ItemHarnessCompanion[],
  startedAt?: string,
): Promise<ItemHarnessInstalls | undefined> {
  const result = await updateHarnessRecords({
    kind: 'linkCompanions',
    item,
    ...(startedAt !== undefined ? { startedAt } : {}),
    companions: companions.map((companion) => ({
      item: companion.item,
      harnesses: [...companion.harnesses],
    })),
  });
  const record = result.record as unknown as ItemHarnessInstalls | null;
  return record === null || record === undefined ? undefined : record;
}

const directPluginAddGenerations = new Map<string, number>();

export function directPluginAddGeneration(key: string): number {
  return directPluginAddGenerations.get(key) ?? 0;
}

export function noteDirectPluginAdd(key: string): void {
  directPluginAddGenerations.set(key, directPluginAddGeneration(key) + 1);
}

const companionClaimGenerations = new Map<string, number>();

export function noteCompanionClaim(key: string): void {
  companionClaimGenerations.set(
    key,
    (companionClaimGenerations.get(key) ?? 0) + 1,
  );
}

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

const pendingCompanionRemovals = new Map<string, number>();

export function companionRemovalPending(key: string): boolean {
  return (pendingCompanionRemovals.get(key) ?? 0) > 0;
}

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

export function uninstallItemCompanions(
  companions: readonly ItemHarnessCompanion[],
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
  const snapshotId = randomUUID();
  rollbackSnapshots.set(snapshotId, { since, keys: new Set(keys) });
  void enqueueDetachedPluginMutation(() => Promise.resolve())
    .then(async (): Promise<void> => {
      const { uninstallInstalledItemOnDaemon } =
        await import('../lib/daemon-installed-item-uninstall-route');
      for (const companion of companions) {
        try {
          await uninstallInstalledItemOnDaemon({
            request: {
              target: {
                kind: 'plugin',
                marketplaceId: companion.item.marketplaceId,
                pluginName: companion.item.pluginName,
              },
            },
            initiator: 'main',
            rollbackSnapshotId: snapshotId,
          });
        } catch (error) {
          logMainProcessWarn(
            '[harness-installs]',
            `Could not remove a companion copy: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    })
    .catch((error: unknown) => {
      logMainProcessWarn(
        '[harness-installs]',
        `Could not start companion cleanup: ${error instanceof Error ? error.message : String(error)}`,
      );
    })
    .finally(() => {
      rollbackSnapshots.delete(snapshotId);
      for (const key of keys) {
        const left = (pendingCompanionRemovals.get(key) ?? 1) - 1;
        if (left > 0) pendingCompanionRemovals.set(key, left);
        else pendingCompanionRemovals.delete(key);
      }
    });
}

const rollbackSnapshots = new Map<
  string,
  { readonly since: CompanionOwnershipSnapshot; readonly keys: Set<string> }
>();

export async function rollbackAdmitCompanionRemoval(
  snapshotId: string,
  copy: Extract<HarnessInstallItemRef, { kind: 'plugin' }>,
): Promise<boolean> {
  const rollback = rollbackSnapshots.get(snapshotId);
  if (rollback === undefined || !rollback.keys.has(harnessInstallItemKey(copy)))
    return false;
  const { since } = rollback;
  const records = await itemHarnessInstallStore
    .read()
    .catch((): undefined => undefined);
  if (records === undefined) return false;
  const key = harnessInstallItemKey(copy);
  return !(
    claimedSince(key, since) ||
    companionKeysLinkedElsewhere(undefined, companionLinksOf(records)).has(
      key,
    ) ||
    companionInstallInFlight(key)
  );
}

export async function releaseCompanionLinksOnDaemon(
  copy: Extract<HarnessInstallItemRef, { kind: 'plugin' }>,
): Promise<boolean> {
  const key = harnessInstallItemKey(copy);
  pendingHarnessReleases.set(key, copy);
  try {
    await updateHarnessRecords({ kind: 'releaseLinks', item: copy });
    if (pendingHarnessReleases.get(key) === copy)
      pendingHarnessReleases.delete(key);
    return true;
  } catch (error) {
    logMainProcessWarn(
      '[harness-installs]',
      `Could not update the links of an install record: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

export async function releasePluginCompanionLinks(
  item: HarnessInstallItemRef,
): Promise<void> {
  noteDirectPluginAdd(harnessInstallItemKey(item));
  if (item.kind !== 'plugin') return;
  await releaseCompanionLinksOnDaemon(item);
}

const daemonForgetSnapshots = new Map<string, CompanionOwnershipSnapshot>();

export function beginDaemonItemForget(item: HarnessInstallItemRef): string {
  const key = harnessInstallItemKey(item);
  noteItemUninstalled(key);
  forgettingItems.add(key);
  const snapshotId = randomUUID();
  daemonForgetSnapshots.set(snapshotId, snapshotCompanionOwnership());
  return snapshotId;
}

export function admitDaemonCompanionRemoval(
  snapshotId: string,
  copy: Extract<HarnessInstallItemRef, { kind: 'plugin' }>,
): boolean {
  const since = daemonForgetSnapshots.get(snapshotId);
  if (since === undefined) return false;
  const key = harnessInstallItemKey(copy);
  return !(claimedSince(key, since) || companionInstallInFlight(key));
}

export function noteDaemonItemForgotten(
  item: HarnessInstallItemRef,
  repliedAt: number,
): void {
  recordForgetStampFloor(harnessInstallItemKey(item), repliedAt);
}

export function endDaemonItemForget(
  snapshotId: string,
  item: HarnessInstallItemRef,
): void {
  forgettingItems.delete(harnessInstallItemKey(item));
  daemonForgetSnapshots.delete(snapshotId);
}
