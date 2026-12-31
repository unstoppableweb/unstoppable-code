import { z } from 'zod';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { boundedRecord } from '../../bounded-record';
import { CanopyChildEnvironmentSchema } from '../../host-execution';
import { CoreAgentPluginSelectionsSchema } from '../agentDefinitions/operations';
import { OperationRecordSchema } from '../operation/schemas';
import { inherentOperationErrorSchema } from '../shared';
import {
  InitiatedWorkQueuedHookOutcomeSchema,
  QueuedHookChatBindingSchema,
} from './runs';
import { CORE_HOOK_SOURCE_ORIGINS, CoreHookActionSchema } from './sources';

export const CORE_HOOK_QUEUE_HOOK_ACTION_REVISION = 2;
export const CORE_HOOK_QUEUE_TERMINAL_REVISION = 3;
export const CORE_HOOK_QUEUE_PLAN_REVISION = 4;
export const CORE_HOOK_QUEUE_CHAT_CONTROLS_REVISION = 5;
export const CORE_HOOK_QUEUE_HOOK_STARTS_REVISION = 6;
export const CORE_HOOK_QUEUE_HOOK_VARIABLES_REVISION = 7;
export const CORE_HOOK_QUEUE_HOOK_ENVIRONMENT_REVISION = 8;
export const CORE_HOOK_QUEUE_LEFT_OUT_LIMITS = {
  names: 4_096,
  nameLength: 1_024,
} as const;
export const CORE_HOOK_QUEUE_TERMINAL_BATCH = { lines: 500, chars: 524_288 };
const BATCH = CORE_HOOK_QUEUE_TERMINAL_BATCH;
export const CORE_HOOK_QUEUE_CHAT_BINDING_REVISION = 4;
export const CORE_HOOK_QUEUE_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  'core.initiatedWork.queue.markStarting': 2,
  'core.initiatedWork.queue.enqueue': CORE_HOOK_QUEUE_CHAT_BINDING_REVISION,
  'core.initiatedWork.queue.hostRequests':
    CORE_HOOK_QUEUE_HOOK_ENVIRONMENT_REVISION,
  'core.initiatedWork.queue.resume': CORE_HOOK_QUEUE_CHAT_CONTROLS_REVISION,
};

export const CORE_HOOK_QUEUE_GRANTS = {
  owner: 'core.initiatedWork.hookQueue.own',
} as const;

export const CORE_HOOK_QUEUE_ERROR_CODES = [
  'core.initiatedWork.hookQueue.invalidated',
  'core.initiatedWork.hookQueue.refused',
  'core.initiatedWork.hookQueue.ownerUnavailable',
] as const;

const ID = z.string().min(1).max(512);
const SHORT = z.string().max(1_024);
const INDEX = z.number().int().min(0).max(10_000);

export const CoreHookQueueRelativePathSchema = z
  .string()
  .max(4_096)
  .refine(
    (path) =>
      !path.startsWith('/') &&
      !path.includes('\\') &&
      !path.includes('\0') &&
      !/^[A-Za-z]:/.test(path) &&
      path.split('/').every((part) => part !== '..'),
    { message: 'Expected a path relative to the worktree.' },
  );

const LocationSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('worktree'),
    path: CoreHookQueueRelativePathSchema,
  }),
  z.strictObject({
    kind: z.literal('plugin'),
    uri: z.string().startsWith('plugin://').max(2_048),
  }),
]);

const IdentitySchema = z.strictObject({
  operationId: ID,
  actionIndex: INDEX,
});

export const CoreHookQueueChatPayloadSchema = z.strictObject({
  portable: z.literal(1),
  identity: IdentitySchema,
  ids: z.strictObject({
    chatId: ID,
    userMessageId: ID,
    queueId: ID,
    hookInfoMessageId: ID,
    unavailablePluginsMessageId: ID,
  }),
  projectId: ID,
  worktreeId: ID,
  prompt: z.string().max(200_000),
  executionContext: SHORT.optional(),
  fileReferences: z
    .array(
      z.strictObject({
        location: LocationSchema,
        displayPath: z.string().max(4_096).optional(),
        repoName: SHORT.optional(),
        kind: SHORT.optional(),
        textStart: z.number().int().min(0).optional(),
      }),
    )
    .max(256)
    .optional(),
  triggerName: SHORT,
  triggeredAt: z.number(),
  model: SHORT,
  providerType: z.enum([
    'claude',
    'codex',
    'ollama',
    'cursor',
    'opencode',
    'copilot',
    'antigravity',
  ]),
  executionHarness: SHORT,
  modelConfig: z.strictObject({
    thinkingLevel: SHORT,
    speed: SHORT,
    fastMode: z.boolean(),
  }),
  retainedCodexSpeed: SHORT.optional(),
  thinkingLevel: SHORT,
  planMode: z.boolean(),
  approvalMode: SHORT.optional(),
  interfaceMode: SHORT.optional(),
  pluginSelections: CoreAgentPluginSelectionsSchema.optional(),
  deferredToolsAllowed: z.boolean().optional(),
  missingPluginDisplays: z.array(SHORT).max(256),
  chatId: ID,
  userMessageId: ID,
  selectedRepoId: ID.optional(),
  autoArchive: z.boolean().optional(),
});
export type CoreHookQueueChatPayload = z.output<
  typeof CoreHookQueueChatPayloadSchema
>;

const InputsSchema = boundedRecord(
  z.record(SHORT, z.string().max(65_536)),
  256,
);

export const CoreHookQueuePipelinePayloadSchema = z.strictObject({
  portable: z.literal(1),
  identity: IdentitySchema,
  projectId: ID,
  worktreeId: ID,
  location: z.strictObject({
    kind: z.literal('worktree'),
    path: CoreHookQueueRelativePathSchema,
  }),
  action: z.strictObject({
    type: z.literal('pipeline'),
    source: z.enum(['bundled', 'curated', 'local', 'project']),
    id: SHORT,
    inputs: InputsSchema.optional(),
    executionContext: SHORT.optional(),
  }),
  pipelineId: SHORT,
  pipelineName: SHORT,
  executionId: ID,
  inputs: InputsSchema.optional(),
  codexSpeed: SHORT,
  triggerSource: z.strictObject({
    kind: z.literal('hook'),
    hook_key: SHORT,
    hook_label: SHORT,
    trigger_name: SHORT,
    target: z.enum(['project', 'workspace-root', 'workspace-repo']),
    action_index: z.number().int(),
    triggered_at: SHORT,
    repo_id: SHORT.optional(),
    repo_name: SHORT.optional(),
  }),
  enqueuedAt: SHORT,
});
export type CoreHookQueuePipelinePayload = z.output<
  typeof CoreHookQueuePipelinePayloadSchema
>;

export const CoreHookQueuePayloadSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('chat'),
    chat: CoreHookQueueChatPayloadSchema,
  }),
  z.strictObject({
    kind: z.literal('pipeline'),
    pipeline: CoreHookQueuePipelinePayloadSchema,
  }),
]);
export type CoreHookQueuePayload = z.output<typeof CoreHookQueuePayloadSchema>;

const KindSchema = z.enum(['chat', 'pipeline']);
const ScopeSchema = z.strictObject({ workspaceId: ID, worktreeId: ID });

const ClaimRequestSchema = z.strictObject({
  runOperationId: ID,
  chatId: ID,
  userMessageId: ID,
  scope: ScopeSchema,
});
const ClaimStateSchema = z.enum([
  'pending',
  'accepted',
  'not_accepted',
  'interrupted',
  'expired',
]);
const ExistingClaimSchema = z.strictObject({
  status: z.literal('already_claimed'),
  claimOperationId: ID,
  state: ClaimStateSchema,
});

export const CoreChatClaimClaimParamsSchema = ClaimRequestSchema.extend({
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const CoreChatClaimClaimResultSchema = z.strictObject({
  claim: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('claimed'), claimOperationId: ID }),
    ExistingClaimSchema,
  ]),
});
export const CoreChatClaimLookupParamsSchema = ClaimRequestSchema.extend({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CoreChatClaimLookupResultSchema = z.strictObject({
  claim: ExistingClaimSchema.nullable(),
});
export const CoreChatClaimFinishParamsSchema = z.strictObject({
  claimOperationId: ID,
  chatId: ID,
  result: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('accepted'), userMessageId: ID }),
    z.strictObject({
      kind: z.literal('not_accepted'),
      userMessageId: ID,
      reason: z.enum(['returned', 'removed', 'cancelled']),
    }),
    z.strictObject({ kind: z.literal('failed'), message: SHORT }),
  ]),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const CoreChatClaimFinishResultSchema = z.strictObject({
  status: z.literal('recorded'),
});

const EntryKeySchema = z.strictObject({
  kind: KindSchema,
  queueId: ID,
  runOperationId: ID,
  actionIndex: INDEX,
});

export const CoreHookQueueLookupParamsSchema = EntryKeySchema.extend({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CoreHookQueueLookupResultSchema = z.strictObject({
  lookup: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('none') }),
    z.strictObject({ status: z.literal('waiting'), operationId: ID }),
    z.strictObject({
      status: z.literal('ended'),
      operation: OperationRecordSchema,
    }),
  ]),
});
export const CoreHookQueueEnqueueParamsSchema = EntryKeySchema.extend({
  chatBinding: QueuedHookChatBindingSchema.optional(),
  scope: ScopeSchema.extend({ executionId: ID.optional() }),
  payload: CoreHookQueuePayloadSchema,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const CoreHookQueueEnqueueResultSchema = z.strictObject({
  admission: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('queued'), operationId: ID }),
    z.strictObject({
      status: z.literal('existing'),
      operation: OperationRecordSchema,
    }),
  ]),
});
export const CoreHookQueueEditParamsSchema = z.strictObject({
  queueId: ID,
  runOperationId: ID,
  actionIndex: INDEX,
  revision: z.number().int().min(1),
  limitToSavedApprovalMode: z.boolean().optional(),
  payload: CoreHookQueueChatPayloadSchema,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const CoreHookQueueEditResultSchema = z.strictObject({
  status: z.literal('saved'),
});
const EntryRefSchema = z.strictObject({
  kind: KindSchema,
  operationId: ID,
  queueId: ID,
});
export const CoreHookQueueMarkStartingParamsSchema = EntryRefSchema.extend({
  forceRequestId: ID.optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const CoreHookQueueMarkStartingResultSchema = z.strictObject({
  status: z.enum(['started', 'ended', 'forceExpired']),
});
export const CoreHookQueueFinishParamsSchema = EntryRefSchema.extend({
  result: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('started'),
      outcome: InitiatedWorkQueuedHookOutcomeSchema,
    }),
    z.strictObject({ kind: z.literal('cancelled') }),
    z.strictObject({ kind: z.literal('failed'), message: SHORT }),
  ]),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const CoreHookQueueFinishResultSchema = z.strictObject({
  status: z.literal('finished'),
});

export const CoreHookQueueChatInterfaceModeSchema = z.enum([
  'canopy',
  'claude-code',
  'auto',
]);
export type CoreHookQueueChatInterfaceMode = z.output<
  typeof CoreHookQueueChatInterfaceModeSchema
>;

export const CoreHookQueueChatCancelParamsSchema = z.strictObject({
  queueId: ID,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const CoreHookQueueChatCancelResultSchema = z.strictObject({
  cancelled: z.boolean(),
});

export const CoreHookQueueChatForceParamsSchema = z.strictObject({
  queueId: ID,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const CoreHookQueueChatForceResultSchema = z.strictObject({
  forced: z.boolean(),
});

export const CoreHookQueueChatSetInterfaceModeParamsSchema = z.strictObject({
  workspaceId: ID,
  worktreeId: ID,
  chatId: ID,
  interfaceMode: CoreHookQueueChatInterfaceModeSchema,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const CoreHookQueueChatSetInterfaceModeResultSchema = z.strictObject({
  updated: z.boolean(),
});

const HostEntrySchema = EntryRefSchema.extend({
  operation: OperationRecordSchema,
});
const SavedSchema = z.strictObject({
  runOperationId: ID,
  actionIndex: INDEX,
  revision: z.number().int().min(1),
  savedAt: SHORT,
  payload: CoreHookQueuePayloadSchema,
});
const Correlated = { requestId: ID, generation: z.number().int().min(1) };

export const CoreHookQueueHostRequestSchema = z.discriminatedUnion('step', [
  HostEntrySchema.extend({ step: z.literal('reserve') }),
  HostEntrySchema.extend({ step: z.literal('release') }),
  HostEntrySchema.extend({ step: z.literal('released') }),
  HostEntrySchema.extend({ step: z.literal('cancelled') }),
  HostEntrySchema.extend({
    step: z.literal('resume'),
    ...Correlated,
    saved: SavedSchema,
  }),
  HostEntrySchema.extend({
    step: z.literal('reconcile'),
    ...Correlated,
    saved: SavedSchema,
  }),
  HostEntrySchema.extend({ step: z.literal('cancel'), ...Correlated }),
  HostEntrySchema.extend({ step: z.literal('forceStart'), ...Correlated }),
  HostEntrySchema.extend({
    step: z.literal('syncChatEdit'),
    ...Correlated,
    revision: z.number().int().min(1),
    interfaceMode: CoreHookQueueChatInterfaceModeSchema.optional(),
  }),
  z.strictObject({
    step: z.literal('hookAction'),
    ...Correlated,
    kind: z.enum(['chat', 'pipeline', 'terminal']),
    cancel: z.literal(true).optional(),
    runOperationId: ID,
    actionIndex: INDEX,
    runId: ID,
    hookKey: SHORT,
    scope: ScopeSchema,
    action: CoreHookActionSchema.optional(),
    definitionSource: z.enum(CORE_HOOK_SOURCE_ORIGINS).optional(),
    actionDigest: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  }),
  z.strictObject({
    step: z.literal('hookRunStarted'),
    runOperationId: ID,
    runId: ID,
    hookKey: SHORT,
    triggerName: ID,
    target: z.enum(['project', 'workspace-root', 'workspace-repo']),
    repoId: ID.optional(),
    scope: ScopeSchema,
  }),
  z.strictObject({
    step: z.literal('hookVariables'),
    ...Correlated,
    scope: ScopeSchema,
  }),
]);
export type CoreHookQueueHostRequest = z.output<
  typeof CoreHookQueueHostRequestSchema
>;

export const CoreHookQueueHostRequestsParamsSchema = z.strictObject({
  ownerRun: ID,
  cursor: z.null().optional(),
  revision: z.number().int().min(2).max(5).optional(),
  chatControls: z.literal(true).optional(),
  hookStarts: z.literal(true).optional(),
  hookVariables: z.union([z.literal(true), z.literal('all')]).optional(),
  chatRecovery: z
    .union([
      z.literal(true),
      z.literal('uniqueSource'),
      z.literal('definitionSource'),
    ])
    .optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CoreHookQueueHostRequestsOpenResultSchema = z.strictObject({
  subscriptionId: ID,
  acceptedCursor: z.null(),
});

export const CoreHookQueueHostAnswerSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('queued') }),
  z.strictObject({ status: z.literal('model_unavailable') }),
  z.strictObject({ status: z.literal('invalidated'), message: SHORT }),
  z.strictObject({
    status: z.literal('started'),
    outcome: InitiatedWorkQueuedHookOutcomeSchema,
  }),
  z.strictObject({ status: z.literal('not_started') }),
  z.strictObject({ status: z.literal('lost') }),
  z.strictObject({ status: z.literal('cancelled') }),
  z.strictObject({ status: z.literal('cancel_refused'), message: SHORT }),
  z.strictObject({ status: z.literal('forced'), forced: z.boolean() }),
  z.strictObject({ status: z.literal('force_failed'), message: SHORT }),
  z.strictObject({ status: z.literal('synced'), applied: z.boolean() }),
  z.strictObject({
    status: z.literal('hookVariables'),
    variables: CanopyChildEnvironmentSchema,
    leftOut: z
      .array(z.string().min(1).max(CORE_HOOK_QUEUE_LEFT_OUT_LIMITS.nameLength))
      .max(CORE_HOOK_QUEUE_LEFT_OUT_LIMITS.names)
      .optional(),
  }),
  z.strictObject({
    status: z.literal('finished'),
    result: z.strictObject({
      success: z.boolean(),
      exitCode: z.number().int().nullable(),
      timedOut: z.boolean(),
      durationMs: z.number().min(0),
      output: z.string().max(262_144).optional(),
    }),
    lines: z.array(SHORT).max(32),
  }),
  z.strictObject({
    status: z.literal('terminalOutput'),
    sequence: z.number().int().min(0),
    lines: z
      .array(z.string().max(BATCH.chars))
      .max(BATCH.lines)
      .refine((lines) => lines.join('').length <= BATCH.chars),
  }),
]);
export type CoreHookQueueHostAnswer = z.output<
  typeof CoreHookQueueHostAnswerSchema
>;

export const CoreHookQueueResumeParamsSchema = z.strictObject({
  ...Correlated,
  answer: CoreHookQueueHostAnswerSchema,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const CoreHookQueueResumeResultSchema = z.strictObject({
  status: z.enum(['ack', 'stale']),
});

const ErrorSchema = inherentOperationErrorSchema(CORE_HOOK_QUEUE_ERROR_CODES);

export const CORE_HOOK_QUEUE_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.initiatedWork.chatClaim.lookup': defineCanopyQuery({
      plane: 'core',
      domain: 'initiatedWork',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.initiatedWork.hookQueue.own'],
      error: ErrorSchema,
      params: CoreChatClaimLookupParamsSchema,
      result: CoreChatClaimLookupResultSchema,
    }),
    'core.initiatedWork.queue.lookup': defineCanopyQuery({
      plane: 'core',
      domain: 'initiatedWork',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.initiatedWork.hookQueue.own'],
      error: ErrorSchema,
      params: CoreHookQueueLookupParamsSchema,
      result: CoreHookQueueLookupResultSchema,
    }),
  },
);

export const CORE_HOOK_QUEUE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.initiatedWork.chatClaim.claim': defineCanopyInstruction({
      plane: 'core',
      domain: 'initiatedWork',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.initiatedWork.hookQueue.own'],
      error: ErrorSchema,
      params: CoreChatClaimClaimParamsSchema,
      result: CoreChatClaimClaimResultSchema,
    }),
    'core.initiatedWork.chatClaim.finish': defineCanopyInstruction({
      plane: 'core',
      domain: 'initiatedWork',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.initiatedWork.hookQueue.own'],
      error: ErrorSchema,
      params: CoreChatClaimFinishParamsSchema,
      result: CoreChatClaimFinishResultSchema,
    }),
    'core.initiatedWork.queue.enqueue': defineCanopyInstruction({
      plane: 'core',
      domain: 'initiatedWork',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.initiatedWork.hookQueue.own'],
      error: ErrorSchema,
      params: CoreHookQueueEnqueueParamsSchema,
      result: CoreHookQueueEnqueueResultSchema,
    }),
    'core.initiatedWork.queue.edit': defineCanopyInstruction({
      plane: 'core',
      domain: 'initiatedWork',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.initiatedWork.hookQueue.own'],
      error: ErrorSchema,
      params: CoreHookQueueEditParamsSchema,
      result: CoreHookQueueEditResultSchema,
    }),
    'core.initiatedWork.queue.markStarting': defineCanopyInstruction({
      plane: 'core',
      domain: 'initiatedWork',
      version: 2,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.initiatedWork.hookQueue.own'],
      error: ErrorSchema,
      params: CoreHookQueueMarkStartingParamsSchema,
      result: CoreHookQueueMarkStartingResultSchema,
    }),
    'core.initiatedWork.queue.finish': defineCanopyInstruction({
      plane: 'core',
      domain: 'initiatedWork',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.initiatedWork.hookQueue.own'],
      error: ErrorSchema,
      params: CoreHookQueueFinishParamsSchema,
      result: CoreHookQueueFinishResultSchema,
    }),
    'core.initiatedWork.queue.chat.cancel': defineCanopyInstruction({
      plane: 'core',
      domain: 'initiatedWork',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.initiatedWork.hookQueue.own'],
      error: ErrorSchema,
      params: CoreHookQueueChatCancelParamsSchema,
      result: CoreHookQueueChatCancelResultSchema,
    }),
    'core.initiatedWork.queue.chat.force': defineCanopyInstruction({
      plane: 'core',
      domain: 'initiatedWork',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.initiatedWork.hookQueue.own'],
      error: ErrorSchema,
      params: CoreHookQueueChatForceParamsSchema,
      result: CoreHookQueueChatForceResultSchema,
    }),
    'core.initiatedWork.queue.chat.setInterfaceMode': defineCanopyInstruction({
      plane: 'core',
      domain: 'initiatedWork',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.initiatedWork.hookQueue.own'],
      error: ErrorSchema,
      params: CoreHookQueueChatSetInterfaceModeParamsSchema,
      result: CoreHookQueueChatSetInterfaceModeResultSchema,
    }),
    'core.initiatedWork.queue.resume': defineCanopyInstruction({
      plane: 'core',
      domain: 'initiatedWork',
      version: 3,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.initiatedWork.hookQueue.own'],
      error: ErrorSchema,
      params: CoreHookQueueResumeParamsSchema,
      result: CoreHookQueueResumeResultSchema,
    }),
  });

export const CORE_HOOK_QUEUE_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    'core.initiatedWork.queue.hostRequests': defineCanopyStream({
      plane: 'core',
      domain: 'initiatedWork',
      version: 9,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.initiatedWork.hookQueue.own'],
      error: ErrorSchema,
      params: CoreHookQueueHostRequestsParamsSchema,
      openResult: CoreHookQueueHostRequestsOpenResultSchema,
      item: CoreHookQueueHostRequestSchema,
      end: CanopyStreamEndSchema.extend({ error: ErrorSchema.nullable() }),
    }),
  },
);

export const CORE_HOOK_QUEUE_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_HOOK_QUEUE_QUERY_DEFINITIONS),
  ...Object.keys(CORE_HOOK_QUEUE_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_HOOK_QUEUE_STREAM_DEFINITIONS),
];
