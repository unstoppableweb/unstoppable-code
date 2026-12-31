import { create } from 'zustand';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isWebCoreScope } from '@/lib/chat-authority';
import type { LiveShareEntryRef } from '@canopy/protocol/live-share';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  currentLiveShareRowTitle,
  liveShareEntryRef,
} from './live-share-entry-titles';

interface LiveShareDialogState {
  readonly target: LiveShareEntryRef | null;
  readonly presenceRevision: number;
}

export const useLiveShareDialogStore = create<LiveShareDialogState>(() => ({
  target: null,
  presenceRevision: 0,
}));

export function liveShareProjectEligible(workspaceId: string): boolean {
  return (
    !isWebCoreScope(workspaceId) &&
    !isPairedComputerId(workspaceId) &&
    !isBotProjectId(workspaceId)
  );
}

export function liveShareEntryFor(
  workspaceId: string,
  worktreeId: string,
): LiveShareEntryRef | null {
  if (!liveShareProjectEligible(workspaceId)) return null;
  const project = useProjectsStore
    .getState()
    .projects.find((item) => item.id === workspaceId);
  if (!project) return null;
  return liveShareEntryRef(
    project,
    worktreeId,
    currentLiveShareRowTitle(workspaceId, worktreeId),
  );
}

export function openLiveShareDialog(
  workspaceId: string,
  worktreeId: string,
): void {
  const target = liveShareEntryFor(workspaceId, worktreeId);
  if (target) useLiveShareDialogStore.setState({ target });
}

export function closeLiveShareDialog(): void {
  useLiveShareDialogStore.setState({ target: null });
}

export function noteLiveSharePresenceChanged(): void {
  useLiveShareDialogStore.setState((state) => ({
    presenceRevision: state.presenceRevision + 1,
  }));
}
