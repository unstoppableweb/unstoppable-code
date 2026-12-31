'use client';

import {
  forwardRef,
  type ButtonHTMLAttributes,
  type JSX,
  type ReactNode,
} from 'react';
import { OPERATIONAL_STATUS_COLORS } from '../lib/operational-status-colors';
import {
  SIDEBAR_ITEM_SELECTED_CLASSNAME,
  SIDEBAR_LIST_ICON_CLASSNAME,
  SIDEBAR_NAV_ITEM_CLASSNAME,
  SIDEBAR_NAV_ITEM_IDLE_CLASSNAME,
  SIDEBAR_NAV_ROW_TRAILING_INSET_CLASSNAME,
} from '../primitives/sidebar-item-classes';

export type SidebarNavRowStatus = 'active' | 'unread' | 'success' | 'failed';

export interface SidebarNavRowProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'children'
> {
  readonly icon: ReactNode;
  readonly children: ReactNode;
  readonly selected?: boolean;
  readonly tone?: 'default' | 'secondary';
  readonly status?: SidebarNavRowStatus;
  readonly iconClassName?: string;
  readonly touchTarget?: 'coarse' | 'always' | 'none';
  readonly shortcut?: string;
}

export const SidebarNavRow = forwardRef<HTMLButtonElement, SidebarNavRowProps>(
  function SidebarNavRow(
    {
      icon,
      children,
      selected = false,
      tone = 'default',
      status,
      iconClassName = '',
      touchTarget = 'coarse',
      shortcut,
      className = '',
      type = 'button',
      ...buttonProps
    },
    ref,
  ): JSX.Element {
    const stateClassName =
      selected && tone !== 'secondary'
        ? SIDEBAR_ITEM_SELECTED_CLASSNAME
        : SIDEBAR_NAV_ITEM_IDLE_CLASSNAME;
    const iconInkClassName =
      status === undefined
        ? selected && tone !== 'secondary'
          ? 'fg-primary'
          : 'fg-secondary'
        : OPERATIONAL_STATUS_COLORS[status].foreground;

    const touchClassName =
      touchTarget === 'always'
        ? 'min-h-11'
        : touchTarget === 'coarse'
          ? 'pointer-coarse:min-h-11'
          : '';
    const disabledClassName =
      'disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent';
    return (
      <button
        {...buttonProps}
        ref={ref}
        type={type}
        data-sidebar-nav-row=""
        className={`group/nav-row ${SIDEBAR_NAV_ITEM_CLASSNAME} ${touchClassName} ${stateClassName} ${disabledClassName}${className ? ` ${className}` : ''}`}
      >
        <span
          className={`${SIDEBAR_LIST_ICON_CLASSNAME} ${iconInkClassName}${iconClassName ? ` ${iconClassName}` : ''}`}
        >
          {icon}
        </span>
        {children}
        {shortcut !== undefined && shortcut !== '' && (
          <span
            aria-hidden="true"
            data-testid="sidebar-row-shortcut"
            className={`ml-auto shrink-0 pl-2 ${SIDEBAR_NAV_ROW_TRAILING_INSET_CLASSNAME} text-xs tabular-nums fg-quaternary opacity-0 transition-opacity duration-150 motion-reduce:transition-none group-hover/nav-row:opacity-100 group-focus-visible/nav-row:opacity-100`}
          >
            {shortcut}
          </span>
        )}
      </button>
    );
  },
);

SidebarNavRow.displayName = 'SidebarNavRow';
