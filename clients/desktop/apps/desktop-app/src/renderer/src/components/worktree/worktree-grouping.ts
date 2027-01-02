import type { WorktreeData } from '@canopy/desktop-shared/types';
import {
  resolveTrackedBaseBranchFallback,
  resolveWorktreeGroupingParentId,
} from '@canopy/desktop-shared/lib/worktree-grouping';

export { resolveTrackedBaseBranchFallback };

export interface WorktreeGroupingInput {
  worktrees: WorktreeData[];
  baseBranchByWorktreeId: Map<string, string | null | undefined>;
  defaultBranchNames: Set<string>;
  groupingEnabled: boolean;
}

export interface WorktreeGroupEntry {
  worktree: WorktreeData;
  children: WorktreeData[];
}

export interface WorktreeGroupingState {
  isChild: boolean;
  hasEligibleParent: boolean;
  parentWorktreeId: string | null;
  rootWorktreeId: string | null;
  hasStructuralChildren: boolean;
  nestedChildIds: string[];
  ancestryDepth: number;
  topMostAncestorId: string | null;
}

export interface WorktreeGroupingResult {
  entries: WorktreeGroupEntry[];
  stateByWorktreeId: Map<string, WorktreeGroupingState>;
  structuralChildIdsByWorktreeId: Map<string, string[]>;
}

export function flattenVisibleWorktreeGroupOrder(
  worktrees: WorktreeData[],
  grouping: Pick<WorktreeGroupingResult, 'entries'>,
  options?: { includeHidden?: boolean },
): WorktreeData[] {
  const flattenedVisible = grouping.entries.flatMap((entry) => [
    entry.worktree,
    ...entry.children,
  ]);
  let visibleIndex = 0;

  return worktrees.map((worktree) => {
    if (worktree.hidden && options?.includeHidden !== true) {
      return worktree;
    }
    const next = flattenedVisible[visibleIndex];
    visibleIndex += 1;
    return next ?? worktree;
  });
}

function computeDirectParents(
  input: WorktreeGroupingInput,
): Map<string, string | null> {
  const directParents = new Map<string, string | null>();
  for (const worktree of input.worktrees) {
    const baseBranch = input.baseBranchByWorktreeId.get(worktree.uuid);
    const parentWorktreeId = resolveWorktreeGroupingParentId(
      worktree,
      input.worktrees,
      baseBranch,
    );
    const usesRetainedParent =
      parentWorktreeId === worktree.branchGroupingParentWorktreeId;
    directParents.set(
      worktree.uuid,
      !usesRetainedParent &&
        baseBranch &&
        input.defaultBranchNames.has(baseBranch.trim())
        ? null
        : parentWorktreeId,
    );
  }
  return directParents;
}

export function computeWorktreeGroups(
  input: WorktreeGroupingInput,
): WorktreeGroupingResult {
  const directParents = computeDirectParents(input);

  type AncestryResolution = {
    depth: number;
    topMostId: string | null;
    hasCycle: boolean;
  };
  const rootAncestry: AncestryResolution = {
    depth: 0,
    topMostId: null,
    hasCycle: false,
  };
  const cyclicAncestry: AncestryResolution = {
    depth: 0,
    topMostId: null,
    hasCycle: true,
  };
  const ancestryCache = new Map<string, AncestryResolution>();
  const ancestryStack: string[] = [];
  const inProgress = new Map<string, number>();
  const resolveAncestry = (worktreeId: string): AncestryResolution => {
    const cached = ancestryCache.get(worktreeId);
    if (cached) {
      return cached;
    }
    const parent = directParents.get(worktreeId) ?? null;
    if (parent === null) {
      ancestryCache.set(worktreeId, rootAncestry);
      return rootAncestry;
    }

    const currentIndex = ancestryStack.length;
    ancestryStack.push(worktreeId);
    inProgress.set(worktreeId, currentIndex);

    const parentCycleIndex = inProgress.get(parent);
    let result: AncestryResolution;
    if (parentCycleIndex !== undefined) {
      for (const cyclicId of ancestryStack.slice(parentCycleIndex)) {
        ancestryCache.set(cyclicId, cyclicAncestry);
      }
      result = ancestryCache.get(worktreeId) ?? cyclicAncestry;
    } else {
      const parentAncestry = resolveAncestry(parent);
      const cachedAfterParent = ancestryCache.get(worktreeId);
      if (cachedAfterParent) {
        result = cachedAfterParent;
      } else if (parentAncestry.hasCycle) {
        result = cyclicAncestry;
      } else {
        result = {
          depth: parentAncestry.depth + 1,
          topMostId: parentAncestry.topMostId ?? parent,
          hasCycle: false,
        };
      }
    }

    inProgress.delete(worktreeId);
    ancestryStack.pop();
    ancestryCache.set(worktreeId, result);
    return result;
  };

  const groupedDecision = new Map<string, boolean>();
  for (const worktree of input.worktrees) {
    if ((directParents.get(worktree.uuid) ?? null) === null) {
      groupedDecision.set(worktree.uuid, false);
      continue;
    }
    const override = worktree.branchGroupingOverride;
    groupedDecision.set(
      worktree.uuid,
      override === 'group'
        ? true
        : override === 'ungroup'
          ? false
          : input.groupingEnabled,
    );
  }

  const structuralChildIdsByWorktreeId = new Map<string, string[]>();
  for (const worktree of input.worktrees) {
    const parentId = directParents.get(worktree.uuid) ?? null;
    if (!parentId) {
      continue;
    }
    const bucket = structuralChildIdsByWorktreeId.get(parentId);
    if (bucket) {
      bucket.push(worktree.uuid);
    } else {
      structuralChildIdsByWorktreeId.set(parentId, [worktree.uuid]);
    }
  }

  const resolveAttachmentRoot = (worktreeId: string): string | null => {
    const visited = new Set<string>([worktreeId]);
    let current = worktreeId;
    for (;;) {
      const parent = directParents.get(current) ?? null;
      const currentIsTopLevel =
        parent === null || groupedDecision.get(current) !== true;
      if (currentIsTopLevel) {
        return current === worktreeId ? null : current;
      }
      if (parent === null || visited.has(parent)) {
        return null;
      }
      visited.add(parent);
      current = parent;
    }
  };

  const rootById = new Map<string, string | null>();
  for (const worktree of input.worktrees) {
    rootById.set(worktree.uuid, resolveAttachmentRoot(worktree.uuid));
  }

  const childrenByRoot = new Map<string, WorktreeData[]>();
  for (const worktree of input.worktrees) {
    const rootId = rootById.get(worktree.uuid) ?? null;
    if (!rootId) {
      continue;
    }
    const bucket = childrenByRoot.get(rootId);
    if (bucket) {
      bucket.push(worktree);
    } else {
      childrenByRoot.set(rootId, [worktree]);
    }
  }
  childrenByRoot.forEach((bucket) => {
    bucket.sort(
      (left, right) =>
        resolveAncestry(left.uuid).depth - resolveAncestry(right.uuid).depth,
    );
  });

  const stateByWorktreeId = new Map<string, WorktreeGroupingState>();
  const entries: WorktreeGroupEntry[] = [];
  for (const worktree of input.worktrees) {
    const parentId = directParents.get(worktree.uuid) ?? null;
    const rootId = rootById.get(worktree.uuid) ?? null;
    const isChild = rootId !== null;
    const nestedChildren = childrenByRoot.get(worktree.uuid) ?? [];
    const ancestry = resolveAncestry(worktree.uuid);
    stateByWorktreeId.set(worktree.uuid, {
      isChild,
      hasEligibleParent: parentId !== null,
      parentWorktreeId: parentId,
      rootWorktreeId: rootId,
      hasStructuralChildren:
        (structuralChildIdsByWorktreeId.get(worktree.uuid)?.length ?? 0) > 0,
      nestedChildIds: nestedChildren.map((child) => child.uuid),
      ancestryDepth: ancestry.depth,
      topMostAncestorId: ancestry.topMostId,
    });
    if (isChild) {
      continue;
    }
    entries.push({ worktree, children: nestedChildren });
  }

  return { entries, stateByWorktreeId, structuralChildIdsByWorktreeId };
}
