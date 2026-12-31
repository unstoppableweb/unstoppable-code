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

export interface CloudGatewayScope {
  readonly organizationId: string;
  readonly personal: boolean;
  readonly name: string;
  readonly models: readonly ModelGatewayModel[];
  readonly onlyGateway: boolean;
  readonly baseUrl?: string;
  readonly gatewayKind?: AiGatewayKind;
  readonly presetId?: string;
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
    const { status: keyStatus } = await readCloudGatewayKeyStatus(
      { id: userId },
      gateway.organizationId,
    );
    return {
      ...gateway,
      keyUsable: keyStatus === 'saved' || keyStatus === 'rejected',
    };
  } catch (error) {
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
    libraryEligibility: 'available',
  };
}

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

async function settingsHrefFor(
  userId: number,
  scope: CloudGatewayScope,
): Promise<string | null> {
  try {
    await requireGatewaySettings(userId);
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
  const title = 'No AI gateway key for cloud chats.';
  const href = await settingsHrefFor(userId, scope);
  return href === null
    ? { title, message }
    : { title, message, href, linkLabel: 'AI gateway settings' };
}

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
  const rows = scope.keyUsable
    ? scope.models.map((model) => gatewayRow(userId, scope, model, definitions))
    : [];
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
