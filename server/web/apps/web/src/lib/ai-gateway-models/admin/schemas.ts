import {
  AI_GATEWAY_CUSTOM_MODEL_FAMILY,
  AI_GATEWAY_MODEL_FAMILY_KEY_PATTERN,
  isCursorCatalogModelId,
  AI_GATEWAY_THINKING_LEVELS,
  type AiGatewayThinkingLevel,
} from '@canopy/protocol/ai-gateway-models';
import { z } from 'zod';
import {
  AI_GATEWAY_OPEN_FAMILY_CATALOG_VERSION,
  aiGatewayFamilyCatalogVersionViolation,
} from '../catalog-version';

const thinkingOrder = new Map<string, number>(
  AI_GATEWAY_THINKING_LEVELS.map((level, index) => [level, index]),
);
const clientModelId = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(
    /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/,
    'Must be a lowercase URL-safe model ID',
  );
const gatewayId = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(
    /^[a-z0-9-]+\/[^\s/][^\s]*$/,
    'Must use a non-empty provider/model form',
  );
const familyKey = z
  .string()
  .regex(
    AI_GATEWAY_MODEL_FAMILY_KEY_PATTERN,
    'Must be a lowercase family key of at most 64 letters, digits, or hyphens',
  )
  .refine((family) => family !== AI_GATEWAY_CUSTOM_MODEL_FAMILY, {
    message: 'Custom family rows belong to organization gateway policy',
  });
const minimumClientCatalogVersion = z
  .number()
  .int()
  .positive()
  .max(2_147_483_647);
const thinkingLevels = z
  .array(z.enum(AI_GATEWAY_THINKING_LEVELS))
  .superRefine((levels, context) => {
    const seen = new Set<AiGatewayThinkingLevel>();
    let previous = -1;
    for (const [index, level] of levels.entries()) {
      const order = thinkingOrder.get(level) ?? -1;
      if (seen.has(level)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index],
          message: 'Thinking levels must not contain duplicates',
        });
      }
      if (order <= previous) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index],
          message: 'Thinking levels must be in ascending effort order',
        });
      }
      seen.add(level);
      previous = order;
    }
  });

const mutableFields = {
  gatewayId,
  cursorModelId: z
    .string()
    .refine(isCursorCatalogModelId, 'Must be a Cursor base model ID')
    .nullable()
    .optional(),
  // The provider's own model id for a `byok/` twin; server-only.
  providerModelId: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .regex(/^[A-Za-z0-9._:-]+$/, 'Must be a provider model ID')
    .nullable()
    .optional(),
  label: z.string().trim().min(1).max(96),
  family: familyKey,
  // Nullable so a PATCH can clear a description back to NULL. Omitting the key
  // still means "leave unchanged"; an explicit null is the only way to erase.
  description: z
    .union([z.string().trim().min(1).max(256), z.null()])
    .optional(),
  recommendedHarness: z.enum(['claude', 'codex']),
  contextWindow: z.number().int().positive(),
  supportsPromptCaching: z.boolean(),
  supportsImages: z.boolean(),
  requiresLocalHarnessSupport: z.boolean(),
  minimumClientCatalogVersion,
  showMoreOnly: z.boolean(),
  supportedThinkingLevels: thinkingLevels,
  toolSchemaProfile: z.enum(['standard', 'flat']),
  strictToolSchemas: z.boolean(),
  active: z.boolean(),
  sortOrder: z.number().int(),
};

export const createAiGatewayModelBodySchema = z
  .object({
    id: clientModelId,
    ...mutableFields,
    supportsPromptCaching: mutableFields.supportsPromptCaching.default(false),
    supportsImages: mutableFields.supportsImages.default(false),
    requiresLocalHarnessSupport:
      mutableFields.requiresLocalHarnessSupport.default(false),
    minimumClientCatalogVersion:
      mutableFields.minimumClientCatalogVersion.default(1),
    showMoreOnly: mutableFields.showMoreOnly.default(false),
    supportedThinkingLevels: mutableFields.supportedThinkingLevels.default([]),
    toolSchemaProfile: mutableFields.toolSchemaProfile.default('standard'),
    strictToolSchemas: mutableFields.strictToolSchemas.default(false),
    active: mutableFields.active.default(true),
    sortOrder: mutableFields.sortOrder.default(0),
  })
  .strict();

export const updateAiGatewayModelBodySchema = z
  .object(mutableFields)
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be provided',
  });

export const aiGatewayClientModelIdSchema = clientModelId;

const mutableFamilyFields = {
  label: z.string().trim().min(1).max(96),
  sortOrder: z.number().int().min(-2_147_483_648).max(2_147_483_647),
  active: z.boolean(),
  minimumClientCatalogVersion,
};

export const createAiGatewayModelFamilyBodySchema = z
  .object({
    key: familyKey,
    ...mutableFamilyFields,
    sortOrder: mutableFamilyFields.sortOrder.default(0),
    active: mutableFamilyFields.active.default(true),
    minimumClientCatalogVersion:
      mutableFamilyFields.minimumClientCatalogVersion.default(
        AI_GATEWAY_OPEN_FAMILY_CATALOG_VERSION,
      ),
  })
  .strict()
  .superRefine((value, context) => {
    const violation = aiGatewayFamilyCatalogVersionViolation(
      value.key,
      value.minimumClientCatalogVersion,
    );
    if (violation) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['minimumClientCatalogVersion'],
        message: violation,
      });
    }
  });

export const updateAiGatewayModelFamilyBodySchema = z
  .object(mutableFamilyFields)
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be provided',
  });

export const aiGatewayModelFamilyKeySchema = familyKey;

export type CreateAiGatewayModelBody = z.infer<
  typeof createAiGatewayModelBodySchema
>;
export type UpdateAiGatewayModelBody = z.infer<
  typeof updateAiGatewayModelBodySchema
>;
export type CreateAiGatewayModelFamilyBody = z.infer<
  typeof createAiGatewayModelFamilyBodySchema
>;
export type UpdateAiGatewayModelFamilyBody = z.infer<
  typeof updateAiGatewayModelFamilyBodySchema
>;
