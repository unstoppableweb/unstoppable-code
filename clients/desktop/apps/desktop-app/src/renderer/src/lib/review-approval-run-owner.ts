import { useEffect, useMemo, useState } from 'react';
import type { ReviewApprovalReadinessInput } from '@canopy/protocol/settings/github-review-approvals';
import {
  gitHubRepositoryOfPullRequestUrl,
  gitHubRepositoryOfRemoteUrl,
  reviewApprovalReadinessInput,
  reviewApprovalRunOwnerOf,
} from '@canopy/ui-app/review-approval-link';
import { useGitHubStore, worktreeKey } from '@/stores/githubStore';
import { useProjectsStore } from '@/stores/projectsStore';

export function useProjectReviewApprovalRunOwner(projectId: string): string {
  return useProjectsStore((state) =>
    reviewApprovalRunOwnerOf(
      state.projects.find((item) => item.id === projectId)?.owner
        ?.organizationId,
    ),
  );
}

type Repository = { readonly owner: string; readonly name: string };

const NO_REPOSITORIES: readonly Repository[] = [];

function gitHubRepositoriesOf(
  results: readonly PromiseSettledResult<{ remoteUrl: string | null }>[],
): readonly Repository[] {
  const seen = new Set<string>();
  return results.flatMap((result) => {
    const remoteUrl =
      result.status === 'fulfilled' ? result.value.remoteUrl : null;
    const repository =
      remoteUrl === null ? null : gitHubRepositoryOfRemoteUrl(remoteUrl);
    if (repository === null) return [];
    const id = `${repository.owner}/${repository.name}`.toLowerCase();
    if (seen.has(id)) return [];
    seen.add(id);
    return [repository];
  });
}

function useWorktreeRemoteRepositories(
  projectId: string | undefined,
  worktreeId: string | undefined,
  enabled: boolean,
): readonly Repository[] {
  const [loaded, setLoaded] = useState<{
    readonly key: string;
    readonly repositories: readonly Repository[];
  } | null>(null);
  const key =
    enabled && projectId !== undefined && worktreeId !== undefined
      ? JSON.stringify([projectId, worktreeId])
      : null;

  useEffect(() => {
    if (key === null || projectId === undefined || worktreeId === undefined) {
      return undefined;
    }
    let cancelled = false;
    void window.api
      .listWorktreeRepoEntries({ projectId, worktreeId })
      .then((entries) =>
        Promise.allSettled(
          entries.map((entry) =>
            window.api.getRemoteUrl({ repoPath: entry.repoPath }),
          ),
        ),
      )
      .then(
        (results) => {
          if (!cancelled) {
            setLoaded({ key, repositories: gitHubRepositoriesOf(results) });
          }
        },
        () => {
          if (!cancelled) setLoaded({ key, repositories: NO_REPOSITORIES });
        },
      );
    return (): void => {
      cancelled = true;
    };
  }, [key, projectId, worktreeId]);

  return loaded !== null && loaded.key === key
    ? loaded.repositories
    : NO_REPOSITORIES;
}

export function useWorktreeReviewApprovalInputs(
  projectId: string | undefined,
  worktreeId: string | undefined,
): readonly ReviewApprovalReadinessInput[] {
  const runOwner = useProjectReviewApprovalRunOwner(projectId ?? '');
  const prStatus = useGitHubStore((state) =>
    projectId === undefined || worktreeId === undefined
      ? undefined
      : state.prStatuses[worktreeKey(projectId, worktreeId)],
  );
  const fromPullRequests = useMemo((): readonly Repository[] => {
    if (projectId === undefined || !prStatus) return NO_REPOSITORIES;
    return prStatus.repos.flatMap((repo) => {
      const status = repo.status;
      if (status === null) return [];
      if (status.state !== 'open' && status.state !== 'draft') return [];
      const repository = gitHubRepositoryOfPullRequestUrl(status.prUrl);
      return repository === null ? [] : [repository];
    });
  }, [projectId, prStatus]);
  const fromRemotes = useWorktreeRemoteRepositories(
    projectId,
    worktreeId,
    fromPullRequests.length === 0 && runOwner !== 'personal',
  );
  return useMemo(() => {
    const repositories =
      fromPullRequests.length > 0 ? fromPullRequests : fromRemotes;
    return repositories.flatMap((repository) => {
      const input = reviewApprovalReadinessInput(runOwner, repository);
      return input === null ? [] : [input];
    });
  }, [fromPullRequests, fromRemotes, runOwner]);
}
