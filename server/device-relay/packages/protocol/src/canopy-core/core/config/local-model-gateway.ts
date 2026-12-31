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
} from '../../../model-gateway';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CANOPY_NOT_ADMITTED_CODE } from '../../errors';
import { inherentOperationErrorSchema } from '../shared';

export const localGatewayConfigSchema = z.object({
  displayName: gatewayDisplayNameSchema,
  baseUrl: gatewayBaseUrlSchema.nullable(),
  models: gatewayModelsSchema,
  enabled: z.boolean(),
  onlyThisGateway: z.boolean(),
  promptCachePassthrough: z.boolean(),
  kind: gatewayKindSchema.optional().catch(undefined),
});
export type StoredLocalGatewayConfig = z.output<
  typeof localGatewayConfigSchema
>;

export const localGatewayReadSchema = z.object({
  version: z.literal(1),
  organizationId: z.string().trim().toLowerCase().pipe(z.uuid()),
  config: localGatewayConfigSchema.optional(),
  keptAccountGateway: z.record(z.string(), z.string()).optional(),
});
export type LocalGatewayRead = z.output<typeof localGatewayReadSchema>;

export const LOCAL_MODEL_GATEWAY_READ = 'core.config.localModelGateway.read';
export const LOCAL_MODEL_GATEWAY_OPERATIONS = [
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

const endpoint = z
  .string()
  .min(1)
  .max(MODEL_GATEWAY_MAX_BASE_URL_LENGTH)
  .refine((value) => normalizeModelGatewayBaseUrl(value) === value);
const displayName = z
  .string()
  .max(MODEL_GATEWAY_MAX_DISPLAY_NAME_LENGTH)
  .nullable();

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

export const CORE_CONFIG_LOCAL_MODEL_GATEWAY_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.config.localModelGateway.migrationChoice': defineCanopyQuery({
      ...read,
      params: choiceParams,
      result: choiceResult,
    }),
  });
