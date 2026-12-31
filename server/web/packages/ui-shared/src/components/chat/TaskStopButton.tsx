import type { JSX } from 'react';
import { Button } from '../../primitives/Button';
import { ExecutionActionButton } from '../ExecutionActionButton';
import { Tooltip } from '../../primitives/Tooltip';
import { StopFilledIcon } from '../../icons/AppIcons';

export const TASK_STOP_LABEL = 'Stop';

export const TASK_STOPPING_LABEL = 'Stopping…';

export interface TaskStopButtonProps {
  stopping: boolean;
  onStop: () => void;
  accessibleLabel: string;
  title?: string;
  dataTestId: string;
  stopKeyDownPropagation?: boolean;
  appearance?: 'chip' | 'row' | 'drawer';
}

export function TaskStopButton({
  stopping,
  onStop,
  accessibleLabel,
  title,
  dataTestId,
  stopKeyDownPropagation,
  appearance = 'chip',
}: TaskStopButtonProps): JSX.Element {
  if (appearance === 'row' || appearance === 'drawer') {
    const button = (
      <Button
        variant={appearance === 'drawer' ? 'ghost' : 'ghost-destructive'}
        size={appearance === 'drawer' ? 'compact' : 'sm'}
        iconOnly={appearance === 'drawer'}
        className={appearance === 'row' ? 'min-w-full' : undefined}
        aria-label={stopping ? TASK_STOPPING_LABEL : accessibleLabel}
        disabled={stopping}
        data-testid={dataTestId}
        onClick={onStop}
        onKeyDown={
          stopKeyDownPropagation === false
            ? undefined
            : (event): void => event.stopPropagation()
        }
      >
        {appearance === 'drawer' ? (
          <StopFilledIcon size="xs" aria-hidden="true" />
        ) : stopping ? (
          TASK_STOPPING_LABEL
        ) : (
          TASK_STOP_LABEL
        )}
      </Button>
    );
    return appearance === 'row' && title === undefined ? (
      button
    ) : (
      <Tooltip
        label={title ?? accessibleLabel}
        disabled={stopping}
        delay="long"
      >
        {button}
      </Tooltip>
    );
  }
  return (
    <ExecutionActionButton
      label={stopping ? TASK_STOPPING_LABEL : TASK_STOP_LABEL}
      ariaLabel={stopping ? TASK_STOPPING_LABEL : accessibleLabel}
      title={stopping ? undefined : title}
      variant="destructive"
      disabled={stopping}
      dataTestId={dataTestId}
      onClick={onStop}
      stopKeyDownPropagation={stopKeyDownPropagation}
    />
  );
}
