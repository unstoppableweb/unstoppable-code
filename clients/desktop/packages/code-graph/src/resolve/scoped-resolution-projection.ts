import {
  MAX_AFFECTED_SOURCE_FILES,
  type ResolutionClosureResult,
} from './resolution-dependency-index';

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export interface ResolutionRepositoryProjectionPlan {
  repoId: string;
  closure: ResolutionClosureResult;
  repositoryFileIds?: readonly string[];
  retiredDependencySourceFileIds?: readonly string[];
  retiredTestLinkSourceFileIds?: readonly string[];
  forceWholeBuildFullReset?: boolean;
}

export interface SharedResolutionProjectionResetScope {
  resetSourceFileIds?: readonly string[];
  requiresWholeBuildFullReset: boolean;
  reason: 'incremental-union' | 'whole-build-full' | 'unlocalizable-repository';
}

export interface SqliteResolutionProjectionOptions {
  resetSourceFileIds?: readonly string[];
}

export function createSharedResolutionProjectionResetScope(
  plans: readonly ResolutionRepositoryProjectionPlan[],
): SharedResolutionProjectionResetScope {
  if (plans.some((plan) => plan.forceWholeBuildFullReset === true)) {
    return {
      requiresWholeBuildFullReset: true,
      reason: 'whole-build-full',
    };
  }

  const resetSourceFileIds = new Set<string>();
  const addSourceIds = (sourceFileIds: readonly string[]): boolean => {
    for (const sourceFileId of sourceFileIds) {
      resetSourceFileIds.add(sourceFileId);
      if (resetSourceFileIds.size > MAX_AFFECTED_SOURCE_FILES) return false;
    }
    return true;
  };
  for (const plan of plans) {
    if (plan.closure.mode === 'incremental') {
      if (!addSourceIds(plan.closure.resetSourceFileIds)) {
        return {
          requiresWholeBuildFullReset: true,
          reason: 'unlocalizable-repository',
        };
      }
      continue;
    }
    const repositoryFileIds = plan.repositoryFileIds;
    const retiredDependencySourceFileIds = plan.retiredDependencySourceFileIds;
    const retiredTestLinkSourceFileIds = plan.retiredTestLinkSourceFileIds;
    if (
      repositoryFileIds === undefined ||
      retiredDependencySourceFileIds === undefined ||
      retiredTestLinkSourceFileIds === undefined
    ) {
      return {
        requiresWholeBuildFullReset: true,
        reason: 'unlocalizable-repository',
      };
    }
    if (
      !addSourceIds(repositoryFileIds) ||
      !addSourceIds(retiredDependencySourceFileIds) ||
      !addSourceIds(retiredTestLinkSourceFileIds)
    ) {
      return {
        requiresWholeBuildFullReset: true,
        reason: 'unlocalizable-repository',
      };
    }
  }

  const uniqueIds = Array.from(resetSourceFileIds).sort(compareText);
  return {
    resetSourceFileIds: uniqueIds,
    requiresWholeBuildFullReset: false,
    reason: 'incremental-union',
  };
}

export function resolutionProjectionConstructorOptions(
  scope: SharedResolutionProjectionResetScope,
): SqliteResolutionProjectionOptions {
  if (
    scope.requiresWholeBuildFullReset ||
    scope.resetSourceFileIds === undefined
  ) {
    return {};
  }
  return { resetSourceFileIds: scope.resetSourceFileIds };
}
