/**
 * Query param carrying the server-picked New Task heading index across the
 * pre-session composer's send navigation.
 *
 * `pickNewTaskHeading()` re-rolls on every full page load, so without a handoff
 * the guest watches the largest text on the screen change at the exact moment
 * the surface is supposed to be continuous. It cannot be corrected on the
 * client: overriding after mount is the visible post-paint swap that function's
 * doc comment exists to prevent.
 *
 * Its own leaf module so the route (which reads it), the pre-session composer
 * (which writes it) and the chat shell (which scrubs it after mount) share one
 * literal without importing each other. It is a handoff and NEVER trusted: the
 * route re-rolls for any value that is not an in-range index.
 */
export const HEADING_HANDOFF_PARAM = 'h';

/**
 * Query param marking a guest send that must remain visibly in progress after
 * navigation. Unlike the optional heading token above, this contract applies
 * to every composer host. Only the exact scalar value `1` is accepted.
 */
export const SEND_HANDOFF_PARAM = 'hs';

/**
 * Query param carrying the ids of the suggested-prompt rows the pre-session
 * composer showed, comma-separated, across the same send navigation.
 *
 * Same reason as the heading above: the route re-picks the rows on every full
 * page load, and on a phone the rows sit under the composer in a column pinned
 * toward the bottom, so a re-pick that swaps a one-line row for one that wraps
 * to two lines moves the composer by the difference at the instant the surface
 * is supposed to be continuous. Ids, not text: an id is the only part of a
 * prompt that may leave the client (`portal/suggestedPrompts`). Never trusted:
 * the route re-picks unless every id names a distinct pool entry.
 */
export const SUGGESTED_PROMPTS_HANDOFF_PARAM = 'hp';
