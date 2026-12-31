import { z } from 'zod';
import { VoiceBridgeIdentitySchema } from '../voice/conversation';
import { CODEX_SPEEDS } from '../../../automations';
import { CHAT_THINKING_LEVELS } from '../../../thinking';
import { SpawnedBySchema } from '../../chat-turn-lifecycle';
import { CanopyRequestMetadataSchema } from '../../common';
import {
  WORKER_AGENT_APPROVAL_MODES,
  WORKER_AGENT_CONTEXT_WINDOW_PRESETS,
  WORKER_AGENT_HARNESSES,
} from '../../worker/agent-turns';
import {
  CanopyErrorPayloadSchema,
  CanopyRetryDirectiveSchema,
  type CanopyErrorPayload,
  type CanopyOperationCode,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../shared-messaging';
import { CoreChatMessageSendHostAttachmentsSchema } from './host-attachments';
import { CORE_CHAT_PINNED_RESUME_REFUSALS } from './pinned-resume';
import { CoreChatTurnBillingSchema } from './turn-billing';

export const CORE_CHAT_TURN_LAUNCH_REVISION = 1 as const;

export const CORE_CHAT_TURN_LAUNCH_PERSISTENT_EFFORT_REVISION = 2 as const;

export const CORE_CHAT_TURN_LAUNCH_AGENT_SENDER_REVISION = 3 as const;

export const CORE_CHAT_TURN_LAUNCH_AGENT_QUEUE_REVISION = 20 as const;

export const CORE_CHAT_TURN_LAUNCH_PROMPT_WRITTEN_REVISION = 5 as const;

export const CORE_CHAT_TURN_LAUNCH_BOT_ORIGINS_REVISION = 7 as const;

export const CORE_CHAT_TURN_LAUNCH_STAGED_FILES_REVISION = 6 as const;

export const CORE_CHAT_TURN_LAUNCH_WAKE_REVISION = 9 as const;

export const CORE_CHAT_TURN_LAUNCH_WAKE_REFUSALS = [
  'wake_busy',
  'wake_stop_settling',
  'wake_chat_closed',
  'wake_not_after_turn',
] as const;
export type CoreChatTurnLaunchWakeRefusal =
  (typeof CORE_CHAT_TURN_LAUNCH_WAKE_REFUSALS)[number];

export const CORE_CHAT_TURN_LAUNCH_WAKE_SETTLE_RETRY_MS = 250;
export const CORE_CHAT_TURN_LAUNCH_WAKE_SETTLE_LIMIT_MS = 35_000;

export const CORE_CHAT_TURN_LAUNCH_BILLING_REVISION = 10 as const;

export const CORE_CHAT_TURN_LAUNCH_MODEL_CHOICE_REVISION = 12 as const;

export const CORE_CHAT_TURN_LAUNCH_AGENT_TURN_REVISION = 13 as const;

export const CORE_CHAT_TURN_LAUNCH_ACTIVE_PLAN_REVISION = 14 as const;

export const CoreChatTurnLaunchPersistentSchema = z.strictObject({
  model: z.string().min(1).max(256),
  harness: z.literal('codex'),
  route: z.literal('codex-native'),
});

export const CORE_CHAT_TURN_LAUNCH_PERSISTENT_REFUSALS = [
  'persistent_requires_main',
  'persistent_unconfirmed',
] as const;
export type CoreChatTurnLaunchPersistentRefusal =
  (typeof CORE_CHAT_TURN_LAUNCH_PERSISTENT_REFUSALS)[number];

export const CORE_CHAT_TURN_LAUNCH_PERSISTENT_MESSAGES: Readonly<
  Record<CoreChatTurnLaunchPersistentRefusal, string>
> = {
  persistent_requires_main:
    "Persistent can't run on this chat's background service. Choose another effort level.",
  persistent_unconfirmed:
    "Couldn't confirm Persistent for this model and account. Choose another effort level.",
};

function persistentIntentIssue(intent: {
  readonly model: {
    readonly selectedModelId: string | null;
    readonly thinkingLevel: string | null;
    readonly persistent?: { readonly model: string } | undefined;
  };
  readonly harness?:
    | {
        readonly providerType: string | null;
        readonly executionHarness: string | null;
      }
    | undefined;
}): string | null {
  const { model, harness } = intent;
  const level = model.thinkingLevel === 'persistent';
  if (level !== (model.persistent !== undefined))
    return 'Persistent effort needs its part, and the part needs Persistent effort.';
  if (!model.persistent) return null;
  if (model.persistent.model !== model.selectedModelId)
    return 'The Persistent part must name the chosen model.';
  if (harness?.providerType !== 'codex' || harness.executionHarness !== 'codex')
    return 'Persistent effort runs only on the native Codex harness.';
  return null;
}

export const CORE_CHAT_TURN_LAUNCH_PROBE_ROOT_PREFIX = 'replay-probe-';

const Identifier = z.string().min(1).max(512);
const RevisionSchema = z.number().int().nonnegative();
const Generation = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positive = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const CORE_CHAT_TURN_LAUNCH_PROVIDERS = [
  ...WORKER_AGENT_HARNESSES,
  'ollama',
] as const;

export function chatSendCommandId(
  chatId: string,
  messageId: string,
  digest: (input: string) => string,
): string {
  return `chat-send-${digest(JSON.stringify(['chat-send', chatId, messageId]))}`;
}

export function chatTurnLaunchRequestId(
  chatId: string,
  messageId: string,
  digest: (input: string) => string,
): string {
  return `chat-turn-${digest(JSON.stringify(['chat-turn', chatId, messageId]))}`;
}

export function chatTurnWakeRequestId(
  chatId: string,
  afterTurnRunId: string,
  providerTurnId: string,
  digest: (input: string) => string,
): string {
  return `chat-wake-${digest(JSON.stringify(['chat-wake', chatId, afterTurnRunId, providerTurnId]))}`;
}

export function chatTurnWakeNamespace(
  afterTurnRunId: string,
  providerTurnId: string,
  digest: (input: string) => string,
): string {
  return `wake:${digest(`${afterTurnRunId}\u0000${providerTurnId}`).slice(0, 32)}`;
}

export const CHAT_VOICE_INPUT_SYSTEM_INSTRUCTION =
  "<system_instruction>This message was transcribed from speech; transcription errors may exist. Prioritize the user's intent. Silently fix obvious transcription errors before acting.</system_instruction>";

export const CoreChatTurnLaunchIntentSchema = z
  .strictObject({
    cwdRootId: Identifier,
    model: z.strictObject({
      selectedModelId: z.string().min(1).max(256).nullable(),
      thinkingLevel: z.enum(CHAT_THINKING_LEVELS).nullable(),
      speed: z.enum(CODEX_SPEEDS).nullable(),
      contextWindow: z
        .union([z.enum(WORKER_AGENT_CONTEXT_WINDOW_PRESETS), positive])
        .nullable(),
      persistent: CoreChatTurnLaunchPersistentSchema.optional(),
    }),
    approval: z.strictObject({
      mode: z.enum(WORKER_AGENT_APPROVAL_MODES),
      policyRevision: count,
    }),
    mode: z
      .strictObject({
        planMode: z.boolean().nullable(),
        codexProposalMode: z.enum(['optional', 'required']).nullable(),
      })
      .optional(),
    capabilities: z
      .strictObject({ deferredToolsAllowed: z.boolean().nullable() })
      .optional(),
    harness: z
      .strictObject({
        providerType: z.enum(CORE_CHAT_TURN_LAUNCH_PROVIDERS).nullable(),
        executionHarness: z.enum(WORKER_AGENT_HARNESSES).nullable(),
      })
      .optional(),
    activePlan: z
      .strictObject({
        planId: z
          .string()
          .max(512)
          .regex(/^[a-z0-9][a-z0-9-]*$/),
        viewedRevisionNumber: positive.optional(),
      })
      .optional(),
    inputMode: z.enum(['typed', 'voice']).optional(),
    resume: z.boolean().optional(),
    startFresh: z.literal(true).optional(),
    reseed: z.boolean().optional(),
    defaultRoute: z
      .strictObject({
        provider: z.enum(WORKER_AGENT_HARNESSES),
        moved: z.boolean(),
      })
      .optional(),
    billing: CoreChatTurnBillingSchema.optional(),
    modelSelectionMode: z.literal('auto').optional(),
    quickTurn: z.literal(true).optional(),
    claudeLogin: z.enum(['saved', 'shell']).optional(),
    serviceLogins: z.literal(true).optional(),
  })
  .superRefine((intent, ctx) => {
    const issue = persistentIntentIssue(intent);
    if (issue)
      ctx.addIssue({ code: 'custom', message: issue, path: ['model'] });
  });

export const CoreChatTurnLaunchReceiptSchema = z.strictObject({
  attemptRef: Identifier,
  admissionGeneration: Generation,
});

export const CoreChatTurnLaunchOpeningSchema = z.strictObject({
  stagedPrompt: z
    .strictObject({
      text: z.string().max(512 * 1024),
      inputMode: z.enum(['typed', 'voice']).optional(),
      watcherFired: z
        .strictObject({
          kind: z.string().min(1).max(256),
          combinedWatchers: z
            .array(
              z.strictObject({
                kind: z.string().min(1).max(256),
                text: z.string().max(200_000),
              }),
            )
            .min(2)
            .max(64)
            .optional(),
        })
        .optional(),
      hostAttachments: CoreChatMessageSendHostAttachmentsSchema.optional(),
    })
    .optional(),
  automationStartBanner: z
    .strictObject({
      activityName: z.string().trim().min(1).max(256).optional(),
    })
    .optional(),
  constituentUserMessageIds: z.array(Identifier).min(1).max(63).optional(),
  automationLineage: z
    .strictObject({ executionContext: z.string().max(200_000) })
    .optional(),
  consumedSystemInstructionIds: z.array(Identifier).max(1024).optional(),
  modelOverride: Identifier.optional(),
  instructionsSnapshot: z
    .string()
    .max(512 * 1024)
    .optional(),
  title: z.string().min(1).max(256).optional(),
  claimsChatStart: z.union([z.boolean(), z.literal('defer')]).optional(),
  runNowReceipt: z
    .strictObject({
      commandId: Identifier,
      outcome: z.literal('applied'),
      entityId: Identifier.optional(),
      messageId: Identifier.optional(),
      queuedMessageId: Identifier.optional(),
      queueRevision: RevisionSchema.optional(),
      precedingQueueIds: z.array(Identifier).max(256).optional(),
    })
    .optional(),
});
export type CoreChatTurnLaunchOpening = z.output<
  typeof CoreChatTurnLaunchOpeningSchema
>;

export const CoreChatTurnLaunchWakeSchema = z.strictObject({
  afterTurnRunId: Identifier,
  providerTurnId: Identifier,
  cause: SpawnedBySchema.optional(),
});
export type CoreChatTurnLaunchWake = z.output<
  typeof CoreChatTurnLaunchWakeSchema
>;

export const CoreChatTurnLaunchParamsSchema = z
  .strictObject({
    scope: z.strictObject({ workspaceId: Identifier, worktreeId: Identifier }),
    chatId: Identifier,
    messageId: Identifier,
    receipt: CoreChatTurnLaunchReceiptSchema,
    host: z.literal('electron_main').optional(),
    opening: CoreChatTurnLaunchOpeningSchema.optional(),
    inspect: z
      .strictObject({ remoteBridge: VoiceBridgeIdentitySchema.optional() })
      .optional(),
    files: z
      .array(z.strictObject({ fileId: z.string().min(1).max(128) }))
      .min(1)
      .max(3000)
      .optional(),
    wake: CoreChatTurnLaunchWakeSchema.optional(),
    launchRequestId: Identifier,
    intent: CoreChatTurnLaunchIntentSchema,
    revision: z.union([
      z.literal(CORE_CHAT_TURN_LAUNCH_REVISION),
      z.literal(CORE_CHAT_TURN_LAUNCH_PERSISTENT_EFFORT_REVISION),
      z.literal(CORE_CHAT_TURN_LAUNCH_AGENT_SENDER_REVISION),
      z.literal(CORE_CHAT_TURN_LAUNCH_PROMPT_WRITTEN_REVISION),
      z.literal(CORE_CHAT_TURN_LAUNCH_STAGED_FILES_REVISION),
      z.literal(CORE_CHAT_TURN_LAUNCH_WAKE_REVISION),
      z.literal(CORE_CHAT_TURN_LAUNCH_BILLING_REVISION),
      z.literal(CORE_CHAT_TURN_LAUNCH_MODEL_CHOICE_REVISION),
      z.literal(CORE_CHAT_TURN_LAUNCH_AGENT_TURN_REVISION),
      z.literal(CORE_CHAT_TURN_LAUNCH_ACTIVE_PLAN_REVISION),
    ]),
    _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: Identifier }),
  })
  .refine(
    (params) =>
      params.intent.model.thinkingLevel !== 'persistent' ||
      params.revision >= CORE_CHAT_TURN_LAUNCH_PERSISTENT_EFFORT_REVISION,
    { message: 'Persistent effort needs revision 2.' },
  )
  .refine(
    (params) =>
      params.opening?.stagedPrompt?.hostAttachments === undefined ||
      params.revision >= CORE_CHAT_TURN_LAUNCH_STAGED_FILES_REVISION,
    { message: 'A staged opening with files needs revision 6.' },
  )
  .refine(
    ({ wake, host, revision, opening, inspect, files }) =>
      wake === undefined ||
      (host === 'electron_main' &&
        revision >= CORE_CHAT_TURN_LAUNCH_WAKE_REVISION &&
        opening === undefined &&
        inspect === undefined &&
        files === undefined),
    {
      message:
        'A wake needs revision 9 and Electron main as its host, and opens no message.',
    },
  )
  .refine(
    (params) =>
      params.intent.billing === undefined ||
      params.revision >= CORE_CHAT_TURN_LAUNCH_BILLING_REVISION,
    { message: 'A billing statement needs revision 10.' },
  )
  .refine(
    (params) =>
      (params.intent.modelSelectionMode === undefined &&
        !params.intent.quickTurn) ||
      params.revision >= CORE_CHAT_TURN_LAUNCH_MODEL_CHOICE_REVISION,
    { message: 'Automatic model choice and quick turns need revision 12.' },
  )
  .refine(
    ({ intent, revision, host }) =>
      !intent.activePlan ||
      (revision >= CORE_CHAT_TURN_LAUNCH_ACTIVE_PLAN_REVISION && !host),
    { message: 'An active plan needs a worker launch at revision 14.' },
  );

export function chatTurnLaunchRevisionOf(
  intent: Pick<
    z.output<typeof CoreChatTurnLaunchIntentSchema>,
    'billing' | 'modelSelectionMode' | 'quickTurn' | 'model' | 'activePlan'
  >,
):
  | typeof CORE_CHAT_TURN_LAUNCH_REVISION
  | typeof CORE_CHAT_TURN_LAUNCH_PERSISTENT_EFFORT_REVISION
  | typeof CORE_CHAT_TURN_LAUNCH_BILLING_REVISION
  | typeof CORE_CHAT_TURN_LAUNCH_MODEL_CHOICE_REVISION
  | typeof CORE_CHAT_TURN_LAUNCH_ACTIVE_PLAN_REVISION {
  if (intent.activePlan) return CORE_CHAT_TURN_LAUNCH_ACTIVE_PLAN_REVISION;
  if (intent.modelSelectionMode !== undefined || intent.quickTurn)
    return CORE_CHAT_TURN_LAUNCH_MODEL_CHOICE_REVISION;
  if (intent.billing !== undefined)
    return CORE_CHAT_TURN_LAUNCH_BILLING_REVISION;
  return intent.model.thinkingLevel === 'persistent'
    ? CORE_CHAT_TURN_LAUNCH_PERSISTENT_EFFORT_REVISION
    : CORE_CHAT_TURN_LAUNCH_REVISION;
}

export const ORGANIZATION_WORK_UNSERVED_MESSAGE =
  "This is an organization's work, so it can't run while the background service runs on its own, outside the app. The service can use only this computer's own Claude login.";

export const UNKNOWN_SEND_OWNER_MESSAGE =
  "Couldn't verify who owned this work when the message was sent. Send the message again.";

export const BOT_OWNER_UNREAD_MESSAGE =
  "This message wasn't sent, because Canopy couldn't read which account owns this Bot chat. Start a new chat with the Bot and send it there.";

export const BOT_OWNER_CHANGED_MESSAGE =
  "This message wasn't sent, because this Bot chat now belongs to another account or organization than when the message was written.";

export const BOT_ORGANIZATION_UNREAD_MESSAGE =
  "This message wasn't sent, because Canopy couldn't read the model rules of the organization that owns this Bot chat. Check that you're signed in to Canopy, then send it again.";

export const BOT_ORGANIZATION_LEFT_MESSAGE =
  "This message wasn't sent, because you're no longer a member of the organization that owns this Bot chat. To use your own account, start a new chat with the Bot.";

const BOT_OWNER_REFUSALS: ReadonlySet<unknown> = new Set([
  BOT_OWNER_UNREAD_MESSAGE,
  BOT_OWNER_CHANGED_MESSAGE,
  BOT_ORGANIZATION_UNREAD_MESSAGE,
  BOT_ORGANIZATION_LEFT_MESSAGE,
]);

export const isBotOwnerRefusalMessage = (message: unknown): message is string =>
  BOT_OWNER_REFUSALS.has(message);

export const CORE_CHAT_SHELL_LOGIN_MESSAGE =
  "This message wasn't sent, because this chat uses a Claude login from your shell, which the background service can't use. Sign in to Claude from the app's settings and remove the login from your shell, or choose another provider for this chat. Then restart the app and send again.";

export const CORE_CHAT_LOGIN_UNKNOWN_MESSAGE =
  "This queued message wasn't sent, because the background service couldn't tell which login it was meant for. Send it again.";

export const CORE_CHAT_TURN_LAUNCH_REFUSALS = [
  'peer_required',
  'not_admitted',
  'receipt_spent',
  'intent_changed',
  'generation_superseded',
  'cwd_unbound',
  'secret_guards_unavailable',
  'secrets_present',
  'approval_clients_without_ambient_fact',
  'native_auth',
  'billing_ai_credits_unavailable',
  'billing_account_proxy_unavailable',
  'billing_model_gateway_unavailable',
  'billing_organization_refused',
  'billing_choice_changed',
  'billing_choice_missing',
  'billing_usage_limit',
  ...CORE_CHAT_PINNED_RESUME_REFUSALS,
  'model_policy_blocked',
  'model_policy_unavailable',
  'harness_unavailable',
  'host_unavailable',
  'pairing_revoked',
  'stopped_before_handoff',
] as const;

export type CoreChatTurnLaunchRefusal =
  (typeof CORE_CHAT_TURN_LAUNCH_REFUSALS)[number];

const Binding = {
  attemptRef: Identifier,
  admissionGeneration: Generation,
  turnRunId: Identifier,
  durableRevision: RevisionSchema,
};

export const CoreChatTurnLaunchResultSchema = z.discriminatedUnion(
  'disposition',
  [
    z.strictObject({
      disposition: z.literal('main_hosted'),
      ...Binding,
      approvalMode: z.enum(WORKER_AGENT_APPROVAL_MODES).optional(),
      planMode: z.boolean().optional(),
    }),
    z.strictObject({ disposition: z.literal('pending'), ...Binding }),
    z.strictObject({
      disposition: z.literal('parked'),
      ...Binding,
      queueEntryId: Identifier,
      blockingTurnId: Identifier,
      queueRevision: RevisionSchema,
    }),
    z.strictObject({
      disposition: z.literal('stopped'),
      ...Binding,
      reason: z.enum(CORE_CHAT_TURN_LAUNCH_REFUSALS),
    }),
    z.strictObject({
      disposition: z.literal('rejected'),
      ...Binding,
      reason: z.enum(CORE_CHAT_TURN_LAUNCH_REFUSALS),
      promptWritten: z.literal(true).optional(),
    }),
    z.strictObject({
      disposition: z.enum(['accepted', 'accept_failed']),
      ...Binding,
      newChatStartedAt: z.number().int().nonnegative().optional(),
    }),
    z.strictObject({ disposition: z.literal('outcome_unknown'), ...Binding }),
  ],
);

export const CORE_CHAT_TURN_LAUNCH_ERROR_CODES = [
  'core.chat.turn.launch.refused',
  'core.chat.turn.launch.saturated',
  'core.chat.scope.storageUnresolved',
] as const satisfies readonly CanopyOperationCode[];

export const CORE_CHAT_TURN_CANCEL_SCHEMA_REVISION = 2;

export const CoreChatTurnCancelAttemptSchema = z.strictObject({
  scope: z.strictObject({ workspaceId: Identifier, worktreeId: Identifier }),
  messageId: Identifier,
  eventNamespace: z.string().min(1).max(256),
  attemptRef: Identifier,
  admissionGeneration: Generation,
  turnRunId: Identifier,
  stopRequestId: Identifier,
  runningTurnOnly: z.literal(true).optional(),
  unlessQueued: z.literal(true).optional(),
  launchRequestId: Identifier.optional(),
  runningOnly: z.literal(true).optional(),
  withdrawWaiting: z.literal(true).optional(),
});

export const chatResumedTurnStopRequestId = (attemptRef: string): string =>
  `chat-stop-resumed:${attemptRef}`;

export const CORE_CHAT_TURN_ATTEMPT_STOP_OUTCOMES = [
  'stopped',
  'already_settled',
  'not_found',
] as const;

export const CoreChatMessageSendAdmittedSinceSchema = z.strictObject({
  userMessageIds: z.array(Identifier).max(256),
});

export const CORE_CHAT_MESSAGE_ADMITTED_SINCE_CHANGED =
  'core.chat.message.admittedSinceChanged' as const;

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

export const CORE_CHAT_TURN_LAUNCH_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.turn.launch': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 5,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
      params: CoreChatTurnLaunchParamsSchema,
      result: CoreChatTurnLaunchResultSchema,
      error: keyedErrorSchema([...CORE_CHAT_TURN_LAUNCH_ERROR_CODES]),
    }),
  });

export type CoreChatTurnLaunchIntent = z.output<
  typeof CoreChatTurnLaunchIntentSchema
>;
export type CoreChatTurnLaunchReceipt = z.output<
  typeof CoreChatTurnLaunchReceiptSchema
>;
export type CoreChatTurnLaunchParams = z.output<
  typeof CoreChatTurnLaunchParamsSchema
>;
export type CoreChatTurnLaunchResult = z.output<
  typeof CoreChatTurnLaunchResultSchema
>;
export type CoreChatTurnCancelAttempt = z.output<
  typeof CoreChatTurnCancelAttemptSchema
>;
