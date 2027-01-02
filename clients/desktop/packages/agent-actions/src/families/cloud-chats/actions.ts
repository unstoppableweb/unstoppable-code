import { z } from 'zod';

export const CLOUD_CHAT_ACTION_TYPES = [
  'cloud_chats.list',
  'cloud_chats.open',
] as const;

const cloudChatIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^:\s]+$/);

export const cloudChatActionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('cloud_chats.list') }),
  z.strictObject({
    type: z.literal('cloud_chats.open'),
    chatId: cloudChatIdSchema,
  }),
]);

export type CloudChatAction = z.infer<typeof cloudChatActionSchema>;

export interface CloudChatListEntry {
  readonly chatId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly title: string;
}
