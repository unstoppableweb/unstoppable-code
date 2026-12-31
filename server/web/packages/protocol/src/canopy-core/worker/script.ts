import { z } from 'zod';
import { AppErrorErrnoSchema } from '../../app-errors/primitives';
import {
  ExecutionSecretBindingsSchema,
  WORKER_EXECUTION_SECRET_ERROR_CODES,
} from './execution-secrets';

import {
  CORE_SCRIPT_LIFECYCLE_ROLES,
  CoreScriptCommandSchema,
  CoreScriptCommandShellSchema,
  CoreScriptDevServerPatternSchema,
  MAX_SCRIPT_TIMEOUT_SECONDS,
} from '../script-values';
import { CanopyQueryRequestMetadataSchema } from '../common';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';

export const WORKER_SCRIPT_MAX_TAIL_LINES = 2_000;

export const WORKER_SCRIPT_GRANTS = {
  execute: 'worker.script.execute',
  read: 'worker.script.read',
} as const;

export const WORKER_SCRIPT_ERROR_CODES = [
  'worker.script.contextUnavailable',
  'worker.script.executionInProgress',
  'worker.script.idempotencyKeyReused',
  'worker.script.placementUnreachable',
  'worker.script.notOrphaned',
  'worker.script.confirmationRequired',
  'worker.script.groupChanged',
  'worker.script.notOwner',
  'worker.script.daemonUnavailable',
  'worker.script.outcomeUnknown',
  ...WORKER_EXECUTION_SECRET_ERROR_CODES,
] as const;

export type WorkerScriptErrorCode = (typeof WORKER_SCRIPT_ERROR_CODES)[number];

const id = z.string().min(1).max(512);

export const WORKER_SCRIPT_GROUP_MAX_MEMBERS = 64;

export const WorkerScriptScopeSchema = z.strictObject({
  authorityId: id.optional(),
  targetId: id.optional(),
  workspaceId: id,
  worktreeId: id,
});
export type WorkerScriptScope = z.output<typeof WorkerScriptScopeSchema>;

const environmentKey = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/);

export const WorkerScriptContextSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('project') }),
  z.strictObject({ kind: z.literal('workspace-root') }),
  z.strictObject({ kind: z.literal('workspace-repo'), repoId: id }),
  z.strictObject({
    kind: z.literal('shared-container'),
    repoId: id,
    environmentKeys: z.array(environmentKey).max(256),
  }),
  z.strictObject({ kind: z.literal('automation-home') }),
]);
export type WorkerScriptContext = z.output<typeof WorkerScriptContextSchema>;

export const WORKER_SCRIPT_INVOCATIONS = [
  'automatic-setup',
  'manual-run',
  'manual-lifecycle',
  'workspace-lifecycle',
] as const;

export const WorkerScriptDescriptorSchema = z.strictObject({
  scriptKey: z.string().min(1).max(1024),
  scriptName: z.string().min(1).max(512),
  label: z.string().max(1024),
  command: z.string().max(65_536),
  lifecycle: z.enum(CORE_SCRIPT_LIFECYCLE_ROLES),
  target: z.enum(['project', 'workspace-repo', 'workspace-root']),
  repoId: id.optional(),
  repoName: z.string().max(1024).optional(),
  devServerPattern: CoreScriptDevServerPatternSchema.optional(),
  shell: CoreScriptCommandShellSchema.optional(),
  interactive: z.literal(true).optional(),
});
export type WorkerScriptDescriptor = z.output<
  typeof WorkerScriptDescriptorSchema
>;

export const WorkerScriptExecuteParamsSchema = z
  .strictObject({
    scope: WorkerScriptScopeSchema.partial({
      workspaceId: true,
      worktreeId: true,
    }),
    executionId: id,
    context: WorkerScriptContextSchema,
    command: CoreScriptCommandSchema,
    shell: CoreScriptCommandShellSchema.optional(),
    shellStartup: z.enum(['interactive', 'login']),
    timeoutMs: z
      .int()
      .min(1)
      .max(MAX_SCRIPT_TIMEOUT_SECONDS * 1000)
      .nullable(),
    priority: z.enum(['normal', 'background']),
    terminal: z
      .strictObject({ title: z.string().min(1).max(1024).optional() })
      .optional(),
    record: z
      .strictObject({
        script: WorkerScriptDescriptorSchema,
        invocation: z.enum(WORKER_SCRIPT_INVOCATIONS),
      })
      .optional(),
    secrets: ExecutionSecretBindingsSchema.optional(),
  })
  .superRefine((params, context) => {
    const scoped =
      params.scope.workspaceId !== undefined &&
      params.scope.worktreeId !== undefined;
    if (!scoped && (params.context.kind !== 'automation-home' || params.record))
      context.addIssue({
        code: 'custom',
        path: ['scope'],
        message: 'This run needs a workspace and worktree.',
      });
    if (params.terminal && !params.record)
      context.addIssue({
        code: 'custom',
        path: ['terminal'],
        message: 'A terminal-backed run is kept in the run log.',
      });
  });
export type WorkerScriptExecuteParams = z.output<
  typeof WorkerScriptExecuteParamsSchema
>;

const exitCode = z.int().nullable();

export const WorkerScriptExecuteResultSchema = z.strictObject({
  executionId: id,
  status: z.enum(['success', 'failed', 'cancelled']),
  exitCode,
  timedOut: z.boolean(),
  durationMs: z.int().nonnegative(),
  outputBytes: z.int().nonnegative(),
  outputTruncated: z.boolean(),
  recorded: z.boolean(),
  logTruncated: z
    .strictObject({ errno: AppErrorErrnoSchema.optional() })
    .optional(),
});
export type WorkerScriptExecuteResult = z.output<
  typeof WorkerScriptExecuteResultSchema
>;

export const WORKER_SCRIPT_EXECUTION_STATUSES = [
  'running',
  'success',
  'failed',
  'cancelled',
  'lost',
  'orphaned',
] as const;

export const WorkerScriptExecutionSchema = z.strictObject({
  executionId: id,
  script: WorkerScriptDescriptorSchema,
  invocation: z.enum(WORKER_SCRIPT_INVOCATIONS),
  status: z.enum(WORKER_SCRIPT_EXECUTION_STATUSES),
  startedAt: z.iso.datetime({ offset: true }),
  completedAt: z.iso.datetime({ offset: true }).nullable(),
  exitCode,
  timedOut: z.boolean(),
  durationMs: z.int().nonnegative(),
  pid: z.int().min(2).optional(),
  lostFrom: z.literal('unrecorded').optional(),
  orphanIdentity: z.enum(['recorded', 'unverifiable']).optional(),
});
export type WorkerScriptExecution = z.output<
  typeof WorkerScriptExecutionSchema
>;

const tailLines = z.int().min(0).max(WORKER_SCRIPT_MAX_TAIL_LINES);

export const WorkerScriptExecutionGetParamsSchema = z.strictObject({
  scope: WorkerScriptScopeSchema,
  scriptKey: z.string().min(1).max(1024),
  tailLines: tailLines.optional(),
});
export type WorkerScriptExecutionGetParams = z.output<
  typeof WorkerScriptExecutionGetParamsSchema
>;

const executionLog = z.strictObject({
  execution: WorkerScriptExecutionSchema,
  lines: z.array(z.string()).max(WORKER_SCRIPT_MAX_TAIL_LINES),
});

export const WorkerScriptExecutionGetResultSchema = z.strictObject({
  run: executionLog.nullable(),
});
export type WorkerScriptExecutionGetResult = z.output<
  typeof WorkerScriptExecutionGetResultSchema
>;

export const WorkerScriptExecutionListParamsSchema = z.strictObject({
  scope: WorkerScriptScopeSchema,
  tailLines: tailLines.optional(),
});
export type WorkerScriptExecutionListParams = z.output<
  typeof WorkerScriptExecutionListParamsSchema
>;

export const WorkerScriptExecutionListResultSchema = z.strictObject({
  runs: z.array(executionLog),
});
export type WorkerScriptExecutionListResult = z.output<
  typeof WorkerScriptExecutionListResultSchema
>;

export const WorkerScriptExecutionCancelParamsSchema = z.strictObject({
  scope: WorkerScriptScopeSchema,
  scriptKey: z.string().min(1).max(1024),
  executionId: id.optional(),
  drain: z.literal(true).optional(),
});
export type WorkerScriptExecutionCancelParams = z.output<
  typeof WorkerScriptExecutionCancelParamsSchema
>;

export const WorkerScriptExecutionCancelResultSchema = z.strictObject({
  stopped: z.array(WorkerScriptExecuteResultSchema),
});
export type WorkerScriptExecutionCancelResult = z.output<
  typeof WorkerScriptExecutionCancelResultSchema
>;

export const WorkerScriptExecutionClearParamsSchema = z.strictObject({
  scope: WorkerScriptScopeSchema,
  scriptKey: z.string().min(1).max(1024),
  executionId: id,
});
export type WorkerScriptExecutionClearParams = z.output<
  typeof WorkerScriptExecutionClearParamsSchema
>;

export const WorkerScriptExecutionClearResultSchema = z.strictObject({
  cleared: z.boolean(),
});
export type WorkerScriptExecutionClearResult = z.output<
  typeof WorkerScriptExecutionClearResultSchema
>;

export const WorkerScriptExecutionStopParamsSchema = z.strictObject({
  scope: WorkerScriptScopeSchema,
  scriptKey: z.string().min(1).max(1024),
  executionId: id,
  mode: z.enum(['stop', 'force', 'force_group']),
  confirmed: z.literal(true).optional(),
  members: z
    .array(
      z.strictObject({
        pid: z.int().min(2),
        startIdentity: z.string().min(1).max(256),
      }),
    )
    .min(1)
    .max(WORKER_SCRIPT_GROUP_MAX_MEMBERS)
    .optional(),
});
export type WorkerScriptExecutionStopParams = z.output<
  typeof WorkerScriptExecutionStopParamsSchema
>;

export const WorkerScriptExecutionStopResultSchema = z.strictObject({
  outcome: z.enum([
    'stopped',
    'still_running',
    'gone',
    'not_same',
    'unverifiable',
    'group_remains',
  ]),
  members: z
    .array(
      z.strictObject({
        pid: z.int().min(2),
        outcome: z.enum([
          'stopped',
          'killed',
          'gone',
          'not_same',
          'still_running',
        ]),
      }),
    )
    .max(WORKER_SCRIPT_GROUP_MAX_MEMBERS)
    .optional(),
});
export type WorkerScriptExecutionStopResult = z.output<
  typeof WorkerScriptExecutionStopResultSchema
>;

export const WorkerScriptExecutionGroupMembersParamsSchema = z.strictObject({
  scope: WorkerScriptScopeSchema,
  scriptKey: z.string().min(1).max(1024),
  executionId: id,
});
export type WorkerScriptExecutionGroupMembersParams = z.output<
  typeof WorkerScriptExecutionGroupMembersParamsSchema
>;

export const WorkerScriptExecutionGroupMembersResultSchema = z.strictObject({
  state: z.enum(['listed', 'not_group', 'unverifiable']),
  offerable: z.boolean(),
  members: z
    .array(
      z.strictObject({
        pid: z.int().min(2),
        startIdentity: z.string().min(1).max(256),
        startedAt: z.iso.datetime({ offset: true }),
        command: z.string().max(256),
        carriesRunId: z.boolean(),
      }),
    )
    .max(WORKER_SCRIPT_GROUP_MAX_MEMBERS),
});
export type WorkerScriptExecutionGroupMembersResult = z.output<
  typeof WorkerScriptExecutionGroupMembersResultSchema
>;

export const WorkerScriptQueryErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(WORKER_SCRIPT_ERROR_CODES).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});
export const WorkerScriptInstructionErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(WORKER_SCRIPT_ERROR_CODES).optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const WORKER_SCRIPT_OUTPUT_LINE_MAX_LENGTH = 8_192;
export const WORKER_SCRIPT_OUTPUT_ITEM_MAX_LINES = 500;

export const WorkerScriptExecutionOutputParamsSchema = z.strictObject({
  scope: WorkerScriptScopeSchema,
  executionId: id,
  awaitStart: z.boolean().optional(),
  cursor: z.null().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type WorkerScriptExecutionOutputParams = z.output<
  typeof WorkerScriptExecutionOutputParamsSchema
>;

export const WorkerScriptExecutionOutputOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: z.null(),
});

export const WorkerScriptExecutionOutputItemSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({ kind: z.literal('started') }),
    z.strictObject({
      kind: z.literal('lines'),
      lines: z
        .array(z.string().max(WORKER_SCRIPT_OUTPUT_LINE_MAX_LENGTH))
        .min(1)
        .max(WORKER_SCRIPT_OUTPUT_ITEM_MAX_LINES),
      truncated: z.boolean(),
    }),
    z.strictObject({ kind: z.literal('gap'), droppedLines: z.int().min(1) }),
  ],
);
export type WorkerScriptExecutionOutputItem = z.output<
  typeof WorkerScriptExecutionOutputItemSchema
>;

export const WorkerScriptExecutionOutputEndSchema =
  CanopyStreamEndSchema.extend({
    error: WorkerScriptQueryErrorSchema.nullable(),
  });

export const WORKER_SCRIPT_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'worker',
  {
    'worker.script.execution.get': defineCanopyQuery({
      plane: 'worker',
      domain: 'script',
      version: 1,
      placement: 'target-selectable',
      idempotency: 'inherent',
      requiredGrants: [WORKER_SCRIPT_GRANTS.read],
      params: WorkerScriptExecutionGetParamsSchema,
      result: WorkerScriptExecutionGetResultSchema,
      error: WorkerScriptQueryErrorSchema,
    }),
    'worker.script.execution.groupMembers': defineCanopyQuery({
      plane: 'worker',
      domain: 'script',
      version: 1,
      placement: 'target-selectable',
      idempotency: 'inherent',
      requiredGrants: [WORKER_SCRIPT_GRANTS.read],
      params: WorkerScriptExecutionGroupMembersParamsSchema,
      result: WorkerScriptExecutionGroupMembersResultSchema,
      error: WorkerScriptQueryErrorSchema,
    }),
    'worker.script.execution.list': defineCanopyQuery({
      plane: 'worker',
      domain: 'script',
      version: 1,
      placement: 'target-selectable',
      idempotency: 'inherent',
      requiredGrants: [WORKER_SCRIPT_GRANTS.read],
      params: WorkerScriptExecutionListParamsSchema,
      result: WorkerScriptExecutionListResultSchema,
      error: WorkerScriptQueryErrorSchema,
    }),
  },
);

export const WORKER_SCRIPT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.script.execute': defineCanopyInstruction({
      plane: 'worker',
      domain: 'script',
      version: 1,
      placement: 'target-selectable',
      idempotency: 'keyed',
      requiredGrants: [WORKER_SCRIPT_GRANTS.execute],
      params: WorkerScriptExecuteParamsSchema,
      result: WorkerScriptExecuteResultSchema,
      error: WorkerScriptInstructionErrorSchema,
    }),
    'worker.script.execution.cancel': defineCanopyInstruction({
      plane: 'worker',
      domain: 'script',
      version: 1,
      placement: 'worker-only',
      idempotency: 'keyed',
      requiredGrants: [WORKER_SCRIPT_GRANTS.execute],
      params: WorkerScriptExecutionCancelParamsSchema,
      result: WorkerScriptExecutionCancelResultSchema,
      error: WorkerScriptInstructionErrorSchema,
    }),
    'worker.script.execution.clear': defineCanopyInstruction({
      plane: 'worker',
      domain: 'script',
      version: 1,
      placement: 'worker-only',
      idempotency: 'keyed',
      requiredGrants: [WORKER_SCRIPT_GRANTS.execute],
      params: WorkerScriptExecutionClearParamsSchema,
      result: WorkerScriptExecutionClearResultSchema,
      error: WorkerScriptInstructionErrorSchema,
    }),
    'worker.script.execution.stop': defineCanopyInstruction({
      plane: 'worker',
      domain: 'script',
      version: 1,
      placement: 'worker-only',
      idempotency: 'keyed',
      requiredGrants: [WORKER_SCRIPT_GRANTS.execute],
      params: WorkerScriptExecutionStopParamsSchema,
      result: WorkerScriptExecutionStopResultSchema,
      error: WorkerScriptInstructionErrorSchema,
    }),
  });

export const WORKER_SCRIPT_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'worker',
  {
    'worker.script.execution.output': defineCanopyStream({
      plane: 'worker',
      domain: 'script',
      version: 1,
      placement: 'target-selectable',
      idempotency: 'inherent',
      requiredGrants: [WORKER_SCRIPT_GRANTS.read],
      params: WorkerScriptExecutionOutputParamsSchema,
      openResult: WorkerScriptExecutionOutputOpenResultSchema,
      item: WorkerScriptExecutionOutputItemSchema,
      end: WorkerScriptExecutionOutputEndSchema,
      error: WorkerScriptQueryErrorSchema,
    }),
  },
);
