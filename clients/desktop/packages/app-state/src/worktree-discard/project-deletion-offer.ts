import { create } from 'zustand';
import type { ProjectDeletionDiscardDescription } from '@canopy/protocol/remote-control/shell/project-deletion-discard';

export interface ProjectDeletionDiscardOffer {
  readonly workspaceId: string;
  readonly projectName: string;
  readonly message: string;
  readonly description?: ProjectDeletionDiscardDescription;
  readonly retry: (finishWithProject: readonly string[]) => void;
  readonly onOpen?: () => void;
  readonly onDeleted?: () => void;
}

const projectDeletionDiscardOffers = create<{
  readonly token: number;
  readonly offer: ProjectDeletionDiscardOffer | null;
}>()(() => ({ token: 0, offer: null }));

export function useProjectDeletionDiscardOffer(): {
  readonly token: number;
  readonly offer: ProjectDeletionDiscardOffer | null;
} {
  const token = projectDeletionDiscardOffers((state) => state.token);
  const offer = projectDeletionDiscardOffers((state) => state.offer);
  return { token, offer };
}

export function offerProjectDeletionDiscard(
  offer: ProjectDeletionDiscardOffer,
): void {
  projectDeletionDiscardOffers.setState((state) => ({
    token: state.token + 1,
    offer,
  }));
}
