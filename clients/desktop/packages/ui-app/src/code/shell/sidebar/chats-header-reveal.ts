/**
 * The Chats header's second job: a way back to its own rows.
 *
 * Chats and Projects share one scroll flow, and an expanded chat list puts
 * the Projects band hundreds of rows down — which is why the rail carries a
 * Projects stand-in at its foot. Taking that stand-in scrolls the view past
 * every chat row, and from there the sticky Chats header is the only Chats
 * surface left on screen. Collapsing on that click hides the rows the user
 * was reaching for, so while the header is stuck over its own occluded list
 * it becomes the inverse of the Projects stand-in: a click returns to the
 * chats instead of collapsing them. With the rows in view it is the ordinary
 * collapse control it has always been.
 */

import { prefersReducedMotion } from '@canopy/ui-shared/lib';
import { SIDEBAR_VIEWPORT_SELECTOR } from './sidebar-surfaces';
import { CHATS_SELECTED_PIN_SELECTOR } from './sticky-selected-item';

/** The sticky Chats header. */
export const CHATS_HEADER_SELECTOR = '[data-sidebar-chats-header]';
/**
 * The chat rows' fade-mask wrapper. While Chats is collapsed it stays mounted
 * only to hold the selected chat (as a collapsed project keeps its selected
 * row), and is unmounted when nothing in Chats is selected. Collapsed or not,
 * once its rows are behind the header the header is the way back to them:
 * scrolled past the section, a click returns to Chats in both states rather
 * than expanding one and scrolling the other.
 */
export const CHATS_CONTENT_SELECTOR = '[data-sidebar-chats-mask]';
/**
 * A rendered chat row. The wrapper above is rendered whenever the section is
 * expanded, empty or not, so geometry alone cannot tell "every row is behind
 * the header" from "there are no rows". Without this an empty Chats section
 * would announce itself as a way back to nothing, and lose its collapse.
 */
export const CHATS_ROW_ATTR = 'data-sidebar-chat-row';
export const CHATS_ROW_SELECTOR = `[data-testid^="sidebar-work-entry-"], [${CHATS_ROW_ATTR}]`;
/**
 * Published on the header by the rail's scroll sync so the header can show —
 * to the eye through its chevron, and to assistive technology through its
 * label and dropped `aria-expanded` — which of the two meanings a click
 * currently carries. The click path does not read it: it measures for itself,
 * so a stale mark can misdescribe the control but can never make it act
 * wrongly. The at-rest sync clears it for the same reason.
 */
export const CHATS_HEADER_STUCK_ATTR = 'data-sidebar-chats-stuck';
/**
 * Published on the header by the rail's layout pass while the user's section
 * order puts Chats after Projects: the bottom of the header's seat under the
 * Projects band, in px from the viewport's top (CAN-10648's seat,
 * `deriveStickyStackSeats`). The way back needs it: the top of the rail is
 * the far end of the Projects list from there. Written with the seat itself,
 * so the two cannot disagree. A host without a sticky rail never publishes it.
 */
export const CHATS_HEADER_SEAT_BOTTOM_ATTR = 'data-sidebar-chats-seat-bottom';

export interface ChatsOcclusionMetrics {
  /** Bottom edge of the chat rows' wrapper. */
  readonly contentBottom: number;
  /** Bottom edge of the sticky header, in the same coordinate space. */
  readonly headerBottom: number;
}

/**
 * Is every chat row behind the header? The header paints over its own rows
 * (it is sticky, they are not), so the list is fully out of sight exactly
 * when its bottom edge has passed the header's.
 *
 * Deliberately "fully": while even one row shows, the user can see what a
 * collapse would hide, and the header keeps its ordinary meaning.
 *
 * Both edges must come from the same coordinate space. Callers pass live
 * client rects so the announced state and the click's own measurement cannot
 * drift apart.
 */
export function isChatsContentOccluded(
  metrics: ChatsOcclusionMetrics,
): boolean {
  return metrics.contentBottom <= metrics.headerBottom + 0.5;
}

/**
 * The live edge the chat rows pass behind: the header's bottom, or the
 * bottom of the selected chat's copy while it is seated under the header
 * (the header's next sibling). The copy occludes the rows as surely as the
 * header does, so a list whose tail is only behind the copy is still gone —
 * and the click must agree with the rail's announcement about that.
 */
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

/**
 * Does the section actually have rows to go back to? A collapsed section's
 * one kept row, the selected chat, counts: scrolled past, its header behaves
 * exactly as an expanded header does.
 */
export function chatsContentHasRows(content: HTMLElement): boolean {
  return content.querySelector(CHATS_ROW_SELECTOR) !== null;
}

/**
 * Scrolls back to the chat list when the header is stuck over it. Returns
 * whether it did, so the caller knows whether to fall through to the
 * collapse. Whether to act is measured live from the DOM rather than read off
 * the published stuck mark: this decides what a click does, so it should not
 * depend on a scroll sync having run. Where to scroll takes one input from
 * the layout pass, the seat it publishes with the header's `top`.
 */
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
  // Ordered above Projects, only the nav rows and the sections ordered above
  // Chats sit over it, so the top of the rail brings the whole list back.
  // Ordered after Projects, the rows' top is brought up to the bottom of the
  // header's seat under the band (CAN-10701). The seat, not the header's live
  // rect: a section after Chats can be pushing the header up out of its seat
  // when it is clicked. The header's own seat, not the selected chat's copy
  // under it: the copy steps aside once its row is back in view.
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
