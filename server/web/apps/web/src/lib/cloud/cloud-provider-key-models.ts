// ---------------------------------------------------------------------------
// A person's own Anthropic and OpenAI keys in cloud chats.
//
// With `canopy-web-cloud-provider-keys` on and a usable key saved, the
// catalog's Anthropic (Claude Code) and OpenAI (Codex) models that carry a
// server-only `providerModelId` join the cloud catalog as `byok/<hex>` twins
// (see `cloud-model-id.ts`). A twin becomes an account-scoped Core definition
// only when the person first picks it; the LLM proxy forwards that id to the
// provider with the person's key. Personal owner only; "only this gateway"
// removes every non-gateway row and provider keys don't override it.
// ---------------------------------------------------------------------------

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

/** A catalog model one provider's own key can run directly. */
export interface ProviderKeyTwin {
  readonly provider: ProviderKeyProvider;
  /** The provider's own model id, sent upstream in place of the twin's id. */
  readonly providerModelId: string;
  /** The hosted catalog row's gateway id; org model policy applies to it. */
  readonly hostedGatewayId: string;
  readonly label: string;
  readonly contextWindow: number;
  readonly harness: AiGatewayHarness;
  /** Core thinking levels, without `off`: Core can't classify `byok/` ids. */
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

/** The harness each provider's wire API runs under. */
export const PROVIDER_KEY_HARNESS: Readonly<
  Record<ProviderKeyProvider, AiGatewayHarness>
> = { anthropic: 'claude', openai: 'codex' };

const FAMILY_LABEL: Readonly<Record<ProviderKeyProvider, string>> = {
  anthropic: 'Your Claude key',
  openai: 'Your ChatGPT key',
};

/** `-YYYYMMDD` or `-YYYY-MM-DD`, the providers' dated-alias suffixes. */
const DATE_SUFFIX = /^-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

/**
 * Whether a key's listed models include `providerModelId`: an equal id, or
 * one id equal to the other followed by a date suffix. No other prefix
 * matching, so `gpt-4o` never matches `gpt-4o-mini`.
 */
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

/** Every active catalog model with a provider twin, in catalog order. */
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

/** A twin the person's saved key offers, with its `byok/` id. */
export interface OfferedProviderKeyModel extends ProviderKeyTwin {
  readonly byokId: string;
}

/**
 * The twins the person's saved, not-rejected keys offer. A key whose models
 * weren't listed offers every twin for its provider; a listed key offers only
 * the twins it listed. Empty when the flag is off.
 */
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
    // Unpicked models have no Core definition yet; the `byok/` id stands in
    // until create, send or a model switch upserts one.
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
    // No description: Auto routes only described models, never these.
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

/**
 * Add the person's own-key rows to the catalog: Personal owner only, never
 * locked (the person's provider bills them), never offered to Auto, and
 * nothing under "only this gateway". Runs no key query while the flag is off.
 */
export async function withCloudProviderKeyModels(
  catalog: CloudModelCatalogResponse,
  userId: number,
  owner: VerifiedWorkOwner | undefined,
): Promise<CloudModelCatalogResponse> {
  if (owner?.kind !== 'personal') return catalog;
  // Checks the flag before any key query.
  const offered = await offeredProviderKeyModels(userId);
  if (offered.length === 0) return catalog;
  const { loadCloudGatewayScope } = await import('./cloud-gateway-models');
  if ((await loadCloudGatewayScope(userId, owner))?.onlyGateway === true)
    return catalog;
  // The hosted catalog hides a model the owner's policy blocks; so do its
  // own-key twins, which the turn and proxy would refuse anyway.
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

/** The catalog without own-key rows, for a client that didn't ask for them. */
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
