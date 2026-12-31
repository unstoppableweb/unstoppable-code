import { z } from 'zod';
import {
  MODEL_GATEWAY_MAX_BASE_URL_LENGTH,
  MODEL_GATEWAY_MAX_DISPLAY_NAME_LENGTH,
  normalizeModelGatewayBaseUrl,
} from '../../../canopy-server';
import {
  gatewayBaseUrlSchema,
  gatewayDisplayNameSchema,
  gatewayModelsSchema,
  gatewayKindSchema,
  personalAiGatewayConfigSchema,
} from '../../../model-gateway';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CANOPY_NOT_ADMITTED_CODE } from '../../errors';
import { inherentOperationErrorSchema } from '../shared';

// Shared by the legacy atomic writer and the daemon's read-only projection.
// Keep field order and normalization stable for optimistic concurrency.
export const localGatewayConfigSchema = z.object({
  displayName: gatewayDisplayNameSchema,
  baseUrl: gatewayBaseUrlSchema.nullable(),
  models: gatewayModelsSchema,
  enabled: z.boolean(),
  onlyThisGateway: z.boolean(),
  promptCachePassthrough: z.boolean(),
  /**
   * The preset a custom URL belongs to. Stored only when set, so it joins the
   * revision only then and older files keep their revision.
   */
  // A kind this build doesn't know (written by a newer one) reads as none.
  kind: gatewayKindSchema.optional().catch(undefined),
});
export type StoredLocalGatewayConfig = z.output<
  typeof localGatewayConfigSchema
>;

// Strip credentials and notices at the disk boundary. Never relay the record
// or report a parse error containing its bytes. Main still owns atomic writes.
export const localGatewayReadSchema = z.object({
  version: z.literal(1),
  organizationId: z.string().trim().toLowerCase().pipe(z.uuid()),
  config: localGatewayConfigSchema.optional(),
  keptAccountGateway: z.record(z.string(), z.string()).optional(),
});
export type LocalGatewayRead = z.output<typeof localGatewayReadSchema>;

export const LOCAL_MODEL_GATEWAY_READ = 'core.config.localModelGateway.read';
export const LOCAL_MODEL_GATEWAY_OPERATIONS = [
  'core.config.localModelGateway.get',
  'core.config.localModelGateway.migrationChoice',
] as const;

const read = {
  plane: 'core',
  domain: 'config',
  version: 1,
  placement: 'core-only',
  idempotency: 'inherent',
  requiredGrants: [LOCAL_MODEL_GATEWAY_READ],
  error: inherentOperationErrorSchema([
    'core.config.localModelGateway.unavailable',
    CANOPY_NOT_ADMITTED_CODE,
  ]),
} as const;

// Keep the already-normalized URL intact across repeated wire validation.
const endpoint = z
  .string()
  .min(1)
  .max(MODEL_GATEWAY_MAX_BASE_URL_LENGTH)
  .refine((value) => normalizeModelGatewayBaseUrl(value) === value);
const displayName = z
  .string()
  .max(MODEL_GATEWAY_MAX_DISPLAY_NAME_LENGTH)
  .nullable();

// A host identity before the first durable device edit. A saved id always wins.
const getParams = z.strictObject({ provisionalOrganizationId: z.uuid() });
const getResult = z.strictObject({
  organizationId: z.uuid(),
  gateway: personalAiGatewayConfigSchema
    .extend({ baseUrl: endpoint.nullable(), displayName })
    .nullable(),
  gatewayKind: gatewayKindSchema.nullable(),
});

// The peer owns the isolated hosted settings session. Ask it for no hosted
// data until the device actually has an unsettled choice for this account.
const choiceParams = z.strictObject({
  accountId: z.string().min(1).max(512).nullable(),
  hosted: z
    .strictObject({
      baseUrl: endpoint,
      displayName,
      revision: z.string().min(1).max(128),
    })
    .nullable()
    .optional(),
});
const choiceResult = z.strictObject({
  needsHosted: z.boolean(),
  choice: z
    .strictObject({
      deviceBaseUrl: endpoint,
      deviceDisplayName: displayName,
      accountBaseUrl: endpoint,
      accountDisplayName: displayName,
      accountRevision: z.string().min(1).max(128),
    })
    .nullable(),
});

export type LocalGatewayChoiceParams = z.output<typeof choiceParams>;
export type LocalGatewayChoiceResult = z.output<typeof choiceResult>;
export type LocalGatewaySnapshot = z.output<typeof getResult>;

export const CORE_CONFIG_LOCAL_MODEL_GATEWAY_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.config.localModelGateway.get': defineCanopyQuery({
      ...read,
      params: getParams,
      result: getResult,
    }),
    'core.config.localModelGateway.migrationChoice': defineCanopyQuery({
      ...read,
      params: choiceParams,
      result: choiceResult,
    }),
  });
