'use client';

import { useId, useRef, useState, type JSX } from 'react';
import {
  ArchiveIcon,
  MoreHorizontalIcon,
  RefreshIcon,
  TrashIcon,
  TrashPermanentlyIcon,
} from '../icons/AppIcons';
import { menuDismissalSwallowsClick } from '../lib/menu-open-body-flag';
import { ActionMenuRowStyle } from '../primitives/ActionMenuItems';
import { ARCHIVED_ROW_ACTIONS_VISIBLE_WIDE } from './ArchivedOverviewRow';
import { Button } from '../primitives/Button';
import {
  MenuDivider,
  MenuItem,
  MenuItemIcon,
  MenuLabel,
} from '../primitives/MenuItem';
import { MENU_GAP, Menu } from '../primitives/Menu';

export interface ArchivedRowActionsMenuProps {
  itemName: string;
  archived: boolean;
  busy?: boolean;
  restoreBlockedReason?: string;
  onRestore: () => void;
  onToggleState: () => void;
  onDeletePermanently: () => void;
  testIdPrefix: string;
  triggerClassName?: string;
}

export function ArchivedRowActionsMenu({
  itemName,
  archived,
  busy = false,
  restoreBlockedReason,
  onRestore,
  onToggleState,
  onDeletePermanently,
  testIdPrefix,
  triggerClassName = ARCHIVED_ROW_ACTIONS_VISIBLE_WIDE,
}: ArchivedRowActionsMenuProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const reasonId = useId();
  const restoreBlocked = restoreBlockedReason !== undefined;
  return (
    <>
      <span
        className={`inline-flex pointer-events-none opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 ${triggerClassName} ${
          open ? 'pointer-events-auto opacity-100' : ''
        }`}
      >
        <Button
          ref={triggerRef}
          variant="ghost"
          size="sm"
          iconOnly
          aria-label={`More actions for ${itemName}`}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          data-testid={`${testIdPrefix}-actions`}
          onPointerDown={(event) => {
            if (
              !open &&
              menuDismissalSwallowsClick(
                event.currentTarget.ownerDocument,
                event.target,
              )
            )
              setOpen(true);
          }}
          onClick={(event) => {
            event.stopPropagation();
            setOpen((value) => !value);
          }}
        >
          <MoreHorizontalIcon size="sm" aria-hidden="true" />
        </Button>
      </span>
      <Menu
        id={menuId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={triggerRef}
        placement="bottom-right"
        gap={MENU_GAP}
        interaction="menu"
        aria-label={`Actions for ${itemName}`}
        data-testid={`${testIdPrefix}-menu`}
        className="w-48"
        onClick={(event) => event.stopPropagation()}
      >
        <ActionMenuRowStyle>
          <MenuItem
            disabled={busy || restoreBlocked}
            aria-describedby={restoreBlocked ? reasonId : undefined}
            data-testid={`${testIdPrefix}-restore`}
            onClick={() => {
              setOpen(false);
              onRestore();
            }}
          >
            <MenuItemIcon>
              <RefreshIcon />
            </MenuItemIcon>
            Restore
          </MenuItem>
          {restoreBlocked && (
            <MenuLabel
              id={reasonId}
              role="note"
              data-testid={`${testIdPrefix}-restore-reason`}
              className="whitespace-normal"
            >
              {restoreBlockedReason}
            </MenuLabel>
          )}
          <MenuDivider />
          <MenuItem
            disabled={busy}
            data-testid={`${testIdPrefix}-state`}
            onClick={() => {
              setOpen(false);
              onToggleState();
            }}
          >
            <MenuItemIcon>
              {archived ? <TrashIcon /> : <ArchiveIcon />}
            </MenuItemIcon>
            {archived ? 'Delete' : 'Archive'}
          </MenuItem>
          <MenuItem
            tone="destructive"
            disabled={busy}
            data-testid={`${testIdPrefix}-delete`}
            onClick={() => {
              setOpen(false);
              onDeletePermanently();
            }}
          >
            <MenuItemIcon>
              <TrashPermanentlyIcon />
            </MenuItemIcon>
            Delete permanently
          </MenuItem>
        </ActionMenuRowStyle>
      </Menu>
    </>
  );
}
