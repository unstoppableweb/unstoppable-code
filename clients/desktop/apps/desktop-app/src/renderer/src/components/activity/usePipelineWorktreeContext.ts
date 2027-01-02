import { useEffect, useState } from 'react';
import {
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/desktop-shared/types';
import type { PipelineRepoChoice } from './PipelineTriggerModal';

interface PipelineWorktreeContext {
  cwd?: string;
  cwdResolved: boolean;
  repoChoices: PipelineRepoChoice[];
}

export function ensureWorkspaceRootRepoChoice(
  choices: PipelineRepoChoice[],
): PipelineRepoChoice[] {
  if (choices.some((choice) => choice.repoId === WORKSPACE_ROOT_REPO_ID)) {
    return choices;
  }
  return [
    {
      repoId: WORKSPACE_ROOT_REPO_ID,
      repoName: WORKSPACE_ROOT_REPO_NAME,
    },
    ...choices,
  ];
}

export function usePipelineWorktreeContext(
  projectId: string | undefined,
  worktreeId: string | undefined,
): PipelineWorktreeContext {
  const [cwd, setCwd] = useState<string | undefined>(undefined);
  const [resolvedTask, setResolvedTask] = useState<string | null>(null);
  const taskKey =
    projectId && worktreeId ? JSON.stringify([projectId, worktreeId]) : null;
  const [repoChoices, setRepoChoices] = useState<PipelineRepoChoice[]>([]);

  useEffect(() => {
    let cancelled = false;

    async function loadCwd(): Promise<void> {
      if (!projectId || !worktreeId) {
        setCwd(undefined);
        return;
      }
      try {
        const path = await window.api.getWorktreePath({
          projectId,
          worktreeId,
        });
        if (!cancelled) setCwd(path);
      } catch {
        if (!cancelled) setCwd(undefined);
      }
      if (!cancelled) setResolvedTask(taskKey);
    }

    async function loadRepos(): Promise<void> {
      if (!projectId || !worktreeId) {
        setRepoChoices([]);
        return;
      }
      try {
        const entries = await window.api.listWorktreeRepoEntries({
          projectId,
          worktreeId,
        });
        if (!cancelled) {
          setRepoChoices(
            ensureWorkspaceRootRepoChoice(
              entries.map((entry) => ({
                repoId: entry.repoId,
                repoName: entry.repoName,
              })),
            ),
          );
        }
      } catch {
        if (!cancelled) setRepoChoices([]);
      }
    }

    void loadCwd();
    void loadRepos();
    return (): void => {
      cancelled = true;
    };
  }, [projectId, taskKey, worktreeId]);

  return {
    cwd,
    cwdResolved: taskKey === null || resolvedTask === taskKey,
    repoChoices,
  };
}
