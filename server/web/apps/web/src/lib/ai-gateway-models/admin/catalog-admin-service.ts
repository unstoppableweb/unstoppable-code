import { invalidateAiGatewayModelCatalog } from '../catalog-service';
import { invalidateStrictToolSchemaGatewayIds } from '../strict-tool-schemas';
import type {
  AiGatewayHarness,
  AiGatewayModelFamily,
  AiGatewayThinkingLevel,
  AiGatewayToolSchemaProfile,
} from '@canopy/protocol/ai-gateway-models';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import type {
  AiGatewayHarness as PrismaAiGatewayHarness,
  AiGatewayThinkingLevel as PrismaAiGatewayThinkingLevel,
  AiGatewayToolSchemaProfile as PrismaAiGatewayToolSchemaProfile,
  Prisma,
} from '../../../../generated/client';
import {
  AI_GATEWAY_PUBLIC_SELECT,
  toPublicAiGatewayModel,
} from '../catalog-service';
import { AiGatewayCatalogAdminError } from './errors';
import type {
  CreateAiGatewayModelBody,
  UpdateAiGatewayModelBody,
} from './schemas';

const logger = loggerFor('ai-gateway-model-catalog-admin');
const ADMIN_SELECT = {
  ...AI_GATEWAY_PUBLIC_SELECT,
  providerModelId: true,
  minimumClientCatalogVersion: true,
  strictToolSchemas: true,
  active: true,
  sortOrder: true,
  revision: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.AiGatewayModelSelect;
type AdminRow = Prisma.AiGatewayModelGetPayload<{
  select: typeof ADMIN_SELECT;
}>;

export interface AdminAiGatewayModelView {
  id: string;
  gatewayId: string;
  cursorModelId: string | null;
  /**
   * Server-only: the provider's own id for this row's `byok/` twin. Admin
   * views carry it; the public catalog serializers never do.
   */
  providerModelId: string | null;
  label: string;
  family: AiGatewayModelFamily;
  familyLabel: string;
  /**
   * `null` for a cleared/unset description, so an admin GET → edit → PATCH
   * round-trip reflects the stored state instead of collapsing "cleared" and
   * "leave unchanged" into the same absent key.
   */
  description: string | null;
  recommendedHarness: AiGatewayHarness;
  contextWindow: number;
  supportsPromptCaching: boolean;
  supportsImages: boolean;
  requiresLocalHarnessSupport: boolean;
  minimumClientCatalogVersion: number;
  showMoreOnly: boolean;
  supportedThinkingLevels: AiGatewayThinkingLevel[];
  toolSchemaProfile: AiGatewayToolSchemaProfile;
  /**
   * Server-only proxy routing flag. Admin views carry it; the public catalog
   * serializers never do, because shipped desktop parsers reject unknown
   * shapes.
   */
  strictToolSchemas: boolean;
  active: boolean;
  sortOrder: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

function toAdminView(row: AdminRow): AdminAiGatewayModelView {
  return {
    ...toPublicAiGatewayModel(row),
    supportsImages: row.supportsImages,
    description: row.description,
    cursorModelId: row.cursorModelId ?? null,
    providerModelId: row.providerModelId ?? null,
    minimumClientCatalogVersion: row.minimumClientCatalogVersion,
    strictToolSchemas: row.strictToolSchemas,
    active: row.active,
    sortOrder: row.sortOrder,
    revision: row.revision,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const PRISMA_HARNESS_BY_PUBLIC: Record<
  AiGatewayHarness,
  PrismaAiGatewayHarness
> = {
  claude: 'CLAUDE',
  codex: 'CODEX',
};

async function requireActiveFamily(
  family: AiGatewayModelFamily,
): Promise<void> {
  const row = await prisma.aiGatewayModelFamily.findUnique({
    where: { key: family },
    select: { active: true },
  });
  if (!row?.active) {
    throw new AiGatewayCatalogAdminError(
      400,
      `AI Gateway model family "${family}" does not exist or is inactive`,
    );
  }
}
const PRISMA_THINKING_LEVEL_BY_PUBLIC: Record<
  AiGatewayThinkingLevel,
  PrismaAiGatewayThinkingLevel
> = {
  off: 'OFF',
  low: 'LOW',
  medium: 'MEDIUM',
  high: 'HIGH',
  xhigh: 'XHIGH',
  max: 'MAX',
  ultra: 'ULTRA',
};
const PRISMA_TOOL_SCHEMA_PROFILE_BY_PUBLIC: Record<
  AiGatewayToolSchemaProfile,
  PrismaAiGatewayToolSchemaProfile
> = {
  standard: 'STANDARD',
  flat: 'FLAT',
};

function writeData(
  input: UpdateAiGatewayModelBody,
): Prisma.AiGatewayModelUncheckedUpdateManyInput {
  return {
    ...(input.gatewayId !== undefined ? { gatewayId: input.gatewayId } : {}),
    ...(input.cursorModelId !== undefined
      ? { cursorModelId: input.cursorModelId }
      : {}),
    ...(input.providerModelId !== undefined
      ? { providerModelId: input.providerModelId }
      : {}),
    ...(input.label !== undefined ? { label: input.label } : {}),
    ...(input.family !== undefined ? { family: input.family } : {}),
    ...(input.description !== undefined
      ? { description: input.description }
      : {}),
    ...(input.recommendedHarness !== undefined
      ? {
          recommendedHarness:
            PRISMA_HARNESS_BY_PUBLIC[input.recommendedHarness],
        }
      : {}),
    ...(input.contextWindow !== undefined
      ? { contextWindow: input.contextWindow }
      : {}),
    ...(input.supportsImages !== undefined
      ? { supportsImages: input.supportsImages }
      : {}),
    ...(input.supportsPromptCaching !== undefined
      ? { supportsPromptCaching: input.supportsPromptCaching }
      : {}),
    ...(input.requiresLocalHarnessSupport !== undefined
      ? { requiresLocalHarnessSupport: input.requiresLocalHarnessSupport }
      : {}),
    ...(input.minimumClientCatalogVersion !== undefined
      ? { minimumClientCatalogVersion: input.minimumClientCatalogVersion }
      : {}),
    ...(input.showMoreOnly !== undefined
      ? { showMoreOnly: input.showMoreOnly }
      : {}),
    ...(input.supportedThinkingLevels !== undefined
      ? {
          supportedThinkingLevels: input.supportedThinkingLevels.map(
            (level) => PRISMA_THINKING_LEVEL_BY_PUBLIC[level],
          ),
        }
      : {}),
    ...(input.toolSchemaProfile !== undefined
      ? {
          toolSchemaProfile:
            PRISMA_TOOL_SCHEMA_PROFILE_BY_PUBLIC[input.toolSchemaProfile],
        }
      : {}),
    ...(input.strictToolSchemas !== undefined
      ? { strictToolSchemas: input.strictToolSchemas }
      : {}),
    ...(input.active !== undefined ? { active: input.active } : {}),
    ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
  };
}

function createData(
  input: CreateAiGatewayModelBody,
): Prisma.AiGatewayModelUncheckedCreateInput {
  return {
    clientModelId: input.id,
    gatewayId: input.gatewayId,
    ...(input.cursorModelId ? { cursorModelId: input.cursorModelId } : {}),
    ...(input.providerModelId
      ? { providerModelId: input.providerModelId }
      : {}),
    label: input.label,
    family: input.family,
    ...(input.description ? { description: input.description } : {}),
    recommendedHarness: PRISMA_HARNESS_BY_PUBLIC[input.recommendedHarness],
    contextWindow: input.contextWindow,
    supportsPromptCaching: input.supportsPromptCaching,
    supportsImages: input.supportsImages,
    requiresLocalHarnessSupport: input.requiresLocalHarnessSupport,
    minimumClientCatalogVersion: input.minimumClientCatalogVersion,
    showMoreOnly: input.showMoreOnly,
    supportedThinkingLevels: input.supportedThinkingLevels.map(
      (level) => PRISMA_THINKING_LEVEL_BY_PUBLIC[level],
    ),
    toolSchemaProfile:
      PRISMA_TOOL_SCHEMA_PROFILE_BY_PUBLIC[input.toolSchemaProfile],
    strictToolSchemas: input.strictToolSchemas,
    active: input.active,
    sortOrder: input.sortOrder,
  };
}

function hasPrismaErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

function isUniqueConstraintError(error: unknown): boolean {
  return hasPrismaErrorCode(error, 'P2002');
}

function familyForeignKeyError(
  error: unknown,
): AiGatewayCatalogAdminError | undefined {
  return hasPrismaErrorCode(error, 'P2003')
    ? new AiGatewayCatalogAdminError(
        400,
        'AI Gateway model family does not exist',
      )
    : undefined;
}

async function requireModel(clientModelId: string): Promise<AdminRow> {
  const row = await prisma.aiGatewayModel.findUnique({
    where: { clientModelId },
    select: ADMIN_SELECT,
  });
  if (!row) {
    throw new AiGatewayCatalogAdminError(404, 'AI Gateway model not found');
  }
  return row;
}

export async function listAiGatewayModelsForAdmin(
  includeInactive: boolean,
): Promise<AdminAiGatewayModelView[]> {
  const rows = await prisma.aiGatewayModel.findMany({
    where: includeInactive ? {} : { active: true },
    orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }, { clientModelId: 'asc' }],
    select: ADMIN_SELECT,
  });
  return rows.map(toAdminView);
}

export async function getAiGatewayModelForAdmin(
  clientModelId: string,
): Promise<AdminAiGatewayModelView> {
  return toAdminView(await requireModel(clientModelId));
}

export async function createAiGatewayModel(
  input: CreateAiGatewayModelBody,
  actorId: number,
): Promise<AdminAiGatewayModelView> {
  await requireActiveFamily(input.family);
  try {
    const row = await prisma.aiGatewayModel.create({
      data: createData(input),
      select: ADMIN_SELECT,
    });
    invalidateAiGatewayModelCatalog();
    invalidateStrictToolSchemaGatewayIds();
    logger.info('Admin created AI Gateway model', {
      actorId,
      action: 'create',
      modelId: row.clientModelId,
      gatewayId: row.gatewayId,
      revision: row.revision,
    });
    return toAdminView(row);
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new AiGatewayCatalogAdminError(
        409,
        'An AI Gateway model with this ID or gateway ID already exists',
      );
    }
    throw familyForeignKeyError(error) ?? error;
  }
}

async function mutateWithRevision(
  clientModelId: string,
  expectedRevision: number,
  data: Prisma.AiGatewayModelUncheckedUpdateManyInput,
  actorId: number,
  action: 'update' | 'deactivate',
): Promise<AdminAiGatewayModelView> {
  try {
    const [result, row] = await prisma.$transaction([
      prisma.aiGatewayModel.updateMany({
        where: { clientModelId, revision: expectedRevision },
        data: { ...data, revision: { increment: 1 } },
      }),
      prisma.aiGatewayModel.findUnique({
        where: { clientModelId },
        select: ADMIN_SELECT,
      }),
    ]);
    if (result.count === 0) {
      if (!row) {
        throw new AiGatewayCatalogAdminError(404, 'AI Gateway model not found');
      }
      throw new AiGatewayCatalogAdminError(
        412,
        `Revision mismatch; current revision is ${row.revision}`,
      );
    }
    if (!row) {
      throw new AiGatewayCatalogAdminError(404, 'AI Gateway model not found');
    }
    invalidateAiGatewayModelCatalog();
    invalidateStrictToolSchemaGatewayIds();
    logger.info(`Admin ${action}d AI Gateway model`, {
      actorId,
      action,
      modelId: row.clientModelId,
      gatewayId: row.gatewayId,
      revision: row.revision,
    });
    return toAdminView(row);
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new AiGatewayCatalogAdminError(
        409,
        'An AI Gateway model with this gateway ID already exists',
      );
    }
    throw familyForeignKeyError(error) ?? error;
  }
}

export async function updateAiGatewayModel(
  clientModelId: string,
  expectedRevision: number,
  patch: UpdateAiGatewayModelBody,
  actorId: number,
): Promise<AdminAiGatewayModelView> {
  if (patch.family !== undefined) await requireActiveFamily(patch.family);
  return mutateWithRevision(
    clientModelId,
    expectedRevision,
    writeData(patch),
    actorId,
    'update',
  );
}

export function deactivateAiGatewayModel(
  clientModelId: string,
  expectedRevision: number,
  actorId: number,
): Promise<AdminAiGatewayModelView> {
  return mutateWithRevision(
    clientModelId,
    expectedRevision,
    { active: false },
    actorId,
    'deactivate',
  );
}
