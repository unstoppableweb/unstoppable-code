import { resolve } from 'node:path';

/*
 * Members of a multi-repo project that share one repository share one checkout
 * per worktree: Git refuses one branch in two worktrees of a repository. The
 * first member in config order owns the group, and the group's checkout sits
 * at `repos/<ownerId>`. Ownership spans every configured member, not just a
 * worktree's included ones, so an alias-only worktree still uses the owner's
 * folder name.
 */

export interface MemberCheckoutRepo {
  id: string;
  repoPath: string;
}

export interface MemberCheckout {
  /** The owner member's id: the checkout's folder name under `repos/`. */
  dirName: string;
  /** The owner member's repository path. */
  repoPath: string;
  /** Every member in the group, in config order; the owner is first. */
  memberIds: string[];
}

/** Matches the repository-path comparisons elsewhere: resolved, no case folding. */
function repositoryKey(repoPath: string): string {
  return resolve(repoPath);
}

/** One entry per distinct repository, in config order of each group's owner. */
export function memberCheckouts(
  repos: readonly MemberCheckoutRepo[],
): MemberCheckout[] {
  const groups = new Map<string, MemberCheckout>();
  for (const repo of repos) {
    const key = repositoryKey(repo.repoPath);
    const group = groups.get(key);
    if (group) group.memberIds.push(repo.id);
    else
      groups.set(key, {
        dirName: repo.id,
        repoPath: repo.repoPath,
        memberIds: [repo.id],
      });
  }
  return [...groups.values()];
}

/** The checkout folder name for a member: its owner's id, or `repoId` when unknown. */
export function memberCheckoutDirName(
  repos: readonly MemberCheckoutRepo[],
  repoId: string,
): string {
  const member = repos.find((repo) => repo.id === repoId);
  if (!member) return repoId;
  const key = repositoryKey(member.repoPath);
  return (
    repos.find((repo) => repositoryKey(repo.repoPath) === key)?.id ?? repoId
  );
}

/** The groups holding any of `repoIds`, each once, in owner config order. */
export function includedMemberCheckouts(
  repos: readonly MemberCheckoutRepo[],
  repoIds: Iterable<string>,
): MemberCheckout[] {
  const included = new Set(repoIds);
  return memberCheckouts(repos).filter((group) =>
    group.memberIds.some((id) => included.has(id)),
  );
}

/**
 * The members whose own `repos/<id>` folders teardown visits, in config order:
 * each included member, and each included group's owner. A row created
 * before grouping may hold an alias's folder; a grouped row holds the owner's.
 */
export function memberCheckoutSweep<Repo extends MemberCheckoutRepo>(
  repos: readonly Repo[],
  repoIds: Iterable<string>,
): Repo[] {
  const included = new Set(repoIds);
  const owners = new Set(
    includedMemberCheckouts(repos, included).map((group) => group.dirName),
  );
  return repos.filter((repo) => included.has(repo.id) || owners.has(repo.id));
}
