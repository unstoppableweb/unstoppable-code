import { z } from 'zod';

const id = z.string().min(1).max(512);
const timestamp = z.number().finite().nonnegative();
const label = z.string().max(1_024);

export const CORE_CHAT_SEED_NOTICE_MAX_LENGTH = 4_096;

export const CORE_CHAT_SOURCE_BANNER_KINDS = [
  'merge_conflict',
  'review_comment_triage',
  'ci_check_fix',
  'merge_queue',
] as const;

export const CoreChatSourceBannerBlockSchema = z.strictObject({
  type: z.literal('builtin_gh_chat_info'),
  kind: z.enum(CORE_CHAT_SOURCE_BANNER_KINDS),
  repoName: label.optional(),
  branchName: label.optional(),
  timestamp,
});

const rebaseBannerBlock = z.strictObject({
  type: z.literal('rebase_resolution_info'),
  kind: z.enum(['rebase_conflict', 'stash_pop_conflict']),
  repoName: label,
  branchName: label,
  timestamp,
});

const hookBannerBlock = z.strictObject({
  type: z.literal('hook_info'),
  triggerName: label,
  timestamp,
});

const systemMessage = { id, role: z.literal('system'), timestamp };

const hookBannerMessage = z.strictObject({
  ...systemMessage,
  blocks: z.tuple([hookBannerBlock]),
});

export const CoreChatSourceBannerMessageSchema = z.strictObject({
  ...systemMessage,
  blocks: z.tuple([
    z.discriminatedUnion('type', [
      CoreChatSourceBannerBlockSchema,
      rebaseBannerBlock,
      hookBannerBlock,
    ]),
  ]),
});

export const CoreChatSourceBannerSeedSchema = z.union([
  z.tuple([CoreChatSourceBannerMessageSchema]),
  z.tuple([
    hookBannerMessage,
    z.strictObject({
      ...systemMessage,
      blocks: z.tuple([
        z.strictObject({
          type: z.literal('text'),
          text: z.string().min(1).max(CORE_CHAT_SEED_NOTICE_MAX_LENGTH),
        }),
      ]),
    }),
  ]),
]);

export type CoreChatSourceBannerMessage = z.infer<
  typeof CoreChatSourceBannerMessageSchema
>;

export function isCoreChatHookSeedTranscript(value: unknown): boolean {
  return Array.isArray(value) && hookBannerMessage.safeParse(value[0]).success;
}

export function isCoreChatDaemonSeedTranscript(value: unknown): boolean {
  return (
    (Array.isArray(value) && value.length === 0) ||
    CoreChatSourceBannerSeedSchema.safeParse(value).success
  );
}
