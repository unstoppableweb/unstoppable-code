import type { InboundMessage } from '@/lib/messaging-channels/core/contract';
import type { ChannelRecordOutcome } from '@/lib/messaging-channels/core/ingress';
import {
  discordGuildChange,
  discordThreadsOf,
  normalizeDiscordMessage,
} from '@/lib/messaging-channels/adapters/discord/gateway-events';
import {
  discordRest,
  snowflakeField,
  type DiscordFetch,
  type DiscordRestResult,
} from '@/lib/messaging-channels/adapters/discord/rest';
import type { DiscordGuildInstallStore } from '../guild-installs';
import type {
  DiscordGatewayHandler,
  DiscordGatewayLogger,
} from './gateway-client';

const THREAD_CACHE_MAX = 10_000;
const THREAD_TYPES: ReadonlySet<number> = new Set([10, 11, 12]);
const THREAD_LOOKUP_ATTEMPTS = 3;
const THREAD_LOOKUP_WAIT_MAX_MS = 5_000;
const THREAD_LOOKUP_WAIT_MS = 500;

function isTransientLookup(result: DiscordRestResult): boolean {
  return (
    !result.ok &&
    (result.status === null || result.status === 429 || result.status >= 500)
  );
}

export interface DiscordIngestDeps {
  readonly applicationId: string;
  readonly botToken: string;
  readonly receive: (
    message: InboundMessage,
  ) => Promise<ChannelRecordOutcome | 'disabled' | 'wrong_channel' | 'error'>;
  readonly installs: DiscordGuildInstallStore;
  readonly fetch: DiscordFetch;
  readonly now: () => Date;
  readonly logger: DiscordGatewayLogger;
  readonly sleep?: (ms: number) => Promise<void>;
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, name)
    : undefined;
}

export function createDiscordGatewayHandler(
  deps: DiscordIngestDeps,
): DiscordGatewayHandler {
  const sleep =
    deps.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const threads = new Map<string, string | null>();
  const remember = (id: string, parentId: string | null): void => {
    if (threads.size >= THREAD_CACHE_MAX) {
      const oldest = threads.keys().next();
      if (oldest.done !== true) threads.delete(oldest.value);
    }
    threads.set(id, parentId);
  };

  const threadOf = async (
    channelId: string,
  ): Promise<{ readonly parentId: string } | null> => {
    if (threads.has(channelId)) {
      const parentId = threads.get(channelId) ?? null;
      return parentId === null ? null : { parentId };
    }
    const lookup = () =>
      discordRest(deps.fetch, {
        method: 'GET',
        path: `/channels/${channelId}`,
        auth: { kind: 'bot', token: deps.botToken },
      });
    let result = await lookup();
    for (
      let attempt = 1;
      isTransientLookup(result) && attempt < THREAD_LOOKUP_ATTEMPTS;
      attempt += 1
    ) {
      const waitMs =
        (!result.ok ? result.retryAfterMs : undefined) ??
        THREAD_LOOKUP_WAIT_MS * attempt;
      if (waitMs > THREAD_LOOKUP_WAIT_MAX_MS) break;
      await sleep(waitMs);
      result = await lookup();
    }
    if (!result.ok) {
      if (isTransientLookup(result))
        throw new Error('discord_thread_lookup_unavailable');
      return null;
    }
    const type = field(result.body, 'type');
    const parentId = snowflakeField(result.body, 'parent_id');
    const isThread =
      typeof type === 'number' && THREAD_TYPES.has(type) && parentId !== null;
    remember(channelId, isThread ? parentId : null);
    return isThread && parentId !== null ? { parentId } : null;
  };

  return async (event) => {
    for (const thread of discordThreadsOf(event.name, event.data))
      remember(thread.id, thread.parentId);
    if (event.name === 'THREAD_DELETE') {
      const id = snowflakeField(event.data, 'id');
      if (id !== null) threads.delete(id);
    }
    try {
      if (event.name === 'READY') {
        const guilds = field(event.data, 'guilds');
        const ids = Array.isArray(guilds)
          ? guilds.flatMap((guild) => {
              const id = snowflakeField(guild, 'id');
              return id === null ? [] : [id];
            })
          : [];
        await deps.installs.reconcile(deps.applicationId, ids, deps.now());
        return { outcome: 'done', important: true };
      }
      const change = discordGuildChange(event.name, event.data);
      if (change !== null) {
        if (change.kind === 'installed')
          await deps.installs.markInstalled(
            deps.applicationId,
            change.guildId,
            change.name,
            deps.now(),
          );
        else if (change.kind === 'removed') {
          await deps.installs.markRemoved(
            deps.applicationId,
            change.guildId,
            deps.now(),
          );
          deps.logger.info('discord_gateway.guild_removed', {});
        }
        return { outcome: 'done', important: change.kind !== 'unavailable' };
      }
      if (event.name !== 'MESSAGE_CREATE')
        return { outcome: 'done', important: false };
      if (event.botUserId === '') return { outcome: 'retry', important: true };
      const normalized = await normalizeDiscordMessage(
        event.data,
        event.botUserId,
        threadOf,
      );
      if (normalized.kind === 'ignored')
        return { outcome: 'done', important: false };
      const outcome = await deps.receive(normalized.message);
      deps.logger.info('discord_gateway.message', {
        outcome,
        kind: normalized.message.kind,
      });
      return outcome === 'error'
        ? { outcome: 'retry', important: true }
        : { outcome: 'done', important: true };
    } catch (error) {
      deps.logger.warn('discord_gateway.handler_failed', {
        event: event.name,
        error: error instanceof Error ? error.name : 'unknown',
      });
      return { outcome: 'retry', important: true };
    }
  };
}
