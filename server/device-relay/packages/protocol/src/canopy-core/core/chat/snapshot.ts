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
import { CoreChatScopeReadOnlySchema } from './read-only';

const id = z.string().min(1).max(512);
const revision = z.number().int().nonnegative();
const scopedWorktree = CanopyWorkspaceScopeSchema.extend({
  workspaceId: id,
  worktreeId: id,
});

/**
 * Revision 2 of core.chat.snapshot.get names the opened chat's Core session
 * (CAN-6509); the desktop core refuses it.
 */
export const CORE_CHAT_SNAPSHOT_GET_SCHEMA_REVISION = 2;

/**
 * Revision 3 adds the opened v2 chat's conversation snapshot, when asked for
 * with `conversation: true` (CAN-6863), so an open chat's first read is the
 * thread's own; the desktop core refuses it.
 */
export const CORE_CHAT_SNAPSHOT_GET_CONVERSATION_REVISION = 3;

/**
 * The largest conversation snapshot a revision 3 read carries, as UTF-8
 * JSON. A larger one is left out (`conversationOmitted: 'too_large'`), and
 * the client reads it over REST instead.
 */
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
  /** Revision 3: include the opened v2 chat's conversation snapshot. */
  conversation: z.literal(true).optional(),
});

/** One TODO item of a chat's current turn (CAN-4110). */
export const CoreChatTodoItemSchema = z.strictObject({
  id,
  content: z.string(),
  status: z.enum(['pending', 'in_progress', 'completed']),
});
export type CoreChatTodoItem = z.output<typeof CoreChatTodoItemSchema>;

/** A chat's committed model, thinking, plan, speed, approval and interface settings (CAN-4110). */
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
  /** The name the user set for the chat, if any. */
  customTitle: z.string().nullable(),
});
export type CoreChatTabSettings = z.output<typeof CoreChatTabSettingsSchema>;

const usageCount = z.number().int().min(0);

/** A chat's committed context and token usage as the chat shows it (CAN-4114). */
export const CoreChatTabUsageSchema = z.object({
  contextTokens: usageCount,
  contextWindow: usageCount,
  maxOutputTokens: usageCount,
  inputTokens: usageCount,
  outputTokens: usageCount,
  cacheReadInputTokens: usageCount,
  cacheCreationInputTokens: usageCount,
  totalCostUsd: z.number().min(0),
  /** Total session and API time in ms; an older host leaves them out (CAN-9199). */
  durationMs: usageCount.optional(),
  durationApiMs: usageCount.optional(),
  numTurns: usageCount,
  model: z.string().max(256),
});
export type CoreChatTabUsage = z.output<typeof CoreChatTabUsageSchema>;

/** The provider usage limit a chat last hit, without provider text (CAN-4114). */
export const CoreChatUsageLimitSchema = z.object({
  provider: z.enum(['claude', 'codex']),
  detectedAt: usageCount,
  resetsAt: usageCount.optional(),
  dismissed: z.boolean(),
});
export type CoreChatUsageLimit = z.output<typeof CoreChatUsageLimitSchema>;

/** A hosted AI Credits request that found no billing source (CAN-4114). */
export const CoreChatNoBillingSourceSchema = z.object({
  provider: z.enum(['claude', 'codex']),
  detectedAt: usageCount,
  /** CAN-5727: the user message whose turn was refused, when recorded. */
  userMessageId: z.string().min(1).max(512).optional(),
  /** CAN-5727: the provider's own sign-in also runs the refused model. */
  signInResolves: z.literal(true).optional(),
  /** CAN-5727: the wallet the refused turn billed, `personal` or `org:<id>`. */
  billingOwner: z.string().min(1).max(80).optional(),
  /** CAN-5727: main's own billing verdict marked it, not error text alone. */
  stamped: z.literal(true).optional(),
});
export type CoreChatNoBillingSource = z.output<
  typeof CoreChatNoBillingSourceSchema
>;

/**
 * CAN-5727: a user message whose turn was refused for AI Credits. It outlives
 * the refusal mark, so a reader that starts after a newer turn replaced the
 * mark still sees the refusal. Bounded to the last 16 per chat.
 */
export const CoreChatRefusedInputSchema = z.object({
  userMessageId: z.string().min(1).max(512),
  provider: z.enum(['claude', 'codex']),
  /** When the refusal was detected, so a later attempt of the input is told apart. */
  detectedAt: usageCount,
  /** The provider's own sign-in also runs the refused model. */
  signInResolves: z.literal(true).optional(),
  /** The wallet the refused attempt billed, `personal` or `org:<id>`. */
  billingOwner: z.string().min(1).max(80).optional(),
});
export type CoreChatRefusedInput = z.output<typeof CoreChatRefusedInputSchema>;

/**
 * Stored facts that chat rows and agent messaging read about a chat tab:
 * counts, flags and model ids only, never message or dropped text (CAN-10126,
 * CAN-10128). Both desktop hosts send it on every chat tab, even empty, and
 * the web core does not; a reader that needs it treats a chat tab without it
 * as from a host that does not project it.
 */
export const CoreChatTabFactsSchema = z.object({
  description: z.string().optional(),
  /** Whether any plugin, skill, collection or MCP server is selected; absent when the chat has no selections record. */
  hasPluginSelections: z.boolean().optional(),
  /** The undelivered message of an expired session; absent when the session is current. */
  staleSession: z
    .object({
      droppedMessageLength: z.number().int().nonnegative(),
      droppedFileReferenceCount: z.number().int().nonnegative(),
      droppedInputMode: z.enum(['typed', 'voice']).optional(),
    })
    .optional(),
  /** CAN-10128: the stored message count; current desktop hosts always send it. */
  messageCount: z.number().int().nonnegative().optional(),
  /** CAN-10128: the default model the tab was stamped with, when stored. */
  defaultStampModel: z.string().optional(),
  /** CAN-10128: whether a person chose the model or the billing source, when stored. */
  modelExplicitlyChosen: z.boolean().optional(),
  billingExplicitlyChosen: z.boolean().optional(),
  /**
   * CAN-10128: how the chat's newest turns ended, by root user message id,
   * newest first and at most `CHAT_TURN_OUTCOME_LIMIT`. Ids, the stored
   * outcome word and times only; current desktop hosts always send it.
   */
  turnOutcomes: z
    .array(
      z.object({
        turnId: z.string(),
        outcome: z.string(),
        settledAt: z.number(),
      }),
    )
    .optional(),
  /**
   * CAN-10128: the input ledger evidence App Advisor chat watchers recover
   * from. Ids, times and the outcome word only; current desktop hosts always
   * send it.
   */
  watcherInputs: z
    .object({
      /** The chat's first input, when it started its own turn: id and start time. */
      start: z
        .object({ inputId: z.string(), occurredAt: z.number() })
        .nullable(),
      /**
       * Ledger inputs, newest accepted first, at most
       * `CHAT_WATCHER_INPUT_LIMIT`: each input's acceptance time and the
       * settled turns it started, in stored order.
       */
      rows: z.array(
        z.object({
          inputId: z.string(),
          acceptedAt: z.number(),
          settled: z.array(
            z.object({ outcome: z.string(), settledAt: z.number() }),
          ),
        }),
      ),
      /** Whether older inputs were left out. */
      truncated: z.boolean(),
    })
    .optional(),
});
export type CoreChatTabFacts = z.output<typeof CoreChatTabFactsSchema>;
export type CoreChatWatcherInputs = NonNullable<
  CoreChatTabFacts['watcherInputs']
>;

/**
 * The evidence behind a chat's runtime status, as flags only: no error text,
 * code or turn id (CAN-10126). Both desktop hosts send it on every runtime
 * record; the web core does not.
 */
export const CoreChatRuntimeEvidenceSchema = z.object({
  hasError: z.boolean(),
  /** The recorded error is an interruption (a restart or a lost session). */
  interrupted: z.boolean(),
  hasActiveTurn: z.boolean(),
  /** The chat's live session can take a queued message as a steer. */
  canSteer: z.boolean(),
});
export type CoreChatRuntimeEvidence = z.output<
  typeof CoreChatRuntimeEvidenceSchema
>;

export const CoreChatTabSummarySchema = z.object({
  trackedPlanImplementation:
    TrackedPlanImplementationSchema.nullable().optional(),
  chatId: id,
  /** The label shown: the custom title when set, else the stored title. */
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
  /** The chat's committed transcript revision; reread transcript pages whose revision differs (CAN-4111). */
  transcriptRevision: z.number().int().nonnegative().optional(),
  /** The title the chat persisted, before any custom title (CAN-9138). */
  storedTitle: z.string().optional(),
  readOnly: z.boolean().optional(),
  facts: CoreChatTabFactsSchema.optional(),
});

export const CoreChatArchiveSummarySchema = z.object({
  chatId: id,
  /** The label shown: the custom title when set, else the stored title. */
  title: z.string(),
  archivedAt: z.string(),
  createdAt: z.string(),
  turnCount: z.number().int().nonnegative(),
  unread: z.boolean(),
  restorable: z.boolean(),
  /** The title the chat persisted, before any custom title (CAN-9138). */
  storedTitle: z.string().optional(),
  /** The name the user set for the chat, if any (CAN-9138). */
  customTitle: z.string().optional(),
  description: z.string().optional(),
  providerId: z.string().optional(),
  modelId: z.string().optional(),
});

const count = z.number().int().nonnegative();

/** CAN-9908: a chat's canonical turn, as a summary row shows it. */
export const CoreChatRuntimeTurnSchema = z.strictObject({
  phase: z.enum(['foreground', 'background', 'idle']),
  /** The running turn's start (epoch ms); absent with no running turn. */
  startedAtMs: count.optional(),
  background: z.strictObject({
    /** Managed delegations running and waiting to run. */
    delegations: z.strictObject({ live: count, queued: count }),
    /** The provider background tasks still live. */
    tasks: count,
  }),
});
export type CoreChatRuntimeTurn = z.output<typeof CoreChatRuntimeTurnSchema>;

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
  /**
   * CAN-10128: each queued user message's queue id and user message id, as
   * App Advisor chat watchers match them; current desktop hosts always send it.
   */
  queuedInputs: z
    .array(z.object({ queueId: z.string(), inputId: z.string() }))
    .optional(),
  lastActivityAt: z.number().optional(),
  /** The running turn's id, as `core.chat.turn.cancel` takes it; absent when none runs or the core does not report it (CAN-4185). */
  activeTurnId: id.optional(),
  /** Whether the core holds this chat's queued entries for editing (`lock`); absent when it does not say, which clients read as unsupported (CAN-6106). */
  queuedEditHold: z.boolean().optional(),
  /** The chat's automatic transient-error retry while one is live, as the desktop core reports it; absent when none runs (CAN-7735). */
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
  /**
   * CAN-9908: the canonical turn's summary facts, as the desktop core keeps
   * them: its phase (background work is not a running turn), the running
   * turn's start, and its background work. Absent when the core records no
   * turn state for the chat or does not report it.
   */
  turn: CoreChatRuntimeTurnSchema.optional(),
});

/** A decimal integer as Core writes it (REST reads it the same way), never converted to a number. */
const decimal = z.string().regex(/^\d+$/);

export const CoreChatQueueSummarySchema = z.object({
  chatId: id,
  /**
   * The state version the entries were read at, as queue commands compare it;
   * the web core sends it, the desktop core leaves it out (CAN-6509).
   */
  stateVersion: decimal.optional(),
  /**
   * The Core session the entries were read from; its state version counts
   * apart from another session's (CAN-6509).
   */
  sessionId: id.optional(),
  entries: z.array(
    z.object({
      id,
      origin: z.enum(['desktop', 'portal']),
      enqueuedAtMs: z.number(),
      revision: z.number().int().min(1).optional(),
      // The queued row as the web core reads it from Core (CAN-6509); the
      // desktop core leaves these out.
      /** The prompt's text. */
      text: z.string().optional(),
      /** The send's client request id, which retires its outbox entry. */
      clientRequestId: id.optional(),
      /** Core's id for the prompt message. */
      messageId: id.optional(),
      /** Core's position for the entry; entries come in this order. */
      queueOrder: decimal.optional(),
      promptSource: z.enum(['human', 'automated']).optional(),
      /** The agent that sent it (`AgentSentInfo`), as Core stored it. */
      agentSent: CanopyJsonValueSchema.optional(),
      /** The watcher that delivered it (`ChatWatcherFiredInfo`). */
      watcherFired: CanopyJsonValueSchema.optional(),
      hasAttachments: z.boolean().optional(),
      /** Why Core holds it: `background_work` while background work runs. */
      waitingReason: z.string().optional(),
      /** The settings that would make Core hold it (`SettingsHeldChange`), in display order. */
      restartHeldChanges: z.array(z.string()).optional(),
      /** A wake turn Core started for background work; absent for a user's prompt. */
      wake: z.literal(true).optional(),
    }),
  ),
});
export type CoreChatQueueEntry = z.output<
  typeof CoreChatQueueSummarySchema
>['entries'][number];

/**
 * A cloud chat's sandbox as the web core last knew it (CAN-6766): `asleep`
 * (stopped or stopping, or its runner session ended), `waking` (a wake is
 * under way), `ready`, or `unknown` (failed, gone, unreadable, or not
 * observed yet).
 */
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

export const CoreChatSnapshotGetResultSchema = z.object({
  workspaceId: id,
  worktreeId: id,
  revision,
  /** Resumes `core.chat.events` for this scope right after `revision` (CAN-4111). */
  eventsCursor: CanopyStreamCursorSchema.optional(),
  /** Present when this scope is served read-only, and why (CAN-6995 S6c-1). */
  readOnly: CoreChatScopeReadOnlySchema.optional(),
  /**
   * The opened chat's Core session, at revision 2 for a chat Core runs a
   * session for; a continued chat names its next session (CAN-6509).
   */
  sessionId: id.optional(),
  tabs: z.object({
    activeTabId: z.string(),
    items: z.array(CoreChatTabSummarySchema),
  }),
  archives: z.array(CoreChatArchiveSummarySchema),
  runtimeByChatId: z.record(id, CoreChatRuntimeSummarySchema),
  queue: z.array(CoreChatQueueSummarySchema),
  pendingApprovals: z.array(CanopyJsonValueSchema).optional(),
  /**
   * Unanswered questions, in the shape `pending_question.upserted` carries
   * (CAN-4185): every live chat's in a task-scope read (no `chatId`), the
   * opened chat's in a chat-scope read (CAN-6319).
   */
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
  /**
   * Chats whose unanswered questions could not be read, so `pendingQuestions`
   * leaves theirs out. A client keeps the questions it shows for them
   * (CAN-6319).
   */
  unreadQuestionChatIds: z.array(id).optional(),
  todos: z.array(CanopyJsonValueSchema).optional(),
  tasks: z.array(CanopyJsonValueSchema).optional(),
  /**
   * The task's sandbox, which all its chats share, as the web core last knew
   * it (CAN-6766); `sandbox.changed` reports later changes. Null: the scope
   * has no cloud sandbox. Absent from a host that doesn't serve it.
   */
  sandbox: CoreChatSandboxSchema.nullable().optional(),
  /**
   * Revision 3, asked for with `conversation: true`: the opened v2 chat's
   * conversation snapshot, the body `GET /api/cloud/chats/:chatId/conversation`
   * answers with the same page size (CAN-6863). Absent for a v1 chat, or
   * when `conversationOmitted` says why.
   */
  conversation: canopyJsonValueSchemaWithin(
    CORE_CHAT_SNAPSHOT_CONVERSATION_MAX_BYTES,
  ).optional(),
  /**
   * Revision 3: why an asked-for conversation is absent, over the cap or
   * past what `conversation` admits (such as its nesting); read it over REST.
   */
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
      /**
       * The name the chat's tab strip shows (`chatTabLabel`): a custom
       * title, else the generated description, else its title. Archived
       * chats have no tab and omit it.
       */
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
