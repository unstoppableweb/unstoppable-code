import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import { isValidId } from '../identifiers';

export type WorktreeBranchGroupingOverride = 'group' | 'ungroup';

export interface WorktreeMetadataPatch {
  label?: string | null;
  hidden?: boolean;
  pinned?: boolean;
  branchGroupingOverride?: WorktreeBranchGroupingOverride | null;
  trackedBaseBranch?: string | null;
  trackedRepoBaseBranches?: Readonly<Record<string, string | null>>;
}

export interface WorktreeMetadataRow {
  label?: string;
  labelSource?: 'generated' | 'manual';
  labelProvisional?: true;
  hidden?: boolean;
  pinned?: boolean;
  branchGroupingOverride?: WorktreeBranchGroupingOverride;
  branchGroupingParentWorktreeId?: string;
  trackedBaseBranch?: string | null;
  trackedRepoBaseBranches?: Record<string, string>;
}

const WORKTREE_METADATA_PATCH_FIELDS: ReadonlySet<string> = new Set(
  Object.keys({
    label: true,
    hidden: true,
    pinned: true,
    branchGroupingOverride: true,
    trackedBaseBranch: true,
    trackedRepoBaseBranches: true,
  } satisfies Record<keyof WorktreeMetadataPatch, true>),
);

export type WorktreeUpdateRefusal =
  | 'read-only-scope'
  | 'invalid-patch'
  | 'not-found'
  | 'worktrees-unavailable';

export class WorktreeUpdateRefusedError extends Error {
  constructor(
    readonly reason: WorktreeUpdateRefusal,
    message: string,
  ) {
    super(message);
  }
}

function refuse(reason: WorktreeUpdateRefusal, message: string): never {
  throw new WorktreeUpdateRefusedError(reason, message);
}

function requireBaseBranch(value: unknown): string | null {
  if (value === null) return null;
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) refuse('invalid-patch', 'baseBranch is required.');
  return trimmed;
}

function refuseUnknownPatchFields(entries: Record<string, unknown>): void {
  if (
    Object.keys(entries).some((key) => !WORKTREE_METADATA_PATCH_FIELDS.has(key))
  )
    refuse('invalid-patch', 'Unknown worktree patch field');
}

export function admitWorktreeMetadataPatch(
  patch: WorktreeMetadataPatch,
): WorktreeMetadataPatch {
  const entries: Record<string, unknown> = { ...patch };
  refuseUnknownPatchFields(entries);
  const admitted: WorktreeMetadataPatch = {};
  if ('label' in entries) {
    const label = entries.label;
    if (label !== null && typeof label !== 'string') {
      refuse('invalid-patch', 'Invalid worktree label');
    }
    admitted.label = label;
  }
  if ('hidden' in entries) {
    if (typeof entries.hidden !== 'boolean') {
      refuse('invalid-patch', 'Invalid worktree hidden state');
    }
    admitted.hidden = entries.hidden;
  }
  if ('pinned' in entries) {
    if (typeof entries.pinned !== 'boolean') {
      refuse('invalid-patch', 'Invalid worktree pinned state');
    }
    admitted.pinned = entries.pinned;
  }
  if ('branchGroupingOverride' in entries) {
    const override = entries.branchGroupingOverride;
    if (override !== null && override !== 'group' && override !== 'ungroup') {
      refuse('invalid-patch', 'Invalid worktree branch grouping override');
    }
    admitted.branchGroupingOverride = override;
  }
  if ('trackedBaseBranch' in entries) {
    admitted.trackedBaseBranch = requireBaseBranch(entries.trackedBaseBranch);
  }
  if ('trackedRepoBaseBranches' in entries) {
    const bases = entries.trackedRepoBaseBranches;
    if (typeof bases !== 'object' || bases === null || Array.isArray(bases)) {
      refuse('invalid-patch', 'Invalid per-repository base branches');
    }
    const admittedBases: Record<string, string | null> = {};
    for (const [repoId, base] of Object.entries(bases)) {
      if (repoId !== WORKSPACE_ROOT_REPO_ID && !isValidId(repoId))
        refuse(
          'invalid-patch',
          'Invalid repoId: must be lowercase alphanumeric with hyphens',
        );
      admittedBases[repoId] = requireBaseBranch(base);
    }
    admitted.trackedRepoBaseBranches = admittedBases;
  }
  if (Object.keys(admitted).length === 0) {
    refuse('invalid-patch', 'A worktree update needs at least one field');
  }
  return admitted;
}

export function applyWorktreeMetadataPatch<Row extends WorktreeMetadataRow>(
  worktree: Row,
  patch: WorktreeMetadataPatch,
): Row {
  const row: Row = { ...worktree };
  const next: WorktreeMetadataRow = row;
  let changed = false;

  if (patch.label !== undefined) {
    const label = patch.label?.trim() ?? '';
    const hadLabel = next.label !== undefined;
    if (!label) {
      if (hadLabel) {
        delete next.label;
        changed = true;
      }
    } else if (next.label !== label) {
      next.label = label;
      changed = true;
    }
    if (label) {
      if (next.labelSource !== undefined || next.labelProvisional) {
        delete next.labelSource;
        delete next.labelProvisional;
        changed = true;
      }
    } else if (hadLabel || next.labelSource === 'generated') {
      if (next.labelSource !== 'manual') {
        next.labelSource = 'manual';
        changed = true;
      }
      if (next.labelProvisional) {
        delete next.labelProvisional;
        changed = true;
      }
    }
  }
  if (patch.hidden === true && next.hidden !== true) {
    next.hidden = true;
    changed = true;
  } else if (patch.hidden === false && next.hidden !== undefined) {
    delete next.hidden;
    changed = true;
  }
  if (patch.pinned === true && next.pinned !== true) {
    next.pinned = true;
    changed = true;
  } else if (patch.pinned === false && next.pinned === true) {
    delete next.pinned;
    changed = true;
  }
  if (patch.branchGroupingOverride === null) {
    if (next.branchGroupingOverride !== undefined) {
      delete next.branchGroupingOverride;
      changed = true;
    }
  } else if (
    patch.branchGroupingOverride !== undefined &&
    next.branchGroupingOverride !== patch.branchGroupingOverride
  ) {
    next.branchGroupingOverride = patch.branchGroupingOverride;
    changed = true;
  }

  const retargetsBase =
    patch.trackedBaseBranch !== undefined ||
    patch.trackedRepoBaseBranches !== undefined;
  if (patch.trackedBaseBranch !== undefined) {
    if (next.trackedBaseBranch !== patch.trackedBaseBranch) {
      next.trackedBaseBranch = patch.trackedBaseBranch;
      changed = true;
    }
  }
  if (patch.trackedRepoBaseBranches !== undefined) {
    const bases: Record<string, string> = {
      ...next.trackedRepoBaseBranches,
    };
    for (const [repoId, base] of Object.entries(
      patch.trackedRepoBaseBranches,
    )) {
      if (base === null) {
        if (repoId in bases) {
          delete bases[repoId];
          changed = true;
        }
      } else if (bases[repoId] !== base) {
        bases[repoId] = base;
        changed = true;
      }
    }
    if (Object.keys(bases).length > 0) {
      next.trackedRepoBaseBranches = bases;
    } else if (next.trackedRepoBaseBranches !== undefined) {
      delete next.trackedRepoBaseBranches;
      changed = true;
    }
  }
  if (retargetsBase && next.branchGroupingParentWorktreeId !== undefined) {
    delete next.branchGroupingParentWorktreeId;
    changed = true;
  }

  return changed ? row : worktree;
}

export function moveVisibleWorktree<
  Row extends { uuid: string; hidden?: boolean },
>(
  worktrees: Row[],
  activeWorktreeId: string,
  overWorktreeId: string,
): { found: boolean; worktrees: Row[] } {
  const visible = worktrees.filter((worktree) => !worktree.hidden);
  const oldIndex = visible.findIndex(
    (worktree) => worktree.uuid === activeWorktreeId,
  );
  const newIndex = visible.findIndex(
    (worktree) => worktree.uuid === overWorktreeId,
  );
  if (oldIndex < 0 || newIndex < 0) return { found: false, worktrees };
  if (oldIndex === newIndex) return { found: true, worktrees };
  const reordered = visible.slice();
  const [moved] = reordered.splice(oldIndex, 1);
  if (!moved) return { found: true, worktrees };
  reordered.splice(newIndex, 0, moved);
  let visibleIndex = 0;
  return {
    found: true,
    worktrees: worktrees.map((worktree) => {
      if (worktree.hidden) return worktree;
      const replacement = reordered[visibleIndex];
      visibleIndex += 1;
      return replacement ?? worktree;
    }),
  };
}

export function reorderWorktreesById<Row extends { uuid: string }>(
  worktrees: Row[],
  worktreeOrder: readonly string[] | undefined,
): Row[] {
  if (!worktreeOrder || worktreeOrder.length === 0) return worktrees;
  const byId = new Map(worktrees.map((worktree) => [worktree.uuid, worktree]));
  const ordered: Row[] = [];
  const added = new Set<string>();
  for (const id of worktreeOrder) {
    const worktree = byId.get(id);
    if (!worktree || added.has(id)) continue;
    ordered.push(worktree);
    added.add(id);
  }
  for (const worktree of worktrees)
    if (!added.has(worktree.uuid)) ordered.push(worktree);
  return ordered.every((worktree, index) => worktree === worktrees[index])
    ? worktrees
    : ordered;
}
