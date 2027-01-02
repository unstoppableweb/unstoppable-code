import { prefersReducedMotion } from '@canopy/ui-shared/lib';
import { SIDEBAR_VIEWPORT_SELECTOR } from './sidebar-surfaces';
import { CHATS_SELECTED_PIN_SELECTOR } from './sticky-selected-item';

export const CHATS_HEADER_SELECTOR = '[data-sidebar-chats-header]';
export const CHATS_CONTENT_SELECTOR = '[data-sidebar-chats-mask]';
export const CHATS_ROW_ATTR = 'data-sidebar-chat-row';
export const CHATS_ROW_SELECTOR = `[data-testid^="sidebar-work-entry-"], [${CHATS_ROW_ATTR}]`;
export const CHATS_HEADER_STUCK_ATTR = 'data-sidebar-chats-stuck';
export const CHATS_HEADER_SEAT_BOTTOM_ATTR = 'data-sidebar-chats-seat-bottom';

export interface ChatsOcclusionMetrics {
  readonly contentBottom: number;
  readonly headerBottom: number;
}

export function isChatsContentOccluded(
  metrics: ChatsOcclusionMetrics,
): boolean {
  return metrics.contentBottom <= metrics.headerBottom + 0.5;
}

export function chatsOcclusionBottom(header: HTMLElement): number {
  const headerBottom = header.getBoundingClientRect().bottom;
  const seat = header.nextElementSibling;
  if (
    !(seat instanceof HTMLElement) ||
    !seat.matches(CHATS_SELECTED_PIN_SELECTOR) ||
    seat.hidden
  ) {
    return headerBottom;
  }
  const copy = seat.firstElementChild;
  return copy instanceof HTMLElement
    ? Math.max(headerBottom, copy.getBoundingClientRect().bottom)
    : headerBottom;
}

export function chatsContentHasRows(content: HTMLElement): boolean {
  return content.querySelector(CHATS_ROW_SELECTOR) !== null;
}

export function revealOccludedChats(header: HTMLElement): boolean {
  const viewport = header.closest<HTMLElement>(SIDEBAR_VIEWPORT_SELECTOR);
  const content = viewport?.querySelector<HTMLElement>(CHATS_CONTENT_SELECTOR);
  if (!viewport || !content) return false;
  const contentRect = content.getBoundingClientRect();
  if (
    !isChatsContentOccluded({
      contentBottom: contentRect.bottom,
      headerBottom: chatsOcclusionBottom(header),
    }) ||
    !chatsContentHasRows(content)
  ) {
    return false;
  }
  const seatBottom = Number(header.getAttribute(CHATS_HEADER_SEAT_BOTTOM_ATTR));
  const top =
    header.hasAttribute(CHATS_HEADER_SEAT_BOTTOM_ATTR) &&
    Number.isFinite(seatBottom)
      ? viewport.scrollTop +
        contentRect.top -
        (viewport.getBoundingClientRect().top + viewport.clientTop) -
        seatBottom
      : 0;
  viewport.scrollTo({
    top,
    behavior: prefersReducedMotion() ? 'auto' : 'smooth',
  });
  return true;
}
