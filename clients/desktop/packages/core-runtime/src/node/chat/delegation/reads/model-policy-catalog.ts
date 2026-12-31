import {
  managedDelegationBillingGroup,
  managedDelegationRouteKey,
  type ManagedDelegationBillingKind,
  type ManagedDelegationPolicyBillingGroup,
  type ManagedDelegationPolicyCatalog,
  type ManagedDelegationPolicyModel,
  type ManagedDelegationPolicyRoute,
  type ManagedDelegationRouteAvailability,
} from '@canopy/protocol/delegation/model-policy';

/**
 * Cursor picks the concrete model for this choice, so it can't be held to a
 * Selected models allowlist.
 */
const AUTO_MODEL_IDS: readonly string[] = ['cursor-default'];
const AUTO_MODEL_REASON =
  'The provider chooses the model, so it can’t be limited to selected models.';

const HARNESS_LABELS: Readonly<Record<string, string>> = {
  antigravity: 'Antigravity',
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  copilot: 'GitHub Copilot',
  opencode: 'OpenCode',
};

const ACCOUNT_LABELS: Readonly<Record<string, string>> = {
  antigravity: 'Google account',
  claude: 'Claude account',
  codex: 'ChatGPT account',
  cursor: 'Cursor account',
  copilot: 'GitHub account',
};

function harnessLabel(harness: string): string {
  return HARNESS_LABELS[harness] ?? harness;
}

function billingLabel(
  harness: string,
  billing: ManagedDelegationBillingKind,
): string {
  switch (billing) {
    case 'ai-credits':
      return 'AI Credits';
    case 'org-gateway':
      return 'Organization gateway';
    case 'api-key':
      return 'API key';
    default:
      return ACCOUNT_LABELS[harness] ?? 'Provider account';
  }
}

function parseBillingKind(value: string): ManagedDelegationBillingKind {
  return value === 'ai-credits' ||
    value === 'org-gateway' ||
    value === 'api-key'
    ? value
    : 'account';
}

export function formatDelegationRouteLabel(routeKey: string): string {
  const split = routeKey.lastIndexOf(':');
  const harness = routeKey.slice(0, split);
  const billing = parseBillingKind(routeKey.slice(split + 1));
  return `${harnessLabel(harness)} · ${billingLabel(harness, billing)}`;
}

function billingGroupFor(groupId: string): ManagedDelegationPolicyBillingGroup {
  if (groupId === 'ai-credits') {
    return {
      id: groupId,
      label: 'AI Credits',
      description: 'Uses AI Credits across supported providers',
    };
  }
  if (groupId === 'org-gateway') {
    return {
      id: groupId,
      label: 'Organization gateway',
      description: 'Uses your organization’s AI gateway',
    };
  }
  const harness = groupId.slice(0, groupId.lastIndexOf(':'));
  return {
    id: groupId,
    label: formatDelegationRouteLabel(groupId),
    description: groupId.endsWith(':api-key')
      ? `Uses an API key from your environment with ${harnessLabel(harness)}`
      : `Uses your signed-in ${ACCOUNT_LABELS[harness] ?? 'provider account'}`,
  };
}

/** One configured model entry fed into the pure policy catalog builder. */
export interface DelegationPolicyCatalogModelInput {
  readonly id: string;
  readonly label: string;
  readonly harness: string;
  readonly modelSource?: string;
  readonly enabled: boolean;
  readonly selectable: boolean;
  readonly vendor?: string;
  readonly family?: { readonly id: string; readonly label: string };
  readonly gatewayBilling?: 'ai-credits' | 'org-gateway' | null;
  readonly isRawOpenCodeModel?: boolean;
}

/** Cached account availability state for a provider harness. */
export interface DelegationPolicyRouteState {
  readonly availability: ManagedDelegationRouteAvailability;
  readonly reason?: string;
}

/** Pure facts source for building the Allowed models policy catalog. */
export interface DelegationModelPolicyCatalogSource {
  readonly models: readonly DelegationPolicyCatalogModelInput[];
  readonly hasAnthropicApiKey: boolean;
  readonly antigravityAdmitted?: boolean;
  readonly accountAvailability?: (
    harness: string,
  ) => DelegationPolicyRouteState;
}

const DEFAULT_ACCOUNT_AVAILABILITY: DelegationPolicyRouteState = {
  availability: 'unknown',
  reason: 'Availability is checked when a subagent starts.',
};

function routeBillingKinds(
  model: DelegationPolicyCatalogModelInput,
  hasAnthropicApiKey: boolean,
): readonly ManagedDelegationBillingKind[] {
  const { harness } = model;
  const gateway = model.gatewayBilling ?? null;
  if (harness === 'opencode') {
    return gateway && !model.isRawOpenCodeModel ? [gateway] : ['account'];
  }
  if (harness !== 'claude' && harness !== 'codex') return ['account'];
  const kinds: ManagedDelegationBillingKind[] = [];
  if (model.modelSource !== 'ai-gateway') kinds.push('account');
  if (gateway) kinds.push(gateway);
  if (harness === 'claude' && hasAnthropicApiKey) kinds.push('api-key');
  return kinds;
}

function defaultVendorFor(
  model: DelegationPolicyCatalogModelInput,
): string | undefined {
  if (model.vendor) return model.vendor;
  if (model.modelSource === 'ai-gateway') return undefined;
  if (model.harness === 'antigravity') return 'Google';
  if (model.harness === 'claude') return 'Anthropic';
  if (model.harness === 'codex') return 'OpenAI';
  return undefined;
}

/** Side-effect free policy catalog builder shared by daemon and desktop. */
export function buildDelegationModelPolicyCatalog(
  source: DelegationModelPolicyCatalogSource,
): ManagedDelegationPolicyCatalog {
  const groups = new Map<string, ManagedDelegationPolicyBillingGroup>();
  const models: ManagedDelegationPolicyModel[] = [];
  const accountState =
    source.accountAvailability ??
    ((): DelegationPolicyRouteState => DEFAULT_ACCOUNT_AVAILABILITY);

  for (const model of source.models) {
    if (!model.selectable && model.enabled) continue;
    const { harness } = model;
    const routes = routeBillingKinds(model, source.hasAnthropicApiKey).map(
      (billing): ManagedDelegationPolicyRoute => {
        const key = managedDelegationRouteKey(harness, billing);
        const billingGroup = managedDelegationBillingGroup(key);
        if (!groups.has(billingGroup)) {
          groups.set(billingGroup, billingGroupFor(billingGroup));
        }
        const state: DelegationPolicyRouteState =
          billing === 'account'
            ? accountState(harness)
            : billing === 'api-key'
              ? { availability: 'available' }
              : {
                  availability: 'unknown',
                  reason:
                    'Billing availability is checked when a subagent starts.',
                };
        return {
          key,
          billingGroup,
          label: formatDelegationRouteLabel(key),
          ...state,
        };
      },
    );
    const vendor = defaultVendorFor(model);
    models.push({
      modelId: model.id,
      label: model.label,
      ...(vendor ? { vendor } : {}),
      ...(model.family ? { family: model.family } : {}),
      provider: { id: harness, label: harnessLabel(harness) },
      routes,
      ...(!model.enabled
        ? { unavailableReason: 'This model is disabled.' }
        : AUTO_MODEL_IDS.includes(model.id)
          ? { unavailableReason: AUTO_MODEL_REASON }
          : {}),
    });
  }

  if (source.antigravityAdmitted) {
    const group = managedDelegationRouteKey('antigravity', 'account');
    if (!groups.has(group)) groups.set(group, billingGroupFor(group));
  }

  return { models, billingGroups: Array.from(groups.values()) };
}
