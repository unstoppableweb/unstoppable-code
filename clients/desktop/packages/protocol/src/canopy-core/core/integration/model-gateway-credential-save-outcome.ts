import { z } from 'zod';
import { CORE_INTEGRATION_CREDENTIAL_VALIDATION_ERROR_KINDS } from './operations';

/*
 * The typed internal outcome of `core.integration.modelGatewayCredential.save`
 * (CAN-8794): schemas and code literals only. The operation is not registered;
 * the desktop maps its gateway key save onto this outcome, and every legacy
 * caller keeps its value or rejection.
 */

const GatewayOrganizationIdSchema = z
  .string()
  .min(1)
  .max(512)
  .describe('Stable opaque identifier.');

/**
 * The input a typed outcome covers. Like the gateway validate kind, it has no
 * key minimum and no https pattern: the account policy check runs first, and
 * a blank key clears. Input outside it, unknown fields included, keeps the
 * legacy path untyped.
 */
export const ModelGatewayCredentialSaveParamsSchema = z.strictObject({
  organizationId: GatewayOrganizationIdSchema,
  baseUrl: z.string().max(2048),
  apiKey: z
    .string()
    .max(16384)
    .meta({ writeOnly: true })
    .describe('Secret input; never echoed, logged or returned.'),
});

/**
 * Saved, cleared or not saved, with the gateway verdict of
 * `core.integration.credential.validate` narrowed to the gateway's fields. A
 * clear runs no probe; a key that isn't saved leaves the stored key and its
 * URL as they were.
 */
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

/**
 * Its own namespace, so the same refusal has another code than on validate's
 * `core.integration.credential.*`.
 */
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
