import { ControlButton } from '@canopy/ui-shared/components';
import { useWorktreeLaunchStop } from '@/hooks/useWorktreeLaunchStop';
import { Tooltip } from '@canopy/ui-shared';
import type { JSX, MouseEvent } from 'react';

function stopLaunchLabel(isLaunchStopping: boolean): string {
  return isLaunchStopping ? 'Stopping launch script' : 'Stop launch script';
}

interface WorktreeIdStopLaunchButtonProps {
  readonly worktreeName: string;
  readonly isLaunchStopping: boolean;
  readonly onStop: (event: MouseEvent<HTMLButtonElement>) => void;
  readonly testId: string;
}

export function WorktreeIdStopLaunchButton({
  worktreeName,
  isLaunchStopping,
  onStop,
  testId,
}: WorktreeIdStopLaunchButtonProps): JSX.Element {
  const label = stopLaunchLabel(isLaunchStopping);

  {
    return (
      <Tooltip label={label} className="align-bottom">
        <ControlButton
          type="button"
          onClick={onStop}
          disabled={isLaunchStopping}
          aria-label={label}
          data-testid={testId}
          data-launch-status="shimmer"
          presentation="agent-block-output"
          appearance={{
            tone: isLaunchStopping ? 'stopping' : 'running',
            layout: 'inline',
            touch: 'contained',
          }}
        >
          <span className="truncate">
            <span
              className={isLaunchStopping ? undefined : 'canopy-text-shimmer'}
            >
              {worktreeName}
            </span>
          </span>
        </ControlButton>
      </Tooltip>
    );
  }
}

interface WorktreeLaunchIdSlotProps {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly worktreeName: string;
  readonly testId: string;
}

export function WorktreeLaunchIdSlot({
  projectId,
  worktreeId,
  worktreeName,
  testId,
}: WorktreeLaunchIdSlotProps): JSX.Element {
  const { launchScriptKey, isLaunchStopping, stopLaunch } =
    useWorktreeLaunchStop(projectId, worktreeId);
  return launchScriptKey === null ? (
    <span>{worktreeName}</span>
  ) : (
    <WorktreeIdStopLaunchButton
      worktreeName={worktreeName}
      isLaunchStopping={isLaunchStopping}
      onStop={stopLaunch}
      testId={testId}
    />
  );
}
