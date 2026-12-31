import {
  ITEM_HARNESS_COMPANIONS_MAX,
  harnessInstallItemKey,
  type HarnessCompatibilityHarness,
  type ItemHarnessCompanion,
  type MarketplaceInfo,
} from '@canopy/protocol/plugins';
import { marketplaceBrowseNameKey } from './marketplace-browse-curation';
import { verifiedOfficialMarketplaceProvider } from './unified-plugin-entry';

export interface CompanionHarnessRow {
  readonly id: string;
  readonly installation: string;
}

export interface CompanionCatalogPlugin {
  readonly name: string;
  readonly displayName?: string;
  readonly harnessRows?: readonly CompanionHarnessRow[];
  readonly externalSource?: { readonly url?: string };
  readonly externalSourceUrl?: string;
}

export type CompanionCatalogMarketplace = Pick<MarketplaceInfo, 'id'> &
  Partial<Pick<MarketplaceInfo, 'sourceUrl' | 'sourceType'>> & {
    readonly plugins: readonly CompanionCatalogPlugin[];
  };

export function isCompanionSource(
  marketplace: Pick<MarketplaceInfo, 'id'> &
    Partial<Pick<MarketplaceInfo, 'sourceUrl' | 'sourceType'>>,
): boolean {
  const provider = verifiedOfficialMarketplaceProvider(marketplace);
  if (provider === 'Claude') return marketplace.sourceType !== 'codex';
  return provider !== undefined;
}

export function companionNameKey(plugin: CompanionCatalogPlugin): string {
  return marketplaceBrowseNameKey(plugin.displayName?.trim() || plugin.name);
}

function rowFor(
  plugin: CompanionCatalogPlugin,
  harness: string,
): string | undefined {
  return plugin.harnessRows?.find((row) => row.id === harness)?.installation;
}

function serves(plugin: CompanionCatalogPlugin, harness: string): boolean {
  const installation = rowFor(plugin, harness);
  return installation === 'Installed' || installation === 'Not installed';
}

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

export function pluginCompanionPromises(
  marketplaces: readonly CompanionCatalogMarketplace[],
  item: { readonly marketplaceId: string; readonly pluginName: string },
  harnesses: readonly HarnessCompatibilityHarness[],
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

export function companionServedHarnesses(
  marketplaces: readonly CompanionCatalogMarketplace[],
  item: { readonly marketplaceId: string; readonly pluginName: string },
  harnesses: readonly HarnessCompatibilityHarness[],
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

export function harnessSetUpReason(
  harness: HarnessCompatibilityHarness,
  name: string,
): string {
  return harness === 'claude' || harness === 'codex'
    ? `Sign in to ${name} to add its version.`
    : `Connect ${name} to add its version.`;
}
