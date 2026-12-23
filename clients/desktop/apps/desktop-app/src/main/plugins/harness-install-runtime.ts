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
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { RecordOnlyCompanionCleanup } from '../installed-items/installed-item-status-service';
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

// ---------------------------------------------------------------------------
// Electron main's side of one Add for every harness, for plugins and skills
// (CAN-6816). Since CAN-9911 the core daemon checks each harness and is the
// one writer of the install records and stand-in links: every record change
// main used to make in process is a `core.catalog.plugin.*` instruction, and
// main keeps no write path to either file. Main keeps:
// - the reads: the rows it serves (outside changes, stand-ins) and the
//   companion rule over them (CAN-9832);
// - what only it can work out, sent with each request: the set-up checks over
//   its harness probes, and the harnesses a native copy serves;
// - the provider effects only it may run: fetching and uninstalling native
//   copies (skill plugins and credentialed sources install here, CAN-7733),
//   and putting back a copy removed outside the app before Try again.
// ---------------------------------------------------------------------------

/**
 * Shared by the IPC handlers and the Claude session resolver: read only, with
 * the record writes the daemon has not confirmed yet applied
 * (`withPendingHarnessWrites`).
 */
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

/** An item as each harness's session finds it now (read only). */
export function loadStagedItem(
  item: HarnessInstallItemRef,
): Promise<StagedItem | undefined> {
  return stagedItemFrom(item, cachedCatalogRows, skillFolders);
}

// ---------------------------------------------------------------------------
// The daemon is the records' one writer.
// ---------------------------------------------------------------------------

/**
 * Why a harness install write could not reach the daemon. Nothing ran: main
 * has no in-process writer, so an outage, an earlier daemon or one without
 * the host fails the write closed.
 */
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

/** One change to the records, on the daemon; throws when it can't be made. */
export async function updateHarnessRecords(
  change: PluginHarnessRecordChange,
): Promise<CatalogPluginHarnessRecordsUpdateResult> {
  // A write the daemon has not confirmed lands first.
  await flushPendingHarnessWrites();
  return sendHarnessRecords(change);
}

async function sendHarnessRecords(
  change: PluginHarnessRecordChange,
  /** Kept across retries of one write, so the daemon replays a done one. */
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

/**
 * The harnesses main confirms set up itself (CAN-6815), joined to the ones
 * the renderer sent: a confirmed harness is a target, one whose check did
 * not answer is pending. Only main reaches every harness's probe.
 */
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

// ---------------------------------------------------------------------------
// The companion rule (CAN-9832), read here and sent with each request.
// ---------------------------------------------------------------------------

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

/** The harnesses a native copy serves for `item`, for the wire. */
export async function companionServedHarnesses(
  item: HarnessInstallItemRef,
): Promise<HarnessCompatibilityHarness[] | undefined> {
  const served = (await companionDecision(item))?.served;
  return served === undefined ? undefined : [...served];
}

// ---------------------------------------------------------------------------
// Serving (CAN-6817, CAN-6818).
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
        const current = await stagedPluginFrom(plugin, marketplace, true);
        if (current !== undefined) staged.set(key, current);
        served[key] = await servedItemHarnessInstalls(
          record,
          current,
          readHarnessCopyFacts,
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

// ---------------------------------------------------------------------------
// Try again's repair (CAN-6817): a provider effect, so main's.
// ---------------------------------------------------------------------------

/**
 * Puts back the copy a recorded harness read when it was removed outside the
 * app, the way a session restores it, before Try again goes to the daemon.
 * Only for a local caller: a remote one never fetches a plugin's source.
 * Never throws; the daemon's check after it records what is still missing.
 */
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

// ---------------------------------------------------------------------------
// Keeping records in sync (CAN-6817).
// ---------------------------------------------------------------------------

/**
 * After an update the user started (CAN-6817): the daemon checks every
 * recorded harness of these items against the version now installed.
 * `plugins` picks the installed plugins to sync by marketplace (`undefined`
 * for every marketplace). Only items with a record are sent, each with the
 * harnesses a native copy serves when its record has a harness the rule may
 * hand to one. Errors are logged, never thrown: the update itself already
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
    const records = await itemHarnessInstallStore.read();
    if (Object.keys(records).length === 0) return;
    const items: HarnessInstallItemRef[] = (target.skills ?? []).map(
      (skill) => ({ kind: 'skill', ...skill }),
    );
    if (target.plugins !== undefined) {
      const { marketplaceId, name } = target.plugins;
      const marketplaces = await cachedCatalogRows();
      // Unreadable is not empty: say so, and leave the records as they are
      // (the rows show any copy left out of date).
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
      // Only a harness whose row reads Not supported can be a copy's, and an
      // installed state never does: the rule is read only when one is not.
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

// ---------------------------------------------------------------------------
// Uninstalls and companion copies (CAN-9832). The provider effects run here;
// each record change they end with goes to the daemon.
// ---------------------------------------------------------------------------

// Uninstalls this process has seen, per record key. Main's own companion
// work (an Add still installing copies) checks it; the daemon keeps its own
// marks for the record writes.
const uninstallGenerations = new Map<string, number>();

/**
 * How many uninstalls of this record key this process has seen, so work
 * that outlives one (a companion copy still installing) can tell.
 */
export function itemUninstallGeneration(key: string): number {
  return uninstallGenerations.get(key) ?? 0;
}

function noteItemUninstalled(key: string): void {
  uninstallGenerations.set(key, itemUninstallGeneration(key) + 1);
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
  readonly recordOnly?: RecordOnlyCompanionCleanup;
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
 * The record write that ends an uninstall, on the daemon: the item's checks
 * still running discard their results, its stand-in goes, a plugin stops
 * being any item's copy, and its record goes or keeps only `keep`'s links.
 * Never throws; resolves whether the daemon took the record off the disk,
 * and the key a later retry of it sends.
 */
const FORGET_ATTEMPTS = 3;

// Uninstalls outside the installed-item journal (a skill's own removal) whose
// record write the daemon never confirmed, by record key. The next harness
// write sends each first. An Add of the same item waits for confirmation.
const queuedForgets = new Map<
  string,
  {
    readonly item: HarnessInstallItemRef;
    readonly keep: readonly string[] | 'all';
    readonly idempotencyKey: string;
  }
>();

// Always take the installed-item mutation slot first. A provider uninstall
// already owns it through receipt creation, prune and receipt removal. The
// keyed tail also orders operations composed inside that reentrant slot.
// Never hold a key while waiting to enter the provider queue.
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

/** Called only inside the mutation slot, including for automatic copies. */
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

/**
 * Setup is speculative. It holds no slot while probing harnesses or flushing
 * unrelated releases. An intervening uninstall can therefore finish, or
 * leave a receipt even if its forget never reached a daemon. Only the commit
 * may dispatch record writes, keeping the slot until the reply settles.
 */
export async function runHarnessAdd<T>(
  item: HarnessInstallItemRef,
  prepare: () => Promise<T>,
  commit: (
    prepared: T,
    /** This item's own writes: never at or before its last forget. */
    startedAt: string,
    /**
     * When the Add was admitted, before any forget floor. Writes for other
     * items (its companion copies) use this, so a copy's own uninstall
     * during setup still wins over the Add.
     */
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
  // Repair can fetch a copy. Do not start it after a removal during the
  // flush, or let a provider removal race the fetch.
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

/** Longest a confirmed forget waits for the wall clock to tick over. */
const FORGET_CLOCK_TICK_WAIT_MS = 50;

/**
 * How long a forget's stamp floor is kept once both clocks have moved past
 * it. The daemon remembers each item's last uninstall for its lifetime, so a
 * floor is only dropped when a rollback this large is out of scope.
 */
const FORGET_STAMP_FLOOR_RETENTION_MS = 10 * 60 * 1000;

/**
 * Per item, like its uninstall generation: the wall-clock millisecond
 * its last confirmed forget reply arrived in, and the monotonic time that was
 * recorded. An Add for that item never stamps `startedAt` at or before it,
 * even when the clock stalls or steps back. Admission never drops a floor;
 * only {@link pruneForgetStampFloors} does, for any item, once expired.
 */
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

/**
 * An Add's stamps: `startedAt` for the item's own writes, floored past its
 * last forget, and `admittedAt`, the unadjusted admission time, for writes
 * to other items (its companion copies), which the floor must not move.
 */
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
  keep: readonly string[] | 'all',
  key: string,
): Promise<boolean> {
  const result = await sendHarnessRecords(
    { kind: 'forget', item, keep: keep === 'all' ? 'all' : [...keep] },
    key,
  );
  if (result.removed !== true) return false;
  // The daemon cancels Adds stamped in the same millisecond as a forget.
  // Hold the barrier until the wall clock has moved past the millisecond the
  // reply arrived in before admitting a reinstall: a 1 ms timer alone can
  // fire before the clock ticks over. A monotonic cap keeps a stalled or
  // backwards clock from holding the mutation queue, and the stamp floor
  // keeps the next Add for this item after the forget either way.
  const repliedAt = Date.now();
  recordForgetStampFloor(harnessInstallItemKey(item), repliedAt);
  const waitUntil = performance.now() + FORGET_CLOCK_TICK_WAIT_MS;
  do {
    await delay(1);
  } while (Date.now() <= repliedAt && performance.now() < waitUntil);
  return true;
}

/**
 * Sends one uninstall's record write. Confirmed only when the daemon took
 * the record off its disk: `removed: false` (its disk refused) is not, since
 * the daemon's own retry does not survive its restart.
 */
async function forgetOnDaemon(
  item: HarnessInstallItemRef,
  keep: readonly string[] | 'all',
  /** Kept while replies are lost, so a forget that landed is replayed, never applied again. */
  idempotencyKey: string = randomUUID(),
): Promise<{ readonly removed: boolean; readonly idempotencyKey: string }> {
  let key = idempotencyKey;
  for (let attempt = 1; attempt <= FORGET_ATTEMPTS; attempt += 1) {
    try {
      if (await sendForget(item, keep, key))
        return { removed: true, idempotencyKey: key };
      // A settled `removed: false` is the daemon's recorded answer for this
      // key: the same key would only replay it, so the next try is a new write.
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

/** The daemon never confirmed an uninstall's record write. */
export class HarnessRecordForgetUnconfirmedError extends Error {
  constructor() {
    super(
      'The background service could not finish removing this item. Try again.',
    );
    this.name = 'HarnessRecordForgetUnconfirmedError';
  }
}

async function retryQueuedForget(key: string): Promise<void> {
  const queued = queuedForgets.get(key);
  if (!queued) return;
  try {
    if (await sendForget(queued.item, queued.keep, queued.idempotencyKey)) {
      queuedForgets.delete(key);
    } else {
      // A settled refusal would replay forever under this key.
      queuedForgets.set(key, { ...queued, idempotencyKey: randomUUID() });
    }
  } catch {
    // Still unreachable: it stays queued for the next write.
  }
}

/** Retry pending removals and link releases before the next harness write. */
export async function flushPendingHarnessWrites(): Promise<void> {
  for (const key of [...queuedForgets.keys()]) {
    await runHarnessMutation(key, () => retryQueuedForget(key));
  }
  for (const [key, item] of [...pendingHarnessReleases]) {
    try {
      await sendHarnessRecords({ kind: 'releaseLinks', item });
      if (pendingHarnessReleases.get(key) === item)
        pendingHarnessReleases.delete(key);
    } catch {
      // Still unreachable: the mark stays and the next write tries again.
    }
  }
}

/**
 * An uninstalled plugin or skill is uninstalled for every harness, so its
 * record goes too (CAN-6817). With `UNINSTALL_REMOVES_COMPANIONS` on, the
 * linked copies the confirmation listed (`admission.companions`) are removed
 * in this same serialized slot (CAN-9832) and the report says which ones
 * went and which stayed; then the daemon ends the uninstall's record write.
 * Journaled removals throw on unconfirmed cleanup so recovery can retry.
 */
export async function forgetItemHarnessInstalls(
  item: HarnessInstallItemRef,
  admission: CompanionRemovalAdmission = {},
  /**
   * `required`: throw `HarnessRecordForgetUnconfirmedError` when the daemon
   * never confirmed the record write, so a journaled uninstall keeps its
   * recovery receipt and its retry sends the write again (installed-item
   * prune). Otherwise the failure is logged.
   */
  options: { readonly required?: boolean } = {},
): Promise<CompanionRemovalReport> {
  const key = harnessInstallItemKey(item);
  return runHarnessMutation(key, async () => {
    noteItemUninstalled(key);
    // Taken before the record is read: a copy the user adds on its own, or an
    // Add claims again, after this point keeps its install when the copies
    // are removed.
    const ownership = snapshotCompanionOwnership();
    // These copies passed confirmation and ownership checks before the
    // original dispatch. Their links may already be gone after a partial
    // forget. Replay only the record cleanup, never a provider uninstall.
    const pending = admission.recordOnly?.pending ?? [];
    for (const copy of pending) {
      await admission.validateCurrent?.();
      await forgetItemHarnessInstalls(copy, {}, { required: true });
    }
    // Recovery may have no confirmation list. Replay the original parent
    // decision without re-admitting any copies or dropping preserved links.
    const savedKeep = admission.recordOnly?.keep;
    if (savedKeep !== undefined) {
      await admission.validateCurrent?.();
      await settleForget(item, savedKeep, options.required === true);
      return { removed: pending, failed: [] };
    }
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
    if (records === undefined) {
      logMainProcessWarn(
        '[harness-installs]',
        'Could not read install records; linked copies stay installed.',
      );
      // Unknown links: every confirmed copy stays and is reported, and the
      // record keeps all its links.
      if (cascades) {
        await admission.recordOnly?.saveKeep('all');
        await settleForget(item, 'all', options.required === true);
        return { removed: pending, failed: admission.companions ?? [] };
      }
    }
    let report = NO_COMPANION_REMOVALS;
    forgettingItems.add(key);
    try {
      if (links.length > 0)
        report = await removeItemCompanions(key, links, ownership, admission);
    } finally {
      forgettingItems.delete(key);
    }
    const keep = report.failed.map(harnessInstallItemKey);
    if (links.length > 0) await admission.recordOnly?.saveKeep(keep);
    await settleForget(item, keep, options.required === true);
    return { removed: [...pending, ...report.removed], failed: report.failed };
  });
}

/**
 * Ends an uninstall's record write: a journaled one that the daemon never
 * confirmed throws (its receipt retries it); any other is queued for the
 * next harness write.
 */
async function settleForget(
  item: HarnessInstallItemRef,
  keep: readonly string[] | 'all',
  required: boolean,
): Promise<void> {
  const key = harnessInstallItemKey(item);
  queuedForgets.delete(key);
  const outcome = await forgetOnDaemon(item, keep);
  if (outcome.removed) return;
  if (required) throw new HarnessRecordForgetUnconfirmedError();
  queuedForgets.set(key, {
    item,
    keep,
    idempotencyKey: outcome.idempotencyKey,
  });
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
        // From admission onward a refusal must keep the parent receipt.
        // A kept-copy report would let prune clear the only recovery key.
        if (!admission.recordOnly)
          throw new HarnessRecordForgetUnconfirmedError();
        await admission.recordOnly.admit(copy);
        await admission.validateCurrent?.();
        await forgetItemHarnessInstalls(copy, {}, { required: true });
        removed.push(copy);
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
 * Links the native copies one Add installed on the item's record, on the
 * daemon. Resolves the item's record with the links, or `undefined` when
 * the daemon linked nothing (no record, an uninstalled item's leftover, or
 * a write it refused); throws when it could not be asked.
 */
export async function linkItemCompanions(
  item: Extract<HarnessInstallItemRef, { kind: 'plugin' }>,
  companions: readonly ItemHarnessCompanion[],
  /** When the Add began: the daemon links nothing to a later reinstall. */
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
 * Uninstalls copies an Add fetched but could not link (its rollback), queued
 * behind that Add (and any mutation already waiting), then OUTSIDE main's
 * slot: the core daemon owns the uninstall and its slot (CAN-9911 L5 R3), so
 * a call from inside main's slot would wait for itself. Inside its own slot
 * the daemon asks main again (`rollbackAdmitCompanionRemoval`) whether the
 * user has since added a copy on its own, an Add has claimed it again, or any
 * item links it; such a copy is left as it is. Never throws; a copy that
 * stays shows as installed.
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
  const snapshotId = randomUUID();
  rollbackSnapshots.set(snapshotId, { since, keys: new Set(keys) });
  // Behind the Add that holds the slot now; the slot is let go again first.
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

// Each pending Add rollback's ownership snapshot, by the id the daemon asks
// with (R3).
const rollbackSnapshots = new Map<
  string,
  { readonly since: CompanionOwnershipSnapshot; readonly keys: Set<string> }
>();

/**
 * The daemon's in-slot check for one copy of an Add's rollback (R3): the
 * three ownership checks this rollback ran in main's slot before. False
 * (keep the copy) for an unknown snapshot or unreadable records.
 */
export async function rollbackAdmitCompanionRemoval(
  snapshotId: string,
  copy: Extract<HarnessInstallItemRef, { kind: 'plugin' }>,
): Promise<boolean> {
  const rollback = rollbackSnapshots.get(snapshotId);
  // Only a copy this rollback listed (security m4).
  if (rollback === undefined || !rollback.keys.has(harnessInstallItemKey(copy)))
    return false;
  const { since } = rollback;
  const records = await itemHarnessInstallStore
    .read()
    .catch((): undefined => undefined);
  if (records === undefined) return false;
  const key = harnessInstallItemKey(copy);
  // A copy another item still links stays (`companionKeysLinkedElsewhere`,
  // the rule the uninstall confirmation and Works with apply too). A copy
  // another Add is still adopting is that Add's to link, or to remove.
  return !(
    claimedSince(key, since) ||
    companionKeysLinkedElsewhere(undefined, companionLinksOf(records)).has(
      key,
    ) ||
    companionInstallInFlight(key)
  );
}

/**
 * Lets every item go of `copy` on the daemon, without marking a direct Add.
 * Resolves whether the daemon took it; never throws.
 */
export async function releaseCompanionLinksOnDaemon(
  copy: Extract<HarnessInstallItemRef, { kind: 'plugin' }>,
): Promise<boolean> {
  // Applied to every read here until the daemon confirms it.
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

/**
 * A plugin the user adds on its own is theirs: every other item that
 * brought it along as a copy lets go of it (on the daemon), so removing that
 * item no longer removes this one. A catch-up for a newly set-up harness
 * isn't such an Add. Never throws: the install itself already happened.
 */
export async function releasePluginCompanionLinks(
  item: HarnessInstallItemRef,
): Promise<void> {
  // Bumped first, so an Add whose copies were already installing when this
  // one landed doesn't link this plugin afterwards.
  noteDirectPluginAdd(harnessInstallItemKey(item));
  if (item.kind !== 'plugin') return;
  // Always asked: the daemon reads every link under its own lock, so a link
  // another Add is writing right now is released too. One it can't take is
  // applied here and sent again before the next write.
  await releaseCompanionLinksOnDaemon(item);
}

// ---------------------------------------------------------------------------
// CAN-9911 L5 (design P): the core daemon runs an uninstall's record forget
// and companion cascade in its own slot. What main's Add keeps in memory it
// asks here (`companionState`); nothing here reads or writes a disk.
// TODO(CAN-9832): main keeps its own cascade for its Add until Add moves.
// ---------------------------------------------------------------------------

// Each daemon forget's ownership snapshot, by the id it asks with.
const daemonForgetSnapshots = new Map<string, CompanionOwnershipSnapshot>();

/** A daemon forget begins: as main's own did, before reading the record. */
export function beginDaemonItemForget(item: HarnessInstallItemRef): string {
  const key = harnessInstallItemKey(item);
  noteItemUninstalled(key);
  forgettingItems.add(key);
  const snapshotId = randomUUID();
  daemonForgetSnapshots.set(snapshotId, snapshotCompanionOwnership());
  return snapshotId;
}

/**
 * Whether the daemon may remove `copy` with its parent: not claimed by an
 * Add since the forget began, and no Add still adopting it. False for an
 * unknown snapshot.
 */
export function admitDaemonCompanionRemoval(
  snapshotId: string,
  copy: Extract<HarnessInstallItemRef, { kind: 'plugin' }>,
): boolean {
  const since = daemonForgetSnapshots.get(snapshotId);
  if (since === undefined) return false;
  const key = harnessInstallItemKey(copy);
  return !(claimedSince(key, since) || companionInstallInFlight(key));
}

/** The daemon took the record off its disk: the next Add stamps after it. */
export function noteDaemonItemForgotten(
  item: HarnessInstallItemRef,
  repliedAt: number,
): void {
  recordForgetStampFloor(harnessInstallItemKey(item), repliedAt);
}

/** A daemon forget ended, however it ended. */
export function endDaemonItemForget(
  snapshotId: string,
  item: HarnessInstallItemRef,
): void {
  forgettingItems.delete(harnessInstallItemKey(item));
  daemonForgetSnapshots.delete(snapshotId);
}
