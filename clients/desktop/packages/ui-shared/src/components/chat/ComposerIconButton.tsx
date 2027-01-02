'use client';

import { Button, ControlButton, type ButtonInk } from '../../primitives/Button';
import {
  forwardRef,
  type ButtonHTMLAttributes,
  type JSX,
  type ReactNode,
} from 'react';

export type ComposerIconButtonTone =
  | 'default'
  | 'strong'
  | 'pending'
  | 'warning'
  | 'destructive';

const TONE_INKS: Record<
  Exclude<ComposerIconButtonTone, 'destructive'>,
  ButtonInk
> = {
  default: 'default',
  strong: 'primary',
  pending: 'static',
  warning: 'warning',
};

interface ComposerIconButtonProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'className'
> {
  constrainLabel?: boolean;
  children: ReactNode;
  wide?: boolean;
  autoWidth?: boolean;
  tone?: ComposerIconButtonTone;
  active?: boolean;
}

export const ComposerIconButton = forwardRef<
  HTMLButtonElement,
  ComposerIconButtonProps
>(function ComposerIconButton(
  {
    children,
    wide = false,
    autoWidth = false,
    tone = 'default',
    active = false,
    constrainLabel = false,
    'aria-label': ariaLabel,
    ...props
  },
  ref,
): JSX.Element {
  if (wide || autoWidth) {
    return (
      <ControlButton
        ref={ref}
        aria-label={ariaLabel}
        data-composer-icon-button="true"
        presentation="composer-toolbar-chip"
        appearance={{
          variant: 'capsule',
          tight: wide,
          active,
          activeTone: tone === 'warning' ? 'warning' : 'accent',
          ink:
            tone === 'strong'
              ? 'primary'
              : tone === 'warning'
                ? 'warning'
                : 'secondary',
        }}
        className={constrainLabel ? 'max-w-48' : undefined}
        {...props}
      >
        {children}
      </ControlButton>
    );
  }
  return (
    <Button
      ref={ref}
      size="md"
      iconOnly
      {...(tone === 'destructive'
        ? { variant: 'ghost-destructive' }
        : { variant: 'ghost', ink: TONE_INKS[tone] })}
      on={active}
      aria-label={ariaLabel ?? ''}
      data-composer-icon-button="true"
      touchArea="grown-with-icon"
      {...props}
    >
      {children}
    </Button>
  );
});

ComposerIconButton.displayName = 'ComposerIconButton';
