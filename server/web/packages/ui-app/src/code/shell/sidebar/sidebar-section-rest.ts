/** What is under way in one workspace section of the sidebar (CAN-8136). */
export interface SidebarSectionInteraction {
  /** One of the section's rows was revealed and its place is still settling. */
  readonly revealSettling: boolean;
  /** Focus is waiting to move to one of the section's rows. */
  readonly focusPending: boolean;
}

/**
 * A section's long lists render only the rows near the viewport while
 * nothing is under way in it. While anything is, every row renders, as in a
 * short list, so it never needs a row the window left out.
 *
 * Drags, keyboard moves and group editors are deliberately not here: they
 * keep the window, with the rows they need kept rendered (the moving row, a
 * keyboard move's slot, each block whose editor is open or whose save is
 * pending, and the row an editor opened from). Rendering every row for them
 * measured, with 201 local tasks in the app:
 * - a keyboard move's start went from 34 to 256 ms, and a pointer drag's
 *   longest frame from 0 to 1,439 ms (2,671 ms at worst), with 13 frames of
 *   50 ms or more per drag instead of none, because every mounted drop zone
 *   is measured again as the pointer moves;
 * - opening a group editor went from 248 to 705 ms (1,039 ms at worst), and
 *   closing it from 102 to 291 ms.
 */
export function sidebarSectionAtRest(
  interaction: SidebarSectionInteraction,
): boolean {
  return !interaction.revealSettling && !interaction.focusPending;
}
