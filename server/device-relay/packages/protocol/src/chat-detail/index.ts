import { z } from 'zod';
import { loadedAccountSchema } from '../settings/account-precondition';

export const CHAT_DETAILS = ['compact', 'detailed'] as const;

export type ChatDetail = (typeof CHAT_DETAILS)[number];

export const DEFAULT_CHAT_DETAIL: ChatDetail = 'compact';

export const chatDetailSchema = z.enum(CHAT_DETAILS);

export function isChatDetail(value: unknown): value is ChatDetail {
  return chatDetailSchema.safeParse(value).success;
}

export function normalizeChatDetail(value: unknown): ChatDetail {
  return isChatDetail(value) ? value : DEFAULT_CHAT_DETAIL;
}

export const accountAppearanceSchema = z.strictObject({
  chatDetail: chatDetailSchema,
});

export type AccountAppearance = z.infer<typeof accountAppearanceSchema>;

export const accountAppearanceForAccountSchema = z.strictObject({
  chatDetail: chatDetailSchema,
  account: loadedAccountSchema,
});

export type AccountAppearanceForAccount = z.infer<
  typeof accountAppearanceForAccountSchema
>;
