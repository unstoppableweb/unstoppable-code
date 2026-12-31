import type { JSX, ReactNode } from 'react';
import { CheckIcon, CloseIcon, type AppIcon } from '../icons/AppIcons';
import { Tooltip } from './Tooltip';

export type ChipForcedState = 'hover' | 'pressed' | 'remove-hover';

export interface ChipProps {
  children: ReactNode;
  icon?: AppIcon;
  onClick?: () => void;
  selected?: boolean;
  actionTestId?: string;
  onRemove?: () => void;
  removeLabel?: string;
  disabled?: boolean;
  'aria-describedby'?: string;
  'aria-expanded'?: boolean;
  'aria-haspopup'?: 'dialog' | 'menu' | 'listbox';
  title?: string;
  className?: string;
  forcedState?: ChipForcedState;
  'data-testid'?: string;
  removeTestId?: string;
}

const ROOT_CLASS =
  'inline-flex h-6 min-w-0 max-w-full shrink-0 select-none items-center gap-1 rounded-md text-xs';
const FILL_CLASS = 'bg-subtle fg-primary';
const SELECTED_FILL_CLASS = 'bg-accent-subtle fg-accent-strong';
const INTERACTIVE_CLASS =
  'transition-[opacity,transform,scale] duration-150 has-[[data-chip-main]:hover]:bg-muted has-[[data-chip-main]:active]:scale-97 has-[[data-chip-main]:active]:opacity-70 data-[forced-state=hover]:bg-muted data-[forced-state=pressed]:scale-97 data-[forced-state=pressed]:bg-muted data-[forced-state=pressed]:opacity-70';
const SELECTED_INTERACTIVE_CLASS =
  'transition-[opacity,transform,scale] duration-150 has-[[data-chip-main]:hover]:bg-accent-subtle/80 has-[[data-chip-main]:active]:scale-97 has-[[data-chip-main]:active]:opacity-70 data-[forced-state=hover]:bg-accent-subtle/80 data-[forced-state=pressed]:scale-97 data-[forced-state=pressed]:bg-accent-subtle/80 data-[forced-state=pressed]:opacity-70';
const DISABLED_CLASS = 'cursor-not-allowed opacity-40';
const MAIN_CLASS =
  "focus-ring relative inline-flex h-full min-w-0 items-center gap-1 rounded-md text-left before:absolute before:inset-0 before:content-[''] pointer-coarse:before:-inset-y-2.5";
const REMOVE_CLASS =
  "relative before:absolute before:content-[''] pointer-coarse:before:-inset-1.5 focus-ring inline-flex size-4.5 shrink-0 items-center justify-center rounded-sm fg-tertiary hover:bg-muted hover:fg-primary data-[forced-state=hover]:bg-muted data-[forced-state=hover]:fg-primary";

export function Chip({
  children,
  icon,
  onClick,
  selected,
  actionTestId,
  onRemove,
  removeLabel,
  disabled = false,
  'aria-describedby': describedBy,
  'aria-expanded': expanded,
  'aria-haspopup': hasPopup,
  title,
  className,
  forcedState,
  'data-testid': testId,
  removeTestId,
}: ChipProps): JSX.Element {
  const remove = selected === true ? undefined : onRemove;
  const interactive = onClick !== undefined || remove !== undefined;
  const Icon = selected === true ? CheckIcon : icon;
  const startPadding = Icon ? 'pl-1.5' : 'pl-2';
  const endPadding = remove ? 'pr-1' : 'pr-2';
  const rootClass = [
    ROOT_CLASS,
    selected === true ? SELECTED_FILL_CLASS : FILL_CLASS,
    onClick ? '' : startPadding,
    onClick || remove ? '' : endPadding,
    remove ? 'pr-0.5' : '',
    onClick && !disabled
      ? selected === true
        ? SELECTED_INTERACTIVE_CLASS
        : INTERACTIVE_CLASS
      : '',
    interactive && disabled ? DISABLED_CLASS : '',
    className ?? '',
  ]
    .filter((part) => part !== '')
    .join(' ');
  const iconNode = Icon ? (
    <Icon
      key="icon"
      size="sm"
      className={selected === true ? 'shrink-0' : 'shrink-0 fg-secondary'}
      aria-hidden
    />
  ) : null;
  const text = (
    <span key="text" className="min-w-0 truncate">
      {children}
    </span>
  );
  const name =
    removeLabel ??
    (typeof children === 'string' ? `Remove ${children}` : 'Remove');
  const chip = (
    <span
      data-chip=""
      data-forced-state={
        forcedState === 'remove-hover' ? undefined : forcedState
      }
      data-testid={testId}
      className={rootClass}
    >
      {onClick ? (
        <button
          type="button"
          data-chip-main=""
          data-testid={actionTestId}
          aria-pressed={expanded === undefined ? selected : undefined}
          aria-expanded={expanded}
          aria-haspopup={hasPopup}
          aria-describedby={describedBy}
          className={`${MAIN_CLASS} ${startPadding} ${endPadding}`}
          onClick={onClick}
          disabled={disabled}
        >
          {iconNode}
          {text}
        </button>
      ) : (
        [iconNode, text]
      )}
      {remove ? (
        <button
          type="button"
          aria-label={name}
          data-testid={removeTestId}
          data-forced-state={
            forcedState === 'remove-hover' ? 'hover' : undefined
          }
          className={REMOVE_CLASS}
          onClick={remove}
          disabled={disabled}
        >
          <CloseIcon size="sm" aria-hidden />
        </button>
      ) : null}
    </span>
  );
  if (title === undefined) return chip;
  return (
    <Tooltip label={title} className="max-w-full">
      {chip}
    </Tooltip>
  );
}
