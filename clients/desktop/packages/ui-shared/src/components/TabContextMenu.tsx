'use client';

import { useRef, useState, type JSX } from 'react';
import { Menu, MenuPointAnchor } from '../primitives/Menu';
import {
  ActionMenuItems,
  ActionMenuRowStyle,
  type ActionMenuItem,
} from '../primitives/ActionMenuItems';

export type TabContextMenuItem = ActionMenuItem;

export interface TabContextMenuProps {
  x: number;
  y: number;
  items: readonly TabContextMenuItem[];
  onClose: () => void;
  ownerDocument?: Document;
  dataTestId?: string;
  focusOnOpen?: boolean;
}

const VIEWPORT_PADDING = 4;

function isChoosable(item: TabContextMenuItem): boolean {
  return !item.disabled && item.onSelect !== undefined;
}

export function TabContextMenu({
  x,
  y,
  items,
  onClose,
  ownerDocument,
  dataTestId,
  focusOnOpen = false,
}: TabContextMenuProps): JSX.Element | null {
  const doc = ownerDocument ?? document;
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [opener] = useState(() => {
    const active = doc.activeElement;
    const view = doc.defaultView;
    return view !== null && active instanceof view.HTMLElement ? active : null;
  });
  const returnFocusRef = useRef<HTMLElement | null>(opener);

  if (!doc.body) return null;

  const selectItem = (item: TabContextMenuItem): void => {
    if (item.disabled || !item.onSelect) return;
    item.onSelect();
    if (item.role !== 'menuitemradio') onClose();
  };

  return (
    <>
      <MenuPointAnchor ref={anchorRef} x={x} y={y} ownerDocument={doc} />
      <Menu
        open
        onOpenChange={(open): void => {
          if (!open) onClose();
        }}
        anchorRef={anchorRef}
        anchorPoint={{ x, y }}
        ownerDocument={doc}
        returnFocusRef={returnFocusRef}
        closeOnWindowChange
        placement="bottom-left"
        gap={0}
        viewportPadding={VIEWPORT_PADDING}
        motion="none"
        focusOnOpen={focusOnOpen && items.some(isChoosable)}
        closeOnSelect={false}
        data-testid={dataTestId}
        className="min-w-45"
        onContextMenu={(event): void => event.preventDefault()}
      >
        <ActionMenuRowStyle>
          <ActionMenuItems items={items} onSelect={selectItem} />
        </ActionMenuRowStyle>
      </Menu>
    </>
  );
}
