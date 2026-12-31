import 'server-only';

export interface TelegramConfig {
  readonly token: string;
  readonly botId: string;
  readonly username: string;
  readonly webhookSecret: string;
}

const TOKEN = /^(\d{1,20}):[A-Za-z0-9_-]{20,128}$/;
const USERNAME = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;
const SECRET = /^[A-Za-z0-9_-]{16,256}$/;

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

export const TELEGRAM_API_BASE_URL = 'https://api.telegram.org';

export const TELEGRAM_BOT_BRAND_ID = 'unstoppable-code';
