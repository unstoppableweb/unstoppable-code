import type { JSX } from 'react';
import { CloseIcon, ForwardIcon, RetryIcon } from '../icons/AppIcons';
import { Button } from '../primitives/Button';
import { Tooltip } from '../primitives/Tooltip';

interface ChecklistDismissProps {
  label: string;
  testId: string;
  onDismiss: () => void;
}

export function ChecklistDismiss({
  label,
  testId,
  onDismiss,
}: ChecklistDismissProps): JSX.Element {
  return (
    <Tooltip label={label} className="z-10">
      <Button
        iconOnly
        variant="ghost"
        size="sm"
        onClick={onDismiss}
        data-checklist-dismiss="true"
        data-testid={testId}
        aria-label={label}
      >
        <CloseIcon size={16} aria-hidden="true" />
      </Button>
    </Tooltip>
  );
}

export const CHECKLIST_ROW_CLASS_NAME =
  'group/checklist relative transition-colors hover:bg-secondary';

interface ChecklistActionProps {
  label: string;
  tooltipLabel?: string;
  testId: string;
  onClick: () => void;
  disabled?: boolean;
  retry?: boolean;
  variant?: 'prominent' | 'compact';
  fillRow?: boolean;
}

export function ChecklistAction({
  label,
  tooltipLabel,
  testId,
  onClick,
  disabled,
  retry,
  variant = 'prominent',
  fillRow = false,
}: ChecklistActionProps): JSX.Element {
  const compact = variant === 'compact';
  const iconSize = 16;
  return (
    <Tooltip
      label={tooltipLabel ?? label}
      className={fillRow ? 'static!' : 'z-10'}
    >
      <Button
        iconOnly
        variant="ghost"
        size={compact ? 'sm' : 'md'}
        data-testid={testId}
        aria-label={label}
        onClick={onClick}
        disabled={disabled}
        fillRow={fillRow}
      >
        {retry ? (
          <RetryIcon size={iconSize} aria-hidden="true" />
        ) : (
          <ForwardIcon size={iconSize} aria-hidden="true" />
        )}
      </Button>
    </Tooltip>
  );
}
