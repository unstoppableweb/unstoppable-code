'use client';

import { useEffect, useRef, useState, type JSX } from 'react';
import { Button } from '../primitives/Button';
import { RailIconButton } from './RailIconButton';
import { MenuSurface } from '../primitives/MenuItem';
import { Menu } from '../primitives/Menu';
import {
  ActionMenuItems,
  type ActionMenuItem,
} from '../primitives/ActionMenuItems';
import type {
  WorktreeMenuItem,
  WorktreeMenuItemKey,
} from './WorktreeActionsMenu';
import {
  ArchiveIcon,
  CloseIcon,
  ListChecks,
  MoreHorizontalIcon,
  PinIcon,
  type AppIcon,
} from '../icons/AppIcons';

export interface SidebarSelectionHeaderActionsProps {
  readonly projects?: boolean;
  readonly allSelected: boolean;
  readonly onToggleAll: () => void;
  readonly onDone: () => void;
}

export function SidebarSelectionHeaderActions({
  projects,
  allSelected,
  onToggleAll,
  onDone,
}: SidebarSelectionHeaderActionsProps): JSX.Element {
  return (
    <span
      className={`ml-auto flex shrink-0 items-center gap-px ${projects ? 'translate-y-0.5' : ''}`}
      data-sidebar-selection-keeper=""
    >
      <RailIconButton
        icon={ListChecks}
        aria-label={allSelected ? 'Select none' : 'Select all'}
        aria-pressed={allSelected}
        onClick={onToggleAll}
      />
      <Button
        variant="ghost"
        size="compact"
        iconShape="nested"
        touchArea="contained"
        onClick={onDone}
      >
        Done
      </Button>
    </span>
  );
}

export interface SelectionToolbarInlineAction<K extends string> {
  readonly key: K;
  readonly icon: AppIcon;
}

export interface SelectionToolbarProps<K extends string> {
  readonly count: number;
  readonly items: readonly ActionMenuItem<K>[];
  readonly inline?: readonly SelectionToolbarInlineAction<K>[];
  readonly onCancel: () => void;
}

export function SelectionToolbar<K extends string>({
  count,
  items,
  inline = [],
  onCancel,
}: SelectionToolbarProps<K>): JSX.Element {
  const visible = count > 0;
  const [moreOpen, setMoreOpen] = useState(false);
  const [lastCount, setLastCount] = useState(count);
  const [lastItems, setLastItems] = useState(items);
  const anchor = useRef<HTMLButtonElement>(null);
  const presence = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (visible) {
      setLastCount(count);
      setLastItems(items);
    } else setMoreOpen(false);
  }, [visible, count, items]);
  useEffect(() => {
    const document = presence.current?.ownerDocument;
    if (!document) return;
    const setMotion = (event: Event): void => {
      if (presence.current)
        presence.current.dataset.motion =
          event.type === 'keydown' ? 'instant' : 'pointer';
    };
    document.addEventListener('keydown', setMotion, true);
    document.addEventListener('pointerdown', setMotion, true);
    return (): void => {
      document.removeEventListener('keydown', setMotion, true);
      document.removeEventListener('pointerdown', setMotion, true);
    };
  }, []);
  const displayedItems = visible ? items : lastItems;
  const inlineKeys = new Set<string>(inline.map((action) => action.key));
  const shown = inline.flatMap((action) => {
    const item = displayedItems.find((entry) => entry.key === action.key);
    return item ? [{ item, icon: action.icon }] : [];
  });
  const more = displayedItems
    .filter((item) => !inlineKeys.has(item.key))
    .map((item, index) => ({
      ...item,
      separatorBefore: index > 0 && item.separatorBefore === true,
    }));
  return (
    <div
      ref={presence}
      className="selection-toolbar-presence"
      data-state={visible ? 'open' : 'closed'}
      data-selection-keeper=""
      aria-hidden={!visible}
      inert={!visible}
    >
      <MenuSurface
        role="group"
        aria-label="Selection actions"
        padding="none"
        className="w-full"
      >
        <div className="flex h-9 items-center gap-px px-1 pointer-coarse:h-11">
          <span className="min-w-0 flex-1 truncate-fade pl-1.5 text-xs tabular-nums fg-secondary">
            {visible ? count : lastCount} selected
          </span>
          {more.length > 0 && (
            <RailIconButton
              ref={anchor}
              icon={MoreHorizontalIcon}
              aria-label="More actions"
              tooltipLabel={moreOpen ? '' : 'More actions'}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              coarsePointerTarget
              onClick={(): void => setMoreOpen((open) => !open)}
            />
          )}
          {shown.map(({ item, icon }) => (
            <RailIconButton
              key={item.key}
              icon={icon}
              aria-label={item.label}
              coarsePointerTarget
              disabled={item.disabled}
              onClick={(): void => item.onSelect?.()}
            />
          ))}
          <RailIconButton
            icon={CloseIcon}
            aria-label="Cancel selection"
            coarsePointerTarget
            onClick={onCancel}
          />
        </div>
      </MenuSurface>
      <Menu
        open={visible && moreOpen}
        onOpenChange={setMoreOpen}
        anchorRef={anchor}
        placement="top-right"
        role="menu"
        aria-label="More selection actions"
      >
        <ActionMenuItems<K>
          items={more}
          onSelect={(item): void => {
            if (item.role !== 'menuitemradio') setMoreOpen(false);
            item.onSelect?.();
          }}
        />
      </Menu>
    </div>
  );
}

const SIDEBAR_INLINE_ACTIONS: readonly SelectionToolbarInlineAction<WorktreeMenuItemKey>[] =
  [
    { key: 'bulk-pin', icon: PinIcon },
    { key: 'bulk-archive', icon: ArchiveIcon },
  ];

export function SidebarSelectionToolbar({
  count,
  items,
  onCancel,
}: {
  readonly count: number;
  readonly items: readonly WorktreeMenuItem[];
  readonly onCancel: () => void;
}): JSX.Element {
  return (
    <SelectionToolbar<WorktreeMenuItemKey>
      count={count}
      items={items.map((item) =>
        item.key === 'bulk-delete' ? { ...item, separatorBefore: true } : item,
      )}
      inline={SIDEBAR_INLINE_ACTIONS}
      onCancel={onCancel}
    />
  );
}
