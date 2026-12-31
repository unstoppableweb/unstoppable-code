'use client';

import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type Ref,
  type RefObject,
} from 'react';
import { focusableWithin, openingFocusTarget } from '../lib/focusable';
import { focusMenuRow } from '../lib/input-modality';
import { suppressNextClick } from '../lib/suppress-next-click';
import {
  pushMenuOpenBodyFlag,
  registerMenuDismissalClickGuard,
} from '../lib/menu-open-body-flag';
import { createPortal, flushSync } from 'react-dom';
import { getDocument, getWindow } from '../lib/window-registry';
import { MenuSurface, type MenuSurfaceProps } from './MenuItem';
import { OverlayScrollArea } from './OverlayScrollArea';

export type MenuPlacement =
  | 'top-left'
  | 'top-center'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-center'
  | 'bottom-right';

type MenuSide = 'top' | 'bottom';
type MenuAlignment = 'left' | 'center' | 'right';

export interface MenuPositionInput {
  readonly anchorRect: Pick<
    DOMRect,
    'top' | 'right' | 'bottom' | 'left' | 'width'
  >;
  readonly menuWidth: number;
  readonly menuHeight: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly placement: MenuPlacement;
  readonly allowFlip?: boolean;
  readonly preserveHeightOnCollision?: boolean;
  readonly gap?: number;
  readonly viewportPadding?: number;
}

export interface MenuPosition {
  readonly top: number;
  readonly left: number;
  readonly maxHeight: number;
  readonly placement: MenuPlacement;
  readonly transformOrigin: string;
}

interface FocusWithoutRingOptions extends FocusOptions {
  readonly focusVisible?: boolean;
}

export interface MenuProps extends Omit<MenuSurfaceProps, 'children'> {
  readonly openOnArrowKeys?: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly anchorRef: RefObject<HTMLElement | null>;
  readonly alignRef?: RefObject<HTMLElement | null>;
  readonly alignOffset?: number;
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
  readonly placement?: MenuPlacement;
  readonly allowFlip?: boolean;
  readonly preserveHeightOnCollision?: boolean;
  readonly gap?: number;
  readonly viewportPadding?: number;
  readonly heightLimit?: number;
  readonly sizing?: 'content' | 'custom';
  readonly closeOnSelect?: boolean;
  readonly initialFocusRef?: RefObject<HTMLElement | null>;
  readonly keepTouchKeyboardClosed?: boolean;
  readonly focusOnOpen?: boolean;
  readonly interaction?: 'menu' | 'listbox' | 'manual' | 'passive';
  readonly contentViewportRef?: RefObject<HTMLElement | null>;
  readonly trapFocus?: boolean;
  readonly outsidePressBoundaryRef?: RefObject<HTMLElement | null>;
  readonly outsidePressClickThroughRef?: RefObject<HTMLElement | null>;
  readonly outsidePressSwallowsClick?: boolean;
  readonly nested?: boolean;
  readonly motion?: 'enter' | 'none';
  readonly anchorPoint?: MenuPoint;
  readonly anchorRect?: Pick<
    DOMRectReadOnly,
    'top' | 'left' | 'width' | 'height'
  >;
  readonly ownerDocument?: Document;
  readonly closeOnWindowChange?: boolean;
  readonly closeOnOutsidePress?: boolean;
  readonly children: MenuSurfaceProps['children'];
}

export interface MenuPoint {
  readonly x: number;
  readonly y: number;
}

const SURFACE_ANCHORS = new WeakMap<Element, Element>();

export function floatingSurfaceAnchor(surface: Element): Element | null {
  return SURFACE_ANCHORS.get(surface) ?? null;
}

export const MENU_GAP = 4;
export const PICKER_GAP = 8;
export const COMPOSER_ROW_MENU_GAP = 4;
export const MENU_VIEWPORT_PADDING = 8;

const MENU_ITEM_SELECTOR = [
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
].join(',');
const LISTBOX_ITEM_SELECTOR = '[role="option"]';
function splitPlacement(placement: MenuPlacement): {
  side: MenuSide;
  alignment: MenuAlignment;
} {
  const [side, alignment] = placement.split('-') as [MenuSide, MenuAlignment];
  return { side, alignment };
}

function placementName(
  side: MenuSide,
  alignment: MenuAlignment,
): MenuPlacement {
  return `${side}-${alignment}`;
}

function nearestAlignment(
  anchorPoint: number,
  menuLeft: number,
  menuWidth: number,
): MenuAlignment {
  const candidates: ReadonlyArray<{
    alignment: MenuAlignment;
    point: number;
  }> = [
    { alignment: 'left', point: menuLeft },
    { alignment: 'center', point: menuLeft + menuWidth / 2 },
    { alignment: 'right', point: menuLeft + menuWidth },
  ];
  return candidates.reduce((closest, candidate) =>
    Math.abs(candidate.point - anchorPoint) <
    Math.abs(closest.point - anchorPoint)
      ? candidate
      : closest,
  ).alignment;
}

function transformOriginForPlacement(placement: MenuPlacement): string {
  const { side, alignment } = splitPlacement(placement);
  return `${side === 'bottom' ? 'top' : 'bottom'} ${alignment}`;
}

export function computeMenuPosition({
  anchorRect,
  menuWidth,
  menuHeight,
  viewportWidth,
  viewportHeight,
  placement,
  allowFlip = true,
  preserveHeightOnCollision = false,
  gap = MENU_GAP,
  viewportPadding = MENU_VIEWPORT_PADDING,
}: MenuPositionInput): MenuPosition {
  const preferred = splitPlacement(placement);
  const availableTop = Math.max(0, anchorRect.top - gap - viewportPadding);
  const availableBottom = Math.max(
    0,
    viewportHeight - anchorRect.bottom - gap - viewportPadding,
  );
  const preferredAvailable =
    preferred.side === 'top' ? availableTop : availableBottom;
  const oppositeAvailable =
    preferred.side === 'top' ? availableBottom : availableTop;
  const side =
    allowFlip &&
    menuHeight > preferredAvailable &&
    oppositeAvailable > preferredAvailable
      ? preferred.side === 'top'
        ? 'bottom'
        : 'top'
      : preferred.side;
  const sideAvailable = side === 'top' ? availableTop : availableBottom;
  const viewportRoom = Math.max(0, viewportHeight - viewportPadding * 2);
  const maxHeight = preserveHeightOnCollision
    ? Math.min(viewportRoom, Math.max(sideAvailable, menuHeight))
    : sideAvailable;
  const effectiveHeight = Math.min(menuHeight, maxHeight);
  const maxMenuWidth = Math.max(0, viewportWidth - viewportPadding * 2);
  const effectiveWidth = Math.min(menuWidth, maxMenuWidth);

  let preferredLeft: number;
  let horizontalAnchorPoint: number;
  if (preferred.alignment === 'center') {
    horizontalAnchorPoint = anchorRect.left + anchorRect.width / 2;
    preferredLeft = horizontalAnchorPoint - effectiveWidth / 2;
  } else if (preferred.alignment === 'right') {
    horizontalAnchorPoint = anchorRect.right;
    preferredLeft = anchorRect.right - effectiveWidth;
  } else {
    horizontalAnchorPoint = anchorRect.left;
    preferredLeft = anchorRect.left;
  }

  const maxLeft = Math.max(
    viewportPadding,
    viewportWidth - effectiveWidth - viewportPadding,
  );
  const left = Math.min(Math.max(viewportPadding, preferredLeft), maxLeft);
  const maxTop = Math.max(
    viewportPadding,
    viewportHeight - effectiveHeight - viewportPadding,
  );
  const preferredTop =
    side === 'bottom'
      ? anchorRect.bottom + gap
      : anchorRect.top - gap - effectiveHeight;
  const top = Math.min(Math.max(viewportPadding, preferredTop), maxTop);
  const resolvedAlignment = nearestAlignment(
    horizontalAnchorPoint,
    left,
    effectiveWidth,
  );
  const resolvedPlacement = placementName(side, resolvedAlignment);

  return {
    top,
    left,
    maxHeight,
    placement: resolvedPlacement,
    transformOrigin: transformOriginForPlacement(resolvedPlacement),
  };
}

function viewportAnchorRect(
  left: number,
  top: number,
  width: number,
  height: number,
): MenuPositionInput['anchorRect'] {
  return { top, bottom: top + height, left, right: left + width, width };
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (typeof ref === 'function') ref(value);
  else if (ref) ref.current = value;
}

function enabledItems(menu: HTMLElement, selector: string): HTMLElement[] {
  return Array.from(menu.querySelectorAll<HTMLElement>(selector)).filter(
    (item) =>
      !(item as HTMLButtonElement).disabled &&
      item.getAttribute('aria-disabled') !== 'true' &&
      !item.hidden &&
      item.getAttribute('aria-hidden') !== 'true',
  );
}

function isInSurfaceOpenedFrom(
  target: Element,
  menuId: string,
  doc: Document,
): boolean {
  let surface = target.closest<HTMLElement>('.canopy-floating-menu');
  for (let depth = 0; surface && depth < 8; depth += 1) {
    const owner = surface.dataset.floatingMenuOwner;
    if (!owner) return false;
    if (owner === menuId) return true;
    surface = doc.getElementById(owner);
  }
  return false;
}

function focusMenuItem(item: HTMLElement | undefined): void {
  if (!item) return;
  item.focus();
  item.scrollIntoView?.({ block: 'nearest' });
}

export const Menu = forwardRef<HTMLDivElement, MenuProps>(function Menu(
  {
    open,
    onOpenChange,
    anchorRef,
    alignRef,
    alignOffset = 0,
    returnFocusRef,
    placement = 'bottom-left',
    allowFlip = true,
    preserveHeightOnCollision = false,
    gap = MENU_GAP,
    viewportPadding = MENU_VIEWPORT_PADDING,
    heightLimit,
    sizing = 'content',
    closeOnSelect = true,
    nested = false,
    initialFocusRef,
    keepTouchKeyboardClosed = false,
    focusOnOpen = true,
    interaction = 'menu',
    contentViewportRef,
    trapFocus = false,
    outsidePressBoundaryRef,
    openOnArrowKeys = true,
    outsidePressClickThroughRef,
    outsidePressSwallowsClick = true,
    motion = 'enter',
    anchorPoint,
    anchorRect: suppliedAnchorRect,
    ownerDocument,
    closeOnWindowChange = false,
    closeOnOutsidePress = true,
    className = '',
    id: idProp,
    onClick,
    onKeyDown,
    style,
    children,
    ...props
  },
  forwardedRef,
): JSX.Element | null {
  const generatedId = useId();
  const menuId = idProp ?? generatedId;
  const menuRef = useRef<HTMLDivElement | null>(null);
  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<MenuPosition | null>(null);
  const initialItemFocusRef = useRef<'first' | 'last'>('first');
  const focusedForOpenRef = useRef(false);
  const typeaheadRef = useRef({ value: '', at: 0 });
  const passive = interaction === 'passive';
  const ownerRunsRows = passive || interaction === 'manual';
  const managesScrollViewport = !ownerRunsRows;
  const atPoint = anchorPoint !== undefined;
  const anchorX = anchorPoint?.x ?? suppliedAnchorRect?.left;
  const anchorY = anchorPoint?.y ?? suppliedAnchorRect?.top;
  const anchorBoxWidth = atPoint ? 0 : (suppliedAnchorRect?.width ?? 0);
  const anchorBoxHeight = atPoint ? 0 : (suppliedAnchorRect?.height ?? 0);

  const setMenuRef = useCallback(
    (node: HTMLDivElement | null): void => {
      menuRef.current = node;
      assignRef(forwardedRef, node);
    },
    [forwardedRef],
  );

  const updatePosition = useCallback((): void => {
    const anchor = anchorRef.current;
    const menu = menuRef.current;
    if (!anchor || !menu) return;
    const view = getWindow(anchor);
    const triggerRect =
      anchorX === undefined || anchorY === undefined
        ? anchor.getBoundingClientRect()
        : viewportAnchorRect(anchorX, anchorY, anchorBoxWidth, anchorBoxHeight);
    const alignRect = atPoint
      ? undefined
      : alignRef?.current?.getBoundingClientRect();
    const edges = alignRect ?? triggerRect;
    const anchorRect = {
      top: triggerRect.top,
      bottom: triggerRect.bottom,
      left: edges.left + alignOffset,
      right: edges.right + alignOffset,
      width: edges.width,
    };
    const anchorWidth = `${anchorRect.width}px`;
    if (
      menu.style.getPropertyValue('--floating-menu-anchor-width') !==
      anchorWidth
    ) {
      menu.style.setProperty('--floating-menu-anchor-width', anchorWidth);
    }
    const scrollViewport =
      scrollViewportRef.current ?? contentViewportRef?.current;
    const menuStyle = view.getComputedStyle(menu);
    const cssWidth = Number.parseFloat(menuStyle.width);
    const horizontalInsets =
      menuStyle.boxSizing === 'border-box'
        ? 0
        : [
            menuStyle.paddingLeft,
            menuStyle.paddingRight,
            menuStyle.borderLeftWidth,
            menuStyle.borderRightWidth,
          ].reduce(
            (total, value) => total + (Number.parseFloat(value) || 0),
            0,
          );
    const menuWidth = Number.isFinite(cssWidth)
      ? cssWidth + horizontalInsets
      : menu.offsetWidth;
    const intrinsicMenuHeight = scrollViewport
      ? scrollViewport.scrollHeight +
        Math.max(0, menu.offsetHeight - scrollViewport.clientHeight)
      : Math.max(menu.scrollHeight, menu.offsetHeight);
    const next = computeMenuPosition({
      anchorRect,
      menuWidth,
      menuHeight: Math.min(
        intrinsicMenuHeight,
        heightLimit ?? Number.POSITIVE_INFINITY,
      ),
      viewportWidth: view.innerWidth,
      viewportHeight: view.innerHeight,
      placement,
      allowFlip,
      preserveHeightOnCollision,
      gap,
      viewportPadding,
    });
    const constrainedNext =
      heightLimit === undefined
        ? next
        : { ...next, maxHeight: Math.min(next.maxHeight, heightLimit) };
    const maxHeight = `${constrainedNext.maxHeight}px`;
    if (
      menu.style.getPropertyValue('--floating-menu-max-height') !== maxHeight
    ) {
      menu.style.setProperty('--floating-menu-max-height', maxHeight);
    }
    setPosition((previous) =>
      previous &&
      previous.top === constrainedNext.top &&
      previous.left === constrainedNext.left &&
      previous.maxHeight === constrainedNext.maxHeight &&
      previous.placement === constrainedNext.placement
        ? previous
        : constrainedNext,
    );
  }, [
    anchorRef,
    anchorX,
    anchorY,
    anchorBoxWidth,
    anchorBoxHeight,
    atPoint,
    alignRef,
    alignOffset,
    allowFlip,
    contentViewportRef,
    gap,
    heightLimit,
    placement,
    preserveHeightOnCollision,
    viewportPadding,
  ]);

  useLayoutEffect((): void => {
    if (!open) {
      setPosition(null);
      focusedForOpenRef.current = false;
      initialItemFocusRef.current = 'first';
      return;
    }
    updatePosition();
  }, [open, updatePosition]);

  useLayoutEffect((): void => {
    const menu = menuRef.current;
    if (!open || !menu) return;
    const anchor = anchorRef.current;
    if (anchor) SURFACE_ANCHORS.set(menu, anchor);
    else SURFACE_ANCHORS.delete(menu);
    const owner = anchorRef.current?.closest('.canopy-floating-menu');
    if (owner && owner !== menu && owner.id) {
      menu.dataset.floatingMenuOwner = owner.id;
    } else {
      delete menu.dataset.floatingMenuOwner;
    }
  }, [anchorRef, open, position]);

  useLayoutEffect((): (() => void) | void => {
    if (!open) return;
    const anchor = anchorRef.current;
    const menu = menuRef.current;
    if (!anchor || !menu) return;
    const view = getWindow(anchor);
    let frame: number | null = null;
    const schedulePosition = (): void => {
      if (frame !== null) return;
      frame = view.requestAnimationFrame(() => {
        frame = null;
        updatePosition();
      });
    };
    const repositionBeforePaint = (): void => {
      if (frame !== null) {
        view.cancelAnimationFrame(frame);
        frame = null;
      }
      flushSync(updatePosition);
    };
    const observer =
      typeof view.ResizeObserver === 'function'
        ? new view.ResizeObserver(repositionBeforePaint)
        : null;
    observer?.observe(anchor);
    observer?.observe(menu);
    const scrollViewport =
      scrollViewportRef.current ?? contentViewportRef?.current;
    if (scrollViewport) observer?.observe(scrollViewport);
    const schedulePositionOnScroll = (event: Event): void => {
      const { target } = event;
      const scrollerMovesAnchor =
        !(target instanceof view.Node) ||
        target.contains(anchor) ||
        (alignRef?.current != null && target.contains(alignRef.current));
      if (scrollerMovesAnchor) schedulePosition();
    };
    view.addEventListener('resize', schedulePosition);
    view.addEventListener('scroll', schedulePositionOnScroll, {
      capture: true,
      passive: true,
    });
    return (): void => {
      if (frame !== null) view.cancelAnimationFrame(frame);
      observer?.disconnect();
      view.removeEventListener('resize', schedulePosition);
      view.removeEventListener('scroll', schedulePositionOnScroll, {
        capture: true,
      });
    };
  }, [alignRef, anchorRef, contentViewportRef, open, updatePosition]);

  useEffect((): (() => void) | void => {
    if (!open || !closeOnWindowChange) return;
    const view = getWindow(ownerDocument ?? anchorRef.current);
    const close = (): void => onOpenChange(false);
    view.addEventListener('resize', close);
    view.addEventListener('blur', close);
    return (): void => {
      view.removeEventListener('resize', close);
      view.removeEventListener('blur', close);
    };
  }, [anchorRef, closeOnWindowChange, onOpenChange, open, ownerDocument]);

  useEffect((): (() => void) | void => {
    if (!openOnArrowKeys || passive) return;
    const trigger = anchorRef.current;
    if (!trigger) return;
    const handleTriggerKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (open || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) {
        return;
      }
      event.preventDefault();
      initialItemFocusRef.current = event.key === 'ArrowUp' ? 'last' : 'first';
      onOpenChange(true);
    };
    trigger.addEventListener('keydown', handleTriggerKeyDown);
    return (): void =>
      trigger.removeEventListener('keydown', handleTriggerKeyDown);
  }, [anchorRef, onOpenChange, open, openOnArrowKeys, passive]);

  useEffect((): (() => void) | void => {
    if (!open || passive) return;
    const trigger = anchorRef.current;
    const doc = getDocument(trigger);
    const NodeConstructor = doc.defaultView?.Node;

    const isOutsidePress = (target: EventTarget | null): target is Node => {
      if (
        !closeOnOutsidePress ||
        !NodeConstructor ||
        !(target instanceof NodeConstructor) ||
        trigger?.contains(target) ||
        menuRef.current?.contains(target) ||
        outsidePressBoundaryRef?.current?.contains(target)
      ) {
        return false;
      }
      const ElementConstructor = doc.defaultView?.Element;
      return !(
        ElementConstructor &&
        target instanceof ElementConstructor &&
        (target.closest('[data-floating-menu-nested="true"]') !== null ||
          isInSurfaceOpenedFrom(target, menuId, doc))
      );
    };
    const swallowsOutsideClick = (target: Node): boolean =>
      !nested &&
      outsidePressSwallowsClick &&
      !outsidePressClickThroughRef?.current?.contains(target);

    const handlePointerDown = (event: PointerEvent): void => {
      if (!isOutsidePress(event.target)) return;
      if (swallowsOutsideClick(event.target)) suppressNextClick(doc);
      onOpenChange(false);
    };
    const handleDocumentKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      const ElementConstructor = doc.defaultView?.Element;
      if (ElementConstructor && event.target instanceof ElementConstructor) {
        const modal = event.target.closest(
          '[data-canopy-overlay-root="modal"]',
        );
        if (modal && !(trigger && modal.contains(trigger))) return;
      }
      if (
        NodeConstructor &&
        event.target instanceof NodeConstructor &&
        menuRef.current?.contains(event.target) &&
        interaction !== 'manual'
      ) {
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        onOpenChange(false);
        (returnFocusRef?.current ?? trigger)?.focus({ preventScroll: true });
      } else if (event.key === 'Tab') {
        const surface = menuRef.current;
        if (trapFocus && surface && surface.contains(doc.activeElement)) {
          const items = focusableWithin(surface);
          if (items.length === 0) {
            event.preventDefault();
            surface.focus();
            return;
          }
          event.preventDefault();
          const currentIndex = items.findLastIndex((item) =>
            item.contains(doc.activeElement),
          );
          const step = event.shiftKey ? -1 : 1;
          const nextIndex =
            currentIndex === -1
              ? event.shiftKey
                ? items.length - 1
                : 0
              : (currentIndex + step + items.length) % items.length;
          items[nextIndex]?.focus();
          return;
        }
        onOpenChange(false);
      }
    };

    doc.addEventListener('pointerdown', handlePointerDown);
    doc.addEventListener('keydown', handleDocumentKeyDown);
    const releaseMenuOpenFlag = pushMenuOpenBodyFlag(doc);
    const releaseClickGuard = registerMenuDismissalClickGuard(
      doc,
      (target) => isOutsidePress(target) && swallowsOutsideClick(target),
    );
    return (): void => {
      doc.removeEventListener('pointerdown', handlePointerDown);
      doc.removeEventListener('keydown', handleDocumentKeyDown);
      releaseMenuOpenFlag();
      releaseClickGuard();
    };
  }, [
    anchorRef,
    closeOnOutsidePress,
    interaction,
    menuId,
    nested,
    onOpenChange,
    open,
    outsidePressBoundaryRef,
    outsidePressClickThroughRef,
    outsidePressSwallowsClick,
    passive,
    returnFocusRef,
    trapFocus,
  ]);

  useLayoutEffect((): void => {
    if (
      !open ||
      !position ||
      !menuRef.current ||
      focusedForOpenRef.current ||
      passive
    ) {
      return;
    }
    if (initialFocusRef?.current) {
      const target = initialFocusRef.current;
      const typesText =
        target.matches('input, textarea') || target.isContentEditable;
      const coarse =
        menuRef.current.ownerDocument.defaultView?.matchMedia?.(
          '(pointer: coarse)',
        ).matches === true;
      const opening = keepTouchKeyboardClosed
        ? openingFocusTarget(target, focusableWithin(menuRef.current))
        : typesText && coarse
          ? menuRef.current
          : target;
      opening?.focus();
      focusedForOpenRef.current = true;
      return;
    }
    if (trapFocus) {
      const [firstItem] = focusableWithin(menuRef.current);
      (firstItem ?? menuRef.current).focus();
      focusedForOpenRef.current = true;
      return;
    }
    if (!focusOnOpen) return;
    if (interaction === 'manual') {
      focusedForOpenRef.current = true;
      return;
    }
    const itemSelector =
      interaction === 'listbox' ? LISTBOX_ITEM_SELECTOR : MENU_ITEM_SELECTOR;
    const items = enabledItems(menuRef.current, itemSelector);
    const selectedItem =
      interaction === 'listbox'
        ? items.find((item) => item.getAttribute('aria-selected') === 'true')
        : items.find((item) => item.getAttribute('aria-checked') === 'true');
    const target =
      interaction === 'listbox' && selectedItem
        ? selectedItem
        : initialItemFocusRef.current === 'last'
          ? items[items.length - 1]
          : (selectedItem ?? items[0]);
    if (target) focusMenuRow(target);
    else menuRef.current.focus();
    focusedForOpenRef.current = true;
  }, [
    focusOnOpen,
    initialFocusRef,
    keepTouchKeyboardClosed,
    interaction,
    open,
    passive,
    position,
    trapFocus,
  ]);

  const handleMenuClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    onClick?.(event);
    if (event.defaultPrevented || ownerRunsRows || !closeOnSelect) {
      return;
    }
    const menu = menuRef.current;
    const ElementConstructor = menu?.ownerDocument.defaultView?.Element;
    if (
      !menu ||
      !ElementConstructor ||
      !(event.target instanceof ElementConstructor)
    ) {
      return;
    }
    const itemSelector =
      interaction === 'listbox' ? LISTBOX_ITEM_SELECTOR : MENU_ITEM_SELECTOR;
    const item = event.target.closest<HTMLElement>(itemSelector);
    if (
      !item ||
      !menu.contains(item) ||
      !enabledItems(menu, itemSelector).includes(item)
    ) {
      return;
    }
    onOpenChange(false);
    const focusOptions: FocusWithoutRingOptions =
      event.detail > 0
        ? { focusVisible: false, preventScroll: true }
        : { preventScroll: true };
    (returnFocusRef?.current ?? anchorRef.current)?.focus(focusOptions);
  };

  const handleMenuKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ): void => {
    onKeyDown?.(event);
    if (
      (interaction === 'listbox' || interaction === 'menu') &&
      event.key === 'Tab'
    ) {
      if (!event.defaultPrevented) {
        (returnFocusRef?.current ?? anchorRef.current)?.focus({
          preventScroll: true,
        });
      }
      onOpenChange(false);
      return;
    }
    if (event.defaultPrevented || ownerRunsRows || !menuRef.current) {
      return;
    }

    const itemSelector =
      interaction === 'listbox' ? LISTBOX_ITEM_SELECTOR : MENU_ITEM_SELECTOR;
    const items = enabledItems(menuRef.current, itemSelector);
    const activeIndex = items.indexOf(
      menuRef.current.ownerDocument.activeElement as HTMLElement,
    );
    let target: HTMLElement | undefined;

    if (event.key === 'ArrowDown') {
      target = items[(activeIndex + 1 + items.length) % items.length];
    } else if (event.key === 'ArrowUp') {
      target = items[(activeIndex <= 0 ? items.length : activeIndex) - 1];
    } else if (event.key === 'Home') {
      target = items[0];
    } else if (event.key === 'End') {
      target = items[items.length - 1];
    } else if (event.key === 'Enter' || event.key === ' ') {
      const activeItem = items[activeIndex];
      if (!activeItem) return;
      event.preventDefault();
      activeItem.click();
      return;
    } else if (event.key === 'Escape') {
      event.preventDefault();
      onOpenChange(false);
      (returnFocusRef?.current ?? anchorRef.current)?.focus({
        preventScroll: true,
      });
      return;
    } else if (event.key === 'Tab') {
      (returnFocusRef?.current ?? anchorRef.current)?.focus({
        preventScroll: true,
      });
      onOpenChange(false);
      return;
    } else if (
      event.key.length === 1 &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      const now = Date.now();
      const previous = typeaheadRef.current;
      const value =
        now - previous.at > 500
          ? event.key.toLocaleLowerCase()
          : `${previous.value}${event.key.toLocaleLowerCase()}`;
      typeaheadRef.current = { value, at: now };
      target = [...items.slice(activeIndex + 1), ...items].find((item) =>
        item.textContent?.trim().toLocaleLowerCase().startsWith(value),
      );
    } else {
      return;
    }

    if (!target) return;
    event.preventDefault();
    focusMenuItem(target);
  };

  if (!open) return null;

  const positionedStyle: CSSProperties = position
    ? {
        top: position.top,
        left: position.left,
        maxHeight: position.maxHeight,
        transformOrigin: position.transformOrigin,
      }
    : {
        top: 0,
        left: 0,
        visibility: 'hidden',
        pointerEvents: 'none',
      };
  const menu = (
    <MenuSurface
      {...props}
      shell={
        sizing === 'content' &&
        interaction !== 'manual' &&
        (props.shell === undefined || props.shell === 'menu') &&
        props.role !== 'dialog' &&
        props.role !== 'search'
          ? 'content-menu'
          : props.shell
      }
      ref={setMenuRef}
      id={menuId}
      {...(props.role === 'dialog' || passive
        ? {}
        : { 'aria-orientation': 'vertical' as const })}
      {...(passive ? {} : { tabIndex: -1 })}
      className={`canopy-floating-menu ${motion === 'none' ? 'canopy-floating-menu-no-motion' : ''} ${className}`}
      data-positioned={position ? 'true' : 'false'}
      data-placement={position?.placement ?? placement}
      data-scroll-viewport={managesScrollViewport ? 'true' : 'false'}
      {...(nested ? { 'data-floating-menu-nested': 'true' } : {})}
      onClick={handleMenuClick}
      onKeyDown={handleMenuKeyDown}
      style={{
        ...style,
        position: 'fixed',
        ...positionedStyle,
      }}
    >
      {managesScrollViewport ? (
        <OverlayScrollArea
          className="min-w-0"
          viewport="menu"
          contentInset
          viewportRef={scrollViewportRef}
          viewportProps={{
            role: 'presentation',
            'data-floating-menu-scroll-viewport': 'true',
          }}
          railClassName="right-0"
          thumbEndInset={8}
        >
          {children}
        </OverlayScrollArea>
      ) : (
        children
      )}
    </MenuSurface>
  );

  return createPortal(
    menu,
    getDocument(ownerDocument ?? anchorRef.current).body,
  );
});

Menu.displayName = 'Menu';

export interface MenuPointAnchorProps {
  readonly x: number;
  readonly y: number;
  readonly width?: number;
  readonly height?: number;
  readonly ownerDocument: Document;
  readonly 'data-testid'?: string;
}

export const MenuPointAnchor = forwardRef<
  HTMLSpanElement,
  MenuPointAnchorProps
>(function MenuPointAnchor(
  { x, y, width = 0, height = 0, ownerDocument, 'data-testid': dataTestId },
  ref,
): JSX.Element {
  return createPortal(
    <span
      ref={ref}
      aria-hidden="true"
      data-testid={dataTestId}
      className="pointer-events-none fixed"
      style={{ left: x, top: y, width, height }}
    />,
    ownerDocument.body,
  );
});
