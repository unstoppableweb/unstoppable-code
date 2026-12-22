import { z } from 'zod';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../definitions';
import {
  CanopyErrorKindSchema,
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';
import { WORKER_AGENT_GRANTS } from './agent-helpers';
import {
  WORKER_AGENT_SIGN_IN_METHODS,
  WORKER_AGENT_SIGN_IN_PROVIDERS,
} from './agent-sign-in';

/*
 * CAN-9909: the sign-in host channel. A daemon that serves
 * `worker.agent.signIn.run` owns each attempt: its phase, its window and its
 * expiry, cancellation and verification retries. The provider steps stay
 * with the owner (Electron main), which keeps every credential: it launches
 * the sign-in it staged for the run id, checks the account it produced, and
 * stops an attempt. The daemon asks over `core.agent.signInHost.requests`
 * and the owner answers each request with `core.agent.signInHost.respond`.
 * Only ids, input length or dimensions, the provider and method, an outcome, an exit code and a signal
 * cross: never a credential, account, token, URL, code or terminal byte.
 */

/** At most this many sign-in host requests wait for the owner at once. */
export const WORKER_AGENT_SIGN_IN_HOST_PENDING_MAX = 16;

/**
 * - `launch`: run the sign-in the owner staged for the attempt and answer
 *   when the provider step ends, saying whether the account still needs a
 *   check;
 * - `verify`: check the account the attempt produced and commit it, or say
 *   it is not verified yet;
 * - `cancel`: stop the attempt's provider step and abandon what it started.
 */
export const WORKER_AGENT_SIGN_IN_HOST_METHODS = [
  'launch',
  'verify',
  'cancel',
] as const;
export type WorkerAgentSignInHostMethod =
  (typeof WORKER_AGENT_SIGN_IN_HOST_METHODS)[number];

const id = z.string().min(1).max(512);
const count = z.int().nonnegative();
const correlation = { signInRunId: id, requestId: count };

export const WorkerAgentSignInHostRequestSchema = z.discriminatedUnion(
  'method',
  [
    z.strictObject({
      ...correlation,
      deadlineAtMs: count,
      method: z.literal('launch'),
      params: z.strictObject({
        provider: z.enum(WORKER_AGENT_SIGN_IN_PROVIDERS),
        method: z.enum(WORKER_AGENT_SIGN_IN_METHODS),
      }),
    }),
    z.strictObject({
      ...correlation,
      deadlineAtMs: count,
      method: z.literal('verify'),
      params: z.strictObject({}),
    }),
    z.strictObject({
      ...correlation,
      deadlineAtMs: count,
      method: z.literal('cancel'),
      params: z.strictObject({}),
    }),
  ],
);
export type WorkerAgentSignInHostRequest = z.output<
  typeof WorkerAgentSignInHostRequestSchema
>;

/**
 * `notStaged`: the owner holds no launch for the run id, so nothing ran.
 * The other refusals say the owner did not act on the request.
 */
export const WORKER_AGENT_SIGN_IN_HOST_REFUSALS = [
  'notStaged',
  'unavailable',
  'expired',
  'denied',
] as const;

export const WorkerAgentSignInHostReplySchema = z.union([
  z.strictObject({
    ...correlation,
    method: z.literal('launch'),
    ok: z.literal(true),
    result: z.strictObject({
      outcome: z.enum(['succeeded', 'failed', 'cancelled']),
      exitCode: z.number().int().nullable(),
      signal: z.string().max(64).nullable(),
      /**
       * The provider step ended but the account still needs `verify`. With
       * `required` the daemon checks it whatever the outcome, since a
       * stopped or failed step may still have written an account.
       */
      verification: z.enum(['none', 'required']),
    }),
  }),
  z.strictObject({
    ...correlation,
    method: z.literal('verify'),
    ok: z.literal(true),
    result: z.strictObject({ verified: z.boolean() }),
  }),
  z.strictObject({
    ...correlation,
    method: z.literal('cancel'),
    ok: z.literal(true),
    result: z.strictObject({}),
  }),
  z.strictObject({
    ...correlation,
    method: z.enum(WORKER_AGENT_SIGN_IN_HOST_METHODS),
    ok: z.literal(false),
    reason: z.enum(WORKER_AGENT_SIGN_IN_HOST_REFUSALS),
  }),
]);
export type WorkerAgentSignInHostReply = z.output<
  typeof WorkerAgentSignInHostReplySchema
>;

/** Held only by the owner's proven connection (the launching desktop). */
export const CORE_AGENT_SIGN_IN_HOST_GRANT = 'core.agent.signInHost.owner';

export const CORE_AGENT_SIGN_IN_HOST_ERROR_CODE =
  'core.agent.signInHostUnavailable';

/*
 * The channel is a core-plane pair (CAN-9909 #15036 I1): a worker-plane
 * handler sees only the owning core's fixed caller, never the connection or
 * lease that opened the stream, so the responder could not be bound to the
 * owner's connection there.
 */
const hostError = z.strictObject({
  kind: CanopyErrorKindSchema,
  message: z.literal('Sign-in host unavailable'),
  code: z.literal(CORE_AGENT_SIGN_IN_HOST_ERROR_CODE).optional(),
  retry: z.strictObject({ kind: z.literal('never') }),
});
const host = {
  plane: 'core',
  domain: 'agent',
  version: 1,
  placement: 'core-only',
  requiredGrants: [CORE_AGENT_SIGN_IN_HOST_GRANT],
  error: hostError,
} as const;
const deadlineAt = z.iso.datetime({ offset: true }).max(64).optional();
const _meta = z.strictObject({ deadlineAt }).optional();

export const CORE_AGENT_SIGN_IN_HOST_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.agent.signInHost.requests': defineCanopyStream({
      ...host,
      idempotency: 'inherent',
      params: z.strictObject({ cursor: z.null().optional(), _meta }),
      openResult: z.strictObject({
        subscriptionId: id,
        acceptedCursor: z.null(),
      }),
      item: WorkerAgentSignInHostRequestSchema,
      end: CanopyStreamEndSchema.extend({ error: hostError.nullable() }),
    }),
  });

// The host keeps the input in a single call closure. Only that call may
// redeem the returned reference before its deadline, on the same launch.
export const SIGN_IN_TERMINAL_MAX_LENGTH = 16_384;
export const SIGN_IN_TERMINAL_MAX_DIMENSION = 1000;
export const SIGN_IN_TERMINAL_TTL_MS = 5000;
const terminalControl = {
  signInRunId: id,
  launchRequestId: z.int().positive(),
  sequence: z.int().positive(),
  reference: z.uuid(),
  expiresAtMs: z.int().positive(),
  _meta,
};
const dimension = z.int().positive().max(SIGN_IN_TERMINAL_MAX_DIMENSION);
// Admit the dispatcher's fixed refusals as well as the host refusal. No
// provider message or retry directive can be returned with a control.
const terminalError = hostError.extend({
  message: z.enum([
    'Sign-in host unavailable',
    'Invalid operation parameters.',
    'Invalid request metadata.',
    'An idempotency key is not allowed.',
    'The parameters name another computer.',
    'The caller is not permitted to perform this operation.',
    'The operation deadline was exceeded.',
    'The operation was cancelled.',
    'The runtime is unavailable.',
  ]),
});
const terminalReceipt = z.strictObject({ reference: z.uuid() });

export const CORE_AGENT_SIGN_IN_HOST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.agent.signInHost.respond': defineCanopyInstruction({
      ...host,
      idempotency: 'none',
      params: z.strictObject({
        reply: WorkerAgentSignInHostReplySchema,
        _meta,
      }),
      result: z.strictObject({}),
    }),
    'core.agent.signInHost.write': defineCanopyInstruction({
      ...host,
      idempotency: 'none',
      params: z.strictObject({
        ...terminalControl,
        length: z.int().positive().max(SIGN_IN_TERMINAL_MAX_LENGTH),
      }),
      result: terminalReceipt,
      error: terminalError,
    }),
    'core.agent.signInHost.resize': defineCanopyInstruction({
      ...host,
      idempotency: 'none',
      params: z.strictObject({
        ...terminalControl,
        cols: dimension,
        rows: dimension,
      }),
      result: terminalReceipt,
      error: terminalError,
    }),
  });

/*
 * `worker.agent.signIn.retryVerification`: check the account again for an
 * attempt whose check failed, while its run is still open. A verified account
 * settles the run `succeeded`.
 */
export const WORKER_AGENT_SIGN_IN_ATTEMPT_ERROR_CODES = [
  'worker.agent.signInAttemptNotFound',
] as const;

export const WorkerAgentSignInRetryVerificationResultSchema = z.strictObject({
  signInRunId: id,
  verification: z.enum(['verified', 'failed']),
});
export type WorkerAgentSignInRetryVerificationResult = z.output<
  typeof WorkerAgentSignInRetryVerificationResultSchema
>;

/*
 * `worker.agent.signIn.cancel` (CAN-9909 codex-login flip): the owner's
 * Cancel on an open attempt, which matches desktop's two steps. A cancel
 * while the provider step runs stops it, and the account is still checked,
 * because the provider may have written it: a verified account settles the
 * run `succeeded`, and a failed check stays open for a retry or a second
 * cancel. A cancel during a check, or while a failed check waits, ends the
 * attempt and settles the run `cancelled`, unless a check under way commits
 * the account. Aborting the run itself stops the attempt without a check.
 */
export const WorkerAgentSignInCancelResultSchema = z.strictObject({
  signInRunId: id,
  /** `stopping`: the provider step was stopped; its account is still checked. */
  cancel: z.enum(['stopping', 'ending']),
});
export type WorkerAgentSignInCancelResult = z.output<
  typeof WorkerAgentSignInCancelResultSchema
>;

const attemptError = CanopyErrorPayloadSchema.extend({
  code: z.enum(WORKER_AGENT_SIGN_IN_ATTEMPT_ERROR_CODES).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const WORKER_AGENT_SIGN_IN_ATTEMPT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.agent.signIn.retryVerification': defineCanopyInstruction({
      plane: 'worker',
      domain: 'agent',
      version: 1,
      placement: 'target-selectable',
      idempotency: 'none',
      requiredGrants: [WORKER_AGENT_GRANTS.auth],
      params: z.strictObject({ signInRunId: id }),
      result: WorkerAgentSignInRetryVerificationResultSchema,
      error: attemptError,
    }),
    'worker.agent.signIn.cancel': defineCanopyInstruction({
      plane: 'worker',
      domain: 'agent',
      version: 1,
      placement: 'target-selectable',
      idempotency: 'none',
      requiredGrants: [WORKER_AGENT_GRANTS.auth],
      params: z.strictObject({ signInRunId: id }),
      result: WorkerAgentSignInCancelResultSchema,
      error: attemptError,
    }),
  });
