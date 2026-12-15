import { z } from 'zod';
import {
  MODEL_GATEWAY_MAX_BASE_URL_LENGTH,
  MODEL_GATEWAY_MAX_DISPLAY_NAME_LENGTH,
  MODEL_GATEWAY_MAX_GATEWAYS,
  MODEL_GATEWAY_MAX_ID_LENGTH,
  MODEL_GATEWAY_MAX_LABEL_LENGTH,
  MODEL_GATEWAY_MAX_MODELS,
  normalizeModelGatewayBaseUrl,
} from '../canopy-server';
import { AI_GATEWAY_THINKING_LEVELS } from '../ai-gateway-models';
import { AI_GATEWAY_KINDS } from './presets';

export const gatewayDisplayNameSchema = z
  .string()
  .trim()
  .max(MODEL_GATEWAY_MAX_DISPLAY_NAME_LENGTH)
  .transform((value) => value || null)
  .nullable();
export const gatewayBaseUrlSchema = z
  .string()
  .max(MODEL_GATEWAY_MAX_BASE_URL_LENGTH)
  .transform((value, context) => {
    const normalized = normalizeModelGatewayBaseUrl(value);
    if (normalized === null) {
      context.addIssue({
        code: 'custom',
        message: 'Enter a valid HTTPS gateway URL.',
      });
      return z.NEVER;
    }
    return normalized;
  });
/** A preset a saved gateway names because its URL can't identify it. */
export const gatewayKindSchema = z.enum(AI_GATEWAY_KINDS);
export const gatewayModelSchema = z.strictObject({
  id: z.string().min(1).max(MODEL_GATEWAY_MAX_ID_LENGTH),
  gatewayId: z.string().min(1).max(MODEL_GATEWAY_MAX_ID_LENGTH),
  label: z.string().min(1).max(MODEL_GATEWAY_MAX_LABEL_LENGTH),
  harness: z.enum(['claude', 'codex']),
  contextWindow: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  supportedThinkingLevels: z
    .array(z.enum(AI_GATEWAY_THINKING_LEVELS))
    .refine((levels) => new Set(levels).size === levels.length)
    .transform((levels) =>
      AI_GATEWAY_THINKING_LEVELS.filter((level) => levels.includes(level)),
    ),
  toolSchemaProfile: z.enum(['standard', 'flat']),
});
export const gatewayModelsSchema = z
  .array(gatewayModelSchema)
  .max(MODEL_GATEWAY_MAX_MODELS)
  .refine(
    (models) => new Set(models.map((model) => model.id)).size === models.length,
    'Gateway model IDs must be unique.',
  )
  .refine(
    (models) =>
      new Set(models.map((model) => model.label.toLowerCase())).size ===
      models.length,
    'Gateway model names must be unique.',
  );

export const personalAiGatewayConfigSchema = z.strictObject({
  organizationId: z.uuid(),
  displayName: gatewayDisplayNameSchema,
  baseUrl: gatewayBaseUrlSchema.nullable(),
  models: gatewayModelsSchema,
  enabled: z.boolean(),
  onlyThisGateway: z.boolean(),
  promptCachePassthrough: z.boolean(),
  /** Compare this revision when replacing the model list. */
  revision: z.string().max(128),
});
export type PersonalAiGatewayConfig = z.output<
  typeof personalAiGatewayConfigSchema
>;
/**
 * Whether cloud chats use the Personal gateway. Responses carry it beside
 * `gateway`, never inside it: shipped desktops parse `gateway` strictly. An
 * older server omits it, which means on.
 */
export const personalAiGatewayUseInCloudChatsSchema = z
  .boolean()
  .optional()
  .transform((value) => value ?? true);
/**
 * The Personal gateway's saved kind. Carried beside `gateway`, never inside
 * it, for the same reason as `useInCloudChats`; absent means none.
 */
export const personalAiGatewayKindSchema = gatewayKindSchema
  .nullable()
  .optional()
  // A kind this client doesn't know reads as none rather than failing the read.
  .catch(null)
  .transform((value) => value ?? null);
export const personalAiGatewayUpdateSchema = z.strictObject({
  expectedOrganizationId: z.uuid(),
  expectedRevision: z.string().max(128),
  displayName: gatewayDisplayNameSchema.optional(),
  baseUrl: gatewayBaseUrlSchema.nullable().optional(),
  /**
   * The preset a custom URL belongs to. Omitted keeps the stored kind unless
   * `baseUrl` changes, which clears it.
   */
  kind: gatewayKindSchema.nullable().optional(),
  models: gatewayModelsSchema.optional(),
  enabled: z.boolean().optional(),
  onlyThisGateway: z.boolean().optional(),
  promptCachePassthrough: z.boolean().optional(),
  /** Whether cloud chats use this gateway. Only-mode keeps it on. */
  useInCloudChats: z.boolean().optional(),
});
export type PersonalAiGatewayUpdate = z.output<
  typeof personalAiGatewayUpdateSchema
>;
/**
 * One of an owner's AI gateways (CAN-10011). `gatewayId` is stable for the
 * gateway's life; it is not the upstream model ID models call `gatewayId`.
 * Loose, so a newer server can add fields.
 */
export const aiGatewayEntrySchema = z.looseObject({
  gatewayId: z.uuid(),
  displayName: gatewayDisplayNameSchema,
  baseUrl: gatewayBaseUrlSchema,
  kind: personalAiGatewayKindSchema,
  models: gatewayModelsSchema,
  /** Switched on. An organization's gateway also needs Offer to members. */
  enabled: z.boolean(),
  /** The first gateway: what older clients and cloud chats see. */
  isDefault: z.boolean(),
  /** Compare this revision when updating or removing this gateway. */
  revision: z.string().max(128),
});
export type AiGatewayEntry = z.output<typeof aiGatewayEntrySchema>;

/**
 * An owner's gateways, the default first, with the owner-level switches they
 * share. `revision` covers the list: adding, removing or reordering a
 * gateway, making one the default, and the owner-level switches.
 */
export const aiGatewayListSchema = z.looseObject({
  organizationId: z.uuid(),
  gateways: z.array(aiGatewayEntrySchema).max(MODEL_GATEWAY_MAX_GATEWAYS),
  revision: z.string().max(128),
  onlyThisGateway: z.boolean(),
  promptCachePassthrough: z.boolean(),
  /** Personal only: whether cloud chats use the default gateway. */
  useInCloudChats: z.boolean().optional(),
  /** Organization only: Offer to members. */
  offeredToMembers: z.boolean().optional(),
  /** Whether this person may add a gateway beside an existing one yet. */
  canAddGateway: z.boolean(),
});
export type AiGatewayList = z.output<typeof aiGatewayListSchema>;

/** Fields a new gateway takes; owner-level switches stay on the owner. */
export const aiGatewayCreateFields = {
  displayName: gatewayDisplayNameSchema.optional(),
  baseUrl: gatewayBaseUrlSchema,
  kind: gatewayKindSchema.nullable().optional(),
  models: gatewayModelsSchema,
  enabled: z.boolean().optional(),
};
/** Fields an update may change on one gateway. */
export const aiGatewayPatchFields = {
  displayName: gatewayDisplayNameSchema.optional(),
  baseUrl: gatewayBaseUrlSchema.optional(),
  /** Omitted keeps the stored kind unless `baseUrl` changes, which clears it. */
  kind: gatewayKindSchema.nullable().optional(),
  models: gatewayModelsSchema.optional(),
  enabled: z.boolean().optional(),
};
/** The Personal gateway list operations' scope precondition. */
export const personalAiGatewayScopeField = {
  expectedOrganizationId: z.uuid(),
};
export const aiGatewayIdField = { gatewayId: z.uuid() };
/** The list revision a create or make-default was decided against. */
export const aiGatewayListRevisionField = {
  expectedListRevision: z.string().max(128),
};
/** The gateway revision an update or remove was decided against. */
export const aiGatewayRevisionField = {
  expectedRevision: z.string().max(128),
};

export const aiGatewayConnectSchema = z.strictObject({
  baseUrl: z.string().max(MODEL_GATEWAY_MAX_BASE_URL_LENGTH),
  /** The preset chosen in setup; a custom Bob URL needs it to be probed. */
  kind: gatewayKindSchema.optional(),
  apiKey: z.string().trim().min(1).max(16384).optional(),
  /**
   * The gateway in the owner's list the key belongs to (CAN-10012). Omitted
   * means the default gateway. A host that keeps keys on the device stores
   * the key in this gateway's own slot, so two gateways at one URL keep
   * separate keys. Sent only to a server that announces gateway lists.
   */
  gatewayId: z.uuid().optional(),
  /**
   * `false` probes and lists models without keeping the key, for a gateway
   * the list doesn't hold yet; the key is kept once it is created.
   */
  saveKey: z.boolean().optional(),
});
export const gatewayScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('personal'),
    expectedOrganizationId: z.uuid(),
  }),
  z.strictObject({ kind: z.literal('organization'), organizationId: z.uuid() }),
]);
export type AiGatewayScope = z.output<typeof gatewayScopeSchema>;
export {
  parseGatewayModelList,
  suggestGatewayModel,
  gatewayHostname,
} from './discovery';

/** Backend route contracts are available before the frontend mounts these pages. */
export const aiGatewaySettingsRouteSchema = z.union([
  z.strictObject({
    scope: z.literal('account'),
    page: z.literal('ai-gateway'),
  }),
  z.strictObject({
    scope: z.literal('organization'),
    organizationId: z.uuid(),
    page: z.literal('settings'),
    subtab: z.literal('ai-gateway'),
  }),
]);
export const aiGatewaySettingsPageDataInputSchema = z.strictObject({
  route: aiGatewaySettingsRouteSchema,
});

export const gatewayAuthorizationSchema = z.strictObject({
  scope: gatewayScopeSchema,
  intent: z.enum(['read', 'connect', 'update']),
});
