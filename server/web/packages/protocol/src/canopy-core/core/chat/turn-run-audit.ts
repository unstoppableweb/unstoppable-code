import { z } from 'zod';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyUnkeyedInstructionRequestMetadataSchema,
  CanopyWorkspaceScopeSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  WORKER_AGENT_HARNESSES,
  WORKER_AGENT_TURN_OUTCOMES,
} from '../../worker/agent-turns';
import { WorkerCodeGraphJsonValueSchema } from '../../worker/code-graph-reads';
import { inherentOperationErrorSchema } from '../shared';

export const CORE_CHAT_TURN_RUN_AUDIT_GRANTS = {
  host: 'core.chat.turn.run.audit.host',
} as const;

export const CORE_CHAT_TURN_RUN_CHANGED_EVENT = 'core.chat.turn.run.changed';

export const CORE_CHAT_TURN_RUN_AUDIT_MAX_RUNS = 100;
export const CORE_CHAT_TURN_RUN_AUDIT_MAX_FRAMES = 500;
export const CORE_CHAT_TURN_RUN_AUDIT_PAGE_BYTES = 512 * 1024;
export const CORE_CHAT_TURN_RUN_AUDIT_FRAME_BYTES = 256 * 1024;
export const CORE_CHAT_TURN_RUN_AUDIT_LIST_OLLAMA_REVISION = 2;
export const CORE_CHAT_TURN_RUN_AUDIT_LIST_PAYER_REVISION = 3;

const identifier = z.string().min(1).max(512);
const count = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const milliseconds = z.number().min(0).max(Number.MAX_SAFE_INTEGER);
export const CoreChatTurnRunIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

export const CoreChatTurnRunChangedPayloadSchema = z.strictObject({
  turnRunId: CoreChatTurnRunIdSchema,
  phase: z.enum(['accepted', 'ended']),
});
export type CoreChatTurnRunChangedPayload = z.output<
  typeof CoreChatTurnRunChangedPayloadSchema
>;

export const CoreChatTurnRunAuditEndSchema = z.strictObject({
  endedAtMs: milliseconds,
  outcome: z.enum([...WORKER_AGENT_TURN_OUTCOMES, 'interrupted']),
  error: z.string().min(1).max(1_024).optional(),
  durationMs: milliseconds,
  pausedMs: milliseconds,
  recovered: z.literal(true).optional(),
});
export type CoreChatTurnRunAuditEnd = z.output<
  typeof CoreChatTurnRunAuditEndSchema
>;

export const CoreChatTurnRunAuditSchema = z.strictObject({
  turnRunId: CoreChatTurnRunIdSchema,
  scope: CanopyWorkspaceScopeSchema,
  turnId: identifier,
  userMessageId: identifier.nullable(),
  origin: z.enum(['user', 'autonomous']),
  startedAtMs: milliseconds,
  provider: z.enum([...WORKER_AGENT_HARNESSES, 'ollama']),
  executionHarness: z.enum(WORKER_AGENT_HARNESSES),
  model: z.string().min(1).max(512).nullable(),
  requestedModel: z.string().min(1).max(512).nullable(),
  serviceTier: z.string().min(1).max(64).nullable(),
  sdkSessionId: identifier.nullable(),
  startedFrom: z
    .strictObject({ sessionId: identifier, fork: z.boolean() })
    .optional(),
  planMode: z.boolean(),
  initiationSource: z.enum(['user', 'automation', 'hook']),
  turnSource: z.enum(['person', 'agent', 'continuation']),
  payer: z.enum(['account_proxy', 'ai_credits', 'model_gateway']).optional(),
  end: CoreChatTurnRunAuditEndSchema.nullable(),
  lastFrame: count,
  droppedFrames: count,
});
export type CoreChatTurnRunAudit = z.output<typeof CoreChatTurnRunAuditSchema>;

export const CoreChatTurnRunAuditListParamsSchema = z.strictObject({
  revision: z
    .union([
      z.literal(CORE_CHAT_TURN_RUN_AUDIT_LIST_OLLAMA_REVISION),
      z.literal(CORE_CHAT_TURN_RUN_AUDIT_LIST_PAYER_REVISION),
    ])
    .optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CoreChatTurnRunAuditListResultSchema = z.strictObject({
  runs: z
    .array(CoreChatTurnRunAuditSchema)
    .max(CORE_CHAT_TURN_RUN_AUDIT_MAX_RUNS),
});
export type CoreChatTurnRunAuditListResult = z.output<
  typeof CoreChatTurnRunAuditListResultSchema
>;

export const CoreChatTurnRunAuditFrameSchema = z.strictObject({
  sequence: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
  atMs: milliseconds,
  payload: WorkerCodeGraphJsonValueSchema,
  cut: z.literal(true).optional(),
});
export type CoreChatTurnRunAuditFrame = z.output<
  typeof CoreChatTurnRunAuditFrameSchema
>;

export const CoreChatTurnRunAuditFramesParamsSchema = z.strictObject({
  turnRunId: CoreChatTurnRunIdSchema,
  after: count,
  limit: z.int().min(1).max(CORE_CHAT_TURN_RUN_AUDIT_MAX_FRAMES).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreChatTurnRunAuditFramesParams = z.output<
  typeof CoreChatTurnRunAuditFramesParamsSchema
>;
export const CoreChatTurnRunAuditFramesResultSchema = z.strictObject({
  frames: z
    .array(CoreChatTurnRunAuditFrameSchema)
    .max(CORE_CHAT_TURN_RUN_AUDIT_MAX_FRAMES),
  next: count.nullable(),
});
export type CoreChatTurnRunAuditFramesResult = z.output<
  typeof CoreChatTurnRunAuditFramesResultSchema
>;

export const CoreChatTurnRunAuditAckParamsSchema = z.strictObject({
  turnRunIds: z
    .array(CoreChatTurnRunIdSchema)
    .min(1)
    .max(CORE_CHAT_TURN_RUN_AUDIT_MAX_RUNS),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CoreChatTurnRunAuditAckParams = z.output<
  typeof CoreChatTurnRunAuditAckParamsSchema
>;
export const CoreChatTurnRunAuditAckResultSchema = z.strictObject({
  acknowledged: z
    .array(CoreChatTurnRunIdSchema)
    .max(CORE_CHAT_TURN_RUN_AUDIT_MAX_RUNS),
});
export type CoreChatTurnRunAuditAckResult = z.output<
  typeof CoreChatTurnRunAuditAckResultSchema
>;

const ERROR = inherentOperationErrorSchema([
  'core.chat.turn.run.audit.unavailable',
  'core.chat.turn.run.audit.notFound',
]);

const operation = {
  plane: 'core',
  domain: 'chat',
  version: 1,
  placement: 'core-only',
  idempotency: 'inherent',
  requiredGrants: [CORE_CHAT_TURN_RUN_AUDIT_GRANTS.host],
  error: ERROR,
} as const;

export const CORE_CHAT_TURN_RUN_AUDIT_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.chat.turn.run.audit.list': defineCanopyQuery({
      ...operation,
      version: 2,
      params: CoreChatTurnRunAuditListParamsSchema,
      result: CoreChatTurnRunAuditListResultSchema,
    }),
    'core.chat.turn.run.audit.frames': defineCanopyQuery({
      ...operation,
      params: CoreChatTurnRunAuditFramesParamsSchema,
      result: CoreChatTurnRunAuditFramesResultSchema,
    }),
  });

export const CORE_CHAT_TURN_RUN_AUDIT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.turn.run.audit.ack': defineCanopyInstruction({
      ...operation,
      params: CoreChatTurnRunAuditAckParamsSchema,
      result: CoreChatTurnRunAuditAckResultSchema,
    }),
  });
