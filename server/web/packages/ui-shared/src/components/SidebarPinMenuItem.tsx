import type { JSX } from 'react';
import { MenuItem, MenuItemIcon } from '../primitives/MenuItem';
import { PinIcon } from '../icons/AppIcons';

export interface SidebarPinMenuItemProps {
  pinned: boolean;
  onToggle: (pinned: boolean) => void;
  testId: string;
}

export function SidebarPinMenuItem({
  pinned,
  onToggle,
  testId,
}: SidebarPinMenuItemProps): JSX.Element {
  return (
    <MenuItem
      data-testid={testId}
      onClick={(event): void => {
        event.stopPropagation();
        onToggle(!pinned);
      }}
    >
      <MenuItemIcon>
        <PinIcon />
      </MenuItemIcon>
      <span className="truncate">{pinned ? 'Unpin' : 'Pin to top'}</span>
    </MenuItem>
  );
}
