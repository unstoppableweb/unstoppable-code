import { hasExactWorktreeBaseCatalogue } from '@/lib/remote-control/worktree-base-availability';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BranchEntry,
  HomeBranchTargetsResponse,
} from '@canopy/desktop-shared/types';
import {
  createOptionsForBranchTarget,
  type HomeBranchTarget,
} from '@/stores/homeComposerStore';
import { gitActionFailureRaiser, useGitHubStore } from '@/stores/githubStore';
import { refreshCheckoutBranches } from '@/lib/refresh-checkout-branches';
import { toAppError } from '@canopy/protocol/app-errors';
import { showBranchCheckoutWarning } from '@/lib/branch-checkout-warning';
import { inlineFailure } from '@/lib/inline-app-error';

interface WorktreeBranchChangeInput {
  projectId: string;
  worktreeId: string;
  currentBranch: string;
  baseBranch: string | null | undefined;
}

export interface WorktreeBranchChange {
  open: boolean;
  setOpen: (open: boolean) => void;
  openPicker: () => void;
  targets: HomeBranchTargetsResponse | null;
  selectTarget: (target: HomeBranchTarget) => void;
}

export function useWorktreeBranchChange({
  projectId,
  worktreeId,
  currentBranch,
  baseBranch,
}: WorktreeBranchChangeInput): WorktreeBranchChange {
  const [open, setOpen] = useState(false);
  const [targets, setTargets] = useState<HomeBranchTargetsResponse | null>(
    null,
  );
  const changingRef = useRef(new Set<string>());
  const loadRef = useRef<Promise<HomeBranchTargetsResponse | null> | null>(
    null,
  );

  useEffect(
    () => (): void => {
      loadRef.current = null;
    },
    [projectId],
  );

  const openPicker = useCallback((): void => {
    setTargets(null);
    setOpen(true);
    const raiseFailure = gitActionFailureRaiser(projectId, worktreeId);
    const load = window.api
      .homeListBranchTargets({ workspaceId: projectId })
      .catch((err: unknown): null => {
        const appError = toAppError(resolveClientAppError(err));
        if (appError && loadRef.current === load)
          raiseFailure(inlineFailure(appError, "Couldn't load the branches."));
        return null;
      });
    loadRef.current = load;
    void load.then((loaded): void => {
      if (loadRef.current === load) setTargets(loaded);
    });
  }, [projectId, worktreeId]);

  const changeBranch = useCallback(
    async (target: HomeBranchTarget): Promise<void> => {
      const changingKey = `${projectId}:${worktreeId}`;
      if (changingRef.current.has(changingKey)) {
        useGitHubStore
          .getState()
          .addToast(
            'This worktree is still switching branches. Try again when it finishes.',
            'info',
          );
        return;
      }
      changingRef.current.add(changingKey);
      const raiseFailure = gitActionFailureRaiser(projectId, worktreeId);
      let attemptedCheckout = false;
      let checkoutFailed = false;
      try {
        const loaded = await loadRef.current;
        if (!loaded) return;
        const branches = loaded.branches;
        const options = createOptionsForBranchTarget(target, branches);
        const branchName = options?.existingBranch ?? options?.branchName;
        if (!options || !branchName || branchName === currentBranch) return;
        const entryFor = (name: string): BranchEntry | undefined =>
          branches.find((branch) => branch.name === name);
        attemptedCheckout = true;
        if (options.existingBranch) {
          await window.api.switchBranch({
            projectId,
            worktreeId,
            branchName,
            isRemote:
              entryFor(branchName)?.isRemote ??
              (target.kind === 'branch' ? target.isRemote : true),
          });
        } else {
          const startBranch = baseBranch ?? loaded.defaultBranch ?? '';
          const created = await window.api.createBranch({
            projectId,
            worktreeId,
            newBranchName: branchName,
            baseBranch: startBranch,
            baseBranchIsRemote: entryFor(startBranch)?.hasRemoteRef === true,
            baseBranchSource:
              hasExactWorktreeBaseCatalogue(loaded) &&
              baseBranch == null &&
              loaded.defaultBranch != null
                ? 'catalog'
                : undefined,
          });
          if (!created.success) {
            checkoutFailed = true;
            if (created.failureMessage)
              raiseFailure({ error: created.failureMessage });
            return;
          }
          showBranchCheckoutWarning(created.warning, projectId, worktreeId);
        }
      } catch (err: unknown) {
        checkoutFailed = true;
        const appError = toAppError(resolveClientAppError(err));
        if (appError)
          raiseFailure(inlineFailure(appError, "Couldn't change the branch."));
      } finally {
        if (attemptedCheckout) {
          await refreshCheckoutBranches({ projectId, worktreeId }).catch(
            (err: unknown) => {
              const appError = toAppError(resolveClientAppError(err));
              if (!checkoutFailed && appError)
                raiseFailure(
                  inlineFailure(appError, "Couldn't load the branches."),
                );
            },
          );
        }
        changingRef.current.delete(changingKey);
      }
    },
    [baseBranch, currentBranch, projectId, worktreeId],
  );

  const selectTarget = useCallback(
    (target: HomeBranchTarget): void => {
      void changeBranch(target);
    },
    [changeBranch],
  );

  return { open, setOpen, openPicker, targets, selectTarget };
}
