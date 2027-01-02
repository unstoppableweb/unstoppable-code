import { leaveMainContentCover } from '@/stores/mainContentCover';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';

export function dismissPageLikeViewers(): void {
  leaveMainContentCover();
  useArchivedContainersStore.getState().closeViewer();
}
