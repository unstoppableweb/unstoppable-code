import type { ModelGatewayModel } from '@canopy/protocol/canopy-server';
import type { DiscoveredGatewayModel } from '@canopy/protocol/model-gateway/discovery';

export type GatewayModelFilter = 'all' | 'claude' | 'openai' | 'open' | 'on';

export interface GatewayModelIndexEntry {
  readonly model: ModelGatewayModel;
  readonly label: string;
  readonly gatewayId: string;
  readonly provider: string | null;
  readonly claude: boolean;
  readonly openai: boolean;
  readonly openWeights: boolean;
}

export type GatewayModelListItem =
  | {
      readonly kind: 'header';
      readonly key: string;
      readonly label: string;
      readonly count: number;
    }
  | {
      readonly kind: 'option';
      readonly key: string;
      readonly model: ModelGatewayModel;
    };

export interface GatewayModelListView {
  readonly items: readonly GatewayModelListItem[];
  readonly optionCount: number;
}

const SEPARATORS = /[\s\-./_:@]+/g;
const OPENAI_SEGMENT = /^(gpt-|o1|o3|o4|codex)/;
const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  openai: 'OpenAI',
};

export function foldGatewayText(text: string): string {
  return text.toLowerCase().replace(SEPARATORS, ' ').trim();
}

export function gatewayQueryTokens(query: string): string[] {
  return query
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

export function openWeightGatewayIds(
  discovered: readonly DiscoveredGatewayModel[],
): ReadonlySet<string> {
  return new Set(
    discovered.flatMap((model) => (model.openWeights ? [model.id] : [])),
  );
}

export function indexGatewayModels(
  models: readonly ModelGatewayModel[],
  openWeightIds: ReadonlySet<string> = new Set(),
): GatewayModelIndexEntry[] {
  return models.map((model) => {
    const slash = model.gatewayId.indexOf('/');
    const provider =
      slash > 0 ? model.gatewayId.slice(0, slash).toLowerCase() : null;
    const lastSegment = model.gatewayId
      .slice(model.gatewayId.lastIndexOf('/') + 1)
      .toLowerCase();
    return {
      model,
      label: foldGatewayText(model.label),
      gatewayId: foldGatewayText(model.gatewayId),
      provider,
      claude: model.harness === 'claude',
      openai: provider === 'openai' || OPENAI_SEGMENT.test(lastSegment),
      openWeights: openWeightIds.has(model.gatewayId),
    };
  });
}

function matchesFilter(
  entry: GatewayModelIndexEntry,
  filter: GatewayModelFilter,
  selected: ReadonlySet<string>,
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'claude':
      return entry.claude;
    case 'openai':
      return entry.openai;
    case 'open':
      return entry.openWeights;
    case 'on':
      return selected.has(entry.model.id);
  }
}

export interface GatewayQuery {
  readonly tokens: readonly string[];
  readonly folded: string;
}

export function foldGatewayQuery(query: string): GatewayQuery {
  return {
    tokens: gatewayQueryTokens(query)
      .map(foldGatewayText)
      .filter((token) => token.length > 0),
    folded: foldGatewayText(query),
  };
}

export function gatewayMatchRank(
  entry: GatewayModelIndexEntry,
  { tokens, folded }: GatewayQuery,
): 0 | 1 | 2 | null {
  if (tokens.length === 0) return null;
  if (folded === entry.gatewayId) return 0;
  const label = ` ${entry.label}`;
  const id = ` ${entry.gatewayId}`;
  let rank: 1 | 2 = 1;
  for (const token of tokens) {
    if (label.includes(` ${token}`) || id.includes(` ${token}`)) continue;
    if (!label.includes(token) && !id.includes(token)) return null;
    rank = 2;
  }
  return rank;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareGatewayIds(left: string, right: string): number {
  const [leftBase = left, leftRegion = ''] = left.split('@', 2);
  const [rightBase = right, rightRegion = ''] = right.split('@', 2);
  return (
    compareText(leftBase, rightBase) || compareText(leftRegion, rightRegion)
  );
}

function providerLabel(provider: string): string {
  return (
    PROVIDER_NAMES[provider] ??
    `${provider.slice(0, 1).toUpperCase()}${provider.slice(1)}`
  );
}

export function gatewayModelListView({
  index,
  query,
  filter,
  selected,
  suggestedIds,
}: {
  readonly index: readonly GatewayModelIndexEntry[];
  readonly query: string;
  readonly filter: GatewayModelFilter;
  readonly selected: ReadonlySet<string>;
  readonly suggestedIds: readonly string[];
}): GatewayModelListView {
  const filtered = index.filter((entry) =>
    matchesFilter(entry, filter, selected),
  );
  const items: GatewayModelListItem[] = [];
  let optionCount = 0;
  const pushOption = (model: ModelGatewayModel): void => {
    optionCount += 1;
    items.push({ kind: 'option', key: model.id, model });
  };

  const prepared = foldGatewayQuery(query);
  if (prepared.tokens.length > 0) {
    filtered
      .flatMap((entry) => {
        const rank = gatewayMatchRank(entry, prepared);
        return rank === null ? [] : [{ entry, rank }];
      })
      .sort(
        (left, right) =>
          left.rank - right.rank ||
          compareGatewayIds(
            left.entry.model.gatewayId,
            right.entry.model.gatewayId,
          ),
      )
      .forEach(({ entry }) => pushOption(entry.model));
    return { items, optionCount };
  }

  const suggestedOrder = new Map(suggestedIds.map((id, at) => [id, at]));
  const suggested: GatewayModelIndexEntry[] = [];
  const groups = new Map<string | null, GatewayModelIndexEntry[]>();
  for (const entry of filtered) {
    if (suggestedOrder.has(entry.model.gatewayId)) {
      suggested.push(entry);
      continue;
    }
    const group = groups.get(entry.provider);
    if (group) group.push(entry);
    else groups.set(entry.provider, [entry]);
  }
  const pushGroup = (
    key: string,
    label: string,
    entries: readonly GatewayModelIndexEntry[],
  ): void => {
    if (entries.length === 0) return;
    items.push({ kind: 'header', key, label, count: entries.length });
    for (const entry of entries) pushOption(entry.model);
  };

  pushGroup(
    'suggested',
    'Suggested',
    suggested.sort(
      (left, right) =>
        (suggestedOrder.get(left.model.gatewayId) ?? 0) -
          (suggestedOrder.get(right.model.gatewayId) ?? 0) ||
        compareText(left.model.id, right.model.id),
    ),
  );
  const providers = [...groups.keys()]
    .filter((provider): provider is string => provider !== null)
    .sort(compareText);
  const byId = (
    left: GatewayModelIndexEntry,
    right: GatewayModelIndexEntry,
  ): number => compareGatewayIds(left.model.gatewayId, right.model.gatewayId);
  for (const provider of providers) {
    pushGroup(
      `provider:${provider}`,
      providerLabel(provider),
      (groups.get(provider) ?? []).sort(byId),
    );
  }
  pushGroup('other', 'Other', (groups.get(null) ?? []).sort(byId));
  return { items, optionCount };
}

export function gatewayHighlightIndices(text: string, query: string): number[] {
  const lower = text.toLowerCase();
  const indices = new Set<number>();
  for (const token of gatewayQueryTokens(query)) {
    if (foldGatewayText(token).length === 0) continue;
    const needle = token.toLowerCase();
    let from = lower.indexOf(needle);
    while (from !== -1) {
      for (let at = from; at < from + needle.length; at += 1) indices.add(at);
      from = lower.indexOf(needle, from + needle.length);
    }
  }
  return [...indices].sort((left, right) => left - right);
}

export function initialGatewaySelection({
  stored,
  candidates,
  suggestedIds,
  reservedCount,
  limit,
}: {
  readonly stored: readonly ModelGatewayModel[];
  readonly candidates: readonly ModelGatewayModel[];
  readonly suggestedIds: readonly string[];
  readonly reservedCount: number;
  readonly limit: number;
}): string[] {
  const chosen = stored.map((model) => model.id);
  if (suggestedIds.length > 0) {
    const byGatewayId = new Map(
      candidates.map((model) => [model.gatewayId, model]),
    );
    for (const gatewayId of suggestedIds) {
      const model = byGatewayId.get(gatewayId);
      if (!model) continue;
      if (reservedCount + chosen.length >= limit) break;
      chosen.push(model.id);
    }
    return chosen;
  }
  if (reservedCount + stored.length + candidates.length <= limit)
    return [...chosen, ...candidates.map((model) => model.id)];
  return chosen;
}
