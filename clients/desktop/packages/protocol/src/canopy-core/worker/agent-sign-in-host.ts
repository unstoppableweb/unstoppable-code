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

export const WORKER_AGENT_SIGN_IN_HOST_PENDING_MAX = 16;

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

export const CORE_AGENT_SIGN_IN_HOST_GRANT = 'core.agent.signInHost.owner';

export const CORE_AGENT_SIGN_IN_HOST_ERROR_CODE =
  'core.agent.signInHostUnavailable';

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

export const WorkerAgentSignInCancelResultSchema = z.strictObject({
  signInRunId: id,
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
