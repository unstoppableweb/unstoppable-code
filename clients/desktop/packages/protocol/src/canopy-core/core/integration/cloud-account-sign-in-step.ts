import { z } from 'zod';
import { canopyJsonValueSchemaWithin } from '../../errors';
import {
  DESKTOP_SIGN_IN_ERROR_CODES,
  DESKTOP_SIGN_IN_PROVIDER_IDS,
} from '../../../canopy-server/desktop-sign-in';

/*
 * `core.integration.cloudAccount.signIn.step` (CAN-9905): the Cloud side of
 * the desktop's sign-in, on core-daemon. The daemon owns the sign-in protocol
 * and every Cloud request it makes: the PKCE verifier (generated and kept on
 * the daemon, never returned), the in-app provider flow registration, the
 * authorization code exchange, the email steps, the pending second factor, the
 * guest link ticket and the revoke of a replaced desktop key. The desktop
 * keeps what is native to it: the loopback listener that receives the
 * browser's redirect, the browser hand-off, and its own OS-encrypted account
 * record, which it commits from the token response this operation returns.
 *
 * Only the launching desktop's proven peer may call it (trusted connection
 * grant): a signed-in result carries the new desktop credential.
 */

const ClientSchema = z.strictObject({
  /** The desktop app's name as the Cloud shows it on its keys. */
  name: z.string().min(1).max(128),
  /** The install's stable device id, as the desktop reports it. */
  deviceId: z.string().min(1).max(512),
  version: z.string().min(1).max(128).nullable(),
  hostname: z.string().min(1).max(255).nullable(),
});

/** The desktop's own loopback callback; nothing else may receive a code. */
const LoopbackRedirectSchema = z
  .string()
  .max(64)
  .regex(/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/desktop-connect$/);

const AttemptIdSchema = z.string().min(1).max(128);
/** A pending second factor the daemon holds, by the id it issued. */
const ChallengeIdSchema = z.string().min(1).max(128);
/** The desktop's loopback CSRF nonce; it checks the callback against it. */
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
  /** With a provider, the in-app flow; without it, the website consent page. */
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
  /** Exactly one of the two: the code to exchange, or a second factor. */
  code: writeOnly(4096).optional(),
  twoFactorChallenge: writeOnly(4096).optional(),
});

const BrowserEndSchema = z.strictObject({
  action: z.literal('browser.end'),
  attemptId: AttemptIdSchema,
  /** Close a registered in-app flow on the server too (best effort). */
  cancelFlow: z.boolean(),
});

const EmailStepSchema = z.strictObject({
  action: z.literal('email'),
  /** An email sign-in's server nonce and diagnostics id; other steps omit them. */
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
  /** Required for `email-sign-in`; the other steps send no client. */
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
  /** The guest credential the desktop holds; it authorizes the ticket. */
  guestApiKey: writeOnly(4096),
});

const RevokeKeySchema = z.strictObject({
  action: z.literal('revoke-key'),
  /** A desktop key the sign-in replaced; revoked with itself. */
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

/** The token response body as the Cloud sent it; the desktop parses it. */
export const CLOUD_ACCOUNT_SIGN_IN_TOKEN_RESPONSE_MAX_BYTES = 1_048_576;

export const CORE_CLOUD_ACCOUNT_SIGN_IN_FAILURE_CLASSES = [
  'network_error',
  'http_error',
  'invalid_response',
] as const;

/** One error of a failed fetch's cause chain: diagnostics, never a body. */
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
      /** The page the desktop opens: this Cloud's own, never another origin. */
      url: z.string().min(1).max(16_384),
    }),
    z.strictObject({
      outcome: z.literal('signed_in'),
      /** Carries the new desktop credential; only the trusted peer sees it. */
      tokenResponse: canopyJsonValueSchemaWithin(
        CLOUD_ACCOUNT_SIGN_IN_TOKEN_RESPONSE_MAX_BYTES,
      ),
    }),
    z.strictObject({
      outcome: z.literal('two_factor_required'),
      /** Names this challenge to redeem or cancel it; never the challenge. */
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
      /** A Cloud request failed; never the server's text for a keyed request. */
      outcome: z.literal('request_failed'),
      /** `exchange` when the code exchange failed, else the step's request. */
      stage: z.enum(['request', 'exchange']),
      failureClass: z.enum(CORE_CLOUD_ACCOUNT_SIGN_IN_FAILURE_CLASSES),
      httpStatus: z.number().int().min(100).max(599).nullable(),
      message: z.string().max(2048),
      /**
       * A transport failure's error chain (outermost first), so the desktop
       * classifies it as it classifies its own fetch failures.
       */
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
