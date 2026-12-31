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
import { CoreAgentPluginSelectionsSchema } from '../agentDefinitions/operations';
import { OperationRecordSchema } from '../operation/schemas';
import { inherentOperationErrorSchema } from '../shared';
import { InitiatedWorkQueuedHookOutcomeSchema } from './runs';
import { CoreHookActionSchema } from './sources';

/*
 * CAN-9909 H2 Part A: the hook queue and hook chat start claims on
 * core-daemon (`core.initiatedWork.chatClaim.*`, `core.initiatedWork.queue.*`).
 * The daemon is the one writer of the queue files and the only process that
 * registers the three child kinds with its operation ledger. Electron main
 * keeps the launch of queued work: the daemon asks it, over the proven owner
 * connection's ordered `queue.hostRequests` stream, to reserve, resume,
 * reconcile or cancel an entry, and main answers with `queue.resume`.
 * Saved details cross the wire path-free: a file reference or a workflow's
 * folder is a path relative to the worktree, never an absolute path.
 * Every operation requires `core.initiatedWork.hookQueue.own`, granted only
 * to the daemon's proven owner connection and bound to its lease.
 */

/**
 * Minor schema revision 2 of `queue.hostRequests` and `queue.resume`
 * (CAN-9913 H1): the daemon runs a hook's commands itself and asks main, with
 * a `hookAction` step, to launch one chat or workflow action of a run main
 * holds; main answers `finished`. An owner opts in by opening the stream with
 * `revision: 2` (or 3), and only such an owner is asked.
 */
export const CORE_HOOK_QUEUE_HOOK_ACTION_REVISION = 2;
/**
 * Minor schema revision 3 (CAN-9913 H2a): a `hookAction` may also ask for an
 * interactive `terminal`, which main streams back as ordered `terminalOutput`
 * answers before `finished` (with its raw `output`), and the daemon may stop
 * it with the same ask carrying `cancel: true`. Only an owner that opens
 * with `revision: 3` is asked for a terminal. Advertised since H2b.
 */
export const CORE_HOOK_QUEUE_TERMINAL_REVISION = 3;
/**
 * Minor schema revision 4 (CAN-9913 H3a): every `hookAction` carries the
 * `action` the daemon planned, and main launches only that action. Only an
 * owner that opens with `revision: 4` gets the field.
 */
export const CORE_HOOK_QUEUE_PLAN_REVISION = 4;
/**
 * Minor schema revision 5 (CAN-9910): core-daemon owns the queued hook chat
 * control instructions (`chat.cancel`, `chat.force`, `chat.setInterfaceMode`)
 * and drives immediate starts (`forceStart`) and projection syncs
 * (`syncChatEdit`) over `hostRequests`.
 */
export const CORE_HOOK_QUEUE_CHAT_CONTROLS_REVISION = 5;
/** One `terminalOutput` answer: at most this many lines and characters. */
export const CORE_HOOK_QUEUE_TERMINAL_BATCH = { lines: 500, chars: 524_288 };
const BATCH = CORE_HOOK_QUEUE_TERMINAL_BATCH;
export const CORE_HOOK_QUEUE_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  'core.initiatedWork.queue.hostRequests':
    CORE_HOOK_QUEUE_CHAT_CONTROLS_REVISION,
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

/** A path below the worktree, `/`-separated; `''` is the worktree itself. */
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
        /** Absent when the reference is shown by its full location. */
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
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const CoreHookQueueMarkStartingResultSchema = z.strictObject({
  status: z.enum(['started', 'ended']),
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
  /** Revision 5: launch a waiting queued hook chat entry immediately. */
  HostEntrySchema.extend({ step: z.literal('forceStart'), ...Correlated }),
  /** Revision 5: apply a daemon-committed queued hook chat edit to the host projection. */
  HostEntrySchema.extend({
    step: z.literal('syncChatEdit'),
    ...Correlated,
    revision: z.number().int().min(1),
    interfaceMode: CoreHookQueueChatInterfaceModeSchema.optional(),
  }),
  /** Revision 2: launch action `actionIndex` of the owner's run `runOperationId`. */
  z.strictObject({
    step: z.literal('hookAction'),
    ...Correlated,
    /** `terminal`: revision 3 owners only. */
    kind: z.enum(['chat', 'pipeline', 'terminal']),
    /** Revision 3: stop the terminal this same ask launched; never answered. */
    cancel: z.literal(true).optional(),
    runOperationId: ID,
    actionIndex: INDEX,
    /** The daemon's run log. */
    runId: ID,
    hookKey: SHORT,
    scope: ScopeSchema,
    /** Revision 4: the action the daemon planned at this index. */
    action: CoreHookActionSchema.optional(),
    /** Revision 4: for an action too large to carry whole, the SHA-256 of
     * its key-sorted JSON; `action` then holds the keys that fit. */
    actionDigest: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  }),
]);
export type CoreHookQueueHostRequest = z.output<
  typeof CoreHookQueueHostRequestSchema
>;

export const CoreHookQueueHostRequestsParamsSchema = z.strictObject({
  /** This desktop process's run; a new run takes over every entry. */
  ownerRun: ID,
  cursor: z.null().optional(),
  /** 2: this owner launches `hookAction` steps; 3: terminals too; 4: planned actions; 5: queued chat controls. Sent only when advertised. */
  revision: z.number().int().min(2).max(5).optional(),
  /** Opt in to revision-5 queued chat control host steps without requiring `hookAction`/`terminal` support. */
  chatControls: z.literal(true).optional(),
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
  /** Revision 5: outcome of a `forceStart` step. */
  z.strictObject({ status: z.literal('forced'), forced: z.boolean() }),
  z.strictObject({ status: z.literal('force_failed'), message: SHORT }),
  /** Revision 5: acknowledgement of a `syncChatEdit` step. */
  z.strictObject({ status: z.literal('synced'), applied: z.boolean() }),
  /** Revision 2: how a `hookAction` ended, and the lines for the run log. */
  z.strictObject({
    status: z.literal('finished'),
    result: z.strictObject({
      success: z.boolean(),
      exitCode: z.number().int().nullable(),
      timedOut: z.boolean(),
      durationMs: z.number().min(0),
      /** Revision 3, terminal only: its raw output, as the worker capped it. */
      output: z.string().max(262_144).optional(),
    }),
    lines: z.array(SHORT).max(32),
  }),
  /** Revision 3: the next lines of a pending terminal, numbered from 0; not final. */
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
      version: 1,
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
      // 2: `terminalOutput` answers and `finished.result.output` (CAN-9913 H2b).
      // 3: `forced`, `force_failed`, and `synced` answers (CAN-9910).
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
      // 2: `hookAction` step on chat and pipeline items (CAN-9913 H1).
      // 3: terminal `hookAction` and its `cancel` (CAN-9913 H2a).
      // 4: the planned `action` on `hookAction` (CAN-9913 H3a).
      // 5: `forceStart` and `syncChatEdit` steps (CAN-9910).
      version: 5,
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
