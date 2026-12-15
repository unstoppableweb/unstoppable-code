/**
 * Bot mode origins (CAN-10162): the Bots that started a piece of work, so the
 * work can act no higher than the lowest current mode of each of them. This
 * module is the one shared definition: the set's type, its maximum, the
 * parser that reads a stored set, and the carry rule a starter applies.
 *
 * A set holds Bot IDs, never a mode: modes are read again when each action
 * runs, so a lowered mode applies at the next action. Pure: no I/O.
 */
import { botIdForProjectId, isBotId, type BotId } from '../chat-targets';

/** The most distinct Bots one chain of started work carries. */
export const BOT_MODE_ORIGINS_MAX = 8;

/**
 * The Bots that started a piece of work: distinct, sorted by code unit, at
 * most {@link BOT_MODE_ORIGINS_MAX}. Empty when no Bot started it. Build it
 * only through {@link carryBotModeOrigins} or {@link parseBotModeOrigins}.
 */
export type BotModeOrigins = readonly BotId[];

/** The set of work no Bot started. */
export const NO_BOT_MODE_ORIGINS: BotModeOrigins = Object.freeze([]);

/**
 * A stored set as read. `none`: the field is absent (written before this
 * field existed). `garbled`: anything that is not a set this module writes;
 * a reader treats it as the lowest mode, since the field is written only by
 * trusted main code and its loss must never lift a cap.
 */
export type ParsedBotModeOrigins =
  | { readonly kind: 'none' }
  | { readonly kind: 'set'; readonly origins: BotModeOrigins }
  | { readonly kind: 'garbled' };

/**
 * Read a stored set. Closed: an array of well-formed Bot IDs in strictly
 * ascending order (so no duplicates), at most {@link BOT_MODE_ORIGINS_MAX}
 * long; anything else but `undefined` is `garbled`.
 */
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

/** Why a start was refused: the chain would carry more than the maximum. */
export const BOT_MODE_ORIGIN_CHAIN_TOO_LONG = 'origin_chain_too_long';

export type BotModeOriginsCarry =
  | { readonly ok: true; readonly origins: BotModeOrigins }
  | {
      readonly ok: false;
      readonly reason: typeof BOT_MODE_ORIGIN_CHAIN_TOO_LONG;
    };

/**
 * The set that work started now carries: the starting turn's set plus the
 * Bot acting in it, if any. A union, not an append, so A → B → A stays
 * `[A, B]`. More than {@link BOT_MODE_ORIGINS_MAX} Bots refuses the start
 * instead of truncating, since dropping a Bot could drop the lowest mode.
 */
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

/**
 * The set main puts on a Bot tool call the renderer carries out as a send
 * (CAN-10162 C1c): the calling turn's set plus the calling Bot, or `floor`
 * when that turn's set can't be read or the carry is over the maximum. Main
 * sets it, and only while Bot modes are on; a renderer never builds one.
 */
export type RoutedBotModeOrigins =
  | { readonly kind: 'set'; readonly origins: BotModeOrigins }
  | { readonly kind: 'floor' };

/**
 * The fields a renderer-routed send adds for `routed`. A send main routed
 * names the Orchestrator's tools as its initiation source; a `floor` adds no
 * set, so the input reads as the Read-only floor (a non-person input with no
 * set). Nothing when main put no set on the call (Bot modes off).
 */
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

/**
 * The stored value for work whose starting turn's set couldn't be read, or
 * whose chain would carry more than the maximum (CAN-10162 C2a; C3's
 * watcher rows and started requests store it too). It is not a
 * set, so {@link parseBotModeOrigins} reads it as `garbled`, which every
 * reader takes as the lowest mode. A start stores it instead of refusing, so
 * nothing changes while Bot modes are off.
 */
export const BOT_MODE_ORIGINS_FLOOR = 'floor';

/** A set as work stores it: the set, or the floor marker. */
export type StoredBotModeOrigins =
  | BotModeOrigins
  | typeof BOT_MODE_ORIGINS_FLOOR;

/**
 * The union of stored sets, for work that copies or replays other work: a
 * replay keeps every Bot it had and adds the replayer's, never replaces
 * them. Absent stays absent; anything garbled, or more than the maximum, is
 * the floor, since dropping a Bot could drop the lowest mode.
 */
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

/**
 * The set a run of something an agent wrote carries: the set the write
 * stored plus the author's own Bot, when the author is a Bot chat. A marker
 * written before the set existed carries its author's Bot alone.
 */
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
