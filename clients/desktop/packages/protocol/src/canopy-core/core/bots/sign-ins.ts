import { z } from 'zod';

import { BotIdSchema } from './record';

export const BOT_SIGN_INS_VERSION = 1;

export const BOT_SIGN_IN_LIMITS = Object.freeze({
  perBot: 20,
  total: 200,
  originChars: 512,
  runTitleChars: 200,
  count: 1_000_000,
});

const IsoSchema = z.iso.datetime();
const IdSchema = z.string().min(1).max(256);

export function isBotSignInOrigin(value: string): boolean {
  if (!/^https?:\/\/[^/?#\s]+$/.test(value)) return false;
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}

export function botSignInOriginOf(url: string): string | null {
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return null;
  }
  return origin.length <= BOT_SIGN_IN_LIMITS.originChars &&
    isBotSignInOrigin(origin)
    ? origin
    : null;
}

export const BotSignInOriginSchema = z
  .string()
  .min(1)
  .max(BOT_SIGN_IN_LIMITS.originChars)
  .refine(isBotSignInOrigin, { message: 'Expected an http or https origin.' });

export const BotSignInChatSchema = z.strictObject({
  projectId: IdSchema,
  worktreeId: IdSchema,
  chatId: IdSchema,
});

export const BotSignInItemIdSchema = z
  .string()
  .regex(/^bot_sign_in_[0-9a-f-]{36}$/);

export const BotSignInItemSchema = z
  .strictObject({
    itemId: BotSignInItemIdSchema,
    botId: BotIdSchema,
    origin: BotSignInOriginSchema,
    firstAt: IsoSchema,
    lastAt: IsoSchema,
    count: z.int().min(1).max(BOT_SIGN_IN_LIMITS.count),
    chat: BotSignInChatSchema,
    runTitle: z
      .string()
      .min(1)
      .max(BOT_SIGN_IN_LIMITS.runTitleChars)
      .nullable(),
  })
  .refine((item) => Date.parse(item.firstAt) <= Date.parse(item.lastAt), {
    message: 'firstAt must not be after lastAt.',
  });
export type BotSignInItem = z.infer<typeof BotSignInItemSchema>;

export function botSignInKey(
  item: Pick<BotSignInItem, 'botId' | 'origin'>,
): string {
  return JSON.stringify([item.botId, item.origin]);
}

export const BotSignInFileSchema = z
  .strictObject({
    version: z.literal(BOT_SIGN_INS_VERSION),
    items: z.array(BotSignInItemSchema).max(BOT_SIGN_IN_LIMITS.total),
  })
  .superRefine((file, ctx) => {
    const ids = new Set(file.items.map((item) => item.itemId));
    const keys = new Set(file.items.map(botSignInKey));
    if (ids.size !== file.items.length || keys.size !== file.items.length)
      ctx.addIssue({ code: 'custom', message: 'duplicate sign-in item' });
    const perBot = new Map<string, number>();
    for (const item of file.items)
      perBot.set(item.botId, (perBot.get(item.botId) ?? 0) + 1);
    for (const count of perBot.values())
      if (count > BOT_SIGN_IN_LIMITS.perBot)
        ctx.addIssue({ code: 'custom', message: 'too many items for a Bot' });
  });
export type BotSignInFile = z.infer<typeof BotSignInFileSchema>;

export const BotSignInListParamsSchema = z.strictObject({
  botId: BotIdSchema.optional(),
});
export const BotSignInListResultSchema = z.strictObject({
  items: z.array(BotSignInItemSchema).max(BOT_SIGN_IN_LIMITS.total),
});

export const BotSignInRecordParamsSchema = z.strictObject({
  botId: BotIdSchema,
  origin: BotSignInOriginSchema,
  chat: BotSignInChatSchema,
  runTitle: z.string().min(1).max(BOT_SIGN_IN_LIMITS.runTitleChars).nullable(),
});
export const BotSignInRecordResultSchema = z.strictObject({
  item: BotSignInItemSchema,
  created: z.boolean(),
});

export const BOT_SIGN_IN_RESOLUTIONS = ['done', 'dismissed'] as const;
export type BotSignInResolution = (typeof BOT_SIGN_IN_RESOLUTIONS)[number];

export const BotSignInResolveParamsSchema = z.strictObject({
  botId: BotIdSchema,
  itemId: BotSignInItemIdSchema,
  resolution: z.enum(BOT_SIGN_IN_RESOLUTIONS),
});
export const BotSignInResolveResultSchema = z.strictObject({
  kind: z.enum(['resolved', 'not_found']),
});

export type BotSignInListParams = z.infer<typeof BotSignInListParamsSchema>;
export type BotSignInListResult = z.infer<typeof BotSignInListResultSchema>;
export type BotSignInRecordParams = z.infer<typeof BotSignInRecordParamsSchema>;
export type BotSignInRecordResult = z.infer<typeof BotSignInRecordResultSchema>;
export type BotSignInResolveParams = z.infer<
  typeof BotSignInResolveParamsSchema
>;
export type BotSignInResolveResult = z.infer<
  typeof BotSignInResolveResultSchema
>;
