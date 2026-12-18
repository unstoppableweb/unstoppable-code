import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { CanopyJsonValueSchema } from '../../errors';
import { keyedOperationErrorSchema } from '../shared';
import { CoreChatScopeSchema } from './scope';

/*
 * Main-originated chat writes (CAN-9909 Z-ING): the chat writes Electron main
 * still makes itself (provider and terminal events, pending ask-user
 * questions, host turn pauses), carried to the daemon chat host once main
 * holds no chat state writer. `core.chat.ingest` is for main's proven
 * desktop peer only (Z-ING-a2 mints it; no caller holds it yet); no window,
 * renderer relay, Remote Control, CLI or web caller is to get it, and no
 * other chat grant implies it. Every write is keyed by an
 * idempotency key the params determine (each op's spec page names it), so a
 * retry in the same daemon process and scope replays the first result
 * instead of answering a duplicate.
 *
 * Spec-first (Z-ING-a1): no host serves any of them yet, so every host
 * answers `capability_unavailable`. The daemon chat host serves the question
 * and pause writes next (Z-ING-a2); `core.chat.providerEvent.ingest` waits for
 * a daemon provider-event reducer (CAN-9199 S6b-4b, Z-ING-c). Like
 * CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS, none of these is in
 * CORE_INSTRUCTION_DEFINITIONS, whose dispatcher needs a handler for each.
 */

const id = z.string().min(1).max(512);
/**
 * Ids that form an idempotency key. Every segment but a key's last is
 * colon-free, so a key reads back as one tuple, and every key built from
 * them fits the 512-character transport bound on `_meta.idempotencyKey`.
 */
const keyId = z.string().min(1).max(120);
/** A chat or turn id, bounded as chat creation bounds a chat id; never a key's last segment. */
const segmentId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^:]+$/);
const keyedMetadata = CanopyRequestMetadataSchema.extend({
  idempotencyKey: z.string().min(1).max(512),
});

export const CORE_CHAT_INGEST_GRANT = 'core.chat.ingest';

/**
 * A pending question's bounds, for the daemon's question reads to share
 * (CAN-9908 L2-Q2); today only upsert applies them. A choice is an answer value, so main's answer bound
 * (1,024) bounds it.
 */
export const CORE_CHAT_PENDING_QUESTION_LIMITS = {
  questions: 32,
  options: 64,
  option: 1_024,
  optionDescription: 4_096,
  question: 16_384,
  label: 1_024,
} as const;
const L = CORE_CHAT_PENDING_QUESTION_LIMITS;
const label = z.string().max(L.label);

/**
 * One question an agent asks, as the chat stores it (`McpQuestion`). A secret
 * prompt or secret request is never stored: its form holds it (CAN-9055,
 * CAN-9908 L2-Q1), so `secret` may only be false and `secretRequest` is not
 * accepted.
 */
export const CoreChatPendingQuestionItemSchema = z.strictObject({
  id: id.optional(),
  header: label.optional(),
  question: z.string().min(1).max(L.question),
  options: z.array(z.string().max(L.option)).max(L.options),
  multiSelect: z.boolean().optional(),
  optionDescriptions: z
    .array(z.string().max(L.optionDescription))
    .max(L.options)
    .optional(),
  allowOther: z.boolean().optional(),
  secret: z.literal(false).optional(),
  keepTextOnPick: z.boolean().optional(),
  control: z
    .enum(['buttons', 'select', 'text', 'textarea', 'number', 'date'])
    .optional(),
  required: z.boolean().optional(),
  placeholder: label.optional(),
});

/**
 * A new, unanswered pending question. Its chat is the op's top-level
 * `chatId`; answers, settlement times and `remoteAnswerTurnId` are host-only
 * (CAN-8335) and never accepted.
 */
export const CoreChatPendingQuestionSchema = z.strictObject({
  requestId: keyId,
  /** Async questions accept ordinary input without pausing the turn. */
  delivery: z.literal('async').optional(),
  questions: z.array(CoreChatPendingQuestionItemSchema).min(1).max(L.questions),
  toolUseId: id.optional(),
  /** A Pipeline Editor turn's owner: `personal` or `org:<id>`. */
  questionOwner: id.optional(),
});
export type CoreChatPendingQuestion = z.output<
  typeof CoreChatPendingQuestionSchema
>;

const target = { scope: CoreChatScopeSchema, chatId: segmentId };

export const CoreChatProviderEventIngestParamsSchema = z.strictObject({
  ...target,
  /** The provider's frame, unparsed; bounded as every JSON value is. */
  data: CanopyJsonValueSchema,
  source: z.enum(['provider', 'terminal']),
  providerType: z
    .enum([
      'claude',
      'codex',
      'ollama',
      'cursor',
      'opencode',
      'copilot',
      'antigravity',
    ])
    .optional(),
  /** The frame's id in chat state's commit order. */
  mutationId: z.string().min(1).max(360),
  turnUserMessageId: id.optional(),
  botTurnOpeningMessageId: id.optional(),
  /** The Stop this event settles, by portable ids only. */
  explicitStop: z
    .strictObject({ userMessageId: id, executionTurnId: id.optional() })
    .optional(),
  _meta: keyedMetadata,
});
export const CoreChatProviderEventIngestResultSchema = z.strictObject({
  outcome: z.enum(['applied', 'activity-only', 'not-applied']),
  pickup: z.enum(['accepted', 'already-accepted', 'rejected']).optional(),
});

export const CoreChatPendingQuestionUpsertParamsSchema = z.strictObject({
  ...target,
  question: CoreChatPendingQuestionSchema,
  _meta: keyedMetadata,
});
export const CoreChatPendingQuestionUpsertResultSchema = z.strictObject({
  upserted: z.literal(true),
});

export const CoreChatPendingQuestionConsumeParamsSchema = z.strictObject({
  ...target,
  requestId: keyId,
  _meta: keyedMetadata,
});
export const CoreChatPendingQuestionConsumeResultSchema = z.strictObject({
  /**
   * `retained`: an answered record stays for its answer bubble. `absent`: no
   * record was found; an open question pause still closed.
   */
  consumed: z.enum(['removed', 'retained', 'absent']),
});

export const CoreChatTurnPauseCommitParamsSchema = z.strictObject({
  ...target,
  type: z.enum(['PauseOpened', 'PauseClosed']),
  ownerKind: z.enum(['approval', 'question']),
  ownerId: keyId,
  /**
   * The turn the pause belongs to, when the caller knows it. Absent, an open
   * binds to the chat's current turn and a close to the turn its open bound
   * to. The host stamps its own clock.
   */
  turnId: segmentId.optional(),
  _meta: keyedMetadata,
});
export const CoreChatTurnPauseCommitResultSchema = z.strictObject({
  committed: z.literal(true),
});

const CODES = [
  'core.chat.scopeReadOnly',
  'core.chat.scope.deleting',
  'core.chat.scope.storageUnresolved',
  'core.chat.ingest.scopeUnserved',
  'core.chat.ingest.chatNotFound',
  /** The daemon runs this chat's turn itself, so main's write is refused. */
  'core.chat.ingest.daemonOwnsTurn',
] as const;

/** What every operation here shares: keyed, core-only, `core.chat.ingest`. */
const keyed = {
  plane: 'core',
  domain: 'chat',
  version: 1,
  placement: 'core-only',
  idempotency: 'keyed',
  requiredGrants: [CORE_CHAT_INGEST_GRANT],
  error: keyedOperationErrorSchema(CODES),
} as const;

/** For the daemon chat host, to Electron main's proven peer only (Z-ING-a2). */
export const CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.pendingQuestion.upsert': defineCanopyInstruction({
      ...keyed,
      params: CoreChatPendingQuestionUpsertParamsSchema,
      result: CoreChatPendingQuestionUpsertResultSchema,
    }),
    'core.chat.pendingQuestion.consume': defineCanopyInstruction({
      ...keyed,
      params: CoreChatPendingQuestionConsumeParamsSchema,
      result: CoreChatPendingQuestionConsumeResultSchema,
    }),
    'core.chat.turnPause.commit': defineCanopyInstruction({
      ...keyed,
      params: CoreChatTurnPauseCommitParamsSchema,
      result: CoreChatTurnPauseCommitResultSchema,
    }),
  });

/** Specified only: no host serves it until CAN-9199 S6b-4b (Z-ING-c). */
export const CORE_CHAT_PROVIDER_EVENT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.providerEvent.ingest': defineCanopyInstruction({
      ...keyed,
      params: CoreChatProviderEventIngestParamsSchema,
      result: CoreChatProviderEventIngestResultSchema,
      error: keyedOperationErrorSchema([
        ...CODES,
        /** A frame claiming the chat-start marker, until CAN-9908 AQ-5. */
        'core.chat.providerEvent.chatStartUnsupported',
      ]),
    }),
  });
