'use client';

import { ControlButton } from '../primitives/Button';
import {
  forwardRef,
  type ButtonHTMLAttributes,
  type JSX,
  type ReactNode,
  type Ref,
} from 'react';
import { FoldReveal } from './FoldReveal';

import { ChevronDownMediumIcon } from '../icons/AppIcons';

// The fold threshold and rendered slot must agree at every browser font size.
const TRIGGER_ICON_GAP_PX = 6;
export const TRIGGER_ICON_SLOT_PX = 16 + TRIGGER_ICON_GAP_PX;

export interface ModelPickerTriggerControlProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: ReactNode;
  label: string;
  labelRef?: Ref<HTMLSpanElement>;
  labelClassName?: string;
  variant?: 'capsule' | 'compact';
  compact?: boolean;
  hideLabel?: boolean;
  hideChevron?: boolean;
  foldIcon?: boolean;
  iconFolded?: boolean;
  /**
   * The model can't run for this account (CAN-6444). The label takes the
   * warning ink; the caller swaps the icon for a warning glyph and says why in
   * the tooltip, so color never carries the state alone.
   */
  unavailable?: boolean;
}

/** The shared model capsule, including read-only/managed projections without a catalog. */
export const ModelPickerTriggerControl = forwardRef<
  HTMLButtonElement,
  ModelPickerTriggerControlProps
>(function ModelPickerTriggerControl(
  {
    icon,
    label,
    labelRef,
    labelClassName,
    variant = 'capsule',
    compact = false,
    hideLabel = false,
    hideChevron = false,
    foldIcon = false,
    iconFolded = false,
    unavailable = false,
    ...props
  },
  ref,
): JSX.Element {
  return (
    <ControlButton
      ref={ref}
      type="button"
      data-unavailable={unavailable ? 'true' : undefined}
      presentation="composer-toolbar-chip"
      appearance={{
        variant: variant === 'capsule' ? 'capsule' : 'chip',
        tight: compact,
        shrinks: true,
        ink: unavailable ? 'warning' : 'primary',
      }}
      {...props}
    >
      {foldIcon ? (
        // Center smaller glyphs in the provider icon's 16px slot so they
        // line up with the composer +. The fold cancels the button gap and
        // takes the 6px gap with it when it closes.
        <FoldReveal
          open={!iconFolded}
          className={variant === 'capsule' && !compact ? '-mr-1.5' : '-mr-1'}
        >
          <span
            className="flex shrink-0 justify-center"
            style={{
              width: TRIGGER_ICON_SLOT_PX,
              paddingRight: TRIGGER_ICON_GAP_PX,
            }}
          >
            {icon}
          </span>
        </FoldReveal>
      ) : (
        icon
      )}
      {!hideLabel && (
        <span
          ref={labelRef}
          // Long names stop at 12rem unless the host sets its own width.
          className={`min-w-0 truncate ${labelClassName ?? 'max-w-48'}`}
        >
          {label}
        </span>
      )}
      {hideChevron ? null : (
        <ChevronDownMediumIcon
          size="sm"
          className={
            variant === 'capsule' ? 'shrink-0 fg-quaternary' : 'shrink-0'
          }
        />
      )}
    </ControlButton>
  );
});
