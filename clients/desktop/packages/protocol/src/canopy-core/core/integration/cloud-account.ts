import {
  CLOUD_ACCOUNT_CUSTODY_UNAVAILABLE_REASONS,
  CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
} from './cloud-account-custody';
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
import {
  DESKTOP_SIGN_IN_OPTIONS_VERSION,
  DESKTOP_SIGN_IN_PROVIDER_IDS,
} from '../../../canopy-server/desktop-sign-in';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import {
  CORE_CLOUD_ACCOUNT_SIGN_IN_STEP_ERROR_CODES,
  CoreCloudAccountSignInStepParamsSchema,
  CoreCloudAccountSignInStepResultSchema,
} from './cloud-account-sign-in-step';

export const CLOUD_ACCOUNT_INTEGRATION_ID = 'cloud-account';

export const CLOUD_ACCOUNT_KINDS = [
  'guest',
  'apiKey',
  'oauth',
  'none',
] as const;

export const CloudAccountSummarySchema = z.strictObject({
  connected: z.boolean(),
  kind: z.enum(CLOUD_ACCOUNT_KINDS),
});

const OpaqueIdSchema = z.string().min(1).max(512);

const CloudAccountOrganizationSchema = z.strictObject({
  organizationId: OpaqueIdSchema,
  name: z.string().max(256),
  role: z.enum(['OWNER', 'ADMIN', 'MEMBER']).nullable(),
});

export const CloudAccountStatusSchema = z.strictObject({
  kind: z.enum(CLOUD_ACCOUNT_KINDS),
  read: z.enum(['ok', 'unavailable', 'error']),
  storage: z.strictObject({
    state: z.enum(['secure', 'unknown', 'unavailable', 'locked']),
    writeAvailable: z.boolean(),
  }),
  sessionExpired: z.boolean(),
  accountId: OpaqueIdSchema.nullable(),
  personalOrganizationId: OpaqueIdSchema.nullable(),
  organizations: z.array(CloudAccountOrganizationSchema).max(500),
  capabilities: z.array(z.string().min(1).max(128)).max(256),
});

export type CloudAccountSummary = z.output<typeof CloudAccountSummarySchema>;
export type CloudAccountStatus = z.output<typeof CloudAccountStatusSchema>;

export const CLOUD_ACCOUNT_SIGN_IN_GRANT =
  'core.integration.cloudAccount.signIn' as const;

export const CLOUD_ACCOUNT_SIGN_IN_METHODS = ['browser'] as const;

export const CoreCloudAccountSignInStartParamsSchema = z.strictObject({
  method: z.enum(CLOUD_ACCOUNT_SIGN_IN_METHODS),
  replace: z.boolean().optional(),
});
export const CoreCloudAccountSignInStartResultSchema = z.strictObject({
  attemptId: OpaqueIdSchema,
  url: z.string().min(1).max(8192),
  expiresAt: z.iso.datetime({ offset: true }),
});

export const CoreCloudAccountSignInCompleteParamsSchema = z.strictObject({
  attemptId: OpaqueIdSchema,
  callbackUrl: z.string().min(1).max(8192).meta({ writeOnly: true }),
});
export const CoreCloudAccountSignInCompleteResultSchema = z.strictObject({
  account: CloudAccountSummarySchema,
  guestDataMerged: z.boolean().optional(),
});

export const CoreCloudAccountSignInCancelParamsSchema = z.strictObject({
  attemptId: OpaqueIdSchema,
});
export const CoreCloudAccountSignInCancelResultSchema = z.strictObject({
  status: z.literal('ended'),
});

export const CoreCloudAccountConnectWithKeyParamsSchema = z.strictObject({
  apiKey: z.string().min(1).max(4096).meta({ writeOnly: true }),
  replace: z.boolean().optional(),
});
export const CoreCloudAccountConnectWithKeyResultSchema = z.strictObject({
  account: CloudAccountSummarySchema,
});

export const CoreCloudAccountDisconnectParamsSchema = z.strictObject({
  expectedCredentialGeneration: z.number().int().nonnegative().optional(),
});
export const CoreCloudAccountDisconnectResultSchema = z.strictObject({
  account: CloudAccountSummarySchema,
});

export const CoreCloudAccountResetUnreadableParamsSchema = z.strictObject({});
export const CoreCloudAccountResetUnreadableResultSchema = z.strictObject({
  status: z.enum(['reset', 'notNeeded']),
  account: CloudAccountSummarySchema,
  backupFileName: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^/\\]+$/)
    .optional(),
});

export const CORE_CLOUD_ACCOUNT_SIGN_IN_START_ERROR_CODES = [
  'core.integration.cloudAccount.accountHeld',
  'core.integration.cloudAccount.guestProtected',
  'core.integration.cloudAccount.localOnly',
  'core.integration.cloudAccount.storageUnavailable',
] as const;

export const CORE_CLOUD_ACCOUNT_SIGN_IN_COMPLETE_ERROR_CODES = [
  'core.integration.cloudAccount.signInTimedOut',
  'core.integration.cloudAccount.callbackRejected',
  'core.integration.cloudAccount.providerDenied',
  'core.integration.cloudAccount.exchangeFailed',
  'core.integration.cloudAccount.accountHeld',
  'core.integration.cloudAccount.guestProtected',
  'core.integration.cloudAccount.superseded',
  'core.integration.cloudAccount.localOnly',
  'core.integration.cloudAccount.storageUnavailable',
] as const;

export const CORE_CLOUD_ACCOUNT_CONNECT_WITH_KEY_ERROR_CODES = [
  'core.integration.cloudAccount.accountHeld',
  'core.integration.cloudAccount.keyRejected',
  'core.integration.cloudAccount.missingCapabilities',
  'core.integration.cloudAccount.providerUnreachable',
  'core.integration.cloudAccount.guestProtected',
  'core.integration.cloudAccount.superseded',
  'core.integration.cloudAccount.localOnly',
  'core.integration.cloudAccount.storageUnavailable',
] as const;

export const CORE_CLOUD_ACCOUNT_DISCONNECT_ERROR_CODES = [
  'core.integration.cloudAccount.localOnly',
  'core.integration.cloudAccount.storageUnavailable',
  'core.integration.cloudAccount.fenceRequired',
] as const;

export const CORE_CLOUD_ACCOUNT_RESET_UNREADABLE_ERROR_CODES = [
  'core.integration.cloudAccount.localOnly',
  'core.integration.cloudAccount.storageUnavailable',
] as const;

export type CoreCloudAccountConnectWithKeyParams = z.output<
  typeof CoreCloudAccountConnectWithKeyParamsSchema
>;
export type CoreCloudAccountSignInStartResult = z.output<
  typeof CoreCloudAccountSignInStartResultSchema
>;
export type CoreCloudAccountSignInCompleteResult = z.output<
  typeof CoreCloudAccountSignInCompleteResultSchema
>;
export type CoreCloudAccountResetUnreadableResult = z.output<
  typeof CoreCloudAccountResetUnreadableResultSchema
>;

const SIGN_IN_GRANTS = [
  'core.integration.write',
  CLOUD_ACCOUNT_SIGN_IN_GRANT,
] as const;

const CloudAccountUncodedErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.never().optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CORE_CLOUD_ACCOUNT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.integration.cloudAccount.signIn.start': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 2,
      placement: 'core-only',
      params: CoreCloudAccountSignInStartParamsSchema,
      result: CoreCloudAccountSignInStartResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CLOUD_ACCOUNT_SIGN_IN_START_ERROR_CODES,
      ),
      idempotency: 'none',
      requiredGrants: SIGN_IN_GRANTS,
    }),
    'core.integration.cloudAccount.signIn.complete': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreCloudAccountSignInCompleteParamsSchema,
      result: CoreCloudAccountSignInCompleteResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CLOUD_ACCOUNT_SIGN_IN_COMPLETE_ERROR_CODES,
      ),
      idempotency: 'none',
      requiredGrants: SIGN_IN_GRANTS,
    }),
    'core.integration.cloudAccount.signIn.cancel': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 2,
      placement: 'core-only',
      params: CoreCloudAccountSignInCancelParamsSchema,
      result: CoreCloudAccountSignInCancelResultSchema,
      error: CloudAccountUncodedErrorSchema,
      idempotency: 'inherent',
      requiredGrants: SIGN_IN_GRANTS,
    }),
    'core.integration.cloudAccount.connectWithKey': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreCloudAccountConnectWithKeyParamsSchema,
      result: CoreCloudAccountConnectWithKeyResultSchema,
      error: keyedOperationErrorSchema(
        CORE_CLOUD_ACCOUNT_CONNECT_WITH_KEY_ERROR_CODES,
      ),
      idempotency: 'keyed',
      requiredGrants: SIGN_IN_GRANTS,
    }),
    'core.integration.cloudAccount.disconnect': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreCloudAccountDisconnectParamsSchema,
      result: CoreCloudAccountDisconnectResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CLOUD_ACCOUNT_DISCONNECT_ERROR_CODES,
      ),
      idempotency: 'none',
      requiredGrants: SIGN_IN_GRANTS,
    }),
    'core.integration.cloudAccount.resetUnreadable': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreCloudAccountResetUnreadableParamsSchema,
      result: CoreCloudAccountResetUnreadableResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CLOUD_ACCOUNT_RESET_UNREADABLE_ERROR_CODES,
      ),
      idempotency: 'inherent',
      requiredGrants: [
        'core.integration.write',
        CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
      ],
    }),
    'core.integration.cloudAccount.signIn.step': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreCloudAccountSignInStepParamsSchema,
      result: CoreCloudAccountSignInStepResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CLOUD_ACCOUNT_SIGN_IN_STEP_ERROR_CODES,
      ),
      idempotency: 'none',
      requiredGrants: [
        'core.integration.write',
        CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
      ],
    }),
  });

export const CoreCloudAccountEndpointGetParamsSchema = z.strictObject({});
export const CoreCloudAccountEndpointGetResultSchema = z.strictObject({
  baseUrl: z.string().min(1).max(2048).nullable(),
});

export const CoreCloudAccountSignInMethodsGetParamsSchema = z.strictObject({});
export const CoreCloudAccountSignInMethodsGetResultSchema =
  z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('direct'),
      options: z.strictObject({
        version: z.literal(DESKTOP_SIGN_IN_OPTIONS_VERSION),
        providers: z
          .array(z.enum(DESKTOP_SIGN_IN_PROVIDER_IDS))
          .max(DESKTOP_SIGN_IN_PROVIDER_IDS.length),
        emailPassword: z.boolean(),
        signUpClosed: z.boolean(),
      }),
    }),
    z.strictObject({ kind: z.literal('legacy') }),
  ]);

export type CoreCloudAccountEndpointGetResult = z.output<
  typeof CoreCloudAccountEndpointGetResultSchema
>;
export type CoreCloudAccountSignInMethodsGetResult = z.output<
  typeof CoreCloudAccountSignInMethodsGetResultSchema
>;

const CloudAccountReadErrorSchema = CloudAccountUncodedErrorSchema;

export const CoreCloudAccountStatusGetParamsSchema = z.strictObject({});
export const CoreCloudAccountStatusGetResultSchema = z.strictObject({
  baseUrl: z.string().min(1).max(2048).nullable(),
  custody: z.strictObject({
    state: z.enum(['active', 'inactive', 'unavailable']),
    unavailableReason: z
      .enum(CLOUD_ACCOUNT_CUSTODY_UNAVAILABLE_REASONS)
      .optional(),
  }),
  kind: z.enum(CLOUD_ACCOUNT_KINDS),
  credentialGeneration: z.number().int().min(0).nullable(),
  sessionExpired: z.boolean(),
  credentialRefused: z.boolean(),
  accountId: OpaqueIdSchema.nullable(),
  email: z.string().max(512).nullable(),
  name: z.string().max(512).nullable(),
  personalOrganizationId: OpaqueIdSchema.nullable(),
  organizations: z.array(CloudAccountOrganizationSchema).max(500),
});

export type CoreCloudAccountStatusGetResult = z.output<
  typeof CoreCloudAccountStatusGetResultSchema
>;

export const CORE_CLOUD_ACCOUNT_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.integration.cloudAccount.endpoint.get': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreCloudAccountEndpointGetParamsSchema,
      result: CoreCloudAccountEndpointGetResultSchema,
      error: CloudAccountReadErrorSchema,
      idempotency: 'inherent',
      requiredGrants: ['core.integration.read'],
    }),
    'core.integration.cloudAccount.signInMethods.get': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreCloudAccountSignInMethodsGetParamsSchema,
      result: CoreCloudAccountSignInMethodsGetResultSchema,
      error: CloudAccountReadErrorSchema,
      idempotency: 'inherent',
      requiredGrants: ['core.integration.read'],
    }),
  },
);

export const CORE_CLOUD_ACCOUNT_SIGN_IN_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.integration.cloudAccount.status.get': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreCloudAccountStatusGetParamsSchema,
      result: CoreCloudAccountStatusGetResultSchema,
      error: CloudAccountReadErrorSchema,
      idempotency: 'inherent',
      requiredGrants: ['core.integration.read', CLOUD_ACCOUNT_SIGN_IN_GRANT],
    }),
  });
