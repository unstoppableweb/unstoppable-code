import type { DataSharingOptInFeature } from '@canopy/protocol/canopy-server';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type {
  CanopyCloudAccountPublicState,
  PreferencesData,
  TelemetryScopeKey,
  TelemetrySharingPreferences,
} from '@canopy/desktop-shared/types';
import { TELEMETRY_SHARING_SCOPES } from '@canopy/desktop-shared/types';
import { isConclusiveAccountRead } from '@canopy/desktop-shared/lib/canopy-cloud-account-read';
import {
  resolveEffectiveTelemetrySharing,
  resolveTelemetryEnforcementByOrganization,
  type TelemetryEnforcement,
} from '@canopy/desktop-shared/lib/telemetry-enforcement';
import { normalizeUuid } from '@canopy/execution-engine/lib/workspace-owner';
import { DATA_SHARING_OPT_IN_SCOPES } from '@canopy/ui-shared/lib/data-sharing-features';
import { findOrganizationName } from '@/lib/organizationName';
import { sharesWithOrganization } from './telemetry-sharing';

export type OptInLoad<T> =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready'; value: T };

export interface DataSharingOptInDisclosure {
  organizationId: string;
  organizationName: string;
  allowedScopes: TelemetryScopeKey[];
  skippedScopes: TelemetryScopeKey[];
  additionalScopes: TelemetryScopeKey[];
}

export interface DataSharingOptInPersonalDisclosure {
  organizationId: null;
  allowedScopes: TelemetryScopeKey[];
}

export type DataSharingOptInResolution =
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  | { kind: 'managed'; organizationId: string; organizationName: string }
  | {
      kind: 'shared';
      audience: 'organization';
      organizationId: string;
      organizationName: string;
    }
  | { kind: 'shared'; audience: 'personal'; organizationId: null }
  | { kind: 'dismissed' }
  | ({
      kind: 'needs-opt-in';
      audience: 'organization';
    } & DataSharingOptInDisclosure)
  | ({
      kind: 'needs-opt-in';
      audience: 'personal';
    } & DataSharingOptInPersonalDisclosure);

export interface ResolveDataSharingOptInInput {
  feature: DataSharingOptInFeature;
  organizationId: string | null;
  account: OptInLoad<CanopyCloudAccountPublicState>;
  preferences: OptInLoad<
    Pick<PreferencesData, 'telemetrySharing' | 'dataSharingOptInHints'>
  >;
  passive: boolean;
  reviewShared?: boolean;
}

const NO_ENFORCEMENT: TelemetryEnforcement = {
  required: {
    metadata: false,
    plans: false,
    summaries: false,
    transcripts: false,
  },
  prohibited: {
    metadata: false,
    plans: false,
    summaries: false,
    transcripts: false,
  },
};

export function scopeReachesOrganization(
  effective: TelemetrySharingPreferences,
  scope: TelemetryScopeKey,
): boolean {
  if (scope === 'plans') return sharesWithOrganization(effective.plans);
  if (!sharesWithOrganization(effective.metadata)) return false;
  if (scope === 'metadata') return true;
  return effective[scope] === effective.metadata;
}

function withOrganizationVisibility(
  sharing: TelemetrySharingPreferences,
  scopes: readonly TelemetryScopeKey[],
): TelemetrySharingPreferences {
  const next = { ...sharing };
  for (const scope of scopes) next[scope] = 'organization';
  return next;
}

function consequentialScopes(
  sharing: TelemetrySharingPreferences,
  allowedScopes: readonly TelemetryScopeKey[],
  requiredScopes: readonly TelemetryScopeKey[],
  enforcements: readonly TelemetryEnforcement[],
): TelemetryScopeKey[] {
  const next = withOrganizationVisibility(sharing, allowedScopes);
  return TELEMETRY_SHARING_SCOPES.filter(
    (scope) =>
      !requiredScopes.includes(scope) &&
      enforcements.some(
        (enforcement) =>
          !scopeReachesOrganization(
            resolveEffectiveTelemetrySharing(sharing, enforcement),
            scope,
          ) &&
          scopeReachesOrganization(
            resolveEffectiveTelemetrySharing(next, enforcement),
            scope,
          ),
      ),
  );
}

function accountIsAuthoritative(
  account: CanopyCloudAccountPublicState,
): boolean {
  return (
    isConclusiveAccountRead(account) &&
    account.hasApiKey &&
    account.account !== undefined &&
    account.enforcedSettings !== undefined &&
    account.telemetryEnforcementUnavailable !== true
  );
}

function accountCanOptInPersonally(
  account: CanopyCloudAccountPublicState,
): boolean {
  return (
    isConclusiveAccountRead(account) &&
    account.hasApiKey &&
    account.account !== undefined
  );
}

function resolvePersonalDataSharingOptIn(
  feature: DataSharingOptInFeature,
  account: CanopyCloudAccountPublicState,
  preferences: Pick<
    PreferencesData,
    'telemetrySharing' | 'dataSharingOptInHints'
  >,
  passive: boolean,
  reviewShared: boolean,
): DataSharingOptInResolution {
  if (feature !== 'shared-projects' || !accountCanOptInPersonally(account)) {
    return { kind: 'unavailable' };
  }
  const allowedScopes = [...DATA_SHARING_OPT_IN_SCOPES[feature]];
  const missing = allowedScopes.filter(
    (scope) => preferences.telemetrySharing[scope] === 'off',
  );
  if (missing.length === 0 && !reviewShared) {
    return { kind: 'shared', audience: 'personal', organizationId: null };
  }
  if (passive && preferences.dataSharingOptInHints?.[feature]) {
    return { kind: 'dismissed' };
  }
  return {
    kind: 'needs-opt-in',
    audience: 'personal',
    organizationId: null,
    allowedScopes,
  };
}

export function resolveDataSharingOptIn({
  feature,
  organizationId,
  account,
  preferences,
  passive,
  reviewShared = false,
}: ResolveDataSharingOptInInput): DataSharingOptInResolution {
  if (account.status === 'loading' || preferences.status === 'loading') {
    return { kind: 'loading' };
  }
  if (account.status === 'error' || preferences.status === 'error') {
    return { kind: 'unavailable' };
  }
  if (organizationId === null) {
    return resolvePersonalDataSharingOptIn(
      feature,
      account.value,
      preferences.value,
      passive,
      reviewShared,
    );
  }
  const orgId = normalizeUuid(organizationId);
  if (!orgId || !accountIsAuthoritative(account.value)) {
    return { kind: 'unavailable' };
  }
  const organizationName = findOrganizationName(
    account.value.organizations,
    orgId,
  );
  if (organizationName === null) return { kind: 'unavailable' };

  const byOrg = resolveTelemetryEnforcementByOrganization(account.value);
  const enforcement = byOrg.get(orgId)?.enforcement ?? NO_ENFORCEMENT;
  if (enforcement.prohibited.metadata) {
    return { kind: 'managed', organizationId: orgId, organizationName };
  }

  const required = DATA_SHARING_OPT_IN_SCOPES[feature];
  const allowedScopes = required.filter(
    (scope) => !enforcement.prohibited[scope],
  );
  const skippedScopes = required.filter(
    (scope) => enforcement.prohibited[scope],
  );
  const sharing = preferences.value.telemetrySharing;
  const effective = resolveEffectiveTelemetrySharing(sharing, enforcement);
  const missing = allowedScopes.filter(
    (scope) => !scopeReachesOrganization(effective, scope),
  );
  if (missing.length === 0 && !reviewShared) {
    return skippedScopes.length > 0
      ? { kind: 'managed', organizationId: orgId, organizationName }
      : {
          kind: 'shared',
          audience: 'organization',
          organizationId: orgId,
          organizationName,
        };
  }

  if (passive && preferences.value.dataSharingOptInHints?.[feature]) {
    return { kind: 'dismissed' };
  }

  const enforcements = [
    enforcement,
    NO_ENFORCEMENT,
    ...Array.from(byOrg.values(), (entry) => entry.enforcement),
  ];
  return {
    kind: 'needs-opt-in',
    audience: 'organization',
    organizationId: orgId,
    organizationName,
    allowedScopes,
    skippedScopes,
    additionalScopes: consequentialScopes(
      sharing,
      allowedScopes,
      required,
      enforcements,
    ),
  };
}

export function dataSharingOptInDisclosureKey(
  resolution: DataSharingOptInResolution,
): string {
  if (resolution.kind !== 'needs-opt-in') return resolution.kind;
  if (resolution.audience === 'personal') {
    return ['personal', resolution.allowedScopes.join(',')].join('|');
  }
  return [
    resolution.organizationId,
    resolution.organizationName,
    resolution.allowedScopes.join(','),
    resolution.skippedScopes.join(','),
    resolution.additionalScopes.join(','),
  ].join('|');
}

export function resolveOrgMemoryOptInOrganization(
  eligibleOrganizationIds: readonly string[],
  context: WorkspaceContext,
): string | null {
  const eligible = eligibleOrganizationIds.map((id) => id.toLowerCase());
  if (context.kind === 'organization') {
    const selected = context.organizationId.toLowerCase();
    if (eligible.includes(selected)) return selected;
  }
  return eligible.length === 1 ? (eligible[0] ?? null) : null;
}

export function optInOrganizationName(
  resolution: DataSharingOptInResolution,
): string {
  if (resolution.kind === 'managed') return resolution.organizationName;
  if (resolution.kind === 'needs-opt-in' || resolution.kind === 'shared') {
    return resolution.audience === 'organization'
      ? resolution.organizationName
      : '';
  }
  return '';
}
