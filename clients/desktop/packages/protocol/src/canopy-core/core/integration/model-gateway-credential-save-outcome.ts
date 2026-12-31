import { z } from 'zod';
import { CORE_INTEGRATION_CREDENTIAL_VALIDATION_ERROR_KINDS } from './operations';

const GatewayOrganizationIdSchema = z
  .string()
  .min(1)
  .max(512)
  .describe('Stable opaque identifier.');

export const ModelGatewayCredentialSaveParamsSchema = z.strictObject({
  organizationId: GatewayOrganizationIdSchema,
  baseUrl: z.string().max(2048),
  apiKey: z
    .string()
    .max(16384)
    .meta({ writeOnly: true })
    .describe('Secret input; never echoed, logged or returned.'),
});

export const ModelGatewayCredentialSaveResultSchema = z.discriminatedUnion(
  'action',
  [
    z.strictObject({
      organizationId: GatewayOrganizationIdSchema,
      action: z.literal('saved'),
      validation: z.strictObject({ valid: z.literal(true) }),
    }),
    z.strictObject({
      organizationId: GatewayOrganizationIdSchema,
      action: z.literal('cleared'),
    }),
    z.strictObject({
      organizationId: GatewayOrganizationIdSchema,
      action: z.literal('notSaved'),
      validation: z.strictObject({
        valid: z.literal(false),
        errorKind: z.enum(CORE_INTEGRATION_CREDENTIAL_VALIDATION_ERROR_KINDS),
      }),
    }),
  ],
);

export const MODEL_GATEWAY_CREDENTIAL_SAVE_ERROR_CODES = [
  'core.integration.modelGatewayCredential.storageUnavailable',
  'core.integration.modelGatewayCredential.outsideAccountPolicy',
  'core.integration.modelGatewayCredential.accountChanged',
  'core.integration.modelGatewayCredential.writeFailed',
  'core.integration.modelGatewayCredential.cancelled',
] as const;

export type ModelGatewayCredentialSaveResult = z.output<
  typeof ModelGatewayCredentialSaveResultSchema
>;
export type ModelGatewayCredentialSaveCode =
  (typeof MODEL_GATEWAY_CREDENTIAL_SAVE_ERROR_CODES)[number];
