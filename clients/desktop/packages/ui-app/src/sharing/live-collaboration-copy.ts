/**
 * What the product calls live share (CAN-10741): "Live collaboration", an
 * invitation to view and work with the owner's entry. "Share" stays for
 * features that send content (artifacts, skills, workflows). Code, flags
 * and operations keep the `liveShare` name.
 *
 * Dependency-free, so the web's email golden can check that the invite
 * email names the sidebar section the way the sidebar does.
 */

/** The row menu item that opens the owner's dialog, worktree or Cowork. */
export { LIVE_COLLABORATION_ACTION_LABEL } from '@canopy/ui-shared/lib/live-collaboration-label';

/** The top bar control's name and the owner's dialog title. */
export const LIVE_COLLABORATION_TITLE = 'Collaborate live';

/** The viewer's sidebar section. */
export const LIVE_COLLABORATION_SECTION_LABEL = 'Collaborating with you';

/** The viewer's header badge, where it said "View only". */
export const LIVE_COLLABORATION_VIEWING_LABEL = 'Viewing live';

/**
 * The notice when the invite email's Join found no listed share in time:
 * another account is logged in, the person is logged out, or the list
 * couldn't be read.
 */
export const LIVE_COLLABORATION_JOIN_NOT_FOUND =
  "Couldn't open that invitation here. Check that you're logged in with the address it was sent to, then select Join again.";
