import { z } from 'zod';

import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

/*
 * The resume queue (CAN-9909, CAN-4708, CAN-9908) on core-daemon, its single
 * writer on macOS, Linux and Windows: `<data>/resume-queue.json`
 * (`resume_queue`). Electron main reads, enqueues, loads and saves the
 * version 1 snapshot through these operations as the launching desktop's
 * proven peer and never reads or writes the file itself. Callers name chats
 * and pipeline executions by their IDs, never a path. All operations are
 * instructions on the usage-limit host grant (`core.agent.usageLimit.host`);
 * `load` and `get` are inherently idempotent.
 */

/** Only the launching desktop's proven peer holds it. */
export const CORE_AGENT_RESUME_QUEUE_GRANTS = {
  host: 'core.agent.usageLimit.host',
} as const;

export const CORE_AGENT_RESUME_QUEUE_MAX_ID = 512;
export const CORE_AGENT_RESUME_QUEUE_MAX_TITLE = 1000;
export const CORE_AGENT_RESUME_QUEUE_MAX_TARGET_KEY = 1600;
export const CORE_AGENT_RESUME_QUEUE_MAX_INTERRUPTION_ID = 10_000;
export const CORE_AGENT_RESUME_QUEUE_MAX_ERROR = 10_000;
export const CORE_AGENT_RESUME_QUEUE_MAX_ENTRIES = 2000;
export const CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED = 2000;
export const CORE_AGENT_RESUME_QUEUE_MAX_STATUS_REASONS = 1000;
export const CORE_AGENT_RESUME_QUEUE_MAX_PROVIDERS = 4;

const ERROR_CODES = [
  'core.agent.usageLimit.unavailable',
  'core.agent.usageLimit.unreadable',
  'core.agent.usageLimit.queueFull',
] as const;

const IdSchema = z.string().min(1).max(CORE_AGENT_RESUME_QUEUE_MAX_ID);

export const CoreAgentResumeQueueTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('chat'),
    projectId: IdSchema,
    worktreeId: IdSchema,
    chatId: IdSchema,
  }),
  z.strictObject({
    kind: z.literal('pipeline'),
    executionId: IdSchema,
    statusReasonIds: z
      .array(IdSchema)
      .min(1)
      .max(CORE_AGENT_RESUME_QUEUE_MAX_STATUS_REASONS),
  }),
]);

export const CoreAgentResumeQueueSuppressedSchema = z.strictObject({
  targetKey: z.string().max(CORE_AGENT_RESUME_QUEUE_MAX_TARGET_KEY),
  interruptionId: z.string().max(CORE_AGENT_RESUME_QUEUE_MAX_INTERRUPTION_ID),
});

export const CoreAgentResumeQueueItemSchema = z.strictObject({
  target: CoreAgentResumeQueueTargetSchema,
  interruptionId: z.string().max(CORE_AGENT_RESUME_QUEUE_MAX_INTERRUPTION_ID),
  accountProxyConnectionId: IdSchema.optional(),
  accountProxyDetectedAt: z.number().finite().optional(),
  title: z.string().max(CORE_AGENT_RESUME_QUEUE_MAX_TITLE),
  workspaceName: z.string().max(CORE_AGENT_RESUME_QUEUE_MAX_TITLE),
  providers: z
    .array(z.enum(['claude', 'codex', 'ollama', 'cursor']))
    .max(CORE_AGENT_RESUME_QUEUE_MAX_PROVIDERS)
    .optional(),
});
export type CoreAgentResumeQueueItem = z.output<
  typeof CoreAgentResumeQueueItemSchema
>;

export const CoreAgentResumeQueueEntrySchema = z.strictObject({
  id: IdSchema,
  target: CoreAgentResumeQueueTargetSchema,
  interruptionId: z.string().max(CORE_AGENT_RESUME_QUEUE_MAX_INTERRUPTION_ID),
  accountProxyConnectionId: IdSchema.optional(),
  accountProxyDetectedAt: z.number().finite().optional(),
  title: z.string().max(CORE_AGENT_RESUME_QUEUE_MAX_TITLE),
  workspaceName: z.string().max(CORE_AGENT_RESUME_QUEUE_MAX_TITLE),
  providers: z
    .array(z.enum(['claude', 'codex', 'ollama', 'cursor']))
    .max(CORE_AGENT_RESUME_QUEUE_MAX_PROVIDERS)
    .optional(),
  createdAt: z.number().finite(),
  status: z.enum([
    'waiting',
    'resuming',
    'resumed',
    'skipped',
    'failed',
    'stopped',
  ]),
  error: z.string().max(CORE_AGENT_RESUME_QUEUE_MAX_ERROR).optional(),
});

export const CoreAgentResumeQueueSnapshotSchema = z.strictObject({
  version: z.literal(1),
  revision: z.number().int().nonnegative(),
  paused: z.boolean(),
  error: z.string().max(CORE_AGENT_RESUME_QUEUE_MAX_ERROR).optional(),
  suppressedAutomaticResumes: z
    .array(CoreAgentResumeQueueSuppressedSchema)
    .max(CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED)
    .optional(),
  entries: z
    .array(CoreAgentResumeQueueEntrySchema)
    .max(CORE_AGENT_RESUME_QUEUE_MAX_ENTRIES),
});
export type CoreAgentResumeQueueSnapshot = z.output<
  typeof CoreAgentResumeQueueSnapshotSchema
>;

const EmptyResultSchema = z.strictObject({});
const errorSchema = inherentOperationErrorSchema(ERROR_CODES);

const common = {
  plane: 'core',
  domain: 'agent',
  version: 1,
  placement: 'core-only',
  requiredGrants: [CORE_AGENT_RESUME_QUEUE_GRANTS.host],
  error: errorSchema,
} as const;

export const CORE_AGENT_RESUME_QUEUE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    // A strict read: missing file returns { snapshot: null }; corrupt or
    // unsupported state fails unavailable with code
    // `core.agent.usageLimit.unreadable` and never discards the file.
    'core.agent.usageLimit.resumeQueue.load': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({}),
      result: z.strictObject({
        snapshot: CoreAgentResumeQueueSnapshotSchema.nullable(),
      }),
    }),
    'core.agent.usageLimit.resumeQueue.save': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: z.strictObject({
        snapshot: CoreAgentResumeQueueSnapshotSchema,
      }),
      result: EmptyResultSchema,
    }),
    // Returns the authoritative version-1 resume queue snapshot (or an empty
    // v1 snapshot when no file exists yet); corrupt state fails unreadable.
    'core.agent.usageLimit.resumeQueue.get': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({}),
      result: z.strictObject({
        snapshot: CoreAgentResumeQueueSnapshotSchema,
      }),
    }),
    // Admits, deduplicates, checks automatic-resume suppressions and the 2,000
    // entry cap inside the daemon's serialized resume-queue lane, persists on
    // change, and returns the resulting snapshot.
    'core.agent.usageLimit.resumeQueue.enqueue': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: z.strictObject({
        items: z
          .array(CoreAgentResumeQueueItemSchema)
          .max(CORE_AGENT_RESUME_QUEUE_MAX_ENTRIES),
        automatic: z.boolean().optional(),
        admissionBlocked: z.boolean().optional(),
        dispatchingId: IdSchema.optional(),
      }),
      result: z.strictObject({
        snapshot: CoreAgentResumeQueueSnapshotSchema,
        changed: z.boolean(),
      }),
    }),
  });

export const CORE_AGENT_RESUME_QUEUE_OPERATIONS: readonly string[] =
  Object.keys(CORE_AGENT_RESUME_QUEUE_INSTRUCTION_DEFINITIONS);
