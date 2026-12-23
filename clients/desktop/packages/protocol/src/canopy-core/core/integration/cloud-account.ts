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

/** Fixed id of the cloud account connection on `core.integration.get`. */
export const CLOUD_ACCOUNT_INTEGRATION_ID = 'cloud-account';

/** How the account is connected; `none` when signed out. */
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

/**
 * `kind: 'cloud-account'` member of `core.integration.get`: the signed-in
 * account as clients may see it. Never a credential, a host path or a
 * secure-store backend name. Organizations are the membership snapshot in
 * the order the server sent it; no organization is chosen for the caller.
 */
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

/**
 * The daemon's own login (CAN-10811): `connectWithKey`, `disconnect` (its
 * sign-out) and `status.get`, for every same-user connection that is not a
 * window (the CLI, ordinary and proven peers). Mike accepted same-user trust
 * for provisioning and clearing the daemon's credential (q-43 B), for every
 * caller with daemon-controlled access (core-daemon q-73/q-75). Custody
 * reads, `provision`, `refresh`, `resetUnreadable` and `signIn.step` stay
 * with the trusted grant. Remote Control and any forwarder of remote input
 * must not pass these operations through (Mike, q-14): the daemon cannot
 * tell a forwarded call from its forwarder's own.
 */
export const CLOUD_ACCOUNT_SIGN_IN_GRANT =
  'core.integration.cloudAccount.signIn' as const;

export const CoreCloudAccountSignInStartParamsSchema = z.strictObject({});
export const CoreCloudAccountSignInStartResultSchema = z.strictObject({
  account: CloudAccountSummarySchema,
  guestDataMerged: z.boolean().optional(),
});

export const CoreCloudAccountSignInCancelParamsSchema = z.strictObject({});
export const CoreCloudAccountSignInCancelResultSchema = z.strictObject({});

export const CoreCloudAccountConnectWithKeyParamsSchema = z.strictObject({
  apiKey: z.string().min(1).max(4096).meta({ writeOnly: true }),
  /**
   * Replace another account the daemon holds (CAN-10811). Without it a held
   * account answers `accountHeld` before any probe; the same key reconnects.
   * The launching desktop's trusted connection always replaces, as in v1.
   */
  replace: z.boolean().optional(),
});
export const CoreCloudAccountConnectWithKeyResultSchema = z.strictObject({
  account: CloudAccountSummarySchema,
});

export const CoreCloudAccountDisconnectParamsSchema = z.strictObject({
  /** From status.get; a disconnect without it is answered `fenceRequired`. */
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
  'core.integration.cloudAccount.signInCancelled',
  'core.integration.cloudAccount.signInReplaced',
  'core.integration.cloudAccount.signInTimedOut',
  'core.integration.cloudAccount.callbackRejected',
  'core.integration.cloudAccount.providerDenied',
  'core.integration.cloudAccount.browserOpenFailed',
  'core.integration.cloudAccount.exchangeFailed',
  'core.integration.cloudAccount.commitQueueTimeout',
  'core.integration.cloudAccount.localOnly',
  'core.integration.cloudAccount.storageUnavailable',
] as const;

export const CORE_CLOUD_ACCOUNT_SIGN_IN_CANCEL_ERROR_CODES = [
  'core.integration.cloudAccount.localOnly',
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
export type CoreCloudAccountResetUnreadableResult = z.output<
  typeof CoreCloudAccountResetUnreadableResultSchema
>;

const SIGN_IN_GRANTS = [
  'core.integration.write',
  CLOUD_ACCOUNT_SIGN_IN_GRANT,
] as const;

/**
 * The desktop cloud account (CAN-4168). The daemon serves `connectWithKey`,
 * `disconnect` and `resetUnreadable` over its own account record where
 * account authority is selected (CAN-6997), and `signIn.step` (CAN-9905):
 * every Cloud request of the desktop's sign-in, which the desktop commits to
 * its own record and then provisions the daemon from. CAN-10811 opens
 * `connectWithKey` and `disconnect` to the daemon's own login callers.
 * `signIn.start` and `signIn.cancel` stay defined, not served. On the web
 * the account is the hosted session, so the web core does not serve them.
 */
export const CORE_CLOUD_ACCOUNT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.integration.cloudAccount.signIn.start': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreCloudAccountSignInStartParamsSchema,
      result: CoreCloudAccountSignInStartResultSchema,
      error: keyedOperationErrorSchema(
        CORE_CLOUD_ACCOUNT_SIGN_IN_START_ERROR_CODES,
      ),
      idempotency: 'keyed',
      requiredGrants: ['core.integration.write'],
    }),
    'core.integration.cloudAccount.signIn.cancel': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreCloudAccountSignInCancelParamsSchema,
      result: CoreCloudAccountSignInCancelResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CLOUD_ACCOUNT_SIGN_IN_CANCEL_ERROR_CODES,
      ),
      idempotency: 'inherent',
      requiredGrants: ['core.integration.write'],
    }),
    // CAN-10811: under the sign-in grant, with `replace` and `accountHeld`.
    // Neither needs a version: an optional field and an added code
    // (protocol README, "Operation versions"), and every v1 caller holds
    // the trusted grant, whose implicit replace is unchanged.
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
      // A clear that may have committed is never replayed: without its
      // generation fence, a replay would clear a later replacement (CAN-6997).
      idempotency: 'none',
      // CAN-10811: the daemon's sign-out; the trusted peer holds it too.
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
    // CAN-9905: the Cloud side of the desktop's sign-in, served by core-daemon
    // (cloud-account-sign-in-step.ts). Each step is a single-use exchange with
    // the Cloud (a code, a challenge), so none is ever replayed.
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
  /** The build's Cloud origin, no trailing slash; null when it has no Cloud. */
  baseUrl: z.string().min(1).max(2048).nullable(),
});

export const CoreCloudAccountSignInMethodsGetParamsSchema = z.strictObject({});
/**
 * What that Cloud offers the in-app account screen (CAN-10018). `legacy` is
 * a server without the capability, one that could not be reached, or no
 * Cloud at all; it keeps the browser login through the website.
 */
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

/** Neither read names a failure: a server that cannot answer reads `legacy`. */
const CloudAccountReadErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.never().optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CoreCloudAccountStatusGetParamsSchema = z.strictObject({});
/**
 * The daemon's account for its login clients (CAN-10811): never the key or
 * its digest. Unreadable custody is a state here, not a failure.
 */
export const CoreCloudAccountStatusGetResultSchema = z.strictObject({
  /** The build's Cloud origin; null when it has none. */
  baseUrl: z.string().min(1).max(2048).nullable(),
  custody: z.strictObject({
    state: z.enum(['active', 'inactive', 'unavailable']),
    /** Only with state `unavailable`. */
    unavailableReason: z
      .enum(CLOUD_ACCOUNT_CUSTODY_UNAVAILABLE_REASONS)
      .optional(),
  }),
  kind: z.enum(CLOUD_ACCOUNT_KINDS),
  /** The fence `disconnect` takes; null while custody cannot be read. */
  credentialGeneration: z.number().int().min(0).nullable(),
  sessionExpired: z.boolean(),
  /**
   * Cloud refused the stored key (a 401 or 403) until a later check accepts
   * it; the account stays held. Also true while `sessionExpired`.
   */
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

/**
 * Credential-free reads of the build's Cloud (CAN-9905): the endpoint the
 * daemon was built with, and that server's sign-in methods. Neither reads
 * the account or sends a credential, so any reader may ask.
 */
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

/**
 * CAN-10811: the daemon's account for its own login clients (the CLI's
 * `account status`), served beside `connectWithKey` and `disconnect`.
 */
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
