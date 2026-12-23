'use client';

import { ControlButton } from '../primitives/Button';
import {
  useId,
  type ButtonHTMLAttributes,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import { MoreHorizontalIcon } from '../icons/AppIcons';
import { Dot } from '../primitives/Badge';
import { ActionMenuRowStyle } from '../primitives/ActionMenuItems';
import { Menu } from '../primitives/Menu';
import { SidebarNavRow } from './SidebarNavRow';
import { SIDEBAR_LIST_ICON_CLASSNAME } from '../primitives/sidebar-item-classes';
import { Tooltip } from '../primitives/Tooltip';

export interface SidebarMoreControlProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly children: ReactNode;
  readonly triggerTestId: string;
  readonly menuTestId: string;
  readonly onboardingAnchor?: string;
  readonly compact?: boolean;
  readonly touchTarget?: 'coarse' | 'always' | 'none';
  readonly menuSize?: 'sidebar' | 'content';
  /** A landmark only where the control is a distinct navigation region. */
  readonly landmarkLabel?: string;
  /**
   * Something new behind the menu that the sidebar no longer shows
   * (CAN-10740: a hidden "Shared with you" section): the unread dot, named
   * by this label.
   */
  readonly attentionLabel?: string;
}

/** Shared trigger and focus lifecycle; destinations remain owned by the caller. */
export function SidebarMoreControl({
  open,
  onOpenChange,
  triggerRef,
  children,
  triggerTestId,
  menuTestId,
  onboardingAnchor,
  compact = false,
  touchTarget = 'coarse',
  menuSize = 'content',
  landmarkLabel,
  attentionLabel,
}: SidebarMoreControlProps): JSX.Element {
  const dot =
    attentionLabel === undefined ? null : (
      <Dot
        tone="unread"
        label={attentionLabel}
        className={compact ? 'absolute right-0.5 top-0.5' : 'ml-auto'}
        data-testid={`${triggerTestId}-attention`}
      />
    );
  const menuId = useId();
  const triggerProps = {
    ref: triggerRef,
    onClick: (): void => onOpenChange(!open),
    'data-testid': triggerTestId,
    'data-onboarding-anchor': onboardingAnchor,
    'aria-haspopup': 'menu',
    'aria-expanded': open,
    'aria-controls': open ? menuId : undefined,
  } satisfies ButtonHTMLAttributes<HTMLButtonElement> & {
    ref: RefObject<HTMLButtonElement | null>;
    'data-testid': string;
    'data-onboarding-anchor': string | undefined;
  };
  const control = (
    <>
      {compact ? (
        <Tooltip
          label={
            attentionLabel === undefined ? 'More' : `More, ${attentionLabel}`
          }
        >
          <ControlButton
            {...triggerProps}
            type="button"
            // The dot's own label sits inside a control whose name replaces it.
            aria-label={
              attentionLabel === undefined ? 'More' : `More, ${attentionLabel}`
            }
            presentation="sidebar-icon"
            appearance={{}}
          >
            <span
              className={`relative ${SIDEBAR_LIST_ICON_CLASSNAME} fg-secondary`}
            >
              <MoreHorizontalIcon size={16} />
              {dot}
            </span>
          </ControlButton>
        </Tooltip>
      ) : (
        <SidebarNavRow
          {...triggerProps}
          icon={<MoreHorizontalIcon size={16} />}
          touchTarget={touchTarget}
        >
          More
          {dot}
        </SidebarNavRow>
      )}
      <Menu
        id={menuId}
        open={open}
        onOpenChange={onOpenChange}
        anchorRef={triggerRef}
        placement="bottom-left"
        aria-label="More"
        data-testid={menuTestId}
        className={menuSize === 'sidebar' ? 'w-56' : 'min-w-48'}
      >
        {/* The destinations take the action-menu rows (small text, tertiary
            icons), like every other row menu. */}
        <ActionMenuRowStyle>{children}</ActionMenuRowStyle>
      </Menu>
    </>
  );
  return landmarkLabel ? (
    <nav aria-label={landmarkLabel} className="relative">
      {control}
    </nav>
  ) : (
    <div className="relative">{control}</div>
  );
}
