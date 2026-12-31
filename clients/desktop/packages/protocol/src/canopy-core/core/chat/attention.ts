import { z } from 'zod';
import { CanopyJsonValueSchema } from '../../errors';

export const CORE_CHAT_ATTENTION_EVENT_FAMILY = 'core.chat.attention';
export const CORE_CHAT_ATTENTION_CHANGED_EVENT = 'core.chat.attention.changed';

export const CoreChatAttentionChangedPayloadSchema = z
  .object({
    interactionId: z.string().min(1).max(512),
    kind: z.enum(['question', 'approval']),
    state: z.enum(['requested', 'resolved']),
    expiresAt: z.iso.datetime({ offset: true }).nullable(),
  })
  .catchall(CanopyJsonValueSchema);
export type CoreChatAttentionChangedPayload = z.output<
  typeof CoreChatAttentionChangedPayloadSchema
>;
