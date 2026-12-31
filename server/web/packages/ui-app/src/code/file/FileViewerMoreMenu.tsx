import { useRef, useState, type JSX } from 'react';
import {
  ActionMenuItems,
  ActionMenuRowStyle,
  HeaderActionButton,
  Menu,
  MENU_GAP,
  type ActionMenuItem,
} from '@canopy/ui-shared/components';
import { MoreHorizontalIcon } from '@canopy/ui-shared/icons/AppIcons';

export interface FileViewerMoreMenuProps {
  readonly actions: readonly ActionMenuItem<string>[];
  readonly fileKey: string;
}

export function FileViewerMoreMenu({
  actions,
  fileKey,
}: FileViewerMoreMenuProps): JSX.Element | null {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [openFor, setOpenFor] = useState<string | null>(null);
  if (openFor !== null && (openFor !== fileKey || actions.length === 0)) {
    setOpenFor(null);
  }
  const open = openFor === fileKey && actions.length > 0;
  const setOpen = (next: boolean): void => {
    setOpenFor(next ? fileKey : null);
  };
  if (actions.length === 0) return null;

  const selectItem = (item: ActionMenuItem<string>): void => {
    if (item.disabled) return;
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
    item.onSelect?.();
  };

  return (
    <>
      <HeaderActionButton
        ref={triggerRef}
        stateStyle="toolbar"
        iconOnly
        tone="neutral"
        aria-label="More file actions"
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="file-viewer-more"
        onClick={(): void => setOpen(!open)}
      >
        <MoreHorizontalIcon size={16} aria-hidden="true" />
      </HeaderActionButton>
      <Menu
        open={open}
        onOpenChange={setOpen}
        anchorRef={triggerRef}
        placement="bottom-right"
        interaction="menu"
        gap={MENU_GAP}
        aria-label="More file actions"
        data-testid="file-viewer-more-menu"
        className="w-max min-w-45 max-w-[calc(100vw-16px)]"
      >
        <ActionMenuRowStyle>
          <ActionMenuItems items={actions} onSelect={selectItem} />
        </ActionMenuRowStyle>
      </Menu>
    </>
  );
}
