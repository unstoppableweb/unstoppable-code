import type {
  CanopyOrgEnforcedSettings,
  OrgEnforcedPolicyKind,
} from '@canopy/protocol';

export interface OrgEnforcedConsentItem {
  policyKind: OrgEnforcedPolicyKind;
  title: string;
  details: string[];
  disposition: 'required' | 'blocked';
}

const TELEMETRY_SCOPE_DETAIL_LABELS: {
  key: 'metadata' | 'plans' | 'summaries' | 'transcripts';
  label: string;
}[] = [
  { key: 'metadata', label: 'Usage metadata' },
  { key: 'plans', label: 'Plans' },
  { key: 'summaries', label: 'Session summaries' },
  { key: 'transcripts', label: 'Transcripts' },
];

type TelemetryScopeFlags = Record<
  (typeof TELEMETRY_SCOPE_DETAIL_LABELS)[number]['key'],
  boolean
>;

function noScopes(): TelemetryScopeFlags {
  return {
    metadata: false,
    plans: false,
    summaries: false,
    transcripts: false,
  };
}

export function describeEnforcedPolicies(
  settings: CanopyOrgEnforcedSettings[] | null | undefined,
): OrgEnforcedConsentItem[] {
  if (!settings || settings.length === 0) {
    return [];
  }

  const required = noScopes();
  const prohibited = noScopes();

  const gatewayBaseUrls: string[] = [];
  let gatewayIsExclusive = false;

  for (const org of settings) {
    for (const policy of org.policies) {
      switch (policy.kind) {
        case 'telemetry-sync':
          for (const scope of TELEMETRY_SCOPE_DETAIL_LABELS) {
            if (policy.scopes[scope.key] === true) {
              required[scope.key] = true;
            }
            if (policy.prohibitedScopes?.[scope.key] === true) {
              prohibited[scope.key] = true;
            }
          }
          break;
        case 'model-policy':
          break;
        case 'usage-data':
          break;
        case 'model-gateway': {
          if (policy.enforced === true) {
            if (!gatewayIsExclusive) {
              gatewayBaseUrls.length = 0;
              const baseUrl = policy.baseUrl.trim();
              if (baseUrl.length > 0) gatewayBaseUrls.push(baseUrl);
              gatewayIsExclusive = true;
            }
          } else if (!gatewayIsExclusive) {
            const baseUrl = policy.baseUrl.trim();
            if (baseUrl.length > 0 && !gatewayBaseUrls.includes(baseUrl)) {
              gatewayBaseUrls.push(baseUrl);
            }
          }
          break;
        }
        default: {
          const _exhaustive: never = policy;
          void _exhaustive;
          break;
        }
      }
    }
  }

  for (const scope of TELEMETRY_SCOPE_DETAIL_LABELS) {
    if (prohibited[scope.key]) {
      required[scope.key] = false;
    }
  }

  const items: OrgEnforcedConsentItem[] = [];

  const requiredDetails = TELEMETRY_SCOPE_DETAIL_LABELS.filter(
    (scope) => required[scope.key],
  ).map((scope) => scope.label);
  if (requiredDetails.length > 0) {
    items.push({
      policyKind: 'telemetry-sync',
      title: 'Telemetry sync',
      details: requiredDetails,
      disposition: 'required',
    });
  }

  if (gatewayBaseUrls.length > 0) {
    items.push({
      policyKind: 'model-gateway',
      title: 'AI gateway',
      details: [
        ...gatewayBaseUrls,
        gatewayIsExclusive
          ? 'Your agents run only through this gateway.'
          : 'You can still use your other models alongside it.',
      ],
      disposition: 'required',
    });
  }

  const blockedDetails = TELEMETRY_SCOPE_DETAIL_LABELS.filter(
    (scope) => prohibited[scope.key],
  ).map((scope) => scope.label);
  if (blockedDetails.length > 0) {
    items.push({
      policyKind: 'telemetry-sync',
      title: 'Blocked from sharing',
      details: blockedDetails,
      disposition: 'blocked',
    });
  }

  return items;
}
