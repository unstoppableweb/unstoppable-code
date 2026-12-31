import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
} from 'react';
import type { CanopyClient } from '@canopy/app-core';
import { offerLifecycleJournalQuarantine } from '@canopy/app-state';
import { worktreeRecoveryHostOutdatedMessage } from '@canopy/app-state/worktree-discard';
import {
  confirmsManagedFolder,
  managedFolderNeedsConfirmation,
  type ConfirmedRepositories,
  type ManagedFolderReview,
} from '@canopy/protocol/remote-control/shell/project-deletion-discard';
import { extractIpcErrorMessage } from '@canopy/protocol/app-errors/ipc-rejection';
import { ProjectRepositoriesDeletionDialog } from '@canopy/ui-shared/components/ProjectRepositoriesDeletionDialog';
import { recordSurfacedError } from '@canopy/ui-shared/lib';

const CHECKING_VISIBLE_AFTER_MS = 300;
const LIST_CHANGED =
  'The repositories in this project changed. Review the list, then delete again.';
const CHECK_UNFINISHED =
  "This project's folder couldn't be fully checked for Git repositories. Try again.";
const CHECK_FAILED =
  "Couldn't check this project for Git repositories. Nothing was deleted.";
const DELETE_FAILED = "Couldn't delete this project. Try again.";

export type ProjectRepositoryReviewOutcome = 'clear' | 'deleted' | 'cancelled';

export interface ProjectRepositoryReviewRequest {
  readonly workspaceId: string;
  readonly projectName: string;
  readonly afterFailedDelete?: boolean;
  readonly remove: (confirmed: ConfirmedRepositories) => Promise<void>;
}

interface ReviewView {
  readonly request: ProjectRepositoryReviewRequest;
  readonly review: ManagedFolderReview | null;
  readonly busy: boolean;
  readonly error: string | null;
}

export interface ProjectRepositoryReview {
  readonly review: (
    request: ProjectRepositoryReviewRequest,
  ) => Promise<ProjectRepositoryReviewOutcome>;
  readonly cancel: () => void;
  readonly dialog: JSX.Element | null;
}

function confirmedBy(review: ManagedFolderReview): ConfirmedRepositories {
  return {
    paths: review.repositories.map(({ path }) => path),
    ...(review.search === 'complete' ? {} : { searchIncomplete: true }),
  };
}

export function useProjectRepositoryReview(
  client: CanopyClient | null | undefined,
  scopeKey: string | null = null,
): ProjectRepositoryReview {
  const [view, setView] = useState<ReviewView | null>(null);
  const settleRef = useRef<
    ((outcome: ProjectRepositoryReviewOutcome) => void) | null
  >(null);
  const finish = useCallback(
    (outcome: ProjectRepositoryReviewOutcome): void => {
      const settle = settleRef.current;
      settleRef.current = null;
      setView(null);
      settle?.(outcome);
    },
    [],
  );
  const currentScopeRef = useRef(scopeKey);
  useLayoutEffect(() => {
    currentScopeRef.current = scopeKey;
    return (): void => finish('cancelled');
  }, [scopeKey, finish]);

  const cancel = useCallback((): void => finish('cancelled'), [finish]);

  const describe = useCallback(
    async (workspaceId: string): Promise<ManagedFolderReview | undefined> => {
      if (client?.capabilities.projectDeletionDiscard !== true)
        return undefined;
      const { managedFolder } = await client.command(
        'workspace.delete.discard.describe',
        { workspaceId },
      );
      return managedFolder;
    },
    [client],
  );

  const check = useCallback(
    async (request: ProjectRepositoryReviewRequest): Promise<void> => {
      const settle = settleRef.current;
      const isCurrent = (): boolean =>
        settle !== null && settleRef.current === settle;
      const checking = setTimeout(() => {
        if (isCurrent() && !request.afterFailedDelete)
          setView({ request, review: null, busy: false, error: null });
      }, CHECKING_VISIBLE_AFTER_MS);
      try {
        const found = await describe(request.workspaceId);
        if (!isCurrent()) return;
        if (found && managedFolderNeedsConfirmation(found))
          setView({
            request,
            review: found,
            busy: false,
            error: !request.afterFailedDelete
              ? null
              : found.repositories.length > 0
                ? LIST_CHANGED
                : CHECK_UNFINISHED,
          });
        else finish('clear');
      } catch (error) {
        recordSurfacedError({
          chokePoint: 'notice',
          identifier: 'project-repository-review',
          error,
        });
        if (!isCurrent()) return;
        if (
          request.afterFailedDelete ||
          worktreeRecoveryHostOutdatedMessage(error) !== null
        )
          finish('clear');
        else
          setView({ request, review: null, busy: false, error: CHECK_FAILED });
      } finally {
        clearTimeout(checking);
      }
    },
    [describe, finish],
  );

  const review = useCallback(
    (
      request: ProjectRepositoryReviewRequest,
    ): Promise<ProjectRepositoryReviewOutcome> =>
      new Promise((resolve) => {
        if (currentScopeRef.current !== scopeKey) {
          resolve('cancelled');
          return;
        }
        settleRef.current?.('cancelled');
        settleRef.current = resolve;
        void check(request);
      }),
    [check, scopeKey],
  );

  const retryCheck = (request: ProjectRepositoryReviewRequest): void => {
    setView({ request, review: null, busy: false, error: null });
    void check(request);
  };

  const confirm = async (shown: ReviewView): Promise<void> => {
    const { request, review: agreed } = shown;
    const settle = settleRef.current;
    if (!agreed || !settle) return;
    setView({ ...shown, busy: true, error: null });
    try {
      await request.remove(confirmedBy(agreed));
    } catch (error) {
      offerLifecycleJournalQuarantine(error);
      const latest = await describe(request.workspaceId).catch(
        (describeError: unknown) => {
          recordSurfacedError({
            chokePoint: 'notice',
            identifier: 'project-repository-review',
            error: describeError,
          });
          return undefined;
        },
      );
      if (settleRef.current !== settle) {
        recordSurfacedError({
          chokePoint: 'notice',
          identifier: 'project-repository-review',
          error,
        });
        return;
      }
      const confirmed = confirmedBy(agreed);
      const shownNext =
        latest && !confirmsManagedFolder(latest, confirmed) ? latest : agreed;
      const listChanged = shownNext.repositories.some(
        ({ path }) => !confirmed.paths.includes(path),
      );
      setView({
        request,
        review: shownNext,
        busy: false,
        error: listChanged
          ? LIST_CHANGED
          : error instanceof Error && error.message
            ? extractIpcErrorMessage(error)
            : DELETE_FAILED,
      });
      return;
    }
    if (settleRef.current === settle) finish('deleted');
  };

  return {
    review,
    cancel,
    dialog: view ? (
      <ProjectRepositoriesDeletionDialog
        key={JSON.stringify([view.request.workspaceId, view.review])}
        projectName={view.request.projectName}
        review={view.review}
        busy={view.busy}
        errorMessage={view.error}
        errorSource="project-repository-review"
        onConfirm={() => void confirm(view)}
        onRetryCheck={() => retryCheck(view.request)}
        onCancel={() => finish('cancelled')}
      />
    ) : null,
  };
}
