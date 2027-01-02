import { Button } from '../primitives/Button';
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { CheckIcon, MoreHorizontalIcon } from '../icons/AppIcons';
import { focusMenuRow } from '../lib/input-modality';
import { MenuItem } from '../primitives/MenuItem';
import { Menu } from '../primitives/Menu';
import { Tooltip } from '../primitives/Tooltip';
import { useOverlayEscape } from '../primitives/useOverlayEscape';

export interface ChatComposerOverflowMenuItemConfig {
  key: string;
  icon: ReactNode;
  label: string;
  stateLabel: string;
  active: boolean;
  role?: 'menuitemcheckbox' | 'menuitem';
  onSelect: () => void;
  closeOnSelect?: boolean;
  disabled?: boolean;
  ariaLabel: string;
  dataTestId?: string;
}

export interface ChatComposerOverflowMenuProps {
  items: ChatComposerOverflowMenuItemConfig[];
  triggerAriaLabel?: string;
  triggerTitle?: string;
  triggerDataTestId?: string;
  menuDataTestId?: string;
  footerSlot?: ReactNode;
  triggerRef?: RefObject<HTMLButtonElement | null>;
}

function nextEnabledIndex(
  items: ChatComposerOverflowMenuItemConfig[],
  from: number,
  step: 1 | -1,
): number {
  const count = items.length;
  if (count === 0) return -1;
  for (let i = 1; i <= count; i += 1) {
    const index = (((from + step * i) % count) + count) % count;
    if (!items[index]?.disabled) return index;
  }
  return -1;
}

function firstEnabledIndex(
  items: ChatComposerOverflowMenuItemConfig[],
): number {
  return items.findIndex((item) => !item.disabled);
}

function lastEnabledIndex(items: ChatComposerOverflowMenuItemConfig[]): number {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (!items[i]?.disabled) return i;
  }
  return -1;
}

export function ChatComposerOverflowMenu({
  items,
  triggerAriaLabel = 'More composer options',
  triggerTitle,
  triggerDataTestId,
  menuDataTestId,
  footerSlot,
  triggerRef: hostTriggerRef,
}: ChatComposerOverflowMenuProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const menuId = useId();
  const initialItemRef = useRef<HTMLButtonElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const assignTrigger = useCallback(
    (node: HTMLButtonElement | null): void => {
      triggerRef.current = node;
      if (hostTriggerRef) {
        hostTriggerRef.current = node;
      }
    },
    [hostTriggerRef],
  );

  const focusTrigger = useCallback((): void => {
    triggerRef.current?.focus();
  }, []);

  const close = useCallback((): void => {
    setOpen(false);
  }, []);

  const closeAndReturnFocus = useCallback((): void => {
    setOpen(false);
    focusTrigger();
  }, [focusTrigger]);

  useOverlayEscape(open, closeAndReturnFocus);

  const openMenu = useCallback((index: number): void => {
    setActiveIndex(index);
    setOpen(true);
  }, []);

  useEffect(() => {
    if (!open) return;
    const item = itemRefs.current[activeIndex];
    if (item) focusMenuRow(item);
  }, [open, activeIndex]);

  const selectItem = useCallback(
    (item: ChatComposerOverflowMenuItemConfig): void => {
      if (item.disabled) return;
      item.onSelect();
      if (item.closeOnSelect ?? true) {
        closeAndReturnFocus();
      }
    },
    [closeAndReturnFocus],
  );

  const onTriggerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
      const hasItemToFocus = firstEnabledIndex(items) !== -1;

      if (event.key === 'Enter' || event.key === ' ') {
        if (!hasItemToFocus) return;
        event.preventDefault();
        openMenu(firstEnabledIndex(items));
      } else if (event.key === 'ArrowDown') {
        const first = firstEnabledIndex(items);
        if (first === -1 && !footerSlot) return;
        event.preventDefault();
        openMenu(first === -1 ? 0 : first);
      } else if (event.key === 'ArrowUp') {
        const last = lastEnabledIndex(items);
        if (last === -1 && !footerSlot) return;
        event.preventDefault();
        openMenu(last === -1 ? 0 : last);
      }
    },
    [items, openMenu, footerSlot],
  );

  const onMenuKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>): void => {
      switch (event.key) {
        case 'ArrowDown':
          event.preventDefault();
          setActiveIndex((current) => {
            const next = nextEnabledIndex(items, current, 1);
            return next === -1 ? current : next;
          });
          break;
        case 'ArrowUp':
          event.preventDefault();
          setActiveIndex((current) => {
            const prev = nextEnabledIndex(items, current, -1);
            return prev === -1 ? current : prev;
          });
          break;
        case 'Home':
          event.preventDefault();
          setActiveIndex((current) => {
            const first = firstEnabledIndex(items);
            return first === -1 ? current : first;
          });
          break;
        case 'End':
          event.preventDefault();
          setActiveIndex((current) => {
            const last = lastEnabledIndex(items);
            return last === -1 ? current : last;
          });
          break;
        case 'Enter':
        case ' ': {
          event.preventDefault();
          const item = items[activeIndex];
          if (item) selectItem(item);
          break;
        }
        case 'Escape':
          event.preventDefault();
          closeAndReturnFocus();
          break;
        case 'Tab':
          closeAndReturnFocus();
          break;
        default:
          break;
      }
    },
    [items, activeIndex, selectItem, closeAndReturnFocus],
  );

  return (
    <div className="relative shrink-0 pointer-coarse:p-2">
      <Tooltip label={triggerTitle ?? triggerAriaLabel} suppressed={open}>
        <Button
          ref={assignTrigger}
          variant="ghost"
          size="sm"
          iconOnly
          iconShape="nested"
          onClick={() => {
            if (open) {
              close();
              return;
            }
            const first = firstEnabledIndex(items);
            if (first === -1 && !footerSlot) return;
            openMenu(first === -1 ? 0 : first);
          }}
          onKeyDown={onTriggerKeyDown}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          aria-label={triggerAriaLabel}
          data-testid={triggerDataTestId}
        >
          <MoreHorizontalIcon />
        </Button>
      </Tooltip>
      <Menu
        id={menuId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={triggerRef}
        initialFocusRef={initialItemRef}
        openOnArrowKeys={false}
        outsidePressSwallowsClick={false}
        placement="top-right"
        gap={8}
        motion="none"
        interaction="manual"
        role="menu"
        sizing="custom"
        data-canopy-browser-native-overlay="true"
        data-testid={menuDataTestId}
        aria-label={triggerAriaLabel}
        aria-orientation="vertical"
        onKeyDown={onMenuKeyDown}
        className="min-w-48"
      >
        {items.map((item, index) => (
          <MenuItem
            key={item.key}
            ref={(node) => {
              itemRefs.current[index] = node;
              if (index === activeIndex) initialItemRef.current = node;
            }}
            presentation="composer-overflow"
            selected={item.active}
            role={item.role ?? 'menuitemcheckbox'}
            aria-checked={
              (item.role ?? 'menuitemcheckbox') === 'menuitemcheckbox'
                ? item.active
                : undefined
            }
            aria-label={item.ariaLabel}
            disabled={item.disabled}
            tabIndex={index === activeIndex ? 0 : -1}
            data-testid={item.dataTestId}
            onClick={() => selectItem(item)}
          >
            <span className="flex h-4 w-4 shrink-0 items-center justify-center">
              {item.icon}
            </span>
            <span className="flex-1 truncate">{item.label}</span>
            <span
              className={`shrink-0 text-xs ${item.disabled ? 'fg-disabled' : 'fg-secondary'}`}
            >
              {item.stateLabel}
            </span>
            <span
              className={`flex h-4 w-4 shrink-0 items-center justify-center ${item.disabled ? 'fg-disabled' : 'fg-accent'}`}
            >
              {item.active ? <CheckIcon size="sm" /> : null}
            </span>
          </MenuItem>
        ))}
        {footerSlot ? (
          <div
            role="presentation"
            className="flex min-h-11 items-center gap-2.5 px-3 text-s fg-secondary"
            data-testid="chat-composer-overflow-footer"
          >
            {footerSlot}
          </div>
        ) : null}
      </Menu>
    </div>
  );
}
