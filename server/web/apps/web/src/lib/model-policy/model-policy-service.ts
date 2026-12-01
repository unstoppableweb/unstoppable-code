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
import {
  isCanopyOrgProjectsEnabledForApiUser,
  isCanopyOrgProjectsEnabledForBrowserUser,
} from '@/lib/feature-flags/org-projects';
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

/**
 * The owner's AI gateway (CAN-5811) or the person's own provider key refused
 * a cloud model. A policy refusal, so every route maps it the same way, with
 * the LLM proxy's codes.
 */
export class CloudGatewayModelError extends ModelPolicyDeniedError {
  constructor(
    override readonly code:
      | 'gateway_required'
      | 'gateway_model_not_offered'
      | 'gateway_key_missing'
      | 'gateway_feature_off'
      // A person's own provider key (`byok/` models).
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

/** Narrowing predicate so the filtered element type is the model-policy member. */
function isModelPolicy(
  policy: CanopyOrgEnforcedPolicy,
): policy is ModelPolicyEnforcedPolicy {
  return policy.kind === 'model-policy';
}

/** Every active model policy across the orgs the user belongs to. */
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

export async function resolvePolicyOwner(
  user: CurrentCanopyApiUser | BrowserFeatureFlagUser,
  verifiedOwner: VerifiedWorkOwner | undefined,
  orgProjectsEnabled?: boolean,
): Promise<VerifiedWorkOwner | undefined> {
  const enabled =
    orgProjectsEnabled ??
    (await ('apiKeyId' in user
      ? isCanopyOrgProjectsEnabledForApiUser(user)
      : isCanopyOrgProjectsEnabledForBrowserUser(user)));
  if (!enabled) return undefined;
  if (!verifiedOwner) {
    logger.warn('model_enforcement_owner_unknown', { userId: user.id });
  }
  return verifiedOwner;
}

/**
 * True when any enforcing org denies the model, or has not reviewed it.
 *
 * FAIL CLOSED on a missing id. When at least one org enforces a model policy
 * and the caller cannot name the model, the request is BLOCKED rather than
 * allowed: this is the last enforcement point on server-side paths that have no
 * trusted client in front of them (the AI Credits proxy forwards whatever JSON
 * body a token holder sends), and a body that simply omits `model` — or sends a
 * non-string — must not be the one shape that walks past the policy. Refuse
 * over substitute, matching {@link assertCoreModelAllowedForUser}, which throws
 * when it cannot resolve a definition for the selected id. A user with no
 * enforcing org still takes the zero-behavior-change fast path below.
 *
 * Ids are compared RAW, with no alias/Agent-wrapper normalization, unlike the
 * desktop resolver (`normalizeGovernedModelId` in
 * `@canopy/desktop-shared/src/lib/model-policy.ts`). That asymmetry is
 * deliberate and safe:
 *
 * 1. `apps/web` may not import `@canopy/desktop-shared` (package boundary), and
 *    the alias/gateway tables that resolver normalizes against are a desktop
 *    runtime registry populated from the desktop `package.json` at startup, not
 *    a wire contract this app can see.
 * 2. Both sides of the comparison are already canonical. The stored
 *    `blockedModelIds`/`reviewedModelIds` are exactly the ids
 *    `GET /api/account/model-catalog` renders — gateway `gatewayId`s plus the
 *    generated native-only pins — and the wire `model` on a proxied request is
 *    the `gatewayId` the desktop pins into the harness config
 *    (`apps/desktop-app/src/main/agents/ai-credits-routing.ts`).
 * 3. Even if that invariant is ever violated, the asymmetry cannot fail OPEN:
 *    "absent from `reviewedModelIds`" is itself a block, so an alias or
 *    Agent-wrapped form of a blocked model is still blocked (it is not in the
 *    reviewed snapshot either). A non-canonical id can only be over-refused.
 */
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

/**
 * Policy verdict for one user + one wire model id. Fail-closed on a missing or
 * unusable id whenever the user has an enforcing org — see
 * {@link isModelBlockedByPolicy}.
 */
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

/**
 * Assert the model this user's request will run, and answer WHICH model that
 * is: the explicit `modelDefinitionId`, or the cloud agent definition's
 * default when none was named. Returning the resolved id is load-bearing, not
 * cosmetic — the definition reads behind it are served from a short TTL cache
 * (`core-facade`), so a caller that lets Core re-resolve "the default" at
 * execution time could run a model this assertion never looked at. Callers
 * that create a session must pin the returned id into the session-start body
 * so authorization and execution are bound to the same resolution; then a
 * stale cache can at worst run a slightly old default that WAS authorized,
 * never an unauthorized one. `undefined` only when no model was named and the
 * agent definition carries no default (with an enforcing org that shape has
 * already thrown — fail closed).
 */
export async function assertCoreModelAllowedForUser(
  userId: number,
  modelDefinitionId: string | undefined,
  owner: VerifiedWorkOwner | undefined,
  /** The verified work owner the LLM proxy routes by, for its AI gateway. */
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
  // The owner's own gateway models are its choice, so no model policy applies.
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
