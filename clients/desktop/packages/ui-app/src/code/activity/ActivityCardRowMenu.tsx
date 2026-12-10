'use client';

import { useRef, useState, type JSX, type ReactNode } from 'react';
import {
  ActionMenuItems,
  ActionMenuRowStyle,
  Menu,
  MenuPointAnchor,
  type ActionMenuItem,
} from '@canopy/ui-shared/components';

/** Opens the row's menu under an element (the row a click or key came from). */
export type OpenActivityCardRowMenu = (anchor: HTMLElement) => void;

/**
 * A card row's secondary actions (Copy, Remove) as a right-click menu, so
 * the row keeps the card's plain look while the actions its panel row held
 * on a menu button stay reachable. The context-menu key and Shift+F10 open
 * it from a focused row; a row with no click of its own can open it on
 * click through the `children` function. With no items it renders the row
 * alone.
 */
export function ActivityCardRowMenu({
  items,
  testId,
  children,
}: {
  readonly items: readonly ActionMenuItem[];
  readonly testId?: string;
  readonly children:
    | ReactNode
    | ((openMenu: OpenActivityCardRowMenu | undefined) => ReactNode);
}): JSX.Element {
  const [point, setPoint] = useState<{
    readonly x: number;
    readonly y: number;
    readonly ownerDocument: Document;
  } | null>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  if (items.length === 0) {
    return (
      <>{typeof children === 'function' ? children(undefined) : children}</>
    );
  }
  const openMenu: OpenActivityCardRowMenu = (anchor) => {
    const rect = anchor.getBoundingClientRect();
    setPoint({
      x: rect.left,
      y: rect.bottom,
      ownerDocument: anchor.ownerDocument,
    });
  };
  return (
    <div
      onKeyDown={(event): void => {
        if (
          event.key !== 'ContextMenu' &&
          !(event.key === 'F10' && event.shiftKey)
        ) {
          return;
        }
        event.preventDefault();
        openMenu(
          event.target instanceof HTMLElement
            ? event.target
            : event.currentTarget,
        );
      }}
      onContextMenu={(event): void => {
        event.preventDefault();
        setPoint({
          x: event.clientX,
          y: event.clientY,
          ownerDocument: event.currentTarget.ownerDocument,
        });
      }}
    >
      {typeof children === 'function' ? children(openMenu) : children}
      {point === null ? null : (
        <>
          <MenuPointAnchor
            ref={anchorRef}
            x={point.x}
            y={point.y}
            ownerDocument={point.ownerDocument}
          />
          <Menu
            open
            onOpenChange={(open): void => {
              if (!open) setPoint(null);
            }}
            anchorRef={anchorRef}
            placement="bottom-left"
            interaction="menu"
            data-testid={testId}
          >
            <ActionMenuRowStyle>
              <ActionMenuItems
                items={items}
                onSelect={(item): void => {
                  setPoint(null);
                  item.onSelect?.();
                }}
              />
            </ActionMenuRowStyle>
          </Menu>
        </>
      )}
    </div>
  );
}
