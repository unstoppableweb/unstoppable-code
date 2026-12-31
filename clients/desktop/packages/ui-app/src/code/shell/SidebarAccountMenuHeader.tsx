'use client';

import type { JSX, ReactNode } from 'react';
import { MenuDivider, MenuLabel, Tooltip } from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

export interface SidebarAccountMenuHeaderProps {
  readonly name: string;
  readonly email: string;
  readonly children?: ReactNode;
}

export function SidebarAccountMenuHeader({
  name,
  email,
  children,
}: SidebarAccountMenuHeaderProps): JSX.Element {
  const label = email.trim() || name.trim();
  return (
    <>
      {label ? (
        <MenuLabel
          spacing="relaxed"
          data-testid="sidebar-account-menu-header-identity"
        >
          <Tooltip
            label={label}
            whenClipped
            tone="inverse"
            showOnTouch
            replayBlock
            className="max-w-full"
          >
            <span className={`${REPLAY_BLOCK_CLASS} truncate`}>{label}</span>
          </Tooltip>
        </MenuLabel>
      ) : null}
      {children ? (
        <div>
          {children}
          <MenuDivider className="only:hidden" />
        </div>
      ) : null}
    </>
  );
}
