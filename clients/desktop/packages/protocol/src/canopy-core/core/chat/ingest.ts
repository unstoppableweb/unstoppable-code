import { CanopyQueryRequestMetadataSchema } from '../../common';
import { inherentOperationErrorSchema } from '../shared';
import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { canopyJsonValueSchemaWithin } from '../../errors';
import { ChatInputDeliveryFailureSchema } from '../../worker/agent-turn-control';
import { keyedOperationErrorSchema } from '../shared';
import { CoreChatMessageSendAgentSendSchema } from './commands-messaging';
import { CoreChatAttachmentPromptKindSchema } from './host-attachments';
import { CoreChatScopeSchema } from './scope';
import {
  CoreChatApprovalReceiptSaveParamsSchema,
  CoreChatApprovalReceiptSaveResultSchema,
} from './approval-receipt';
import {
  CoreChatSessionRuleAddParamsSchema,
  CoreChatSessionRuleAddResultSchema,
} from './session-rule';

export * from './session-rule';

export * from './plan-review';

export * from './approval-receipt';

const id = z.string().min(1).max(512);
const keyId = z.string().min(1).max(120);
const segmentId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^:]+$/);
const keyedMetadata = CanopyRequestMetadataSchema.extend({
  idempotencyKey: z.string().min(1).max(512),
});

export const CORE_CHAT_INGEST_GRANT = 'core.chat.ingest';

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

export const CoreChatPendingQuestionSchema = z.strictObject({
  requestId: keyId,
  delivery: z.literal('async').optional(),
  questions: z.array(CoreChatPendingQuestionItemSchema).min(1).max(L.questions),
  toolUseId: id.optional(),
  questionOwner: id.optional(),
});
export type CoreChatPendingQuestion = z.output<
  typeof CoreChatPendingQuestionSchema
>;

const target = { scope: CoreChatScopeSchema, chatId: segmentId };

export const CORE_CHAT_PROVIDER_EVENT_DATA_MAX_BYTES = 1024 * 1024;

export const CoreChatProviderEventIngestParamsSchema = z.strictObject({
  ...target,
  turnRunId: id,
  data: canopyJsonValueSchemaWithin(CORE_CHAT_PROVIDER_EVENT_DATA_MAX_BYTES),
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
  mutationId: z.string().min(1).max(360),
  turnUserMessageId: id,
  botTurnOpeningMessageId: id.optional(),
  explicitStop: z
    .strictObject({ userMessageId: id, executionTurnId: id.optional() })
    .optional(),
  _meta: keyedMetadata,
});
export const CoreChatProviderEventIngestResultSchema = z.strictObject({
  outcome: z.enum(['applied', 'activity-only', 'not-applied']),
  pickup: z.enum(['accepted', 'already-accepted', 'rejected']).optional(),
  newChatStartedAt: z.iso.datetime().optional(),
});

export const CORE_CHAT_INPUT_DELIVERY_TERMINAL_PLAN_REVISION = 2;
export const CORE_CHAT_TERMINAL_REVIEW_REVISION = 3;

export const CORE_CHAT_INPUT_DELIVERY_TERMINAL_PLAN_TEXT_MAX_BYTES = 64 * 1024;

const planReviewId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-z0-9][a-z0-9-]*$/);

const terminalPlanSchema = z.strictObject({
  planId: planReviewId,
  reviewRequestId: id.nullable().optional(),
  revisionNumber: z.number().int().positive(),
  startedAt: z.iso.datetime({ offset: true }),
  fileReferences: z
    .array(
      z.strictObject({
        displayPath: z.string().min(1).max(4096),
        absolutePath: z.string().min(1).max(4096),
        repoName: z.string().max(512).optional(),
        kind: z.string().max(128).optional(),
        textStart: z.number().int().nonnegative().optional(),
      }),
    )
    .max(200)
    .optional(),
  attachmentPaths: z.array(z.string().min(1).max(4096)).max(100).optional(),
  attachmentPromptContexts: z
    .array(
      z.strictObject({
        attachmentPath: z.string().min(1).max(4096),
        promptKind: CoreChatAttachmentPromptKindSchema,
      }),
    )
    .max(100)
    .optional(),
  inputMode: z.enum(['typed', 'voice']).optional(),
});

export const CoreChatInputDeliveryTerminalParamsSchema = z
  .strictObject({
    ...target,
    inputId: id,
    turnRunId: id.optional(),
    mutationId: id,
    mainProcessId: keyId.optional(),
    input: z.discriminatedUnion('action', [
      z.strictObject({
        action: z.literal('retain'),
        text: z
          .string()
          .min(1)
          .max(512 * 1024),
        nativeAutomationRunInputId: id.optional(),
        agentSend: CoreChatMessageSendAgentSendSchema.pick({
          version: true,
          agentSent: true,
          provenance: true,
          hiddenContext: true,
        }).optional(),
        plan: terminalPlanSchema.optional(),
      }),
      z.strictObject({ action: z.literal('claim') }),
      z.strictObject({ action: z.literal('restore'), claimMutationId: id }),
      z.strictObject({ action: z.literal('cancel'), attemptId: id }),
    ]),
    _meta: keyedMetadata,
  })
  .refine(
    (params) =>
      params.input.action !== 'retain' ||
      params.input.plan === undefined ||
      (params.turnRunId === undefined &&
        params.mainProcessId !== undefined &&
        params.input.agentSend === undefined &&
        params.input.nativeAutomationRunInputId === undefined &&
        new TextEncoder().encode(params.input.text).length <=
          CORE_CHAT_INPUT_DELIVERY_TERMINAL_PLAN_TEXT_MAX_BYTES),
    {
      message:
        "A plan input is a person's own message, sent by its main process, with no run, and fits one terminal write.",
    },
  );
export type CoreChatInputDeliveryTerminalParams = z.output<
  typeof CoreChatInputDeliveryTerminalParamsSchema
>;

export const CORE_CHAT_INPUT_DELIVERY_TERMINAL_PLAN_REFUSALS = [
  'plan_changed',
  'chat_busy',
  'not_terminal_chat',
  'already_answered',
] as const;

export const CoreChatInputDeliveryTerminalResultSchema = z.strictObject({
  outcome: z.enum(['applied', 'not-applied']),
  refusal: z
    .strictObject({
      code: z.enum(CORE_CHAT_INPUT_DELIVERY_TERMINAL_PLAN_REFUSALS),
      message: z.string().min(1).max(1024),
    })
    .optional(),
});
export type CoreChatInputDeliveryTerminalResult = z.output<
  typeof CoreChatInputDeliveryTerminalResultSchema
>;

export const CoreChatInputDeliveryObserveParamsSchema = z.strictObject({
  ...target,
  turnRunId: id,
  mutationId: z.string().min(1).max(360),
  event: z.strictObject({
    type: z.literal('canopy_input_delivery'),
    provider: z.enum(['claude', 'codex']),
    generation: id,
    attemptId: id,
    phase: z.enum([
      'accepted',
      'picked-up',
      'withdrawn',
      'completed',
      'unknown',
    ]),
    providerTurnId: id.optional(),
    itemId: id.optional(),
    startsTurn: z.boolean().optional(),
    userMessageId: id.optional(),
    turnRootAccepted: z.boolean().optional(),
    failure: ChatInputDeliveryFailureSchema.optional(),
  }),
  _meta: keyedMetadata,
});
export type CoreChatInputDeliveryObserveParams = z.output<
  typeof CoreChatInputDeliveryObserveParamsSchema
>;
export const CoreChatInputDeliveryObserveResultSchema = z.strictObject({
  observed: z.boolean(),
  pickup: z.enum(['accepted', 'already-accepted', 'rejected']).optional(),
});
export type CoreChatInputDeliveryObserveResult = z.output<
  typeof CoreChatInputDeliveryObserveResultSchema
>;

export const CoreChatPendingQuestionUpsertParamsSchema = z.strictObject({
  ...target,
  turnRunId: id,
  question: CoreChatPendingQuestionSchema,
  _meta: keyedMetadata,
});
export const CoreChatPendingQuestionUpsertResultSchema = z.strictObject({
  upserted: z.literal(true),
});

export const CORE_CHAT_PENDING_QUESTION_CONSUME_SCHEMA_REVISION = 2;

export const CoreChatPendingQuestionAnswerSchema = z.strictObject({
  questionId: id.optional(),
  question: z.string().max(L.question),
  selectedOptions: z.array(z.string().max(L.option)).max(L.options),
  freeformText: z.string().max(L.question).optional(),
});

export const CoreChatAnsweredQuestionSchema = z.strictObject({
  requestId: keyId,
  chatId: segmentId,
  questions: z.array(CoreChatPendingQuestionItemSchema).min(1).max(L.questions),
  answers: z.array(CoreChatPendingQuestionAnswerSchema).max(L.questions),
  answeredAt: z.number().int().nonnegative(),
  dismissedAt: z.number().int().nonnegative().optional(),
  toolUseId: id.optional(),
});
export type CoreChatAnsweredQuestion = z.output<
  typeof CoreChatAnsweredQuestionSchema
>;

export const CoreChatPendingQuestionConsumeParamsSchema = z.strictObject({
  ...target,
  turnRunId: id,
  requestId: keyId,
  settlement: z
    .strictObject({
      kind: z.literal('answered'),
      answers: z
        .array(CoreChatPendingQuestionAnswerSchema)
        .min(1)
        .max(L.questions),
      remoteAnswer: z.literal(true).optional(),
    })
    .optional(),
  _meta: keyedMetadata,
});
export const CoreChatPendingQuestionConsumeResultSchema = z.strictObject({
  consumed: z.enum(['removed', 'retained', 'absent']),
  question: CoreChatAnsweredQuestionSchema.optional(),
});

export const CoreChatTurnPauseCommitParamsSchema = z.strictObject({
  ...target,
  type: z.enum(['PauseOpened', 'PauseClosed']),
  ownerKind: z.enum(['approval', 'question']),
  ownerId: keyId,
  turnId: segmentId.optional(),
  _meta: keyedMetadata,
});
export const CoreChatTurnPauseCommitResultSchema = z.strictObject({
  committed: z.literal(true),
});

export const CoreChatRemoteAnswerRecordParamsSchema = z.strictObject({
  ...target,
  requestId: keyId,
  _meta: keyedMetadata,
});
export const CoreChatRemoteAnswerRecordResultSchema = z.strictObject({
  recorded: z.literal(true),
});

export const CoreChatQueueAuthenticationPauseCommitParamsSchema =
  z.strictObject({
    ...target,
    change: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('pause'), attemptId: keyId }),
      z.strictObject({ kind: z.literal('release'), attemptId: keyId }),
      z.strictObject({ kind: z.literal('stop') }),
    ]),
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  });
export const CoreChatQueueAuthenticationPauseCommitResultSchema =
  z.strictObject({
    attemptId: z.string().min(1).nullable(),
  });

export const CoreChatQueueMemoryHoldSetParamsSchema = z.strictObject({
  held: z.boolean(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CoreChatQueueMemoryHoldSetResultSchema = z.strictObject({
  held: z.boolean(),
});

const CODES = [
  'core.chat.scopeReadOnly',
  'core.chat.scope.deleting',
  'core.chat.scope.storageUnresolved',
  'core.chat.ingest.scopeUnserved',
  'core.chat.ingest.chatNotFound',
  'core.chat.ingest.daemonOwnsTurn',
] as const;

const keyed = {
  plane: 'core',
  domain: 'chat',
  version: 1,
  placement: 'core-only',
  idempotency: 'keyed',
  requiredGrants: [CORE_CHAT_INGEST_GRANT],
  error: keyedOperationErrorSchema(CODES),
} as const;

export const CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.remoteAnswer.record': defineCanopyInstruction({
      ...keyed,
      params: CoreChatRemoteAnswerRecordParamsSchema,
      result: CoreChatRemoteAnswerRecordResultSchema,
    }),
    'core.chat.queue.authenticationPause.commit': defineCanopyInstruction({
      ...keyed,
      idempotency: 'inherent',
      params: CoreChatQueueAuthenticationPauseCommitParamsSchema,
      result: CoreChatQueueAuthenticationPauseCommitResultSchema,
      error: inherentOperationErrorSchema(CODES),
    }),
    'core.chat.queue.memoryHold.set': defineCanopyInstruction({
      ...keyed,
      idempotency: 'inherent',
      params: CoreChatQueueMemoryHoldSetParamsSchema,
      result: CoreChatQueueMemoryHoldSetResultSchema,
      error: inherentOperationErrorSchema(CODES),
    }),
    'core.chat.inputDelivery.terminal': defineCanopyInstruction({
      ...keyed,
      params: CoreChatInputDeliveryTerminalParamsSchema,
      result: CoreChatInputDeliveryTerminalResultSchema,
      error: keyedOperationErrorSchema([
        ...CODES,
        'core.chat.ingest.turnNotHeld',
      ]),
    }),
    'core.chat.inputDelivery.observe': defineCanopyInstruction({
      ...keyed,
      params: CoreChatInputDeliveryObserveParamsSchema,
      result: CoreChatInputDeliveryObserveResultSchema,
      error: keyedOperationErrorSchema([
        ...CODES,
        'core.chat.ingest.turnNotHeld',
      ]),
    }),
    'core.chat.pendingQuestion.upsert': defineCanopyInstruction({
      ...keyed,
      version: 2,
      params: CoreChatPendingQuestionUpsertParamsSchema,
      result: CoreChatPendingQuestionUpsertResultSchema,
    }),
    'core.chat.pendingQuestion.consume': defineCanopyInstruction({
      ...keyed,
      version: 2,
      params: CoreChatPendingQuestionConsumeParamsSchema,
      result: CoreChatPendingQuestionConsumeResultSchema,
    }),
    'core.chat.turnPause.commit': defineCanopyInstruction({
      ...keyed,
      params: CoreChatTurnPauseCommitParamsSchema,
      result: CoreChatTurnPauseCommitResultSchema,
    }),
    'core.chat.sessionRule.add': defineCanopyInstruction({
      ...keyed,
      params: CoreChatSessionRuleAddParamsSchema,
      result: CoreChatSessionRuleAddResultSchema,
    }),
    'core.chat.approvalReceipt.save': defineCanopyInstruction({
      ...keyed,
      params: CoreChatApprovalReceiptSaveParamsSchema,
      result: CoreChatApprovalReceiptSaveResultSchema,
    }),
  });

export const CoreChatTurnEndInProcessParamsSchema = z.strictObject({
  ...target,
  turnRunId: id,
  outcome: z.enum([
    'completed',
    'failed',
    'cancelled',
    'interrupted',
    'abandoned',
    'withdrawn',
  ]),
  promptNotHandedOver: z.literal(true).optional(),
  turnHandedNothingOver: z.literal(true).optional(),
  _meta: keyedMetadata,
});

export const CoreChatTurnEndInProcessResultSchema = z.strictObject({
  disposition: z.enum(['ended', 'already_settled', 'not_found']),
});

export const CoreChatTurnPromptStartParamsSchema = z.strictObject({
  ...target,
  turnRunId: id,
  userMessageId: id,
  _meta: keyedMetadata,
});

export const CoreChatTurnPromptStartResultSchema = z.strictObject({
  disposition: z.enum(['read', 'skipped']),
});

const HELD_CODES = [...CODES, 'core.chat.ingest.turnNotHeld'] as const;

export const CORE_CHAT_PROVIDER_EVENT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.turn.endInProcess': defineCanopyInstruction({
      ...keyed,
      params: CoreChatTurnEndInProcessParamsSchema,
      result: CoreChatTurnEndInProcessResultSchema,
      error: keyedOperationErrorSchema(HELD_CODES),
    }),
    'core.chat.turn.promptStart': defineCanopyInstruction({
      ...keyed,
      params: CoreChatTurnPromptStartParamsSchema,
      result: CoreChatTurnPromptStartResultSchema,
      error: keyedOperationErrorSchema(HELD_CODES),
    }),
    'core.chat.providerEvent.ingest': defineCanopyInstruction({
      ...keyed,
      version: 2,
      params: CoreChatProviderEventIngestParamsSchema,
      result: CoreChatProviderEventIngestResultSchema,
      error: keyedOperationErrorSchema([
        ...HELD_CODES,
        'core.chat.providerEvent.frameKindUnserved',
        'core.chat.providerEvent.chatStartUnsupported',
      ]),
    }),
  });

export const CoreChatTurnOrgMemoryRecordParamsSchema =
  CoreChatScopeSchema.extend({
    chatId: segmentId,
    userMessageId: segmentId,
    organizationExternalId: z.string().min(1).max(128),
    searchId: z.string().max(64).optional(),
    facts: z
      .array(
        z.strictObject({
          factId: z.string().max(64).optional(),
          factText: z.string().min(1).max(500),
          validAt: z.string().max(64).nullable(),
          sourceTurnIds: z.array(z.string().max(256)).max(16),
        }),
      )
      .min(1)
      .max(8),
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  });
export type CoreChatTurnOrgMemoryRecordParams = z.output<
  typeof CoreChatTurnOrgMemoryRecordParamsSchema
>;
export const CoreChatTurnOrgMemoryRecordResultSchema = z.strictObject({
  outcome: z.enum(['applied', 'duplicate', 'not-applied']),
});
export type CoreChatTurnOrgMemoryRecordResult = z.output<
  typeof CoreChatTurnOrgMemoryRecordResultSchema
>;

export const CORE_CHAT_TURN_ORG_MEMORY_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.turn.orgMemory.record': defineCanopyInstruction({
      ...keyed,
      idempotency: 'inherent',
      params: CoreChatTurnOrgMemoryRecordParamsSchema,
      result: CoreChatTurnOrgMemoryRecordResultSchema,
      error: inherentOperationErrorSchema([
        ...CODES,
        'core.chat.turn.orgMemory.notTurnHost',
        'core.chat.turn.orgMemory.turnEnded',
        'core.chat.turn.orgMemory.orgNotAllowed',
        'core.chat.turn.orgMemory.invalidFacts',
        'core.chat.turn.orgMemory.messageNotFound',
        'core.chat.turn.orgMemory.custodyUnavailable',
      ]),
    }),
  });
