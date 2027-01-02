import { z } from 'zod';

export const BOT_AVATAR_DESCRIPTION_MAX = 300;
export const BOT_AVATAR_SVG_MAX_CHARS = 64 * 1024;
export const BOT_AVATAR_BITMAP_SIDE = 32;

export const BotAvatarGenerateRequestSchema = z.strictObject({
  requestId: z.string().min(1).max(100),
  description: z.string().trim().min(1).max(BOT_AVATAR_DESCRIPTION_MAX),
});
export type BotAvatarGenerateRequest = z.input<
  typeof BotAvatarGenerateRequestSchema
>;

export const BotAvatarCancelRequestSchema = z.strictObject({
  requestId: z.string().min(1).max(100),
});

export const BOT_AVATAR_GENERATE_FAILURES = [
  'cancelled',
  'no_access',
  'policy_blocked',
  'service_login',
  'timeout',
  'no_image',
  'failed',
] as const;
export type BotAvatarGenerateFailure =
  (typeof BOT_AVATAR_GENERATE_FAILURES)[number];

export type BotAvatarGenerateResponse =
  | { readonly ok: true; readonly svg: string }
  | { readonly ok: false; readonly reason: BotAvatarGenerateFailure };

export const BOT_AVATAR_GENERATE_ERRORS: Readonly<
  Record<Exclude<BotAvatarGenerateFailure, 'cancelled'>, string>
> = {
  no_access:
    'Generating needs access to a model. Check your provider in Settings.',
  policy_blocked:
    'Your organization doesn’t allow the available avatar models.',
  service_login:
    'Generating isn’t available while the background service runs on its own. Choose an icon or emoji instead.',
  timeout: 'That took too long. Try again.',
  no_image: 'Couldn’t draw an avatar from that. Try a different description.',
  failed: 'Couldn’t generate an avatar. Try again.',
};
export const BOT_AVATAR_DESCRIPTION_TOO_LONG = `Use ${BOT_AVATAR_DESCRIPTION_MAX} characters or fewer.`;
