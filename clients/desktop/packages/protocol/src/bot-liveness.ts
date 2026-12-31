/** The registry fields the liveness rule reads; `BotRecord` fits. */
export interface BotLivenessSource {
  readonly deletedAt?: string | null | undefined;
  readonly archive?:
    | { readonly state: 'archiving' | 'archived' }
    | null
    | undefined;
}

/**
 * The one rule for whether a Bot is live (BOTS-56): a deleted or archived Bot
 * is not. A Bot still `archiving` is live, so the archive can stop the Bot's
 * own activity; it starts no new turns (dispatch refuses them). Effect
 * admission, the Bot list and sidebar, the monitor operations and the creator
 * mark all use it. Display that names a past sender (message titles) does not.
 */
export function isBotLive(bot: BotLivenessSource): boolean {
  return !bot.deletedAt && bot.archive?.state !== 'archived';
}
