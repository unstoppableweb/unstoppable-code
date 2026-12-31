import type { JSX, ReactNode } from 'react';
import { Button } from '../primitives/Button';
import { Tooltip } from '../primitives/Tooltip';

export interface TableActionButtonProps {
  readonly label: string;
  readonly onClick: () => void;
  readonly disabled?: boolean;
  readonly tone?: 'default' | 'destructive';
  readonly testId?: string;
  readonly ariaPressed?: boolean;
  readonly children: ReactNode;
}

export function TableActionButton({
  label,
  onClick,
  disabled,
  tone = 'default',
  testId,
  ariaPressed,
  children,
}: TableActionButtonProps): JSX.Element {
  return (
    <Tooltip label={label}>
      <Button
        variant={tone === 'destructive' ? 'destructive' : 'ghost'}
        size="sm"
        iconOnly
        onClick={(event): void => {
          event.stopPropagation();
          onClick();
        }}
        disabled={disabled}
        aria-label={label}
        aria-pressed={ariaPressed}
        data-testid={testId}
      >
        {children}
      </Button>
    </Tooltip>
  );
}

export interface TableActionsCellProps {
  readonly children: ReactNode;
  readonly testId?: string;
  readonly onFocusLeave?: () => void;
  readonly onEscape?: () => boolean | void;
}

export function TableActionsCell({
  children,
  testId,
  onFocusLeave,
  onEscape,
}: TableActionsCellProps): JSX.Element {
  return (
    <div
      className="flex items-center justify-end gap-0.5 pointer-coarse:gap-4"
      data-testid={testId}
      onClick={(event): void => event.stopPropagation()}
      onBlur={
        onFocusLeave
          ? (event): void => {
              if (!event.currentTarget.contains(event.relatedTarget)) {
                onFocusLeave();
              }
            }
          : undefined
      }
      onKeyDown={
        onEscape
          ? (event): void => {
              if (event.key !== 'Escape') {
                return;
              }
              if (onEscape() === true) {
                event.stopPropagation();
              }
            }
          : undefined
      }
    >
      {children}
    </div>
  );
}
