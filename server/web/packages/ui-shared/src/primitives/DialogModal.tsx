import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';

import {
  focusableWithin,
  isCoarsePointer,
  openingFocusTarget,
} from '../lib/focusable';
import {
  enterDialogSheet,
  playDialogExit,
  prepareDialogExitStyles,
  snapshotDialog,
} from '../lib/dialog-exit-motion';
import {
  DIALOG_INITIAL_FOCUS_TARGET_EVENT,
  DIALOG_INITIAL_FOCUS_TARGET_SELECTOR,
} from '../lib/dialog-initial-focus';
import { Button } from './Button';
import { floatingSurfaceAnchor } from './Menu';
import { OverlayScrollArea } from './OverlayScrollArea';
import { Divider } from './Surface';
import { useOverlayEscape } from './useOverlayEscape';
import { ComposerNoticeOverlayBoundary } from './composer-notice-slot';
import { CloseIcon as AppCatalogCloseIcon } from '../icons/AppIcons';

export const HiddenSubtreeContext = createContext(false);
const StackParent = createContext<RefObject<HTMLDivElement | null> | null>(
  null,
);

function isRestorable(
  candidate: Element,
  doc: Document,
  ownerDocument: Document | undefined,
): candidate is HTMLElement {
  const view = (ownerDocument ?? doc).defaultView;
  const ElementConstructor = view?.HTMLElement;
  const isElement =
    (ElementConstructor !== undefined &&
      candidate instanceof ElementConstructor) ||
    (typeof HTMLElement !== 'undefined' && candidate instanceof HTMLElement);
  return isElement && candidate.isConnected && !candidate.matches(':disabled');
}

function resolveFallbackFocus(
  restoreFocusRef: RefObject<HTMLElement | null> | undefined,
  doc: Document,
): HTMLElement | null {
  const named = restoreFocusRef?.current;
  if (named && named.isConnected) return named;
  return doc.body;
}

type DialogTitle = ReactNode;

export type DialogPlacement = 'center' | 'top';

const TOP_PLACEMENT_GAP = 'clamp(1rem, 10dvh, 6rem)';
const TOP_PLACEMENT_PADDING_CLASS = 'pt-[clamp(1rem,10dvh,6rem)]';
const TOP_PLACEMENT_MAX_HEIGHT = `calc(100dvh - ${TOP_PLACEMENT_GAP} - 1rem)`;

const maxWidthClasses: Record<string, string> = {
  sm: 'max-w-sm',
  md: 'max-w-md',
  lg: 'max-w-lg',
  xl: 'max-w-xl',
  '2xl': 'max-w-2xl',
  '3xl': 'max-w-3xl',
  '4xl': 'max-w-4xl',
  '5xl': 'max-w-5xl',
  full: 'max-w-none',
};

let nextFocusTrapId = 0;
const INERT_RESTORE_ATTEMPTS = 10;
const COVERED_SHELL_SELECTOR = '[inert], [aria-hidden="true"]';

interface FocusTrapEntry {
  readonly id: number;
  readonly card: Element;
  readonly pane: Element | null;
}

const focusTrapStacks = new WeakMap<Document, FocusTrapEntry[]>();

function addFocusTrap(
  doc: Document,
  trapId: number,
  card: Element,
  pane: Element | null,
): void {
  const stack = focusTrapStacks.get(doc) ?? [];
  stack.push({ id: trapId, card, pane });
  focusTrapStacks.set(doc, stack);
}

function removeFocusTrap(doc: Document, trapId: number): void {
  const stack = focusTrapStacks.get(doc);
  if (!stack) return;
  const index = stack.map((entry) => entry.id).lastIndexOf(trapId);
  if (index !== -1) stack.splice(index, 1);
  if (stack.length === 0) focusTrapStacks.delete(doc);
}

function isTrapBelow(doc: Document, trapId: number, element: Element): boolean {
  const stack = focusTrapStacks.get(doc) ?? [];
  const index = stack.map((entry) => entry.id).lastIndexOf(trapId);
  return stack
    .slice(0, Math.max(0, index))
    .some((entry) => entry.card === element);
}

function ownsTab(
  doc: Document,
  trapId: number,
  active: Element | null,
): boolean {
  const stack = focusTrapStacks.get(doc);
  if (!stack) return false;
  const index = stack.map((entry) => entry.id).lastIndexOf(trapId);
  const own = stack[index];
  if (!own) return false;
  if (own.pane !== null && !(active !== null && own.pane.contains(active)))
    return false;
  return stack
    .slice(index + 1)
    .every(
      (above) =>
        above.pane !== null &&
        !(active !== null && above.pane.contains(active)),
    );
}

export type DialogModalVariant =
  | 'default'
  | 'confirm'
  | 'confirm-wide'
  | 'page';

export type DialogInset = 'section' | 'flush';

interface DialogModalBaseProps {
  onClose: () => void;
  variant?: DialogModalVariant;
  subtitle?: ReactNode;
  titleId?: string;
  maxWidth?: 'sm' | 'md' | 'lg' | 'xl' | '2xl' | '3xl' | '4xl' | '5xl' | 'full';
  children: ReactNode;
  className?: string;
  maxHeight?: string;
  height?: string;
  minHeight?: string;
  retainContentHeight?: boolean;
  scrollableBody?: boolean;
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
  ownerDocument?: Document;
  portalContainer?: HTMLElement;
  headerBorder?: boolean;
  closeButtonDisabled?: boolean;
  headerSpacing?: 'default' | 'tight';
  inset?: DialogInset;
  dataTestId?: string;
  ariaDescribedBy?: string;
  headerActions?: ReactNode;
  topRightActions?: ReactNode;
  footer?: ReactNode;
  footerDivider?: boolean;
  showCloseButton?: boolean;
  headerAlignment?: 'start' | 'center';
  overlayClassName?: string;
  overlayDataTestId?: string;
  containment?: 'window' | 'parent';
  fillWindow?: boolean;
  backdrop?: 'scrim' | 'blur';
  motion?: 'default' | 'none' | 'stack-base' | 'stack-sheet';
  placement?: DialogPlacement;
  trapFocus?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  keepTouchKeyboardClosed?: boolean;
  initialFocus?: 'control' | 'dialog';
  restoreFocusRef?: RefObject<HTMLElement | null>;
  restoreFocusWhen?: () => boolean;
  noEnterAnimation?: boolean;
  onEntered?: () => void;
}

interface DialogModalWithHeaderProps extends DialogModalBaseProps {
  header?: 'default';
  title: DialogTitle;
}

interface DialogModalContentHeaderProps extends DialogModalBaseProps {
  header: 'content';
  title?: never;
  titleId: string;
  subtitle?: never;
  headerActions?: never;
  topRightActions?: never;
}

type DialogModalProps =
  | DialogModalWithHeaderProps
  | DialogModalContentHeaderProps;

function floatingOrigin(element: Element): Element {
  let current = element;
  for (let depth = 0; depth < 8; depth += 1) {
    const menu = current.closest('.canopy-floating-menu');
    const anchor = menu ? floatingSurfaceAnchor(menu) : null;
    if (!anchor) return current;
    current = anchor;
  }
  return current;
}

function ownedBySurface(menu: Element, surface: HTMLElement): boolean {
  let current: Element | null = menu;
  for (let depth = 0; current && depth < 8; depth += 1) {
    const anchor = floatingSurfaceAnchor(current);
    if (!anchor) return false;
    if (surface.contains(anchor)) return true;
    current = anchor.closest('.canopy-floating-menu');
  }
  return false;
}

export function useBackdropDismiss(onClose: (() => void) | undefined): {
  readonly onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  readonly onClick: (event: MouseEvent<HTMLElement>) => void;
} {
  const pressedScrimRef = useRef(false);
  return {
    onPointerDown: (event): void => {
      pressedScrimRef.current = event.target === event.currentTarget;
    },
    onClick: (event): void => {
      const pressedScrim = pressedScrimRef.current;
      pressedScrimRef.current = false;
      if (onClose && pressedScrim && event.target === event.currentTarget) {
        onClose();
      }
    },
  };
}

interface ModalFocusTrapOptions {
  readonly enabled: boolean;
  readonly initialFocusAppliedRef?: RefObject<boolean>;
  readonly focusSurface: boolean;
  readonly initialFocusRef: RefObject<HTMLElement | null> | undefined;
  readonly keepTouchKeyboardClosed?: boolean;
  readonly restoreFocusRef: RefObject<HTMLElement | null> | undefined;
  readonly restoreFocusWhen: (() => boolean) | undefined;
  readonly containment: 'window' | 'parent';
  readonly ownerDocument: Document | undefined;
}

export function useModalFocusTrap(
  cardRef: RefObject<HTMLElement | null>,
  {
    enabled,
    initialFocusAppliedRef,
    focusSurface,
    initialFocusRef,
    keepTouchKeyboardClosed = false,
    restoreFocusRef,
    restoreFocusWhen,
    containment,
    ownerDocument,
  }: ModalFocusTrapOptions,
): void {
  const focusTrapIdRef = useRef<number | null>(null);
  if (focusTrapIdRef.current === null) {
    nextFocusTrapId += 1;
    focusTrapIdRef.current = nextFocusTrapId;
  }

  const initialFocusRefRef = useRef(initialFocusRef);
  initialFocusRefRef.current = initialFocusRef;
  const keepTouchKeyboardClosedRef = useRef(keepTouchKeyboardClosed);
  keepTouchKeyboardClosedRef.current = keepTouchKeyboardClosed;
  const restoreFocusWhenRef = useRef(restoreFocusWhen);
  restoreFocusWhenRef.current = restoreFocusWhen;
  const restoreFocusRefRef = useRef(restoreFocusRef);
  restoreFocusRefRef.current = restoreFocusRef;
  const containmentRef = useRef(containment);
  containmentRef.current = containment;
  const focusCardRef = useRef(focusSurface);
  focusCardRef.current = focusSurface;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const previouslyFocusedRef = useRef<Element | null>(null);
  const hasPreviousFocusRef = useRef(false);
  const effectGenerationRef = useRef(0);
  const restoresInitialFocus = initialFocusAppliedRef !== undefined;
  if (!enabled && !restoresInitialFocus) {
    previouslyFocusedRef.current = null;
    hasPreviousFocusRef.current = false;
  } else if (!hasPreviousFocusRef.current) {
    const doc =
      ownerDocument ?? (typeof document === 'undefined' ? null : document);
    if (doc) {
      previouslyFocusedRef.current = doc.activeElement;
      hasPreviousFocusRef.current = true;
    }
  }

  useLayoutEffect(() => {
    if (!enabled && !restoresInitialFocus) return;
    effectGenerationRef.current += 1;
    const card = cardRef.current;
    if (!card) return;
    const doc = card.ownerDocument;
    const previouslyFocused = previouslyFocusedRef.current ?? doc.activeElement;
    const trapId = focusTrapIdRef.current;
    if (trapId === null) return;
    if (enabled) {
      const pane =
        containmentRef.current === 'parent'
          ? (card.parentElement?.parentElement ?? null)
          : null;
      addFocusTrap(doc, trapId, card, pane);

      const focusables = focusableWithin(card);
      const named = initialFocusRefRef.current?.current;
      const marked = card.querySelector<HTMLElement>(
        DIALOG_INITIAL_FOCUS_TARGET_SELECTOR,
      );
      const active = doc.activeElement;
      const focusedOnMount =
        active !== null &&
        active !== card &&
        card.contains(active) &&
        isRestorable(active, doc, ownerDocument)
          ? active
          : null;
      const preferred =
        named !== null && named !== undefined && focusables.includes(named)
          ? named
          : marked !== null && focusables.includes(marked)
            ? marked
            : (focusedOnMount ?? focusables[0]);
      const initial = focusCardRef.current
        ? card
        : keepTouchKeyboardClosedRef.current
          ? openingFocusTarget(preferred, focusables)
          : preferred;
      (initial ?? card).focus();
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Tab' || !ownsTab(doc, trapId, doc.activeElement))
        return;
      const focusables = focusableWithin(card);
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }
      const active = doc.activeElement;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const menu = active?.closest('.canopy-floating-menu');
      const anchor = menu ? floatingSurfaceAnchor(menu) : null;
      if (menu && anchor && card.contains(anchor)) {
        if (menu.getAttribute('role') === 'dialog') return;
        const atBoundary = (control: HTMLElement): boolean =>
          anchor === control || anchor.contains(control);
        if (event.shiftKey ? atBoundary(first) : atBoundary(last)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
        return;
      }
      if (menu && ownedBySurface(menu, card)) return;
      const otherDialog = active
        ? floatingOrigin(active).closest('[role="dialog"][aria-modal="true"]')
        : null;
      if (
        otherDialog &&
        otherDialog !== card &&
        !card.contains(otherDialog) &&
        !otherDialog.contains(card) &&
        !isTrapBelow(doc, trapId, otherDialog)
      )
        return;
      const inside =
        active !== null && active !== card && card.contains(active);
      if (event.shiftKey) {
        if (!inside || active === first) {
          event.preventDefault();
          last.focus();
        }
        return;
      }
      if (!inside || active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    if (enabled) doc.addEventListener('keydown', handleKeyDown, true);
    return (): void => {
      if (enabled) {
        doc.removeEventListener('keydown', handleKeyDown, true);
        removeFocusTrap(doc, trapId);
      }
      if (!enabled && initialFocusAppliedRef?.current !== true) return;
      const cleanupGeneration = ++effectGenerationRef.current;
      queueMicrotask(() => {
        if (
          effectGenerationRef.current !== cleanupGeneration &&
          enabledRef.current === enabled
        )
          return;

        const active = doc.activeElement;
        const stillOurs =
          active === null || active === doc.body || card.contains(active);
        if (!stillOurs || restoreFocusWhenRef.current?.() === false) return;

        const restoreTarget =
          previouslyFocused !== null &&
          previouslyFocused !== doc.body &&
          isRestorable(previouslyFocused, doc, ownerDocument)
            ? previouslyFocused
            : resolveFallbackFocus(restoreFocusRefRef.current, doc);
        const restore = (attempt: number): void => {
          if (!restoreTarget) return;
          restoreTarget.focus();
          const view = doc.defaultView;
          if (
            doc.activeElement === restoreTarget ||
            attempt >= INERT_RESTORE_ATTEMPTS ||
            !view ||
            restoreTarget.closest(COVERED_SHELL_SELECTOR) === null
          )
            return;
          view.requestAnimationFrame((): void => {
            const current = doc.activeElement;
            if (current === null || current === doc.body) restore(attempt + 1);
          });
        };
        restore(0);
      });
    };
  }, [cardRef, enabled, ownerDocument]);
}

function useDialogInitialFocusTarget(
  surfaceRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  onFocus?: () => void,
): void {
  useEffect(() => {
    if (!enabled) return;
    const surface = surfaceRef.current;
    if (!surface) return;
    const doc = surface.ownerDocument;
    const view = doc.defaultView;
    if (!view) return;

    const selector = DIALOG_INITIAL_FOCUS_TARGET_SELECTOR;
    let userInteracted = false;
    let interactedAfterTarget = false;
    let suppressedTarget = false;
    let activationControl: Element | null = null;
    let target: HTMLElement | null = null;
    let frame: number | null = null;
    let framesRemaining = 0;

    const cancelFocusFrames = (): void => {
      if (frame !== null && typeof view.cancelAnimationFrame === 'function')
        view.cancelAnimationFrame(frame);
      frame = null;
      framesRemaining = 0;
    };
    const markUserInteraction = (event: Event): void => {
      userInteracted = true;
      if (target !== null) interactedAfterTarget = true;
      activationControl = null;
      const isActivation =
        event.type === 'pointerdown' ||
        (event instanceof view.KeyboardEvent &&
          (event.key === 'Enter' || event.key === ' '));
      const eventTarget = event.target;
      if (isActivation && eventTarget instanceof view.Element) {
        const control = eventTarget.closest('button, [role="button"]');
        if (control && surface.contains(control)) activationControl = control;
      }
      cancelFocusFrames();
    };
    const focusInitialTarget = (
      nextTarget: HTMLElement | null,
      retry = false,
    ): void => {
      if (
        !nextTarget ||
        !surface.contains(nextTarget) ||
        !focusableWithin(surface).includes(nextTarget)
      )
        return;
      const targetChanged = target !== nextTarget;
      if (targetChanged) {
        target = nextTarget;
        interactedAfterTarget = false;
        const role = activationControl?.getAttribute('role');
        const isToggle =
          activationControl?.hasAttribute('aria-pressed') === true ||
          activationControl?.hasAttribute('aria-checked') === true ||
          role === 'tab' ||
          role === 'switch';
        const isCollapsedDisclosure =
          activationControl?.getAttribute('aria-expanded') === 'false';
        suppressedTarget =
          userInteracted &&
          (activationControl === null || isToggle || isCollapsedDisclosure);
        cancelFocusFrames();
        if (suppressedTarget) return;
      } else {
        if (!retry || suppressedTarget || interactedAfterTarget) return;
      }

      framesRemaining = 2;
      const focus = (): void => {
        if (
          !target?.isConnected ||
          !surface.contains(target) ||
          !focusableWithin(surface).includes(target) ||
          suppressedTarget ||
          interactedAfterTarget
        )
          return;
        target.focus();
        if (doc.activeElement === target) {
          onFocus?.();
        }
        framesRemaining -= 1;
        if (
          framesRemaining > 0 &&
          typeof view.requestAnimationFrame === 'function'
        )
          frame = view.requestAnimationFrame(focus);
      };
      focus();
    };
    const focusRegisteredTarget = (event: Event): void => {
      const nextTarget = event.target;
      if (
        nextTarget instanceof view.HTMLElement &&
        nextTarget.matches(selector)
      )
        focusInitialTarget(nextTarget);
    };
    const retryFocusInitialTarget = (): void => {
      focusInitialTarget(target, true);
    };

    doc.addEventListener('pointerdown', markUserInteraction, true);
    doc.addEventListener('keydown', markUserInteraction, true);
    surface.addEventListener(
      DIALOG_INITIAL_FOCUS_TARGET_EVENT,
      focusRegisteredTarget,
    );
    surface.addEventListener('animationend', retryFocusInitialTarget, true);
    surface.addEventListener('transitionend', retryFocusInitialTarget, true);
    focusInitialTarget(surface.querySelector<HTMLElement>(selector));
    return (): void => {
      cancelFocusFrames();
      doc.removeEventListener('pointerdown', markUserInteraction, true);
      doc.removeEventListener('keydown', markUserInteraction, true);
      surface.removeEventListener(
        DIALOG_INITIAL_FOCUS_TARGET_EVENT,
        focusRegisteredTarget,
      );
      surface.removeEventListener(
        'animationend',
        retryFocusInitialTarget,
        true,
      );
      surface.removeEventListener(
        'transitionend',
        retryFocusInitialTarget,
        true,
      );
    };
  }, [enabled, onFocus, surfaceRef]);
}

export function CloseButton({
  onClick,
  disabled = false,
}: {
  onClick: () => void;
  disabled?: boolean;
}): JSX.Element {
  return (
    <Button
      variant="ghost"
      size="compact"
      iconOnly
      onClick={onClick}
      disabled={disabled}
      aria-label="Close"
    >
      <AppCatalogCloseIcon size={16} exactSize aria-hidden="true" />
    </Button>
  );
}

export function DialogModal(props: DialogModalProps): JSX.Element | null {
  const waitsForBase =
    useContext(StackParent) !== null && props.motion === 'stack-sheet';
  const [baseMounted, setBaseMounted] = useState(false);
  useLayoutEffect(() => {
    if (waitsForBase) setBaseMounted(true);
  }, [waitsForBase]);
  if (waitsForBase && !baseMounted) return null;
  return <DialogModalCard {...props} />;
}

function DialogModalCard({
  onClose,
  variant = 'default',
  header = 'default',
  title,
  subtitle,
  titleId,
  maxWidth = 'lg',
  children,
  className = '',
  maxHeight,
  height,
  minHeight,
  retainContentHeight = false,
  scrollableBody = true,
  closeOnBackdrop = true,
  headerBorder = true,
  closeButtonDisabled = false,
  headerSpacing = 'default',
  inset = 'section',
  dataTestId,
  ariaDescribedBy,
  headerActions,
  topRightActions,
  footer,
  footerDivider = false,
  showCloseButton = true,
  headerAlignment = 'start',
  overlayClassName = '',
  overlayDataTestId,
  containment = 'window',
  fillWindow = false,
  backdrop = 'scrim',
  motion = 'default',
  placement = 'center',
  closeOnEscape = closeOnBackdrop,
  ownerDocument,
  portalContainer,
  trapFocus: trapFocusProp,
  initialFocus = 'control',
  initialFocusRef,
  keepTouchKeyboardClosed = false,
  restoreFocusRef,
  restoreFocusWhen,
  onEntered,
}: DialogModalProps): JSX.Element | null {
  const hidden = useContext(HiddenSubtreeContext);
  const generatedTitleId = useId();
  const id = titleId ?? generatedTitleId;
  const pageShape = variant === 'page';
  const trapFocus = trapFocusProp ?? true;
  const confirmShape = variant === 'confirm' || variant === 'confirm-wide';
  const borderClass = headerBorder && !confirmShape ? 'border-b' : '';
  const owned = inset === 'section';
  const headerBottomClass = headerSpacing === 'tight' ? 'pb-2' : 'pb-4';
  const headerTopClass = pageShape ? 'pt-6' : 'pt-5';
  const headerPadClass = confirmShape
    ? `pl-6 pr-4.5 ${headerTopClass}`
    : `pl-6 pr-4.5 ${headerTopClass} ${headerBottomClass}`;
  const bodyBottomClass = !footer
    ? 'pb-6'
    : footerDivider
      ? 'pb-4 empty:pb-0'
      : 'pb-1';
  const ownedBodyClass = `flex ${scrollableBody ? 'flex-1 ' : 'min-h-0 flex-1 '}flex-col gap-4 px-6 ${
    headerBorder && !confirmShape ? (pageShape ? 'pt-6' : 'pt-4') : ''
  } ${bodyBottomClass}`;
  const footerPadClass = footerDivider ? 'p-6' : 'px-6 pb-6 pt-4';
  const titleClass = pageShape
    ? 'text-lg font-semibold fg-primary'
    : confirmShape
      ? 'text-m font-medium text-balance fg-primary'
      : 'text-m font-medium fg-primary';
  const subtitleClass = pageShape
    ? 'text-s fg-secondary'
    : 'text-xs text-pretty fg-secondary';
  const titleLineClass = pageShape ? 'h-7' : 'h-6';
  const widthClass =
    variant === 'confirm'
      ? 'max-w-95'
      : variant === 'confirm-wide'
        ? 'max-w-100'
        : pageShape || fillWindow
          ? 'max-w-none'
          : maxWidthClasses[maxWidth];
  const renderCloseButton = showCloseButton && !confirmShape;
  const overlayPadClass = fillWindow
    ? 'p-0'
    : pageShape
      ? 'px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-6 sm:pt-[max(1.5rem,env(safe-area-inset-top))] sm:pb-[max(1.5rem,env(safe-area-inset-bottom))]'
      : maxWidth === 'full'
        ? 'pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] sm:p-4'
        : 'p-4';
  const placementClass =
    placement === 'top'
      ? `items-start ${TOP_PLACEMENT_PADDING_CLASS}`
      : 'items-center';
  const resolvedMaxHeight = fillWindow
    ? '100%'
    : (maxHeight ??
      (pageShape
        ? '100%'
        : placement === 'top'
          ? TOP_PLACEMENT_MAX_HEIGHT
          : 'min(80vh, 85dvh)'));
  const radiusClass = fillWindow
    ? 'rounded-none'
    : maxWidth === 'full' && !pageShape
      ? 'rounded-none sm:rounded-2xl'
      : 'rounded-2xl';
  const heightClass =
    pageShape || fillWindow
      ? 'h-full'
      : maxWidth === 'full'
        ? 'h-full sm:h-auto'
        : '';
  const cardRef = useRef<HTMLDivElement | null>(null);

  useOverlayEscape(
    !hidden,
    (): void => {
      if (closeOnEscape) onClose();
    },
    ownerDocument,
  );

  const focusCard = trapFocus && initialFocus === 'dialog';
  const initialFocusAppliedRef = useRef(false);
  const markInitialFocusApplied = useCallback((): void => {
    initialFocusAppliedRef.current = true;
  }, []);
  useModalFocusTrap(cardRef, {
    enabled: trapFocus,
    initialFocusAppliedRef,
    focusSurface: focusCard,
    initialFocusRef,
    keepTouchKeyboardClosed,
    restoreFocusRef,
    restoreFocusWhen,
    containment,
    ownerDocument,
  });
  useDialogInitialFocusTarget(
    cardRef,
    !(keepTouchKeyboardClosed && isCoarsePointer(ownerDocument)),
    markInitialFocusApplied,
  );
  const backdropDismiss = useBackdropDismiss(
    closeOnBackdrop ? onClose : undefined,
  );

  const overlayRef = useRef<HTMLDivElement | null>(null);
  const animated = motion !== 'none';
  const parentCard = useContext(StackParent);
  const sheet = motion === 'stack-sheet';
  const onEnteredRef = useRef(onEntered);
  useLayoutEffect(() => {
    onEnteredRef.current = onEntered;
  }, [onEntered]);
  useLayoutEffect(() => {
    const parent = parentCard?.current;
    const card = cardRef.current;
    let entering = true;
    const entered = (): void => {
      if (!entering) return;
      entering = false;
      onEnteredRef.current?.();
    };
    if (!sheet || !parent || !card) {
      entered();
      return;
    }
    const align = (): void => {
      parent.style.translate =
        placement === 'top'
          ? '0 -8px'
          : `0 calc(50% - ${card.offsetHeight / 2 + 8}px)`;
    };
    enterDialogSheet(card, parent, entered);
    parent.inert = true;
    parent.dataset.covered = '';
    align();
    const observer =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(align);
    observer?.observe(card);
    return (): void => {
      entering = false;
      observer?.disconnect();
      parent.inert = false;
      delete parent.dataset.covered;
      parent.style.removeProperty('translate');
    };
  }, [parentCard, placement, sheet]);

  const cardMotion =
    !animated || sheet
      ? ''
      : motion === 'stack-base'
        ? 'relative origin-top motion-safe:transition-[scale,translate] duration-300 ease-drawer motion-safe:starting:scale-96 data-covered:duration-400 data-covered:scale-94 ' +
          'after:pointer-events-none after:absolute after:inset-0 after:bg-overlay-scrim after:opacity-0 data-covered:after:opacity-100 motion-safe:after:transition-opacity after:duration-300 after:ease-drawer data-covered:after:duration-400'
        : 'transition-[scale] duration-250 ease-drawer motion-safe:starting:scale-96';
  useLayoutEffect(() => {
    const node = overlayRef.current;
    if (!node || !animated) return undefined;
    const mountedIn = node.parentNode;
    const stackBase = sheet ? parentCard?.current : null;
    if (!stackBase) prepareDialogExitStyles(node.ownerDocument);
    return (): void => {
      const parent = node.parentNode ?? mountedIn;
      const snapshot = snapshotDialog(node);
      if (!snapshot || !parent) return;
      queueMicrotask(() => {
        if (!node.isConnected && !stackBase?.inert)
          playDialogExit(snapshot, parent, stackBase);
      });
    };
  }, [animated, parentCard, sheet]);

  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!card || !retainContentHeight) return;
    const minimum = sheet ? (parentCard?.current?.offsetHeight ?? 0) : 0;
    let peak = 0;
    const reserve = (): void => {
      const height = Math.max(minimum, card.offsetHeight);
      if (height <= peak) return;
      peak = height;
      card.style.setProperty('--dialog-content-height', `${peak}px`);
    };
    reserve();
    const observer =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(reserve);
    observer?.observe(card);
    return (): void => {
      observer?.disconnect();
      card.style.removeProperty('--dialog-content-height');
    };
  }, [retainContentHeight, parentCard, sheet]);

  const footerLine =
    footer && footerDivider ? (
      <div className="shrink-0 px-6">
        <Divider />
      </div>
    ) : null;
  const overlay: JSX.Element = (
    <div
      ref={overlayRef}
      data-canopy-browser-native-overlay="true"
      data-canopy-overlay-root="modal"
      data-canopy-overlay-containment={containment}
      data-testid={overlayDataTestId}
      className={`${containment === 'parent' ? 'absolute' : 'fixed'} inset-0 z-modal flex ${placementClass} justify-center ${sheet ? '' : 'bg-overlay-scrim'} ${animated && !sheet ? 'transition-opacity duration-250 ease-drawer starting:opacity-0' : ''} ${backdrop === 'blur' ? 'backdrop-blur-md' : ''} ${overlayPadClass} ${overlayClassName}`}
      {...backdropDismiss}
    >
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        aria-describedby={ariaDescribedBy}
        data-testid={dataTestId}
        data-dialog-card=""
        data-stack-sheet={sheet || undefined}
        tabIndex={trapFocus ? -1 : undefined}
        className={`electron-no-drag w-full ${widthClass} ${heightClass} flex flex-col overflow-hidden ${radiusClass} bg-card shadow-xl ${cardMotion} ${trapFocus ? 'outline-none' : ''} ${className}`}
        style={{
          maxHeight: resolvedMaxHeight,
          height,
          minHeight: retainContentHeight
            ? `min(${resolvedMaxHeight}, var(--dialog-content-height, 0px))`
            : minHeight,
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {header === 'content' ? null : (
          <div
            className={`flex ${headerAlignment === 'center' ? 'items-center' : 'items-start'} justify-between ${headerPadClass} ${borderClass}`}
          >
            <div className="min-w-0 flex-1">
              <h2 id={id} className={titleClass}>
                {title}
              </h2>
              {(subtitle || headerActions) && (
                <div className="mt-0.5 flex items-center gap-3">
                  {subtitle && <p className={subtitleClass}>{subtitle}</p>}
                  {headerActions && (
                    <div className="ml-auto flex items-center gap-2">
                      {headerActions}
                    </div>
                  )}
                </div>
              )}
            </div>
            <div
              className={`flex ${titleLineClass} shrink-0 items-center gap-2`}
            >
              {topRightActions}
              {renderCloseButton ? (
                <CloseButton onClick={onClose} disabled={closeButtonDisabled} />
              ) : null}
            </div>
          </div>
        )}
        {scrollableBody ? (
          <OverlayScrollArea
            className="flex-1"
            edgeFadeSize={footer && footerDivider ? 16 : 0}
            viewportClassName={`-mt-1 flex flex-col overscroll-contain pt-1 ${footer && !owned ? 'pb-1' : ''}`}
            viewportProps={{ 'data-dialog-body': '' }}
            contentClassName="contents"
            thumbEndInset={16}
          >
            {owned ? (
              <div className={ownedBodyClass}>{children}</div>
            ) : (
              children
            )}
            {footerLine}
          </OverlayScrollArea>
        ) : owned ? (
          <div className={ownedBodyClass} data-dialog-body="">
            {children}
          </div>
        ) : (
          children
        )}
        {!scrollableBody && footerLine}
        {footer ? (
          <div
            data-dialog-footer=""
            className={`flex shrink-0 items-center justify-end gap-2 ${footerPadClass}`}
          >
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  );

  const targetDocument =
    ownerDocument ?? (typeof document !== 'undefined' ? document : undefined);

  const bounded = (
    <ComposerNoticeOverlayBoundary>
      {motion === 'stack-base' ? (
        <StackParent.Provider value={cardRef}>{overlay}</StackParent.Provider>
      ) : (
        overlay
      )}
    </ComposerNoticeOverlayBoundary>
  );
  if (hidden) return null;
  if (containment === 'parent') return bounded;
  const targetContainer = portalContainer ?? targetDocument?.body;
  return targetContainer ? createPortal(bounded, targetContainer) : bounded;
}

interface WindowPageProps {
  readonly open?: boolean;
  readonly onClose: () => void;
  readonly keepMounted?: boolean;
  readonly 'aria-label'?: string;
  readonly 'aria-labelledby'?: string;
  readonly id?: string;
  readonly dataTestId?: string;
  readonly initialFocusRef?: RefObject<HTMLElement | null>;
  readonly restoreFocusRef?: RefObject<HTMLElement | null>;
  readonly portal?: boolean;
  readonly ownerDocument?: Document;
  readonly children: ReactNode;
}

export function WindowPage({
  open = true,
  onClose,
  keepMounted = false,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  id,
  dataTestId,
  initialFocusRef,
  restoreFocusRef,
  portal = true,
  ownerDocument,
  children,
}: WindowPageProps): JSX.Element | null {
  const pageRef = useRef<HTMLDivElement | null>(null);
  useOverlayEscape(open, onClose, ownerDocument);
  useModalFocusTrap(pageRef, {
    enabled: open,
    focusSurface: false,
    initialFocusRef,
    restoreFocusRef,
    restoreFocusWhen: undefined,
    containment: 'window',
    ownerDocument,
  });
  useDialogInitialFocusTarget(pageRef, open);
  if (!open && !keepMounted) return null;
  const page = (
    <div
      ref={pageRef}
      id={id}
      role={open ? 'dialog' : undefined}
      aria-modal={open ? 'true' : undefined}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      aria-hidden={open ? undefined : 'true'}
      inert={!open}
      data-canopy-browser-native-overlay={open ? 'true' : undefined}
      data-canopy-overlay-root={open ? 'modal' : undefined}
      data-canopy-overlay-containment="window"
      data-testid={dataTestId}
      className={`fixed inset-0 z-modal flex ${open ? '' : 'pointer-events-none'}`}
    >
      {children}
    </div>
  );
  const portalDocument =
    ownerDocument ?? (typeof document === 'undefined' ? undefined : document);
  const bounded = (
    <ComposerNoticeOverlayBoundary>{page}</ComposerNoticeOverlayBoundary>
  );
  return !portal || portalDocument === undefined
    ? bounded
    : createPortal(bounded, portalDocument.body);
}
