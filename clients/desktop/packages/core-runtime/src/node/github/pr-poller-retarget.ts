import type {
  PrPollerAdvancePorts,
  PrPollerDependentBaseBranchUpdate,
} from './pr-poller-advance';
import { assertStands, type PrPollerGuard } from './pr-poller-guard';
import type { PrReadIdentity } from './pr-poller-refresh';
import type {
  MergedBaseRetarget,
  MergedBaseRetargetUpdate,
} from './pr-poller-records';

export interface PrPollerRetargetProject {
  readonly id: string;
  readonly repositories: readonly {
    readonly repoId: string | null;
    readonly repoPath: string;
  }[];
}

export interface PrPollerRetargetPorts {
  listProjects(): Promise<{
    readonly projects: readonly PrPollerRetargetProject[];
    readonly failures: readonly unknown[];
  }>;
  repositoryFullName(repoPath: string): Promise<string | null>;
  defaultBranch(repoPath: string): Promise<string | null>;
  retargetProject(
    projectId: string,
    retarget: MergedBaseRetarget,
    stands: PrPollerGuard,
  ): Promise<readonly MergedBaseRetargetUpdate[]>;
  refreshBaseRefs(repoPaths: readonly string[]): void;
}

type Merged = Parameters<
  PrPollerAdvancePorts<PrReadIdentity>['retargetDependents']
>[0];

export function createPrPollerRetarget(
  ports: PrPollerRetargetPorts,
): (merged: Merged) => Promise<void> {
  return async (merged) => {
    const fullName = merged.mergedRepoFullName.trim().toLowerCase();
    const mergedBranchName = merged.mergedBranchName.trim();
    const mergedIntoBranchName = merged.mergedIntoBranchName.trim();
    if (
      !fullName ||
      !mergedBranchName ||
      !mergedIntoBranchName ||
      mergedBranchName === mergedIntoBranchName
    )
      return;

    const { projects, failures: unreadable } = await ports.listProjects();
    const failures = [...unreadable];
    const matches = new Map<string, Promise<boolean>>();
    const isCandidate = (repoPath: string): Promise<boolean> => {
      const known = matches.get(repoPath);
      if (known) return known;
      const match = (async (): Promise<boolean> =>
        (await ports.repositoryFullName(repoPath))?.toLowerCase() ===
          fullName &&
        (await ports.defaultBranch(repoPath)) !== mergedBranchName)();
      matches.set(repoPath, match);
      return match;
    };

    const changedPaths = new Set<string>();
    for (const project of projects) {
      assertStands(merged.stands);
      try {
        const candidates: PrPollerRetargetProject['repositories'][number][] =
          [];
        for (const repository of project.repositories)
          if (await isCandidate(repository.repoPath))
            candidates.push(repository);
        if (candidates.length === 0) continue;
        const updates = await ports.retargetProject(
          project.id,
          {
            repoIds: candidates.map(({ repoId }) => repoId),
            mergedBranchName,
            mergedIntoBranchName,
            ...(project.id === merged.mergedWorkspaceId && {
              mergedWorktreeId: merged.mergedWorktreeId,
            }),
          },
          merged.stands,
        );
        for (const update of updates) {
          const committed: PrPollerDependentBaseBranchUpdate = {
            projectId: project.id,
            ...update,
          };
          merged.committed(committed);
        }
        for (const { repoId, repoPath } of candidates)
          if (updates.some((update) => (update.repoId ?? null) === repoId))
            changedPaths.add(repoPath);
      } catch (error) {
        failures.push(error);
      }
    }
    if (changedPaths.size > 0) ports.refreshBaseRefs([...changedPaths]);
    assertStands(merged.stands);
    if (failures.length > 0)
      throw new Error(
        `Some projects could not be checked for worktrees based on the merged branch: ${failures
          .map((failure) =>
            failure instanceof Error ? failure.message : 'unknown error',
          )
          .join(' ')}`,
      );
  };
}
