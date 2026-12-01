import type { DesktopInventoryRelayMatch } from '@canopy/protocol/desktop-inventory';
import type { UnifiedPluginEntry } from '@canopy/ui-app/capability';
import {
  entryHasInstalledStatus,
  installedEntryStatusState,
  installedEntryStatusStates,
  installedItemTargetKey,
  type InstalledEntryStatusStates,
  type InstalledItemSnapshotState,
} from '@canopy/ui-shared/lib';
import { mcpHasMultipleTargets } from '@canopy/ui-shared/lib/mcp-row-health';

interface MarketplaceInventoryComputer {
  readonly connection: 'live' | 'opening' | 'none' | 'unavailable';
  readonly deviceId: string | null;
  readonly generation: string;
}

const NO_ACTION_ENTRIES: UnifiedPluginEntry[] = [];

/** Only current proof from the selected live leg can authorize desktop rows. */
export function marketplaceActionInstallId(
  computer: MarketplaceInventoryComputer,
  installId: string | undefined,
  relayMatch: (DesktopInventoryRelayMatch & { generation: string }) | null,
): string | null {
  if (
    relayMatch === null ||
    computer.connection !== 'live' ||
    relayMatch.relayDeviceId !== computer.deviceId ||
    relayMatch.generation !== computer.generation ||
    relayMatch.clientDeviceId !== installId
  )
    return null;
  return relayMatch.clientDeviceId;
}

/** While cached desktop rows are unproved, only independent listings can act. */
export function marketplaceCloudActionEntries(
  cloudOnly: boolean,
  matchedInstallId: string | null,
  connection: MarketplaceInventoryComputer['connection'],
  buildCloudEntries: () => UnifiedPluginEntry[],
): UnifiedPluginEntry[] | null {
  if (cloudOnly || matchedInstallId !== null) return null;
  return connection === 'live' || connection === 'opening'
    ? buildCloudEntries()
    : NO_ACTION_ENTRIES;
}

export function stripUnprovenStatusAliases(
  entries: UnifiedPluginEntry[],
  cloudEntries: readonly UnifiedPluginEntry[] | null,
): UnifiedPluginEntry[] {
  if (!cloudEntries?.length) return entries;
  const independent = new Map<string, string | undefined>();
  for (const entry of cloudEntries) {
    independent.set(entry.id, entry.installedEntryId);
    for (const listing of entry.marketplaceListings ?? [])
      independent.set(listing.id, listing.installedEntryId);
  }
  const sanitize = (entry: UnifiedPluginEntry): UnifiedPluginEntry => {
    // Shared controls look up status through installedEntryId. Remove the
    // cached edge rather than disabling the independent row it points at.
    const { installedEntryId, marketplaceListings, ...row } = entry;
    const lists = marketplaceListings?.map(sanitize);
    return {
      ...row,
      ...(installedEntryId !== undefined &&
        (!independent.has(installedEntryId) ||
          independent.get(entry.id) === installedEntryId) && {
          installedEntryId,
        }),
      ...(lists !== undefined && { marketplaceListings: lists }),
    };
  };
  return entries.map(sanitize);
}

function curatedAccountIds(entry: UnifiedPluginEntry): string[] | undefined {
  const connections = entry.integration?.connections ?? [];
  if (
    entry.ref.type !== 'curated-mcp' ||
    connections.length < 2 ||
    connections.some((connection) => !connection.accountConnectionId)
  )
    return undefined;
  return connections
    .flatMap((connection) => connection.accountConnectionId ?? [])
    .sort();
}

export function marketplaceStatusStates(
  entries: readonly UnifiedPluginEntry[],
  cloudEntries: readonly UnifiedPluginEntry[] | null,
  live: InstalledItemSnapshotState,
): InstalledEntryStatusStates {
  if (cloudEntries === null) {
    const states = { ...installedEntryStatusStates(entries, live) };
    for (const entry of entries) {
      const state = states[entry.id];
      // A proved inventory can still lag the live snapshot. If only one
      // binding remains in that snapshot, do not skip the mixed row's picker.
      if (
        entry.placement === 'both' &&
        mcpHasMultipleTargets(entry) &&
        state?.kind === 'ready' &&
        state.item.removable
      )
        states[entry.id] = {
          ...state,
          item: { ...state.item, removable: false },
        };
    }
    return states;
  }
  const states = {
    ...installedEntryStatusStates(
      entries,
      live.kind === 'unsupported'
        ? live
        : { kind: 'unsupported', reason: 'Status is unavailable here.' },
    ),
  };
  if (live.kind !== 'ready') return states;
  const independent = installedEntryStatusStates(cloudEntries, live);
  const independentById = new Map(
    cloudEntries.map((entry) => [entry.id, entry]),
  );
  const entriesById = new Map(entries.map((entry) => [entry.id, entry]));
  for (const entry of entries) {
    const source = independentById.get(entry.id);
    const state = independent[entry.id];
    if (
      source &&
      state?.kind === 'fixed' &&
      !entry.installedEntryId &&
      !source.installedEntryId
    ) {
      // A display-only aggregate can follow a verified account-only card.
      // Cached device bindings still require proof from the selected computer.
      const accountIds = curatedAccountIds(entry);
      const sourceIds = curatedAccountIds(source);
      if (
        accountIds &&
        sourceIds &&
        JSON.stringify(accountIds) === JSON.stringify(sourceIds)
      )
        states[entry.id] = state;
      continue;
    }
    if (
      !source ||
      state?.kind !== 'ready' ||
      source.installedEntryId !== entry.installedEntryId ||
      source.placement !== entry.placement ||
      mcpHasMultipleTargets(source) ||
      mcpHasMultipleTargets(entry)
    )
      continue;
    // Even when only the account target appears in the live snapshot, a
    // mixed cached card must keep its picker. An alias must also resolve
    // through the same single installed identity in both projections.
    const alias = entry.installedEntryId;
    const current = alias ? entriesById.get(alias) : entry;
    const sourceRow = alias ? independentById.get(alias) : source;
    if (
      !current ||
      !sourceRow ||
      (alias && (current.installedEntryId || sourceRow.installedEntryId)) ||
      current.placement !== sourceRow.placement ||
      mcpHasMultipleTargets(current) ||
      mcpHasMultipleTargets(sourceRow) ||
      !entryHasInstalledStatus(current, live)
    )
      continue;
    const resolved = installedEntryStatusState(
      current.ref,
      live,
      current.integration?.connections,
    );
    if (
      resolved.kind === 'ready' &&
      installedItemTargetKey(resolved.item.target) ===
        installedItemTargetKey(state.item.target)
    )
      states[entry.id] = state;
  }
  return states;
}
