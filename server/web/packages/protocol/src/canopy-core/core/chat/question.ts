import { z } from 'zod';

import { externalAgentSenderSchema } from '../../../remote-control/shell/external-agent-sender';
import { CANOPY_JSON_ID_PATTERN } from '../../../canopy-json';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import { CanopyErrorPayloadSchema } from '../../errors';
import {
  CanopyJsonValueSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../shared-messaging';
import {
  CoreChatTurnCancelErrorSchema,
  CoreChatTurnCancelResultSchema,
} from './commands-messaging';
import {
  CoreChatTurnLaunchIntentSchema,
  CoreChatTurnLaunchReceiptSchema,
} from './turn-launch';
import { PairedSenderSchema } from '../voice/conversation';

const IDENTIFIER_LENGTH = 512;
const IdentifierSchema = z.string().min(1).max(IDENTIFIER_LENGTH);

export const CORE_CHAT_ANSWER_MESSAGE_PREFIX = 'answer-';

const AnswerCommandIdSchema = z
  .string()
  .min(1)
  .max(IDENTIFIER_LENGTH - CORE_CHAT_ANSWER_MESSAGE_PREFIX.length)
  .regex(CANOPY_JSON_ID_PATTERN);

export const CORE_CHAT_QUESTION_RESPOND_SCHEMA_REVISION = 2;

export const CORE_CHAT_QUESTION_RESPOND_AGENT_REVISION = 3 as const;

export const CORE_CHAT_QUESTION_RESPOND_COMMAND_REVISION = 5 as const;

export const CORE_CHAT_QUESTION_RESPOND_AGENT_START_REVISION = 6 as const;

export const CoreChatQuestionRespondAgentAnswerSchema = z.strictObject({
  version: z.literal(1),
  agentSent: externalAgentSenderSchema,
  commandId: IdentifierSchema,
  scope: z.strictObject({
    workspaceId: IdentifierSchema,
    worktreeId: IdentifierSchema,
  }),
});

export const CoreChatQuestionRespondParamsSchema = z.strictObject({
  scope: z
    .strictObject({
      workspaceId: IdentifierSchema,
      worktreeId: IdentifierSchema,
    })
    .optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
  chatId: IdentifierSchema,
  questionId: IdentifierSchema,
  answers: z.object({}).catchall(CanopyJsonValueSchema).optional(),
  dismissed: z.boolean().optional(),
  commandId: AnswerCommandIdSchema.optional(),
  launchIntent: CoreChatTurnLaunchIntentSchema.optional(),
  pairedSender: PairedSenderSchema.optional(),
  mainHosted: z.literal(true).optional(),
  agentAnswer: CoreChatQuestionRespondAgentAnswerSchema.optional(),
  agentStartsHere: z.literal(true).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CoreChatQuestionAnswerSendSchema = z.strictObject({
  messageId: IdentifierSchema,
  outcome: z.enum(['applied', 'already_applied']),
  queued: z.boolean(),
  leftQueue: z.literal(true).optional(),
  launchReceipt: CoreChatTurnLaunchReceiptSchema.optional(),
});

export const CoreChatQuestionRespondResultSchema =
  CoreChatTurnCancelResultSchema.extend({
    answerSend: CoreChatQuestionAnswerSendSchema.optional(),
  });

export const CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.question.respond': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.write'],
      params: CoreChatQuestionRespondParamsSchema,
      result: CoreChatQuestionRespondResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z
          .enum([
            'core.chat.question.invalidState',
            'core.chat.question.revisionConflict',
            'core.chat.question.notFound',
          ])
          .optional(),
        retry: CoreChatTurnCancelErrorSchema.shape.retry,
      }),
    }),
  });
