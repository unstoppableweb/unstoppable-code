import { isSavedReferenceOfWorktreeRow } from '@canopy/desktop-shared/lib/worktree-saved-references';
import type {
  LastActiveContext,
  SidebarItem,
} from '@canopy/desktop-shared/types';

export interface StartupResumePreferences {
  lastActiveContext: LastActiveContext | null;
  lastSelectedWorktreeProjectId: string;
  lastSelectedWorktreeId: string;
}

export type StartupResumeTarget =
  | { kind: 'worktree'; projectId: string; worktreeId: string }
  | { kind: 'cowork'; workspaceId: string; workEntryId?: string };

export function resolveStartupResumeTarget(
  preferences: StartupResumePreferences,
  projects: SidebarItem[],
): StartupResumeTarget | null {
  const ctx = preferences.lastActiveContext;
  if (ctx?.kind === 'cowork') {
    const coworkExists = projects.some(
      (candidate) =>
        candidate.id === ctx.workspaceId && candidate.type === 'cowork',
    );
    return coworkExists
      ? {
          kind: 'cowork',
          workspaceId: ctx.workspaceId,
          ...(ctx.workEntryId !== undefined
            ? { workEntryId: ctx.workEntryId }
            : {}),
        }
      : null;
  }

  let projectId: string;
  let worktreeId: string;
  if (ctx?.kind === 'worktree') {
    projectId = ctx.workspaceId;
    worktreeId = ctx.worktreeId;
  } else {
    projectId = preferences.lastSelectedWorktreeProjectId;
    worktreeId = preferences.lastSelectedWorktreeId;
  }

  if (!projectId || !worktreeId) {
    return null;
  }

  const project = projects.find((candidate) => candidate.id === projectId);
  const worktree =
    project !== undefined && project.type !== 'cowork'
      ? project.worktrees.find((row) =>
          isSavedReferenceOfWorktreeRow(row, worktreeId),
        )
      : undefined;

  return worktree
    ? { kind: 'worktree', projectId, worktreeId: worktree.uuid }
    : null;
}
