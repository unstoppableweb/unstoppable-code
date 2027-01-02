import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { CanopyCloudAccountPublicState } from '../types';
import { resolveOrgGatewayOrganizationId } from '@canopy/execution-engine/lib/gateway-model-availability';
import { normalizeUuid } from '@canopy/execution-engine/lib/workspace-owner';
import {
  getGatewayModelEntry,
  getCursorModelPolicyIdentity,
  getConfiguredGatewayId,
  getModelSource,
  isAgentModel,
  isInheritingAgentModel,
  isOllamaModel,
  resolveModelAlias,
  resolveRuntimeModel,
} from '../types';

const POLICY_PREFIX = '\u0000model-policy:';
const ORG_PREFIX = `${POLICY_PREFIX}org:`;
const OWNER_PREFIX = `${POLICY_PREFIX}owner:`;
const BLOCKED_PREFIX = `${POLICY_PREFIX}blocked:`;
const REVIEWED_PREFIX = `${POLICY_PREFIX}reviewed:`;
const EMPTY_MODEL_POLICY: ReadonlySet<string> = new Set<string>();

export interface ModelPolicyIndex {
  byOrganization: ReadonlyMap<string, ReadonlySet<string>>;
  union: ReadonlySet<string>;
}

export function normalizeGovernedModelId(modelId: string): string | undefined {
  const aliased = resolveModelAlias(getCursorModelPolicyIdentity(modelId));
  if (isInheritingAgentModel(aliased)) return undefined;
  const unwrapped = isAgentModel(aliased)
    ? resolveRuntimeModel(aliased)
    : aliased;
  if (!unwrapped || isOllamaModel(unwrapped)) {
    return undefined;
  }
  return (
    getGatewayModelEntry(unwrapped)?.gatewayId ??
    getConfiguredGatewayId(unwrapped) ??
    unwrapped
  );
}

export function resolveModelPolicy(
  account: Pick<CanopyCloudAccountPublicState, 'enforcedSettings'> | null,
): ReadonlySet<string> {
  const resolved = new Set<string>();
  let policyIndex = 0;
  for (const setting of account?.enforcedSettings ?? []) {
    for (const policy of setting.policies) {
      if (policy.kind !== 'model-policy') {
        continue;
      }
      const key = String(policyIndex);
      policyIndex += 1;
      resolved.add(`${ORG_PREFIX}${key}`);
      const organizationId = normalizeUuid(setting.organizationId);
      if (organizationId) {
        resolved.add(`${OWNER_PREFIX}${key}:${organizationId}`);
      }
      for (const id of policy.blockedModelIds) {
        resolved.add(`${BLOCKED_PREFIX}${key}:${id}`);
      }
      for (const id of policy.reviewedModelIds) {
        resolved.add(`${REVIEWED_PREFIX}${key}:${id}`);
      }
    }
  }
  return resolved;
}

export function resolveModelPolicyIndex(
  account: Pick<CanopyCloudAccountPublicState, 'enforcedSettings'> | null,
): ModelPolicyIndex {
  const byOrganization = new Map<string, ReadonlySet<string>>();
  for (const setting of account?.enforcedSettings ?? []) {
    const organizationId = normalizeUuid(setting.organizationId);
    if (!organizationId) continue;
    const existing = byOrganization.get(organizationId);
    const scopedAccount = { enforcedSettings: [setting] };
    const resolved = resolveModelPolicy(scopedAccount);
    if (!existing) {
      byOrganization.set(organizationId, resolved);
      continue;
    }
    const combined = new Set<string>();
    existing.forEach((entry) => combined.add(entry));
    resolved.forEach((entry) => combined.add(entry));
    byOrganization.set(organizationId, combined);
  }
  return { byOrganization, union: resolveModelPolicy(account) };
}

export function modelPolicyForOwner(
  index: ModelPolicyIndex,
  owner?: WorkOwner,
): ReadonlySet<string> {
  if (!owner) return index.union;
  if (owner.kind === 'personal') return EMPTY_MODEL_POLICY;
  const organizationId = normalizeUuid(owner.organizationId);
  return organizationId
    ? (index.byOrganization.get(organizationId) ?? EMPTY_MODEL_POLICY)
    : EMPTY_MODEL_POLICY;
}

function isOutsideModelPolicyForKey(
  modelId: string,
  policy: ReadonlySet<string>,
  key: string,
): boolean {
  const gatewayOrganizationId = normalizeUuid(
    resolveOrgGatewayOrganizationId(modelId),
  );
  return (
    gatewayOrganizationId !== null &&
    policy.has(`${OWNER_PREFIX}${key}:${gatewayOrganizationId}`)
  );
}

export function isModelBlocked(
  modelId: string | undefined,
  policy: ReadonlySet<string>,
): boolean {
  if (!modelId) {
    return false;
  }
  const governedId = normalizeGovernedModelId(modelId);
  if (!governedId) {
    return false;
  }
  let blocked = false;
  let hasKeyedPolicy = false;
  policy.forEach((entry) => {
    if (blocked || !entry.startsWith(ORG_PREFIX)) {
      return;
    }
    hasKeyedPolicy = true;
    const key = entry.slice(ORG_PREFIX.length);
    if (isOutsideModelPolicyForKey(modelId, policy, key)) return;
    if (
      policy.has(`${BLOCKED_PREFIX}${key}:${governedId}`) ||
      !policy.has(`${REVIEWED_PREFIX}${key}:${governedId}`)
    ) {
      blocked = true;
    }
  });
  return blocked || (!hasKeyedPolicy && policy.has(governedId));
}

export function isModelBlockedTriState(
  modelId: string | undefined,
  policy: ReadonlySet<string>,
  gatewayRoutesHydrated: boolean,
): boolean | undefined {
  if (!modelId) return false;
  const governedId = normalizeGovernedModelId(modelId);
  if (!governedId) return false;
  let hasPolicy = false;
  let reviewedEverywhere = true;
  policy.forEach((entry) => {
    if (!entry.startsWith(ORG_PREFIX)) return;
    const key = entry.slice(ORG_PREFIX.length);
    if (isOutsideModelPolicyForKey(modelId, policy, key)) return;
    hasPolicy = true;
    if (
      policy.has(`${BLOCKED_PREFIX}${key}:${governedId}`) ||
      !policy.has(`${REVIEWED_PREFIX}${key}:${governedId}`)
    ) {
      reviewedEverywhere = false;
    }
  });
  if (!hasPolicy && policy.has(governedId)) return true;
  if (!hasPolicy || reviewedEverywhere) return false;

  const unresolvedCatalogId =
    governedId === modelId &&
    getGatewayModelEntry(modelId) === undefined &&
    getConfiguredGatewayId(modelId) === undefined &&
    !isNativelySourcedModel(modelId);
  if (!gatewayRoutesHydrated && unresolvedCatalogId) {
    return undefined;
  }
  return true;
}

function isNativelySourcedModel(modelId: string): boolean {
  const source = getModelSource(modelId);
  return (
    source === 'claude-managed' ||
    source === 'codex-managed' ||
    source === 'ollama' ||
    source === 'copilot-managed' ||
    source === 'opencode-managed' ||
    source === 'antigravity-managed'
  );
}
