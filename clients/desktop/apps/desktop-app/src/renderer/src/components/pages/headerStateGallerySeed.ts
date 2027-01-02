import { useLayoutEffect, useState } from 'react';
import type { ArchivedChatSummary } from '@canopy/desktop-shared/types';
import type { WorktreePrStatus } from '@canopy/desktop-shared/types/github';
import { useChatStore } from '@/stores/chatStore';
import { useGitHubStore } from '@/stores/githubStore';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  buildDemoProject,
  HEADER_GALLERY_STATES,
  HEADER_STATE_GALLERY_PROJECT_ID,
  type HeaderGalleryState,
} from './headerStateGalleryData';

function galleryKey(state: HeaderGalleryState): string {
  return `${HEADER_STATE_GALLERY_PROJECT_ID}/${state.id}`;
}

export function useSeededHeaderGalleryState(): boolean {
  const [ready, setReady] = useState(false);

  useLayoutEffect(() => {
    const alreadyHidden = useProjectsStore
      .getState()
      .hiddenWorkspaceIds.includes(HEADER_STATE_GALLERY_PROJECT_ID);
    const states = HEADER_GALLERY_STATES;

    const uncommittedChanges: Record<string, boolean> = {};
    const hasUnpushedCommits: Record<string, boolean> = {};
    const hasRemoteTracking: Record<string, boolean> = {};
    const hasOriginRemote: Record<string, boolean> = {};
    const hasBranchBeenPushed: Record<string, boolean> = {};
    const baseBranches: Record<string, string> = {};
    const prStatuses: Record<string, WorktreePrStatus | null> = {};
    const archivedChats: Record<string, ArchivedChatSummary[]> = {};

    for (const state of states) {
      const key = galleryKey(state);
      const p = state.projects ?? {};
      uncommittedChanges[key] = p.uncommittedChanges ?? false;
      hasUnpushedCommits[key] = p.hasUnpushedCommits ?? false;
      hasRemoteTracking[key] = p.hasRemoteTracking ?? true;
      hasOriginRemote[key] = p.hasOriginRemote ?? true;
      hasBranchBeenPushed[key] = p.hasBranchBeenPushed ?? true;
      baseBranches[key] = 'develop';
      if (state.prStatus) prStatuses[key] = state.prStatus;

      archivedChats[key] = Array.from(
        { length: state.archivedChats ?? 0 },
        (_unused, index) => ({
          chatId: `${state.id}-archived-${index}`,
          title: `Archived chat ${index + 1}`,
          turnCount: 2,
          archivedAt: '2026-08-19T12:00:00.000Z',
          createdAt: '2026-08-18T12:00:00.000Z',
          restorable: true,
          providerType: 'claude',
          unread: false,
        }),
      );
    }

    useProjectsStore.setState((current) => ({
      projects: [...current.projects, buildDemoProject(states)],
      temporaryHiddenWorkspaceId: alreadyHidden
        ? null
        : HEADER_STATE_GALLERY_PROJECT_ID,
      hiddenWorkspaceIds: alreadyHidden
        ? current.hiddenWorkspaceIds
        : [...current.hiddenWorkspaceIds, HEADER_STATE_GALLERY_PROJECT_ID],
      uncommittedChanges: {
        ...current.uncommittedChanges,
        ...uncommittedChanges,
      },
      hasUnpushedCommits: {
        ...current.hasUnpushedCommits,
        ...hasUnpushedCommits,
      },
      hasRemoteTracking: { ...current.hasRemoteTracking, ...hasRemoteTracking },
      hasOriginRemote: { ...current.hasOriginRemote, ...hasOriginRemote },
      hasBranchBeenPushed: {
        ...current.hasBranchBeenPushed,
        ...hasBranchBeenPushed,
      },
      baseBranches: { ...current.baseBranches, ...baseBranches },
    }));

    useGitHubStore.setState((current) => ({
      prStatuses: { ...current.prStatuses, ...prStatuses },
    }));

    useChatStore.setState((current) => ({
      archivedChats: { ...current.archivedChats, ...archivedChats },
    }));

    setReady(true);

    return (): void => {
      useProjectsStore.setState((current) => ({
        projects: current.projects.filter(
          (project) => project.id !== HEADER_STATE_GALLERY_PROJECT_ID,
        ),
        temporaryHiddenWorkspaceId: null,
        hiddenWorkspaceIds: alreadyHidden
          ? current.hiddenWorkspaceIds
          : current.hiddenWorkspaceIds.filter(
              (id) => id !== HEADER_STATE_GALLERY_PROJECT_ID,
            ),
      }));
    };
  }, []);

  return ready;
}
