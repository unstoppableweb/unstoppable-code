import { z } from 'zod';

/**
 * Why a chat scope is read-only (CAN-6995 S6c-1). The daemon chat host
 * serves a scope whose manifest is below format 4 read-only, judged from the
 * manifest alone, and records nothing. A scope it can't promote yet is
 * retried at the next start, so only `format_pending` is retryable.
 */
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

/** The code a write to a read-only scope fails with, `details` carrying the reason. */
export const CORE_CHAT_SCOPE_READ_ONLY_CODE = 'core.chat.scopeReadOnly';
