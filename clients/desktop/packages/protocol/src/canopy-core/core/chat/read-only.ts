import { z } from 'zod';

export const CoreChatScopeReadOnlySchema = z.discriminatedUnion('reason', [
  z.strictObject({
    reason: z.literal('format_pending'),
    retryable: z.literal(true),
  }),
  z.strictObject({
    reason: z.literal('newer_format'),
    retryable: z.literal(false),
  }),
  z.strictObject({
    reason: z.literal('unreadable'),
    retryable: z.literal(false),
  }),
]);
export type CoreChatScopeReadOnly = z.output<
  typeof CoreChatScopeReadOnlySchema
>;

export const CORE_CHAT_SCOPE_READ_ONLY_CODE = 'core.chat.scopeReadOnly';
