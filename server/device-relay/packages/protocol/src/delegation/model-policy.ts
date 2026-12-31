export type ManagedDelegationBillingKind =
  | 'account'
  | 'api-key'
  | 'ai-credits'
  | 'org-gateway';

export type ManagedDelegationModelPolicyMode = 'all' | 'selected';

export interface ManagedDelegationModelPolicy {
  readonly version: 1;
  readonly mode: ManagedDelegationModelPolicyMode;
  readonly disabledBillingGroups: readonly string[];
  readonly selectedModelIds: readonly string[];
  readonly modelRoutes: Readonly<Record<string, readonly string[]>>;
}

export const MANAGED_DELEGATION_MODEL_POLICY_LIMITS = Object.freeze({
  models: 4096,
  routesPerModel: 64,
  billingGroups: 256,
  idLength: 1024,
});

export const FAIL_CLOSED_MANAGED_DELEGATION_MODEL_POLICY: ManagedDelegationModelPolicy =
  Object.freeze({
    version: 1,
    mode: 'selected',
    disabledBillingGroups: [],
    selectedModelIds: [],
    modelRoutes: {},
  });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedIds(value: unknown, limit: number): string[] | undefined {
  if (!Array.isArray(value) || value.length > limit) return undefined;
  const ids: string[] = [];
  for (const item of value) {
    if (
      typeof item !== 'string' ||
      item.length === 0 ||
      item.length > MANAGED_DELEGATION_MODEL_POLICY_LIMITS.idLength
    )
      return undefined;
    if (!ids.includes(item)) ids.push(item);
  }
  return ids;
}

export function normalizeManagedDelegationModelPolicy(
  value: unknown,
): ManagedDelegationModelPolicy | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return FAIL_CLOSED_MANAGED_DELEGATION_MODEL_POLICY;
  const record = value;
  const limits = MANAGED_DELEGATION_MODEL_POLICY_LIMITS;
  const disabled = boundedIds(
    record.disabledBillingGroups,
    limits.billingGroups,
  );
  const selected = boundedIds(record.selectedModelIds, limits.models);
  const routesValue = record.modelRoutes;
  if (
    record.version !== 1 ||
    (record.mode !== 'all' && record.mode !== 'selected') ||
    !disabled ||
    !selected ||
    !isRecord(routesValue)
  )
    return FAIL_CLOSED_MANAGED_DELEGATION_MODEL_POLICY;
  const entries = Object.entries(routesValue);
  if (entries.length > limits.models)
    return FAIL_CLOSED_MANAGED_DELEGATION_MODEL_POLICY;
  const modelRoutes: Record<string, readonly string[]> = {};
  for (const [modelId, routes] of entries) {
    const keys = boundedIds(routes, limits.routesPerModel);
    if (!keys || modelId.length === 0 || modelId.length > limits.idLength)
      return FAIL_CLOSED_MANAGED_DELEGATION_MODEL_POLICY;
    modelRoutes[modelId] = keys;
  }
  return {
    version: 1,
    mode: record.mode,
    disabledBillingGroups: disabled,
    selectedModelIds: selected,
    modelRoutes,
  };
}

export function managedDelegationModelPolicyFitsLimits(
  policy: ManagedDelegationModelPolicy,
): boolean {
  return (
    normalizeManagedDelegationModelPolicy(policy) !==
    FAIL_CLOSED_MANAGED_DELEGATION_MODEL_POLICY
  );
}

export function managedDelegationBillingKind(
  billingAuthority: string,
): ManagedDelegationBillingKind {
  switch (billingAuthority) {
    case 'ai-credits':
      return 'ai-credits';
    case 'org-gateway':
    case 'org_gateway':
    case 'organization-gateway':
    case 'model-gateway':
      return 'org-gateway';
    case 'user-credential':
      return 'api-key';
    default:
      return 'account';
  }
}

export function managedDelegationRouteKey(
  harnessId: string,
  billing: ManagedDelegationBillingKind,
): string {
  return `${harnessId}:${billing}`;
}

export function managedDelegationBillingGroup(routeKey: string): string {
  const billing = routeKey.slice(routeKey.lastIndexOf(':') + 1);
  return billing === 'ai-credits' || billing === 'org-gateway'
    ? billing
    : routeKey;
}

export type ManagedDelegationModelPolicyDenial =
  | 'model_not_selected'
  | 'route_not_allowed'
  | 'billing_disabled';

export type ManagedDelegationModelPolicyDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: ManagedDelegationModelPolicyDenial;
    };

export function evaluateManagedDelegationModelPolicy(
  policy: ManagedDelegationModelPolicy | undefined,
  modelId: string,
  routeKey: string,
): ManagedDelegationModelPolicyDecision {
  if (!policy) return { allowed: true };
  if (policy.mode === 'all')
    return policy.disabledBillingGroups.includes(
      managedDelegationBillingGroup(routeKey),
    )
      ? { allowed: false, reason: 'billing_disabled' }
      : { allowed: true };
  if (!policy.selectedModelIds.includes(modelId))
    return { allowed: false, reason: 'model_not_selected' };
  return policy.modelRoutes[modelId]?.includes(routeKey) === true
    ? { allowed: true }
    : { allowed: false, reason: 'route_not_allowed' };
}

export function initialManagedDelegationModelRoutes(
  policy: ManagedDelegationModelPolicy | undefined,
  modelId: string,
  routeKeys: readonly string[],
): readonly string[] {
  const remembered = policy?.modelRoutes[modelId];
  if (remembered) return remembered;
  const disabled = policy?.disabledBillingGroups ?? [];
  return routeKeys.filter(
    (key) => !disabled.includes(managedDelegationBillingGroup(key)),
  );
}

export const MANAGED_DELEGATION_MODEL_POLICY_SETTINGS_LOCATION =
  'Settings → Labs → Managed delegation → Allowed models';

export function managedDelegationModelPolicyRefusal(
  reason: ManagedDelegationModelPolicyDenial,
  modelLabel: string,
  routeLabel: string,
): string {
  const subject =
    reason === 'model_not_selected'
      ? `${modelLabel} is not an allowed model`
      : `${modelLabel} through ${routeLabel} is not allowed`;
  return `${subject} for subagents. Change this in ${MANAGED_DELEGATION_MODEL_POLICY_SETTINGS_LOCATION}.`;
}

export type ManagedDelegationRouteAvailability =
  | 'available'
  | 'unavailable'
  | 'unknown';

export interface ManagedDelegationPolicyRoute {
  readonly key: string;
  readonly billingGroup: string;
  readonly label: string;
  readonly availability: ManagedDelegationRouteAvailability;
  readonly reason?: string;
}

export interface ManagedDelegationPolicyModel {
  readonly modelId: string;
  readonly label: string;
  readonly vendor?: string;
  readonly family?: { readonly id: string; readonly label: string };
  readonly provider?: { readonly id: string; readonly label: string };
  readonly routes: readonly ManagedDelegationPolicyRoute[];
  readonly unavailableReason?: string;
}

export interface ManagedDelegationPolicyBillingGroup {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

export interface ManagedDelegationPolicyCatalog {
  readonly models: readonly ManagedDelegationPolicyModel[];
  readonly billingGroups: readonly ManagedDelegationPolicyBillingGroup[];
}

export type ManagedDelegationPolicyCatalogResult =
  | { readonly ok: true; readonly catalog: ManagedDelegationPolicyCatalog }
  | { readonly ok: false; readonly error: string };
