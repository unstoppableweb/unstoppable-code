import { parsePullRequestReference } from '@canopy/protocol/portable-tasks/pull-request-reference';
import type { ResolvePullRequestResponse } from '@canopy/desktop-shared/types';
import type { CorePullRequestPickerResolveResult } from '@canopy/protocol/canopy-core';
import { parseGitHubRemote } from './github-pr';

type ParsedPullRequestReference = NonNullable<
  ReturnType<typeof parsePullRequestReference>
>;

export function parsePullRequestReferenceForResolver(
  reference: string,
): ParsedPullRequestReference {
  const parsed = parsePullRequestReference(reference);
  if (!parsed) {
    throw new Error(
      `Could not parse "${reference}" as a pull request URL or number.`,
    );
  }
  return parsed;
}

export function bindPullRequestReference(
  parsed: ParsedPullRequestReference,
  remoteUrl: string | null,
): { owner: string; repo: string; number: number } {
  const remote = remoteUrl ? parseGitHubRemote(remoteUrl) : null;
  if (!remote) {
    throw new Error(
      'This repository has no GitHub origin remote, so a pull request cannot be resolved.',
    );
  }

  let owner = remote.owner;
  let repo = remote.repo;
  if (parsed.owner !== undefined && parsed.repo !== undefined) {
    if (
      parsed.owner.toLowerCase() !== remote.owner.toLowerCase() ||
      parsed.repo.toLowerCase() !== remote.repo.toLowerCase()
    ) {
      throw new Error(
        `Pull request ${parsed.owner}/${parsed.repo}#${parsed.number} does not belong to the selected repository (${remote.owner}/${remote.repo}).`,
      );
    }
    owner = parsed.owner;
    repo = parsed.repo;
  }
  return { owner, repo, number: parsed.number };
}

export function pullRequestResolution(
  pr: CorePullRequestPickerResolveResult,
  requested: { owner: string; repo: string; number: number },
): ResolvePullRequestResponse {
  const headRefName = pr.headBranch;
  const baseRefName = pr.baseBranch;
  if (!headRefName || !baseRefName) {
    throw new Error(
      `Pull request #${requested.number} did not include branch information.`,
    );
  }

  const headRepoFullName = pr.headRepository;
  const expectedFullName = `${requested.owner}/${requested.repo}`;
  if (
    headRepoFullName === null ||
    headRepoFullName.toLowerCase() !== expectedFullName.toLowerCase()
  ) {
    const forkLabel = headRepoFullName ?? 'an unavailable repository';
    throw new Error(
      `Pull request #${requested.number}'s branch lives in a fork (${forkLabel}), so it cannot be checked out from this repository.`,
    );
  }

  return {
    number: pr.number,
    title: pr.title,
    headRefName,
    baseRefName,
    url: pr.url,
  };
}
