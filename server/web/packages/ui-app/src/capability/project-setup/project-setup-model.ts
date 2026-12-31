import type { IssueTrackerConnection } from '@canopy/protocol/canopy-core/core/integration/issue-tracker-provider-id';
import {
  CAPABILITY_SETUP_DISMISSED_RECOMMENDATION_LIMIT,
  CapabilitySetupShareablePluginRefSchema,
  capabilitySetupItemKey,
  type CapabilitySetupItem,
  type CapabilitySetupItemRef,
  type CatalogProjectSetupGetResult,
  type StoredProjectConnectorSetup,
  type StoredProjectRecommendedConnectorSetup,
} from '@canopy/protocol/canopy-core';

export const PROJECT_SETUP_SECTION_KINDS = [
  'skill',
  'plugin',
  'agent',
  'pipeline',
] as const;

export type ProjectSetupSectionKind =
  (typeof PROJECT_SETUP_SECTION_KINDS)[number];

export type ProjectSetupRowSource = 'organization' | 'project';

export const PROJECT_SETUP_SOURCE_LABEL: Readonly<
  Record<ProjectSetupRowSource, string>
> = {
  organization: 'Organization default',
  project: 'Added to this project',
};

export interface ProjectSetupRow {
  readonly key: string;
  readonly testKey: string;
  readonly ref: CapabilitySetupItemRef;
  readonly name: string;
  readonly description: string | null;
  readonly available: boolean;
  readonly source: ProjectSetupRowSource;
  readonly on: boolean;
}

export type ProjectSetupState = Pick<
  CatalogProjectSetupGetResult,
  | 'projectId'
  | 'organizationId'
  | 'revision'
  | 'organizationDefaults'
  | 'added'
  | 'removed'
  | 'dismissedRecommendations'
  | 'canEdit'
  | 'connectors'
  | 'recommendedConnectors'
  | 'issueTracker'
>;

export interface ProjectSetupWrite {
  readonly added: CapabilitySetupItemRef[];
  readonly removed: CapabilitySetupItemRef[];
  readonly dismissedRecommendations: string[];
  readonly connectors?: StoredProjectConnectorSetup;
  readonly recommendedConnectors?: StoredProjectRecommendedConnectorSetup;
  readonly issueTracker?: IssueTrackerConnection | null;
}

export function projectSetupSectionOf(
  ref: CapabilitySetupItemRef,
): ProjectSetupSectionKind | null {
  switch (ref.kind) {
    case 'skill':
      return 'skill';
    case 'plugin':
    case 'marketplacePlugin':
      return 'plugin';
    case 'agent':
      return 'agent';
    case 'pipeline':
      return 'pipeline';
  }
}

function testKeyOf(ref: CapabilitySetupItemRef): string {
  if (ref.kind !== 'marketplacePlugin') return `${ref.kind}-${ref.id}`;
  const name =
    ref.ref.type === 'skill' ? ref.ref.skill_name : ref.ref.plugin_name;
  return `marketplace-${name.replace(/[^A-Za-z0-9_-]/g, '-')}`;
}

function row(
  item: CapabilitySetupItem,
  source: ProjectSetupRowSource,
  on: boolean,
): ProjectSetupRow {
  return {
    key: capabilitySetupItemKey(item.ref),
    testKey: testKeyOf(item.ref),
    ref: item.ref,
    name: capabilitySetupItemName(item),
    description: item.description,
    available: item.available,
    source,
    on,
  };
}

export function projectSetupRows(
  state: ProjectSetupState,
  kind: ProjectSetupSectionKind,
): ProjectSetupRow[] {
  const ofKind = (item: CapabilitySetupItem): boolean =>
    projectSetupSectionOf(item.ref) === kind;
  const added = new Set(
    state.added.map((item) => capabilitySetupItemKey(item.ref)),
  );
  const removed = new Set(state.removed.map(capabilitySetupItemKey));
  const seen = new Set<string>();
  const rows: ProjectSetupRow[] = [];
  for (const item of state.organizationDefaults.filter(ofKind)) {
    const key = capabilitySetupItemKey(item.ref);
    if (added.has(key) || seen.has(key)) continue;
    seen.add(key);
    rows.push(row(item, 'organization', !removed.has(key)));
  }
  for (const item of state.added.filter(ofKind)) {
    const key = capabilitySetupItemKey(item.ref);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(row(item, 'project', true));
  }
  return rows;
}

export function projectSetupCandidates(
  state: ProjectSetupState,
  candidates: readonly CapabilitySetupItem[],
  kind: ProjectSetupSectionKind,
): CapabilitySetupItem[] {
  const taken = new Set(
    [...state.organizationDefaults, ...state.added].map((item) =>
      capabilitySetupItemKey(item.ref),
    ),
  );
  return candidates.filter(
    (item) =>
      item.available &&
      projectSetupSectionOf(item.ref) === kind &&
      !taken.has(capabilitySetupItemKey(item.ref)),
  );
}

export function projectSetupCurrentWrite(
  state: ProjectSetupState,
): ProjectSetupWrite {
  return {
    added: state.added.filter((item) => item.available).map((item) => item.ref),
    removed: [...state.removed],
    dismissedRecommendations: [...state.dismissedRecommendations],
  };
}

function without(
  refs: readonly CapabilitySetupItemRef[],
  ref: CapabilitySetupItemRef,
): CapabilitySetupItemRef[] {
  const key = capabilitySetupItemKey(ref);
  return refs.filter((candidate) => capabilitySetupItemKey(candidate) !== key);
}

export function withDefaultSwitched(
  state: ProjectSetupState,
  ref: CapabilitySetupItemRef,
  on: boolean,
): ProjectSetupWrite {
  const write = projectSetupCurrentWrite(state);
  const removed = without(write.removed, ref);
  return { ...write, removed: on ? removed : [...removed, ref] };
}

export function withItemAdded(
  state: ProjectSetupState,
  ref: CapabilitySetupItemRef,
): ProjectSetupWrite {
  const write = projectSetupCurrentWrite(state);
  return { ...write, added: [...without(write.added, ref), ref] };
}

export function withItemRemoved(
  state: ProjectSetupState,
  ref: CapabilitySetupItemRef,
): ProjectSetupWrite {
  const write = projectSetupCurrentWrite(state);
  return { ...write, added: without(write.added, ref) };
}

export function capabilitySetupItemName(item: CapabilitySetupItem): string {
  const id = 'id' in item.ref ? item.ref.id : undefined;
  if (item.available || (item.name !== '' && item.name !== id))
    return item.name;
  if (item.ref.kind === 'skill') return 'Removed skill';
  if (item.ref.kind === 'plugin' || item.ref.kind === 'marketplacePlugin')
    return 'Removed plugin';
  return item.name === '' ? (id ?? '') : item.name;
}

type MarketplaceRef = Extract<
  CapabilitySetupItemRef,
  { kind: 'marketplacePlugin' }
>;

export function recommendationSetupRef(ref: unknown): MarketplaceRef | null {
  const parsed = CapabilitySetupShareablePluginRefSchema.safeParse(ref);
  return parsed.success
    ? { kind: 'marketplacePlugin', ref: parsed.data }
    : null;
}

export function recommendationInstallsForEveryone(
  ref: MarketplaceRef,
): boolean {
  return ref.ref.type === 'plugin' || ref.ref.type === 'claude_plugin';
}

export function recommendationIsOpen(
  state: Pick<ProjectSetupState, 'added' | 'dismissedRecommendations'>,
  ref: MarketplaceRef,
): boolean {
  const key = capabilitySetupItemKey(ref);
  return (
    !state.dismissedRecommendations.includes(key) &&
    !state.added.some((item) => capabilitySetupItemKey(item.ref) === key)
  );
}

export function withRecommendationDismissed(
  state: ProjectSetupState,
  ref: MarketplaceRef,
): ProjectSetupWrite {
  const write = projectSetupCurrentWrite(state);
  const key = capabilitySetupItemKey(ref);
  const dismissed = [
    ...write.dismissedRecommendations.filter((entry) => entry !== key),
    key,
  ];
  return {
    ...write,
    dismissedRecommendations: dismissed.slice(
      Math.max(
        0,
        dismissed.length - CAPABILITY_SETUP_DISMISSED_RECOMMENDATION_LIMIT,
      ),
    ),
  };
}

export function projectSetupSectionKinds(
  agentsAndPipelinesEnabled: boolean,
): readonly ProjectSetupSectionKind[] {
  return PROJECT_SETUP_SECTION_KINDS.filter(
    (kind) =>
      (kind !== 'agent' && kind !== 'pipeline') || agentsAndPipelinesEnabled,
  );
}
