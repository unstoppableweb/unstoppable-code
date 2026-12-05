import {
  gatewayDisplayNameSchema,
  gatewayKindSchema,
} from '@canopy/protocol/model-gateway';
import { parseAiGatewayKind } from '@canopy/protocol/model-gateway/presets';
import {
  AI_GATEWAY_MODEL_CATALOG_MAX_MODELS,
  AI_GATEWAY_THINKING_LEVELS,
  MODEL_GATEWAY_MAX_ID_LENGTH,
  MODEL_GATEWAY_MAX_LABEL_LENGTH,
  MODEL_GATEWAY_MAX_MODELS,
  normalizeModelGatewayBaseUrl,
  type ModelGatewayModel,
} from '@canopy/protocol';
import { z } from 'zod';
import type { OrganizationConfigDetail } from '@/lib/teams/types';
import {
  organizationIdSchema,
  organizationRoleWire,
  organizationRoleWireSchema,
  type OrganizationRoleWire,
} from './common';
import type { OrganizationRole } from '../../types';

const enforcedSyncScopeSchema = z.boolean().nullable().optional();

const enforcedSyncInputSchema = z.strictObject({
  transcripts: enforcedSyncScopeSchema,
  plans: enforcedSyncScopeSchema,
  metadata: enforcedSyncScopeSchema,
  summaries: enforcedSyncScopeSchema,
});

const modelGatewayModelSchema = z.strictObject({
  id: z.string().min(1).max(MODEL_GATEWAY_MAX_ID_LENGTH),
  gatewayId: z.string().min(1).max(MODEL_GATEWAY_MAX_ID_LENGTH),
  label: z.string().min(1).max(MODEL_GATEWAY_MAX_LABEL_LENGTH),
  harness: z.enum(['claude', 'codex']),
  contextWindow: z.number().int().positive(),
  supportedThinkingLevels: z.array(z.enum(AI_GATEWAY_THINKING_LEVELS)),
  toolSchemaProfile: z.enum(['standard', 'flat']),
});

const modelGatewayModelsSchema = z
  .array(modelGatewayModelSchema)
  .max(MODEL_GATEWAY_MAX_MODELS)
  .superRefine((models, context) => {
    const ids = new Set<string>();
    const labels = new Set<string>();
    models.forEach((model, index) => {
      if (ids.has(model.id)) {
        context.addIssue({
          code: 'custom',
          path: [index, 'id'],
          message: 'Gateway model ids must be unique.',
        });
      }
      if (labels.has(model.label.toLocaleLowerCase())) {
        context.addIssue({
          code: 'custom',
          path: [index, 'label'],
          message: 'Gateway model labels must be unique.',
        });
      }
      if (
        new Set(model.supportedThinkingLevels).size !==
        model.supportedThinkingLevels.length
      ) {
        context.addIssue({
          code: 'custom',
          path: [index, 'supportedThinkingLevels'],
          message: 'Gateway model thinking levels must be unique.',
        });
      }
      ids.add(model.id);
      labels.add(model.label.toLocaleLowerCase());
    });
  });

const modelPolicyIdsSchema = z
  .array(z.string().min(1).max(256))
  .max(AI_GATEWAY_MODEL_CATALOG_MAX_MODELS * 2);

const modelGatewayBaseUrlSchema = z
  .string()
  .refine((value) => normalizeModelGatewayBaseUrl(value) !== null, {
    message: 'Expected a normalized HTTPS model gateway URL.',
  })
  .nullable()
  .optional();

/** Closed MCP input matching every ordinary field accepted by the config PATCH. */
export const organizationSettingsUpdateInputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  usageStatsMinRole: organizationRoleWireSchema.optional(),
  allowExternalContainerSharing: z.boolean().optional(),
  /** Public links for shared artifacts this organization governs (CAN-8018). */
  allowPublicArtifactSharing: z.boolean().optional(),
  enforceMemberDataSharing: z.boolean().optional(),
  enforceMemberModelPolicy: z.boolean().optional(),
  blockedModelIds: modelPolicyIdsSchema.optional(),
  reviewedModelIds: modelPolicyIdsSchema.optional(),
  enforceMemberModelGateway: z.boolean().optional(),
  modelGatewayDisplayName: gatewayDisplayNameSchema.optional(),
  expectedModelGatewayRevision: z.string().max(128).optional(),
  modelGatewayBaseUrl: modelGatewayBaseUrlSchema,
  /** The preset a custom URL belongs to, such as a self-hosted IBM Bob. */
  modelGatewayKind: gatewayKindSchema.nullable().optional(),
  modelGatewayModels: modelGatewayModelsSchema.optional(),
  modelGatewayEnforced: z.boolean().optional(),
  modelGatewayPromptCachePassthrough: z.boolean().optional(),
  enforcedSync: enforcedSyncInputSchema.optional(),
});

const enforcedSyncOutputSchema = z.strictObject({
  transcripts: z.boolean().nullable(),
  plans: z.boolean().nullable(),
  metadata: z.boolean().nullable(),
  summaries: z.boolean().nullable(),
});

export const organizationSettingsUpdateOutputSchema = z.strictObject({
  usageStatsMinRole: organizationRoleWireSchema,
  allowExternalContainerSharing: z.boolean(),
  allowPublicArtifactSharing: z.boolean(),
  enforceMemberModelPolicy: z.boolean(),
  blockedModelIds: modelPolicyIdsSchema,
  reviewedModelIds: modelPolicyIdsSchema,
  enforceMemberModelGateway: z.boolean(),
  modelGatewayDisplayName: z.string().nullable(),
  modelGatewayRevision: z.string().optional(),
  modelGatewayBaseUrl: z.string().nullable(),
  modelGatewayKind: gatewayKindSchema.nullable(),
  modelGatewayModels: z.array(modelGatewayModelSchema),
  modelGatewayEnforced: z.boolean(),
  modelGatewayPromptCachePassthrough: z.boolean(),
  enforceMemberDataSharing: z.boolean(),
  enforcedSync: enforcedSyncOutputSchema,
});

export type OrganizationSettingsUpdateInput = z.infer<
  typeof organizationSettingsUpdateInputSchema
>;
export type OrganizationSettingsUpdateOutput = z.infer<
  typeof organizationSettingsUpdateOutputSchema
>;

const ROLE_FROM_WIRE = {
  owner: 'OWNER',
  admin: 'ADMIN',
  member: 'MEMBER',
} as const satisfies Record<OrganizationRoleWire, OrganizationRole>;

function canonicalModelGatewayModels(
  models: OrganizationSettingsUpdateInput['modelGatewayModels'],
): ModelGatewayModel[] | undefined {
  if (models === undefined) return undefined;
  return models.map((model) => ({
    ...model,
    supportedThinkingLevels: AI_GATEWAY_THINKING_LEVELS.filter((level) =>
      model.supportedThinkingLevels.includes(level),
    ),
  }));
}

function canonicalModelPolicyIds(
  values: string[] | undefined,
): string[] | undefined {
  return values === undefined ? undefined : [...new Set(values)];
}

function canonicalEnforcedSync(
  input: OrganizationSettingsUpdateInput['enforcedSync'],
  prohibitionAware: boolean,
):
  | {
      transcripts: boolean | null;
      plans: boolean | null;
      metadata: boolean | null;
      summaries: boolean | null;
    }
  | undefined {
  if (input === undefined) return undefined;
  const readScope = (value: boolean | null | undefined): boolean | null => {
    if (value === undefined || value === null) return null;
    return value === false && !prohibitionAware ? null : value;
  };
  return {
    transcripts: readScope(input.transcripts),
    plans: readScope(input.plans),
    metadata: readScope(input.metadata),
    summaries: readScope(input.summaries),
  };
}

/** Maps the lower-case MCP visibility role and route-normalized config fields. */
export function organizationSettingsServicePatch(
  input: OrganizationSettingsUpdateInput,
) {
  const prohibitionAware = input.enforceMemberDataSharing !== undefined;
  const modelGatewayBaseUrl =
    input.modelGatewayBaseUrl === undefined ||
    input.modelGatewayBaseUrl === null
      ? input.modelGatewayBaseUrl
      : normalizeModelGatewayBaseUrl(input.modelGatewayBaseUrl);

  return {
    usageStatsMinRole:
      input.usageStatsMinRole === undefined
        ? undefined
        : ROLE_FROM_WIRE[input.usageStatsMinRole],
    allowExternalContainerSharing: input.allowExternalContainerSharing,
    allowPublicArtifactSharing: input.allowPublicArtifactSharing,
    enforceMemberDataSharing: input.enforceMemberDataSharing,
    enforceMemberModelPolicy: input.enforceMemberModelPolicy,
    blockedModelIds: canonicalModelPolicyIds(input.blockedModelIds),
    reviewedModelIds: canonicalModelPolicyIds(input.reviewedModelIds),
    enforceMemberModelGateway: input.enforceMemberModelGateway,
    modelGatewayDisplayName: input.modelGatewayDisplayName,
    expectedModelGatewayRevision: input.expectedModelGatewayRevision,
    modelGatewayBaseUrl,
    modelGatewayKind: input.modelGatewayKind,
    modelGatewayModels: canonicalModelGatewayModels(input.modelGatewayModels),
    modelGatewayEnforced: input.modelGatewayEnforced,
    modelGatewayPromptCachePassthrough:
      input.modelGatewayPromptCachePassthrough,
    enforcedSync: canonicalEnforcedSync(input.enforcedSync, prohibitionAware),
    prohibitionAware,
  };
}

/** Projects only the cataloged config fields; D8 owner policy is never returned. */
export function organizationSettingsUpdateOutput(
  config: OrganizationConfigDetail,
): OrganizationSettingsUpdateOutput {
  return {
    usageStatsMinRole: organizationRoleWire(config.usageStatsMinRole),
    allowExternalContainerSharing: config.allowExternalContainerSharing,
    allowPublicArtifactSharing: config.allowPublicArtifactSharing ?? false,
    enforceMemberModelPolicy: config.enforceMemberModelPolicy,
    blockedModelIds: config.blockedModelIds,
    reviewedModelIds: config.reviewedModelIds,
    enforceMemberModelGateway: config.enforceMemberModelGateway,
    modelGatewayDisplayName: config.modelGatewayDisplayName ?? null,
    modelGatewayRevision: config.modelGatewayRevision,
    modelGatewayBaseUrl: config.modelGatewayBaseUrl,
    modelGatewayKind: parseAiGatewayKind(config.modelGatewayKind),
    modelGatewayModels: config.modelGatewayModels,
    modelGatewayEnforced: config.modelGatewayEnforced,
    modelGatewayPromptCachePassthrough:
      config.modelGatewayPromptCachePassthrough,
    enforceMemberDataSharing: config.enforceMemberDataSharing,
    enforcedSync: {
      transcripts: config.enforcedSync.transcripts,
      plans: config.enforcedSync.plans,
      metadata: config.enforcedSync.metadata,
      summaries: config.enforcedSync.summaries,
    },
  };
}
