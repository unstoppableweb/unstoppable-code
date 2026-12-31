import { z } from 'zod';
import { CODEX_SPEEDS } from '../../../automations';
import { CanopyUnkeyedInstructionRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../shared';

export const CORE_CHAT_CODEX_THREAD_GRANTS = {
  fork: 'core.chat.codexThread.fork',
} as const;

export const CORE_CHAT_CODEX_THREAD_FORK_ERROR_CODES = [
  'core.chat.codexThread.fork.otherSource',
  'core.chat.codexThread.fork.chatMissing',
  'core.chat.codexThread.fork.chatHasThread',
  'core.chat.codexThread.fork.failed',
] as const;
export type CoreChatCodexThreadForkErrorCode =
  (typeof CORE_CHAT_CODEX_THREAD_FORK_ERROR_CODES)[number];

const ID = z.string().min(1).max(512);

export const CoreChatCodexThreadForkParamsSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  chatId: ID,
  selectedRepoId: ID.optional(),
  sourceThreadId: ID,
  speed: z.enum(CODEX_SPEEDS).optional(),
  saveToChat: z.boolean(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CoreChatCodexThreadForkParams = z.output<
  typeof CoreChatCodexThreadForkParamsSchema
>;

export const CoreChatCodexThreadForkResultSchema = z.strictObject({
  threadId: ID,
});
export type CoreChatCodexThreadForkResult = z.output<
  typeof CoreChatCodexThreadForkResultSchema
>;

export const CoreChatCodexThreadForkErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_CHAT_CODEX_THREAD_FORK_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const CORE_CHAT_CODEX_THREAD_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.codexThread.fork': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CORE_CHAT_CODEX_THREAD_GRANTS.fork],
      params: CoreChatCodexThreadForkParamsSchema,
      result: CoreChatCodexThreadForkResultSchema,
      error: CoreChatCodexThreadForkErrorSchema,
    }),
  });
