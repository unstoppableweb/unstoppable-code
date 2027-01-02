import {
  DATA_SHARING_OPT_IN_FEATURES,
  type DataSharingOptInFeature,
  type TelemetryEnforcedScopeMap,
} from '@canopy/protocol';

export const DATA_SHARING_SCOPE_ORDER = [
  'metadata',
  'plans',
  'summaries',
  'transcripts',
] as const;

export type DataSharingScopeKey = (typeof DATA_SHARING_SCOPE_ORDER)[number];

type AssertScopeParity =
  keyof TelemetryEnforcedScopeMap extends DataSharingScopeKey
    ? DataSharingScopeKey extends keyof TelemetryEnforcedScopeMap
      ? true
      : never
    : never;
const _scopeParity: AssertScopeParity = true;
void _scopeParity;

export type DataSharingFeatureId =
  | 'feed-activity'
  | 'feed-search'
  | 'statistics'
  | 'member-profiles'
  | 'leaderboards'
  | 'cost-and-savings'
  | 'push-notifications'
  | 'implemented-plans'
  | 'shared-runs'
  | 'organization-memory';

export interface DataSharingFeature {
  id: DataSharingFeatureId;
  label: string;
  enforcementOnly?: boolean;
}

const FEATURE_LABELS: Record<DataSharingFeatureId, string> = {
  'feed-activity': 'Timeline activity',
  'feed-search': 'Timeline search',
  statistics: 'Statistics',
  'member-profiles': 'Member profiles',
  leaderboards: 'Leaderboards',
  'cost-and-savings': 'Cost & savings',
  'push-notifications': 'Push notifications',
  'implemented-plans': 'Implemented plans',
  'shared-runs': 'Shared runs',
  'organization-memory': 'Organization memory',
};

export function dataSharingFeatureLabel(id: DataSharingFeatureId): string {
  return FEATURE_LABELS[id];
}

export const ONBOARDING_SYNC_FEATURE_IDS: readonly DataSharingFeatureId[] = [
  'feed-activity',
  'statistics',
  'cost-and-savings',
  'push-notifications',
  'organization-memory',
];

function feature(
  id: DataSharingFeatureId,
  enforcementOnly?: boolean,
): DataSharingFeature {
  return enforcementOnly
    ? { id, label: FEATURE_LABELS[id], enforcementOnly: true }
    : { id, label: FEATURE_LABELS[id] };
}

export const DATA_SHARING_FEATURES: Record<
  DataSharingScopeKey,
  readonly DataSharingFeature[]
> = {
  metadata: [
    feature('feed-activity'),
    feature('statistics'),
    feature('member-profiles'),
    feature('leaderboards'),
    feature('cost-and-savings'),
    feature('push-notifications'),
  ],
  plans: [
    feature('feed-activity'),
    feature('statistics'),
    feature('member-profiles'),
    feature('leaderboards'),
    feature('implemented-plans'),
  ],
  summaries: [feature('feed-activity'), feature('feed-search')],
  transcripts: [feature('shared-runs', true), feature('organization-memory')],
};

export const DATA_SHARING_PREREQUISITE_SCOPE: DataSharingScopeKey = 'metadata';

export const DATA_SHARING_SCOPE_LABELS: Record<DataSharingScopeKey, string> = {
  metadata: 'Usage metadata',
  plans: 'Plans',
  summaries: 'Session summaries',
  transcripts: 'Transcripts',
};

export const DATA_SHARING_SCOPE_DESCRIPTIONS: Record<
  DataSharingScopeKey,
  string
> = {
  metadata:
    'Token counts, cost, timing, tool usage, branch/repo/PR names, billed provider account.',
  plans: 'Generated implementation plans.',
  summaries:
    'AI-written recaps of what each agent session did, generated from the conversation.',
  transcripts: 'Full chat and agent conversation text.',
};

export function dataSharingScopeRowHint(scope: DataSharingScopeKey): string {
  return DATA_SHARING_SCOPE_DESCRIPTIONS[scope].replace(/\.$/, '');
}

export function getDataSharingFeatures(
  scope: DataSharingScopeKey,
  options?: { includeEnforcementOnly?: boolean },
): readonly DataSharingFeature[] {
  const includeEnforcementOnly = options?.includeEnforcementOnly ?? true;
  const features = DATA_SHARING_FEATURES[scope];
  return includeEnforcementOnly
    ? features
    : features.filter((entry) => !entry.enforcementOnly);
}

export function dataSharingFeatureCaption(sharing: boolean): string {
  return sharing ? 'Powers' : 'Enables';
}

export function dataSharingDependencyNote(scope: DataSharingScopeKey): string {
  if (scope === 'transcripts') {
    return `${FEATURE_LABELS['organization-memory']} also needs ${DATA_SHARING_SCOPE_LABELS.metadata}, which is off.`;
  }
  return `Also needs ${DATA_SHARING_SCOPE_LABELS.metadata}, which is off.`;
}

export function dataSharingOrganizationAccessNote(
  scope: DataSharingScopeKey,
): string | null {
  switch (scope) {
    case 'plans':
      return "With Organization, your organization's owners can view and download these plans.";
    case 'summaries':
      return "With Organization, your organization's owners can view and download these summaries.";
    case 'transcripts':
      return "With Organization, your organization's owners can view and download these transcripts.";
    case 'metadata':
      return null;
  }
}

function optInScopes(
  feature: Exclude<DataSharingOptInFeature, 'shared-projects'>,
): readonly DataSharingScopeKey[] {
  return [
    'metadata',
    ...DATA_SHARING_SCOPE_ORDER.filter(
      (scope) =>
        scope !== 'metadata' &&
        DATA_SHARING_FEATURES[scope].some(
          (entry) => entry.id === feature && !entry.enforcementOnly,
        ),
    ),
  ];
}
export const DATA_SHARING_OPT_IN_SCOPES: Record<
  DataSharingOptInFeature,
  readonly DataSharingScopeKey[]
> = {
  'feed-activity': optInScopes('feed-activity'),
  statistics: optInScopes('statistics'),
  'member-profiles': optInScopes('member-profiles'),
  leaderboards: optInScopes('leaderboards'),
  'implemented-plans': optInScopes('implemented-plans'),
  'organization-memory': optInScopes('organization-memory'),
  'shared-projects': ['metadata'],
};
type AssertOptInPillParity =
  Exclude<
    DataSharingOptInFeature,
    'shared-projects'
  > extends DataSharingFeatureId
    ? true
    : never;
const _optInPillParity: AssertOptInPillParity = true;
void _optInPillParity;
for (const feature of DATA_SHARING_OPT_IN_FEATURES) {
  const scopes = DATA_SHARING_OPT_IN_SCOPES[feature];
  if (
    scopes.length === 0 ||
    scopes[0] !== 'metadata' ||
    new Set(scopes).size !== scopes.length
  ) {
    throw new Error('Invalid data-sharing consent mapping');
  }
}
