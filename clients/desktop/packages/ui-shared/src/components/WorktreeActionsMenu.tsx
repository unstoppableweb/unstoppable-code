'use client';

import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
} from 'react';
import type { AppIcon } from '../icons/AppIcons';
import { MoreHorizontalIcon } from '../icons/AppIcons';
import {
  ActionMenuItems,
  ActionMenuRowStyle,
  type ActionMenuItem,
} from '../primitives/ActionMenuItems';
import type { SpaceNotificationMenuChoiceKey } from './SpaceNotificationMenu';
import { RailIconButton } from './RailIconButton';
import {
  CONTEXT_MENU_POINTER_OFFSET,
  useContextMenuPlacement,
} from '../primitives/context-menu-placement';
import { Menu, MenuPointAnchor } from '../primitives/Menu';
import { WorktreeRowActionChip } from './WorktreeRow';

export type WorktreeMenuItemKey =
  | 'set-label'
  | 'branch-info'
  | 'invite'
  | 'debug-info'
  | 'launch'
  | 'stop-scripts'
  | 'dispatch-pipeline'
  | 'split-pr'
  | 'create-branch'
  | 'ungroup-from-base'
  | 'ungroup-children'
  | 'group-children'
  | 'group-with-base'
  | 'add-repository'
  | 'move-to-organization'
  | 'live-share'
  | 'split-workspace'
  | 'toggle-pin'
  | 'toggle-hidden'
  | 'toggle-selection'
  | 'bulk-archive'
  | 'bulk-delete'
  | 'clear-selection'
  | 'bulk-pin'
  | 'bulk-stop-scripts'
  | 'bulk-done'
  | 'bulk-hide'
  | 'bulk-notifications'
  | `bulk-${SpaceNotificationMenuChoiceKey}`
  | 'share-chat'
  | 'more'
  | 'notifications'
  | SpaceNotificationMenuChoiceKey
  | 'auto-delete-disarm'
  | 'archive'
  | 'delete'
  | `sidebar-group-${string}`;

export type WorktreeMenuItem = ActionMenuItem<WorktreeMenuItemKey>;

export const WorktreeActionMenuItems = ActionMenuItems<WorktreeMenuItemKey>;

export interface WorktreeDirectAction {
  readonly key: string;
  readonly icon: AppIcon;
  readonly label: string;
  readonly onSelect: () => void;
  readonly tone?: 'neutral' | 'warning' | 'destructive';
  readonly testId?: string;
  readonly visibility?: 'fine-pointer' | 'coarse-pointer';
  readonly disabled?: boolean;
  readonly tooltip?: string;
}

export interface WorktreeActionsMenuProps {
  readonly items: readonly WorktreeMenuItem[];
  readonly accessibleLabel: string;
  readonly triggerTestId?: string;
  readonly menuTestId?: string;
  readonly triggerDataAttributes?: Readonly<Record<`data-${string}`, string>>;
  readonly alwaysVisible?: boolean;
  readonly directActions?: readonly WorktreeDirectAction[];
  readonly hideTriggerForFinePointer?: boolean;
  readonly onOpen?: () => void;
}

const OPEN_AT_POINT_BY_TRIGGER = new WeakMap<
  HTMLButtonElement,
  (point: { x: number; y: number }) => void
>();

const TRIGGER_SELECTOR = '[data-worktree-actions-trigger="true"]';

export function openWorktreeActionsMenuAt(
  container: HTMLElement,
  point: { x: number; y: number },
): boolean {
  const trigger = container.querySelector<HTMLButtonElement>(TRIGGER_SELECTOR);
  const openAtPoint = trigger
    ? OPEN_AT_POINT_BY_TRIGGER.get(trigger)
    : undefined;
  if (!openAtPoint) return false;
  openAtPoint(point);
  return true;
}

export function worktreeActionsMenuButtonCount({
  items,
  directActions = [],
}: Pick<WorktreeActionsMenuProps, 'items' | 'directActions'>): number {
  return directActions.length + (items.length > 0 ? 1 : 0);
}

export const WorktreeActionsMenu = forwardRef<
  HTMLButtonElement,
  WorktreeActionsMenuProps
>(function WorktreeActionsMenu(
  {
    items,
    accessibleLabel,
    triggerTestId,
    menuTestId,
    triggerDataAttributes,
    alwaysVisible = false,
    directActions = [],
    hideTriggerForFinePointer = false,
    onOpen,
  },
  forwardedRef,
): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const contextMenuPlacement = useContextMenuPlacement();
  const [pointerAnchor, setPointerAnchor] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const pointAnchorRef = useRef<HTMLSpanElement | null>(null);
  const itemCount = items.length;

  const setTriggerRef = useCallback(
    (node: HTMLButtonElement | null): void => {
      triggerRef.current = node;
      if (typeof forwardedRef === 'function') forwardedRef(node);
      else if (forwardedRef) forwardedRef.current = node;
    },
    [forwardedRef],
  );
  const closeAndReturnFocus = useCallback((): void => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);
  const openAtPoint = useCallback(
    (point: { x: number; y: number }): void => {
      if (items.length === 0) return;
      setPointerAnchor(point);
      setOpen(true);
    },
    [items],
  );
  useEffect(() => {
    const node = triggerRef.current;
    if (!node) return undefined;
    OPEN_AT_POINT_BY_TRIGGER.set(node, openAtPoint);
    return (): void => {
      OPEN_AT_POINT_BY_TRIGGER.delete(node);
    };
  }, [openAtPoint]);
  useEffect(() => {
    if (!open) setPointerAnchor(null);
  }, [open]);
  const onOpenRef = useRef(onOpen);
  useEffect(() => {
    onOpenRef.current = onOpen;
  }, [onOpen]);
  useEffect(() => {
    if (open) onOpenRef.current?.();
  }, [open]);

  const handleOpenChange = useCallback((next: boolean): void => {
    if (next) setPointerAnchor(null);
    setOpen(next);
  }, []);

  const selectItem = (item: WorktreeMenuItem): void => {
    if (item.disabled || !item.onSelect) return;
    item.onSelect();
    if (item.role !== 'menuitemradio') closeAndReturnFocus();
  };

  const atCursor = pointerAnchor !== null && contextMenuPlacement === 'cursor';

  if (worktreeActionsMenuButtonCount({ items, directActions }) === 0)
    return null;

  return (
    <WorktreeRowActionChip
      menuOpen={open}
      marksRowWhileOpen={contextMenuPlacement === 'cursor'}
      alwaysVisible={alwaysVisible}
    >
      {directActions.map((action) => (
        <RailIconButton
          key={action.key}
          icon={action.icon}
          revealOnItemHover={!open && !alwaysVisible}
          coarsePointerTarget
          aria-label={action.label}
          tooltipLabel={action.tooltip}
          disabled={action.disabled}
          data-testid={action.testId}
          visibility={action.visibility}
          onClick={(event) => {
            event.stopPropagation();
            if (action.disabled === true) return;
            action.onSelect();
          }}
        />
      ))}
      {itemCount > 0 && (
        <span
          className={
            hideTriggerForFinePointer ? 'flex pointer-fine:hidden' : 'contents'
          }
        >
          <RailIconButton
            ref={setTriggerRef}
            icon={MoreHorizontalIcon}
            revealOnItemHover={!open && !alwaysVisible}
            coarsePointerTarget
            aria-label="More actions"
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls={open ? menuId : undefined}
            data-worktree-actions-trigger="true"
            {...triggerDataAttributes}
            data-testid={triggerTestId}
            onClick={(event) => {
              event.stopPropagation();
              handleOpenChange(!open);
            }}
          />
        </span>
      )}
      {open && pointerAnchor ? (
        <MenuPointAnchor
          ref={pointAnchorRef}
          x={pointerAnchor.x}
          y={pointerAnchor.y}
          ownerDocument={triggerRef.current?.ownerDocument ?? document}
        />
      ) : null}
      <Menu
        open={open}
        onOpenChange={handleOpenChange}
        anchorRef={pointerAnchor ? pointAnchorRef : triggerRef}
        {...(pointerAnchor ? { anchorPoint: pointerAnchor } : {})}
        returnFocusRef={triggerRef}
        placement={atCursor ? 'bottom-left' : 'bottom-right'}
        {...(atCursor ? { gap: CONTEXT_MENU_POINTER_OFFSET } : {})}
        closeOnWindowChange={pointerAnchor !== null}
        closeOnSelect={false}
        id={menuId}
        aria-label={accessibleLabel}
        data-testid={menuTestId}
        className="w-45"
        onClick={(event) => event.stopPropagation()}
      >
        <ActionMenuRowStyle>
          <WorktreeActionMenuItems items={items} onSelect={selectItem} />
        </ActionMenuRowStyle>
      </Menu>
    </WorktreeRowActionChip>
  );
});

WorktreeActionsMenu.displayName = 'WorktreeActionsMenu';
