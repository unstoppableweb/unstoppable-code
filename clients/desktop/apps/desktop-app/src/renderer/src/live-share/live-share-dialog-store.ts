import { create } from 'zustand';
import type { LiveShareEntryRef } from '@canopy/protocol/live-share';
import { useProjectsStore } from '@/stores/projectsStore';

/**
 * Which entry's Share dialog is open (CAN-10120). The sidebar row menu and
 * the worktree header open it; the dialog itself runs on main's owner
 * service through `window.api.liveShare`.
 */
interface LiveShareDialogState {
  readonly target: LiveShareEntryRef | null;
  /** Bumped when who is watching changed, so an open dialog reloads. */
  readonly presenceRevision: number;
}

export const useLiveShareDialogStore = create<LiveShareDialogState>(() => ({
  target: null,
  presenceRevision: 0,
}));

/** The entry a workspace and worktree (or Cowork work entry) name. */
export function liveShareEntryFor(
  workspaceId: string,
  worktreeId: string,
): LiveShareEntryRef | null {
  const project = useProjectsStore
    .getState()
    .projects.find((item) => item.id === workspaceId);
  if (!project) return null;
  if (project.type === 'cowork')
    return {
      kind: 'coworkEntry',
      projectId: workspaceId,
      entryId: worktreeId,
      title: project.name,
    };
  const worktree = project.worktrees.find((item) => item.uuid === worktreeId);
  return {
    kind: 'worktree',
    projectId: workspaceId,
    entryId: worktreeId,
    title: worktree?.displayName || project.name,
  };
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
