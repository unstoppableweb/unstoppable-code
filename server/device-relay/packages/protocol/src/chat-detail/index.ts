import { z } from 'zod';
import { loadedAccountSchema } from '../settings/account-precondition';

/**
 * How much of an agent's work a chat transcript shows (Appearance → "Chat
 * detail"), from most to least:
 * - `detailed`: every step is its own row;
 * - `recent`: back-to-back steps fold into one row ("Ran 3 commands"), and
 *   while the turn runs its newest steps stay in view under that row;
 * - `compact`: back-to-back steps fold into one row; open it to see each step.
 *   While the turn runs, the run it is adding to is that one row, saying
 *   what it does now, and the turn's work folds when it finishes on screen.
 * A finished turn's `recent` and `compact` rows look the same, except that
 * `compact` keeps a single step as a closed line too.
 */
export const CHAT_DETAILS = ['detailed', 'recent', 'compact'] as const;

export type ChatDetail = (typeof CHAT_DETAILS)[number];

/** Used when nothing is saved yet. */
export const DEFAULT_CHAT_DETAIL: ChatDetail = 'recent';

export const chatDetailSchema = z.enum(CHAT_DETAILS);

export function isChatDetail(value: unknown): value is ChatDetail {
  return chatDetailSchema.safeParse(value).success;
}

/** A saved value, or the default when it is missing or not a known level. */
export function normalizeChatDetail(value: unknown): ChatDetail {
  return isChatDetail(value) ? value : DEFAULT_CHAT_DETAIL;
}

/** Newest steps a `recent` transcript keeps in view while a turn runs. */
export const RECENT_STEP_COUNT = 3;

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
