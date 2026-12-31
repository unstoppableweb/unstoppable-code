import {
  cloneElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEventHandler,
  type JSX,
  type KeyboardEventHandler,
  type SyntheticEvent,
  type MouseEventHandler,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal, flushSync } from 'react-dom';
import { ABOVE_BROWSER_ATTRIBUTE } from '../lib/above-browser';
import {
  lastPointerWasTouch,
  trackInputModality,
  wasFocusVisible,
} from '../lib/input-modality';
import { replayBlockOf } from '../lib/replay-privacy';
import { isImeComposing, useTooltipEscape } from './tooltip-escape';
import { useTooltipHandoff } from './tooltip-handoff';
import { escapeStartedInBoundary } from './useOverlayEscape';
import { computeMenuPosition } from './Menu';

const TOOLTIP_GAP = 6;
export const ITEM_PREVIEW_OPEN_DELAY_MS = 500;
const VIEWPORT_PADDING = 8;
const INTERACTIVE_CLOSE_GRACE_MS = 120;
const DEFAULT_TRIGGER_OPEN_KEYS: readonly string[] = ['Enter', ' '];

export type HoverCardSurfacePadding =
  | 'compact'
  | 'default'
  | 'relaxed'
  | 'card'
  | 'frame'
  | 'flush';

const SURFACE_PADDING_CLASS_NAMES: Record<HoverCardSurfacePadding, string> = {
  compact: 'px-2 py-1',
  default: 'px-2 py-1.5',
  relaxed: 'px-2.5 py-1.5',
  card: 'px-3 py-2',
  frame: 'p-1',
  flush: 'p-0',
};

export function hoverCardSurfaceClassName({
  elevation = 'tooltip',
  tone = 'default',
  surfacePadding = 'default',
  surfaceWidth,
}: {
  elevation?: 'tooltip' | 'menu';
  tone?: 'default' | 'inverse';
  surfacePadding?: HoverCardSurfacePadding;
  surfaceWidth?: HoverCardSurfaceWidth;
}): string {
  return `text-left text-2xs font-normal ${
    elevation === 'menu' ? 'rounded-lg shadow-xl' : 'rounded-md shadow-tooltip'
  } ${
    tone === 'inverse'
      ? 'bg-tooltip-inverse fg-tooltip-inverse'
      : 'bg-quaternary fg-primary'
  } ${SURFACE_PADDING_CLASS_NAMES[surfacePadding]}${
    surfaceWidth ? ` ${SURFACE_WIDTH_CLASS_NAMES[surfaceWidth]}` : ''
  }`;
}

export const PREVIEW_CARD_SURFACE = {
  elevation: 'menu',
  surfacePadding: 'card',
  surfaceWidth: 'preview-card',
} as const satisfies {
  elevation: 'menu';
  surfacePadding: HoverCardSurfacePadding;
  surfaceWidth: HoverCardSurfaceWidth;
};

export type HoverCardSurfaceWidth = 'preview-card';

const SURFACE_WIDTH_CLASS_NAMES: Record<HoverCardSurfaceWidth, string> = {
  'preview-card': 'w-70 max-w-[calc(100vw-2rem)]',
};

interface HoverCardTriggeredProps {
  content: ReactNode;
  deferUntilInteraction?: boolean;
  resetKey?: string | number;
  children: ReactElement<HoverCardTriggerProps>;
  dataTestId?: string;
  id?: string;
  disabled?: boolean;
  suppressed?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  openDelay?: number;
  handoffMotion?: 'jump' | 'slide';
  focusOpenDelay?: number;
  suppressPointerHover?: boolean;
  showOnPress?: boolean;
  surfaceClassName?: string;
  surfacePadding?: HoverCardSurfacePadding;
  surfaceWidth?: HoverCardSurfaceWidth;
  tone?: 'default' | 'inverse';
  elevation?: 'tooltip' | 'menu';
  preferRightPlacement?: boolean;
  getRightPlacementBoundary?: (trigger: HTMLElement) => Element | null;
  rightPlacementAlign?: 'center' | 'start';
  placement?: 'auto' | 'below-start';
  placementGap?: number;
  getPlacementAnchor?: (trigger: HTMLElement) => Element | null;
  triggerWrapperClassName?: string;
  triggerDisplay?: 'inline-flex' | 'contents';
  interactive?: boolean;
  aboveBrowser?: boolean;
  openOnTriggerKey?: boolean;
  triggerOpenKeys?: readonly string[];
  dismissOnEscape?: boolean;
  containEvents?: boolean;
}

export interface HoverCardTriggerProps {
  'aria-controls'?: string;
  'aria-describedby'?: string;
  'aria-expanded'?: boolean;
  onBlur?: FocusEventHandler<HTMLElement>;
  onFocus?: FocusEventHandler<HTMLElement>;
  onMouseEnter?: MouseEventHandler<HTMLElement>;
  onMouseLeave?: MouseEventHandler<HTMLElement>;
}

const mergeDescribedBy = (
  existing: string | undefined,
  tooltipId: string | undefined,
): string | undefined =>
  [existing, tooltipId]
    .filter((value): value is string => Boolean(value))
    .join(' ') || undefined;

const ariaStateWhenInteractive = (
  interactive: boolean,
  expanded: boolean,
  controls: string | undefined,
):
  | {
      readonly 'aria-expanded': boolean;
      readonly 'aria-controls': string | undefined;
    }
  | Record<string, never> =>
  interactive ? { 'aria-expanded': expanded, 'aria-controls': controls } : {};

function stopAtSurface(event: SyntheticEvent): void {
  event.stopPropagation();
}

interface TooltipControllerHandlers {
  enter: () => void;
  leave: () => void;
  focus: FocusEventHandler<HTMLSpanElement>;
  blur: FocusEventHandler<HTMLElement>;
  keyDown: KeyboardEventHandler<HTMLSpanElement>;
  contextMenu: MouseEventHandler<HTMLSpanElement>;
}

interface ExternalTooltipTrigger {
  ref: RefObject<HTMLSpanElement | null>;
  handlers: RefObject<TooltipControllerHandlers | null>;
  onOpenChange: (open: boolean) => void;
}

type FocusReturnTarget = Pick<HTMLElement, 'focus' | 'isConnected'>;

function isDomNode(target: EventTarget): target is Node {
  return 'nodeType' in target && typeof target.nodeType === 'number';
}

function isFocusReturnTarget(
  target: EventTarget,
): target is EventTarget & FocusReturnTarget {
  return (
    isDomNode(target) &&
    target.nodeType === Node.ELEMENT_NODE &&
    'focus' in target &&
    typeof target.focus === 'function'
  );
}

type TooltipDelay =
  | { readonly phase: 'idle' }
  | {
      readonly phase: 'opening' | 'closing';
      readonly view: Window;
      readonly id: number;
    };

export function HoverCard(props: HoverCardProps): JSX.Element | null {
  if (isAnchored(props)) {
    return props.open ? <AnchoredHoverCard {...props} /> : null;
  }
  return props.deferUntilInteraction ? (
    <DeferredHoverCard {...props} />
  ) : (
    <HoverCardController {...props} />
  );
}

export type HoverCardProps = HoverCardTriggeredProps | HoverCardAnchoredProps;

function isAnchored(props: HoverCardProps): props is HoverCardAnchoredProps {
  return props.children === undefined;
}

function DeferredHoverCard(props: HoverCardTriggeredProps): JSX.Element {
  const triggerRef = useRef<HTMLSpanElement | null>(null);
  const handlers = useRef<TooltipControllerHandlers | null>(null);
  const [activation, setActivation] = useState<{
    resetKey: HoverCardTriggeredProps['resetKey'];
  } | null>(null);
  const active = activation !== null && activation.resetKey === props.resetKey;
  const [open, setOpen] = useState(false);
  const generatedId = useId();
  const tooltipId = props.id ?? generatedId;
  useEffect((): void => {
    const doc = triggerRef.current?.ownerDocument;
    if (doc) trackInputModality(doc);
  }, [props.disabled]);
  useLayoutEffect((): void => {
    setActivation(null);
    setOpen(false);
  }, [props.resetKey]);
  useLayoutEffect((): void => {
    if (props.open !== undefined && !props.disabled)
      setActivation({ resetKey: props.resetKey });
  }, [props.disabled, props.open, props.resetKey]);

  const activate = (): TooltipControllerHandlers | null => {
    if (props.disabled || props.suppressed) return null;
    if (!handlers.current) {
      flushSync(() => setActivation({ resetKey: props.resetKey }));
    }
    return handlers.current;
  };
  const enter = (): void => {
    if (props.suppressPointerHover) return;
    activate()?.enter();
  };
  const focus: FocusEventHandler<HTMLSpanElement> = (event): void => {
    if (wasFocusVisible(event.target)) activate()?.focus(event);
  };
  const keyDown: KeyboardEventHandler<HTMLSpanElement> = (event): void => {
    const opens =
      props.interactive &&
      props.openOnTriggerKey !== false &&
      (props.triggerOpenKeys ?? DEFAULT_TRIGGER_OPEN_KEYS).includes(event.key);
    (opens ? activate() : handlers.current)?.keyDown(event);
  };
  if (props.disabled) return <>{props.children}</>;
  const described = active && (props.open ?? open) && !props.suppressed;
  const trigger = cloneElement(props.children, {
    'aria-describedby': mergeDescribedBy(
      props.children.props['aria-describedby'],
      described ? tooltipId : undefined,
    ),
    ...ariaStateWhenInteractive(
      props.interactive === true,
      described,
      described ? tooltipId : undefined,
    ),
  });
  return (
    <span
      ref={triggerRef}
      className={`relative ${props.triggerDisplay ?? 'inline-flex'} ${props.triggerWrapperClassName ?? ''}`.trim()}
      onMouseEnter={enter}
      onMouseMove={open ? undefined : enter}
      onMouseLeave={() => handlers.current?.leave()}
      onFocus={focus}
      onBlur={(event) => handlers.current?.blur(event)}
      onKeyDown={keyDown}
      onContextMenu={(event) => handlers.current?.contextMenu(event)}
    >
      {trigger}
      {active && (
        <HoverCardController
          {...props}
          id={tooltipId}
          externalTrigger={{ ref: triggerRef, handlers, onOpenChange: setOpen }}
        />
      )}
    </span>
  );
}

function HoverCardController({
  content,
  children,
  dataTestId,
  id,
  disabled = false,
  suppressed = false,
  open: controlledOpen,
  onOpenChange,
  openDelay = 0,
  handoffMotion = 'jump',
  focusOpenDelay = openDelay,
  suppressPointerHover = false,
  showOnPress = false,
  surfaceClassName,
  surfacePadding = 'default',
  surfaceWidth,
  tone = 'default',
  elevation = 'tooltip',
  preferRightPlacement = false,
  getRightPlacementBoundary,
  rightPlacementAlign = 'center',
  placement = 'auto',
  placementGap = TOOLTIP_GAP,
  getPlacementAnchor,
  triggerWrapperClassName = '',
  triggerDisplay = 'inline-flex',
  interactive = false,
  aboveBrowser = false,
  openOnTriggerKey = true,
  triggerOpenKeys = DEFAULT_TRIGGER_OPEN_KEYS,
  dismissOnEscape = controlledOpen === undefined,
  containEvents = false,
  externalTrigger,
}: HoverCardTriggeredProps & {
  externalTrigger?: ExternalTooltipTrigger;
}): JSX.Element {
  const containsEvents = interactive && containEvents;
  const ownTriggerRef = useRef<HTMLSpanElement | null>(null);
  const triggerRef = externalTrigger?.ref ?? ownTriggerRef;
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<FocusReturnTarget | null>(null);
  const focusTooltipOnOpenRef = useRef(false);
  const suppressNextTriggerFocusRef = useRef(false);
  const pointerHoverRef = useRef(false);
  const pointerInsideRef = useRef(false);
  const escapeDismissedRef = useRef(false);
  const contextMenuDismissedRef = useRef(false);
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = useCallback(
    (next: boolean): void => {
      setInternalOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );
  const [position, setPosition] = useState<{
    top: number;
    left: number;
  } | null>(null);
  const generatedTooltipId = useId();
  const tooltipId = id ?? generatedTooltipId;

  const delayRef = useRef<TooltipDelay>({ phase: 'idle' });
  const clearDelay = useCallback((phase?: 'opening' | 'closing'): void => {
    const pending = delayRef.current;
    if (pending.phase === 'idle' || (phase && pending.phase !== phase)) return;
    pending.view.clearTimeout(pending.id);
    delayRef.current = { phase: 'idle' };
  }, []);
  useEffect(() => {
    if (disabled || suppressed) {
      clearDelay('opening');
      setInternalOpen(false);
    }
    return (): void => clearDelay('opening');
  }, [clearDelay, disabled, suppressed, openDelay]);

  const scheduleDelay = useCallback(
    (phase: 'opening' | 'closing', delay: number): void => {
      const view = triggerRef.current?.ownerDocument.defaultView ?? window;
      const id = view.setTimeout(() => {
        delayRef.current = { phase: 'idle' };
        setOpen(phase === 'opening');
      }, delay);
      delayRef.current = { phase, view, id };
    },
    [setOpen, triggerRef],
  );

  const closeTooltip = useCallback((): void => {
    clearDelay();
    setOpen(false);
  }, [clearDelay, setOpen]);

  const handoff = useTooltipHandoff({
    open: open && !suppressed && !disabled,
    positioned: position !== null,
    close: closeTooltip,
    triggerRef,
    surfaceRef: tooltipRef,
    slide: handoffMotion === 'slide',
  });

  const showTooltipAfter = useCallback(
    (delay: number): void => {
      if (
        suppressed ||
        escapeDismissedRef.current ||
        contextMenuDismissedRef.current
      )
        return;
      clearDelay('closing');
      handoff.setLeaving(false);
      if (delayRef.current.phase === 'opening') return;
      if (delay <= 0) {
        setOpen(true);
        return;
      }
      scheduleDelay('opening', delay);
    },
    [clearDelay, handoff, scheduleDelay, suppressed, setOpen],
  );
  const showTooltip = useCallback(
    (): void => showTooltipAfter(openDelay),
    [openDelay, showTooltipAfter],
  );

  const showPointerTooltip = useCallback((): void => {
    pointerInsideRef.current = true;
    if (
      suppressPointerHover ||
      lastPointerWasTouch(triggerRef.current?.ownerDocument)
    )
      return;
    pointerHoverRef.current = true;
    showTooltipAfter(handoff.pointerOpenDelay(openDelay));
  }, [handoff, openDelay, showTooltipAfter, suppressPointerHover]);

  useEffect((): void => {
    if (controlledOpen === false) {
      clearDelay();
      setInternalOpen(false);
    }
  }, [clearDelay, controlledOpen]);

  useEffect((): void => {
    if (suppressPointerHover && pointerHoverRef.current) closeTooltip();
  }, [closeTooltip, suppressPointerHover]);

  const requestClose = useCallback((): void => {
    escapeDismissedRef.current = false;
    const linger = Math.max(
      handoff.closeDelay,
      interactive ? INTERACTIVE_CLOSE_GRACE_MS : 0,
    );
    if (linger <= 0) {
      closeTooltip();
      return;
    }
    clearDelay();
    handoff.setLeaving(true);
    scheduleDelay('closing', linger);
  }, [clearDelay, closeTooltip, handoff, interactive, scheduleDelay]);

  const handlePointerLeave = useCallback((): void => {
    pointerInsideRef.current = false;
    contextMenuDismissedRef.current = false;
    requestClose();
  }, [requestClose]);

  const handleBlur: FocusEventHandler<HTMLElement> = useCallback(
    (event): void => {
      const next = event.relatedTarget;
      if (
        next !== null &&
        isDomNode(next) &&
        (triggerRef.current?.contains(next) ||
          tooltipRef.current?.contains(next))
      ) {
        return;
      }
      if (interactive && pointerInsideRef.current) return;
      requestClose();
    },
    [interactive, requestClose],
  );

  const showing = open && !suppressed && !disabled;
  useEffect((): void => {
    if (!showing) pointerInsideRef.current = false;
  }, [showing]);
  const dismissByEscape = useCallback((): void => {
    escapeDismissedRef.current = true;
    closeTooltip();
  }, [closeTooltip]);
  useTooltipEscape({
    active: dismissOnEscape && showing,
    triggerRef,
    onEscape: dismissByEscape,
  });
  const handleTriggerContextMenu: MouseEventHandler<HTMLSpanElement> =
    useCallback(
      (event): void => {
        const target = event.target;
        if (isDomNode(target) && triggerRef.current?.contains(target)) {
          contextMenuDismissedRef.current = true;
          closeTooltip();
        }
      },
      [closeTooltip, triggerRef],
    );

  const focusTooltipContent = useCallback((): boolean => {
    const focusTarget = tooltipRef.current?.querySelector<HTMLElement>(
      '[data-rich-tooltip-autofocus], [tabindex]:not([tabindex="-1"]), button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled])',
    );
    focusTarget?.focus();
    return Boolean(focusTarget);
  }, []);

  const handleFocusVisible: FocusEventHandler<HTMLElement> = useCallback(
    (event): void => {
      if (!wasFocusVisible(event.target)) return;
      pointerHoverRef.current = false;
      showTooltipAfter(focusOpenDelay);
    },
    [focusOpenDelay, showTooltipAfter],
  );

  const handleTriggerFocus: FocusEventHandler<HTMLSpanElement> = useCallback(
    (event): void => {
      if (suppressNextTriggerFocusRef.current) {
        suppressNextTriggerFocusRef.current = false;
        return;
      }
      handleFocusVisible(event);
    },
    [handleFocusVisible],
  );

  const handleTriggerKeyDown: KeyboardEventHandler<HTMLSpanElement> =
    useCallback(
      (event): void => {
        if (
          dismissOnEscape &&
          event.key === 'Escape' &&
          !isImeComposing(event.nativeEvent) &&
          !escapeStartedInBoundary(
            event.target,
            event.currentTarget.ownerDocument,
          )
        ) {
          if (!showing) {
            if (delayRef.current.phase !== 'opening') return;
            clearDelay('opening');
            escapeDismissedRef.current = true;
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          dismissByEscape();
          return;
        }
        if (
          !interactive ||
          !openOnTriggerKey ||
          !triggerOpenKeys.includes(event.key)
        ) {
          return;
        }
        if (
          isDomNode(event.target) &&
          tooltipRef.current?.contains(event.target)
        ) {
          return;
        }
        event.preventDefault();
        returnFocusRef.current = isFocusReturnTarget(event.target)
          ? event.target
          : null;
        clearDelay('closing');
        setOpen(true);
        if (!focusTooltipContent()) {
          focusTooltipOnOpenRef.current = true;
        }
      },
      [
        clearDelay,
        dismissByEscape,
        dismissOnEscape,
        focusTooltipContent,
        interactive,
        openOnTriggerKey,
        setOpen,
        showing,
        triggerOpenKeys,
      ],
    );

  const handleTooltipKeyDown: KeyboardEventHandler<HTMLDivElement> =
    useCallback(
      (event): void => {
        if (!interactive) return;
        if (containEvents && (event.key === 'Enter' || event.key === ' ')) {
          event.stopPropagation();
          return;
        }
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        const returnFocusTarget = returnFocusRef.current;
        const canRestoreFocus = returnFocusTarget?.isConnected === true;
        if (canRestoreFocus) suppressNextTriggerFocusRef.current = true;
        closeTooltip();
        if (canRestoreFocus) returnFocusTarget.focus();
      },
      [closeTooltip, containEvents, interactive],
    );

  const updatePosition = useCallback((): void => {
    const trigger = triggerRef.current;
    const tooltip = tooltipRef.current;
    if (!trigger || !tooltip) return;

    const anchor = getPlacementAnchor?.(trigger) ?? trigger;
    if (!trigger.isConnected || anchor.checkVisibility?.() === false) {
      closeTooltip();
      return;
    }

    const rect = anchor.getBoundingClientRect();
    const tooltipWidth = tooltip.offsetWidth;
    const tooltipHeight = tooltip.offsetHeight;
    const view = trigger.ownerDocument.defaultView ?? window;
    const viewportWidth = view.innerWidth;
    const viewportHeight = view.innerHeight;

    if (preferRightPlacement) {
      const boundary = getRightPlacementBoundary?.(trigger);
      const rightLeft =
        (boundary?.getBoundingClientRect().right ?? rect.right) + TOOLTIP_GAP;
      const fitsRight =
        rightLeft + tooltipWidth <= viewportWidth - VIEWPORT_PADDING;
      if (fitsRight) {
        const preferredSideTop =
          rightPlacementAlign === 'start'
            ? rect.top
            : rect.top + rect.height / 2 - tooltipHeight / 2;
        const top = Math.min(
          Math.max(VIEWPORT_PADDING, preferredSideTop),
          Math.max(
            VIEWPORT_PADDING,
            viewportHeight - tooltipHeight - VIEWPORT_PADDING,
          ),
        );
        setPosition((previous) => {
          if (previous && previous.top === top && previous.left === rightLeft) {
            return previous;
          }
          return { top, left: rightLeft };
        });
        return;
      }
    }

    if (placement === 'below-start') {
      const { top, left } = belowStartPosition({
        rect,
        width: tooltipWidth,
        height: tooltipHeight,
        viewportWidth,
        viewportHeight,
        gap: placementGap,
      });
      setPosition((previous) => {
        if (previous && previous.top === top && previous.left === left) {
          return previous;
        }
        return { top, left };
      });
      return;
    }

    const preferredTop = rect.top - TOOLTIP_GAP - tooltipHeight;
    const fallbackTop = rect.bottom + TOOLTIP_GAP;
    const clampedMaxTop = Math.max(
      VIEWPORT_PADDING,
      viewportHeight - tooltipHeight - VIEWPORT_PADDING,
    );
    const top =
      preferredTop >= VIEWPORT_PADDING
        ? preferredTop
        : Math.min(fallbackTop, clampedMaxTop);

    const centerLeft = rect.left + rect.width / 2 - tooltipWidth / 2;
    const clampedMaxLeft = Math.max(
      VIEWPORT_PADDING,
      viewportWidth - tooltipWidth - VIEWPORT_PADDING,
    );
    const left = Math.min(
      Math.max(VIEWPORT_PADDING, centerLeft),
      clampedMaxLeft,
    );

    setPosition((previous) => {
      if (previous && previous.top === top && previous.left === left) {
        return previous;
      }
      return { top, left };
    });
  }, [
    closeTooltip,
    getPlacementAnchor,
    getRightPlacementBoundary,
    placement,
    placementGap,
    preferRightPlacement,
    rightPlacementAlign,
  ]);

  const [portalBody, setPortalBody] = useState<HTMLElement | null>(null);
  useLayoutEffect((): void => {
    if (disabled || !open) return;
    setPortalBody(triggerRef.current?.ownerDocument.body ?? null);
  }, [disabled, open]);
  const canPortal = portalBody !== null;

  useLayoutEffect((): void => {
    if (!open) {
      setPosition(null);
      return;
    }
    updatePosition();
  }, [canPortal, open, updatePosition]);

  useLayoutEffect(() => {
    if (!externalTrigger) return undefined;
    externalTrigger.handlers.current = {
      enter: showPointerTooltip,
      leave: handlePointerLeave,
      focus: handleTriggerFocus,
      blur: handleBlur,
      keyDown: handleTriggerKeyDown,
      contextMenu: handleTriggerContextMenu,
    };
    return (): void => {
      externalTrigger.handlers.current = null;
    };
  });

  useLayoutEffect((): void => {
    if (!open || position === null || !focusTooltipOnOpenRef.current) return;
    focusTooltipOnOpenRef.current = false;
    focusTooltipContent();
  }, [focusTooltipContent, open, position]);

  useEffect((): (() => void) | undefined => {
    if (!open) return undefined;
    const view = triggerRef.current?.ownerDocument.defaultView ?? window;
    let frame: number | null = null;
    const schedule = (): void => {
      if (frame !== null) return;
      frame = view.requestAnimationFrame((): void => {
        frame = null;
        updatePosition();
      });
    };
    view.addEventListener('resize', schedule);
    view.addEventListener('scroll', schedule, {
      capture: true,
      passive: true,
    });
    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(schedule)
        : null;
    if (observer) {
      if (tooltipRef.current) observer.observe(tooltipRef.current);
      if (triggerRef.current) observer.observe(triggerRef.current);
    }
    return (): void => {
      view.removeEventListener('resize', schedule);
      view.removeEventListener('scroll', schedule, { capture: true });
      observer?.disconnect();
      if (frame !== null) {
        view.cancelAnimationFrame(frame);
      }
    };
  }, [canPortal, open, updatePosition]);

  useEffect(
    () => (): void => {
      clearDelay('closing');
    },
    [clearDelay],
  );

  useEffect((): void => {
    const doc = triggerRef.current?.ownerDocument;
    if (doc) trackInputModality(doc);
  }, [disabled]);

  useLayoutEffect((): void => {
    externalTrigger?.onOpenChange(open && !suppressed && !disabled);
  }, [disabled, externalTrigger, open, suppressed]);

  if (disabled) {
    return <>{children}</>;
  }
  const trigger = cloneElement(children, {
    'aria-describedby': mergeDescribedBy(
      children.props['aria-describedby'],
      open && !suppressed ? tooltipId : undefined,
    ),
    ...ariaStateWhenInteractive(
      interactive,
      open && !suppressed,
      open && !suppressed ? tooltipId : undefined,
    ),
  });

  const surface =
    open &&
    !suppressed &&
    canPortal &&
    createPortal(
      <div
        id={tooltipId}
        ref={tooltipRef}
        role="tooltip"
        data-testid={dataTestId}
        {...(aboveBrowser && !interactive
          ? { [ABOVE_BROWSER_ATTRIBUTE]: 'true' }
          : {})}
        onMouseEnter={interactive ? showTooltip : undefined}
        onMouseLeave={interactive ? requestClose : undefined}
        onFocus={interactive ? handleFocusVisible : undefined}
        onBlur={interactive ? handleBlur : undefined}
        onKeyDown={interactive ? handleTooltipKeyDown : undefined}
        onPointerDown={containsEvents ? stopAtSurface : undefined}
        onMouseDown={containsEvents ? stopAtSurface : undefined}
        onClick={containsEvents ? stopAtSurface : undefined}
        onDoubleClick={containsEvents ? stopAtSurface : undefined}
        onContextMenu={containsEvents ? stopAtSurface : undefined}
        className={`${interactive ? 'electron-no-drag pointer-events-auto' : 'pointer-events-none'} fixed z-tooltip ${hoverCardSurfaceClassName(
          { elevation, tone, surfacePadding, surfaceWidth },
        )} ${surfaceClassName ?? (surfaceWidth ? '' : 'min-w-45 max-w-80')}${replayBlockOf(triggerRef.current)}`}
        style={
          position
            ? { top: position.top, left: position.left }
            : { visibility: 'hidden', top: 0, left: 0 }
        }
      >
        {content}
      </div>,
      portalBody,
    );
  if (externalTrigger) return <>{surface}</>;

  return (
    <span
      ref={triggerRef}
      className={`relative ${triggerDisplay} ${triggerWrapperClassName}`.trim()}
      onMouseEnter={showPointerTooltip}
      onMouseMove={open ? undefined : showPointerTooltip}
      onMouseLeave={handlePointerLeave}
      onFocus={handleTriggerFocus}
      onBlur={handleBlur}
      onKeyDown={handleTriggerKeyDown}
      onContextMenu={handleTriggerContextMenu}
      onClick={
        showOnPress
          ? (): void => {
              escapeDismissedRef.current = false;
              contextMenuDismissedRef.current = false;
              showTooltipAfter(0);
            }
          : undefined
      }
    >
      {trigger}
      {surface}
    </span>
  );
}

interface HoverCardRect {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

interface HoverCardPosition {
  readonly top: number;
  readonly left: number;
}

function belowStartPosition({
  rect,
  width,
  height,
  viewportWidth,
  viewportHeight,
  gap,
}: {
  rect: HoverCardRect;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  gap: number;
}): HoverCardPosition {
  const below = rect.bottom + gap;
  const above = rect.top - gap - height;
  const preferred =
    below + height <= viewportHeight - VIEWPORT_PADDING ||
    above < VIEWPORT_PADDING
      ? below
      : above;
  const top = Math.max(
    VIEWPORT_PADDING,
    Math.min(preferred, viewportHeight - height - VIEWPORT_PADDING),
  );
  const maxLeft = viewportWidth - width - VIEWPORT_PADDING;
  const left =
    rect.left <= maxLeft
      ? Math.max(VIEWPORT_PADDING, rect.left)
      : Math.max(VIEWPORT_PADDING, Math.min(rect.right - width, maxLeft));
  return { top, left };
}

const MENU_SURFACE_SELECTOR = '.canopy-floating-menu';
const BESIDE_MENU_GAP = 8;
const HOVER_CARD_GAP = 4;

function boxesIntersect(first: HoverCardRect, second: HoverCardRect): boolean {
  return (
    first.left < second.right &&
    first.right > second.left &&
    first.top < second.bottom &&
    first.bottom > second.top
  );
}

function besideMenuPosition(
  row: Element,
  width: number,
  height: number,
): HoverCardPosition {
  const view = row.ownerDocument.defaultView ?? window;
  const rowRect = row.getBoundingClientRect();
  const maxLeft = Math.max(
    VIEWPORT_PADDING,
    view.innerWidth - width - VIEWPORT_PADDING,
  );
  const maxTop = Math.max(
    VIEWPORT_PADDING,
    view.innerHeight - height - VIEWPORT_PADDING,
  );
  const centeredTop = rowRect.top + rowRect.height / 2 - height / 2;
  const top = Math.min(Math.max(VIEWPORT_PADDING, centeredTop), maxTop);
  const surface = row.closest(MENU_SURFACE_SELECTOR);
  const surfaceRect = surface?.getBoundingClientRect() ?? rowRect;
  const otherMenus = Array.from(
    row.ownerDocument.querySelectorAll(MENU_SURFACE_SELECTOR),
  )
    .filter(
      (element) =>
        element !== surface &&
        element.getAttribute('data-positioned') !== 'false',
    )
    .map((element) => element.getBoundingClientRect())
    .filter((rect) => rect.width > 0 && rect.height > 0);
  const coversOtherMenu = (left: number): boolean =>
    otherMenus.some((menu) =>
      boxesIntersect(
        { left, top, right: left + width, bottom: top + height },
        menu,
      ),
    );
  const fitsViewport = (left: number): boolean =>
    left >= VIEWPORT_PADDING && left <= maxLeft;
  const clamp = (left: number): number =>
    Math.min(Math.max(VIEWPORT_PADDING, left), maxLeft);
  const rightOfSurface = surfaceRect.right + BESIDE_MENU_GAP;
  const leftOfSurface = surfaceRect.left - BESIDE_MENU_GAP - width;
  const left =
    [rightOfSurface, leftOfSurface].find(
      (candidate) => fitsViewport(candidate) && !coversOtherMenu(candidate),
    ) ??
    [clamp(leftOfSurface), clamp(rightOfSurface)].find(
      (candidate) => !coversOtherMenu(candidate),
    ) ??
    clamp(leftOfSurface);
  return { top, left };
}

interface HoverCardAnchoredBaseProps {
  readonly open: boolean;
  readonly content: ReactNode;
  readonly children?: never;
  readonly id?: string;
  readonly dataTestId?: string;
  readonly role?: 'tooltip';
  readonly tone?: 'default' | 'inverse';
  readonly elevation?: 'tooltip' | 'menu';
  readonly surfacePadding?: HoverCardSurfacePadding;
  readonly surfaceWidth?: HoverCardSurfaceWidth;
  readonly surfaceClassName?: string;
}

interface HoverCardAtRectProps extends HoverCardAnchoredBaseProps {
  readonly anchorRect: HoverCardRect;
  readonly ownerDocument?: Document;
  readonly placementGap?: number;
  readonly placement?: 'below-start';
  readonly interactive?: boolean;
  readonly onMouseEnter?: () => void;
  readonly onMouseLeave?: () => void;
  readonly anchorRef?: never;
  readonly anchorPoint?: never;
}

interface HoverCardBesideMenuProps extends HoverCardAnchoredBaseProps {
  readonly anchorRef: RefObject<HTMLElement | null>;
  readonly placement: 'beside-menu';
  readonly anchorRect?: never;
  readonly anchorPoint?: never;
  readonly ownerDocument?: never;
  readonly placementGap?: never;
  readonly interactive?: never;
  readonly onMouseEnter?: never;
  readonly onMouseLeave?: never;
}

interface HoverCardAtControlProps extends HoverCardAnchoredBaseProps {
  readonly anchorRef: RefObject<HTMLElement | null>;
  readonly placement: 'above' | 'below' | 'auto' | 'left' | 'right';
  readonly interactive?: boolean;
  readonly onMouseEnter?: () => void;
  readonly onMouseLeave?: () => void;
  readonly anchorRect?: never;
  readonly anchorPoint?: never;
  readonly ownerDocument?: never;
  readonly placementGap?: never;
}

interface HoverCardAtPointProps extends HoverCardAnchoredBaseProps {
  readonly anchorPoint: { readonly x: number; readonly y: number };
  readonly ownerDocument: Document;
  readonly placement: 'at-point';
  readonly anchorRect?: never;
  readonly anchorRef?: never;
  readonly placementGap?: never;
  readonly interactive?: never;
  readonly onMouseEnter?: never;
  readonly onMouseLeave?: never;
}

type HoverCardAnchoredProps =
  | HoverCardAtRectProps
  | HoverCardBesideMenuProps
  | HoverCardAtControlProps
  | HoverCardAtPointProps;

const POINT_VIEWPORT_PADDING = 4;

const AT_CONTROL_GAP = 8;

interface HoverCardPlacedPosition extends HoverCardPosition {
  readonly maxHeight?: number;
  readonly maxWidth?: number;
}

function AnchoredHoverCard(props: HoverCardAnchoredProps): JSX.Element | null {
  const {
    content,
    id,
    dataTestId,
    role,
    tone = 'default',
    elevation = 'tooltip',
    surfacePadding = 'default',
    surfaceWidth,
    surfaceClassName,
  } = props;
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<HoverCardPlacedPosition | null>(
    null,
  );
  const placement = props.placement ?? 'below-start';
  const anchorRef = props.anchorRef;
  const anchorRect = props.anchorRect;
  const pointX = props.anchorPoint?.x;
  const pointY = props.anchorPoint?.y;
  const placementGap = props.placementGap ?? HOVER_CARD_GAP;
  const atControl =
    placement === 'above' ||
    placement === 'below' ||
    placement === 'auto' ||
    placement === 'left' ||
    placement === 'right';
  const interactive = props.interactive === true;
  const doc =
    (anchorRef ? anchorRef.current?.ownerDocument : props.ownerDocument) ??
    (typeof document === 'undefined' ? undefined : document);

  const updatePosition = useCallback((): void => {
    const card = cardRef.current;
    if (!card) return;
    const view = card.ownerDocument.defaultView ?? window;
    let next: HoverCardPlacedPosition;
    if (placement === 'at-point') {
      if (pointX === undefined || pointY === undefined) return;
      const inside = (start: number, size: number, extent: number): number =>
        Math.max(
          POINT_VIEWPORT_PADDING,
          Math.min(start, extent - size - POINT_VIEWPORT_PADDING),
        );
      next = {
        top: inside(pointY, card.offsetHeight, view.innerHeight),
        left: inside(pointX, card.offsetWidth, view.innerWidth),
      };
    } else if (placement === 'beside-menu') {
      const row = anchorRef?.current;
      if (!row) return;
      next = besideMenuPosition(row, card.offsetWidth, card.offsetHeight);
    } else if (placement === 'left' || placement === 'right') {
      const control = anchorRef?.current;
      if (!control) return;
      const rect = control.getBoundingClientRect();
      const leftRoom = Math.max(
        0,
        rect.left - AT_CONTROL_GAP - VIEWPORT_PADDING,
      );
      const rightRoom = Math.max(
        0,
        view.innerWidth - rect.right - AT_CONTROL_GAP - VIEWPORT_PADDING,
      );
      const preferredRoom = placement === 'left' ? leftRoom : rightRoom;
      const otherRoom = placement === 'left' ? rightRoom : leftRoom;
      const side =
        preferredRoom < 160 && otherRoom > preferredRoom
          ? placement === 'left'
            ? 'right'
            : 'left'
          : placement;
      const room = side === 'left' ? leftRoom : rightRoom;
      const maxWidth = Math.min(
        Math.max(160, room),
        view.innerWidth - 2 * VIEWPORT_PADDING,
      );
      const width = Math.min(card.offsetWidth, maxWidth);
      next = {
        left: Math.min(
          Math.max(
            VIEWPORT_PADDING,
            side === 'left'
              ? rect.left - AT_CONTROL_GAP - width
              : rect.right + AT_CONTROL_GAP,
          ),
          view.innerWidth - width - VIEWPORT_PADDING,
        ),
        top: Math.max(
          VIEWPORT_PADDING,
          Math.min(
            rect.top + (rect.height - card.offsetHeight) / 2,
            view.innerHeight - card.offsetHeight - VIEWPORT_PADDING,
          ),
        ),
        maxWidth,
        maxHeight: view.innerHeight - 2 * VIEWPORT_PADDING,
      };
    } else if (
      placement === 'above' ||
      placement === 'below' ||
      placement === 'auto'
    ) {
      const control = anchorRef?.current;
      if (!control) return;
      const rect = control.getBoundingClientRect();
      const side =
        placement === 'auto'
          ? rect.top >= view.innerHeight - rect.bottom
            ? 'top'
            : 'bottom'
          : placement === 'above'
            ? 'top'
            : 'bottom';
      const placed = computeMenuPosition({
        anchorRect: rect,
        menuWidth: card.offsetWidth,
        menuHeight: card.scrollHeight,
        viewportWidth: view.innerWidth,
        viewportHeight: view.innerHeight,
        placement: side === 'top' ? 'top-center' : 'bottom-center',
        allowFlip: placement !== 'auto',
        gap: AT_CONTROL_GAP,
        viewportPadding: VIEWPORT_PADDING,
      });
      next = {
        top: placed.top,
        left: placed.left,
        maxHeight: placed.maxHeight,
      };
    } else {
      if (!anchorRect) return;
      next = belowStartPosition({
        rect: anchorRect,
        width: card.offsetWidth,
        height: card.offsetHeight,
        viewportWidth: view.innerWidth,
        viewportHeight: view.innerHeight,
        gap: placementGap,
      });
    }
    setPosition((previous) =>
      previous?.top === next.top &&
      previous.left === next.left &&
      previous.maxWidth === next.maxWidth &&
      previous.maxHeight === next.maxHeight
        ? previous
        : next,
    );
  }, [anchorRect, anchorRef, placement, placementGap, pointX, pointY]);

  useLayoutEffect((): (() => void) | void => {
    updatePosition();
    const view = cardRef.current?.ownerDocument.defaultView;
    if (!view) return;
    const frame = view.requestAnimationFrame(updatePosition);
    return (): void => view.cancelAnimationFrame(frame);
  }, [updatePosition]);

  const placedAnchorRef = useRef<HTMLElement | null>(null);
  useLayoutEffect((): void => {
    const anchor = anchorRef?.current ?? null;
    if (anchor === placedAnchorRef.current) return;
    placedAnchorRef.current = anchor;
    updatePosition();
  });

  useEffect((): (() => void) | void => {
    const card = cardRef.current;
    const view = card?.ownerDocument.defaultView;
    if (!card || !view) return;
    let frame: number | null = null;
    const schedule = (): void => {
      if (frame !== null) return;
      frame = view.requestAnimationFrame((): void => {
        frame = null;
        updatePosition();
      });
    };
    view.addEventListener('resize', schedule);
    view.addEventListener('scroll', schedule, { capture: true, passive: true });
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(schedule);
    observer?.observe(card);
    return (): void => {
      view.removeEventListener('resize', schedule);
      view.removeEventListener('scroll', schedule, { capture: true });
      observer?.disconnect();
      if (frame !== null) view.cancelAnimationFrame(frame);
    };
  }, [updatePosition]);

  const body = doc?.body;
  if (!body) return null;
  return createPortal(
    <div
      ref={cardRef}
      id={id}
      role={role}
      data-testid={dataTestId}
      {...(interactive ? { 'data-canopy-browser-native-overlay': 'true' } : {})}
      onMouseEnter={interactive ? props.onMouseEnter : undefined}
      onMouseLeave={interactive ? props.onMouseLeave : undefined}
      className={`${interactive ? 'electron-no-drag pointer-events-auto' : 'pointer-events-none'} fixed z-tooltip ${
        atControl ? 'flex flex-col overflow-hidden ' : ''
      }${hoverCardSurfaceClassName({
        elevation,
        tone,
        surfacePadding,
        surfaceWidth,
      })} ${surfaceClassName ?? (surfaceWidth ? '' : 'min-w-45 max-w-80')}${anchorRef ? replayBlockOf(anchorRef.current) : ''}`}
      style={
        position
          ? {
              top: position.top,
              left: position.left,
              ...(position.maxWidth === undefined
                ? {}
                : { maxWidth: position.maxWidth }),
              ...(position.maxHeight === undefined
                ? {}
                : { maxHeight: position.maxHeight }),
            }
          : { visibility: 'hidden', top: 0, left: 0 }
      }
    >
      {content}
    </div>,
    body,
  );
}
