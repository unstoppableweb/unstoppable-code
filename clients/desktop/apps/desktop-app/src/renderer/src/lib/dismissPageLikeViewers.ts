/**
 * Close every page-like viewer overlay before navigating somewhere else
 * (CAN-2551).
 *
 * The archived-container viewer renders as a full-height overlay in the same
 * slot as the destination content. Every navigation that leaves a viewer
 * behind calls this instead of listing the stores itself, so a future overlay
 * is added in one place rather than remembered at a dozen call sites.
 */
import { leaveAppAdvisorDock } from '@/stores/appAdvisorDockCover';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';

export function dismissPageLikeViewers(): void {
  // The docked Orchestrator page covers this window's pages too: an explicit
  // navigation leaves it, even to the destination already open under it.
  leaveAppAdvisorDock();
  useArchivedContainersStore.getState().closeViewer();
}
