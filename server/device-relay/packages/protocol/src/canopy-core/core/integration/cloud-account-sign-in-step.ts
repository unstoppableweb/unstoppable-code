import { z } from 'zod';
import { canopyJsonValueSchemaWithin } from '../../errors';
import {
  DESKTOP_SIGN_IN_ERROR_CODES,
  DESKTOP_SIGN_IN_PROVIDER_IDS,
} from '../../../canopy-server/desktop-sign-in';

const ClientSchema = z.strictObject({
  name: z.string().min(1).max(128),
  deviceId: z.string().min(1).max(512),
  version: z.string().min(1).max(128).nullable(),
  hostname: z.string().min(1).max(255).nullable(),
});

const LoopbackRedirectSchema = z
  .string()
  .max(64)
  .regex(/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/desktop-connect$/);

const AttemptIdSchema = z.string().min(1).max(128);
const ChallengeIdSchema = z.string().min(1).max(128);
const StateSchema = z
  .string()
  .min(16)
  .max(256)
  .regex(/^[A-Za-z0-9_-]+$/);
const CorrelationIdSchema = z.string().regex(/^[0-9a-f]{16}$/);
const EmailSchema = z.string().min(1).max(320);
const writeOnly = (max: number): z.ZodString =>
  z.string().min(1).max(max).meta({ writeOnly: true });

const BrowserBeginSchema = z.strictObject({
  action: z.literal('browser.begin'),
  provider: z.enum(DESKTOP_SIGN_IN_PROVIDER_IDS).optional(),
  state: StateSchema,
  correlationId: CorrelationIdSchema,
  redirectUri: LoopbackRedirectSchema,
  client: ClientSchema,
  guestLinkTicket: writeOnly(4096).optional(),
});

const BrowserCallbackSchema = z.strictObject({
  action: z.literal('browser.callback'),
  attemptId: AttemptIdSchema,
  code: writeOnly(4096).optional(),
  twoFactorChallenge: writeOnly(4096).optional(),
});

const BrowserEndSchema = z.strictObject({
  action: z.literal('browser.end'),
  attemptId: AttemptIdSchema,
  cancelFlow: z.boolean(),
});

const EmailStepSchema = z.strictObject({
  action: z.literal('email'),
  state: StateSchema.optional(),
  correlationId: CorrelationIdSchema.optional(),
  request: z.discriminatedUnion('method', [
    z.strictObject({
      method: z.literal('email-sign-in'),
      email: EmailSchema,
      password: writeOnly(1024),
    }),
    z.strictObject({
      method: z.literal('email-sign-up'),
      email: EmailSchema,
      password: writeOnly(1024),
    }),
    z.strictObject({
      method: z.literal('email-verify'),
      email: EmailSchema,
      code: writeOnly(64),
    }),
    z.strictObject({
      method: z.literal('email-request-reset'),
      email: EmailSchema,
    }),
    z.strictObject({
      method: z.literal('email-reset'),
      email: EmailSchema,
      code: writeOnly(64),
      password: writeOnly(1024),
    }),
  ]),
  client: ClientSchema.optional(),
  guestLinkTicket: writeOnly(4096).optional(),
});

const TwoFactorSchema = z.strictObject({
  action: z.literal('two-factor'),
  challengeId: ChallengeIdSchema,
  code: writeOnly(64),
});

const TwoFactorCancelSchema = z.strictObject({
  action: z.literal('two-factor.cancel'),
  challengeId: ChallengeIdSchema,
});

const GuestLinkTicketSchema = z.strictObject({
  action: z.literal('guest-link-ticket'),
  guestApiKey: writeOnly(4096),
});

const RevokeKeySchema = z.strictObject({
  action: z.literal('revoke-key'),
  apiKey: writeOnly(4096),
});

export const CoreCloudAccountSignInStepParamsSchema = z.discriminatedUnion(
  'action',
  [
    BrowserBeginSchema,
    BrowserCallbackSchema,
    BrowserEndSchema,
    EmailStepSchema,
    TwoFactorSchema,
    TwoFactorCancelSchema,
    GuestLinkTicketSchema,
    RevokeKeySchema,
  ],
);

export const CLOUD_ACCOUNT_SIGN_IN_TOKEN_RESPONSE_MAX_BYTES = 1_048_576;

export const CORE_CLOUD_ACCOUNT_SIGN_IN_FAILURE_CLASSES = [
  'network_error',
  'http_error',
  'invalid_response',
] as const;

const TransportEvidenceSchema = z.strictObject({
  name: z.string().max(128),
  message: z.string().max(1024),
  code: z.string().max(128).optional(),
  syscall: z.string().max(128).optional(),
  errno: z.number().int().optional(),
});

export const CoreCloudAccountSignInStepResultSchema = z.discriminatedUnion(
  'outcome',
  [
    z.strictObject({
      outcome: z.literal('started'),
      attemptId: AttemptIdSchema,
      url: z.string().min(1).max(16_384),
    }),
    z.strictObject({
      outcome: z.literal('signed_in'),
      tokenResponse: canopyJsonValueSchemaWithin(
        CLOUD_ACCOUNT_SIGN_IN_TOKEN_RESPONSE_MAX_BYTES,
      ),
    }),
    z.strictObject({
      outcome: z.literal('two_factor_required'),
      challengeId: ChallengeIdSchema,
    }),
    z.strictObject({ outcome: z.literal('verification_required') }),
    z.strictObject({ outcome: z.literal('ok') }),
    z.strictObject({
      outcome: z.literal('refused'),
      error: z.enum(DESKTOP_SIGN_IN_ERROR_CODES),
      retryAfterSeconds: z.number().int().positive().optional(),
    }),
    z.strictObject({
      outcome: z.literal('request_failed'),
      stage: z.enum(['request', 'exchange']),
      failureClass: z.enum(CORE_CLOUD_ACCOUNT_SIGN_IN_FAILURE_CLASSES),
      httpStatus: z.number().int().min(100).max(599).nullable(),
      message: z.string().max(2048),
      transport: z.array(TransportEvidenceSchema).max(5).optional(),
    }),
    z.strictObject({ outcome: z.literal('ended') }),
    z.strictObject({
      outcome: z.literal('ticket'),
      ticket: z.string().min(1).max(4096),
    }),
    z.strictObject({ outcome: z.literal('revoked') }),
  ],
);

export const CORE_CLOUD_ACCOUNT_SIGN_IN_STEP_ERROR_CODES = [
  'core.integration.cloudAccount.localOnly',
] as const;

export type CoreCloudAccountSignInStepParams = z.output<
  typeof CoreCloudAccountSignInStepParamsSchema
>;
export type CoreCloudAccountSignInStepResult = z.output<
  typeof CoreCloudAccountSignInStepResultSchema
>;
