import { TrackedPlanImplementationSchema } from '../../chat-plan-review';
import { z } from 'zod';

import {
  CanopyStreamCursorSchema,
  CanopyWorkspaceScopeSchema,
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
  CanopyJsonValueSchema,
} from '../shared';
import { canopyJsonValueSchemaWithin } from '../../errors';
import { CHAT_STEER_BLOCKED_REASONS } from '../../../remote-control/shell/input-delivery';
import { CoreChatFileRefSchema } from './commands-lifecycle';
import { CoreChatScopeReadOnlySchema } from './read-only';
import { CoreChatUndeliveredInputsSchema } from './undelivered-inputs';

const id = z.string().min(1).max(512);
const revision = z.number().int().nonnegative();
const scopedWorktree = CanopyWorkspaceScopeSchema.extend({
  workspaceId: id,
  worktreeId: id,
});

export const CORE_CHAT_SNAPSHOT_GET_SCHEMA_REVISION = 2;

export const CORE_CHAT_SNAPSHOT_GET_CONVERSATION_REVISION = 3;

export const CORE_CHAT_SNAPSHOT_CONVERSATION_MAX_BYTES = 4 * 1024 * 1024;

export const CoreChatSnapshotGetParamsSchema = z.strictObject({
  scope: scopedWorktree,
  chatId: id.optional(),
  revision: z
    .union([
      z.literal(CORE_CHAT_SNAPSHOT_GET_SCHEMA_REVISION),
      z.literal(CORE_CHAT_SNAPSHOT_GET_CONVERSATION_REVISION),
    ])
    .optional(),
  conversation: z.literal(true).optional(),
});

export const CoreChatTodoItemSchema = z.strictObject({
  id,
  content: z.string(),
  status: z.enum(['pending', 'in_progress', 'completed']),
});
export type CoreChatTodoItem = z.output<typeof CoreChatTodoItemSchema>;

export const CoreChatTabSettingsSchema = z.object({
  model: z.string().nullable(),
  providerId: z.string().nullable(),
  executionHarness: z.string().nullable(),
  modelSelectionMode: z.enum(['auto', 'manual']),
  thinkingLevel: z.string().nullable(),
  speed: z.string().nullable(),
  planMode: z.boolean(),
  approvalMode: z.enum(['ask', 'auto', 'full-access']).nullable(),
  interfaceMode: z.enum(['canopy', 'claude-code', 'auto']).nullable(),
  customTitle: z.string().nullable(),
});
export type CoreChatTabSettings = z.output<typeof CoreChatTabSettingsSchema>;

const usageCount = z.number().int().min(0);

export const CoreChatTabUsageSchema = z.object({
  contextTokens: usageCount,
  contextWindow: usageCount,
  maxOutputTokens: usageCount,
  inputTokens: usageCount,
  outputTokens: usageCount,
  cacheReadInputTokens: usageCount,
  cacheCreationInputTokens: usageCount,
  totalCostUsd: z.number().min(0),
  durationMs: usageCount.optional(),
  durationApiMs: usageCount.optional(),
  numTurns: usageCount,
  model: z.string().max(256),
});
export type CoreChatTabUsage = z.output<typeof CoreChatTabUsageSchema>;

export const CoreChatUsageLimitSchema = z.object({
  provider: z.enum(['claude', 'codex']),
  detectedAt: usageCount,
  resetsAt: usageCount.optional(),
  dismissed: z.boolean(),
});
export type CoreChatUsageLimit = z.output<typeof CoreChatUsageLimitSchema>;

export const CoreChatNoBillingSourceSchema = z.object({
  provider: z.enum(['claude', 'codex']),
  detectedAt: usageCount,
  userMessageId: z.string().min(1).max(512).optional(),
  signInResolves: z.literal(true).optional(),
  billingOwner: z.string().min(1).max(80).optional(),
  stamped: z.literal(true).optional(),
});
export type CoreChatNoBillingSource = z.output<
  typeof CoreChatNoBillingSourceSchema
>;

export const CoreChatRefusedInputSchema = z.object({
  userMessageId: z.string().min(1).max(512),
  provider: z.enum(['claude', 'codex']),
  detectedAt: usageCount,
  signInResolves: z.literal(true).optional(),
  billingOwner: z.string().min(1).max(80).optional(),
});
export type CoreChatRefusedInput = z.output<typeof CoreChatRefusedInputSchema>;

export const CoreChatTabFactsSchema = z.object({
  description: z.string().optional(),
  hasPluginSelections: z.boolean().optional(),
  staleSession: z
    .object({
      droppedMessageLength: z.number().int().nonnegative(),
      droppedFileReferenceCount: z.number().int().nonnegative(),
      droppedInputMode: z.enum(['typed', 'voice']).optional(),
    })
    .optional(),
  messageCount: z.number().int().nonnegative().optional(),
  userMessageCount: z.number().int().nonnegative().optional(),
  defaultStampModel: z.string().optional(),
  modelExplicitlyChosen: z.boolean().optional(),
  billingExplicitlyChosen: z.boolean().optional(),
  hasProviderSession: z.boolean().optional(),
  selectedRepoId: z.string().optional(),
  deferredToolsAllowed: z.boolean().optional(),
  turnOutcomes: z
    .array(
      z.object({
        turnId: z.string(),
        outcome: z.string(),
        settledAt: z.number(),
      }),
    )
    .optional(),
  watcherInputs: z
    .object({
      start: z
        .object({ inputId: z.string(), occurredAt: z.number() })
        .nullable(),
      rows: z.array(
        z.object({
          inputId: z.string(),
          acceptedAt: z.number(),
          settled: z.array(
            z.object({ outcome: z.string(), settledAt: z.number() }),
          ),
        }),
      ),
      truncated: z.boolean(),
    })
    .optional(),
  inputsHoldEgress: z.boolean().optional(),
});
export type CoreChatTabFacts = z.output<typeof CoreChatTabFactsSchema>;
export type CoreChatWatcherInputs = NonNullable<
  CoreChatTabFacts['watcherInputs']
>;

export const CoreChatRuntimeEvidenceSchema = z.object({
  hasError: z.boolean(),
  interrupted: z.boolean(),
  hasActiveTurn: z.boolean(),
  canSteer: z.boolean(),
});
export type CoreChatRuntimeEvidence = z.output<
  typeof CoreChatRuntimeEvidenceSchema
>;

export const CORE_CHAT_SAVED_TURNS_MAX = 64;
export const CORE_CHAT_SAVED_ENTRIES_MAX = 256;

export const CORE_CHAT_SAVED_MEMORY_FACTS_MAX = 8;

const savedName = z.string().min(1).max(2048);
const savedAmount = z.number().nonnegative();

export const CoreChatSavedTabSchema = z.object({
  pinned: z.boolean().optional(),
  retainedCodexSpeed: z.string().min(1).max(64).optional(),
  importedFrom: z.string().min(1).max(64).optional(),
  interruptedTurns: z
    .array(
      z.object({
        userMessageId: id,
        resumedBy: id.optional(),
        abandoned: z.literal(true).optional(),
      }),
    )
    .max(CORE_CHAT_SAVED_TURNS_MAX)
    .optional(),
  turnEnds: z
    .array(
      z.object({
        userMessageId: id,
        outcome: z.enum(['completed', 'failed', 'cancelled']),
        endedAt: z.number(),
      }),
    )
    .max(CORE_CHAT_SAVED_TURNS_MAX)
    .optional(),
  autoRoutedModels: z
    .array(z.object({ userMessageId: id, model: z.string().min(1).max(256) }))
    .max(CORE_CHAT_SAVED_ENTRIES_MAX)
    .optional(),
  agentUsage: z
    .array(
      z.object({
        toolUseId: id,
        contextTokens: savedAmount,
        contextWindow: savedAmount,
        outputTokens: savedAmount,
        cacheReadInputTokens: savedAmount,
        cacheCreationInputTokens: savedAmount,
        apiCalls: savedAmount,
        toolUses: savedAmount,
        durationMs: savedAmount,
        model: z.string().max(256),
      }),
    )
    .max(CORE_CHAT_SAVED_ENTRIES_MAX)
    .optional(),
  sharedRun: z
    .object({
      externalId: id,
      teamId: id.optional(),
      teamName: savedName.optional(),
      organizationId: id.optional(),
      organizationName: savedName.optional(),
      shareScope: z.enum(['private', 'team', 'organization']),
      sharedAt: z.string().min(1).max(64),
      commentRevision: z.number().int().nonnegative().optional(),
      unreadCommentCount: z.number().int().nonnegative().optional(),
    })
    .optional(),
  lastAcceptedUserMessageId: id.optional(),
  unacceptedTurnEnds: z
    .array(
      z.object({ userMessageId: id, outcome: z.enum(['cancelled', 'failed']) }),
    )
    .max(CORE_CHAT_SAVED_TURNS_MAX)
    .optional(),
  forkedFrom: z
    .object({
      projectId: id,
      worktreeId: id,
      chatId: id,
      continuedFromProvider: z.string().min(1).max(64).optional(),
      atMessageId: id.optional(),
      resumePointRequired: z.boolean().optional(),
      modelContext: z.enum(['fresh', 'visible-transcript']).optional(),
    })
    .optional(),
  memoryByMessageId: z
    .array(
      z.object({
        userMessageId: id,
        organizationExternalId: z.string().min(1).max(256).optional(),
        searchId: z.string().min(1).max(64).optional(),
        facts: z
          .array(
            z.object({
              factId: z.string().min(1).max(64).optional(),
              factText: z.string().min(1).max(500),
              validAt: z.string().max(64).nullable(),
              sourceTurnIds: z.array(z.string().max(256)).max(16),
            }),
          )
          .min(1)
          .max(CORE_CHAT_SAVED_MEMORY_FACTS_MAX),
      }),
    )
    .max(CORE_CHAT_SAVED_TURNS_MAX)
    .optional(),
  claudeConnectorAvailability: z
    .object({
      launchId: z.string().min(1).max(64),
      status: z.enum(['suppressed', 'eligible', 'unknown']),
      cause: z.string().min(1).max(64),
      launchRoute: z.string().min(1).max(64).optional(),
    })
    .optional(),
  codexContextWindow: z
    .union([
      z.enum(['model-default', 'standard-pricing', 'maximum']),
      z.number().int().positive(),
    ])
    .optional(),
  role: z.literal('primary').optional(),
  unreadMarkedManually: z.literal(true).optional(),
  attentionDismissedAt: z.number().nonnegative().optional(),
  markerRevision: z.number().int().nonnegative().optional(),
  autoArchive: z.literal(true).optional(),
  automaticTitleState: z.enum(['pending', 'closed']).optional(),
  proposalMode: z.enum(['optional', 'required']).optional(),
  thinkingLevelExplicit: z.literal(true).optional(),
  executionHarnessExplicitlyChosen: z.literal(true).optional(),
  claudeTerminal: z
    .object({
      turnState: z.string().min(1).max(64),
      terminalId: id.optional(),
      sdkSessionId: id.optional(),
    })
    .optional(),
  file: z
    .object({
      fileRef: z.object(CoreChatFileRefSchema.shape).optional(),
      empty: z.literal(true).optional(),
      viewMode: z.string().min(1).max(64).optional(),
    })
    .optional(),
});
export type CoreChatSavedTab = z.output<typeof CoreChatSavedTabSchema>;

export const CoreChatTabSummarySchema = z.object({
  trackedPlanImplementation:
    TrackedPlanImplementationSchema.nullable().optional(),
  chatId: id,
  title: z.string(),
  kind: z.enum(['chat', 'file']),
  createdAt: z.string(),
  unread: z.boolean().optional(),
  providerId: z.string().nullable().optional(),
  modelId: z.string().nullable().optional(),
  settings: CoreChatTabSettingsSchema.optional(),
  todos: z.array(CoreChatTodoItemSchema).optional(),
  taskTodos: z.array(CoreChatTodoItemSchema).optional(),
  usage: CoreChatTabUsageSchema.optional(),
  usageLimit: CoreChatUsageLimitSchema.optional(),
  noBillingSource: CoreChatNoBillingSourceSchema.optional(),
  refusedInputs: z.array(CoreChatRefusedInputSchema).max(16).optional(),
  undeliveredInputs: CoreChatUndeliveredInputsSchema.optional(),
  transcriptRevision: z.number().int().nonnegative().optional(),
  storedTitle: z.string().optional(),
  readOnly: z.boolean().optional(),
  facts: CoreChatTabFactsSchema.optional(),
  saved: CoreChatSavedTabSchema.optional(),
});

export const CoreChatArchiveSummarySchema = z.object({
  chatId: id,
  title: z.string(),
  archivedAt: z.string(),
  createdAt: z.string(),
  turnCount: z.number().int().nonnegative(),
  unread: z.boolean(),
  restorable: z.boolean(),
  storedTitle: z.string().optional(),
  customTitle: z.string().optional(),
  description: z.string().optional(),
  providerId: z.string().optional(),
  modelId: z.string().optional(),
});

const count = z.number().int().nonnegative();

export const CoreChatRuntimeTurnSchema = z.strictObject({
  phase: z.enum(['foreground', 'background', 'idle']),
  startedAtMs: count.optional(),
  background: z.strictObject({
    delegations: z.strictObject({ live: count, queued: count }),
    tasks: count,
  }),
});
export type CoreChatRuntimeTurn = z.output<typeof CoreChatRuntimeTurnSchema>;

export const CoreChatSteeringCapabilitiesSchema = z.strictObject({
  provider: z.enum(['claude', 'codex']),
  generation: z.string().min(1).max(256),
  steer: z.boolean(),
  withdraw: z.boolean(),
  interrupt: z.boolean(),
  steerBlockedReason: z.enum(CHAT_STEER_BLOCKED_REASONS).optional(),
});

export const CoreChatRuntimeSummarySchema = z.object({
  status: z.enum([
    'idle',
    'queued',
    'starting',
    'streaming',
    'awaiting_input',
    'completing',
    'completed',
    'failed',
    'cancelled',
    'interrupted',
  ]),
  queuedMessageIds: z.array(id),
  queuedInputs: z
    .array(z.object({ queueId: z.string(), inputId: z.string() }))
    .optional(),
  lastActivityAt: z.number().optional(),
  activeTurnId: id.optional(),
  steeringCapabilities: CoreChatSteeringCapabilitiesSchema.optional(),
  activeTurnStartedAt: z.number().optional(),
  queuedEditHold: z.boolean().optional(),
  transientRetry: z
    .strictObject({
      provider: z.string(),
      active: z.boolean(),
      attempt: z.number().int().positive(),
      maxAttempts: z.number().int().positive(),
      nextRetryAt: z.number().nullable(),
      exhausted: z.boolean(),
    })
    .optional(),
  evidence: CoreChatRuntimeEvidenceSchema.optional(),
  turn: CoreChatRuntimeTurnSchema.optional(),
});

const decimal = z.string().regex(/^\d+$/);

export const CoreChatQueueSummarySchema = z.object({
  chatId: id,
  stateVersion: decimal.optional(),
  sessionId: id.optional(),
  entries: z.array(
    z.object({
      id,
      origin: z.enum(['desktop', 'portal']),
      enqueuedAtMs: z.number(),
      revision: z.number().int().min(1).optional(),
      text: z.string().optional(),
      clientRequestId: id.optional(),
      messageId: id.optional(),
      queueOrder: decimal.optional(),
      promptSource: z.enum(['human', 'automated']).optional(),
      agentSent: CanopyJsonValueSchema.optional(),
      watcherFired: CanopyJsonValueSchema.optional(),
      hasAttachments: z.boolean().optional(),
      waitingReason: z.string().optional(),
      restartHeldChanges: z.array(z.string()).optional(),
      wake: z.literal(true).optional(),
    }),
  ),
});
export type CoreChatQueueEntry = z.output<
  typeof CoreChatQueueSummarySchema
>['entries'][number];

export const CORE_CHAT_SANDBOX_STATES = Object.freeze([
  'asleep',
  'waking',
  'ready',
  'unknown',
] as const);
export const CoreChatSandboxSchema = z.strictObject({
  state: z.enum(CORE_CHAT_SANDBOX_STATES),
});
export type CoreChatSandbox = z.output<typeof CoreChatSandboxSchema>;

const answeredItem = canopyJsonValueSchemaWithin(1024 * 1024);

export const CoreChatSnapshotGetResultSchema = z.object({
  workspaceId: id,
  worktreeId: id,
  revision,
  eventsCursor: CanopyStreamCursorSchema.optional(),
  readOnly: CoreChatScopeReadOnlySchema.optional(),
  sessionId: id.optional(),
  tabs: z.object({
    activeTabId: z.string(),
    items: z.array(CoreChatTabSummarySchema),
  }),
  archives: z.array(CoreChatArchiveSummarySchema),
  runtimeByChatId: z.record(id, CoreChatRuntimeSummarySchema),
  queue: z.array(CoreChatQueueSummarySchema),
  pendingApprovals: z.array(CanopyJsonValueSchema).optional(),
  pendingQuestions: z
    .array(
      z
        .object({
          requestId: id,
          chatId: id,
          questions: z.array(CanopyJsonValueSchema),
          toolUseId: id.optional(),
        })
        .catchall(CanopyJsonValueSchema),
    )
    .optional(),
  answeredQuestions: z
    .array(
      z.object({
        requestId: id,
        chatId: id,
        delivery: z.literal('async').optional(),
        questions: z.array(answeredItem),
        answers: z.array(answeredItem),
        answeredAt: z.number().int().nonnegative(),
        dismissedAt: z.number().int().nonnegative().optional(),
        toolUseId: id.optional(),
      }),
    )
    .optional(),
  unreadQuestionChatIds: z.array(id).optional(),
  todos: z.array(CanopyJsonValueSchema).optional(),
  tasks: z.array(CanopyJsonValueSchema).optional(),
  sandbox: CoreChatSandboxSchema.nullable().optional(),
  conversation: canopyJsonValueSchemaWithin(
    CORE_CHAT_SNAPSHOT_CONVERSATION_MAX_BYTES,
  ).optional(),
  conversationOmitted: z.enum(['too_large', 'unreadable']).optional(),
});

export const CoreChatSnapshotGetErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      'core.chat.snapshot.invalidState',
      'core.chat.snapshot.revisionConflict',
      'core.chat.snapshot.notFound',
    ])
    .optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CoreChatListParamsSchema = z.strictObject({
  scope: scopedWorktree,
  pageSize: z.number().int().min(1).max(500).default(100).optional(),
  cursor: z.string().min(1).max(2048).optional(),
});

export const CoreChatListResultSchema = z.object({
  items: z.array(
    z.object({
      chatId: id,
      workspaceId: id,
      worktreeId: id.nullable(),
      title: z.string(),
      tabLabel: z.string().optional(),
      state: z.enum([
        'idle',
        'queued',
        'running',
        'awaiting_user',
        'completed',
        'failed',
        'archived',
      ]),
      revision,
      providerId: z.string().nullable().optional(),
      modelId: z.string().nullable().optional(),
      providerSessionId: z.string().nullable().optional(),
      targetId: z.string().nullable().optional(),
      createdAt: z.string(),
      updatedAt: z.iso.datetime({ offset: true }).optional(),
    }),
  ),
  nextCursor: z.string().nullable(),
});

export const CoreChatListErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      'core.chat.invalidState',
      'core.chat.revisionConflict',
      'core.chat.notFound',
    ])
    .optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});
