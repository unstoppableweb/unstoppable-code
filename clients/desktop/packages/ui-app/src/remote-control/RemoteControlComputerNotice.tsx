import type { JSX, ReactNode } from 'react';
import { Button, RailIconButton, Surface } from '@canopy/ui-shared/components';
import { CloseIcon, DeviceBackendIcon } from '@canopy/ui-shared/icons';

export interface RemoteControlComputerNoticeAction {
  readonly label: string;
  readonly onSelect: () => void;
  readonly variant?: 'primary' | 'secondary';
  readonly testId?: string;
}

export interface RemoteControlComputerNoticeProps {
  readonly title: string;
  readonly body?: ReactNode;
  readonly action?: RemoteControlComputerNoticeAction;
  readonly onClose?: () => void;
  readonly state: string;
  readonly testId?: string;
}

export function RemoteControlComputerNotice({
  title,
  body,
  action,
  onClose,
  state,
  testId = 'remote-control-computer-notice',
}: RemoteControlComputerNoticeProps): JSX.Element {
  return (
    <Surface
      data-testid={testId}
      data-state={state}
      variant="subtle"
      corner="8"
      padding="compact"
      gap="inline"
      role="status"
    >
      <div className="flex items-start gap-2">
        <DeviceBackendIcon className="mt-0.5 shrink-0 fg-secondary" />
        <span className="min-w-0 flex-1 text-s font-medium text-pretty fg-primary">
          {title}
        </span>
        {onClose === undefined ? null : (
          <span className="-my-1 flex shrink-0">
            <RailIconButton
              icon={CloseIcon}
              aria-label="Close"
              onClick={onClose}
              data-testid={`${testId}-close`}
            />
          </span>
        )}
      </div>
      {body === undefined ? null : (
        <p className="text-xs text-pretty fg-secondary">{body}</p>
      )}
      {action ? (
        <Button
          variant={action.variant ?? 'primary'}
          size="compact"
          onClick={action.onSelect}
          data-testid={action.testId ?? `${testId}-action`}
          className="w-full"
        >
          {action.label}
        </Button>
      ) : null}
    </Surface>
  );
}
