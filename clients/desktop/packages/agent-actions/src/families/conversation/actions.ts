import { z } from 'zod';

export const CONVERSATION_ACTION_TYPES = ['conversation.read'] as const;

const conversationCursorSchema = z
  .string()
  .min(3)
  .max(2_048)
  .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

export const conversationActionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('conversation.read'),
    cursor: conversationCursorSchema.optional(),
  }),
]);

export type ConversationAction = z.infer<typeof conversationActionSchema>;
