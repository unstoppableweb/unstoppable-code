// ---------------------------------------------------------------------------
// The chat owner's AI gateway models in cloud chats (CAN-5811).
//
// The work owner (Personal or the workspace's organization) may run its own
// AI gateway. With `canopy-web-cloud-ai-gateway` on, the gateway enabled and
// the member's cloud key saved, its models join the cloud catalog as
// `byog/<hex>` rows (see `cloud-model-id.ts`). A row becomes an
// account-scoped Core definition only when a member first picks it; the LLM
// proxy (CAN-5810) forwards that gateway id to the member's gateway.
// "Only this gateway" hides every other model and refuses it server-side.
// Desktop's semantics are the reference: `desktop-shared/lib/org-model-gateway.ts`.
// ---------------------------------------------------------------------------

import type { CanopyOrgEnforcedSettings } from '@canopy/protocol';
import type {
  ModelGatewayEnforcedPolicy,
  ModelGatewayModel,
} from '@canopy/protocol/canopy-server';
import { gatewayHostname } from '@canopy/protocol/model-gateway/discovery';
import {
  orderGatewayModelsForDefault,
  resolveAiGatewayPreset,
  type AiGatewayKind,
} from '@canopy/protocol/model-gateway/presets';
import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import type { CoreModelDefinition } from '@/lib/agentic-core/types';
import { isCloudAiGatewayEnabled } from '@/lib/feature-flags/ai-gateway';
import { readCloudGatewayKeyStatus } from '@/lib/model-gateway/cloud-key';
import { isAiGatewaySettingsAvailable } from '@/lib/model-gateway/settings-availability';
import {
  byogModelGatewayId,
  resolveByogModelGatewayId,
  resolveByokModelGatewayId,
} from '@/lib/model-gateway/cloud-model-id';
import {
  personalGatewayConfig,
  personalGatewayKind,
  personalGatewayUseInCloudChats,
  requireGatewaySettings,
  resolvePersonalGatewayScope,
} from '@/lib/model-gateway/service';
import { loadModelPolicyForUser } from '@/lib/model-policy/model-policy-cache';
import {
  CloudGatewayModelError,
  isModelBlockedForUser,
  ModelPolicyDeniedError,
} from '@/lib/model-policy/model-policy-service';
import {
  providerKeysEnabledFor,
  readProviderKeyStatuses,
  readSavedProviderKeys,
} from '@/lib/model-provider-keys/provider-key-service';
import { PROVIDER_KEY_KEY_NAMES } from '@/lib/model-provider-keys/provider-key-probe';
import { prisma } from '@/lib/prisma';
import { resolveEnforcedSettingsForUser } from '@/lib/teams/team-service';
import { canEditOrg, TeamServiceError } from '@/lib/teams/team-permissions';
import type { VerifiedWorkOwner } from '@/lib/work-owner/verified-work-owner';
import { isCoreThinkingLevel } from './thinking';
import {
  BYOK_PREFIX,
  loadProviderKeyTwins,
  providerModelListed,
  type ProviderKeyTwin,
} from './cloud-provider-key-models';
import type {
  CloudModelCatalogResponse,
  CloudModelOption,
} from './model-catalog';
import type { CloudModelGatewayNotice } from './model-catalog-projection';
import { loggerFor } from '@/lib/logger';

const logger = loggerFor('cloud-gateway-models');

const BYOG_PREFIX = 'byog/';

/** The owner's gateway as one cloud chat sees it. */
export interface CloudGatewayScope {
  /** External id of the gateway's organization (the Personal org for Personal). */
  readonly organizationId: string;
  readonly personal: boolean;
  /** Picker heading: the gateway's display name, else the org name or host. */
  readonly name: string;
  readonly models: readonly ModelGatewayModel[];
  readonly onlyGateway: boolean;
  /** The gateway's base URL; orders its models for a default (CAN-6444). */
  readonly baseUrl?: string;
  /** The preset a custom URL belongs to; outranks the URL for both uses. */
  readonly gatewayKind?: AiGatewayKind;
  /** The well-known preset serving this gateway, for its picker icon (CAN-6444). */
  readonly presetId?: string;
  /** `saved` or `rejected`: the proxy can try the key; a rejection shows per turn. */
  readonly keyUsable: boolean;
}

function isGatewayPolicy(
  policy: CanopyOrgEnforcedSettings['policies'][number],
): policy is ModelGatewayEnforcedPolicy {
  return policy.kind === 'model-gateway';
}

type OwnerGateway = Omit<CloudGatewayScope, 'keyUsable'>;

function presetIdField(
  baseUrl: string | null | undefined,
  gatewayKind: AiGatewayKind | null | undefined,
): Pick<CloudGatewayScope, 'baseUrl' | 'gatewayKind' | 'presetId'> {
  const presetId = resolveAiGatewayPreset(baseUrl, gatewayKind)?.id;
  return {
    ...(baseUrl ? { baseUrl } : {}),
    ...(gatewayKind ? { gatewayKind } : {}),
    ...(presetId ? { presetId } : {}),
  };
}

/**
 * Whether the account demonstrably can't run the persona default: policy
 * blocked it, or its row is locked behind sign-in or a purchase. Locked counts
 * even though signing in or buying would unlock it: until then the user's own
 * gateway is the route that runs now, and the picker still offers the locked
 * default with its unlock action. An unset or
 * unavailable default is NOT that: the client then sends no override and Core
 * keeps choosing (REG-2922), so it is never replaced by a gateway pick.
 */
function personaDefaultUnrunnable(catalog: CloudModelCatalogResponse): boolean {
  if (catalog.defaultModelBlocked) return true;
  if (catalog.defaultModelId === null) return false;
  return (
    catalog.models.find((model) => model.id === catalog.defaultModelId)
      ?.libraryEligibility === 'locked'
  );
}

async function personalGateway(userId: number): Promise<OwnerGateway | null> {
  const scope = await resolvePersonalGatewayScope(userId);
  if (!personalGatewayUseInCloudChats(scope.config)) return null;
  const config = personalGatewayConfig(scope.externalId, scope.config);
  if (!config?.enabled || !config.baseUrl) return null;
  return {
    organizationId: scope.externalId,
    personal: true,
    name: config.displayName ?? gatewayHostname(config.baseUrl),
    models: config.models,
    onlyGateway: config.onlyThisGateway,
    ...presetIdField(config.baseUrl, personalGatewayKind(scope.config)),
  };
}

async function organizationGateway(
  userId: number,
  organizationId: string,
): Promise<OwnerGateway | null> {
  const settings = await loadModelPolicyForUser(userId, () =>
    resolveEnforcedSettingsForUser(userId),
  );
  const entry = settings.find(
    (candidate) =>
      candidate.organizationId.toLowerCase() === organizationId.toLowerCase(),
  );
  const policy = entry?.policies.find(isGatewayPolicy);
  if (!entry || !policy) return null;
  return {
    organizationId: entry.organizationId,
    personal: false,
    name: policy.displayName ?? entry.organizationName,
    models: policy.models,
    onlyGateway: policy.enforced,
    ...presetIdField(policy.baseUrl, policy.gatewayKind),
  };
}

/**
 * Null when the flag is off, the owner is unknown, or its gateway is off.
 * `owner` is the verified work owner the LLM proxy routes by, not the model
 * policy owner, which org projects can clear.
 */
export async function loadCloudGatewayScope(
  userId: number,
  owner: VerifiedWorkOwner | undefined,
): Promise<CloudGatewayScope | null> {
  if (owner === undefined) return null;
  try {
    await requireGatewaySettings(userId, isCloudAiGatewayEnabled);
    const gateway =
      owner.kind === 'personal'
        ? await personalGateway(userId)
        : await organizationGateway(userId, owner.externalId);
    if (gateway === null) return null;
    const keyStatus = await readCloudGatewayKeyStatus(
      { id: userId },
      gateway.organizationId,
    );
    return {
      ...gateway,
      keyUsable: keyStatus === 'saved' || keyStatus === 'rejected',
    };
  } catch (error) {
    // Flag off, guest, not a member, or an unreadable stored gateway.
    if (error instanceof TeamServiceError) return null;
    throw error;
  }
}

async function coreAccountIdOf(userId: number): Promise<string | null> {
  const account = await prisma.cloudAccount.findUnique({
    where: { userId },
    select: { coreContextAccountId: true },
  });
  return account?.coreContextAccountId ? account.coreContextAccountId : null;
}

function gatewayIdOf(
  userId: number,
  scope: CloudGatewayScope,
  model: ModelGatewayModel,
): string {
  return byogModelGatewayId({
    userId,
    organizationId: scope.organizationId,
    modelId: model.id,
  });
}

function gatewayRow(
  userId: number,
  scope: CloudGatewayScope,
  model: ModelGatewayModel,
  definitions: readonly CoreModelDefinition[],
): CloudModelOption {
  const gatewayId = gatewayIdOf(userId, scope, model);
  return {
    // Unpicked models have no Core definition yet; the `byog/` id stands in
    // until create, send or a model switch upserts one.
    id:
      definitions.find((definition) => definition.gatewayId === gatewayId)
        ?.id ?? gatewayId,
    gatewayId,
    label: model.label,
    contextWindow: model.contextWindow,
    provider: model.harness === 'claude' ? 'ANTHROPIC' : 'OPENAI',
    harness: model.harness,
    thinkingLevels: coreThinkingLevels(model),
    family: 'org-gateway',
    familyLabel: scope.name,
    funding: 'org-gateway',
    ...(scope.presetId ? { gatewayPresetId: scope.presetId } : {}),
    // No description: Auto routes only described models, never gateway ones.
    libraryEligibility: 'available',
  };
}

/** Core rejects `off` for ids it cannot classify, and every `byog/` id is one. */
function coreThinkingLevels(model: ModelGatewayModel): string[] {
  return model.supportedThinkingLevels.filter(
    (level) => isCoreThinkingLevel(level) && level !== 'off',
  );
}

interface CoreBinding {
  readonly provider: 'ANTHROPIC' | 'OPENAI';
  readonly harness: 'CLAUDE_CODE' | 'CODEX';
}

function coreBinding(model: ModelGatewayModel): CoreBinding {
  return model.harness === 'claude'
    ? ({ provider: 'ANTHROPIC', harness: 'CLAUDE_CODE' } as const)
    : ({ provider: 'OPENAI', harness: 'CODEX' } as const);
}

/** A gateway admin may edit a model in place; keep the member's definition in step. */
async function syncGatewayDefinition(
  accountId: string,
  definition: CoreModelDefinition,
  model: ModelGatewayModel,
): Promise<void> {
  const levels = coreThinkingLevels(model);
  const binding = coreBinding(model);
  if (
    definition.name === model.label &&
    definition.contextWindow === model.contextWindow &&
    definition.thinkingEffortLevels?.join() === levels.join() &&
    definition.provider === binding.provider &&
    definition.harness === binding.harness
  )
    return;
  await getCoreFacade().updateAccountModelDefinition(accountId, definition.id, {
    name: model.label,
    ...binding,
    contextWindow: model.contextWindow,
    thinkingEffortLevels: levels,
  });
}

/**
 * The AI gateway settings page, only for a viewer who can open it: Personal,
 * or a team owner or admin (`canAccessAiGatewaySettings`), with setup on.
 */
async function settingsHrefFor(
  userId: number,
  scope: CloudGatewayScope,
): Promise<string | null> {
  try {
    await requireGatewaySettings(
      userId,
      scope.personal ? isAiGatewaySettingsAvailable : undefined,
    );
  } catch (error) {
    if (error instanceof TeamServiceError) return null;
    throw error;
  }
  if (scope.personal) return '/account/ai-gateway';
  const membership = await prisma.organizationUser.findFirst({
    where: { userId, organization: { externalId: scope.organizationId } },
    select: { role: true },
  });
  return membership && canEditOrg(membership.role)
    ? `/organization/${scope.organizationId}/settings?tab=ai-gateway`
    : null;
}

async function noticeOf(
  userId: number,
  scope: CloudGatewayScope,
): Promise<CloudModelGatewayNotice> {
  const message = !scope.onlyGateway
    ? `Add your key for ${scope.name} to use its models in cloud chats.`
    : scope.personal
      ? 'You use only your AI gateway. Add your key to start chatting.'
      : `${scope.name} uses its own AI gateway. Add your key to start chatting.`;
  // Inline notices lead with the state (docs/ux-writing/errors.md).
  const title = 'No AI gateway key for cloud chats.';
  // A member who can't open the settings page gets the message without a link.
  const href = await settingsHrefFor(userId, scope);
  return href === null
    ? { title, message }
    : { title, message, href, linkLabel: 'AI gateway settings' };
}

/**
 * Add the owner's gateway rows to the catalog. Gateway rows are never locked,
 * even for an owner without the model library (their provider bills them), and
 * never offered to Auto; under "only this gateway" they replace every other
 * row. A member without a usable key gets a notice instead.
 */
export async function withCloudGatewayModels(
  catalog: CloudModelCatalogResponse,
  userId: number,
  owner: VerifiedWorkOwner | undefined,
): Promise<CloudModelCatalogResponse> {
  const scope = await loadCloudGatewayScope(userId, owner);
  if (scope === null) return catalog;
  const accountId =
    scope.keyUsable && scope.models.length > 0
      ? await coreAccountIdOf(userId)
      : null;
  const definitions =
    accountId === null
      ? []
      : await getCoreFacade().listAccountModelDefinitions(accountId);
  // Rows keep the gateway's saved order, as desktop lists them.
  const rows = scope.keyUsable
    ? scope.models.map((model) => gatewayRow(userId, scope, model, definitions))
    : [];
  // The default pick alone uses the shared order, models the user chose first
  // (CAN-6444), the same order the desktop resolver uses.
  const [firstDefaultModel] = scope.keyUsable
    ? orderGatewayModelsForDefault(
        scope.baseUrl,
        scope.gatewayKind,
        scope.models,
      )
    : [];
  const defaultRow =
    firstDefaultModel === undefined
      ? undefined
      : rows[scope.models.indexOf(firstDefaultModel)];
  // The one fallback: the gateway's first model when "only this gateway" is
  // on, or when the account can't run the persona default but the owner's
  // gateway can (CAN-6444).
  const gatewayFallback =
    defaultRow !== undefined &&
    (scope.onlyGateway || personaDefaultUnrunnable(catalog))
      ? defaultRow.id
      : undefined;
  const kept = scope.onlyGateway ? [] : catalog.models;
  const keptIds = new Set(kept.map((model) => model.id));
  return {
    ...catalog,
    models: [...kept, ...rows],
    modelHarnesses: {
      ...Object.fromEntries(
        Object.entries(catalog.modelHarnesses).filter(([id]) =>
          keptIds.has(id),
        ),
      ),
      ...Object.fromEntries(
        rows.flatMap((row) => (row.harness ? [[row.id, row.harness]] : [])),
      ),
    },
    ...(scope.onlyGateway
      ? {
          // The persona default is not a gateway model: pin the first one.
          defaultModelId: null,
          defaultModelBlocked: catalog.defaultModelId !== null,
        }
      : {}),
    ...(gatewayFallback === undefined
      ? {}
      : { defaultModelFallbackId: gatewayFallback }),
    ...(scope.keyUsable
      ? {}
      : { modelGatewayNotice: await noticeOf(userId, scope) }),
  };
}

function refusal(
  scope: CloudGatewayScope,
  code:
    | 'gateway_required'
    | 'gateway_model_not_offered'
    | 'gateway_key_missing',
): CloudGatewayModelError {
  if (code === 'gateway_model_not_offered')
    return new CloudGatewayModelError(
      code,
      `This model is no longer offered by ${scope.name}. Pick another model.`,
    );
  if (code === 'gateway_key_missing')
    return new CloudGatewayModelError(
      code,
      `Add your key for ${scope.name} to use its models in cloud chats.`,
    );
  return new CloudGatewayModelError(
    code,
    scope.personal
      ? 'You use only your AI gateway. Pick one of its models to keep chatting.'
      : `${scope.name} uses only its AI gateway. Pick one of its models to keep chatting.`,
  );
}

/**
 * The owner's gateway model behind `modelDefinitionId`, or null for a model
 * that is not a gateway model and that the gateway rule allows. Throws for a
 * model the rule refuses, another org's or user's gateway model, a removed
 * one, or a missing key.
 */
async function checkedGatewayModel(
  userId: number,
  owner: VerifiedWorkOwner | undefined,
  modelDefinitionId: string | undefined,
): Promise<ModelGatewayModel | null> {
  const scope = await loadCloudGatewayScope(userId, owner);
  if (scope === null) {
    if (modelDefinitionId?.startsWith(BYOG_PREFIX))
      throw new CloudGatewayModelError(
        'gateway_feature_off',
        'AI gateway models are unavailable in cloud chats.',
      );
    return null;
  }
  let gatewayId = modelDefinitionId?.startsWith(BYOG_PREFIX)
    ? modelDefinitionId
    : undefined;
  let accountId: string | null = null;
  let definition: CoreModelDefinition | undefined;
  if (gatewayId === undefined && modelDefinitionId !== undefined) {
    accountId = await coreAccountIdOf(userId);
    definition =
      accountId === null
        ? undefined
        : (await getCoreFacade().listAccountModelDefinitions(accountId)).find(
            (candidate) => candidate.id === modelDefinitionId,
          );
    gatewayId = definition?.gatewayId?.startsWith(BYOG_PREFIX)
      ? definition.gatewayId
      : undefined;
  }
  if (gatewayId === undefined) {
    if (scope.onlyGateway) throw refusal(scope, 'gateway_required');
    return null;
  }
  const model = resolveByogModelGatewayId(gatewayId, {
    userId,
    organizationId: scope.organizationId,
    models: scope.models,
  });
  if (model === null) throw refusal(scope, 'gateway_model_not_offered');
  if (!scope.keyUsable)
    throw (await settingsHrefFor(userId, scope)) === null
      ? refusal(scope, 'gateway_key_missing')
      : new CloudGatewayModelError(
          'gateway_key_missing',
          `Add your key for ${scope.name} in AI gateway settings to use its models.`,
        );
  if (definition !== undefined && accountId !== null)
    await syncGatewayDefinition(accountId, definition, model);
  return model;
}

/**
 * The person's own-key model behind a `byok/` id. Throws a typed refusal when
 * the feature is off, the owner isn't Personal, "only this gateway" is on, the
 * model is no longer offered, or the key is missing or rejected. The org
 * model policy still applies to the twin's hosted id.
 */
export async function checkedProviderKeyModel(
  userId: number,
  owner: VerifiedWorkOwner | undefined,
  gatewayId: string,
): Promise<ProviderKeyTwin> {
  if (!(await providerKeysEnabledFor(userId)))
    throw new CloudGatewayModelError(
      'provider_key_feature_off',
      'Models on your own API keys are unavailable in cloud chats.',
    );
  if (owner?.kind !== 'personal')
    throw new CloudGatewayModelError(
      'provider_key_owner_unsupported',
      'Models on your own API keys run only in your Personal account. Pick another model.',
    );
  const scope = await loadCloudGatewayScope(userId, owner);
  if (scope?.onlyGateway === true) throw refusal(scope, 'gateway_required');
  const model = resolveByokModelGatewayId(gatewayId, {
    userId,
    models: await loadProviderKeyTwins(),
  });
  if (model === null)
    throw new CloudGatewayModelError(
      'provider_key_model_not_offered',
      'This model is no longer offered on your own API key. Pick another model.',
    );
  const key = (await readSavedProviderKeys(userId)).find(
    (candidate) => candidate.provider === model.provider,
  );
  if (key === undefined) {
    const keyName = PROVIDER_KEY_KEY_NAMES[model.provider];
    // No usable key is `provider_key_missing` either way (as the proxy
    // routes it); a stored key the provider refused says so. The status read
    // only picks the sentence, so a failed read falls back to the missing one.
    const rejected = await readProviderKeyStatuses(userId).then(
      (statuses) =>
        statuses.some(
          (status) =>
            status.provider === model.provider && status.status === 'rejected',
        ),
      (error: unknown) => {
        logger.warn('provider_key_status_read_failed', {
          provider: model.provider,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      },
    );
    throw new CloudGatewayModelError(
      'provider_key_missing',
      rejected
        ? `Your ${keyName} was rejected. Save it again in Model providers settings.`
        : `Add your ${keyName} in Model providers settings to use this model.`,
    );
  }
  if (
    key.modelsListed &&
    !providerModelListed(model.providerModelId, key.modelIds)
  )
    throw new CloudGatewayModelError(
      'provider_key_model_not_offered',
      `Your ${PROVIDER_KEY_KEY_NAMES[model.provider]} doesn't offer this model. Pick another model.`,
    );
  if (await isModelBlockedForUser(userId, model.hostedGatewayId, owner))
    throw new ModelPolicyDeniedError();
  return model;
}

/**
 * The `byok/` id a selection names: the id itself, or the stored Core
 * definition's. Looks nothing up while the provider-keys flag is off.
 */
async function providerKeyGatewayIdOf(
  userId: number,
  modelDefinitionId: string | undefined,
): Promise<string | undefined> {
  if (modelDefinitionId === undefined) return undefined;
  if (modelDefinitionId.startsWith(BYOK_PREFIX)) return modelDefinitionId;
  if (modelDefinitionId.startsWith(BYOG_PREFIX)) return undefined;
  if (!(await providerKeysEnabledFor(userId))) return undefined;
  const accountId = await coreAccountIdOf(userId);
  if (accountId === null) return undefined;
  const definition = (
    await getCoreFacade().listAccountModelDefinitions(accountId)
  ).find((candidate) => candidate.id === modelDefinitionId);
  return definition?.gatewayId?.startsWith(BYOK_PREFIX)
    ? definition.gatewayId
    : undefined;
}

/**
 * For the model gates: true for an allowed gateway or own-key model, its
 * `byog/` or `byok/` id included; see `checkedGatewayModel` and
 * `checkedProviderKeyModel`. Paths that store or run a model resolve those
 * ids with `resolveCloudGatewaySelection` first.
 */
export async function assertCloudGatewayModelAllowed(
  userId: number,
  owner: VerifiedWorkOwner | undefined,
  modelDefinitionId: string | undefined,
): Promise<boolean> {
  const byokId = await providerKeyGatewayIdOf(userId, modelDefinitionId);
  if (byokId !== undefined) {
    await checkedProviderKeyModel(userId, owner, byokId);
    return true;
  }
  return (await checkedGatewayModel(userId, owner, modelDefinitionId)) !== null;
}

function providerKeyBinding(model: ProviderKeyTwin): CoreBinding {
  return model.provider === 'anthropic'
    ? ({ provider: 'ANTHROPIC', harness: 'CLAUDE_CODE' } as const)
    : ({ provider: 'OPENAI', harness: 'CODEX' } as const);
}

/** The catalog may relabel a twin; keep the person's definition in step. */
async function syncProviderKeyDefinition(
  accountId: string,
  definition: CoreModelDefinition,
  model: ProviderKeyTwin,
): Promise<void> {
  const binding = providerKeyBinding(model);
  if (
    definition.name === model.label &&
    definition.contextWindow === model.contextWindow &&
    definition.thinkingEffortLevels?.join() === model.thinkingLevels.join() &&
    definition.provider === binding.provider &&
    definition.harness === binding.harness
  )
    return;
  await getCoreFacade().updateAccountModelDefinition(accountId, definition.id, {
    name: model.label,
    ...binding,
    contextWindow: model.contextWindow,
    thinkingEffortLevels: [...model.thinkingLevels],
  });
}

/** `resolveCloudGatewaySelection` for a `byok/` id. */
async function resolveProviderKeySelection(
  input: {
    readonly userId: number;
    readonly owner: VerifiedWorkOwner | undefined;
    readonly accountId: string;
  },
  gatewayId: string,
): Promise<string> {
  const model = await checkedProviderKeyModel(
    input.userId,
    input.owner,
    gatewayId,
  );
  const facade = getCoreFacade();
  const find = async (): Promise<CoreModelDefinition | undefined> =>
    (await facade.listAccountModelDefinitions(input.accountId)).find(
      (definition) => definition.gatewayId === gatewayId,
    );
  const existing = await find();
  if (existing !== undefined) {
    await syncProviderKeyDefinition(input.accountId, existing, model);
    return existing.id;
  }
  try {
    await facade.createAccountModelDefinition(input.accountId, {
      name: model.label,
      ...providerKeyBinding(model),
      gatewayId,
      contextWindow: model.contextWindow,
      thinkingEffortLevels: [...model.thinkingLevels],
    });
  } catch (error) {
    if (!(error instanceof CoreApiError) || error.status !== 409) throw error;
  }
  const created = await find();
  if (created === undefined)
    throw new Error('Own-key model definition was not created');
  return created.id;
}

/**
 * The Core definition id for a selection: a `byog/` or `byok/` id becomes the
 * person's account-scoped definition, created on first use; any other id is
 * returned as is. Idempotent: Core's unique `gatewayId` makes a racing create
 * a 409.
 */
export async function resolveCloudGatewaySelection<
  Id extends string | undefined,
>(
  input: {
    readonly userId: number;
    readonly owner: VerifiedWorkOwner | undefined;
    readonly accountId: string;
  },
  modelDefinitionId: Id,
): Promise<Id | string> {
  if (modelDefinitionId?.startsWith(BYOK_PREFIX))
    return resolveProviderKeySelection(input, modelDefinitionId);
  if (!modelDefinitionId?.startsWith(BYOG_PREFIX)) return modelDefinitionId;
  const model = await checkedGatewayModel(
    input.userId,
    input.owner,
    modelDefinitionId,
  );
  if (model === null) throw new Error('unreachable: byog id without a model');
  const facade = getCoreFacade();
  const find = async (): Promise<CoreModelDefinition | undefined> =>
    (await facade.listAccountModelDefinitions(input.accountId)).find(
      (definition) => definition.gatewayId === modelDefinitionId,
    );
  const existing = await find();
  if (existing !== undefined) {
    await syncGatewayDefinition(input.accountId, existing, model);
    return existing.id;
  }
  try {
    await facade.createAccountModelDefinition(input.accountId, {
      name: model.label,
      ...coreBinding(model),
      gatewayId: modelDefinitionId,
      contextWindow: model.contextWindow,
      thinkingEffortLevels: coreThinkingLevels(model),
    });
  } catch (error) {
    if (!(error instanceof CoreApiError) || error.status !== 409) throw error;
  }
  const created = await find();
  if (created === undefined)
    throw new Error('AI gateway model definition was not created');
  return created.id;
}
