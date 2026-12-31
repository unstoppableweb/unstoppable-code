import { z } from 'zod';
import { PairedSenderSchema } from '../core/voice/conversation';
import {
  WORKER_AGENT_APPROVAL_MODES,
  WORKER_AGENT_HARNESSES,
  WORKER_AGENT_TURN_LAUNCH_LIMITS,
} from './agent-turns';
import { CoreChatTurnLaunchIntentSchema } from '../core/chat/turn-launch';
import { CoreChatHostFileReferenceSchema } from '../core/chat/host-attachments';
import {
  CoreChatMessageSendAgentSendFieldSchema,
  CoreChatMessageSendBotModeOriginsSchema,
  CoreChatMessageSendHostSendSchema,
} from '../core/chat/commands-messaging';
import { CHAT_STEER_BLOCKED_REASONS } from '../../remote-control/shell/input-delivery';
import {
  WorkerAgentTurnSteerParamsSchema,
  WorkerAgentTurnSteerResultSchema,
} from './agent-turn-control';

const turnRunId = z.string().min(1).max(512);
const inputId = z.string().min(1).max(512);
const steeringTarget = z.strictObject({
  sessionId: inputId,
  turnId: inputId.optional(),
});

export const MainHostedOfferSessionSchema = z.strictObject({
  providerSessionId: z.string().min(1).max(512).nullable(),
  codexReconstructionSeedId: z.string().min(1).max(512).nullable(),
  globalInstructionsSnapshot: z
    .string()
    .max(512 * 1024)
    .nullable(),
});

export const MAIN_HOSTED_SESSION_WITHHELD = [
  'owes_earlier_messages',
  'session_gone',
  'fork_unsent',
  'too_large',
] as const;

export const MainHostedOfferChatSchema = z.strictObject({
  session: MainHostedOfferSessionSchema.optional(),
  sessionWithheld: z.enum(MAIN_HOSTED_SESSION_WITHHELD).optional(),
  deferredToolsAllowed: z.boolean(),
  staleHarness: z.enum(WORKER_AGENT_HARNESSES).optional(),
});

export const MainHostedFileIdSchema = z.string().min(1).max(128);
export const MAIN_HOSTED_OFFER_FILES_MAX = 3000;

export const MainHostedScheduleIdSchema = z.string().min(1).max(512);

export const MainHostedOfferSenderSchema = z.strictObject({
  from: z.enum(['local', 'paired', 'other_device']),
  kind: z.enum([
    'typed',
    'dictated',
    'watcher',
    'hook',
    'automation',
    'resume',
  ]),
  hasFiles: z.boolean(),
  files: z
    .array(z.strictObject({ fileId: MainHostedFileIdSchema }))
    .min(1)
    .max(MAIN_HOSTED_OFFER_FILES_MAX)
    .optional(),
  hiddenContext: CoreChatMessageSendHostSendSchema.shape.hiddenContext,
  watcherFired: CoreChatMessageSendHostSendSchema.shape.watcherFired,
  autoResume: CoreChatMessageSendHostSendSchema.shape.autoResume,
  resumesInterruptedTurn: z.literal(true).optional(),
  quickTurn: z.literal(true).optional(),
  botModeOrigins: CoreChatMessageSendBotModeOriginsSchema.optional(),
  automationScheduleId: MainHostedScheduleIdSchema.optional(),
});

export const MAIN_HOSTED_OFFER_DECLINES = ['wait', 'never'] as const;

export const MAIN_HOSTED_OFFER_NEVER_REASONS = [
  'folder_gone',
  'model_gone',
  'chat_kind_unsupported',
  'grant_lost',
  'no_session',
  'persistent_unconfirmed',
] as const;
export type MainHostedOfferNeverReason =
  (typeof MAIN_HOSTED_OFFER_NEVER_REASONS)[number];

export const MAIN_HOSTED_OFFERS_SERVED: boolean = true;

export const offeredLaunchId = (
  queueEntryId: string,
  admissionGeneration: number,
): string => `offer:${queueEntryId}:${String(admissionGeneration)}`;

export const unsentNoteId = (messageId: string): string =>
  `${messageId}:not-sent`;

export const MainHostedSteeredInputSchema = z.strictObject({
  text: z
    .string()
    .max(WORKER_AGENT_TURN_LAUNCH_LIMITS.promptTextChars)
    .optional(),
  fileReferences: z.array(CoreChatHostFileReferenceSchema).max(1000).optional(),
  planMode: z.boolean(),
  initiationSource: z.enum([
    'user',
    'hook',
    'automation',
    'app_advisor',
    'portal',
    'unknown',
  ]),
  turnSource: z.enum(['person', 'agent', 'continuation']),
  managedDelegationDeliveryId: inputId.optional(),
  internalRow: z
    .strictObject({
      kind: z.literal('delegation-request'),
      delegationId: inputId,
      displayLine: z.string().min(1).max(512),
    })
    .optional(),
});
export type MainHostedSteeredInput = z.output<
  typeof MainHostedSteeredInputSchema
>;

export const MAIN_HOSTED_HISTORY_ATTEMPTS_MAX = 50;
export const MAIN_HOSTED_HISTORY_VERDICTS = [
  'found',
  'not-found',
  'unreadable',
] as const;
export type MainHostedHistoryVerdict =
  (typeof MAIN_HOSTED_HISTORY_VERDICTS)[number];

export const mainHostedRequests = [
  z.strictObject({
    kind: z.literal('chatTurn.mainHosted.history'),
    scope: z.strictObject({ workspaceId: inputId, worktreeId: inputId }),
    chatId: inputId,
    messageId: inputId,
    interfaceMode: z.enum(['canopy', 'claude-code', 'auto']).optional(),
    selectedRepoId: inputId.optional(),
    attemptCount: z.number().int().positive(),
    attempts: z
      .array(
        z.strictObject({
          attemptId: inputId,
          provider: z.enum(['claude', 'codex']),
          createdAtMs: z.number().int().nonnegative(),
          target: steeringTarget,
        }),
      )
      .min(1)
      .max(MAIN_HOSTED_HISTORY_ATTEMPTS_MAX),
  }),
  z.strictObject({
    kind: z.literal('chatTurn.mainHosted.capabilities'),
    turnRunId,
  }),
  z.strictObject({
    kind: z.literal('chatTurn.mainHosted.steer'),
    turnRunId,
    params: WorkerAgentTurnSteerParamsSchema,
    input: MainHostedSteeredInputSchema.optional(),
  }),
  z.strictObject({ kind: z.literal('chatTurn.mainHosted.stop'), turnRunId }),
  z.strictObject({
    kind: z.literal('chatTurn.mainHosted.offer'),
    offerId: z.string().min(1).max(512),
    scope: z.strictObject({
      workspaceId: z.string().min(1).max(512),
      worktreeId: z.string().min(1).max(512),
    }),
    chatId: z.string().min(1).max(512),
    messageId: z.string().min(1).max(512),
    queueEntryId: z.string().min(1).max(512),
    receipt: z.strictObject({
      attemptRef: z.string().min(1).max(512),
      admissionGeneration: z.number().int().positive(),
    }),
    approvalMode: z.enum(WORKER_AGENT_APPROVAL_MODES),
    intent: CoreChatTurnLaunchIntentSchema,
    text: z
      .string()
      .max(512 * 1024)
      .optional(),
    pairedSender: PairedSenderSchema.optional(),
    chat: MainHostedOfferChatSchema.optional(),
    sender: MainHostedOfferSenderSchema.optional(),
    agentSend: CoreChatMessageSendAgentSendFieldSchema.optional(),
    releasedHere: z.literal(true).optional(),
  }),
] as const;

export const mainHostedAnswers = [
  z.strictObject({
    status: z.literal('chatTurn.mainHosted.history'),
    messageId: inputId,
    attempts: z
      .array(
        z.strictObject({
          attemptId: inputId,
          verdict: z.enum(MAIN_HOSTED_HISTORY_VERDICTS),
        }),
      )
      .max(MAIN_HOSTED_HISTORY_ATTEMPTS_MAX),
  }),
  z.strictObject({
    status: z.literal('chatTurn.mainHosted.capabilities'),
    turnRunId,
    capabilities: z
      .strictObject({
        provider: z.enum(['claude', 'codex']),
        generation: z.string().min(1).max(256),
        steer: z.boolean(),
        withdraw: z.boolean(),
        interrupt: z.boolean(),
        steerBlockedReason: z.enum(CHAT_STEER_BLOCKED_REASONS).optional(),
      })
      .nullable(),
    target: steeringTarget.optional(),
  }),
  z.strictObject({
    status: z.literal('chatTurn.mainHosted.steer'),
    turnRunId,
    result: WorkerAgentTurnSteerResultSchema,
  }),
  z.strictObject({
    status: z.literal('chatTurn.mainHosted.stop'),
    turnRunId,
    stopped: z.boolean(),
  }),
  z.strictObject({
    status: z.literal('chatTurn.mainHosted.offer'),
    offerId: z.string().min(1).max(512),
    declined: z.enum(MAIN_HOSTED_OFFER_DECLINES).optional(),
    reason: z.enum(MAIN_HOSTED_OFFER_NEVER_REASONS).optional().catch(undefined),
  }),
] as const;
