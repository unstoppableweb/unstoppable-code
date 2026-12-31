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
  /**
   * The file's "open elsewhere" rows (open in the browser, reveal, open with
   * the default application, download). A row that can't apply is left out;
   * with none left, nothing renders.
   */
  readonly actions: readonly ActionMenuItem<string>[];
  /**
   * Identifies the open file. A menu opened for one file closes when the
   * viewer moves to another and stays closed on returning (CAN-8480).
   */
  readonly fileKey: string;
}

/**
 * The file viewer header's ⋯ (CAN-8480). Content headers end
 * `[Share] [⋯]` before panel chrome, as the in-app browser's bar does, so
 * the ⋯ trails here, unlike the detail bar's leading `DetailMoreMenu`. Both
 * hosts mount it: desktop lists the open and reveal rows and a cloud
 * deliverable's Download, the web a cloud file's Download.
 */
export function FileViewerMoreMenu({
  actions,
  fileKey,
}: FileViewerMoreMenuProps): JSX.Element | null {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [openFor, setOpenFor] = useState<string | null>(null);
  // Reset during render: a menu opened for another file, or left open while
  // its rows emptied, must not reopen.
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
    // Close and refocus first, so anything the row opens returns focus to ⋯.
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
        // As wide as its rows need, like the browser bar's ⋯.
        className="w-max min-w-45 max-w-[calc(100vw-16px)]"
      >
        <ActionMenuRowStyle>
          <ActionMenuItems items={actions} onSelect={selectItem} />
        </ActionMenuRowStyle>
      </Menu>
    </>
  );
}
