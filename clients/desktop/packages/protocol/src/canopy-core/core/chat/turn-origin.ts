import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import { keyedOperationErrorSchema } from '../shared';
import { CORE_CHAT_INGEST_GRANT } from './ingest';
import { CoreChatScopeSchema } from './scope';

const id = z.string().min(1).max(512);

export const CoreChatTurnOriginGetParamsSchema = z.strictObject({
  scope: CoreChatScopeSchema,
  chatId: id,
});
export const CoreChatTurnOriginGetResultSchema = z.strictObject({
  remote: z.boolean(),
  waitingOnly: z.literal(true).optional(),
});
export const CoreChatTurnOriginGetErrorSchema = CanopyErrorPayloadSchema.omit({
  code: true,
}).extend({ retry: CanopyQueryRetryDirectiveSchema });

export const CoreChatTerminalInputGetParamsSchema = z.strictObject({
  scope: CoreChatScopeSchema,
  chatId: id,
  inputId: id,
});
export const CoreChatTerminalInputGetResultSchema = z.strictObject({
  input: z
    .strictObject({
      remote: z.boolean(),
      nativeAutomation: z.boolean(),
      automationRun: z.boolean(),
      agentSender: z.boolean(),
      turnSource: z.enum(['person', 'agent', 'continuation']),
    })
    .nullable(),
});

const segmentId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^:]+$/);
export const CoreChatTerminalPromptObserveParamsSchema = z.strictObject({
  scope: CoreChatScopeSchema,
  chatId: segmentId,
  promptId: segmentId,
  remote: z.boolean(),
  startsTurn: z.boolean(),
  _meta: CanopyRequestMetadataSchema.extend({
    idempotencyKey: z.string().min(1).max(512),
  }),
});
export const CoreChatTerminalPromptObserveResultSchema = z.strictObject({
  observed: z.literal(true),
});

export const CORE_CHAT_TERMINAL_PROMPT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.terminalPrompt.observe': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_CHAT_INGEST_GRANT],
      params: CoreChatTerminalPromptObserveParamsSchema,
      result: CoreChatTerminalPromptObserveResultSchema,
      error: keyedOperationErrorSchema(['core.chat.scope.deleting']),
    }),
  });

export const CORE_CHAT_TURN_ORIGIN_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.chat.terminalInput.get': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CHAT_INGEST_GRANT],
      params: CoreChatTerminalInputGetParamsSchema,
      result: CoreChatTerminalInputGetResultSchema,
      error: CoreChatTurnOriginGetErrorSchema,
    }),
    'core.chat.turnOrigin.get': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CHAT_INGEST_GRANT],
      params: CoreChatTurnOriginGetParamsSchema,
      result: CoreChatTurnOriginGetResultSchema,
      error: CoreChatTurnOriginGetErrorSchema,
    }),
  });
