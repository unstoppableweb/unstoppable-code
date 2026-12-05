/**
 * The app window's corner: what macOS 26 gives a window, as the desktop app
 * reads it (`windowCornerRadiusPoints` in the desktop renderer). The capture
 * publishes it as `--window-corner-radius`, from which the app's inset cards
 * take theirs, so the window's own corner matches.
 */
export const APP_WINDOW_CORNER_RADIUS_PX = 16;

/**
 * What the page changes in the hero's picture, as CSS for its shadow root
 * (Daniil, 2026-12-03: the first message as far under the chat's tab as it
 * is from the chat's left edge, 16px).
 *
 * The app keeps an empty 36px row above a chat's first message; hidden
 * here, with 3.5px in its place, the message starts 16px under the tab. The
 * transcript is then 40px shorter than captured, so a state captured as
 * overflowing (`data-s="e"`, laid out end first) can now fit: the spacer
 * takes the room under it, so it rests at its top like one captured as
 * fitting, and takes none while the transcript overflows.
 *
 * The `:not([data-feature-demo])` is from when the page also showed a
 * window per feature row, which kept its captured layout. Selectors name test
 * ids and capture attributes only, since class names change with every
 * capture. When the capture itself carries this trim (the lab's
 * `shell-frame.css`), delete it here.
 */
const HERO_WINDOW_TRIMS_CSS = [
  's-h:not([data-feature-demo]) [data-testid="chat-message-list-content"] > div:first-child:empty{display:none!important}',
  's-h:not([data-feature-demo]) [data-testid="chat-message-list-content"]{margin-top:3.5px!important}',
  's-h:not([data-feature-demo]) [data-s="e"]::before{content:"";flex:1 1 0;min-height:0}',
].join('');

/** The captured shadow-root markup with the page's trims after it. */
export function withWindowTrims(markup: string): string {
  return markup === ''
    ? ''
    : `${markup}<style data-app-window-trims>${HERO_WINDOW_TRIMS_CSS}</style>`;
}
