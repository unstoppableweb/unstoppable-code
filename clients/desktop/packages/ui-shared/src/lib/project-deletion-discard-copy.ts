import type { WorktreeDiscardDescription } from '@canopy/protocol/remote-control/shell/worktree-discard';
import {
  WORKTREE_DISCARD_DISCONNECTED_WARNING,
  worktreeDiscardCopy,
  worktreeDiscardOnlyCopyWarning,
  worktreeDiscardRefusalCopy,
  type WorktreeDiscardPathRow,
} from './worktree-discard-copy';

export const PROJECT_DELETION_ARCHIVES =
  'Everything archived or recently deleted in this project is permanently deleted too, with its chats and files.';

export function projectDeletionWarning(type: string | undefined): string {
  if (type === 'cowork')
    return `This deletes the project, with its tasks and chats. If the desktop app keeps the project's folder, it's deleted too, with the files in it. ${PROJECT_DELETION_ARCHIVES} This can't be undone.`;
  const repositories =
    type === 'multi-repo'
      ? "Other repositories stay on disk, including one the desktop app made for the project, unless they're in the project's data folder or a temporary copy."
      : "If the desktop app keeps the repository in its own folder, it's deleted too, with any commits you haven't pushed.";
  return `This deletes the project and all its worktrees, with their chats, uncommitted changes and any repositories cloned into them. ${PROJECT_DELETION_ARCHIVES} ${repositories} This can't be undone.`;
}

export type ProjectDeletionDiscardItemProgress =
  | 'pending'
  | 'discarding'
  | 'discarded'
  | 'skipped'
  | 'stopped';

export interface ProjectDeletionDiscardItemCopy {
  readonly name: string;
  readonly status: string | null;
  readonly paths: readonly WorktreeDiscardPathRow[];
  readonly emptyNote: string | null;
}

export interface ProjectDeletionDiscardCopy {
  readonly confirmLabel: string;
  readonly discardItemLabel: string | null;
  readonly lead: string;
  readonly items: readonly ProjectDeletionDiscardItemCopy[];
  readonly onlyCopyWarning: string | null;
  readonly alsoDeleted: string | null;
  readonly interruptedDeletion: string | null;
  readonly earlierDiscardedLead: string | null;
  readonly disconnectedWarning: string;
}

const PROGRESS_LABELS: Record<
  ProjectDeletionDiscardItemProgress,
  string | null
> = {
  pending: null,
  discarding: 'Discarding…',
  discarded: 'Discarded',
  skipped: 'Skipped',
  stopped: 'Not discarded',
};

function joinList(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

export function projectDeletionDiscardCopy(input: {
  readonly items: readonly {
    readonly name: string;
    readonly description: WorktreeDiscardDescription;
    readonly progress: ProjectDeletionDiscardItemProgress;
  }[];
  readonly interruptedDeletion: boolean;
  readonly pendingRecovery?: boolean;
  readonly earlierDiscarded: readonly string[];
}): ProjectDeletionDiscardCopy {
  const worktreeCopies = input.items.map((item) =>
    worktreeDiscardCopy(item.description),
  );
  const deleted = new Set<string>();
  for (const item of input.items)
    for (const data of item.description.alsoDeleted)
      if (data !== 'retained-payload-copy') deleted.add(data);
  const count = input.items.length;
  return {
    confirmLabel: input.pendingRecovery
      ? 'Discard pending recovery and delete project'
      : count === 0
        ? 'Delete project'
        : count === 1
          ? 'Discard worktree and delete project'
          : 'Discard worktrees and delete project',
    discardItemLabel:
      !input.pendingRecovery &&
      input.items.filter(
        (item) => item.progress === 'pending' || item.progress === 'stopped',
      ).length > 1
        ? 'Discard'
        : null,
    lead: input.pendingRecovery
      ? 'Deleting this project also discards its pending archive recovery and saved recovery material. This cannot be undone. Recovery material stays protected until the project is deleted.'
      : count === 0
        ? 'An earlier deletion of this project was interrupted. Deleting it again replaces that attempt.'
        : count === 1
          ? "This worktree's removal can't finish. Discarding permanently deletes its folders below, then the project is deleted. They can't be recovered."
          : "These worktrees' removal can't finish. Discarding permanently deletes their folders below, then the project is deleted. They can't be recovered.",
    items: input.items.map((item, index) => {
      const copy = worktreeCopies[index];
      return {
        name: item.name,
        status: PROGRESS_LABELS[item.progress],
        paths: [...copy.targets, ...copy.missingSources],
        emptyNote:
          copy.targets.length === 0 ? 'Its folders are already gone.' : null,
      };
    }),
    onlyCopyWarning: worktreeDiscardOnlyCopyWarning(
      input.items
        .filter((item) => item.progress !== 'discarded')
        .map((item) => item.description),
    ),
    alsoDeleted:
      deleted.size > 0
        ? `Their ${joinList(
            Array.from(deleted, (data) =>
              data === 'cost-history' ? 'cost history' : data,
            ),
          )} are deleted too.`
        : null,
    interruptedDeletion:
      input.interruptedDeletion && count > 0
        ? 'An earlier deletion of this project was interrupted. Deleting it again replaces that attempt.'
        : null,
    earlierDiscardedLead:
      input.earlierDiscarded.length > 0
        ? 'Already discarded, which is final:'
        : null,
    disconnectedWarning: WORKTREE_DISCARD_DISCONNECTED_WARNING,
  };
}

export function projectDeletionDiscardErrorCopy(
  error:
    | { readonly kind: 'changed' }
    | {
        readonly kind: 'refused';
        readonly reason: Parameters<typeof worktreeDiscardRefusalCopy>[0];
      }
    | { readonly kind: 'failed'; readonly message: string | null },
): string {
  switch (error.kind) {
    case 'changed':
      return "A worktree changed. Review what's deleted, then confirm again.";
    case 'refused':
      return error.reason === 'project-deletion-pending'
        ? PROJECT_DELETION_DISCARD_STILL_INTERRUPTED
        : worktreeDiscardRefusalCopy(error.reason);
    case 'failed':
      return error.message ?? PROJECT_DELETION_DISCARD_FAILED;
  }
}

export const PROJECT_DELETION_DISCARD_FAILED =
  "Couldn't finish deleting this project. Try again.";

const PROJECT_DELETION_DISCARD_STILL_INTERRUPTED =
  "The interrupted deletion couldn't be replaced. Try again.";
