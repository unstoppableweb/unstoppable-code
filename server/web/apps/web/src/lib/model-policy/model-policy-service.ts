import type {
  CanopyOrgEnforcedPolicy,
  CanopyOrgEnforcedSettings,
  ModelPolicyEnforcedPolicy,
} from '@canopy/protocol';
import { getAgenticCoreConfig } from '@/lib/agentic-core/config';
import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import type { CoreModelDefinition } from '@/lib/agentic-core/types';
import { loadModelPolicyForUser } from './model-policy-cache';
import { resolveEnforcedSettingsForUser } from '@/lib/teams/team-service';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import type { VerifiedWorkOwner } from '@/lib/work-owner/verified-work-owner';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { loggerFor } from '@/lib/logger';

const logger = loggerFor('model-policy');

export class ModelPolicyDeniedError extends Error {
  readonly code: string = 'model_policy_blocked';

  constructor(message = 'This model is blocked by your organization policy.') {
    super(message);
    this.name = 'ModelPolicyDeniedError';
  }
}

export class CloudGatewayModelError extends ModelPolicyDeniedError {
  constructor(
    override readonly code:
      | 'gateway_required'
      | 'gateway_model_not_offered'
      | 'gateway_key_missing'
      | 'gateway_feature_off'
      | 'provider_key_feature_off'
      | 'provider_key_model_not_offered'
      | 'provider_key_missing'
      | 'provider_key_owner_unsupported',
    message: string,
  ) {
    super(message);
    this.name = 'CloudGatewayModelError';
  }
}

function isModelPolicy(
  policy: CanopyOrgEnforcedPolicy,
): policy is ModelPolicyEnforcedPolicy {
  return policy.kind === 'model-policy';
}

export function modelPoliciesForOwner(
  settings: readonly CanopyOrgEnforcedSettings[],
  owner?: VerifiedWorkOwner,
): ModelPolicyEnforcedPolicy[] {
  if (owner?.kind === 'personal') return [];
  const selected =
    owner?.kind === 'organization'
      ? settings.filter(
          (entry) =>
            entry.organizationId.toLowerCase() ===
            owner.externalId.toLowerCase(),
        )
      : settings;
  return selected.flatMap((entry) => entry.policies.filter(isModelPolicy));
}

export function resolvePolicyOwner(
  user: CurrentCanopyApiUser | BrowserFeatureFlagUser,
  verifiedOwner: VerifiedWorkOwner | undefined,
): Promise<VerifiedWorkOwner | undefined> {
  if (!verifiedOwner) {
    logger.warn('model_enforcement_owner_unknown', { userId: user.id });
  }
  return Promise.resolve(verifiedOwner);
}

export function isModelBlockedByPolicy(
  modelId: string | undefined,
  settings: readonly CanopyOrgEnforcedSettings[],
  owner?: VerifiedWorkOwner,
): boolean {
  const policies = modelPoliciesForOwner(settings, owner);
  if (policies.length === 0) return false;
  if (!modelId) return true;
  return policies.some(
    (policy) =>
      policy.blockedModelIds.includes(modelId) ||
      !policy.reviewedModelIds.includes(modelId),
  );
}

export async function getModelPolicyForUser(
  userId: number,
): Promise<CanopyOrgEnforcedSettings[]> {
  return loadModelPolicyForUser(userId, () =>
    resolveEnforcedSettingsForUser(userId),
  );
}

export async function isModelBlockedForUser(
  userId: number,
  modelId: string | undefined,
  owner?: VerifiedWorkOwner,
): Promise<boolean> {
  return isModelBlockedByPolicy(
    modelId,
    await getModelPolicyForUser(userId),
    owner,
  );
}

export function isCoreModelBlockedByPolicy(
  definition: CoreModelDefinition,
  settings: readonly CanopyOrgEnforcedSettings[],
  owner?: VerifiedWorkOwner,
): boolean {
  const policies = modelPoliciesForOwner(settings, owner);
  if (policies.length === 0) return false;
  return (
    !definition.gatewayId ||
    isModelBlockedByPolicy(definition.gatewayId, settings, owner)
  );
}

export async function assertCoreModelAllowedForUser(
  userId: number,
  modelDefinitionId: string | undefined,
  owner: VerifiedWorkOwner | undefined,
  workOwner: VerifiedWorkOwner | undefined,
  resolvedSettings?: readonly CanopyOrgEnforcedSettings[],
): Promise<string | undefined> {
  const facade = getCoreFacade();
  const [settings, definitions, agentDefinition] = await Promise.all([
    resolvedSettings ?? getModelPolicyForUser(userId),
    facade.listModelDefinitions(),
    modelDefinitionId === undefined
      ? facade.getAgentDefinition(getAgenticCoreConfig().cloudAgentId)
      : undefined,
  ]);
  const selectedId =
    modelDefinitionId ?? agentDefinition?.defaultAgentModelDefinition?.id;
  const { assertCloudGatewayModelAllowed } =
    await import('@/lib/cloud/cloud-gateway-models');
  if (await assertCloudGatewayModelAllowed(userId, workOwner, selectedId))
    return selectedId;
  if (modelPoliciesForOwner(settings, owner).length === 0) return selectedId;

  const definition = definitions.find(
    (candidate) => candidate.id === selectedId,
  );
  if (!definition || isCoreModelBlockedByPolicy(definition, settings, owner)) {
    throw new ModelPolicyDeniedError();
  }
  return selectedId;
}
