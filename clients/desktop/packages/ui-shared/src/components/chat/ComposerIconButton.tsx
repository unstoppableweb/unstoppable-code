'use client';

import { Button, ControlButton, type ButtonInk } from '../../primitives/Button';
import {
  forwardRef,
  type ButtonHTMLAttributes,
  type JSX,
  type ReactNode,
} from 'react';

/**
 * Ink and hover surface. `default` rests in the secondary ink with a subtle
 * hover; `strong` rests in the primary ink, for a control that sits beside
 * the composer's primary-ink + (the microphone). `warning` and `destructive`
 * carry an intent. `pending` is a
 * control mid-transition (a microphone starting): the secondary ink with no
 * hover feedback, since the click will interrupt rather than act.
 */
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
  /** The toolbar chip with an icon and its disclosure, and no label. */
  wide?: boolean;
  /** The toolbar chip with an icon and a label. */
  autoWidth?: boolean;
  tone?: ComposerIconButtonTone;
  /**
   * The on state: light blue, or the tone's own wash. The + menu holding an
   * attention item is an active `warning`; the microphone listening is an
   * active `destructive`.
   */
  active?: boolean;
}

/**
 * A round icon control in the composer: the shared 32px icon-only `Button`,
 * with the tones the composer needs. With a label or a disclosure it is the
 * composer's 32px chip instead.
 */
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
      // On a touch screen the control grows to 44px (the touch floor) and its
      // icon to 20px, the regular Lucide size, so the glyph doesn't sit small
      // in the larger target.
      touchArea="grown-with-icon"
      {...props}
    >
      {children}
    </Button>
  );
});

ComposerIconButton.displayName = 'ComposerIconButton';
