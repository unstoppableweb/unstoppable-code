import { z } from 'zod';

/*
 * CAN-9912 L6: the one seeded transcript a daemon chat create serves besides
 * an empty one. A PR status bar chat (merge conflicts, review comment triage,
 * failing CI checks, merge queue) starts with a single system message that
 * holds its `builtin_gh_chat_info` source banner, as the desktop's
 * `lib/builtin-gh-chat.ts` builds it. The banner holds no secret, no host
 * path and no provider session, so the daemon may commit it as the new tab's
 * transcript. Every other seeded transcript stays with Electron main.
 */

const id = z.string().min(1).max(512);
const timestamp = z.number().finite().nonnegative();
const label = z.string().max(1_024);

/** The PR status bar chat kinds, as `builtin_gh_chat_info.kind`. */
export const CORE_CHAT_SOURCE_BANNER_KINDS = [
  'merge_conflict',
  'review_comment_triage',
  'ci_check_fix',
  'merge_queue',
] as const;

/** One `builtin_gh_chat_info` block, as the desktop transcript stores it. */
export const CoreChatSourceBannerBlockSchema = z.strictObject({
  type: z.literal('builtin_gh_chat_info'),
  kind: z.enum(CORE_CHAT_SOURCE_BANNER_KINDS),
  repoName: label.optional(),
  branchName: label.optional(),
  timestamp,
});

/** The system message that carries the banner, and nothing else. */
export const CoreChatSourceBannerMessageSchema = z.strictObject({
  id,
  role: z.literal('system'),
  blocks: z.tuple([CoreChatSourceBannerBlockSchema]),
  timestamp,
});

/** A create seed's `messages` when it is exactly one source banner. */
export const CoreChatSourceBannerSeedSchema = z.tuple([
  CoreChatSourceBannerMessageSchema,
]);

export type CoreChatSourceBannerMessage = z.infer<
  typeof CoreChatSourceBannerMessageSchema
>;

/**
 * Whether a create seed's `messages` is one a daemon chat create serves: an
 * empty transcript, or exactly one source banner message.
 */
export function isCoreChatDaemonSeedTranscript(value: unknown): boolean {
  return (
    (Array.isArray(value) && value.length === 0) ||
    CoreChatSourceBannerSeedSchema.safeParse(value).success
  );
}
