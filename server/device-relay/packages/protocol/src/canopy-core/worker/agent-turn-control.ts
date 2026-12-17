import { z } from 'zod';
import {
  CHAT_INPUT_DELIVERY_FAILURES,
  CHAT_INPUT_REFUSALS,
  type ChatInputAdmission,
  type ChatInputDeliveryFailureClass,
  type ChatInputDeliveryFailureCode,
  type ChatInputRefusalCode,
  type ChatInputWithdrawal,
} from '../../remote-control/shell/input-delivery';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
} from '../errors';
import { boundedRecord } from '../bounded-record';
import { WORKER_AGENT_GRANTS } from './agent-helpers';
import {
  WORKER_AGENT_APPROVAL_MODES,
  WORKER_AGENT_TURN_LAUNCH_LIMITS,
  WORKER_AGENT_TURN_QUESTION_LIMITS,
} from './agent-turns';
import { WorkerCodeGraphJsonValueSchema } from './code-graph-reads';

/*
 * `worker.agent.turn.steer` and `worker.agent.turn.control` (CAN-6995 S2,
 * CAN-9115): live control of a running turn on the worker that serves it,
 * addressed by its turn run id, so a core never calls a live provider session
 * itself. Results reuse the input-delivery shapes the chat already shows.
 */
export const WORKER_AGENT_TURN_CONTROL_ERROR_CODES = [
  'worker.agent.runNotFound',
  'worker.agent.steeringUnavailable',
  'worker.agent.steeringGenerationStale',
  'worker.agent.controlRevisionStale',
  'worker.agent.idempotencyKeyReused',
] as const;

const id = z.string().min(1).max(512);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const reason = z.string().min(1).max(1_024);

type Assert<T extends true> = T;
type Equals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

export const WORKER_AGENT_STEER_REFUSAL_CODES = [
  'steering-unavailable',
  'delivery-backlog',
  'turn-ended',
  'handoff-interrupted',
  'not-correlated',
  'session-not-steerable',
  'not-steerable',
  'no-active-turn',
  'turn-id-mismatch',
  'compact-turn',
  'review-turn',
  'output-schema-mismatch',
  'empty-expected-turn-id',
  'empty-input',
] as const;
/** Stops compiling if the input-delivery refusal table gains or loses a code. */
export type WorkerAgentSteerRefusalCodesMatch = Assert<
  Equals<
    (typeof WORKER_AGENT_STEER_REFUSAL_CODES)[number],
    ChatInputRefusalCode
  >
>;

export const WORKER_AGENT_STEER_FAILURE_CODES = [
  'delivery-deadline',
  'steer-timeout',
  'enqueue-failed',
  'transport-error',
  'handoff-error',
  'duplicate-attempt',
  'session-ended',
  'process-exit',
  'host-restart',
  'stopped',
] as const;
export type WorkerAgentSteerFailureCodesMatch = Assert<
  Equals<
    (typeof WORKER_AGENT_STEER_FAILURE_CODES)[number],
    ChatInputDeliveryFailureCode
  >
>;

export const WORKER_AGENT_STEER_FAILURE_CLASSES = [
  'timeout',
  'transport',
  'restart',
] as const;
export type WorkerAgentSteerFailureClassesMatch = Assert<
  Equals<
    (typeof WORKER_AGENT_STEER_FAILURE_CLASSES)[number],
    ChatInputDeliveryFailureClass
  >
>;

// Only the fixed table's text crosses, never provider or payload text.
const refusal = z
  .strictObject({
    code: z.enum(WORKER_AGENT_STEER_REFUSAL_CODES),
    summary: z.string(),
  })
  .refine((value) => value.summary === CHAT_INPUT_REFUSALS[value.code], {
    message: 'A refusal carries its fixed summary.',
    path: ['summary'],
  });

const failure = z
  .strictObject({
    class: z.enum(WORKER_AGENT_STEER_FAILURE_CLASSES),
    code: z.enum(WORKER_AGENT_STEER_FAILURE_CODES),
    summary: z.string(),
  })
  .refine(
    (value) =>
      value.class === CHAT_INPUT_DELIVERY_FAILURES[value.code].class &&
      value.summary === CHAT_INPUT_DELIVERY_FAILURES[value.code].summary,
    {
      message: 'A failure carries its fixed class and summary.',
      path: ['code'],
    },
  );

const accepted = z.strictObject({
  kind: z.literal('accepted'),
  attemptId: id,
  providerTurnId: id.optional(),
});
const notAccepted = {
  attemptId: id,
  reason,
  /** The provider proved that no input was accepted, so ordinary dispatch is safe. */
  fallback: z.literal('ordinary').optional(),
  refusal: refusal.optional(),
  failure: failure.optional(),
};
const rejected = z.strictObject({
  kind: z.literal('rejected'),
  ...notAccepted,
});
const unknown = z.strictObject({ kind: z.literal('unknown'), ...notAccepted });

export const WorkerAgentTurnSteerAdmissionSchema = z.discriminatedUnion(
  'kind',
  [accepted, rejected, unknown],
);
export type WorkerAgentTurnSteerAdmissionMatches = Assert<
  Equals<
    z.output<typeof WorkerAgentTurnSteerAdmissionSchema>,
    ChatInputAdmission
  >
>;

export const WorkerAgentTurnSteerParamsSchema = z.strictObject({
  turnRunId: id,
  /** The delivery attempt; also the operation's idempotency key. */
  attemptId: id,
  userMessageId: id,
  text: z.string().min(1).max(WORKER_AGENT_TURN_LAUNCH_LIMITS.promptTextChars),
  expected: z.strictObject({
    /** The steering capability generation the core read. */
    generation: z.string().min(1).max(256),
    /** Where the core expects the steer to land; a moved turn is refused. */
    target: z.strictObject({ sessionId: id, turnId: id.optional() }).optional(),
  }),
  handoff: z
    .strictObject({
      expectedTurnId: id,
      /**
       * The pairing check the provider runs at its last synchronous point
       * before writing the steer. Redeemed in process through a trusted port;
       * the cross-process form, a core-held reservation, is S2 debt.
       */
      fenceId: id,
    })
    .optional(),
});
export type WorkerAgentTurnSteerParams = z.output<
  typeof WorkerAgentTurnSteerParamsSchema
>;

/**
 * `pending`: the provider has not confirmed within the delivery deadline while
 * the session is still alive. The settlement follows on
 * `worker.agent.turn.events` as the session's input-delivery event.
 */
export const WorkerAgentTurnSteerResultSchema = z.discriminatedUnion('kind', [
  accepted,
  rejected,
  unknown,
  z.strictObject({ kind: z.literal('pending'), attemptId: id }),
]);
export type WorkerAgentTurnSteerResult = z.output<
  typeof WorkerAgentTurnSteerResultSchema
>;

export const WorkerAgentTurnWithdrawalSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('withdrawn'),
    attemptId: id,
    evidenceId: id,
  }),
  z.strictObject({ kind: z.literal('picked-up'), attemptId: id }),
  z.strictObject({ kind: z.literal('unsupported'), attemptId: id }),
  z.strictObject({ kind: z.literal('unconfirmed'), attemptId: id, reason }),
]);
export type WorkerAgentTurnWithdrawalMatches = Assert<
  Equals<z.output<typeof WorkerAgentTurnWithdrawalSchema>, ChatInputWithdrawal>
>;

const utf8 = new TextEncoder();

/**
 * A person's answers to an open question wait (CAN-9909 S2), keyed by each
 * question's id, or its index when it has none. Bounded by count and by its
 * serialized size; the worker checks the keys against the open question.
 */
const answers = boundedRecord(
  z.record(z.string().min(1).max(512), WorkerCodeGraphJsonValueSchema).refine(
    (value) => {
      try {
        return (
          utf8.encode(JSON.stringify(value)).byteLength <=
          WORKER_AGENT_TURN_QUESTION_LIMITS.bytes
        );
      } catch {
        return false;
      }
    },
    { message: 'The answers are too large.' },
  ),
  WORKER_AGENT_TURN_QUESTION_LIMITS.questions,
);

export const WorkerAgentTurnControlSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('stop'),
    /** Stops only this turn, never a newer one. */
    userMessageId: id,
    /**
     * An opaque handle to the stop fence the worker captured when the Stop was
     * captured, so the stop applies to that capture only. Absent, the worker
     * captures the current fence.
     */
    fence: id.optional(),
  }),
  z.strictObject({ kind: z.literal('interrupt') }),
  z.strictObject({ kind: z.literal('withdraw'), attemptId: id }),
  z.strictObject({
    kind: z.literal('approvalMode'),
    mode: z.enum(WORKER_AGENT_APPROVAL_MODES),
    /** The approval authority revision the mode was decided at. */
    authorityRevision: count,
  }),
  z.strictObject({
    kind: z.literal('answerWait'),
    /** The `wait_opened` wait of the run this settles. */
    waitId: id,
    response: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('answer'), answers }),
      z.strictObject({ kind: z.literal('dismiss') }),
      /** Settles an `approval` wait; only `allow` runs the tool (CAN-9909 S3-i). */
      z.strictObject({
        kind: z.literal('decide'),
        decision: z.enum(['allow', 'deny']),
      }),
    ]),
  }),
]);

export const WorkerAgentTurnControlParamsSchema = z.strictObject({
  turnRunId: id,
  control: WorkerAgentTurnControlSchema,
});
export type WorkerAgentTurnControlParams = z.output<
  typeof WorkerAgentTurnControlParamsSchema
>;

export const WorkerAgentTurnControlResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('stop'),
    outcome: z.enum(['stop_requested', 'turn_not_active']),
  }),
  z.strictObject({ kind: z.literal('interrupt') }),
  z.strictObject({
    kind: z.literal('withdraw'),
    withdrawal: WorkerAgentTurnWithdrawalSchema,
  }),
  z.strictObject({
    kind: z.literal('approvalMode'),
    mode: z.enum(WORKER_AGENT_APPROVAL_MODES),
  }),
  z.strictObject({
    kind: z.literal('answerWait'),
    /** `not_open`: the wait was already settled, cancelled or never opened. */
    outcome: z.enum(['settled', 'not_open']),
  }),
]);
export type WorkerAgentTurnControlResult = z.output<
  typeof WorkerAgentTurnControlResultSchema
>;

export const WorkerAgentTurnControlErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(WORKER_AGENT_TURN_CONTROL_ERROR_CODES).optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

/** Exported for explicit composition; the in-process desktop worker serves it (CAN-9115). */
export const WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.agent.turn.steer': defineCanopyInstruction({
      plane: 'worker',
      domain: 'agent',
      version: 1,
      placement: 'target-selectable',
      idempotency: 'keyed',
      requiredGrants: [WORKER_AGENT_GRANTS.execute],
      params: WorkerAgentTurnSteerParamsSchema,
      result: WorkerAgentTurnSteerResultSchema,
      error: WorkerAgentTurnControlErrorSchema,
    }),
    'worker.agent.turn.control': defineCanopyInstruction({
      plane: 'worker',
      domain: 'agent',
      version: 3,
      placement: 'target-selectable',
      idempotency: 'keyed',
      requiredGrants: [WORKER_AGENT_GRANTS.execute],
      params: WorkerAgentTurnControlParamsSchema,
      result: WorkerAgentTurnControlResultSchema,
      error: WorkerAgentTurnControlErrorSchema,
    }),
  });
