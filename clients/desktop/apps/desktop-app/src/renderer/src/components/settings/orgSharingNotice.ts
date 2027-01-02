import {
  resolveEffectiveTelemetrySharing,
  resolveTelemetryEnforcementByOrganization,
} from '@canopy/desktop-shared/lib/telemetry-enforcement';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import {
  TELEMETRY_SHARING_SCOPES,
  type CanopyCloudAccountPublicState,
  type PreferencesData,
  type TelemetryScopeKey,
  type TelemetrySharingPreferences,
} from '@canopy/desktop-shared/types';
import { normalizeUuid } from '@canopy/execution-engine/lib/workspace-owner';

export type OrgSharingNoticePreferences = Pick<
  PreferencesData,
  'telemetrySharing' | 'orgSharingNoticesSeen' | 'dataChoicesConfirmedAt'
>;

export interface OrgSharingRequirement {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly requiredScopes: readonly TelemetryScopeKey[];
  readonly signature: string;
}

export type OrgSharingNoticeDecision =
  | { readonly kind: 'wait' }
  | { readonly kind: 'none' }
  | { readonly kind: 'seed'; readonly seen: Record<string, string> }
  | {
      readonly kind: 'show';
      readonly requirement: OrgSharingRequirement;
      readonly remaining: number;
    };

export function orgSharingRequirementSignature(
  scopes: readonly TelemetryScopeKey[],
): string {
  return [...new Set(scopes)].sort().join(',');
}

export function isSignedInMemberAccount(
  account: CanopyCloudAccountPublicState | null,
): boolean {
  return account !== null && account.hasApiKey && !isGuestAccount(account);
}

function withAllScopesOff(
  sharing: TelemetrySharingPreferences,
): TelemetrySharingPreferences {
  const next: TelemetrySharingPreferences = { ...sharing };
  for (const scope of TELEMETRY_SHARING_SCOPES) next[scope] = 'off';
  return next;
}

export function resolveOrgSharingRequirements(
  account: CanopyCloudAccountPublicState,
  sharing: TelemetrySharingPreferences,
): OrgSharingRequirement[] {
  const byOrganization = resolveTelemetryEnforcementByOrganization(account);
  const personalId = normalizeUuid(account.personalOrganizationId);
  const requirements = new Map<string, OrgSharingRequirement>();
  const baseline = withAllScopesOff(sharing);

  for (const membership of account.organizations ?? []) {
    const organizationId = normalizeUuid(membership.id);
    if (!organizationId || organizationId === personalId) continue;
    if (requirements.has(organizationId)) continue;
    const policy = byOrganization.get(organizationId);
    if (!policy) continue;

    const pinned = resolveEffectiveTelemetrySharing(
      baseline,
      policy.enforcement,
    );
    const requiredScopes = TELEMETRY_SHARING_SCOPES.filter(
      (scope) => pinned[scope] === 'organization',
    );
    if (requiredScopes.length === 0) continue;

    const effective = resolveEffectiveTelemetrySharing(
      sharing,
      policy.enforcement,
    );
    const exceedsOwnChoice = requiredScopes.some(
      (scope) =>
        effective[scope] === 'organization' &&
        sharing[scope] !== 'organization',
    );
    if (!exceedsOwnChoice) continue;

    requirements.set(organizationId, {
      organizationId,
      organizationName:
        membership.name.trim().length > 0
          ? membership.name
          : policy.organizationName,
      requiredScopes,
      signature: orgSharingRequirementSignature(requiredScopes),
    });
  }

  return [...requirements.values()].sort((a, b) =>
    a.organizationId < b.organizationId
      ? -1
      : a.organizationId > b.organizationId
        ? 1
        : 0,
  );
}

export function decideOrgSharingNotice(
  account: CanopyCloudAccountPublicState | null,
  preferences: OrgSharingNoticePreferences | null,
): OrgSharingNoticeDecision {
  if (account === null || preferences === null) return { kind: 'wait' };
  const signedIn = isSignedInMemberAccount(account);
  if (signedIn && account.telemetryEnforcementUnavailable === true) {
    return { kind: 'wait' };
  }

  const needsSeed =
    preferences.dataChoicesConfirmedAt === undefined &&
    preferences.orgSharingNoticesSeen === undefined;
  if (!signedIn) return needsSeed ? { kind: 'wait' } : { kind: 'none' };

  const requirements = resolveOrgSharingRequirements(
    account,
    preferences.telemetrySharing,
  );
  if (needsSeed) {
    const seen: Record<string, string> = {};
    for (const requirement of requirements) {
      seen[requirement.organizationId] = requirement.signature;
    }
    return { kind: 'seed', seen };
  }

  const seen = preferences.orgSharingNoticesSeen ?? {};
  const pending = requirements.filter(
    (requirement) => seen[requirement.organizationId] !== requirement.signature,
  );
  const [next, ...rest] = pending;
  return next
    ? { kind: 'show', requirement: next, remaining: rest.length }
    : { kind: 'none' };
}
