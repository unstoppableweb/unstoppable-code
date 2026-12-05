// ---------------------------------------------------------------------------
// The hosted Telegram bot's configuration (CAN-9005). Bot tokens come from
// configuration, never from code (CAN-9002 decision): a deployment without
// all three settings has no Telegram, so its row in Settings → Connections
// stays hidden and the webhook refuses every request.
// ---------------------------------------------------------------------------

import 'server-only';

export interface TelegramConfig {
  /** `TELEGRAM_BOT_TOKEN`; never logged. */
  readonly token: string;
  /** The bot's numeric id: the token's prefix, the channel realm. */
  readonly botId: string;
  /** `TELEGRAM_BOT_USERNAME`, without the `@`. */
  readonly username: string;
  /** `TELEGRAM_WEBHOOK_SECRET`, which Telegram echoes in a header. */
  readonly webhookSecret: string;
}

const TOKEN = /^(\d{1,20}):[A-Za-z0-9_-]{20,128}$/;
const USERNAME = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;
// Telegram's own rule for a webhook secret.
const SECRET = /^[A-Za-z0-9_-]{16,256}$/;

/** The bot's configuration, or null when any part is missing or malformed. */
export function readTelegramConfig(
  env: NodeJS.ProcessEnv = process.env,
): TelegramConfig | null {
  const token = env.TELEGRAM_BOT_TOKEN?.trim() ?? '';
  const username = (env.TELEGRAM_BOT_USERNAME?.trim() ?? '').replace(/^@/, '');
  const webhookSecret = env.TELEGRAM_WEBHOOK_SECRET?.trim() ?? '';
  const match = TOKEN.exec(token);
  const botId = match?.[1];
  if (
    botId === undefined ||
    !USERNAME.test(username) ||
    !SECRET.test(webhookSecret)
  )
    return null;
  return { token, botId, username, webhookSecret };
}

/** The Telegram Bot API's origin. */
export const TELEGRAM_API_BASE_URL = 'https://api.telegram.org';

/** The brand the Telegram bot speaks for; its worker has no request host. */
export const TELEGRAM_BOT_BRAND_ID = 'unstoppable-code';
