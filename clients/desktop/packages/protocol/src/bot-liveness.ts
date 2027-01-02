export interface BotLivenessSource {
  readonly deletedAt?: string | null | undefined;
  readonly archive?:
    | { readonly state: 'archiving' | 'archived' }
    | null
    | undefined;
}

export function isBotLive(bot: BotLivenessSource): boolean {
  return !bot.deletedAt && bot.archive?.state !== 'archived';
}
