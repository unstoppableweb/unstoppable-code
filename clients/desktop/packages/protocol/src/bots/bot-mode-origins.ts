/**
 * Bot mode origins (CAN-10162): the Bots that started a piece of work, so the
 * work can act no higher than the lowest current mode of each of them. This
 * module is the one shared definition: the set's type, its maximum, the
 * parser that reads a stored set, and the carry rule a starter applies.
 *
 * A set holds Bot IDs, never a mode: modes are read again when each action
 * runs, so a lowered mode applies at the next action. Pure: no I/O.
 */
import { isBotId, type BotId } from '../chat-targets';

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
