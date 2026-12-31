import type { JSX, ReactNode } from 'react';
import { Button } from '@canopy/ui-shared/primitives/Button';
import {
  TurnTimer as SharedTurnTimer,
  type TurnCompletionStatus,
  type PlanCopyState,
} from '@canopy/ui-shared';
import { CHAT_UNIT_LABEL } from '@canopy/protocol';
import { getModelDisplayName } from '@canopy/desktop-shared/types';
import { BranchIcon } from '@canopy/ui-shared/icons/AppIcons';
import { Tooltip } from '@canopy/ui-shared/components';
import { ForkChatButton } from './ForkChatButton';

export function TurnTimer({
  pending = false,
  startedAt,
  pausedAt,
  resumedAt,
  accumulatedPausedDurationMs,
  waitingForUser = false,
  completedAt,
  showForkAction = false,
  onFork,
  forkDisabled = false,
  showBranchAction = false,
  onBranch,
  watcherButton,
  archiveToggleButton,
  shareButton,
  feedbackControl,
  commentsButton,
  workingLabel,
  autoRoutedModel,
  copyText,
  planCopy,
  readAloud,
  moreMenu,
  liveLine,
  completionStatus,
}: {
  pending?: boolean;
  startedAt?: number;
  pausedAt?: number | null;
  resumedAt?: number | null;
  accumulatedPausedDurationMs?: number;
  waitingForUser?: boolean;
  completedAt: number | null;
  showForkAction?: boolean;
  onFork?: () => void;
  forkDisabled?: boolean;
  showBranchAction?: boolean;
  onBranch?: () => void;
  watcherButton?: ReactNode;
  archiveToggleButton?: ReactNode;
  shareButton?: ReactNode;
  feedbackControl?: ReactNode;
  commentsButton?: ReactNode;
  workingLabel?: string;
  autoRoutedModel?: string;
  copyText?: string;
  planCopy?: PlanCopyState;
  readAloud?: ReactNode;
  moreMenu?: ReactNode;
  liveLine?: ReactNode;
  completionStatus?: TurnCompletionStatus;
}): JSX.Element {
  if (pending) {
    return (
      <SharedTurnTimer
        {...(workingLabel ? { workingLabel } : {})}
        liveLine={liveLine}
        inset
      />
    );
  }

  const hasTrailing =
    (showForkAction && onFork !== undefined) ||
    (showBranchAction && onBranch !== undefined) ||
    watcherButton != null ||
    archiveToggleButton != null ||
    shareButton != null ||
    commentsButton != null;
  const trailing = hasTrailing ? (
    <>
      {watcherButton}
      {showForkAction && onFork && (
        <ForkChatButton onClick={onFork} disabled={forkDisabled} />
      )}
      {archiveToggleButton}
      {showBranchAction && onBranch && (
        <Tooltip
          label={`Branch ${CHAT_UNIT_LABEL}`}
          description="Create a new worktree from this one and continue the chat there."
        >
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            onClick={onBranch}
            aria-label={`Branch ${CHAT_UNIT_LABEL} into new worktree`}
          >
            <BranchIcon size="sm" aria-hidden="true" />
          </Button>
        </Tooltip>
      )}
      {shareButton}
      {commentsButton}
    </>
  ) : undefined;

  return (
    <SharedTurnTimer
      startedAt={startedAt}
      pausedAt={pausedAt}
      resumedAt={resumedAt}
      accumulatedPausedDurationMs={accumulatedPausedDurationMs}
      waitingForUser={waitingForUser}
      finishedAt={completedAt}
      trailing={trailing}
      liveLine={liveLine}
      stampAccessory={feedbackControl}
      {...(completionStatus !== undefined ? { completionStatus } : {})}
      {...(workingLabel ? { workingLabel } : {})}
      {...(copyText !== undefined ? { copyText } : {})}
      {...(planCopy !== undefined ? { planCopy } : {})}
      {...(readAloud != null ? { readAloud } : {})}
      {...(moreMenu != null ? { moreMenu } : {})}
      {...(autoRoutedModel !== undefined
        ? { modelLabel: getModelDisplayName(autoRoutedModel) }
        : {})}
      inset
    />
  );
}
