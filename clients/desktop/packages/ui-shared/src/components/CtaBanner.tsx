'use client';

import { type JSX, type ReactNode, useCallback, useRef, useState } from 'react';
import { Button } from '../primitives/Button';
import { Menu, type MenuPlacement } from '../primitives/Menu';
import { ToastCardNotice } from '../primitives/ToastNotice';

export interface CtaBannerProps {
  /** Optional leading glyph. Sized by the caller; rendered as-is. */
  icon?: ReactNode;
  /** The card's copy. */
  message: string;
  /** Label for the primary action button that opens the popover. */
  actionLabel: string;
  onDismiss: () => void;
  dismissAriaLabel?: string;
  /** Popover body. Rendered only while the popover is open. */
  children: ReactNode;
  popoverAriaLabel: string;
  popoverPlacement?: MenuPlacement;
  onPopoverOpenChange?: (open: boolean) => void;
  'data-testid'?: string;
}

/**
 * Generic dismissible CTA with a rich anchored popover, drawn as a toast card.
 *
 * Mounts inside the in-app notification stack alongside `GuestUpgradeNudge`
 * and the toasts, so it uses `ToastCardNotice` — the toast's card and layout —
 * and reads as one of the toasts beside it, following the user's corner
 * placement preference.
 *
 * **No auto-dismiss.** Unlike the toasts it sits next to, this card never
 * schedules its own removal — visibility is entirely the caller's, via
 * `onDismiss` plus whatever gate the adapter applies. A toast that expires is
 * recoverable from notification history; this card has no history entry, so a
 * timeout would be a silent loss, and auto-hiding would fight the popover by
 * yanking a QR code out from under a phone camera mid-scan. Do not add a
 * `durationMs` prop or an internal timer here; a future consumer that wants
 * toast-like expiry owns that timer itself.
 *
 * Popover open state lives here (`useState`); callers only observe it through
 * `onPopoverOpenChange`. Interaction state inside ui-shared is established
 * precedent (`Menu`, `Sheet`).
 *
 * `Menu` owns dismissal (Escape, outside click), the z-layer
 * (`--layer-floating-menu`), and focus restore back to the action button. Do
 * not add a second Escape path. Collision flipping means the default
 * `top-center` placement resolves itself for top-corner notification
 * placements without any plumbing here.
 *
 * Dismissing drops focus to `<body>`, which is accepted: the card is an
 * unsolicited interruption in a notification stack, not a navigation step, so
 * there is no "place" in the tab order to return the user to. `Menu`
 * still restores focus to the action button when only the popover closes.
 *
 * `interaction="manual"` alone would leave the popover pointer-only — it keeps
 * focus on the trigger and closes on any Tab — so this opts into `trapFocus`
 * (focus lands inside on open, Tab cycles within) and hands `Menu` the
 * card as the outside-press boundary so the card's close button still fires
 * on the first click while the popover is open.
 */
export function CtaBanner({
  icon,
  message,
  actionLabel,
  onDismiss,
  dismissAriaLabel = 'Dismiss',
  children,
  popoverAriaLabel,
  popoverPlacement = 'top-center',
  onPopoverOpenChange,
  'data-testid': dataTestId,
}: CtaBannerProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const actionRef = useRef<HTMLButtonElement | null>(null);
  // The card's controls are siblings of the popover trigger, so without this
  // boundary an open popover reads a press on the close button as an outside
  // dismiss: it closes AND swallows the click, and `onDismiss` never fires.
  const bannerRef = useRef<HTMLDivElement | null>(null);

  const handleOpenChange = useCallback(
    (next: boolean): void => {
      setOpen(next);
      onPopoverOpenChange?.(next);
    },
    [onPopoverOpenChange],
  );

  return (
    <div ref={bannerRef} className="animate-slide-up">
      <ToastCardNotice
        {...(icon === undefined ? {} : { icon })}
        onDismiss={onDismiss}
        dismissLabel={dismissAriaLabel}
        {...(dataTestId === undefined
          ? {}
          : {
              'data-testid': dataTestId,
              dismissTestId: `${dataTestId}-dismiss`,
            })}
        actions={
          <Button
            ref={actionRef}
            variant="primary"
            size="sm"
            data-testid={dataTestId ? `${dataTestId}-action` : undefined}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => handleOpenChange(!open)}
          >
            {actionLabel}
          </Button>
        }
      >
        {message}
      </ToastCardNotice>
      <Menu
        open={open}
        onOpenChange={handleOpenChange}
        anchorRef={actionRef}
        placement={popoverPlacement}
        interaction="manual"
        trapFocus
        outsidePressBoundaryRef={bannerRef}
        role="dialog"
        aria-label={popoverAriaLabel}
        data-testid={dataTestId ? `${dataTestId}-popover` : undefined}
      >
        {children}
      </Menu>
    </div>
  );
}
