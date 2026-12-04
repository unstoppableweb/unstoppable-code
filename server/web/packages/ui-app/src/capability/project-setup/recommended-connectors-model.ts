import {
  CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT,
  type CapabilitySetupRecommendedConnectorItem,
  type CapabilitySetupRecommendedConnectorRef,
  type CatalogProjectRecommendedConnectorSetup,
  type StoredProjectRecommendedConnectorSetup,
} from '@canopy/protocol/canopy-core';

export interface RecommendedConnectorRow extends CapabilitySetupRecommendedConnectorItem {
  readonly source: 'organization' | 'project';
  readonly on: boolean;
}

export function uniqueRecommendationRefs(
  refs: readonly CapabilitySetupRecommendedConnectorRef[],
): CapabilitySetupRecommendedConnectorRef[] {
  return Array.from(new Map(refs.map((ref) => [ref.serverKey, ref])).values());
}

export function recommendationListFull(
  refs: readonly CapabilitySetupRecommendedConnectorRef[],
): boolean {
  return (
    uniqueRecommendationRefs(refs).length >=
    CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT
  );
}

export function organizationRecommendationRows(
  items: readonly CapabilitySetupRecommendedConnectorItem[],
): RecommendedConnectorRow[] {
  return Array.from(
    new Map(
      items.map((item): [string, RecommendedConnectorRow] => [
        item.ref.serverKey,
        { ...item, source: 'project', on: true },
      ]),
    ).values(),
  );
}

export function organizationRecommendationsWith(
  items: readonly CapabilitySetupRecommendedConnectorItem[],
  ref: CapabilitySetupRecommendedConnectorRef,
  on: boolean,
): CapabilitySetupRecommendedConnectorRef[] {
  const refs = uniqueRecommendationRefs(items.map((item) => item.ref));
  if (!on) return refs.filter((stored) => stored.serverKey !== ref.serverKey);
  return refs.some((stored) => stored.serverKey === ref.serverKey) ||
    recommendationListFull(refs)
    ? refs
    : [...refs, ref];
}

export function recommendedConnectorRows(
  setup: CatalogProjectRecommendedConnectorSetup,
): RecommendedConnectorRow[] {
  const rows = new Map<string, RecommendedConnectorRow>();
  const added = new Set(setup.added.map((item) => item.ref.serverKey));
  const removed = new Set(setup.removed.map((ref) => ref.serverKey));
  for (const item of setup.organizationDefaults) {
    if (added.has(item.ref.serverKey)) continue;
    rows.set(item.ref.serverKey, {
      ...item,
      source: 'organization',
      on: !removed.has(item.ref.serverKey),
    });
  }
  for (const item of setup.added) {
    if (!rows.has(item.ref.serverKey))
      rows.set(item.ref.serverKey, { ...item, source: 'project', on: true });
  }
  return Array.from(rows.values());
}

/**
 * The switch-offs that still name one of the organization's recommendations.
 * A switch-off whose recommendation the organization dropped is kept, in case
 * it comes back, but never counts against the limit and is the first to go
 * when room is needed.
 */
export function liveRecommendationSwitchOffs(
  setup: CatalogProjectRecommendedConnectorSetup,
): CapabilitySetupRecommendedConnectorRef[] {
  const defaults = new Set(
    setup.organizationDefaults.map((item) => item.ref.serverKey),
  );
  return uniqueRecommendationRefs(setup.removed).filter((ref) =>
    defaults.has(ref.serverKey),
  );
}

/**
 * The project's recommendations after one change. `source` is the row that
 * changed: the project's own addition is added or removed, and leaves the
 * organization's recommendation as it is; an inherited one is switched on
 * or off in this project.
 */
export function projectRecommendationsWith(
  setup: CatalogProjectRecommendedConnectorSetup,
  ref: CapabilitySetupRecommendedConnectorRef,
  on: boolean,
  source: RecommendedConnectorRow['source'],
): StoredProjectRecommendedConnectorSetup {
  const added = uniqueRecommendationRefs(setup.added.map((item) => item.ref));
  const removed = uniqueRecommendationRefs(setup.removed);
  if (source === 'project')
    return {
      added: organizationRecommendationsWith(setup.added, ref, on),
      removed,
    };
  const others = removed.filter((stored) => stored.serverKey !== ref.serverKey);
  if (on) return { added, removed: others };
  if (others.length < removed.length) return { added, removed };
  const live = new Set(
    liveRecommendationSwitchOffs(setup).map((stored) => stored.serverKey),
  );
  if (live.size >= CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT)
    return { added, removed };
  // Make room by dropping switch-offs of recommendations that are gone.
  const kept = [...removed];
  while (kept.length >= CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT) {
    const stale = kept.findIndex((stored) => !live.has(stored.serverKey));
    if (stale < 0) return { added, removed };
    kept.splice(stale, 1);
  }
  return { added, removed: [...kept, ref] };
}
