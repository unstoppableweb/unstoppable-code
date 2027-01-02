import { forwardRef, type JSX, type MouseEvent, type ReactNode } from 'react';
import type { ModelLibraryAccess } from '@canopy/protocol/models';
import {
  PickerOption,
  type PickerOptionProps,
} from '../primitives/PickerParts';
import {
  MODEL_LIBRARY_UNLOCK_HINTS,
  MODEL_LIBRARY_UNLOCK_LABELS,
} from './creditsPromptCopy';

export interface ModelRowLock {
  readonly hint: string;
  readonly label: string;
}

export interface LockedModelRowLock {
  readonly lock: ModelRowLock;
  readonly onActivate: () => void;
  readonly keepsOrder?: boolean;
}

export function modelLibraryRowLock(
  access: ModelLibraryAccess | undefined,
): ModelRowLock | undefined {
  if (access === undefined || access === 'unlocked') return undefined;
  return {
    hint: MODEL_LIBRARY_UNLOCK_HINTS[access],
    label: MODEL_LIBRARY_UNLOCK_LABELS[access],
  };
}

export interface LockedModelRowProps extends Omit<
  PickerOptionProps,
  'role' | 'aria-checked' | 'onClick'
> {
  readonly lock: ModelRowLock;
  readonly onActivate: (event: MouseEvent<HTMLButtonElement>) => void;
  readonly hintId: string;
  readonly cueTestId: string;
  readonly trailing?: ReactNode;
}

export const LockedModelRow = forwardRef<
  HTMLButtonElement,
  LockedModelRowProps
>(function LockedModelRow(
  {
    lock,
    onActivate,
    hintId,
    cueTestId,
    trailing,
    children,
    'aria-describedby': describedBy,
    ...rowProps
  },
  ref,
): JSX.Element {
  const label = lock.label.trim() || undefined;
  return (
    <PickerOption
      {...rowProps}
      ref={ref}
      role="menuitem"
      data-locked="true"
      aria-describedby={describedBy ? `${hintId} ${describedBy}` : hintId}
      onClick={onActivate}
    >
      {children}
      {label ? (
        <span
          aria-hidden="true"
          className="-mx-2 -my-2 inline-flex shrink-0 items-center self-stretch px-2 py-2"
        >
          <span
            className="shrink-0 text-2xs fg-secondary"
            data-testid={cueTestId}
          >
            {label}
          </span>
        </span>
      ) : null}
      {trailing}
      <span id={hintId} className="sr-only">
        {lock.hint}
      </span>
    </PickerOption>
  );
});

LockedModelRow.displayName = 'LockedModelRow';
