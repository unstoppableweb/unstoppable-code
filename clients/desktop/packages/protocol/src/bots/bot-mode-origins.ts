import { botIdForProjectId, isBotId, type BotId } from '../chat-targets';

export const BOT_MODE_ORIGINS_MAX = 8;

export type BotModeOrigins = readonly BotId[];

export const NO_BOT_MODE_ORIGINS: BotModeOrigins = Object.freeze([]);

export type ParsedBotModeOrigins =
  | { readonly kind: 'none' }
  | { readonly kind: 'set'; readonly origins: BotModeOrigins }
  | { readonly kind: 'garbled' };

export function parseBotModeOrigins(value: unknown): ParsedBotModeOrigins {
  if (value === undefined) return { kind: 'none' };
  if (!Array.isArray(value) || value.length > BOT_MODE_ORIGINS_MAX)
    return { kind: 'garbled' };
  const origins: BotId[] = [];
  for (const id of value) {
    if (typeof id !== 'string' || !isBotId(id)) return { kind: 'garbled' };
    const previous = origins[origins.length - 1];
    if (previous !== undefined && !(previous < id)) return { kind: 'garbled' };
    origins.push(id);
  }
  return { kind: 'set', origins: Object.freeze(origins) };
}

export const BOT_MODE_ORIGIN_CHAIN_TOO_LONG = 'origin_chain_too_long';

export type BotModeOriginsCarry =
  | { readonly ok: true; readonly origins: BotModeOrigins }
  | {
      readonly ok: false;
      readonly reason: typeof BOT_MODE_ORIGIN_CHAIN_TOO_LONG;
    };

export function carryBotModeOrigins(
  turnOrigins: BotModeOrigins,
  actingBot: BotId | undefined,
): BotModeOriginsCarry {
  const union = new Set<BotId>(turnOrigins);
  if (actingBot !== undefined) union.add(actingBot);
  if (union.size > BOT_MODE_ORIGINS_MAX)
    return { ok: false, reason: BOT_MODE_ORIGIN_CHAIN_TOO_LONG };
  const origins = [...union].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  return { ok: true, origins: Object.freeze(origins) };
}

export type RoutedBotModeOrigins =
  | { readonly kind: 'set'; readonly origins: BotModeOrigins }
  | { readonly kind: 'floor' };

export function routedSendBotModeFields(
  routed: RoutedBotModeOrigins | undefined,
): {
  readonly initiationSource?: 'app_advisor';
  readonly routedBotModeOrigins?: BotModeOrigins;
} {
  if (routed === undefined) return {};
  return routed.kind === 'set'
    ? { initiationSource: 'app_advisor', routedBotModeOrigins: routed.origins }
    : { initiationSource: 'app_advisor' };
}

export const BOT_MODE_ORIGINS_FLOOR = 'floor';

export type StoredBotModeOrigins =
  | BotModeOrigins
  | typeof BOT_MODE_ORIGINS_FLOOR;

export function unionStoredBotModeOrigins(
  ...stored: readonly unknown[]
): StoredBotModeOrigins | undefined {
  let union: BotModeOrigins | undefined;
  for (const value of stored) {
    const parsed = parseBotModeOrigins(value);
    if (parsed.kind === 'garbled') return BOT_MODE_ORIGINS_FLOOR;
    if (parsed.kind === 'none') continue;
    const carried = carryBotModeOrigins(
      [...(union ?? NO_BOT_MODE_ORIGINS), ...parsed.origins],
      undefined,
    );
    if (!carried.ok) return BOT_MODE_ORIGINS_FLOOR;
    union = carried.origins;
  }
  return union;
}

export function authorBotModeOrigins(
  author:
    | {
        readonly chat: { readonly projectId: string };
        readonly botModeOrigins?: unknown;
      }
    | undefined,
): StoredBotModeOrigins | undefined {
  if (author === undefined) return undefined;
  const bot = botIdForProjectId(author.chat.projectId);
  return unionStoredBotModeOrigins(
    author.botModeOrigins,
    bot === null ? undefined : [bot],
  );
}
