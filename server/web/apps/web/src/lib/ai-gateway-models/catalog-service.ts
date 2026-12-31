import {
  AI_GATEWAY_MODEL_CATALOG_MAX_MODELS,
  AI_GATEWAY_EXACT_THINKING_CATALOG_VERSION,
  type AiGatewayHarness,
  type AiGatewayModel,
  type AiGatewayThinkingLevel,
  type AiGatewayToolSchemaProfile,
} from '@canopy/protocol/ai-gateway-models';
import { prisma } from '@/lib/prisma';
import type { AiGatewayModelCatalogVersion } from './catalog-version';
import type {
  AiGatewayHarness as PrismaAiGatewayHarness,
  AiGatewayThinkingLevel as PrismaAiGatewayThinkingLevel,
  AiGatewayToolSchemaProfile as PrismaAiGatewayToolSchemaProfile,
  Prisma,
} from '../../../generated/client';

export const AI_GATEWAY_PUBLIC_SELECT = {
  clientModelId: true,
  gatewayId: true,
  cursorModelId: true,
  label: true,
  family: true,
  familyRecord: { select: { label: true } },
  description: true,
  recommendedHarness: true,
  contextWindow: true,
  supportsPromptCaching: true,
  supportsImages: true,
  requiresLocalHarnessSupport: true,
  minimumClientCatalogVersion: true,
  showMoreOnly: true,
  supportedThinkingLevels: true,
  toolSchemaProfile: true,
} satisfies Prisma.AiGatewayModelSelect;

export type AiGatewayPublicRow = Prisma.AiGatewayModelGetPayload<{
  select: typeof AI_GATEWAY_PUBLIC_SELECT;
}>;

const PUBLIC_HARNESS_BY_PRISMA: Record<
  PrismaAiGatewayHarness,
  AiGatewayHarness
> = {
  CLAUDE: 'claude',
  CODEX: 'codex',
};
const PUBLIC_THINKING_LEVEL_BY_PRISMA: Record<
  PrismaAiGatewayThinkingLevel,
  AiGatewayThinkingLevel
> = {
  OFF: 'off',
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  XHIGH: 'xhigh',
  MAX: 'max',
  ULTRA: 'ultra',
};
const PUBLIC_TOOL_SCHEMA_PROFILE_BY_PRISMA: Record<
  PrismaAiGatewayToolSchemaProfile,
  AiGatewayToolSchemaProfile
> = {
  STANDARD: 'standard',
  FLAT: 'flat',
};

export function toPublicAiGatewayModel(
  row: AiGatewayPublicRow,
): AiGatewayModel {
  return {
    id: row.clientModelId,
    gatewayId: row.gatewayId,
    ...(row.cursorModelId ? { cursorModelId: row.cursorModelId } : {}),
    label: row.label,
    family: row.family,
    familyLabel: row.familyRecord.label,
    ...(row.description ? { description: row.description } : {}),
    recommendedHarness: PUBLIC_HARNESS_BY_PRISMA[row.recommendedHarness],
    contextWindow: row.contextWindow,
    supportsPromptCaching: row.supportsPromptCaching,
    supportsImages: row.supportsImages,
    requiresLocalHarnessSupport: row.requiresLocalHarnessSupport,
    showMoreOnly: row.showMoreOnly,
    ...(row.minimumClientCatalogVersion >=
    AI_GATEWAY_EXACT_THINKING_CATALOG_VERSION
      ? { thinkingLevelsExact: true as const }
      : {}),
    supportedThinkingLevels: row.supportedThinkingLevels.map(
      (level) => PUBLIC_THINKING_LEVEL_BY_PRISMA[level],
    ),
    toolSchemaProfile:
      PUBLIC_TOOL_SCHEMA_PROFILE_BY_PRISMA[row.toolSchemaProfile],
  };
}

type AiGatewayModelV9 = Omit<AiGatewayModel, 'supportsImages'>;
type AiGatewayModelV8 = Omit<AiGatewayModelV9, 'thinkingLevelsExact'>;
type AiGatewayModelV6 = Omit<AiGatewayModelV8, 'cursorModelId'>;
type AiGatewayModelV5 = Omit<AiGatewayModelV6, 'familyLabel'>;
type AiGatewayModelV3 = Omit<
  AiGatewayModelV5,
  'requiresLocalHarnessSupport' | 'showMoreOnly'
>;
type AiGatewayModelV4 = AiGatewayModelV3 &
  Pick<AiGatewayModel, 'requiresLocalHarnessSupport'>;
type AiGatewayLegacyThinkingLevel = Exclude<AiGatewayThinkingLevel, 'off'>;
type AiGatewayLegacyModel = Omit<
  AiGatewayModelV3,
  'supportedThinkingLevels'
> & {
  supportedThinkingLevels: AiGatewayLegacyThinkingLevel[];
};

export interface AiGatewayModelCatalogV1Response {
  version: 1;
  models: Omit<AiGatewayLegacyModel, 'family'>[];
}
export interface AiGatewayModelCatalogV2Response {
  version: 2;
  models: AiGatewayLegacyModel[];
}
export interface AiGatewayModelCatalogV3Response {
  version: 3;
  models: AiGatewayModelV3[];
}
export interface AiGatewayModelCatalogV4Response {
  version: 4;
  models: AiGatewayModelV4[];
}
export interface AiGatewayModelCatalogV5Response {
  version: 5;
  models: AiGatewayModelV5[];
}
export interface AiGatewayModelCatalogV6Response {
  version: 6;
  models: AiGatewayModelV6[];
}
export interface AiGatewayModelCatalogV7Response {
  version: 7;
  models: AiGatewayModelV8[];
}
export interface AiGatewayModelCatalogV8Response {
  version: 8;
  models: AiGatewayModelV8[];
}
export interface AiGatewayModelCatalogV9Response {
  version: 9;
  models: AiGatewayModelV9[];
}
export interface AiGatewayModelCatalogV10Response {
  version: 10;
  models: AiGatewayModel[];
}
export interface AiGatewayModelCatalogV11Response {
  version: 11;
  models: AiGatewayModel[];
}
export type AiGatewayModelCatalogVersionedResponse =
  | AiGatewayModelCatalogV1Response
  | AiGatewayModelCatalogV2Response
  | AiGatewayModelCatalogV3Response
  | AiGatewayModelCatalogV4Response
  | AiGatewayModelCatalogV5Response
  | AiGatewayModelCatalogV6Response
  | AiGatewayModelCatalogV7Response
  | AiGatewayModelCatalogV8Response
  | AiGatewayModelCatalogV9Response
  | AiGatewayModelCatalogV10Response
  | AiGatewayModelCatalogV11Response;

function legacyThinkingLevels(
  model: AiGatewayModel,
): AiGatewayLegacyThinkingLevel[] {
  return model.supportedThinkingLevels.filter(
    (level): level is AiGatewayLegacyThinkingLevel => level !== 'off',
  );
}

function toV1PublicAiGatewayModel(
  model: AiGatewayModel,
): Omit<AiGatewayLegacyModel, 'family'> {
  return {
    id: model.id,
    gatewayId: model.gatewayId,
    label: model.label,
    ...(model.description ? { description: model.description } : {}),
    recommendedHarness: model.recommendedHarness,
    contextWindow: model.contextWindow,
    supportsPromptCaching: model.supportsPromptCaching,
    supportedThinkingLevels: legacyThinkingLevels(model),
    toolSchemaProfile: model.toolSchemaProfile,
  };
}

function toV2PublicAiGatewayModel(model: AiGatewayModel): AiGatewayLegacyModel {
  return {
    id: model.id,
    gatewayId: model.gatewayId,
    label: model.label,
    family: model.family,
    ...(model.description ? { description: model.description } : {}),
    recommendedHarness: model.recommendedHarness,
    contextWindow: model.contextWindow,
    supportsPromptCaching: model.supportsPromptCaching,
    supportedThinkingLevels: legacyThinkingLevels(model),
    toolSchemaProfile: model.toolSchemaProfile,
  };
}

function toV3PublicAiGatewayModel(model: AiGatewayModel): AiGatewayModelV3 {
  return {
    id: model.id,
    gatewayId: model.gatewayId,
    label: model.label,
    family: model.family,
    ...(model.description ? { description: model.description } : {}),
    recommendedHarness: model.recommendedHarness,
    contextWindow: model.contextWindow,
    supportsPromptCaching: model.supportsPromptCaching,
    supportedThinkingLevels: [...model.supportedThinkingLevels],
    toolSchemaProfile: model.toolSchemaProfile,
  };
}

function toV4PublicAiGatewayModel(model: AiGatewayModel): AiGatewayModelV4 {
  return {
    ...toV3PublicAiGatewayModel(model),
    requiresLocalHarnessSupport: model.requiresLocalHarnessSupport,
  };
}

function toV5PublicAiGatewayModel(model: AiGatewayModel): AiGatewayModelV5 {
  return {
    ...toV4PublicAiGatewayModel(model),
    showMoreOnly: model.showMoreOnly,
  };
}

function toV6PublicAiGatewayModel(model: AiGatewayModel): AiGatewayModelV6 {
  return { ...toV5PublicAiGatewayModel(model), familyLabel: model.familyLabel };
}

function toV7PublicAiGatewayModel(model: AiGatewayModel): AiGatewayModelV8 {
  return {
    ...toV6PublicAiGatewayModel(model),
    ...(model.cursorModelId ? { cursorModelId: model.cursorModelId } : {}),
  };
}

const SERIALIZE_BY_VERSION: {
  [V in AiGatewayModelCatalogVersion]: (
    models: AiGatewayModel[],
  ) => Extract<AiGatewayModelCatalogVersionedResponse, { version: V }>;
} = {
  1: (models) => ({
    version: 1,
    models: models
      .filter((model) => !model.requiresLocalHarnessSupport)
      .map(toV1PublicAiGatewayModel),
  }),
  2: (models) => ({
    version: 2,
    models: models
      .filter((model) => !model.requiresLocalHarnessSupport)
      .map(toV2PublicAiGatewayModel),
  }),
  3: (models) => ({
    version: 3,
    models: models
      .filter((model) => !model.requiresLocalHarnessSupport)
      .map(toV3PublicAiGatewayModel),
  }),
  4: (models) => ({ version: 4, models: models.map(toV4PublicAiGatewayModel) }),
  5: (models) => ({ version: 5, models: models.map(toV5PublicAiGatewayModel) }),
  6: (models) => ({ version: 6, models: models.map(toV6PublicAiGatewayModel) }),
  7: (models) => ({ version: 7, models: models.map(toV7PublicAiGatewayModel) }),
  8: (models) => ({ version: 8, models: models.map(toV7PublicAiGatewayModel) }),
  9: (models) => ({
    version: 9,
    models: models.map((model) => ({
      ...toV7PublicAiGatewayModel(model),
      ...(model.thinkingLevelsExact
        ? { thinkingLevelsExact: true as const }
        : {}),
    })),
  }),
  10: (models) => ({
    version: 10,
    models: models.map((model) => ({ ...model })),
  }),
  11: (models) => ({
    version: 11,
    models: models.map((model) => ({ ...model })),
  }),
};

const CATALOG_TTL_MS = 10_000;
const snapshots = new Map<
  AiGatewayModelCatalogVersion,
  { catalog: AiGatewayModelCatalogVersionedResponse; expiresAtMs: number }
>();
const inFlight = new Map<
  AiGatewayModelCatalogVersion,
  Promise<AiGatewayModelCatalogVersionedResponse>
>();

export function invalidateAiGatewayModelCatalog(): void {
  snapshots.clear();
  inFlight.clear();
}

export function getActiveAiGatewayModelCatalog(
  version: 1,
): Promise<AiGatewayModelCatalogV1Response>;
export function getActiveAiGatewayModelCatalog(
  version: 2,
): Promise<AiGatewayModelCatalogV2Response>;
export function getActiveAiGatewayModelCatalog(
  version: 3,
): Promise<AiGatewayModelCatalogV3Response>;
export function getActiveAiGatewayModelCatalog(
  version: 4,
): Promise<AiGatewayModelCatalogV4Response>;
export function getActiveAiGatewayModelCatalog(
  version: 5,
): Promise<AiGatewayModelCatalogV5Response>;
export function getActiveAiGatewayModelCatalog(
  version: 6,
): Promise<AiGatewayModelCatalogV6Response>;
export function getActiveAiGatewayModelCatalog(
  version: 7,
): Promise<AiGatewayModelCatalogV7Response>;
export function getActiveAiGatewayModelCatalog(
  version: 8,
): Promise<AiGatewayModelCatalogV8Response>;
export function getActiveAiGatewayModelCatalog(
  version: 9,
): Promise<AiGatewayModelCatalogV9Response>;
export function getActiveAiGatewayModelCatalog(
  version: 10,
): Promise<AiGatewayModelCatalogV10Response>;
export function getActiveAiGatewayModelCatalog(
  version: 11,
): Promise<AiGatewayModelCatalogV11Response>;
export function getActiveAiGatewayModelCatalog(
  version: AiGatewayModelCatalogVersion,
): Promise<AiGatewayModelCatalogVersionedResponse>;
export function getActiveAiGatewayModelCatalog(
  version: AiGatewayModelCatalogVersion,
): Promise<AiGatewayModelCatalogVersionedResponse> {
  const snapshot = snapshots.get(version);
  if (snapshot !== undefined && snapshot.expiresAtMs > Date.now())
    return Promise.resolve(snapshot.catalog);
  const existing = inFlight.get(version);
  if (existing !== undefined) return existing;
  const pending = readActiveAiGatewayModelCatalog(version).then((catalog) => {
    if (inFlight.get(version) === pending) {
      snapshots.set(version, {
        catalog,
        expiresAtMs: Date.now() + CATALOG_TTL_MS,
      });
    }
    return catalog;
  });
  inFlight.set(version, pending);
  const clear = (): void => {
    if (inFlight.get(version) === pending) inFlight.delete(version);
  };
  void pending.then(clear, clear);
  return pending;
}

async function readActiveAiGatewayModelCatalog(
  version: AiGatewayModelCatalogVersion,
): Promise<AiGatewayModelCatalogVersionedResponse> {
  const rows = await prisma.aiGatewayModel.findMany({
    where: {
      active: true,
      familyRecord: {
        active: true,
        minimumClientCatalogVersion: { lte: version },
      },
      OR: [
        {
          requiresLocalHarnessSupport: false,
          minimumClientCatalogVersion: {
            lt: AI_GATEWAY_EXACT_THINKING_CATALOG_VERSION,
          },
        },
        { minimumClientCatalogVersion: { lte: version } },
      ],
    },
    orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }, { clientModelId: 'asc' }],
    take: AI_GATEWAY_MODEL_CATALOG_MAX_MODELS,
    select: AI_GATEWAY_PUBLIC_SELECT,
  });
  const models = rows.map(toPublicAiGatewayModel);
  return SERIALIZE_BY_VERSION[version](models);
}
