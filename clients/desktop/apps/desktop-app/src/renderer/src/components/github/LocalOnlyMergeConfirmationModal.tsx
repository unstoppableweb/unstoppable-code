import { DialogActionFooter } from '@canopy/ui-shared/components';
import { memo, useCallback, type JSX } from 'react';
import type { RepoBranchInfo } from '@canopy/desktop-shared/types';
import { Button } from '@canopy/ui-shared';
import { DialogModal } from '@/components/shared/DialogModal';
import { Surface } from '@canopy/ui-shared/components';

interface LocalOnlyMergeConfirmationModalProps {
  /**
   * The set of local-only repos that are eligible to merge. Each is rendered
   * as `<repoName>: <branch> -> <baseBranch>` in the modal body. The plan
   * requires both `branch` and `baseBranch` to be populated by the caller
   * (the worktree-level synthetic info or per-repo `RepoBranchInfo`).
   */
  candidates: RepoBranchInfo[];
  isSubmitting: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

export const LocalOnlyMergeConfirmationModal = memo(
  function LocalOnlyMergeConfirmationModal({
    candidates,
    isSubmitting,
    onConfirm,
    onClose,
  }: LocalOnlyMergeConfirmationModalProps): JSX.Element {
    const handleConfirm = useCallback((): void => {
      if (isSubmitting) return;
      onConfirm();
    }, [isSubmitting, onConfirm]);

    return (
      <DialogModal
        inset="flush"
        onClose={isSubmitting ? (): void => undefined : onClose}
        title="Merge local branches?"
        maxWidth="md"
        closeOnBackdrop={!isSubmitting}
      >
        <div className="flex flex-col gap-3 p-6 text-s fg-primary">
          <p>
            These local-only repos will be merged into their default branch. The
            worktree branch will not be deleted.
          </p>
          <Surface variant="subtle" corner="8" padding="compact">
            <ul className="flex flex-col gap-1 font-mono text-xs">
              {candidates.map((repo) => (
                <li key={repo.repoId} className="truncate fg-primary/80">
                  <span className="font-semibold">{repo.repoName}</span>:{' '}
                  <span>{repo.branch}</span>
                  <span className="px-1 fg-secondary">{'->'}</span>
                  <span>{repo.baseBranch ?? '(default)'}</span>
                </li>
              ))}
            </ul>
          </Surface>
        </div>
        <DialogActionFooter center padding="roomy">
          <Button
            variant="secondary"
            size="compact"
            onClick={onClose}
            disabled={isSubmitting}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            size="compact"
            onClick={handleConfirm}
            disabled={isSubmitting}
          >
            {isSubmitting ? 'Merging…' : 'Merge'}
          </Button>
        </DialogActionFooter>
      </DialogModal>
    );
  },
);
