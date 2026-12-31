import 'server-only';
import { loggerFor } from '@/lib/logger';
import { discordPublicKey } from '@/lib/messaging-channels/adapters/discord/interactions';
import { isDiscordSnowflake } from '@/lib/messaging-channels/adapters/discord/rest';
import type { KeyObject } from 'node:crypto';

const log = loggerFor('discord/config');

export interface DiscordConfig {
  readonly applicationId: string;
  readonly publicKey: KeyObject;
  readonly botToken: string;
  readonly clientSecret: string;
}

type Env = Record<string, string | undefined>;

let warnedFor: string | null = null;

export function readDiscordConfig(
  env: Env = process.env,
): DiscordConfig | null {
  const applicationId = env.DISCORD_APPLICATION_ID?.trim() ?? '';
  const publicKeyHex = env.DISCORD_PUBLIC_KEY?.trim() ?? '';
  const botToken = env.DISCORD_BOT_TOKEN?.trim() ?? '';
  const clientSecret = env.DISCORD_CLIENT_SECRET?.trim() ?? '';
  if (
    applicationId === '' ||
    publicKeyHex === '' ||
    botToken === '' ||
    clientSecret === ''
  )
    return null;
  const publicKey = discordPublicKey(publicKeyHex);
  if (!isDiscordSnowflake(applicationId) || publicKey === null) {
    const key = `${applicationId.length}:${publicKeyHex.length}`;
    if (warnedFor !== key) {
      warnedFor = key;
      log.warn('Discord config is malformed', {
        applicationId: isDiscordSnowflake(applicationId) ? 'ok' : 'malformed',
        publicKey: publicKey === null ? 'malformed' : 'ok',
      });
    }
    return null;
  }
  return { applicationId, publicKey, botToken, clientSecret };
}
