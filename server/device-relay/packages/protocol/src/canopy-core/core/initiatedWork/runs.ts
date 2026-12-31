import { z } from 'zod';

import { CORE_HOOK_SOURCE_ORIGINS } from './sources';
import type { OperationOriginKind } from '../operation/schemas';

export const CORE_INITIATED_WORK_RUN_KIND = 'core.initiatedWork.run';
export const CORE_INITIATED_WORK_DAEMON_HOOK_RUN_KIND =
  'core.initiatedWork.daemonHookRun';

const id = z.string().min(1).max(512);
const timestamp = z.iso.datetime({ offset: true });

export const INITIATED_WORK_GATES = [
  'dedup',
  'pause',
  'splitLock',
  'activePr',
  'deletionFence',
  'owner',
  'executionContext',
  'busyTarget',
  'client',
  'commandGate',
] as const;
export const InitiatedWorkGateSchema = z.enum(INITIATED_WORK_GATES);
export type InitiatedWorkGate = z.output<typeof InitiatedWorkGateSchema>;

export const INITIATED_WORK_GATE_DECISIONS = [
  'passed',
  'waited',
  'skipped',
  'refused',
  'failed',
  'cancelled',
] as const;
export const InitiatedWorkGateDecisionSchema = z.enum(
  INITIATED_WORK_GATE_DECISIONS,
);
export type InitiatedWorkGateDecision = z.output<
  typeof InitiatedWorkGateDecisionSchema
>;

export const InitiatedWorkGateOutcomeSchema = z.strictObject({
  gate: InitiatedWorkGateSchema,
  decision: InitiatedWorkGateDecisionSchema,
  decidedAt: timestamp,
  message: z.string().min(1).max(4_096).optional(),
  actionIndex: z.int().min(0).optional(),
});
export type InitiatedWorkGateOutcome = z.output<
  typeof InitiatedWorkGateOutcomeSchema
>;

export const INITIATED_WORK_ARTIFACT_KINDS = [
  'runLog',
  'chat',
  'pipelineExecution',
] as const;

export const InitiatedWorkArtifactSchema = z.strictObject({
  kind: z.enum(INITIATED_WORK_ARTIFACT_KINDS),
  id,
  actionIndex: z.int().min(0).optional(),
});
export type InitiatedWorkArtifact = z.output<
  typeof InitiatedWorkArtifactSchema
>;

export const InitiatedWorkRunResultSchema = z.strictObject({
  status: z.enum(['succeeded', 'failed', 'timedOut', 'stopped']),
  exitCode: z.int().nullable(),
  durationMs: z.int().min(0),
});
export type InitiatedWorkRunResult = z.output<
  typeof InitiatedWorkRunResultSchema
>;

export const InitiatedWorkRunRecordSchema = z.strictObject({
  disposition: z.enum(['ran', 'skipped', 'refused']),
  gates: z.array(InitiatedWorkGateOutcomeSchema).max(64),
  artifacts: z.array(InitiatedWorkArtifactSchema).max(256),
  result: InitiatedWorkRunResultSchema.nullable(),
});
export type InitiatedWorkRunRecord = z.output<
  typeof InitiatedWorkRunRecordSchema
>;

export const QueuedHookChatBindingSchema = z.strictObject({
  sourceDigest: z.string().regex(/^[0-9a-f]{64}$/),
  uniqueSource: z.boolean().optional(),
  definitionSource: z.enum(CORE_HOOK_SOURCE_ORIGINS).optional(),
  conditionDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  promptDigest: z.string().regex(/^[0-9a-f]{64}$/),
  planMode: z.boolean(),
});

export const InitiatedWorkHookOriginContextSchema = z.strictObject({
  chatBinding: QueuedHookChatBindingSchema.optional(),
  triggerName: z.string().min(1).max(512),
  target: z.enum(['project', 'workspace-root', 'workspace-repo']),
  repoId: id.optional(),
  invocation: z.enum(['automatic', 'manual']),
  pause: z.enum(['enforce', 'bypass']).optional(),
  pullRequest: z
    .strictObject({
      repository: z.string().min(1).max(512),
      number: z.int().min(1),
    })
    .optional(),
  projectOwner: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('personal') }),
    z.strictObject({ kind: z.literal('organization'), organizationId: id }),
    z.strictObject({ kind: z.literal('unknown') }),
  ]),
});
export type InitiatedWorkHookOriginContext = z.output<
  typeof InitiatedWorkHookOriginContextSchema
>;

export const CORE_INITIATED_WORK_HOOK_RUN_CAUSE_KIND =
  'core.initiatedWork.hookRunCause';

export const HookRunCauseSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('person') }),
  z.strictObject({
    kind: z.literal('pullRequestEvent'),
    triggerName: z.string().min(1).max(512),
    repository: z.string().min(1).max(512),
    number: z.int().min(1),
  }),
  z.strictObject({ kind: z.literal('workflow'), executionId: id }),
]);
export type HookRunCause = z.output<typeof HookRunCauseSchema>;

export const INITIATED_WORK_CODE_GRAPH_SCHEDULER_SOURCE =
  'code-graph.scheduler';

export const InitiatedWorkCodeGraphBuildOriginContextSchema = z.strictObject({
  trigger: z.enum(['worktree-created', 'refresh']),
  refreshSource: z.string().min(1).max(128),
});
export type InitiatedWorkCodeGraphBuildOriginContext = z.output<
  typeof InitiatedWorkCodeGraphBuildOriginContextSchema
>;

export const INITIATED_WORK_CODE_GRAPH_BASE_MAINTENANCE_SOURCE =
  'code-graph.base-maintenance';

export const InitiatedWorkCodeGraphBaseMaintenanceOriginContextSchema =
  z.strictObject({
    trigger: z.literal('maintenance'),
    repositoryCount: z.number().int().min(0).max(1_000),
  });
export type InitiatedWorkCodeGraphBaseMaintenanceOriginContext = z.output<
  typeof InitiatedWorkCodeGraphBaseMaintenanceOriginContextSchema
>;

export const INITIATED_WORK_PIPELINE_TRANSIENT_RETRY_SOURCE =
  'pipeline.transient-retry';

export const InitiatedWorkPipelineTransientRetryOriginContextSchema =
  z.strictObject({
    executionId: z.string().min(1).max(256),
    statusReasonIds: z.array(z.uuid()).min(1).max(256),
    attempt: z.number().int().min(1).max(64),
    notBefore: z.iso.datetime({ offset: true }),
    stepAttempts: z
      .array(
        z.strictObject({
          step: z.string().regex(/^[0-9a-f]{16}$/),
          used: z.number().int().min(0).max(64),
          scheduled: z.boolean(),
        }),
      )
      .max(256),
  });
export type InitiatedWorkPipelineTransientRetryOriginContext = z.output<
  typeof InitiatedWorkPipelineTransientRetryOriginContextSchema
>;

export const CORE_INITIATED_WORK_HOOK_CHAT_KIND = 'core.initiatedWork.hookChat';

export const InitiatedWorkHookChatOutcomeSchema = z.strictObject({
  chatId: id,
  userMessageId: id,
  accepted: z.boolean(),
  reason: z.enum(['returned', 'removed', 'cancelled']).optional(),
});
export type InitiatedWorkHookChatOutcome = z.output<
  typeof InitiatedWorkHookChatOutcomeSchema
>;

export const CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND =
  'core.initiatedWork.queuedHookChat';
export const CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND =
  'core.initiatedWork.queuedHookPipeline';

export const InitiatedWorkQueuedHookOutcomeSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('chat'),
      chatId: id,
      result: z.enum(['started', 'already_started', 'removed']),
    }),
    z.strictObject({
      kind: z.literal('pipeline'),
      executionId: id,
      result: z.literal('started'),
    }),
  ],
);
export type InitiatedWorkQueuedHookOutcome = z.output<
  typeof InitiatedWorkQueuedHookOutcomeSchema
>;

export const CORE_INITIATED_WORK_RUN_ERROR_CODES = [
  'core.initiatedWork.gate.dedup',
  'core.initiatedWork.gate.pause',
  'core.initiatedWork.gate.splitLock',
  'core.initiatedWork.gate.activePr',
  'core.initiatedWork.gate.deletionFence',
  'core.initiatedWork.gate.owner',
  'core.initiatedWork.gate.executionContext',
  'core.initiatedWork.gate.busyTarget',
  'core.initiatedWork.gate.client',
  'core.initiatedWork.gate.commandGate',
  'core.initiatedWork.run.failed',
  'core.initiatedWork.run.invalidated',
  'core.initiatedWork.hookChat.failed',
  'core.initiatedWork.hookQueue.invalidated',
  'core.initiatedWork.hookQueue.startFailed',
] as const;
export type CoreInitiatedWorkRunErrorCode =
  (typeof CORE_INITIATED_WORK_RUN_ERROR_CODES)[number];

export const INITIATED_WORK_NO_CLIENT_POLICIES = {
  client: { default: 'headless' },
  hook: {
    default: 'headless',
    command: 'headless',
    pipeline: 'headless',
    chat: 'headless',
  },
  automation: { default: 'headless' },
  watcher: { default: 'headless' },
  system: { default: 'headless' },
  delegation: { default: 'headless' },
} as const satisfies Record<
  OperationOriginKind,
  Readonly<Record<string, InitiatedWorkNoClientPolicy>>
>;
export type InitiatedWorkNoClientPolicy = 'headless' | 'defer';

export function initiatedWorkNoClientPolicy(
  origin: OperationOriginKind,
  actionKind?: string,
): InitiatedWorkNoClientPolicy {
  const policies: Readonly<Record<string, InitiatedWorkNoClientPolicy>> =
    INITIATED_WORK_NO_CLIENT_POLICIES[origin];
  return (
    (actionKind !== undefined ? policies[actionKind] : undefined) ??
    policies.default ??
    'headless'
  );
}

export function initiatedWorkGateErrorCode(
  gate: InitiatedWorkGate,
): CoreInitiatedWorkRunErrorCode {
  return `core.initiatedWork.gate.${gate}`;
}

export function parseInitiatedWorkRunRecord(
  value: unknown,
): InitiatedWorkRunRecord | null {
  const parsed = InitiatedWorkRunRecordSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
