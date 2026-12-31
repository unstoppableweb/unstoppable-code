/**
 * Sent in this window when Connections changes the Telegram link (connect,
 * move, pause, disconnect), so an open Bot Telegram tab reads it again
 * (CAN-10612, T7). Another window reads again when it gets focus.
 */
export const TELEGRAM_LINKS_CHANGED_EVENT = 'canopy:telegram-links-changed';

export function announceTelegramLinksChanged(): void {
  if (typeof window !== 'undefined')
    window.dispatchEvent(new Event(TELEGRAM_LINKS_CHANGED_EVENT));
}
