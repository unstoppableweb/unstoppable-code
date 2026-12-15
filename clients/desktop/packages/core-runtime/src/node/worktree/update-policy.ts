import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import { isValidId } from '../identifiers';

/**
 * The patch policy of `core.worktree.update` and the move arithmetic of
 * `core.worktree.reorder` (CAN-4097). The host keeps the W5 runner, revision
 * checks and the registry writer; it passes each row through these.
 */

export type WorktreeBranchGroupingOverride = 'group' | 'ungroup';

/**
 * The client-patchable worktree metadata of `core.worktree.update` (CAN-3799).
 * Each property replaces one persisted field; `null` clears it. Lifecycle,
 * activity, badges, Git and PR observations, health, discovery and paused
 * hooks are owned by other operations and cannot be patched here.
 */
export interface WorktreeMetadataPatch {
  /** Trimmed display label; `null` or a blank label clears it. */
  label?: string | null;
  hidden?: boolean;
  pinned?: boolean;
  branchGroupingOverride?: WorktreeBranchGroupingOverride | null;
  /**
   * Single-repository base branch. `null` is persisted as the clear, so a
   * stale whole-list save cannot bring the old base back. Setting it clears
   * the merge-retarget grouping parent.
   */
  trackedBaseBranch?: string | null;
  /**
   * Per-repository base branches keyed by repository id; `null` clears that
   * repository's base. Setting any clears the merge-retarget grouping parent.
   */
  trackedRepoBaseBranches?: Readonly<Record<string, string | null>>;
}

/** The persisted row fields a metadata patch reads and writes. */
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

/**
 * An admission check refused the update before anything was written. The
 * name stays `Error` so the message a renderer sees is unchanged.
 */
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

/**
 * Checks a patch from an untrusted caller and returns its normalized form.
 * Renderer data reaches the boundary unchecked, so every field is read as
 * `unknown` here.
 */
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
      // Source-backed workspaces address the workspace root through the
      // synthetic root repository id, which is not a plain slug.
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

/**
 * Applies an admitted patch with the desktop's persistence conventions:
 * absent and false flags omit their key, and the row is returned unchanged
 * (the same object) when the patch matches it, so no write happens.
 */
export function applyWorktreeMetadataPatch<Row extends WorktreeMetadataRow>(
  worktree: Row,
  patch: WorktreeMetadataPatch,
): Row {
  const row: Row = { ...worktree };
  // The copy, edited through the fields this policy owns.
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
    // Every caller of this patch is a person or an explicit agent action, so
    // automatic naming stops for this row. A label with no source is manual;
    // a cleared one records that choice. Clearing a row that never had a
    // label leaves it eligible.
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
  // A user-chosen base replaces the visual parent an automatic merge
  // retarget left behind.
  if (retargetsBase && next.branchGroupingParentWorktreeId !== undefined) {
    delete next.branchGroupingParentWorktreeId;
    changed = true;
  }

  return changed ? row : worktree;
}

/**
 * Moves one visible row onto another's position, keeping hidden rows in
 * their slots. `found` is false when either row is unknown or hidden; a move
 * onto itself, like a refused one, returns the same list.
 */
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

/**
 * A list in a caller's order: each named row, once, in the order given, then
 * every unnamed row in its stored order. An id not in the list takes no slot.
 * Returns `worktrees` itself when nothing moved.
 */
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
