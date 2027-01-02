import { useCallback, useMemo } from 'react';
import type { ScriptActionsAddReceipt } from '@canopy/protocol/script-actions';
import {
  SINGLE_REPO_USAGE_REPO_ID,
  WORKSPACE_ROOT_REPO_ID,
  type SidebarItem,
} from '@canopy/desktop-shared/types';
import {
  scriptActionsReviewWorktree,
  type ReservedScriptShortcut,
} from '@canopy/ui-app/script-actions';
import { rendererShortcutPlatform } from '@/lib/globalFocusShortcut';
import { useGlobalFocusShortcutStore } from '@/stores/globalFocusShortcutStore';
import { useProjectsStore } from '@/stores/projectsStore';

export function desktopRepositoryName(
  projects: readonly SidebarItem[],
  projectId: string,
  repoId: string,
): string | undefined {
  const project = projects.find((entry) => entry.id === projectId);
  if (project === undefined || project.type === 'cowork') return undefined;
  if (project.type === 'single-repo')
    return repoId === SINGLE_REPO_USAGE_REPO_ID ? project.name : undefined;
  if (repoId === WORKSPACE_ROOT_REPO_ID) return project.name;
  return project.repos.find((repo) => repo.id === repoId)?.name;
}

export function scriptActionsReceiptTargetName(
  projects: readonly SidebarItem[],
  receipt: Pick<ScriptActionsAddReceipt, 'projectId' | 'repoIds'>,
): string | null {
  const [onlyRepo, ...others] = receipt.repoIds;
  if (onlyRepo !== undefined && others.length === 0) {
    const repo = desktopRepositoryName(projects, receipt.projectId, onlyRepo);
    if (repo !== undefined) return repo;
  }
  return projects.find((entry) => entry.id === receipt.projectId)?.name ?? null;
}

export function scriptActionsReviewWorktreeId(
  projects: readonly SidebarItem[],
  selected: { readonly projectId: string; readonly worktreeId: string } | null,
  receipt: Pick<ScriptActionsAddReceipt, 'projectId' | 'worktreeId'>,
): string | null {
  const project = projects.find((entry) => entry.id === receipt.projectId);
  return scriptActionsReviewWorktree(
    receipt.worktreeId,
    selected !== null && selected.projectId === receipt.projectId
      ? selected.worktreeId
      : null,
    project === undefined || project.type === 'cowork'
      ? []
      : project.worktrees
          .filter(
            (worktree) =>
              worktree.hidden !== true &&
              worktree.setupPhase !== 'git-pending' &&
              worktree.healthIssue === undefined,
          )
          .map((worktree) => ({
            id: worktree.uuid,
            lastActiveAt: worktree.lastTouchedAt ?? worktree.createdAt,
          })),
  );
}

export interface DesktopScriptActionsReviewProps {
  readonly shortcutPlatform: ReturnType<typeof rendererShortcutPlatform>;
  readonly reservedShortcuts: readonly ReservedScriptShortcut[];
  readonly resolveRepositoryName: (
    projectId: string,
    repoId: string,
  ) => string | undefined;
}

export function useDesktopScriptActionsReviewProps(): DesktopScriptActionsReviewProps {
  const focusShortcut = useGlobalFocusShortcutStore((state) => state.status);
  const shortcutPlatform =
    focusShortcut?.platform ?? rendererShortcutPlatform();
  const reservedShortcuts = useMemo<readonly ReservedScriptShortcut[]>(
    () =>
      focusShortcut?.enabled
        ? [{ accelerator: focusShortcut.accelerator, title: 'Focus app' }]
        : [],
    [focusShortcut?.accelerator, focusShortcut?.enabled],
  );
  const resolveRepositoryName = useCallback(
    (projectId: string, repoId: string): string | undefined =>
      desktopRepositoryName(
        useProjectsStore.getState().projects,
        projectId,
        repoId,
      ),
    [],
  );
  return { shortcutPlatform, reservedShortcuts, resolveRepositoryName };
}
