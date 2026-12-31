import { useId, useRef, type JSX, type ReactNode } from 'react';
import { MoreHorizontalIcon } from '../../icons/AppIcons';
import { Button } from '../../primitives/Button';
import { CLEAN_ICON_BUTTON_VARIANT } from '../chat-look';
import {
  MenuRowStyleProvider,
  QUIET_MENU_ROW_STYLE,
} from '../../primitives/MenuItem';
import { MENU_GAP, Menu } from '../../primitives/Menu';
import { TurnFeedbackAsMenuItemsContext } from '../TurnFeedbackControl';
import { Tooltip } from '../../primitives/Tooltip';

export function TurnMoreMenu({
  open,
  onOpenChange,
  children,
  label = 'More actions',
  dataTestId = 'turn-more-actions',
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
  label?: string;
  dataTestId?: string;
}): JSX.Element {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  return (
    <>
      <Tooltip label={label} suppressed={open}>
        <Button
          ref={triggerRef}
          variant={CLEAN_ICON_BUTTON_VARIANT}
          size="sm"
          iconOnly
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          data-testid={dataTestId}
          data-open={open ? '' : undefined}
          onClick={(event): void => {
            event.stopPropagation();
            onOpenChange(!open);
          }}
        >
          <MoreHorizontalIcon size="sm" aria-hidden="true" />
        </Button>
      </Tooltip>
      <Menu
        id={menuId}
        open={open}
        onOpenChange={onOpenChange}
        anchorRef={triggerRef}
        placement="bottom-left"
        gap={MENU_GAP}
        interaction="menu"
        aria-label={label}
        data-testid={`${dataTestId}-menu`}
        className="w-max min-w-48"
        onClick={(event): void => {
          event.stopPropagation();
          if (
            event.target instanceof Element &&
            event.target.closest('[role^="menuitem"]') !== null
          )
            onOpenChange(false);
        }}
      >
        <MenuRowStyleProvider value={QUIET_MENU_ROW_STYLE}>
          <TurnFeedbackAsMenuItemsContext.Provider value>
            {children}
          </TurnFeedbackAsMenuItemsContext.Provider>
        </MenuRowStyleProvider>
      </Menu>
    </>
  );
}
