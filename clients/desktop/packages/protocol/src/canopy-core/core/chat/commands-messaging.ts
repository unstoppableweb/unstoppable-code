import {
  PairedSenderSchema,
  VoiceBridgeIdentitySchema,
} from '../voice/conversation';
import {
  TrackedPlanImplementationInputSchema,
  ChatPlanReviewApprovalSchema,
} from '../../chat-plan-review';
import { z } from 'zod';
import {
  BOT_MODE_ORIGINS_FLOOR,
  BOT_MODE_ORIGINS_MAX,
} from '../../../bots/bot-mode-origins';
import { isBotDecisionWatcher } from '../bots/decisions';
import { SEND_WHILE_RUNNING_CHOICES } from '../../../remote-control/shell/input-delivery';
import {
  externalAgentSenderSchema,
  managedDelegateSenderSchema,
} from '../../../remote-control/shell/external-agent-sender';
import type { AutoResumeReason } from '../../../remote-control/shell/transcript-metadata';
import {
  CORE_CHAT_MESSAGE_SEND_ACCOUNT_BOUND_REVISION,
  CORE_CHAT_MESSAGE_SEND_SCHEMA_REVISION,
  CORE_CHAT_MESSAGE_SEND_THINKING_RESET_REVISION,
  CoreChatCapabilityStateSchema,
  CoreChatModelConfigSchema,
} from './commands-lifecycle';
import { CoreChatExpectedAccountSchema } from './resume-account';
import { CoreChatTurnComposerBillingSchema } from './turn-billing';
import { CoreChatTurnLaunchIntentSchema } from './turn-launch';
import { boundedRecord } from '../../bounded-record';
import { canopyJsonValueSchemaWithin } from '../../errors';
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
import {
  CORE_CHAT_HOST_ATTACHMENTS_MAX_LENGTH,
  CoreChatMessageSendHostAttachmentsSchema,
  hostAttachmentFields,
} from './host-attachments';

export const CORE_CHAT_FOLLOW_UP_ENDED =
  'The turn ended before the follow-up was queued.';

export const CORE_CHAT_FOLLOW_UP_BILLING_UNSERVED =
  'follow_up_billing_unserved';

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

const AgentSendJsonObjectSchema = boundedRecord(
  z.record(z.string(), CanopyJsonValueSchema),
  64,
);

export const CORE_CHAT_AGENT_SEND_CONTEXT_MAX_LENGTH = 512 * 1024;

const AutomationGrantNameSchema = z.string().min(1).max(512);

export const CoreChatAutomationGrantsSchema = z.strictObject({
  packageOverlay: canopyJsonValueSchemaWithin(262_144).optional(),
  pluginSelections: canopyJsonValueSchemaWithin(262_144).optional(),
  sharedConnectionWrites: boundedRecord(
    z.record(
      AutomationGrantNameSchema,
      z.array(AutomationGrantNameSchema).max(512),
    ),
    64,
  ).optional(),
  artifactRepublishAutomationId: IdentifierSchema.optional(),
});
export type CoreChatAutomationGrants = z.output<
  typeof CoreChatAutomationGrantsSchema
>;

const AgentSendAutomationDispatchSchema = z.strictObject({
  version: z.literal(1),
  automationName: z.string().max(512),
  presentation: z.enum(['foreground', 'background']),
  scheduleId: IdentifierSchema.optional(),
  executionContext: IdentifierSchema.optional(),
  ...CoreChatAutomationGrantsSchema.shape,
  ownApprovals: z.literal(true).optional(),
  initiated: z
    .strictObject({
      origin: z.strictObject({
        kind: z.literal('automation'),
        sourceId: IdentifierSchema,
        occurrenceKey: IdentifierSchema.optional(),
      }),
      presentation: z.enum(['focus', 'open', 'none']),
    })
    .optional(),
});

export const CoreChatMessageSendAgentSendSchema = z.strictObject({
  version: z.literal(1),
  agentSent: AgentSendJsonObjectSchema,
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
  turnOverride: z
    .object({ version: z.literal(1) })
    .catchall(CanopyJsonValueSchema)
    .optional(),
  automationDispatch: AgentSendAutomationDispatchSchema.optional(),
  setup: z
    .strictObject({
      version: z.literal(1),
      startedChat: z.literal(true).optional(),
    })
    .optional(),
});

export const CoreChatMessageSendAgentSenderOnlySchema = z.strictObject({
  version: z.literal(1),
  agentSent: externalAgentSenderSchema,
});

export const CoreChatMessageSendAgentSendFieldSchema = z.union([
  CoreChatMessageSendAgentSendSchema,
  CoreChatMessageSendAgentSenderOnlySchema,
]);

export const CoreChatAgentSendAcceptanceSchema = z.strictObject({
  acceptedInputId: IdentifierSchema,
  disposition: z.enum(['started', 'queued']),
  queuedMessageId: IdentifierSchema.optional(),
  acceptedAt: z.iso.datetime({ offset: true }),
});

const AUTO_RESUME_REASONS = [
  'app_shutdown',
  'usage_limit',
  'authentication',
  'provider_sign_in',
  'auth_recovery',
] as const satisfies readonly AutoResumeReason[];

const HOST_SEND_TEXT_MAX = 200_000;

export const CORE_CHAT_HOST_SEND_HOOK_FEATURES = [
  'builtin-gh-chat',
  'hook-chat',
  'rebase-conflict-chat',
] as const;

export const CORE_CHAT_HOST_SEND_FEATURES = [
  'usage-resume',
  'bot-resume',
  'watcher-delivery',
  'delegation',
  'managed-delegation',
  'split-agent',
  'automation-run',
  ...CORE_CHAT_HOST_SEND_HOOK_FEATURES,
] as const;

const HOOK_FEATURES: ReadonlySet<string> = new Set(
  CORE_CHAT_HOST_SEND_HOOK_FEATURES,
);

export const CoreChatMessageSendBotModeOriginsSchema = z.union([
  z.array(IdentifierSchema).max(BOT_MODE_ORIGINS_MAX),
  z.literal(BOT_MODE_ORIGINS_FLOOR),
]);

export const CoreChatMessageSendHostSendSchema = z
  .strictObject({
    feature: z.enum(CORE_CHAT_HOST_SEND_FEATURES),
    initiationSource: z.enum(['automation', 'hook']).optional(),
    autoResume: z
      .strictObject({
        reason: z.enum(AUTO_RESUME_REASONS),
        providerName: z.string().min(1).max(256).optional(),
        resumesUserMessageId: IdentifierSchema.optional(),
        resendsUserMessage: z.boolean(),
      })
      .optional(),
    resumesInterruptedTurn: z.literal(true).optional(),
    requiredAccountProxyConnectionId: IdentifierSchema.optional(),
    expectedAccount: CoreChatExpectedAccountSchema.optional(),
    hiddenContext: z
      .strictObject({
        kind: z.literal('canopy-watcher-event'),
        text: z.string().min(1).max(HOST_SEND_TEXT_MAX),
      })
      .optional(),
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
    internalRow: z
      .strictObject({
        kind: z.literal('delegation-request'),
        delegationId: IdentifierSchema,
        displayLine: z.string().min(1).max(512),
      })
      .optional(),
    agentSent: managedDelegateSenderSchema.optional(),
    managedDelegationDeliveryId: IdentifierSchema.optional(),
    botModeOrigins: CoreChatMessageSendBotModeOriginsSchema.optional(),
    automationRun: z
      .strictObject({
        scheduleId: IdentifierSchema,
        automationName: z.string().min(1).max(512).optional(),
        executionContext: z.string().min(1).max(512),
      })
      .optional(),
    remoteInput: z.literal(true).optional(),
  })
  .refine(
    (hostSend) =>
      hostSend.remoteInput === undefined ||
      (hostSend.feature === 'watcher-delivery' &&
        isBotDecisionWatcher(hostSend.watcherFired)),
    { message: "Only a decision's answer names another device's input." },
  )
  .refine(
    (hostSend) =>
      (hostSend.feature === 'automation-run') ===
        (hostSend.automationRun !== undefined) &&
      (hostSend.automationRun === undefined ||
        (hostSend.initiationSource === 'automation' &&
          hostSend.autoResume === undefined &&
          hostSend.resumesInterruptedTurn === undefined &&
          hostSend.watcherFired === undefined &&
          hostSend.hiddenContext === undefined &&
          hostSend.internalRow === undefined &&
          hostSend.agentSent === undefined &&
          hostSend.managedDelegationDeliveryId === undefined)),
    { message: 'An automation run names its schedule and nothing else.' },
  )
  .refine(
    (hostSend) =>
      HOOK_FEATURES.has(hostSend.feature) ===
      (hostSend.initiationSource === 'hook'),
    { message: "Only a hook feature sends, and always sends, source 'hook'." },
  )
  .refine(
    (hostSend) =>
      hostSend.requiredAccountProxyConnectionId === undefined ||
      (hostSend.feature === 'usage-resume' &&
        hostSend.resumesInterruptedTurn === true),
    { message: 'Only a usage resume stays on one account proxy connection.' },
  )
  .refine(
    (hostSend) =>
      hostSend.expectedAccount === undefined ||
      (hostSend.feature === 'usage-resume' &&
        hostSend.resumesInterruptedTurn === true),
    { message: 'Only a usage resume names the account it has to run on.' },
  );

export {
  CORE_CHAT_HOST_ATTACHMENTS_MAX_LENGTH,
  CoreChatHostAttachmentPathSchema,
  CoreChatHostAttachmentPromptContextSchema,
  CoreChatHostFileReferenceSchema,
  CoreChatMessageSendHostAttachmentsSchema,
} from './host-attachments';

const SAVE_ONLY_SEND_FIELDS: ReadonlySet<string> = new Set([
  '_meta',
  'scope',
  'commandId',
  'chatId',
  'messageId',
  'text',
  'hostAttachments',
  'saveOnly',
]);

export const CoreChatMessageSendParamsSchema = ChatCommandBaseSchema.extend({
  trackedPlanImplementation: TrackedPlanImplementationInputSchema.optional(),
  planReviewApproval: ChatPlanReviewApprovalSchema.optional(),
  messageId: IdentifierSchema,
  text: z.string(),
  attachments: z
    .array(z.strictObject({ attachmentId: IdentifierSchema }))
    .min(1)
    .max(10)
    .optional(),
  model: IdentifierSchema.optional(),
  modelConfig: CoreChatModelConfigSchema.extend({
    thinkingLevel: z.string().nullable().optional(),
  }).optional(),
  retryUncertain: z.literal(true).optional(),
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
  sendWhileRunning: z.enum(SEND_WHILE_RUNNING_CHOICES).optional(),
  expectedTurnRunId: IdentifierSchema.optional(),
  steerTurnId: IdentifierSchema.optional(),
  origin: z
    .strictObject({
      kind: z.literal('terminalInitialPrompt'),
      turnTimerMessageId: IdentifierSchema.optional(),
    })
    .optional(),
  expectedPrincipalId: IdentifierSchema.optional(),
  admittedSince: CoreChatMessageSendAdmittedSinceSchema.optional(),
  launchIntent: CoreChatTurnLaunchIntentSchema.optional(),
  resendOf: CoreChatTurnLaunchReceiptSchema.optional(),
  mainHosted: z.literal(true).optional(),
  mainClaims: z.literal(true).optional(),
  saveOnly: z.literal(true).optional(),
  pairedSender: PairedSenderSchema.optional(),
  stagePrompt: z.literal(true).optional(),
  remoteBridge: VoiceBridgeIdentitySchema.optional(),
  pairedFullWindow: z.literal(true).optional(),
  agentSend: CoreChatMessageSendAgentSendFieldSchema.optional(),
  mayQueueAgentSend: z.literal(true).optional(),
  initiationSource: z.literal('hook').optional(),
  hostSend: CoreChatMessageSendHostSendSchema.optional(),
  botModeOrigins: CoreChatMessageSendBotModeOriginsSchema.optional(),
  hostAttachments: CoreChatMessageSendHostAttachmentsSchema.optional(),
  pendingSystemInstructionIds: z
    .array(IdentifierSchema)
    .min(1)
    .max(100)
    .optional(),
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
      params.expectedTurnRunId === undefined ||
      (params.sendWhileRunning !== undefined &&
        !params.origin &&
        !params.agentSend &&
        !params.hostSend &&
        !params.planReviewApproval &&
        !params.trackedPlanImplementation &&
        !params.stagePrompt &&
        !params.remoteBridge),
    { message: 'A run precondition requires a local follow-up.' },
  )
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
        (!('provenance' in params.agentSend) ||
          params.agentSend.provenance.acceptedInputId === params.messageId)),
    {
      message:
        'An agent send is a standard send of the message its provenance accepted.',
    },
  )
  .refine(
    (params) =>
      params.initiationSource === undefined || params.agentSend === undefined,
    {
      message:
        'A hook initiation applies only to a standard user-triggered send.',
    },
  )
  .refine(
    (params) =>
      !params.origin ||
      (params.origin.turnTimerMessageId === undefined) ===
        (params.initiationSource === 'hook'),
    {
      message:
        "A terminal prompt names its turn timer, except a hook's, which opens none.",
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
      (params.hostSend?.requiredAccountProxyConnectionId === undefined &&
        params.hostSend?.expectedAccount === undefined) ||
      (params.mainHosted === undefined && params.mainClaims === undefined),
    {
      message:
        'A resume that stays on one connection or account runs on the core.',
    },
  )
  .refine(
    (params) =>
      params.botModeOrigins === undefined ||
      ((params.stagePrompt === true ||
        params.mainHosted === true ||
        params.launchIntent !== undefined) &&
        params.hostSend === undefined &&
        params.resendOf === undefined),
    {
      message:
        "A send's Bots come only with a staged prompt, a turn the core starts or a follow-up Electron main runs.",
    },
  )
  .refine(
    (params) =>
      params.pairedFullWindow === undefined ||
      (params.remoteBridge !== undefined &&
        params.trackedPlanImplementation !== undefined &&
        params.planReviewApproval === undefined &&
        params.sendWhileRunning === undefined),
    {
      message:
        "A full paired window is named only with the plan its device's message starts.",
    },
  )
  .refine(
    (params) =>
      params.pairedSender === undefined ||
      (params.mainHosted === true &&
        params.remoteBridge === undefined &&
        params.planReviewApproval === undefined &&
        params.trackedPlanImplementation === undefined),
    {
      message:
        'A paired sender comes only with a follow-up Electron main runs.',
    },
  )
  .refine(
    (params) =>
      params.mainHosted === undefined ||
      (params.origin === undefined &&
        params.stagePrompt === undefined &&
        params.resendOf === undefined &&
        (params.remoteBridge === undefined ||
          params.sendWhileRunning !== undefined)),
    {
      message:
        'Only an ordinary or paired follow-up can wait for Electron main.',
    },
  )
  .refine(
    (params) =>
      params.mainClaims === undefined ||
      (params.hostSend !== undefined &&
        params.mainHosted === undefined &&
        params.stagePrompt === undefined &&
        params.remoteBridge === undefined),
    { message: "Only main's own send can be one that main claims at once." },
  )
  .refine(
    (params) =>
      params.saveOnly === undefined ||
      Object.entries(params).every(
        ([field, value]) =>
          value === undefined || SAVE_ONLY_SEND_FIELDS.has(field),
      ),
    {
      message: 'A message that is only saved names its text and files alone.',
    },
  )
  .refine(
    (params) =>
      params.resendOf === undefined ||
      (params.expectedTurnRunId === undefined &&
        params.planReviewApproval === undefined &&
        params.trackedPlanImplementation === undefined &&
        params.origin === undefined &&
        params.agentSend === undefined &&
        params.hostSend === undefined &&
        params.stagePrompt === undefined &&
        params.remoteBridge === undefined &&
        params.steerTurnId === undefined &&
        params.sendWhileRunning !== 'steer' &&
        params.admittedSince === undefined),
    {
      message:
        'A resend sends an existing message again, as a plain standard send.',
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

export const CoreChatMessageSendResultSchema =
  CoreChatCommandReceiptSchema.extend({
    sessionId: IdentifierSchema.optional(),
    modelDefinitionId: IdentifierSchema.nullable().optional(),
    modelSelectionMode: z.enum(['auto', 'manual']).optional(),
    autoRouting: z
      .strictObject({
        autoRoutedModel: IdentifierSchema,
        autoRoutedModelLabel: z.string().optional(),
      })
      .optional(),
    modelRoutingNotice: z.string().optional(),
    capabilities: CoreChatCapabilityStateSchema.optional(),
    turnDispatch: z.literal('failed').optional(),
    launchReceipt: CoreChatTurnLaunchReceiptSchema.optional(),
    queued: z.boolean().optional(),
    agentSendAcceptance: CoreChatAgentSendAcceptanceSchema.optional(),
  });

const EntryRevisionSchema = z
  .number()
  .int()
  .min(1)
  .max(Number.MAX_SAFE_INTEGER);

export const CoreChatQueueRemoteActorSchema = z.strictObject({
  bridge: VoiceBridgeIdentitySchema,
  holdOwner: IdentifierSchema.optional(),
  senderLabel: z.string().min(1).max(64).optional(),
  legacyCodexEffort: z.literal(true).optional(),
  sessionEnded: z.literal(true).optional(),
});
export type CoreChatQueueRemoteActor = z.output<
  typeof CoreChatQueueRemoteActorSchema
>;

export const CoreChatQueueEntryCancelParamsSchema =
  ChatCommandBaseSchema.extend({
    entryId: IdentifierSchema,
    entryRevision: EntryRevisionSchema.optional(),
    remoteActor: CoreChatQueueRemoteActorSchema.optional(),
  });

export const CoreChatQueueEntryEditAttachmentsSchema = z.discriminatedUnion(
  'mode',
  [
    z
      .strictObject({ mode: z.literal('replace'), ...hostAttachmentFields })
      .refine(
        ({ fileReferences, attachmentPaths, attachmentPromptContexts }) =>
          JSON.stringify({
            fileReferences,
            attachmentPaths,
            attachmentPromptContexts,
          }).length <= CORE_CHAT_HOST_ATTACHMENTS_MAX_LENGTH,
        { message: 'Host attachments are too long.' },
      ),
    z.strictObject({ mode: z.literal('clear') }),
  ],
);

export const CoreChatQueueEntryUpdateParamsSchema =
  ChatCommandBaseSchema.extend({
    entryId: IdentifierSchema,
    entryRevision: EntryRevisionSchema.optional(),
    remoteActor: CoreChatQueueRemoteActorSchema.optional(),
    mutation: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('edit'),
        text: z.string(),
        inputMode: z.enum(['typed', 'voice']).optional(),
        acquisitionId: IdentifierSchema.optional(),
        attachments: CoreChatQueueEntryEditAttachmentsSchema.optional(),
        billing: CoreChatTurnComposerBillingSchema.optional(),
      }),
      z.strictObject({ kind: z.literal('steer') }),
      z.strictObject({
        kind: z.literal('move'),
        beforeEntryId: IdentifierSchema.nullable(),
      }),
      z.strictObject({
        kind: z.literal('lock'),
        locked: z.boolean(),
        acquisitionId: IdentifierSchema.optional(),
      }),
    ]),
  });

export const CORE_CHAT_QUEUE_ENTRY_FORCE_SEND_NOW_REVISION = 2;

export const CoreChatQueueEntryForceParamsSchema = ChatCommandBaseSchema.extend(
  {
    entryId: IdentifierSchema,
    entryRevision: EntryRevisionSchema.optional(),
    remoteActor: CoreChatQueueRemoteActorSchema.optional(),
    releaseHold: z.literal(true).optional(),
    interruptTurnId: z.string().trim().min(1).max(256).optional(),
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
    firstMessage: z.enum(['stop', 'dismiss']).optional(),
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

export const CoreChatSendSupersedeParamsSchema = z.strictObject({
  scope: ChatCommandScopeSchema,
  chatId: IdentifierSchema,
  commandId: IdentifierSchema,
  endUnstarted: z
    .strictObject({
      messageId: IdentifierSchema,
      reportOutcome: z.literal(true).optional(),
    })
    .optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CORE_CHAT_SEND_SUPERSEDE_END_UNSTARTED_REVISION = 2;

export const CORE_CHAT_SEND_SUPERSEDE_OUTCOME_REVISION = 3;

export const CoreChatUnchangedSendOutcomeSchema = z.enum([
  'started',
  'not_started',
  'unknown',
]);

export type CoreChatUnchangedSendOutcome = z.output<
  typeof CoreChatUnchangedSendOutcomeSchema
>;

export const CoreChatSendSupersedeResultSchema = z.discriminatedUnion(
  'outcome',
  [
    z.strictObject({
      outcome: z.literal('superseded'),
      commandId: IdentifierSchema,
    }),
    z.strictObject({
      outcome: z.literal('applied'),
      commandId: IdentifierSchema,
      entityId: IdentifierSchema,
      messageId: IdentifierSchema,
      unstarted: z.enum(['ended', 'unchanged']).optional(),
      unchangedOutcome: CoreChatUnchangedSendOutcomeSchema.optional(),
    }),
  ],
);

export type CoreChatSendSupersedeParams = z.output<
  typeof CoreChatSendSupersedeParamsSchema
>;
export type CoreChatSendSupersedeResult = z.output<
  typeof CoreChatSendSupersedeResultSchema
>;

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
        firstMessage: z
          .strictObject({ withdrawn: z.boolean(), text: z.string().optional() })
          .optional(),
        attemptStop: z.enum(CORE_CHAT_TURN_ATTEMPT_STOP_OUTCOMES).optional(),
        resumableTurn: z
          .strictObject({ userMessageId: IdentifierSchema })
          .optional(),
        reachedAttempt: z
          .strictObject({
            attemptRef: IdentifierSchema,
            admissionGeneration: z.number().int().positive(),
            turnRunId: IdentifierSchema,
            resumeOpen: z.boolean(),
          })
          .optional(),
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
