'use client';

import type { JSX, ReactNode, RefObject } from 'react';
import { Menu, type MenuProps } from '../primitives/Menu';

export interface ComposerSuggestionMenuProps {
  readonly open: boolean;
  readonly onDismiss: () => void;
  readonly anchorRef: RefObject<HTMLElement | null>;
  readonly boundaryRef?: RefObject<HTMLElement | null>;
  readonly composerRef?: RefObject<HTMLElement | null>;
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
  readonly allowFlip?: boolean;
  readonly role?: MenuProps['role'];
  readonly 'aria-label': string;
  readonly 'data-testid'?: string;
  readonly heightLimit?: number;
  readonly children: ReactNode;
}

export function ComposerSuggestionMenu({
  open,
  onDismiss,
  anchorRef,
  boundaryRef,
  composerRef,
  returnFocusRef,
  allowFlip = true,
  role = 'dialog',
  'aria-label': ariaLabel,
  'data-testid': dataTestId,
  heightLimit = 280,
  children,
}: ComposerSuggestionMenuProps): JSX.Element {
  return (
    <Menu
      open={open}
      onOpenChange={(next) => {
        if (!next) onDismiss();
      }}
      anchorRef={anchorRef}
      {...(boundaryRef ? { outsidePressBoundaryRef: boundaryRef } : {})}
      {...(composerRef ? { outsidePressClickThroughRef: composerRef } : {})}
      {...(returnFocusRef ? { returnFocusRef } : {})}
      placement="top-left"
      interaction="manual"
      allowFlip={allowFlip}
      role={role}
      aria-label={ariaLabel}
      {...(dataTestId ? { 'data-testid': dataTestId } : {})}
      data-chat-cancel-shortcut-ignore
      motion="none"
      className="flex w-[var(--floating-menu-anchor-width)] flex-col overflow-hidden"
      style={{ borderRadius: 'var(--radius-2xl)', paddingBlock: 0 }}
      heightLimit={heightLimit}
    >
      {children}
    </Menu>
  );
}
