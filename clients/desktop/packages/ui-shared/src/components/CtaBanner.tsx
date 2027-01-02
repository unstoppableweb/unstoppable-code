'use client';

import { type JSX, type ReactNode, useCallback, useRef, useState } from 'react';
import { Button } from '../primitives/Button';
import { Menu, type MenuPlacement } from '../primitives/Menu';
import { ToastCardNotice } from '../primitives/ToastNotice';

export interface CtaBannerProps {
  icon?: ReactNode;
  message: string;
  actionLabel: string;
  onDismiss: () => void;
  dismissAriaLabel?: string;
  children: ReactNode;
  popoverAriaLabel: string;
  popoverPlacement?: MenuPlacement;
  onPopoverOpenChange?: (open: boolean) => void;
  'data-testid'?: string;
}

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
