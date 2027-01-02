import { useEffect, type JSX } from 'react';
import {
  besideTryAgain,
  TRY_AGAIN_LABEL,
  TRYING_AGAIN_LABEL,
  useFailureRecoveryOffer,
} from '@canopy/ui-shared/components';
import { presentRendererAppError } from '@/lib/renderer-app-error';
import {
  actionFailureScope,
  dismissActionFailure,
  retryActionFailure,
  useActionFailureStore,
  type ActionFailure,
} from '@/stores/actionFailureStore';
import { useGitHubStore, type GitActionFailure } from '@/stores/githubStore';
import {
  pinToast,
  unpinToast,
  type PinnedToastInput,
} from '@/stores/toastStore';

function usePinnedCard(card: PinnedToastInput): void {
  useEffect(() => pinToast(card));
  const { id } = card;
  useEffect(() => (): void => unpinToast(id), [id]);
}

function ActionFailureCard({
  failure,
}: {
  readonly failure: ActionFailure;
}): null {
  const { seq, place, retry, retryLabel = TRY_AGAIN_LABEL } = failure;
  const retries = retry !== undefined && retryLabel === TRY_AGAIN_LABEL;
  usePinnedCard({
    id: `action-failure:${place}`,
    type: 'error',
    testId: 'action-failure-card',
    message: retries ? besideTryAgain(failure.message) : failure.message,
    errorSource: failure.source,
    recorded: failure.recorded,
    meta: {
      ...actionFailureScope(place),
      blockMessageFromReplay: true,
      ...(failure.details === undefined
        ? {}
        : { copyDetails: failure.details }),
      ...(retry === undefined
        ? {}
        : {
            action: {
              label: retryLabel,
              ...(retries ? { busyLabel: TRYING_AGAIN_LABEL } : {}),
              testId: 'action-failure-card-retry',
              busy: failure.retrying,
              keepOpen: true,
              onClick: (): Promise<void> => retryActionFailure(place, seq),
            },
          }),
    },
    onDismiss: (): void => dismissActionFailure(place, seq),
  });
  return null;
}

function GitActionFailureCard({
  worktree,
  failure,
}: {
  readonly worktree: string;
  readonly failure: GitActionFailure;
}): null {
  const busy = useGitHubStore(
    (state) =>
      state.committingAndPushing.has(worktree) ||
      state.creatingPr.has(worktree) ||
      state.mergingPr.has(worktree) ||
      state.mergingLocalBranches.has(worktree),
  );
  const dismiss = useGitHubStore((state) => state.dismissGitActionFailure);
  const { seq, error, details } = failure;
  const retry = busy ? undefined : failure.retry;
  const offer = useFailureRecoveryOffer(
    retry === undefined ? undefined : error,
  );
  const scope = actionFailureScope(`worktree:${worktree}`);
  const { projectId, worktreeId } = scope;
  const copy =
    typeof error === 'string' ? null : presentRendererAppError(error).copy;
  const text = copy?.description ?? copy?.title ?? '';
  usePinnedCard({
    id: `git-action-failure:${worktree}`,
    type: 'error',
    testId: 'git-action-failure-card',
    message:
      typeof error !== 'string'
        ? text
        : offer.label === undefined
          ? error
          : besideTryAgain(error),
    ...(typeof error === 'string'
      ? { recorded: failure.errorRecordingDisabled === true }
      : {
          reference: error,
          referenceRecorded: failure.errorRecordingDisabled === true,
        }),
    meta: {
      ...scope,
      ...(copy?.description === undefined ? {} : { title: copy.title }),
      ...(offer.waitLine === undefined
        ? {}
        : { messageContext: offer.waitLine }),
      blockMessageFromReplay: true,
      ...(details === undefined ? {} : { copyDetails: details }),
      ...(retry === undefined || offer.label === undefined
        ? {}
        : {
            action: {
              label: offer.label,
              busyLabel: offer.busyLabel,
              testId: 'git-action-failure-card-retry',
              keepOpen: true,
              onClick: retry,
            },
          }),
    },
    onDismiss: (): void => {
      if (projectId !== undefined && worktreeId !== undefined)
        dismiss(projectId, worktreeId, seq);
    },
  });
  return null;
}

export function ActionFailureCards(): JSX.Element {
  const failures = useActionFailureStore((state) => state.failures);
  const gitFailures = useGitHubStore((state) => state.gitActionFailures);
  return (
    <>
      {Object.values(failures)
        .filter((failure) => failure.corner)
        .map((failure) => (
          <ActionFailureCard key={failure.place} failure={failure} />
        ))}
      {Object.entries(gitFailures).map(([worktree, failure]) => (
        <GitActionFailureCard
          key={worktree}
          worktree={worktree}
          failure={failure}
        />
      ))}
    </>
  );
}
