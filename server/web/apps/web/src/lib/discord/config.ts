// ---------------------------------------------------------------------------
// The Discord bot's config (CAN-9007). Every value comes from configuration;
// nothing assumes our own bot, so a self-hosted deployment brings its own.
//
// - `DISCORD_APPLICATION_ID` (non-secret): the application, which is also
//   the bot's user id.
// - `DISCORD_PUBLIC_KEY` (non-secret): verifies `/ask` interactions.
// - `DISCORD_BOT_TOKEN` (secret): every bot call and the gateway connection.
// - `DISCORD_CLIENT_SECRET` (secret): finishes Discord sign-in.
//
// Any of them missing → Discord is unavailable: the settings row is hidden,
// the interactions endpoint answers 404 and the worker idles.
// ---------------------------------------------------------------------------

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

/** The bot's config, or null when any part is missing or malformed. */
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
    // The names only, once per value: no value reaches the logs.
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
