import {
  ORG_PROJECT_ACTIVITY_KINDS,
  type OrgProjectActivityKind,
} from '@canopy/protocol/org-projects';
import type {
  CanopyCloudAccountPublicState,
  OrgProhibitableUsageDataKey,
  TelemetryScopeKey,
  TelemetrySharingPreferences,
  TelemetrySharingVisibility,
} from '../types';
import {
  ORG_PROHIBITABLE_USAGE_DATA_KEYS,
  TELEMETRY_SHARING_SCOPES,
} from '../types';
import { normalizeUuid } from '@canopy/execution-engine/lib/workspace-owner';

export interface EnforcedTelemetryScopes {
  transcripts: boolean;
  plans: boolean;
  metadata: boolean;
  summaries: boolean;
}

export interface TelemetryEnforcement {
  required: EnforcedTelemetryScopes;
  prohibited: EnforcedTelemetryScopes;
}

export interface OrgTelemetryEnforcement {
  organizationName: string;
  enforcement: TelemetryEnforcement;
}

function emptyScopes(): EnforcedTelemetryScopes {
  return {
    transcripts: false,
    plans: false,
    metadata: false,
    summaries: false,
  };
}

export function isEmptyEnforcedScopes(
  scopes: EnforcedTelemetryScopes,
): boolean {
  return TELEMETRY_SHARING_SCOPES.every((scope) => !scopes[scope]);
}

export function resolveAccountWideTelemetryEnforcement(
  account: CanopyCloudAccountPublicState | null,
): TelemetryEnforcement {
  const required = emptyScopes();
  const prohibited = emptyScopes();

  const settings = account?.enforcedSettings;
  if (!settings) {
    return { required, prohibited };
  }

  for (const org of settings) {
    for (const policy of org.policies) {
      if (policy.kind !== 'telemetry-sync') {
        continue;
      }
      for (const scope of TELEMETRY_SHARING_SCOPES) {
        if (policy.scopes[scope] === true) {
          required[scope] = true;
        }
        if (policy.prohibitedScopes?.[scope] === true) {
          prohibited[scope] = true;
        }
      }
    }
  }

  for (const scope of TELEMETRY_SHARING_SCOPES) {
    if (prohibited[scope]) {
      required[scope] = false;
    }
  }

  return { required, prohibited };
}

export function resolveTelemetryEnforcementByOrganization(
  account: CanopyCloudAccountPublicState | null,
): ReadonlyMap<string, OrgTelemetryEnforcement> {
  const byOrg = new Map<string, OrgTelemetryEnforcement>();

  for (const org of account?.enforcedSettings ?? []) {
    const organizationId = normalizeUuid(org.organizationId);
    if (!organizationId) continue;

    const existing = byOrg.get(organizationId);
    const required = existing
      ? { ...existing.enforcement.required }
      : emptyScopes();
    const prohibited = existing
      ? { ...existing.enforcement.prohibited }
      : emptyScopes();

    for (const policy of org.policies) {
      if (policy.kind !== 'telemetry-sync') continue;
      for (const scope of TELEMETRY_SHARING_SCOPES) {
        if (policy.scopes[scope] === true) required[scope] = true;
        if (policy.prohibitedScopes?.[scope] === true) {
          prohibited[scope] = true;
        }
      }
    }

    for (const scope of TELEMETRY_SHARING_SCOPES) {
      if (prohibited[scope]) required[scope] = false;
    }

    byOrg.set(organizationId, {
      organizationName: org.organizationName,
      enforcement: { required, prohibited },
    });
  }

  return byOrg;
}

export type UsageDataProhibitions = Record<
  OrgProhibitableUsageDataKey,
  boolean
>;

export interface OrgUsageDataProhibition {
  organizationName: string;
  prohibited: UsageDataProhibitions;
}

export function emptyUsageDataProhibitions(): UsageDataProhibitions {
  return {
    productAnalytics: false,
    sessionReplay: false,
    errorReports: false,
    activeUseSignal: false,
    featureFlagIdentity: false,
  };
}

export function resolveUsageDataProhibitionByOrganization(
  account: CanopyCloudAccountPublicState | null,
): ReadonlyMap<string, OrgUsageDataProhibition> {
  const byOrg = new Map<string, OrgUsageDataProhibition>();

  for (const org of account?.enforcedSettings ?? []) {
    const organizationId = normalizeUuid(org.organizationId);
    if (!organizationId) continue;

    for (const policy of org.policies) {
      if (policy.kind !== 'usage-data') continue;
      const existing = byOrg.get(organizationId);
      const prohibited = existing
        ? { ...existing.prohibited }
        : emptyUsageDataProhibitions();
      for (const key of ORG_PROHIBITABLE_USAGE_DATA_KEYS) {
        if (policy.prohibited[key] === true) prohibited[key] = true;
      }
      byOrg.set(organizationId, {
        organizationName: org.organizationName,
        prohibited,
      });
    }
  }

  return byOrg;
}

export function enforcementForOrganization(
  byOrg: ReadonlyMap<string, OrgTelemetryEnforcement>,
  orgId: string | null,
): TelemetryEnforcement {
  const normalizedId = normalizeUuid(orgId);
  const match = normalizedId ? byOrg.get(normalizedId) : undefined;
  return (
    match?.enforcement ?? {
      required: emptyScopes(),
      prohibited: emptyScopes(),
    }
  );
}

export function applyTelemetryEnforcement(
  sharing: TelemetrySharingPreferences,
  enforcement: TelemetryEnforcement,
): TelemetrySharingPreferences {
  if (
    isEmptyEnforcedScopes(enforcement.required) &&
    isEmptyEnforcedScopes(enforcement.prohibited)
  ) {
    return sharing;
  }
  const next: TelemetrySharingPreferences = { ...sharing };
  for (const scope of TELEMETRY_SHARING_SCOPES) {
    const pinned = enforcedValueForScope(enforcement, scope);
    if (pinned !== null) {
      next[scope] = pinned;
    }
  }
  return next;
}

export function resolveEffectiveTelemetrySharing(
  sharing: TelemetrySharingPreferences,
  enforcement: TelemetryEnforcement,
): TelemetrySharingPreferences {
  const effective = applyTelemetryEnforcement(sharing, enforcement);
  if (
    !enforcement.prohibited.metadata &&
    (enforcement.required.transcripts || enforcement.required.summaries)
  ) {
    return { ...effective, metadata: 'organization' };
  }
  return effective;
}

export function resolveActivityRepairSharing(
  effective: TelemetrySharingPreferences,
): { share: false } | { share: true; withheldKinds: OrgProjectActivityKind[] } {
  if (effective.metadata !== 'organization') return { share: false };
  return {
    share: true,
    withheldKinds: ORG_PROJECT_ACTIVITY_KINDS.filter(
      (kind) => effective[kind] !== 'organization',
    ),
  };
}

export function enforcedValueForScope(
  enforcement: TelemetryEnforcement,
  scope: TelemetryScopeKey,
): TelemetrySharingVisibility | null {
  if (enforcement.prohibited[scope]) {
    return 'off';
  }
  if (enforcement.required[scope]) {
    return 'organization';
  }
  return null;
}
