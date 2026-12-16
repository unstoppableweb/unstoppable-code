import { z } from 'zod';
import { loadedAccountSchema } from '../settings/account-precondition';

// The Default option keeps the existing compact value in saved preferences.
export const CHAT_DETAILS = ['compact', 'detailed'] as const;

export type ChatDetail = (typeof CHAT_DETAILS)[number];

/** Used when nothing is saved yet. */
export const DEFAULT_CHAT_DETAIL: ChatDetail = 'compact';

export const chatDetailSchema = z.enum(CHAT_DETAILS);

export function isChatDetail(value: unknown): value is ChatDetail {
  return chatDetailSchema.safeParse(value).success;
}

/** A saved value, or the default when it is missing or not a known level. */
export function normalizeChatDetail(value: unknown): ChatDetail {
  return isChatDetail(value) ? value : DEFAULT_CHAT_DETAIL;
}

/**
 * Web Account → Appearance (`/api/account/appearance`): the account's saved
 * chat detail level. The update answers with it.
 */
export const accountAppearanceSchema = z.strictObject({
  chatDetail: chatDetailSchema,
});

export type AccountAppearance = z.infer<typeof accountAppearanceSchema>;

/**
 * The read, and a save: the level with the account the page was loaded for
 * (CAN-9860), which a save sends back so it never lands on another account.
 */
export const accountAppearanceForAccountSchema = z.strictObject({
  chatDetail: chatDetailSchema,
  account: loadedAccountSchema,
});

export type AccountAppearanceForAccount = z.infer<
  typeof accountAppearanceForAccountSchema
>;
