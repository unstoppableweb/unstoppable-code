import type {
  CanopyCloudAccountPublicState,
  TelemetrySharingPreferences,
  TelemetrySharingVisibility,
  WorkspaceContext,
  WorkspaceContextOrganization,
} from '@canopy/desktop-shared/types';
import {
  DATA_SHARING_SCOPE_LABELS,
  DATA_SHARING_SCOPE_ORDER,
  dataSharingScopeRowHint,
} from '@canopy/ui-shared/lib/data-sharing-features';

export const TELEMETRY_SCOPE_ORDER: readonly TelemetrySharingVisibility[] = [
  'off',
  'private',
  'team',
  'organization',
];

export const DEFAULT_TELEMETRY_SHARING: TelemetrySharingPreferences = {
  transcripts: 'off',
  plans: 'off',
  metadata: 'off',
  summaries: 'off',
};

export const TELEMETRY_SCOPE_LABELS: Record<
  TelemetrySharingVisibility,
  string
> = {
  off: 'Off',
  private: 'Just me',
  team: 'Team',
  organization: 'Organization',
};

export const TELEMETRY_SCOPE_DESCRIPTIONS: Record<
  TelemetrySharingVisibility,
  string
> = {
  off: 'Not shared. This data stays on your machine.',
  private: 'Uploaded but kept to you: only you can see it.',
  team: 'Uploaded and visible to members of your team.',
  organization: 'Uploaded and visible to everyone in your organization.',
};

export function resolveTelemetryScopeDescriptions(
  context: WorkspaceContext,
  organizations: readonly WorkspaceContextOrganization[],
): Record<TelemetrySharingVisibility, string> {
  if (context.kind !== 'organization') {
    return {
      ...TELEMETRY_SCOPE_DESCRIPTIONS,
      organization:
        'Applies when you work in an organization. Personal work stays private.',
    };
  }
  const selectedId = context.organizationId.toLowerCase();
  const name = organizations.find(
    (organization) => organization.id.toLowerCase() === selectedId,
  )?.name;
  return {
    ...TELEMETRY_SCOPE_DESCRIPTIONS,
    organization: name
      ? `Uploaded and visible to everyone in ${name}.`
      : TELEMETRY_SCOPE_DESCRIPTIONS.organization,
  };
}

export interface TelemetryDataTypeMeta {
  key: keyof TelemetrySharingPreferences;
  label: string;
  description: string;
}

export const TELEMETRY_DATA_TYPES: readonly TelemetryDataTypeMeta[] =
  DATA_SHARING_SCOPE_ORDER.map((key): TelemetryDataTypeMeta => ({
    key,
    label: DATA_SHARING_SCOPE_LABELS[key],
    description: dataSharingScopeRowHint(key),
  }));

export function resolveAvailableTelemetryScopes(
  account: CanopyCloudAccountPublicState | null,
): TelemetrySharingVisibility[] {
  const scopes: TelemetrySharingVisibility[] = ['off', 'private'];
  if (account?.organizations && account.organizations.length > 0) {
    scopes.push('organization');
  }
  return scopes;
}

export function sharesWithOrganization(
  value: TelemetrySharingVisibility,
): boolean {
  return value === 'organization' || value === 'team';
}
