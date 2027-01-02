import { z } from 'zod';
import {
  BOT_AVATAR_ACCENTS,
  BOT_ICON_NAMES,
  BOT_PORTRAIT_NAMES,
} from '../bot-glyph';
import { SIDEBAR_ITEM_GROUP_COLORS } from '../sidebar/sidebar-item-groups';

export const BOT_TRIGGER_REPLY_PATH = '/api/v1/linear/replies';

export const BOT_TRIGGER_REPLY_TEXT_MAX = 10_000;

export const BOT_TRIGGER_REPLY_NAMES_MAX = 50;
export const BOT_TRIGGER_REPLY_NAME_MAX = 200;

export const BotIconAvatarSchema = z.strictObject({
  name: z.enum([...BOT_ICON_NAMES, ...BOT_PORTRAIT_NAMES]),
  color: z.enum([
    ...SIDEBAR_ITEM_GROUP_COLORS,
    ...BOT_AVATAR_ACCENTS.map(({ key }) => key),
  ]),
});

export type BotIconAvatar = z.infer<typeof BotIconAvatarSchema>;

export function botIconAvatarPath(icon: BotIconAvatar): string {
  return `/api/v1/bots/icons/${icon.name}/${icon.color}.png?v=2`;
}

export const BotTriggerReplyRequestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  dedupeKey: z.string().min(1).max(512),
  text: z.string().min(1).max(BOT_TRIGGER_REPLY_TEXT_MAX),
  botNames: z
    .array(z.string().min(1).max(BOT_TRIGGER_REPLY_NAME_MAX))
    .min(1)
    .max(BOT_TRIGGER_REPLY_NAMES_MAX)
    .optional(),
  botIcon: BotIconAvatarSchema.optional().catch(undefined),
});

export type BotTriggerReplyRequest = z.infer<
  typeof BotTriggerReplyRequestSchema
>;

export const BOT_TRIGGER_REPLY_OUTCOMES = [
  'posted',
  'not_found',
  'not_linked',
  'not_installed',
  'not_postable',
  'unreachable',
  'too_many_requests',
] as const;

export type BotTriggerReplyOutcome =
  (typeof BOT_TRIGGER_REPLY_OUTCOMES)[number];

export const BotTriggerReplyResultSchema = z.strictObject({
  schemaVersion: z.literal(1),
  outcome: z.enum(BOT_TRIGGER_REPLY_OUTCOMES),
});

export type BotTriggerReplyResult = z.infer<typeof BotTriggerReplyResultSchema>;
