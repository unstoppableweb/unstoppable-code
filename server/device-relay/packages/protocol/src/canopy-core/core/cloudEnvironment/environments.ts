import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import { STORED_SECRET_REF_PATTERN } from '../../worker/execution-secrets';

export const CLOUD_ENVIRONMENT_GRANTS = {
  read: 'core.cloudEnvironment.read',
  write: 'core.cloudEnvironment.write',
} as const;

export const CLOUD_ENVIRONMENT_VARIABLES_MAX = 256;
export const CLOUD_ENVIRONMENT_VALUE_MAX_LENGTH = 16_384;

export const CloudEnvironmentScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('user') }),
  z.strictObject({
    kind: z.literal('organization'),
    organizationId: z.uuid(),
  }),
  z.strictObject({ kind: z.literal('project'), projectId: z.uuid() }),
]);
export type CloudEnvironmentScope = z.output<
  typeof CloudEnvironmentScopeSchema
>;

export const CloudEnvironmentStoredSecretSchema = z.strictObject({
  kind: z.literal('stored-secret'),
  ref: z.string().regex(STORED_SECRET_REF_PATTERN),
});

export const CloudEnvironmentVariableNameSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/);

export const CloudEnvironmentVariableViewSchema = z.strictObject({
  key: CloudEnvironmentVariableNameSchema,
  secret: z.boolean(),
  value: z.union([
    z.string().max(CLOUD_ENVIRONMENT_VALUE_MAX_LENGTH),
    CloudEnvironmentStoredSecretSchema,
  ]),
});
export type CloudEnvironmentVariableView = z.output<
  typeof CloudEnvironmentVariableViewSchema
>;

export const CloudEnvironmentVariableInputSchema = z.strictObject({
  key: CloudEnvironmentVariableNameSchema,
  secret: z.boolean(),
  value: z.union([
    z
      .string()
      .max(CLOUD_ENVIRONMENT_VALUE_MAX_LENGTH)
      .refine((value) => !value.includes('\0'))
      .meta({ writeOnly: true }),
    CloudEnvironmentStoredSecretSchema,
  ]),
});

function uniqueKeys(
  variables: readonly { readonly key: string }[],
  ctx: z.RefinementCtx,
): void {
  const keys = new Set<string>();
  for (const variable of variables) {
    if (keys.has(variable.key))
      ctx.addIssue({
        code: 'custom',
        message: 'Each variable has a different name.',
      });
    keys.add(variable.key);
  }
}

export const CloudEnvironmentSchema = z.strictObject({
  scope: CloudEnvironmentScopeSchema,
  revision: z.number().int().min(0),
  variables: z
    .array(CloudEnvironmentVariableViewSchema)
    .max(CLOUD_ENVIRONMENT_VARIABLES_MAX)
    .superRefine(uniqueKeys),
  updatedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type CloudEnvironment = z.output<typeof CloudEnvironmentSchema>;

export const CloudEnvironmentGetParamsSchema = z.strictObject({
  scope: CloudEnvironmentScopeSchema,
});

export const CloudEnvironmentSaveParamsSchema = z.strictObject({
  scope: CloudEnvironmentScopeSchema,
  expectedRevision: z.number().int().min(0),
  variables: z
    .array(CloudEnvironmentVariableInputSchema)
    .max(CLOUD_ENVIRONMENT_VARIABLES_MAX)
    .superRefine(uniqueKeys),
});
export type CloudEnvironmentSaveParams = z.output<
  typeof CloudEnvironmentSaveParamsSchema
>;

export const CLOUD_ENVIRONMENT_ERROR_CODES = [
  'core.cloudEnvironment.scopeNotFound',
  'core.cloudEnvironment.forbidden',
  'core.cloudEnvironment.revisionConflict',
  'core.cloudEnvironment.unknownSecretRef',
  'core.cloudEnvironment.tooLarge',
  'core.cloudEnvironment.storageUnavailable',
] as const;

const CloudEnvironmentErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(CLOUD_ENVIRONMENT_ERROR_CODES).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CORE_CLOUD_ENVIRONMENT_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.cloudEnvironment.get': defineCanopyQuery({
      plane: 'core',
      domain: 'cloudEnvironment',
      version: 1,
      placement: 'core-only',
      params: CloudEnvironmentGetParamsSchema,
      result: CloudEnvironmentSchema,
      error: CloudEnvironmentErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [CLOUD_ENVIRONMENT_GRANTS.read],
    }),
  });

export const CORE_CLOUD_ENVIRONMENT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.cloudEnvironment.save': defineCanopyInstruction({
      plane: 'core',
      domain: 'cloudEnvironment',
      version: 1,
      placement: 'core-only',
      params: CloudEnvironmentSaveParamsSchema,
      result: CloudEnvironmentSchema,
      error: CloudEnvironmentErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [CLOUD_ENVIRONMENT_GRANTS.write],
    }),
  });
