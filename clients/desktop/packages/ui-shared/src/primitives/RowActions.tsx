import type { JSX, ReactNode } from 'react';
import { Button } from './Button';
import { Tooltip } from './Tooltip';

export interface RowActionTrayProps {
  readonly children: ReactNode;
  readonly testId?: string;
  readonly revealOnFocus?: boolean;
  readonly forceVisible?: boolean;
  readonly inRowOnTouch?: boolean;
  readonly largeInset?: boolean;
}

export function RowActionTray({
  children,
  testId,
  revealOnFocus = true,
  forceVisible = false,
  inRowOnTouch = false,
  largeInset = false,
}: RowActionTrayProps): JSX.Element {
  const visibilityClasses = forceVisible
    ? 'pointer-events-auto opacity-100'
    : `pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100${
        revealOnFocus
          ? ' focus-within:pointer-events-auto focus-within:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100'
          : ''
      } pointer-coarse:pointer-events-auto pointer-coarse:opacity-100`;
  const inset = largeInset ? 'right-4' : 'right-1';
  const touchClasses = inRowOnTouch
    ? ` pointer-coarse:static ${largeInset ? 'pointer-coarse:pr-4' : 'pointer-coarse:pr-1'} pointer-coarse:shrink-0 pointer-coarse:my-0 pointer-coarse:self-center pointer-coarse:bg-transparent pointer-coarse:shadow-none`
    : '';

  return (
    <div
      className={`absolute inset-y-0 ${inset} my-auto flex h-fit items-center gap-0.5 rounded-full bg-card shadow-sm pointer-coarse:gap-4 transition-opacity ${visibilityClasses}${touchClasses}`}
      data-testid={testId}
    >
      {children}
    </div>
  );
}

export interface RowActionButtonProps {
  readonly label: string;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly focusRing?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
  readonly testId?: string;
  readonly describedBy?: string;
}

export function RowActionButton({
  label,
  destructive = false,
  disabled = false,
  onClick,
  children,
  testId,
  describedBy,
}: RowActionButtonProps): JSX.Element {
  return (
    <Tooltip label={label}>
      <Button
        variant={destructive ? 'ghost-destructive' : 'ghost'}
        size="sm"
        iconOnly
        disabled={disabled}
        onClick={(event): void => {
          event.stopPropagation();
          onClick();
        }}
        aria-label={label}
        aria-describedby={describedBy}
        data-testid={testId}
      >
        {children}
      </Button>
    </Tooltip>
  );
}

export interface InlineDeleteConfirmProps {
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
  readonly deleting: boolean;
  readonly disabled?: boolean;
  readonly confirmLabel?: string;
  readonly pendingLabel?: string;
  readonly confirmTestId?: string;
  readonly cancelTestId?: string;
  readonly focusRing?: boolean;
  readonly autoFocusConfirm?: boolean;
}

export function InlineDeleteConfirm({
  onConfirm,
  onCancel,
  deleting,
  disabled = false,
  confirmLabel = 'Delete?',
  pendingLabel = 'Deleting…',
  confirmTestId,
  cancelTestId,
  autoFocusConfirm = false,
}: InlineDeleteConfirmProps): JSX.Element {
  return (
    <span
      className="flex items-center gap-0.5"
      onKeyDown={(event): void => {
        if (event.key !== 'Escape' || deleting) return;
        event.stopPropagation();
        onCancel();
      }}
    >
      <Button
        variant="destructive"
        size="compact"
        autoFocus={autoFocusConfirm}
        onClick={(event): void => {
          event.stopPropagation();
          onConfirm();
        }}
        disabled={deleting || disabled}
        data-testid={confirmTestId}
      >
        {deleting ? pendingLabel : confirmLabel}
      </Button>
      <Button
        variant="ghost"
        size="compact"
        onClick={(event): void => {
          event.stopPropagation();
          onCancel();
        }}
        disabled={deleting}
        data-testid={cancelTestId}
      >
        Cancel
      </Button>
    </span>
  );
}
