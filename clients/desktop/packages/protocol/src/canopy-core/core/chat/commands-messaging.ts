import {
  TrackedPlanImplementationInputSchema,
  ChatPlanReviewApprovalSchema,
} from '../../chat-plan-review';
import { z } from 'zod';
import { SEND_WHILE_RUNNING_CHOICES } from '../../../remote-control/shell/input-delivery';
import { managedDelegateSenderSchema } from '../../../remote-control/shell/external-agent-sender';
import type { AutoResumeReason } from '../../../remote-control/shell/transcript-metadata';
import {
  CORE_CHAT_MESSAGE_SEND_ACCOUNT_BOUND_REVISION,
  CORE_CHAT_MESSAGE_SEND_SCHEMA_REVISION,
  CORE_CHAT_MESSAGE_SEND_THINKING_RESET_REVISION,
  CoreChatCapabilityStateSchema,
  CoreChatModelConfigSchema,
} from './commands-lifecycle';
import { CoreChatTurnLaunchIntentSchema } from './turn-launch';
import { boundedRecord } from '../../bounded-record';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';

import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyRetryDirectiveSchema,
  type CanopyErrorPayload,
  type CanopyOperationCode,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../shared-messaging';
import {
  CORE_CHAT_MESSAGE_ADMITTED_SINCE_CHANGED,
  CORE_CHAT_TURN_ATTEMPT_STOP_OUTCOMES,
  CoreChatMessageSendAdmittedSinceSchema,
  CoreChatTurnCancelAttemptSchema,
  CoreChatTurnLaunchReceiptSchema,
} from './turn-launch';

const IdentifierSchema = z.string().min(1).max(512);
const RevisionSchema = z.number().int().nonnegative();

const ChatCommandScopeSchema = z.strictObject({
  workspaceId: IdentifierSchema,
  worktreeId: IdentifierSchema,
});

const ChatCommandBaseSchema = z.strictObject({
  scope: ChatCommandScopeSchema,
  commandId: IdentifierSchema,
  chatId: IdentifierSchema,
  expectedRevision: RevisionSchema.optional(),
  _meta: CanopyRequestMetadataSchema.extend({
    idempotencyKey: IdentifierSchema,
  }),
});

export const CoreChatCommandReceiptSchema = z
  .object({
    commandId: IdentifierSchema,
    revision: RevisionSchema,
    outcome: z.enum([
      'applied',
      'already_applied',
      'conflict',
      'not_found',
      'rejected',
    ]),
    reason: z.string().optional(),
    entityId: IdentifierSchema.optional(),
    messageId: IdentifierSchema.optional(),
  })
  .catchall(CanopyJsonValueSchema);

/** A main-owned agent-send fact the daemon reparses; never more than 64 keys. */
const AgentSendJsonObjectSchema = boundedRecord(
  z.record(z.string(), CanopyJsonValueSchema),
  64,
);

/** The longest agent-sender context text a send carries, as its message text. */
export const CORE_CHAT_AGENT_SEND_CONTEXT_MAX_LENGTH = 512 * 1024;

/**
 * CAN-9909 SO-1: the facts of an agent-sent message (`projects.send_message`
 * and the Bot and automation sends), as Electron main resolved and
 * revalidated its sender against its own live sessions. Only the desktop's
 * own core-daemon reads it, from its proven peer holding
 * `core.chat.agentSend`; every other caller is refused
 * `agent_sender_unverifiable`, and main keeps revalidating the sender. The
 * daemon reparses each field and stores it; it never widens what it grants.
 */
export const CoreChatMessageSendAgentSendSchema = z.strictObject({
  version: z.literal(1),
  /** The display attribution (`ChatAgentSentInfo`); a cloud chat sender is refused. */
  agentSent: AgentSendJsonObjectSchema,
  /** Main's acceptance evidence (`AgentSenderProvenance`). */
  provenance: z
    .object({
      version: z.literal(1),
      capturedAt: z.iso.datetime({ offset: true }),
      acceptedInputId: IdentifierSchema,
      sender: AgentSendJsonObjectSchema,
      owner: AgentSendJsonObjectSchema,
    })
    .catchall(CanopyJsonValueSchema),
  hiddenContext: z.strictObject({
    kind: z.literal('agent-sender-context'),
    text: z.string().min(1).max(CORE_CHAT_AGENT_SEND_CONTEXT_MAX_LENGTH),
  }),
  /** `ChatSendTurnOverride`, the per-turn settings a pipeline send was accepted with. */
  turnOverride: z
    .object({ version: z.literal(1) })
    .catchall(CanopyJsonValueSchema)
    .optional(),
  /** `ChatSendAutomationDispatch`; a pipeline sender only. */
  automationDispatch: z
    .object({
      version: z.literal(1),
      automationName: z.string().min(1).max(512),
      presentation: z.enum(['foreground', 'background']),
    })
    .catchall(CanopyJsonValueSchema)
    .optional(),
  /** `agentSendSetup`: held until the sender's code task finishes setup. */
  setup: z
    .strictObject({
      version: z.literal(1),
      startedChat: z.literal(true).optional(),
    })
    .optional(),
});

/** What the core accepted an agent send as (`AgentSendAcceptanceFacts`). */
export const CoreChatAgentSendAcceptanceSchema = z.strictObject({
  acceptedInputId: IdentifierSchema,
  disposition: z.enum(['started', 'queued']),
  queuedMessageId: IdentifierSchema.optional(),
  acceptedAt: z.iso.datetime({ offset: true }),
});

/** Every auto-resume reason, so a new one fails the typecheck until listed. */
const AUTO_RESUME_REASONS = [
  'app_shutdown',
  'usage_limit',
  'authentication',
  'provider_sign_in',
  'auth_recovery',
] as const satisfies readonly AutoResumeReason[];

const HOST_SEND_TEXT_MAX = 200_000;

/**
 * CAN-9908: the Electron main features that send a chat message on their own
 * (a usage-limit Resume, a Bot resume, a watcher delivery, a delegate's
 * request), as `desktop-main:<feature>` callers name them.
 */
export const CORE_CHAT_HOST_SEND_FEATURES = [
  'usage-resume',
  'bot-resume',
  'watcher-delivery',
  'delegation',
  'managed-delegation',
] as const;

/**
 * CAN-9908: the facts of a send Electron main makes on its own behalf. Only
 * the launching desktop's proven peer (`core.chat.agentSend`) may send them;
 * any other caller is refused typed, never stripped. Each fact is what main's
 * in-process send stores or hands the turn for the same send.
 */
export const CoreChatMessageSendHostSendSchema = z.strictObject({
  feature: z.enum(CORE_CHAT_HOST_SEND_FEATURES),
  /** Usage attribution: the send is an automation's, not a person's. */
  initiationSource: z.literal('automation').optional(),
  /** Durable resume provenance, stored on the user message. */
  autoResume: z
    .strictObject({
      reason: z.enum(AUTO_RESUME_REASONS),
      providerName: z.string().min(1).max(256).optional(),
      resumesUserMessageId: IdentifierSchema.optional(),
      resendsUserMessage: z.boolean(),
    })
    .optional(),
  /** Main's marker that the send resumes a turn an app restart interrupted. */
  resumesInterruptedTurn: z.literal(true).optional(),
  /** Provider-only watcher payload details; never shown in the transcript. */
  hiddenContext: z
    .strictObject({
      kind: z.literal('canopy-watcher-event'),
      text: z.string().min(1).max(HOST_SEND_TEXT_MAX),
    })
    .optional(),
  /** The fired watcher the message renders as. */
  watcherFired: z
    .strictObject({
      kind: z.string().min(1).max(256),
      combinedWatchers: z
        .array(
          z.strictObject({
            kind: z.string().min(1).max(256),
            text: z.string().max(HOST_SEND_TEXT_MAX),
          }),
        )
        .max(64)
        .optional(),
    })
    .optional(),
  /** A queue row no surface renders (a delegate's request to its parent). */
  internalRow: z
    .strictObject({
      kind: z.literal('delegation-request'),
      delegationId: IdentifierSchema,
      displayLine: z.string().min(1).max(512),
    })
    .optional(),
  /** The managed delegate that sent the message, from main's broker record. */
  agentSent: managedDelegateSenderSchema.optional(),
  /** Main's delegation delivery id; main's broker keeps its live-root check. */
  managedDelegationDeliveryId: IdentifierSchema.optional(),
});

export const CoreChatMessageSendParamsSchema = ChatCommandBaseSchema.extend({
  trackedPlanImplementation: TrackedPlanImplementationInputSchema.optional(),
  planReviewApproval: ChatPlanReviewApprovalSchema.optional(),
  messageId: IdentifierSchema,
  text: z.string(),
  /** Attachments uploaded to this chat before the send; a host without uploads refuses them. */
  attachments: z
    .array(z.strictObject({ attachmentId: IdentifierSchema }))
    .min(1)
    .max(10)
    .optional(),
  /**
   * This message's model, as the core's catalog and `chat.set_model` name it;
   * absent keeps the chat's (CAN-6092).
   */
  model: IdentifierSchema.optional(),
  /**
   * This message's thinking and speed settings; absent keeps the chat's.
   * Revision 4 also takes `thinkingLevel: null`, the reset to the default.
   */
  modelConfig: CoreChatModelConfigSchema.extend({
    thinkingLevel: z.string().nullable().optional(),
  }).optional(),
  /**
   * Revision 4: a resend whose first answer was lost; the runtime answers the
   * turn it accepted under this key, if any, before anything else.
   */
  retryUncertain: z.literal(true).optional(),
  /** The account's workspace files the message mentions; a host without them refuses. */
  fileReferences: z
    .array(
      z.strictObject({
        kind: z.literal('workspace-file'),
        workspaceFileId: IdentifierSchema,
      }),
    )
    .min(1)
    .max(20)
    .optional(),
  /**
   * What the user chose for a send while a turn runs; absent means `queue`.
   * Carried only: no core reads it yet (CAN-7349).
   */
  sendWhileRunning: z.enum(SEND_WHILE_RUNNING_CHOICES).optional(),
  /** The turn the user saw running when they chose to steer; unread for now. */
  steerTurnId: IdentifierSchema.optional(),
  origin: z
    .strictObject({
      kind: z.literal('terminalInitialPrompt'),
      turnTimerMessageId: IdentifierSchema,
    })
    .optional(),
  /**
   * The account the send was pressed under, as `core.runtime.initialize`
   * names it (`authentication.principal.userId`): revision 3, sent only when
   * the runtime advertises it (CAN-6828).
   */
  expectedPrincipalId: IdentifierSchema.optional(),
  /**
   * Row 34's send precondition (CAN-9909 8-C D2): the queue's admitted user
   * message ids as the caller read them; a changed set refuses the send
   * before any write. Only the desktop's own core-daemon reads it.
   */
  admittedSince: CoreChatMessageSendAdmittedSinceSchema.optional(),
  /**
   * CAN-9199 L2-1': the launch settings stored on the send's attempt, so a
   * queue drain (or a resume) launches it without another press. Only the
   * desktop's own core-daemon reads it, from its proven peer, and a stored
   * intent is admitted again at drain or resume (approval policy revision,
   * root realpath), never trusted as stored.
   */
  launchIntent: CoreChatTurnLaunchIntentSchema.optional(),
  /** CAN-9909 SO-1: an agent send's facts. See {@link CoreChatMessageSendAgentSendSchema}. */
  agentSend: CoreChatMessageSendAgentSendSchema.optional(),
  /**
   * CAN-9912 L6: hook-initiated workflow prompt (for example a PR status bar
   * action); commits `userMessageSource: 'hook'` on the daemon chat host.
   * Only on a standard send without `origin` or `agentSend`.
   */
  initiationSource: z.literal('hook').optional(),
  /** CAN-9908: main's own send's facts. See {@link CoreChatMessageSendHostSendSchema}. */
  hostSend: CoreChatMessageSendHostSendSchema.optional(),
  /** Revision 2, 3 or 4, sent only when the runtime advertises it. */
  revision: z
    .union([
      z.literal(CORE_CHAT_MESSAGE_SEND_SCHEMA_REVISION),
      z.literal(CORE_CHAT_MESSAGE_SEND_ACCOUNT_BOUND_REVISION),
      z.literal(CORE_CHAT_MESSAGE_SEND_THINKING_RESET_REVISION),
    ])
    .optional(),
})
  .refine(
    (params) =>
      params.expectedPrincipalId === undefined ||
      (params.revision ?? 0) >= CORE_CHAT_MESSAGE_SEND_ACCOUNT_BOUND_REVISION,
    { message: 'An expected principal needs revision 3.' },
  )
  .refine(
    (params) =>
      (params.modelConfig?.thinkingLevel !== null &&
        params.retryUncertain === undefined) ||
      params.revision === CORE_CHAT_MESSAGE_SEND_THINKING_RESET_REVISION,
    { message: 'A thinking reset or an uncertain retry needs revision 4.' },
  )
  .refine(
    (params) =>
      !params.agentSend ||
      (params.origin === undefined &&
        params.agentSend.provenance.acceptedInputId === params.messageId),
    {
      message:
        'An agent send is a standard send of the message its provenance accepted.',
    },
  )
  .refine(
    (params) =>
      params.initiationSource === undefined ||
      (params.origin === undefined && params.agentSend === undefined),
    {
      message:
        'A hook initiation applies only to a standard user-triggered send.',
    },
  )
  .refine(
    (params) =>
      params.hostSend === undefined ||
      (params.origin === undefined &&
        params.agentSend === undefined &&
        params.initiationSource === undefined),
    {
      message:
        "A host send is a standard send of main's own, apart from hook and agent sends.",
    },
  )
  .refine(
    (params) =>
      !params.origin ||
      (!params.planReviewApproval && !params.trackedPlanImplementation),
    {
      message: 'Plan approval requires a canonical implementation message.',
    },
  )
  .refine(
    (params) =>
      !params.trackedPlanImplementation ||
      (params.trackedPlanImplementation.userMessageId === params.messageId &&
        (!params.planReviewApproval ||
          (params.planReviewApproval.planId ===
            params.trackedPlanImplementation.planId &&
            params.planReviewApproval.revisionNumber ===
              params.trackedPlanImplementation.revisionNumber))),
    {
      message:
        'Implementation must identify the sent message and reviewed revision.',
    },
  );

/**
 * `core.chat.message.send`'s receipt. Revision 2 adds what the web core's
 * send accepted the turn with, as `POST /cloud/chats/:id/conversation/turns`
 * answers it (CAN-6092): each field is optional, and the desktop core never
 * sets them.
 */
export const CoreChatMessageSendResultSchema =
  CoreChatCommandReceiptSchema.extend({
    /** The Core session that accepted the turn; another after a worktree rebuild. */
    sessionId: IdentifierSchema.optional(),
    /** The model definition the turn runs on; null on the chat's default. */
    modelDefinitionId: IdentifierSchema.nullable().optional(),
    modelSelectionMode: z.enum(['auto', 'manual']).optional(),
    /** The model Auto picked for this turn, for its attribution chip. */
    autoRouting: z
      .strictObject({
        autoRoutedModel: IdentifierSchema,
        autoRoutedModelLabel: z.string().optional(),
      })
      .optional(),
    /** Why routing ran the turn on another model than asked. */
    modelRoutingNotice: z.string().optional(),
    /** The capability state the turn was accepted with. */
    capabilities: CoreChatCapabilityStateSchema.optional(),
    /** Set with `applied` when the send was admitted but its dispatch failed, so no turn runs; `reason` says why (CAN-7735). */
    turnDispatch: z.literal('failed').optional(),
    /**
     * The single-use launch receipt a daemon-served standard send minted with
     * its prompt (CAN-9909 8-C D2), for `core.chat.turn.launch`. The web core
     * never sets it.
     */
    launchReceipt: CoreChatTurnLaunchReceiptSchema.optional(),
    /** CAN-9909 SO-1: an agent send's acceptance, durable with its receipt. */
    agentSendAcceptance: CoreChatAgentSendAcceptanceSchema.optional(),
  });

/** A queued entry's revision as the caller last read it (CAN-4112). */
const EntryRevisionSchema = z
  .number()
  .int()
  .min(1)
  .max(Number.MAX_SAFE_INTEGER);

export const CoreChatQueueEntryCancelParamsSchema =
  ChatCommandBaseSchema.extend({
    entryId: IdentifierSchema,
    entryRevision: EntryRevisionSchema.optional(),
  });

/** One host path a desktop queued entry names (Windows long paths fit). */
const HostAttachmentPathSchema = z.string().min(1).max(32_768);
const HostAttachmentListMax = 1_000;

/**
 * A queued edit's host attachments (CAN-9199 S29a), as this computer's own
 * window captured them: `replace` sets the entry's file references,
 * attachment paths and prompt contexts to exactly these, and `clear` removes
 * them all. Absent keeps the entry's attachments. Only the desktop's trusted
 * binding to its own core-daemon sends it; any other core refuses it as
 * `capability_unavailable` rather than dropping it.
 */
export const CoreChatQueueEntryEditAttachmentsSchema = z.discriminatedUnion(
  'mode',
  [
    z.strictObject({
      mode: z.literal('replace'),
      fileReferences: z
        .array(
          z.strictObject({
            displayPath: HostAttachmentPathSchema,
            absolutePath: HostAttachmentPathSchema,
            repoName: z.string().min(1).max(32_768).optional(),
            kind: z.string().min(1).max(32_768).optional(),
            textStart: z.number().int().nonnegative().optional(),
          }),
        )
        .max(HostAttachmentListMax)
        .optional(),
      attachmentPaths: z
        .array(HostAttachmentPathSchema)
        .max(HostAttachmentListMax)
        .optional(),
      attachmentPromptContexts: z
        .array(
          z.strictObject({
            attachmentPath: HostAttachmentPathSchema,
            promptKind: z.enum(['in-app-browser-resource', 'linear-ticket']),
          }),
        )
        .max(HostAttachmentListMax)
        .optional(),
    }),
    z.strictObject({ mode: z.literal('clear') }),
  ],
);

export const CoreChatQueueEntryUpdateParamsSchema =
  ChatCommandBaseSchema.extend({
    entryId: IdentifierSchema,
    entryRevision: EntryRevisionSchema.optional(),
    mutation: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('edit'),
        text: z.string(),
        inputMode: z.enum(['typed', 'voice']).optional(),
        /** The caller's hold on the entry, released with the edit (CAN-6106); a core without cloud holds refuses it. */
        acquisitionId: IdentifierSchema.optional(),
        /** The edit's host attachments; absent keeps the entry's. See {@link CoreChatQueueEntryEditAttachmentsSchema}. */
        attachments: CoreChatQueueEntryEditAttachmentsSchema.optional(),
      }),
      z.strictObject({ kind: z.literal('steer') }),
      z.strictObject({
        kind: z.literal('move'),
        beforeEntryId: IdentifierSchema.nullable(),
      }),
      z.strictObject({
        kind: z.literal('lock'),
        /** true holds the entry for editing; false releases it. */
        locked: z.boolean(),
        /** The holder's acquisition; an unlock names the acquisition it releases. */
        acquisitionId: IdentifierSchema.optional(),
      }),
    ]),
  });

/**
 * Revision 2 of `core.chat.queue.entry.force` (CAN-6924): Send now may stop
 * the running turn first (`interruptTurnId`, its exact run source key, which
 * the runtime checks atomically with the promotion), and may run a turn the
 * runtime holds for background work on the settings that work started with
 * (`settings: 'kept'`). Sent only when the runtime advertises it.
 */
export const CORE_CHAT_QUEUE_ENTRY_FORCE_SEND_NOW_REVISION = 2;

export const CoreChatQueueEntryForceParamsSchema = ChatCommandBaseSchema.extend(
  {
    entryId: IdentifierSchema,
    entryRevision: EntryRevisionSchema.optional(),
    /** Revision 2: the running turn to stop first, by its run source key. */
    interruptTurnId: z.string().trim().min(1).max(256).optional(),
    /** Revision 2: run on the settings held background work started with. */
    settings: z.literal('kept').optional(),
    revision: z
      .literal(CORE_CHAT_QUEUE_ENTRY_FORCE_SEND_NOW_REVISION)
      .optional(),
  },
).refine(
  (params) =>
    (params.interruptTurnId === undefined && params.settings === undefined) ||
    params.revision === CORE_CHAT_QUEUE_ENTRY_FORCE_SEND_NOW_REVISION,
  { message: 'interruptTurnId and settings need revision 2.' },
);

export const CoreChatTurnCancelParamsSchema = z
  .strictObject({
    chatId: IdentifierSchema,
    turnId: IdentifierSchema.optional(),
    /**
     * Stop (keep the text for Edit) or Dismiss a worktree's first message
     * before it went in, instead of one turn (CAN-6106); a core that holds no
     * first messages refuses it.
     */
    firstMessage: z.enum(['stop', 'dismiss']).optional(),
    /**
     * CAN-9909 8-C D4-Stop: the exact Stop of one daemon launch attempt, by
     * its receipt and run; only the proven desktop peer sends it.
     */
    attempt: CoreChatTurnCancelAttemptSchema.optional(),
    reason: z.enum(['user', 'superseded', 'shutdown', 'policy', 'timeout']),
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  })
  .refine(
    (params) =>
      [params.turnId, params.firstMessage, params.attempt].filter(
        (arm) => arm !== undefined,
      ).length === 1,
    'Name exactly one of turnId, firstMessage and attempt.',
  );

export const CoreChatTurnCancelResultSchema = z
  .object({
    chatId: IdentifierSchema,
    workspaceId: IdentifierSchema,
    worktreeId: z.string().nullable(),
    title: z.string().max(512),
    state: z.enum([
      'idle',
      'queued',
      'running',
      'awaiting_user',
      'completed',
      'failed',
      'archived',
    ]),
    revision: RevisionSchema,
    providerId: z.string().nullable().optional(),
    modelId: z.string().nullable().optional(),
    providerSessionId: z.string().nullable().optional(),
    targetId: z.string().nullable().optional(),
    createdAt: z.iso.datetime({ offset: true }),
    updatedAt: z.iso.datetime({ offset: true }),
  })
  .catchall(CanopyJsonValueSchema);

export const CoreChatTurnCancelErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      'core.chat.turn.invalidState',
      'core.chat.turn.revisionConflict',
      'core.chat.turn.notFound',
    ])
    .optional(),
  retry: z.discriminatedUnion('kind', [
    CanopyRetryDirectiveSchema.options[0],
    CanopyRetryDirectiveSchema.options[1],
    CanopyRetryDirectiveSchema.options[3],
  ]),
});

/**
 * `core.chat.send.supersede` (CAN-6856): stops a send the client gave up on
 * from applying, so sending its text again never runs it twice.
 */
export const CoreChatSendSupersedeParamsSchema = z.strictObject({
  scope: ChatCommandScopeSchema,
  chatId: IdentifierSchema,
  /** The `core.chat.message.send` commandId to supersede. */
  commandId: IdentifierSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CoreChatSendSupersedeResultSchema = z.discriminatedUnion(
  'outcome',
  [
    /** No session accepted the send, and none will. */
    z.strictObject({
      outcome: z.literal('superseded'),
      commandId: IdentifierSchema,
    }),
    /** The send was accepted before the supersede: it stands. */
    z.strictObject({
      outcome: z.literal('applied'),
      commandId: IdentifierSchema,
      entityId: IdentifierSchema,
      messageId: IdentifierSchema,
    }),
  ],
);

export const CoreChatSendSupersedeErrorSchema = CanopyErrorPayloadSchema.extend(
  {
    code: z
      .enum([
        'core.chat.send.supersede.invalidState',
        'core.chat.send.supersede.unavailable',
      ])
      .optional(),
    retry: z.discriminatedUnion('kind', [
      CanopyRetryDirectiveSchema.options[0],
      CanopyRetryDirectiveSchema.options[1],
      CanopyRetryDirectiveSchema.options[3],
    ]),
  },
);

const KeyedRetrySchema = z.discriminatedUnion('kind', [
  CanopyRetryDirectiveSchema.options[0],
  CanopyRetryDirectiveSchema.options[2],
  CanopyRetryDirectiveSchema.options[3],
]);

function keyedErrorSchema<
  const Codes extends [CanopyOperationCode, ...CanopyOperationCode[]],
>(codes: Codes): z.ZodType<CanopyErrorPayload> {
  return CanopyErrorPayloadSchema.extend({
    code: z.enum(codes).optional(),
    retry: KeyedRetrySchema,
  });
}

export const CORE_CHAT_MESSAGE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.message.send': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
      params: CoreChatMessageSendParamsSchema,
      result: CoreChatMessageSendResultSchema,
      error: keyedErrorSchema([
        'core.chat.scopeReadOnly',
        'core.chat.message.invalidState',
        'core.chat.message.revisionConflict',
        'core.chat.message.notFound',
        'core.chat.message.accountChanged',
        CORE_CHAT_MESSAGE_ADMITTED_SINCE_CHANGED,
        // CAN-9199 S27a: the daemon chat host refused before admitting the
        // send, since its scope's storage did not resolve while a deletion
        // fence was held (kind unavailable, retry never).
        'core.chat.scope.storageUnresolved',
      ]),
    }),
    'core.chat.queue.entry.cancel': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
      params: CoreChatQueueEntryCancelParamsSchema,
      result: CoreChatCommandReceiptSchema,
      error: keyedErrorSchema([
        'core.chat.scopeReadOnly',
        'core.chat.entryNotQueued',
        'core.chat.revisionConflict',
        // CAN-9199 S27a: the daemon chat host refused before admitting the
        // command, since its scope's storage did not resolve while a deletion
        // fence was held (kind unavailable, retry never).
        'core.chat.scope.storageUnresolved',
      ]),
    }),
    'core.chat.queue.entry.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
      params: CoreChatQueueEntryUpdateParamsSchema,
      result: CoreChatCommandReceiptSchema,
      error: keyedErrorSchema([
        'core.chat.scopeReadOnly',
        'core.chat.entryNotQueued',
        'core.chat.revisionConflict',
        'core.chat.busy',
        'core.chat.scope.storageUnresolved',
      ]),
    }),
    'core.chat.turn.cancel': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.write'],
      params: CoreChatTurnCancelParamsSchema,
      result: CoreChatTurnCancelResultSchema.extend({
        /**
         * A first-message cancel's outcome: whether the message was taken
         * back, and Stop's text for Edit, uncapped as the message is
         * (CAN-6106).
         */
        firstMessage: z
          .strictObject({ withdrawn: z.boolean(), text: z.string().optional() })
          .optional(),
        /** CAN-9909 8-C D4-Stop: what an `attempt` Stop did. */
        attemptStop: z.enum(CORE_CHAT_TURN_ATTEMPT_STOP_OUTCOMES).optional(),
      }),
      error: CoreChatTurnCancelErrorSchema,
    }),
    'core.chat.queue.entry.force': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
      params: CoreChatQueueEntryForceParamsSchema,
      result: CoreChatCommandReceiptSchema,
      error: keyedErrorSchema([
        'core.chat.scopeReadOnly',
        'core.chat.entryNotQueued',
        'core.chat.revisionConflict',
        'core.chat.busy',
        'core.chat.policyDenied',
      ]),
    }),
  });

/**
 * Served by the web core only (CAN-6856), so kept out of the composed
 * registry: the desktop core answers `capability_unavailable`.
 */
export const CORE_CHAT_SEND_SUPERSEDE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.send.supersede': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.write'],
      params: CoreChatSendSupersedeParamsSchema,
      result: CoreChatSendSupersedeResultSchema,
      error: CoreChatSendSupersedeErrorSchema,
    }),
  });
