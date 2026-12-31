import type { JSX, ReactNode } from 'react';
import { Button } from '../primitives/Button';
import { surfaceClassName } from '../primitives/Surface';

export interface RunningProcessCardProps {
  dataTestId?: string;
  stopDataTestId?: string;
  statusContent: ReactNode;
  stopLabel: ReactNode;
  stopDisabled?: boolean;
  spinner: ReactNode;
  enlargeButton?: ReactNode;
  actionSlot?: ReactNode;
  body?: ReactNode;
  onStop?: () => void;
}

export function RunningProcessCard({
  dataTestId,
  stopDataTestId,
  statusContent,
  stopLabel,
  stopDisabled = false,
  spinner,
  enlargeButton,
  actionSlot,
  body,
  onStop,
}: RunningProcessCardProps): JSX.Element {
  return (
    <div
      className={surfaceClassName({
        variant: 'subtle',
        className: 'flex flex-col gap-1.5 p-2 text-xs',
      })}
      data-testid={dataTestId}
    >
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 fg-info">
          {enlargeButton}
          {spinner}
          <span role="status">{statusContent}</span>
        </div>
        <div className="flex items-center gap-2">
          {actionSlot}
          {onStop && (
            <Button
              variant="ghost-destructive"
              size="compact"
              onClick={onStop}
              disabled={stopDisabled}
              data-testid={stopDataTestId}
            >
              {stopLabel}
            </Button>
          )}
        </div>
      </div>
      <div>{body}</div>
    </div>
  );
}
