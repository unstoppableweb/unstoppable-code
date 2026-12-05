// ---------------------------------------------------------------------------
// The Discord interactions endpoint (CAN-9007): `/ask`.
//
// 1. Not configured → 404. An unverified request (Ed25519 over timestamp and
//    body, five minutes of skew) → 401, and nothing is parsed or written.
// 2. PING → PONG.
// 3. `/ask` from a server the bot is installed in, or a DM with the bot:
//    the interaction's token is saved encrypted for the reply, a server
//    with no row yet is recorded (Discord's signed install owner proves it;
//    a server the bot was removed from stays removed),
//    then the question enters the channel core through the workers' trusted
//    entry point, which applies the realm rule (configured, flag on, bot in
//    the server) and records it once. Discord gets "thinking…" at once and
//    the answer arrives when the turn finishes.
// 4. Anything else, or an `/ask` the core won't take, gets a short answer
//    only the sender sees and nothing is recorded. Discord doesn't retry
//    interactions, so a failure says to try again instead of answering 500.
// No log line carries the question, the token or a Discord id.
// ---------------------------------------------------------------------------

import 'server-only';
import { loggerFor } from '@/lib/logger';
import {
  DISCORD_DEFERRED_RESPONSE,
  DISCORD_PONG_RESPONSE,
  discordEphemeralResponse,
  parseDiscordInteraction,
  verifyDiscordInteraction,
} from '@/lib/messaging-channels/adapters/discord/interactions';
import type { ChannelWorkers } from '@/lib/messaging-channels/core/channel-workers';
import { getHostedRemoteRuntime } from '@/lib/mcp-server/remotes/direct/runtime';
import { readBoundedRequestText } from '@/lib/read-bounded-request-text';
import { readDiscordConfig, type DiscordConfig } from './config';
import {
  PRISMA_DISCORD_GUILD_INSTALL_STORE,
  type DiscordGuildInstallStore,
} from './guild-installs';
import {
  PRISMA_DISCORD_INTERACTION_TOKEN_STORE,
  type DiscordInteractionTokenStore,
} from './interaction-tokens';
import { createDiscordWorkers } from './workers';

const log = loggerFor('discord/interactions');

/** Discord's interaction bodies are small; anything larger is refused. */
export const DISCORD_INTERACTION_MAX_BODY_BYTES = 64 * 1024;

/** The sentences an `/ask` that wasn't taken answers with. */
export const DISCORD_INTERACTION_TEXTS = Object.freeze({
  notInstalledHere:
    'Add the bot to this server first, then use /ask here. You can also DM the bot.',
  unsupported: "That command isn't supported. Use /ask.",
  unavailable: "Discord requests aren't available here yet.",
  failed: "Couldn't take this request just now. Try /ask again in a moment.",
});

export interface DiscordInteractionDeps {
  readonly config: () => DiscordConfig | null;
  readonly workers: () => ChannelWorkers | null;
  readonly installs: DiscordGuildInstallStore;
  readonly tokens: Pick<DiscordInteractionTokenStore, 'save'>;
  readonly now: () => Date;
}

let defaultWorkers: ChannelWorkers | null | undefined;

const DEFAULT_DEPS: DiscordInteractionDeps = {
  config: () => readDiscordConfig(),
  workers: () => {
    defaultWorkers ??= createDiscordWorkers({
      pool: () => getHostedRemoteRuntime().pool,
    });
    return defaultWorkers;
  },
  installs: PRISMA_DISCORD_GUILD_INSTALL_STORE,
  tokens: PRISMA_DISCORD_INTERACTION_TOKEN_STORE,
  now: () => new Date(),
};

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

/** `POST /api/v1/discord/interactions`. */
export async function handleDiscordInteraction(
  request: Request,
  deps: DiscordInteractionDeps = DEFAULT_DEPS,
): Promise<Response> {
  const config = deps.config();
  if (config === null) return new Response(null, { status: 404 });
  let rawBody: string;
  try {
    rawBody = await readBoundedRequestText(
      request,
      DISCORD_INTERACTION_MAX_BODY_BYTES,
    );
  } catch {
    return new Response(null, { status: 401 });
  }
  const verified = verifyDiscordInteraction(
    config.publicKey,
    request.headers,
    rawBody,
    deps.now(),
  );
  if (!verified.ok) {
    log.warn('discord_interaction.unauthorized', { reason: verified.reason });
    return new Response(null, { status: 401 });
  }
  const interaction = parseDiscordInteraction(rawBody, config.applicationId);
  switch (interaction.kind) {
    case 'ping':
      return json(DISCORD_PONG_RESPONSE);
    case 'ignored':
      log.info('discord_interaction.ignored', { reason: interaction.reason });
      return new Response(null, { status: 400 });
    case 'refused':
      log.info('discord_interaction.refused', { reason: interaction.reason });
      return json(
        discordEphemeralResponse(
          interaction.reason === 'not_installed_here' ||
            interaction.reason === 'unsupported_context'
            ? DISCORD_INTERACTION_TEXTS.notInstalledHere
            : DISCORD_INTERACTION_TEXTS.unsupported,
        ),
      );
    case 'ask':
      break;
  }
  const workers = deps.workers();
  if (workers === null)
    return json(
      discordEphemeralResponse(DISCORD_INTERACTION_TEXTS.unavailable),
    );
  const now = deps.now();
  try {
    // The token first, so the reply worker finds it for any recorded row.
    await deps.tokens.save({
      applicationId: config.applicationId,
      interactionId: interaction.interactionId,
      token: interaction.token,
      receivedAt: now,
    });
    if (interaction.guildId !== null) {
      await deps.installs.recordSeen(
        config.applicationId,
        interaction.guildId,
        now,
      );
    }
  } catch (error) {
    log.error('discord_interaction.failed', { error: errorName(error) });
    return json(discordEphemeralResponse(DISCORD_INTERACTION_TEXTS.failed));
  }
  const outcome = await workers.receiveTrustedEvent(interaction.message);
  log.info('discord_interaction.ask', { outcome });
  switch (outcome) {
    case 'published':
    case 'publish_deferred':
    case 'duplicate':
      return json(DISCORD_DEFERRED_RESPONSE);
    case 'disabled':
      return json(
        discordEphemeralResponse(DISCORD_INTERACTION_TEXTS.unavailable),
      );
    case 'malformed':
    case 'wrong_channel':
    case 'error':
      return json(discordEphemeralResponse(DISCORD_INTERACTION_TEXTS.failed));
  }
}
