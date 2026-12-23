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

/**
 * Project a row onto the public contract. `description` is omitted rather than
 * emitted as `null` because the wire type declares it optional; admin callers
 * that need to distinguish "cleared" from "unset" read the row directly.
 */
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

/**
 * Version 1 is frozen: fields are listed explicitly so future additions to
 * `AiGatewayModel` cannot leak into it. Do not replace this with a spread.
 */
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

/**
 * Version 2 is likewise frozen. Same rule as v1: list fields explicitly so a
 * later addition to `AiGatewayModel` cannot reach clients pinned to v2.
 */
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

/** Version 3 adds `off` to the thinking-level enum. */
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

/** Version 4 adds the local-harness-support gate. */
function toV4PublicAiGatewayModel(model: AiGatewayModel): AiGatewayModelV4 {
  return {
    ...toV3PublicAiGatewayModel(model),
    requiresLocalHarnessSupport: model.requiresLocalHarnessSupport,
  };
}

/** Version 5 adds picker placement metadata. */
function toV5PublicAiGatewayModel(model: AiGatewayModel): AiGatewayModelV5 {
  return {
    ...toV4PublicAiGatewayModel(model),
    showMoreOnly: model.showMoreOnly,
  };
}

/** Version 6 adds the API-owned family display label. */
function toV6PublicAiGatewayModel(model: AiGatewayModel): AiGatewayModelV6 {
  return { ...toV5PublicAiGatewayModel(model), familyLabel: model.familyLabel };
}

/** Version 7 adds explicit Cursor reconciliation metadata. */
function toV7PublicAiGatewayModel(model: AiGatewayModel): AiGatewayModelV8 {
  return {
    ...toV6PublicAiGatewayModel(model),
    ...(model.cursorModelId ? { cursorModelId: model.cursorModelId } : {}),
  };
}

/**
 * One serializer per supported version, each stamping its OWN version number.
 *
 * Serving `AI_GATEWAY_MODEL_CATALOG_VERSION` for every non-v1 request would
 * make retained-version negotiation a lie: once the constant is 6, a client
 * that negotiated 5 would receive `{ version: 6 }`, reject it, and fall back
 * to package-only models — the failure `catalog-version.ts` exists to prevent.
 * Because this is a mapped type over `AiGatewayModelCatalogVersion`, adding a
 * version to that union without adding a frozen serializer here is a compile
 * error.
 */
const SERIALIZE_BY_VERSION: {
  [V in AiGatewayModelCatalogVersion]: (
    models: AiGatewayModel[],
  ) => Extract<AiGatewayModelCatalogVersionedResponse, { version: V }>;
} = {
  // Versions 1-3 predate the local-harness-support field, so those clients
  // cannot safely decide whether a gated model is runnable. Keep such models
  // out of their frozen payloads rather than silently dropping the gate.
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
  // Version 8 opens `family` to any registry key; the family filter in
  // readActiveAiGatewayModelCatalog keeps unknown families away from v1-v7.
  8: (models) => ({ version: 8, models: models.map(toV7PublicAiGatewayModel) }),
  // v9 clients honor exact effort sets. Older serializers never expose the bit.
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

/**
 * `version` is required on purpose. A `version?: 2` overload plus a default
 * would hard-code the current version in a signature the compiler does not
 * actually check: TypeScript's overload/implementation compatibility rule is
 * loose enough that after a bump to 3 a no-arg call still type-checks as
 * returning `{ version: 2 }` while returning `{ version: 3 }`. Callers that
 * want "whatever is current" pass `AI_GATEWAY_MODEL_CATALOG_VERSION`
 * explicitly, which stays true across bumps.
 */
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
        // Preserve pre-v9 gateway-only availability. A v9+ minimum is a
        // client capability gate even without a package/native harness pin.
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
