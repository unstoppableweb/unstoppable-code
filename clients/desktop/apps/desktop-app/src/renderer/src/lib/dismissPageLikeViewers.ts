/**
 * Close every page-like viewer overlay before navigating somewhere else
 * (CAN-2551).
 *
 * The archived-container viewer renders as a full-height overlay in the same
 * slot as the destination content. Every navigation that leaves a viewer
 * behind calls this instead of listing the stores itself, so a future overlay
 * is added in one place rather than remembered at a dozen call sites.
 */
import { leaveMainContentCover } from '@/stores/mainContentCover';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';

export function dismissPageLikeViewers(): void {
  // The docked Orchestrator page and an open live share cover this window's
  // pages too: an explicit navigation leaves them, even to the destination
  // already open under them.
  leaveMainContentCover();
  useArchivedContainersStore.getState().closeViewer();
}
