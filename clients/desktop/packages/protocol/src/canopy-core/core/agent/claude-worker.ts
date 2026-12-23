import { z } from 'zod';

import { boundedRecord } from '../../bounded-record';
import { CanopyUnkeyedInstructionRequestMetadataSchema } from '../../common';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { utf8ByteLength } from '../ledger/text';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import { WORKER_AGENT_CLAUDE_WORKER_FAILURE_REASONS } from '../../worker/agent-claude-worker';
import { WORKER_AGENT_HELPER_MODEL_MAX } from '../../worker/agent-helpers';
import { WORKER_AGENT_CLAUDE_WORKER_APPROVAL_ALLOWANCES } from '../../worker/agent-host-requests';

/*
 * Daemon-hosted Claude worker runner control plane (CAN-9909 B4 Batch 1).
 *
 * `core.agent.claudeWorker.stage`, `.cancel` and `.get` are the core-plane
 * complement to `worker.agent.claudeWorker.run` and `.result`:
 *   - `stage` admits a portable, plugin-free, `settingSources: []` launch
 *     descriptor and mints a daemon-owned UUID `workerRunId` bound to the
 *     staging owner principal. The caller never supplies a host `cwd`,
 *     runtime folder path, or loopback route/token — the daemon resolves
 *     every one from daemon-owned state.
 *   - `cancel` cancels a queued, starting, or running worker by `workerId` or
 *     `workerRunId`, tearing down its managed terminal, B1 tool route, B2
 *     approval session, and runtime folder.
 *   - `get` reads a portable snapshot of a live or retained worker record
 *     with zero host paths and zero bearer tokens.
 *
 * Restricted to the daemon's proven owner (`owning-core` with grant
 * `core.agent.claudeWorker.host`); interface callers, renderer windows, CLI
 * clients, remote bridges, and unproven peers are refused by runtime profile
 * policy, grant check, and handler check.
 */

/** Only the daemon's proven owner holds it. */
export const CORE_AGENT_CLAUDE_WORKER_GRANTS = {
  host: 'core.agent.claudeWorker.host',
} as const;

export const CORE_AGENT_CLAUDE_WORKER_MAX_PROMPT_BYTES = 512 * 1024;
export const CORE_AGENT_CLAUDE_WORKER_MAX_SCHEMA_BYTES = 128 * 1024;
export const CORE_AGENT_CLAUDE_WORKER_MAX_ALLOWANCES = 128;
export const CORE_AGENT_CLAUDE_WORKER_MAX_TIMEOUT_MS = 30 * 60 * 1000;
export const CORE_AGENT_CLAUDE_WORKER_MAX_STARTUP_TIMEOUT_MS = 5 * 60 * 1000;
export const CORE_AGENT_CLAUDE_WORKER_MAX_ENV_ENTRIES = 32;
export const CORE_AGENT_CLAUDE_WORKER_MAX_LIST_ITEMS = 512;

const id = z.string().min(1).max(512);
const boundedPrompt = z
  .string()
  .refine(
    (text) =>
      text.length <= CORE_AGENT_CLAUDE_WORKER_MAX_PROMPT_BYTES &&
      utf8ByteLength(text) <= CORE_AGENT_CLAUDE_WORKER_MAX_PROMPT_BYTES,
    'Claude worker prompt exceeds 512 KiB',
  );

export const CoreAgentClaudeWorkerStatusSchema = z.enum([
  'queued',
  'starting',
  'running',
  'success',
  'failure',
  'interrupted',
  'cancelled',
]);
export type CoreAgentClaudeWorkerStatus = z.output<
  typeof CoreAgentClaudeWorkerStatusSchema
>;

export const CoreAgentClaudeWorkerScopeSchema = z
  .strictObject({
    projectId: id.optional(),
    worktreeId: id.optional(),
    chatId: id.optional(),
    rootId: id.optional(),
  })
  .refine((scope) => {
    const hasProject = scope.projectId !== undefined;
    const hasWorktree = scope.worktreeId !== undefined;
    if (hasProject !== hasWorktree) return false;
    if (scope.rootId !== undefined && !hasProject) return false;
    return true;
  }, 'Checkout scope must provide both projectId and worktreeId (or omit projectId, worktreeId, and rootId for an unscoped run).');
export type CoreAgentClaudeWorkerScope = z.output<
  typeof CoreAgentClaudeWorkerScopeSchema
>;

export const CoreAgentClaudeWorkerPermissionSchema = z.strictObject({
  permissionMode: z
    .enum(['plan', 'bypassPermissions', 'acceptEdits'])
    .optional(),
  allowDangerouslySkipPermissions: z.boolean().optional(),
  tools: z.array(z.string().min(1).max(128)).max(128).optional(),
  allowedTools: z.array(z.string().min(1).max(128)).max(128).optional(),
  disallowedTools: z.array(z.string().min(1).max(128)).max(128).optional(),
});
export type CoreAgentClaudeWorkerPermission = z.output<
  typeof CoreAgentClaudeWorkerPermissionSchema
>;

export const CoreAgentClaudeWorkerApprovalSchema = z.strictObject({
  mode: z.enum(['ask', 'auto', 'full-access']),
  planMode: z.boolean(),
  allowances: z
    .array(z.enum(WORKER_AGENT_CLAUDE_WORKER_APPROVAL_ALLOWANCES))
    .max(CORE_AGENT_CLAUDE_WORKER_MAX_ALLOWANCES)
    .optional(),
});
export type CoreAgentClaudeWorkerApproval = z.output<
  typeof CoreAgentClaudeWorkerApprovalSchema
>;

export const CoreAgentClaudeWorkerThinkingSchema = z.strictObject({
  effort: z.string().min(1).max(64).optional(),
  ultracode: z.boolean().optional(),
});
export type CoreAgentClaudeWorkerThinking = z.output<
  typeof CoreAgentClaudeWorkerThinkingSchema
>;

export const CoreAgentClaudeWorkerStageParamsSchema = z.strictObject({
  kind: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  label: z.string().min(1).max(256),
  scope: CoreAgentClaudeWorkerScopeSchema,
  systemPrompt: boundedPrompt.optional(),
  prompt: boundedPrompt.refine(
    (text) => text.length > 0,
    'Claude worker prompt must not be empty',
  ),
  /**
   * Optional JSON-encoded JSON Schema object advertised as
   * `ReportStructuredResult`'s input schema and validated fail-closed on
   * report.
   */
  structuredOutputSchemaJson: z
    .string()
    .min(2)
    .refine(
      (text) =>
        text.length <= CORE_AGENT_CLAUDE_WORKER_MAX_SCHEMA_BYTES &&
        utf8ByteLength(text) <= CORE_AGENT_CLAUDE_WORKER_MAX_SCHEMA_BYTES,
      'Claude worker structured output schema exceeds 128 KiB',
    )
    .optional(),
  model: z.string().min(1).max(WORKER_AGENT_HELPER_MODEL_MAX).optional(),
  thinking: CoreAgentClaudeWorkerThinkingSchema.optional(),
  permission: CoreAgentClaudeWorkerPermissionSchema.optional(),
  approval: CoreAgentClaudeWorkerApprovalSchema.optional(),
  memoryExposure: z.enum(['read-write', 'read-only', 'none']).optional(),
  /**
   * Must be omitted or empty until B3b lands: non-empty values are refused
   * explicitly with `core.agent.claudeWorker.settingSourcesUnsupported`.
   */
  settingSources: z
    .array(z.enum(['user', 'project', 'local']))
    .max(3)
    .optional(),
  /**
   * Must be omitted or empty until B3b lands: non-empty values are refused
   * explicitly with `core.agent.claudeWorker.pluginsUnsupported`.
   */
  pluginSelections: z.array(z.string().min(1).max(256)).max(64).optional(),
  maxTurns: z.int().min(1).max(200).optional(),
  timeoutMs: z
    .int()
    .min(1_000)
    .max(CORE_AGENT_CLAUDE_WORKER_MAX_TIMEOUT_MS)
    .optional(),
  startupTimeoutMs: z
    .int()
    .min(1_000)
    .max(CORE_AGENT_CLAUDE_WORKER_MAX_STARTUP_TIMEOUT_MS)
    .optional(),
  rtkEnabled: z.boolean().optional(),
  preventClaudeNativeCaffeinate: z.boolean().optional(),
  suppressNativeAutoMemory: z.boolean().optional(),
  /**
   * Tier-3 provider routing overrides only (filtered by B3a-v2's closed
   * `CLAUDE_WORKER_PROVIDER_ROUTING_ENV` allowlist).
   */
  claudeEnvOverride: boundedRecord(
    z.record(z.string().min(1).max(128), z.string().max(4096)),
    CORE_AGENT_CLAUDE_WORKER_MAX_ENV_ENTRIES,
  ).optional(),
});
export type CoreAgentClaudeWorkerStageParams = z.output<
  typeof CoreAgentClaudeWorkerStageParamsSchema
>;

export const CoreAgentClaudeWorkerStageResultSchema = z.strictObject({
  workerRunId: id,
});
export type CoreAgentClaudeWorkerStageResult = z.output<
  typeof CoreAgentClaudeWorkerStageResultSchema
>;

export const CoreAgentClaudeWorkerCancelParamsSchema = z
  .strictObject({
    workerId: id.optional(),
    workerRunId: id.optional(),
    _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
  })
  .refine(
    (value) => value.workerId !== undefined || value.workerRunId !== undefined,
    'Either workerId or workerRunId is required',
  );
export type CoreAgentClaudeWorkerCancelParams = z.output<
  typeof CoreAgentClaudeWorkerCancelParamsSchema
>;

export const CoreAgentClaudeWorkerCancelResultSchema = z.strictObject({
  workerId: id,
  workerRunId: id,
  cancelled: z.boolean(),
  status: CoreAgentClaudeWorkerStatusSchema,
});
export type CoreAgentClaudeWorkerCancelResult = z.output<
  typeof CoreAgentClaudeWorkerCancelResultSchema
>;

export const CoreAgentClaudeWorkerGetParamsSchema = z
  .strictObject({
    workerId: id.optional(),
    workerRunId: id.optional(),
  })
  .refine(
    (value) => value.workerId !== undefined || value.workerRunId !== undefined,
    'Either workerId or workerRunId is required',
  );
export type CoreAgentClaudeWorkerGetParams = z.output<
  typeof CoreAgentClaudeWorkerGetParamsSchema
>;

export const CoreAgentClaudeWorkerSnapshotSchema = z.strictObject({
  workerId: id,
  workerRunId: id,
  kind: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  label: z.string().min(1).max(256),
  status: CoreAgentClaudeWorkerStatusSchema,
  startedAt: z.int().min(0),
  finishedAt: z.int().min(0).optional(),
  projectId: id.optional(),
  worktreeId: id.optional(),
  chatId: id.optional(),
  terminalId: id.optional(),
  model: z.string().min(1).max(WORKER_AGENT_HELPER_MODEL_MAX).optional(),
  reason: z.enum(WORKER_AGENT_CLAUDE_WORKER_FAILURE_REASONS).optional(),
  error: z.string().max(512).optional(),
  canRetry: z.boolean(),
});
export type CoreAgentClaudeWorkerSnapshot = z.output<
  typeof CoreAgentClaudeWorkerSnapshotSchema
>;

export const CoreAgentClaudeWorkerGetResultSchema = z.strictObject({
  worker: CoreAgentClaudeWorkerSnapshotSchema,
});
export type CoreAgentClaudeWorkerGetResult = z.output<
  typeof CoreAgentClaudeWorkerGetResultSchema
>;

export const CoreAgentClaudeWorkerListParamsSchema = z.strictObject({
  /**
   * When true, includes retained settled workers alongside unsettled
   * (`queued` | `starting` | `running`) workers. Defaults to false, matching
   * `workers:list`'s active-card contract.
   */
  includeSettled: z.boolean().optional(),
});
export type CoreAgentClaudeWorkerListParams = z.output<
  typeof CoreAgentClaudeWorkerListParamsSchema
>;

export const CoreAgentClaudeWorkerListResultSchema = z.strictObject({
  workers: z
    .array(CoreAgentClaudeWorkerSnapshotSchema)
    .max(CORE_AGENT_CLAUDE_WORKER_MAX_LIST_ITEMS),
});
export type CoreAgentClaudeWorkerListResult = z.output<
  typeof CoreAgentClaudeWorkerListResultSchema
>;

export const CoreAgentClaudeWorkerRetryParamsSchema = z
  .strictObject({
    workerId: id.optional(),
    workerRunId: id.optional(),
    /**
     * CAN-9909: restart a queued or running worker in place (same workerId
     * and workerRunId, its awaiting result callers kept). Refuses a settled
     * worker with `core.agent.claudeWorker.notRetryable`; without it only a
     * settled failed, interrupted or cancelled worker is retried as a new one.
     */
    inPlace: z.literal(true).optional(),
  })
  .refine(
    (value) => value.workerId !== undefined || value.workerRunId !== undefined,
    'Either workerId or workerRunId is required',
  );
export type CoreAgentClaudeWorkerRetryParams = z.output<
  typeof CoreAgentClaudeWorkerRetryParamsSchema
>;

export const CoreAgentClaudeWorkerRetryResultSchema = z.strictObject({
  workerId: id,
  workerRunId: id,
  previousWorkerId: id,
  previousWorkerRunId: id,
  worker: CoreAgentClaudeWorkerSnapshotSchema,
});
export type CoreAgentClaudeWorkerRetryResult = z.output<
  typeof CoreAgentClaudeWorkerRetryResultSchema
>;

export const CoreAgentClaudeWorkerPatchSchema = z.strictObject({
  status: CoreAgentClaudeWorkerStatusSchema.optional(),
  terminalId: id.optional(),
  startedAt: z.int().min(0).optional(),
  finishedAt: z.int().min(0).optional(),
  model: z.string().min(1).max(WORKER_AGENT_HELPER_MODEL_MAX).optional(),
  reason: z.enum(WORKER_AGENT_CLAUDE_WORKER_FAILURE_REASONS).optional(),
  error: z.string().max(512).optional(),
  canRetry: z.boolean().optional(),
});
export type CoreAgentClaudeWorkerPatch = z.output<
  typeof CoreAgentClaudeWorkerPatchSchema
>;

export const CoreAgentClaudeWorkerEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});
export type CoreAgentClaudeWorkerEventsParams = z.output<
  typeof CoreAgentClaudeWorkerEventsParamsSchema
>;

export const CoreAgentClaudeWorkerEventsOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});
export type CoreAgentClaudeWorkerEventsOpenResult = z.output<
  typeof CoreAgentClaudeWorkerEventsOpenResultSchema
>;

export const CoreAgentClaudeWorkerEventsItemSchema = z.discriminatedUnion(
  'type',
  [
    z.strictObject({
      type: z.literal('started'),
      worker: CoreAgentClaudeWorkerSnapshotSchema,
    }),
    z.strictObject({
      type: z.literal('updated'),
      workerId: id,
      workerRunId: id,
      patch: CoreAgentClaudeWorkerPatchSchema,
    }),
    z.strictObject({
      type: z.literal('exited'),
      workerId: id,
      workerRunId: id,
      status: CoreAgentClaudeWorkerStatusSchema,
      finishedAt: z.int().min(0).optional(),
      reason: z.enum(WORKER_AGENT_CLAUDE_WORKER_FAILURE_REASONS).optional(),
      error: z.string().max(512).optional(),
      canRetry: z.boolean(),
    }),
  ],
);
export type CoreAgentClaudeWorkerEventsItem = z.output<
  typeof CoreAgentClaudeWorkerEventsItemSchema
>;

export const CORE_AGENT_CLAUDE_WORKER_ERROR_CODES = [
  'core.agent.claudeWorker.pluginsUnsupported',
  'core.agent.claudeWorker.settingSourcesUnsupported',
  'core.agent.claudeWorker.idempotencyKeyReused',
  'core.agent.claudeWorker.notFound',
  'core.agent.claudeWorker.notRetryable',
  'core.agent.claudeWorker.disabled',
  'core.agent.claudeWorker.signInRequired',
  'core.agent.claudeWorker.signInUnchecked',
  'core.agent.claudeWorker.signInUnsupported',
  'core.agent.claudeWorker.scopeUnavailable',
  'core.agent.claudeWorker.unavailable',
] as const;

const coreError = inherentOperationErrorSchema(
  CORE_AGENT_CLAUDE_WORKER_ERROR_CODES,
);
// Keyed instructions replay with `same_idempotency_key`; the dispatcher emits
// that directive (e.g. on deadline), so their error schema must accept it.
const keyedCoreError = keyedOperationErrorSchema(
  CORE_AGENT_CLAUDE_WORKER_ERROR_CODES,
);

export const CoreAgentClaudeWorkerEventsEndSchema =
  CanopyStreamEndSchema.extend({
    error: coreError.nullable(),
  });
export type CoreAgentClaudeWorkerEventsEnd = z.output<
  typeof CoreAgentClaudeWorkerEventsEndSchema
>;

const coreBase = {
  plane: 'core',
  domain: 'agent',
  version: 1,
  placement: 'core-only',
  requiredGrants: [CORE_AGENT_CLAUDE_WORKER_GRANTS.host],
} as const;

export const CORE_AGENT_CLAUDE_WORKER_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.agent.claudeWorker.stage': defineCanopyInstruction({
      ...coreBase,
      idempotency: 'keyed',
      params: CoreAgentClaudeWorkerStageParamsSchema,
      result: CoreAgentClaudeWorkerStageResultSchema,
      error: keyedCoreError,
    }),
    'core.agent.claudeWorker.cancel': defineCanopyInstruction({
      ...coreBase,
      idempotency: 'inherent',
      params: CoreAgentClaudeWorkerCancelParamsSchema,
      result: CoreAgentClaudeWorkerCancelResultSchema,
      error: coreError,
    }),
    'core.agent.claudeWorker.retry': defineCanopyInstruction({
      ...coreBase,
      idempotency: 'keyed',
      params: CoreAgentClaudeWorkerRetryParamsSchema,
      result: CoreAgentClaudeWorkerRetryResultSchema,
      error: keyedCoreError,
    }),
  });

export const CORE_AGENT_CLAUDE_WORKER_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.agent.claudeWorker.get': defineCanopyQuery({
      ...coreBase,
      idempotency: 'inherent',
      params: CoreAgentClaudeWorkerGetParamsSchema,
      result: CoreAgentClaudeWorkerGetResultSchema,
      error: coreError,
    }),
    'core.agent.claudeWorker.list': defineCanopyQuery({
      ...coreBase,
      idempotency: 'inherent',
      params: CoreAgentClaudeWorkerListParamsSchema,
      result: CoreAgentClaudeWorkerListResultSchema,
      error: coreError,
    }),
  });

export const CORE_AGENT_CLAUDE_WORKER_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.agent.claudeWorker.events': defineCanopyStream({
      ...coreBase,
      idempotency: 'inherent',
      params: CoreAgentClaudeWorkerEventsParamsSchema,
      openResult: CoreAgentClaudeWorkerEventsOpenResultSchema,
      item: CoreAgentClaudeWorkerEventsItemSchema,
      end: CoreAgentClaudeWorkerEventsEndSchema,
      error: coreError,
    }),
  });
