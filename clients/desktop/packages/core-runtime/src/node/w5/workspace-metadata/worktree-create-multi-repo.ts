import { randomUUID } from 'node:crypto';
import type { CanopyHandlerContext } from '../../../runtime/types';
import { isValidId } from '../../identifiers';
import type { RecordedWorkerGitHosts } from '../../git/recorded-worker-git-hosts';
import {
  assertExistingBranchUsable,
  WorktreeCreationRefusedError,
  type WorktreeCreateBase,
  type WorktreeCreateTarget,
} from '../../worktree/create-orchestration';
import type {
  MultiRepoPhaseAGit,
  MultiRepoProbe,
} from '../../worktree/daemon-multi-repo-create';

const MAX_SERVED_ID_LENGTH = 512;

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
  refuseBaseUnserved(): never;
}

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
  const scopeOf = (probe: MultiRepoProbe): WorktreeCreateTarget => ({
    workspaceId,
    worktreeId: randomUUID(),
    repoId: probe.repoId,
  });
  const available = (probe: MultiRepoProbe, branch: string): Promise<boolean> =>
    git.isBranchNameAvailable(scopeOf(probe), branch, context);
  return {
    assertCreatable: async (probes, branch) => {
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
      const names = new Map(probes.map((probe) => [probe.repoId, probe.name]));
      return assertExistingBranchUsable(
        new Map(probes.map((probe, index) => [probe.repoId, facts[index]])),
        branch,
        (repoId) => names.get(repoId) ?? repoId,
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
