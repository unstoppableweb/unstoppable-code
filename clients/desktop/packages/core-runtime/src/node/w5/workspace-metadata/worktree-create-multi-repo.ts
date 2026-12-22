/*
 * A multi-repository worktree create's admission reads on the daemon
 * (CAN-10304 C1b): phase A's Git checks (daemon-multi-repo-create.ts) bound
 * to the recorded hosts, each run in the repository its probe names, as the
 * call's caller. None is an effect; every refusal is typed, so a keyed
 * attempt frees its key.
 */
import { randomUUID } from 'node:crypto';
import type { CanopyHandlerContext } from '../../../runtime/types';
import { isValidId } from '../../identifiers';
import type { RecordedWorkerGitHosts } from '../../git/recorded-worker-git-hosts';
import {
  WorktreeCreationRefusedError,
  type WorktreeCreateBase,
  type WorktreeCreateTarget,
} from '../../worktree/create-orchestration';
import type {
  MultiRepoPhaseAGit,
  MultiRepoProbe,
} from '../../worktree/daemon-multi-repo-create';

/** The longest id the daemon's scope reader serves. */
const MAX_SERVED_ID_LENGTH = 512;

/**
 * Whether the daemon's scope reader serves every configured member id. It
 * refuses a project with any id it can't serve, selected or not, so the
 * create's owner fence would fail untyped for it; admission refuses such a
 * project first (CAN-10484's rule for repair, applied to create).
 */
export function servesEveryMemberId(
  configured: readonly { readonly id: string }[],
): boolean {
  return configured.every(
    (repo) => isValidId(repo.id) && repo.id.length <= MAX_SERVED_ID_LENGTH,
  );
}

export interface DaemonMultiRepoPhaseADeps {
  readonly workspaceId: string;
  readonly context: CanopyHandlerContext;
  readonly git: Pick<
    RecordedWorkerGitHosts,
    | 'isBranchNameAvailable'
    | 'isValidBranchName'
    | 'existingBranchFacts'
    | 'resolveBase'
  >;
  /** D9: a base the daemon doesn't resolve (a commit ID, a `refs/` name, a tag). */
  refuseBaseUnserved(): never;
}

/** Every probe settles before the answer, so no Git process outlives a refusal. */
async function settleAll<T>(work: readonly Promise<T>[]): Promise<T[]> {
  const values: T[] = [];
  for (const result of await Promise.allSettled(work)) {
    if (result.status === 'rejected') throw result.reason;
    values.push(result.value);
  }
  return values;
}

export function daemonMultiRepoPhaseAGit(
  deps: DaemonMultiRepoPhaseADeps,
): MultiRepoPhaseAGit {
  const { workspaceId, context, git } = deps;
  // Admission names no worktree yet: the probe's repository comes from the
  // project's records, by its member id.
  const scopeOf = (probe: MultiRepoProbe): WorktreeCreateTarget => ({
    workspaceId,
    worktreeId: randomUUID(),
    repoId: probe.repoId,
  });
  const available = (probe: MultiRepoProbe, branch: string): Promise<boolean> =>
    git.isBranchNameAvailable(scopeOf(probe), branch, context);
  return {
    assertCreatable: async (probes, branch) => {
      // Validity first, as the single-repo admission and the desktop's
      // ensureBranchCanBeCreated: a malformed name is invalid, never taken.
      // Once, in the first probe's repository: `git check-ref-format
      // --branch` doesn't depend on the repository it runs in.
      const [first] = probes;
      if (
        first !== undefined &&
        !(await git.isValidBranchName(scopeOf(first), branch, context))
      )
        throw new WorktreeCreationRefusedError(
          'invalid-branch-name',
          `Invalid branch name: "${branch}"`,
        );
      const free = await settleAll(
        probes.map((probe) => available(probe, branch)),
      );
      if (!free.every(Boolean))
        throw new WorktreeCreationRefusedError(
          'branch-reserved',
          `Branch name "${branch}" is already in use`,
        );
    },
    assertExistingUsable: async (probes, branch) => {
      const facts = await settleAll(
        probes.map((probe) =>
          git.existingBranchFacts(scopeOf(probe), branch, context),
        ),
      );
      // As the desktop's ensureExistingBranchIsUsable: missing first.
      if (!facts.some((fact) => fact.local || fact.remote))
        throw new WorktreeCreationRefusedError(
          'branch-not-found',
          facts.every((fact) => fact.originRefreshed)
            ? `Branch "${branch}" was not found`
            : `Branch "${branch}" was not found, and origin could not be refreshed`,
        );
      // Path-free: the wire never names the other checkout (heron E3).
      if (facts.some((fact) => fact.checkedOutAt !== undefined))
        throw new WorktreeCreationRefusedError(
          'branch-checked-out',
          `Branch "${branch}" is already checked out in another worktree`,
        );
    },
    resolveBase: async (probe, baseBranch): Promise<WorktreeCreateBase> => {
      const resolved = await git.resolveBase(
        scopeOf(probe),
        baseBranch,
        context,
      );
      if (resolved === 'origin-missing')
        throw new WorktreeCreationRefusedError(
          'base-not-found',
          `Base branch "${baseBranch}" was not found`,
        );
      if (resolved === 'unsupported') return deps.refuseBaseUnserved();
      return resolved;
    },
    isNameAvailable: (probe, branch) => available(probe, branch),
  };
}
