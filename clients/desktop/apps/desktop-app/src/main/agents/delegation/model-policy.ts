import {
  evaluateManagedDelegationModelPolicy,
  managedDelegationBillingGroup,
  MANAGED_DELEGATION_MODEL_POLICY_SETTINGS_LOCATION,
  managedDelegationRouteKey,
  type ManagedDelegationBillingKind,
  type ManagedDelegationModelPolicy,
  type ManagedDelegationPolicyBillingGroup,
  type ManagedDelegationPolicyCatalog,
  type ManagedDelegationPolicyModel,
  type ManagedDelegationPolicyRoute,
  type ManagedDelegationRouteAvailability,
} from '@canopy/protocol/delegation/model-policy';
import { getManagedModelVendor } from '@canopy/desktop-shared/lib/managed-model-vendor';
import {
  getAiGatewayModelEntry,
  getCanonicalPickerModel,
  getExecutionHarnessForModel,
  isAgentModel,
  resolveRuntimeModel,
} from '@canopy/desktop-shared/types';
import { getModelFamilyMetadata } from '@canopy/desktop-shared/model-config';
import { resolveGatewayModelEntry } from '@canopy/execution-engine/lib/gateway-model-availability';
import { getRawOpenCodeModelId } from '@canopy/execution-engine/lib/opencode-models';
import { peekAntigravitySignIn } from '../../antigravity/account';
import { antigravityChildAdmission } from '@canopy/core-runtime/node/agent/providers/antigravity';
import { peekCursorAccount } from '../../cursor/connection';
import { peekFreshProviderNativeAuthAvailability } from '../../auth/provider-auth-state';
import {
  listAuthoritativeConfiguredModels,
  type AuthoritativeConfiguredModel,
} from '../../lib/model-config';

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

export function managedDelegationRouteLabel(routeKey: string): string {
  const split = routeKey.lastIndexOf(':');
  const harness = routeKey.slice(0, split);
  const billing = parseBillingKind(routeKey.slice(split + 1));
  return `${harnessLabel(harness)} · ${billingLabel(harness, billing)}`;
}

function billingGroupFor(groupId: string): ManagedDelegationPolicyBillingGroup {
  if (groupId === 'ai-credits')
    return {
      id: groupId,
      label: 'AI Credits',
      description: 'Uses AI Credits across supported providers',
    };
  if (groupId === 'org-gateway')
    return {
      id: groupId,
      label: 'Organization gateway',
      description: 'Uses your organization’s AI gateway',
    };
  const harness = groupId.slice(0, groupId.lastIndexOf(':'));
  return {
    id: groupId,
    label: managedDelegationRouteLabel(groupId),
    description: groupId.endsWith(':api-key')
      ? `Uses an API key from your environment with ${harnessLabel(harness)}`
      : `Uses your signed-in ${ACCOUNT_LABELS[harness] ?? 'provider account'}`,
  };
}

function gatewayBilling(modelId: string): ManagedDelegationBillingKind | null {
  const entry = resolveGatewayModelEntry(modelId);
  if (!entry) return null;
  return entry.origin === 'org-gateway' ? 'org-gateway' : 'ai-credits';
}

function effectiveHarness(model: AuthoritativeConfiguredModel): string {
  return getExecutionHarnessForModel(model.id) ?? model.defaultHarness;
}

function routeBillingKinds(
  model: AuthoritativeConfiguredModel,
): readonly ManagedDelegationBillingKind[] {
  const harness = effectiveHarness(model);
  const gateway = gatewayBilling(model.id);
  if (harness === 'opencode')
    return gateway && !getRawOpenCodeModelId(model.id)
      ? [gateway]
      : ['account'];
  if (harness !== 'claude' && harness !== 'codex') return ['account'];
  const kinds: ManagedDelegationBillingKind[] = [];
  if (model.modelSource !== 'ai-gateway') kinds.push('account');
  if (gateway) kinds.push(gateway);
  if (
    harness === 'claude' &&
    (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN)
  )
    kinds.push('api-key');
  return kinds;
}

export function managedDelegationRouteKeys(modelId: string): string[] {
  const model = listAuthoritativeConfiguredModels().find(
    (entry) => entry.id === modelId,
  );
  return model
    ? routeBillingKinds(model).map((billing) =>
        managedDelegationRouteKey(effectiveHarness(model), billing),
      )
    : [];
}

function possibleRouteKeys(modelId: string): string[] {
  const keys = managedDelegationRouteKeys(modelId);
  const extra: string[] = [];
  if (keys.some((key) => key.startsWith('claude:')))
    extra.push(managedDelegationRouteKey('claude', 'api-key'));
  if (keys.includes(managedDelegationRouteKey('opencode', 'ai-credits')))
    extra.push(managedDelegationRouteKey('opencode', 'org-gateway'));
  return [...keys, ...extra.filter((key) => !keys.includes(key))];
}

interface RouteState {
  readonly availability: ManagedDelegationRouteAvailability;
  readonly reason?: string;
}

function accountAvailability(harness: string): RouteState {
  if (harness === 'antigravity') {
    const signIn = peekAntigravitySignIn();
    if (signIn === 'connected') return { availability: 'available' };
    if (signIn === 'required')
      return {
        availability: 'unavailable',
        reason: 'Sign in with Google to use this option. Your choice is kept.',
      };
  }
  if (harness === 'claude' || harness === 'codex') {
    const signedIn = peekFreshProviderNativeAuthAvailability()[harness];
    if (signedIn === true) return { availability: 'available' };
    if (signedIn === false)
      return {
        availability: 'unavailable',
        reason: `Not connected. Log in to ${harnessLabel(harness)}; your choice is kept.`,
      };
  }
  if (harness === 'cursor') {
    const account = peekCursorAccount();
    if (account) return { availability: 'available' };
    if (account === null)
      return {
        availability: 'unavailable',
        reason: 'Not connected. Log in to Cursor; your choice is kept.',
      };
  }
  return {
    availability: 'unknown',
    reason: 'Availability is checked when a subagent starts.',
  };
}

function vendorFor(model: AuthoritativeConfiguredModel): string | undefined {
  const managed = getManagedModelVendor(model.id);
  if (managed) return managed;
  if (model.modelSource === 'ai-gateway') return undefined;
  if (model.defaultHarness === 'antigravity') return 'Google';
  return model.defaultHarness === 'claude'
    ? 'Anthropic'
    : model.defaultHarness === 'codex'
      ? 'OpenAI'
      : undefined;
}

function familyFor(
  modelId: string,
): ManagedDelegationPolicyModel['family'] | undefined {
  const canonical = getCanonicalPickerModel(modelId);
  const declared = getModelFamilyMetadata(canonical);
  if (declared) return { id: declared.family, label: declared.familyLabel };
  const gateway = getAiGatewayModelEntry(canonical);
  return gateway?.family && gateway.familyLabel
    ? { id: gateway.family, label: gateway.familyLabel }
    : undefined;
}

export function buildManagedDelegationPolicyCatalog(): ManagedDelegationPolicyCatalog {
  const groups = new Map<string, ManagedDelegationPolicyBillingGroup>();
  const models: ManagedDelegationPolicyModel[] = [];
  for (const model of listAuthoritativeConfiguredModels()) {
    if (!model.selectable && model.enabled) continue;
    const harness = effectiveHarness(model);
    const routes = routeBillingKinds(model).map(
      (billing): ManagedDelegationPolicyRoute => {
        const key = managedDelegationRouteKey(harness, billing);
        const billingGroup = managedDelegationBillingGroup(key);
        if (!groups.has(billingGroup))
          groups.set(billingGroup, billingGroupFor(billingGroup));
        const state: RouteState =
          billing === 'account'
            ? accountAvailability(harness)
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
          label: managedDelegationRouteLabel(key),
          ...state,
        };
      },
    );
    const vendor = vendorFor(model);
    const family = familyFor(model.id);
    models.push({
      modelId: model.id,
      label: model.label,
      ...(vendor ? { vendor } : {}),
      ...(family ? { family } : {}),
      provider: { id: harness, label: harnessLabel(harness) },
      routes,
      ...(!model.enabled
        ? { unavailableReason: 'This model is disabled.' }
        : AUTO_MODEL_IDS.includes(model.id)
          ? { unavailableReason: AUTO_MODEL_REASON }
          : {}),
    });
  }
  if (antigravityChildAdmission().admitted) {
    const group = managedDelegationRouteKey('antigravity', 'account');
    if (!groups.has(group)) groups.set(group, billingGroupFor(group));
  }
  return { models, billingGroups: Array.from(groups.values()) };
}

export function managedDelegationModelPolicyDiscoveryReason(
  policy: ManagedDelegationModelPolicy | undefined,
  runtimeModelId: string,
): string | undefined {
  if (!policy) return undefined;
  if (policy.mode === 'selected' && AUTO_MODEL_IDS.includes(runtimeModelId))
    return AUTO_MODEL_REASON;
  const allowed = possibleRouteKeys(runtimeModelId).some(
    (key) =>
      evaluateManagedDelegationModelPolicy(policy, runtimeModelId, key).allowed,
  );
  return allowed
    ? undefined
    : `Not allowed in Settings → Labs → Managed delegation → Allowed models.`;
}

export function managedDelegationModelPolicyPrecheck(
  policy: ManagedDelegationModelPolicy | undefined,
  modelId: string,
): string | undefined {
  if (!policy) return undefined;
  const runtimeModelId = isAgentModel(modelId)
    ? resolveRuntimeModel(modelId)
    : modelId;
  if (!runtimeModelId) return undefined;
  const model = listAuthoritativeConfiguredModels().find(
    (entry) => entry.id === runtimeModelId,
  );
  if (!model) return undefined;
  return managedDelegationModelPolicyDiscoveryReason(policy, runtimeModelId)
    ? `${model.label} has no allowed provider or billing option for subagents. Change this in ${MANAGED_DELEGATION_MODEL_POLICY_SETTINGS_LOCATION}.`
    : undefined;
}
