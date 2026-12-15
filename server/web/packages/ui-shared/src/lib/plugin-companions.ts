import {
  ITEM_HARNESS_COMPANIONS_MAX,
  harnessInstallItemKey,
  type HarnessCompatibilityHarness,
  type ItemHarnessCompanion,
  type MarketplaceInfo,
} from '@canopy/protocol/plugins';
import { marketplaceBrowseNameKey } from './marketplace-browse-curation';
import { verifiedOfficialMarketplaceProvider } from './unified-plugin-entry';

/** One harness row of a listing, as its host read it. */
export interface CompanionHarnessRow {
  readonly id: string;
  readonly installation: string;
}

/** The facts the companion rule reads from one catalog listing. */
export interface CompanionCatalogPlugin {
  readonly name: string;
  readonly displayName?: string;
  /** The listing's harness rows; a listing without rows brings no copy. */
  readonly harnessRows?: readonly CompanionHarnessRow[];
  /** Where an external listing is cloned from (`canHaveOwnInstall`). */
  readonly externalSource?: { readonly url?: string };
  /**
   * The same source as a Remote Control row carries it (sanitized
   * `externalSource.url`, CAN-3653), so the browser reads the rule as main does.
   */
  readonly externalSourceUrl?: string;
}

export type CompanionCatalogMarketplace = Pick<MarketplaceInfo, 'id'> &
  Partial<Pick<MarketplaceInfo, 'sourceUrl' | 'sourceType'>> & {
    readonly plugins: readonly CompanionCatalogPlugin[];
  };

/**
 * The one trust rule for a copy an Add installs on its own (CAN-9832): its
 * marketplace is a provider's official catalog, its source confirmed
 * (`verifiedOfficialMarketplaceProvider`). Claude's id counts only where
 * Claude Code registered it: a Codex-discovered marketplace that names
 * itself `claude-plugins-official` is not Claude's. A listing's own name or
 * author never qualifies it.
 */
export function isCompanionSource(
  marketplace: Pick<MarketplaceInfo, 'id'> &
    Partial<Pick<MarketplaceInfo, 'sourceUrl' | 'sourceType'>>,
): boolean {
  const provider = verifiedOfficialMarketplaceProvider(marketplace);
  if (provider === 'Claude') return marketplace.sourceType !== 'codex';
  return provider !== undefined;
}

/** The key copies of one integration share (`displayName`, else `name`). */
export function companionNameKey(plugin: CompanionCatalogPlugin): string {
  return marketplaceBrowseNameKey(plugin.displayName?.trim() || plugin.name);
}

function rowFor(
  plugin: CompanionCatalogPlugin,
  harness: string,
): string | undefined {
  return plugin.harnessRows?.find((row) => row.id === harness)?.installation;
}

/** Unknown is not support: only a row that was read serves a harness. */
function serves(plugin: CompanionCatalogPlugin, harness: string): boolean {
  const installation = rowFor(plugin, harness);
  return installation === 'Installed' || installation === 'Not installed';
}

/**
 * Whether an Add can give this listing an install of its own (CAN-9832): a
 * Codex catalog listing installs through Codex, an external listing is
 * cloned, and an installed listing already has one. An inline listing in a
 * marketplace checkout that nothing installed can't: the installed items
 * read it as its marketplace's own, so a copy recorded for it alone could
 * take no status and no uninstall. Such a listing is never a copy, and the
 * item keeps serving that harness itself.
 */
function canHaveOwnInstall(
  marketplace: CompanionCatalogMarketplace,
  candidate: CompanionCatalogPlugin,
): boolean {
  return (
    verifiedOfficialMarketplaceProvider(marketplace) === 'Codex' ||
    Boolean(
      (candidate.externalSourceUrl ?? candidate.externalSource?.url)?.trim(),
    ) ||
    (candidate.harnessRows ?? []).some(
      (row) => row.installation === 'Installed',
    )
  );
}

interface CompanionCopy {
  readonly marketplace: CompanionCatalogMarketplace;
  readonly candidate: CompanionCatalogPlugin;
}

/**
 * Every listing a verified official marketplace offers, by name key, so a
 * host reading many plugins' candidates (the Works with promise) scans the
 * catalog once. Built from the same marketplaces it is later passed with.
 */
export type CompanionCatalogIndex = ReadonlyMap<
  string,
  readonly CompanionCopy[]
>;

export function companionCatalogIndex(
  marketplaces: readonly CompanionCatalogMarketplace[],
): CompanionCatalogIndex {
  const byKey = new Map<string, CompanionCopy[]>();
  for (const marketplace of marketplaces) {
    if (!isCompanionSource(marketplace)) continue;
    for (const candidate of marketplace.plugins) {
      if (!canHaveOwnInstall(marketplace, candidate)) continue;
      const key = companionNameKey(candidate);
      const copies = byKey.get(key);
      if (copies) copies.push({ marketplace, candidate });
      else byKey.set(key, [{ marketplace, candidate }]);
    }
  }
  return byKey;
}

/**
 * The native copies one Add of `item` brings along (Sergii's QA): for each
 * of `harnesses` the item's own row says it can't serve, another listing of
 * the same integration (same name key) that serves it, from a marketplace
 * that passes `isCompanionSource`. An installed copy is chosen first, so a
 * second Add never fetches another one. At most `ITEM_HARNESS_COMPANIONS_MAX`.
 *
 * Main's Add installs from this list and the Works with promise reads it, so
 * both apply one rule. Each host passes the rows it reads for the listings.
 */
export function pluginCompanionCandidates(
  marketplaces: readonly CompanionCatalogMarketplace[],
  item: { readonly marketplaceId: string; readonly pluginName: string },
  harnesses: readonly HarnessCompatibilityHarness[],
  index: CompanionCatalogIndex = companionCatalogIndex(marketplaces),
): ItemHarnessCompanion[] {
  const owner = marketplaces.find((entry) => entry.id === item.marketplaceId);
  const plugin = owner?.plugins.find(
    (entry) => entry.name.toLowerCase() === item.pluginName.toLowerCase(),
  );
  if (owner === undefined || plugin === undefined) return [];
  const unserved = harnesses.filter(
    (harness) => rowFor(plugin, harness) === 'Not supported',
  );
  if (unserved.length === 0) return [];
  const copies = (index.get(companionNameKey(plugin)) ?? []).filter(
    ({ marketplace }) => marketplace.id !== owner.id,
  );
  const companions: ItemHarnessCompanion[] = [];
  for (const harness of unserved) {
    const serving = copies.filter(({ candidate }) =>
      serves(candidate, harness),
    );
    const chosen =
      serving.find(
        ({ candidate }) => rowFor(candidate, harness) === 'Installed',
      ) ?? serving[0];
    if (chosen === undefined) continue;
    const ref = {
      kind: 'plugin' as const,
      marketplaceId: chosen.marketplace.id,
      pluginName: chosen.candidate.name,
    };
    const index = companions.findIndex(
      (companion) =>
        companion.item.kind === 'plugin' &&
        companion.item.marketplaceId === ref.marketplaceId &&
        companion.item.pluginName.toLowerCase() ===
          ref.pluginName.toLowerCase(),
    );
    const existing = index === -1 ? undefined : companions[index];
    if (existing !== undefined)
      companions[index] = {
        item: existing.item,
        harnesses: [...existing.harnesses, harness],
      };
    else if (companions.length < ITEM_HARNESS_COMPANIONS_MAX)
      companions.push({ item: ref, harnesses: [harness] });
  }
  return companions;
}

/** A candidate's listing, and whether it is a copy the user installed on their own. */
function candidateCopies(
  marketplaces: readonly CompanionCatalogMarketplace[],
  item: { readonly marketplaceId: string; readonly pluginName: string },
  harnesses: readonly HarnessCompatibilityHarness[],
  linkedCopies: ReadonlySet<string>,
  index: CompanionCatalogIndex,
): {
  readonly companion: ItemHarnessCompanion;
  readonly copy: CompanionCatalogPlugin;
  readonly usersOwn: boolean;
}[] {
  return pluginCompanionCandidates(
    marketplaces,
    item,
    harnesses,
    index,
  ).flatMap((companion) => {
    // The listing the candidate was chosen from: its ref is that listing's
    // marketplace id and exact name. Not found, it counts for nothing.
    const copy = marketplaces
      .find((entry) => entry.id === companion.item.marketplaceId)
      ?.plugins.find((entry) => entry.name === companion.item.pluginName);
    if (copy === undefined) return [];
    const installed = (copy.harnessRows ?? []).some(
      (row) => row.installation === 'Installed',
    );
    return [
      {
        companion,
        copy,
        usersOwn:
          installed && !linkedCopies.has(harnessInstallItemKey(companion.item)),
      },
    ];
  });
}

/**
 * What one Add of `item` would still bring (the Works with promise): main's
 * own `pluginCompanionCandidates`, less what main's Add would leave as it is
 * (`kept`). That is a copy the user installed on their own (installed, and
 * no item's saved links name it: main's `independent`), and each harness
 * the chosen copy is already installed for. Promising either would offer an
 * Add that changes nothing. A copy left with no harness is not promised and
 * stays under Other versions.
 */
export function pluginCompanionPromises(
  marketplaces: readonly CompanionCatalogMarketplace[],
  item: { readonly marketplaceId: string; readonly pluginName: string },
  harnesses: readonly HarnessCompatibilityHarness[],
  /** Every copy some item's saved links name (`harnessInstallItemKey`). */
  linkedCopies: ReadonlySet<string>,
  index: CompanionCatalogIndex = companionCatalogIndex(marketplaces),
): ItemHarnessCompanion[] {
  return candidateCopies(
    marketplaces,
    item,
    harnesses,
    linkedCopies,
    index,
  ).flatMap(({ companion, copy, usersOwn }) => {
    if (usersOwn) return [];
    const pending = companion.harnesses.filter(
      (harness) => rowFor(copy, harness) !== 'Installed',
    );
    return pending.length === 0
      ? []
      : [{ item: companion.item, harnesses: pending }];
  });
}

/**
 * The harnesses a native copy serves for `item` instead of the item itself
 * (CAN-9832 fix 2): every harness `pluginCompanionPromises` promises, plus
 * one a copy is already installed for. Main's Add never stages the item
 * for these (no conversion); it records them `skipped` and installs or links
 * the copy. The user's own copy that is not installed for a harness serves
 * nothing there, so the item is staged for it as before. The promise and
 * main both read this one rule, so a promised harness is always one main's
 * Add hands to the copy.
 */
export function companionServedHarnesses(
  marketplaces: readonly CompanionCatalogMarketplace[],
  item: { readonly marketplaceId: string; readonly pluginName: string },
  harnesses: readonly HarnessCompatibilityHarness[],
  /** Every copy some item's saved links name (`harnessInstallItemKey`). */
  linkedCopies: ReadonlySet<string>,
  index: CompanionCatalogIndex = companionCatalogIndex(marketplaces),
): Set<HarnessCompatibilityHarness> {
  const served = new Set<HarnessCompatibilityHarness>();
  for (const { companion, copy, usersOwn } of candidateCopies(
    marketplaces,
    item,
    harnesses,
    linkedCopies,
    index,
  ))
    for (const harness of companion.harnesses)
      if (!usersOwn || rowFor(copy, harness) === 'Installed')
        served.add(harness);
  return served;
}

/**
 * Why an Add can't bring a harness its native copy (CAN-9849): the harness
 * isn't set up on this host. Claude and Codex need a sign-in (or credits);
 * the others are connected. Fixed copy from the harness only. `name` is the
 * harness's display name, as its Works with row reads it.
 */
export function harnessSetUpReason(
  harness: HarnessCompatibilityHarness,
  name: string,
): string {
  return harness === 'claude' || harness === 'codex'
    ? `Sign in to ${name} to add its version.`
    : `Connect ${name} to add its version.`;
}
