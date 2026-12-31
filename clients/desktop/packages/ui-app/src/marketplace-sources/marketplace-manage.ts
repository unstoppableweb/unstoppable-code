import type { MarketplaceSource } from '@canopy/app-core/client';

export type MarketplaceSourceTag = 'Official' | 'Canopy';

export function marketplaceSourceTag(
  source: Pick<MarketplaceSource, 'officialProvider' | 'kind'>,
): MarketplaceSourceTag | undefined {
  if (source.officialProvider !== undefined) return 'Official';
  if (source.kind === 'builtin' || source.kind === 'curated') return 'Canopy';
  return undefined;
}

export function marketplaceSourceProvider(
  source: Pick<MarketplaceSource, 'officialProvider'>,
): 'Claude' | 'Codex' | undefined {
  return source.officialProvider;
}

export function marketplaceSourceInstalledCount(
  source: Pick<MarketplaceSource, 'plugins'>,
): number | undefined {
  let known = false;
  let count = 0;
  for (const plugin of source.plugins) {
    const state = plugin.installState;
    if (state === undefined) continue;
    known = true;
    if (Object.values(state.providers).some((provider) => provider?.installed))
      count += 1;
  }
  return known ? count : undefined;
}

export type MarketplaceSourceUpdateCounts = Readonly<Record<string, number>>;

export interface MarketplaceUpdatesSummary {
  readonly updates: number;
  readonly sourceIds: readonly string[];
}

export function marketplaceUpdatesSummary(
  sources: readonly Pick<MarketplaceSource, 'id'>[],
  counts: MarketplaceSourceUpdateCounts | undefined,
): MarketplaceUpdatesSummary | undefined {
  if (counts === undefined) return undefined;
  let updates = 0;
  const sourceIds: string[] = [];
  for (const source of sources) {
    const count = counts[source.id] ?? 0;
    if (!Number.isFinite(count) || count <= 0) continue;
    updates += count;
    sourceIds.push(source.id);
  }
  return updates > 0 ? { updates, sourceIds } : undefined;
}

export function marketplaceUpdatesLabel(count: number): string {
  return `${count} ${count === 1 ? 'update' : 'updates'}`;
}

export function marketplaceUpdatesMessage(sourceCount: number): string {
  return sourceCount === 1
    ? 'New versions are available in 1 marketplace.'
    : `New versions are available in ${sourceCount} marketplaces.`;
}
