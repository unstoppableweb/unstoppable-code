import { z } from 'zod';

/*
 * Generate a Bot avatar from a description (CAN-9946). The desktop asks its
 * small-tasks helper model for one SVG, the renderer reduces it to an
 * allow-listed subset and draws it into a CAN-9943 image glyph. These are
 * the request and reply shapes of that one call and its fixed copy.
 */

/** Longest description, in characters, after trimming. */
export const BOT_AVATAR_DESCRIPTION_MAX = 300;
/** Longest SVG the model may return, in characters. */
export const BOT_AVATAR_SVG_MAX_CHARS = 64 * 1024;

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
  // The background service answers with this computer's own login (CAN-10760).
  'service_login',
  'timeout',
  'no_image',
  'failed',
] as const;
export type BotAvatarGenerateFailure =
  (typeof BOT_AVATAR_GENERATE_FAILURES)[number];

/** The model's SVG text, not yet sanitized, or why there is none. */
export type BotAvatarGenerateResponse =
  | { readonly ok: true; readonly svg: string }
  | { readonly ok: false; readonly reason: BotAvatarGenerateFailure };

/**
 * Fixed failure copy: it never repeats the description or what the model
 * wrote. A cancel shows nothing.
 */
export const BOT_AVATAR_GENERATE_ERRORS: Readonly<
  Record<Exclude<BotAvatarGenerateFailure, 'cancelled'>, string>
> = {
  no_access:
    'Generating needs access to a model. Check your provider in Settings.',
  policy_blocked:
    'Your organization doesn’t allow the model used for small tasks.',
  service_login:
    'Generating isn’t available while the background service runs on its own, outside the app. Upload an image instead.',
  timeout: 'That took too long. Try again.',
  no_image: 'Couldn’t draw an avatar from that. Try a different description.',
  failed: 'Couldn’t generate an avatar. Try again.',
};
export const BOT_AVATAR_DESCRIPTION_TOO_LONG = `Use ${BOT_AVATAR_DESCRIPTION_MAX} characters or fewer.`;
