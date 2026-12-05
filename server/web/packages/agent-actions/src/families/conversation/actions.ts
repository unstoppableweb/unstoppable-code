import { z } from 'zod';

export const CONVERSATION_ACTION_TYPES = ['conversation.read'] as const;

/** A cursor from an earlier read: opaque here. */
const conversationCursorSchema = z
  .string()
  .min(3)
  .max(2_048)
  .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

/**
 * Reads earlier messages of the conversation behind the request in the
 * Orchestrator's tab for a messaging channel other than Slack (CAN-9004).
 * It names no conversation or chat: the host takes the tab from the turn,
 * and the channel decides where earlier messages come from (the platform's
 * history, or the short window of messages the bot itself received). Slack
 * tabs keep `slack_thread.read`.
 */
export const conversationActionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('conversation.read'),
    /** `nextCursor` from the previous read; the first page without. */
    cursor: conversationCursorSchema.optional(),
  }),
]);

export type ConversationAction = z.infer<typeof conversationActionSchema>;
