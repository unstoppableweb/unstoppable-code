import type { AiGatewayHarness } from '@canopy/protocol/ai-gateway-models';
import type { ProviderKeyProvider } from '@canopy/protocol/canopy-core';
import { byokModelGatewayId } from '@/lib/model-gateway/cloud-model-id';
import { readSavedProviderKeys } from '@/lib/model-provider-keys/provider-key-service';
import { prisma } from '@/lib/prisma';
import type { VerifiedWorkOwner } from '@/lib/work-owner/verified-work-owner';
import { isCoreThinkingLevel } from './thinking';
import type {
  CloudModelCatalogResponse,
  CloudModelOption,
} from './model-catalog';

export const BYOK_PREFIX = 'byok/';

export interface ProviderKeyTwin {
  readonly provider: ProviderKeyProvider;
  readonly providerModelId: string;
  readonly hostedGatewayId: string;
  readonly label: string;
  readonly contextWindow: number;
  readonly harness: AiGatewayHarness;
  readonly thinkingLevels: readonly string[];
}

const THINKING_LEVEL_BY_PRISMA: Readonly<Record<string, string>> = {
  OFF: 'off',
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  XHIGH: 'xhigh',
  MAX: 'max',
  ULTRA: 'ultra',
};

export const PROVIDER_KEY_HARNESS: Readonly<
  Record<ProviderKeyProvider, AiGatewayHarness>
> = { anthropic: 'claude', openai: 'codex' };

const FAMILY_LABEL: Readonly<Record<ProviderKeyProvider, string>> = {
  anthropic: 'Your Claude key',
  openai: 'Your ChatGPT key',
};

const DATE_SUFFIX = /^-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

export function providerModelListed(
  providerModelId: string,
  listedIds: readonly string[],
): boolean {
  return listedIds.some(
    (listed) =>
      listed === providerModelId ||
      (listed.startsWith(providerModelId) &&
        DATE_SUFFIX.test(listed.slice(providerModelId.length))) ||
      (providerModelId.startsWith(listed) &&
        DATE_SUFFIX.test(providerModelId.slice(listed.length))),
  );
}

function providerOf(
  gatewayId: string,
  harness: AiGatewayHarness,
): ProviderKeyProvider | null {
  if (gatewayId.startsWith('anthropic/') && harness === 'claude')
    return 'anthropic';
  if (gatewayId.startsWith('openai/') && harness === 'codex') return 'openai';
  return null;
}

export async function loadProviderKeyTwins(): Promise<ProviderKeyTwin[]> {
  const rows = await prisma.aiGatewayModel.findMany({
    where: { active: true, providerModelId: { not: null } },
    orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    select: {
      gatewayId: true,
      providerModelId: true,
      label: true,
      contextWindow: true,
      recommendedHarness: true,
      supportedThinkingLevels: true,
    },
  });
  return rows.flatMap((row): ProviderKeyTwin[] => {
    const harness: AiGatewayHarness =
      row.recommendedHarness === 'CLAUDE' ? 'claude' : 'codex';
    const provider = providerOf(row.gatewayId, harness);
    if (provider === null || !row.providerModelId) return [];
    return [
      {
        provider,
        providerModelId: row.providerModelId,
        hostedGatewayId: row.gatewayId,
        label: row.label,
        contextWindow: row.contextWindow,
        harness,
        thinkingLevels: row.supportedThinkingLevels
          .map((level) => THINKING_LEVEL_BY_PRISMA[level] ?? '')
          .filter((level) => isCoreThinkingLevel(level) && level !== 'off'),
      },
    ];
  });
}

export interface OfferedProviderKeyModel extends ProviderKeyTwin {
  readonly byokId: string;
}

export async function offeredProviderKeyModels(
  userId: number,
): Promise<OfferedProviderKeyModel[]> {
  const keys = await readSavedProviderKeys(userId);
  if (keys.length === 0) return [];
  const twins = await loadProviderKeyTwins();
  return keys.flatMap((key) =>
    twins
      .filter(
        (twin) =>
          twin.provider === key.provider &&
          (!key.modelsListed ||
            providerModelListed(twin.providerModelId, key.modelIds)),
      )
      .map((twin) => ({
        ...twin,
        byokId: byokModelGatewayId({
          userId,
          hostedGatewayId: twin.hostedGatewayId,
        }),
      })),
  );
}

function providerKeyRow(
  model: OfferedProviderKeyModel,
  definitionId: string | undefined,
): CloudModelOption {
  return {
    id: definitionId ?? model.byokId,
    gatewayId: model.byokId,
    label: model.label,
    contextWindow: model.contextWindow,
    provider: model.provider === 'anthropic' ? 'ANTHROPIC' : 'OPENAI',
    harness: model.harness,
    thinkingLevels: model.thinkingLevels,
    family: `provider-key-${model.provider}`,
    familyLabel: FAMILY_LABEL[model.provider],
    funding: 'provider-key',
    libraryEligibility: 'available',
  };
}

async function coreDefinitionIds(
  userId: number,
): Promise<ReadonlyMap<string, string>> {
  const account = await prisma.cloudAccount.findUnique({
    where: { userId },
    select: { coreContextAccountId: true },
  });
  if (!account?.coreContextAccountId) return new Map();
  const { getCoreFacade } = await import('@/lib/agentic-core/core-facade');
  const definitions = await getCoreFacade().listAccountModelDefinitions(
    account.coreContextAccountId,
  );
  return new Map(
    definitions.flatMap((definition) =>
      definition.gatewayId?.startsWith(BYOK_PREFIX)
        ? [[definition.gatewayId, definition.id] as const]
        : [],
    ),
  );
}

export async function withCloudProviderKeyModels(
  catalog: CloudModelCatalogResponse,
  userId: number,
  owner: VerifiedWorkOwner | undefined,
): Promise<CloudModelCatalogResponse> {
  if (owner?.kind !== 'personal') return catalog;
  const offered = await offeredProviderKeyModels(userId);
  if (offered.length === 0) return catalog;
  const { loadCloudGatewayScope } = await import('./cloud-gateway-models');
  if ((await loadCloudGatewayScope(userId, owner))?.onlyGateway === true)
    return catalog;
  const { getModelPolicyForUser, isModelBlockedByPolicy } =
    await import('@/lib/model-policy/model-policy-service');
  const policy = await getModelPolicyForUser(userId);
  const allowed = offered.filter(
    (model) => !isModelBlockedByPolicy(model.hostedGatewayId, policy, owner),
  );
  if (allowed.length === 0) return catalog;
  const definitions = await coreDefinitionIds(userId);
  const rows = allowed.map((model) =>
    providerKeyRow(model, definitions.get(model.byokId)),
  );
  return {
    ...catalog,
    models: [...catalog.models, ...rows],
    modelHarnesses: {
      ...catalog.modelHarnesses,
      ...Object.fromEntries(
        rows.flatMap((row) => (row.harness ? [[row.id, row.harness]] : [])),
      ),
    },
  };
}

export function withoutProviderKeyModels(
  catalog: CloudModelCatalogResponse,
): CloudModelCatalogResponse {
  if (!catalog.models.some((model) => model.funding === 'provider-key'))
    return catalog;
  const removed = new Set(
    catalog.models
      .filter((model) => model.funding === 'provider-key')
      .map((model) => model.id),
  );
  return {
    ...catalog,
    models: catalog.models.filter((model) => !removed.has(model.id)),
    modelHarnesses: Object.fromEntries(
      Object.entries(catalog.modelHarnesses).filter(([id]) => !removed.has(id)),
    ),
  };
}
