'use client';

import type { JSX, ReactNode, Ref } from 'react';
import { ChevronDownIcon } from '../icons/AppIcons';
import { Button } from '../primitives/Button';

export interface SettingsFieldButtonProps {
  readonly children: ReactNode;
  readonly onClick: () => void;
  readonly disabled?: boolean;
  readonly ref?: Ref<HTMLButtonElement>;
  readonly 'aria-label': string;
  readonly 'data-testid'?: string;
}

export function SettingsFieldButton({
  children,
  onClick,
  disabled = false,
  ref,
  'aria-label': ariaLabel,
  'data-testid': dataTestId,
}: SettingsFieldButtonProps): JSX.Element {
  return (
    <Button
      ref={ref}
      size="field"
      variant="secondary"
      className="w-full"
      aria-haspopup="dialog"
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={onClick}
      data-testid={dataTestId}
    >
      <span className="min-w-0 flex-1 truncate text-left">{children}</span>
      <ChevronDownIcon size={14} aria-hidden="true" className="fg-tertiary" />
    </Button>
  );
}
