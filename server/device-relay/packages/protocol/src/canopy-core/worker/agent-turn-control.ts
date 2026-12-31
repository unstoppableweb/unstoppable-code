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

export { failure as ChatInputDeliveryFailureSchema };

const accepted = z.strictObject({
  kind: z.literal('accepted'),
  attemptId: id,
  providerTurnId: id.optional(),
});
const notAccepted = {
  attemptId: id,
  reason,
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
  attemptId: id,
  userMessageId: id,
  text: z.string().min(1).max(WORKER_AGENT_TURN_LAUNCH_LIMITS.promptTextChars),
  expected: z.strictObject({
    generation: z.string().min(1).max(256),
    target: z.strictObject({ sessionId: id, turnId: id.optional() }).optional(),
  }),
  handoff: z
    .strictObject({
      expectedTurnId: id,
      fenceId: id,
    })
    .optional(),
});
export type WorkerAgentTurnSteerParams = z.output<
  typeof WorkerAgentTurnSteerParamsSchema
>;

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
    userMessageId: id,
    fence: id.optional(),
  }),
  z.strictObject({ kind: z.literal('interrupt') }),
  z.strictObject({ kind: z.literal('withdraw'), attemptId: id }),
  z.strictObject({
    kind: z.literal('approvalMode'),
    mode: z.enum(WORKER_AGENT_APPROVAL_MODES),
    authorityRevision: count,
  }),
  z.strictObject({
    kind: z.literal('answerWait'),
    waitId: id,
    response: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('answer'), answers }),
      z.strictObject({ kind: z.literal('dismiss') }),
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

export const WORKER_AGENT_TURN_CONTROL_ONLY_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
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
    ...WORKER_AGENT_TURN_CONTROL_ONLY_INSTRUCTION_DEFINITIONS,
  });
