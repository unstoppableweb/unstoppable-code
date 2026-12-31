export const TELEGRAM_LINKS_CHANGED_EVENT = 'canopy:telegram-links-changed';

export function announceTelegramLinksChanged(): void {
  if (typeof window !== 'undefined')
    window.dispatchEvent(new Event(TELEGRAM_LINKS_CHANGED_EVENT));
}
