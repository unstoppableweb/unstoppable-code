'use client';

import {
  Children,
  cloneElement,
  Fragment,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { ABOVE_BROWSER_ATTRIBUTE } from '../lib/above-browser';
import {
  lastPointerWasTouch,
  trackInputModality,
  wasFocusVisible,
} from '../lib/input-modality';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { Button, buttonClassName } from './Button';
import { Kbd } from './Kbd';
import { OverlayScrollArea } from './OverlayScrollArea';
import { useTooltipEscape } from './tooltip-escape';
import { useTooltipHandoff } from './tooltip-handoff';

const TOOLTIP_GAP = 6;
/** Side placements sit farther out so a menu surface doesn't crowd the tip. */
const TOOLTIP_SIDE_GAP = TOOLTIP_GAP + 4;
const VIEWPORT_PADDING = 8;
/**
 * Grace period (interactive/link tooltips only) between the pointer leaving the
 * trigger and the tooltip starting to close, so the user can move the cursor
 * across the gap into the tooltip to click the link without it disappearing.
 */
const CLOSE_GRACE_MS = 120;
/** Hover delay for `delay="long"`: long enough that passing over does not open it. */
const LONG_OPEN_DELAY_MS = 500;

export interface TooltipHrefLink {
  href: string;
  /** Visible link text; defaults to "Learn more". */
  text?: string;
  /**
   * Opens the link in a new tab via `target="_blank"` plus
   * `rel="noopener noreferrer"`. Defaults to `true`; pass `false` for in-app
   * routes, which should navigate in the same tab.
   */
  external?: boolean;
  /** Test id for the rendered link. */
  testId?: string;
}

/**
 * An in-app step with no URL, such as opening a setup flow inside the current
 * dialog. Rendered as a link-styled button.
 */
export interface TooltipActionLink {
  onClick: () => void;
  /** Visible link text. */
  text: string;
  /** Test id for the rendered button. */
  testId?: string;
}

export type TooltipLink = TooltipHrefLink | TooltipActionLink;

/**
 * Side of the trigger the tooltip prefers to render on. `'top'` (default)
 * positions the tooltip above the trigger, centered horizontally, falling back
 * below when there is no room. `'left'` / `'right'` position beside the trigger,
 * centered vertically, each falling back to the opposite side when needed.
 */
export type TooltipPlacement = 'top' | 'left' | 'right';

/** Elements checked for clipping before a `whenClipped` tip opens. */
const CLIPPED_TEXT_SCAN_LIMIT = 64;

/**
 * Whether the trigger or anything in it hides overflowing content: its
 * content is larger than its box and its overflow is not visible. With a
 * selector, only the matching elements inside the trigger count.
 */
function isTriggerTextClipped(
  trigger: HTMLElement | null,
  selector: string | undefined,
): boolean {
  if (!trigger) return false;
  const elements = (
    selector === undefined
      ? [trigger, ...Array.from(trigger.querySelectorAll('*'))]
      : Array.from(trigger.querySelectorAll(selector))
  ).slice(0, CLIPPED_TEXT_SCAN_LIMIT);
  // Every Element has these sizes, so no constructor check: one would reject
  // nodes adopted into a popped-out panel's window, which keep their
  // opener's prototypes.
  // Any overflow counts: the browser draws an ellipsis for a single pixel.
  // Both sizes are rounded the same way, so a fit doesn't read as overflow.
  // Only an axis whose overflow is hidden clips.
  return elements.some((element) => {
    const overflowsX = element.scrollWidth > element.clientWidth;
    const overflowsY = element.scrollHeight > element.clientHeight;
    if (!overflowsX && !overflowsY) return false;
    const view = element.ownerDocument.defaultView ?? window;
    const style = view.getComputedStyle(element);
    return (
      (overflowsX && style.overflowX !== 'visible') ||
      (overflowsY && style.overflowY !== 'visible')
    );
  });
}

/** One more action and its keys, as a row under the tooltip's label. */
export interface TooltipShortcutRow {
  readonly label: string;
  /** A display string such as `⌘↵`; pass `formatShortcut(id)`. */
  readonly shortcut: string;
}

export interface TooltipProps {
  /** Tooltip content; the medium-weight title when `description` is set. */
  label: ReactNode;
  /**
   * A muted line under the label that says what the control does or why it
   * is held. The label becomes a medium-weight title, both lines center, and
   * the tip narrows to 224px. A node, so a caller can mask one user-authored
   * value in it (an automation's prompt) for session replay while the title
   * stays recorded. Not combined with `shortcut`, which keeps its one-line
   * layout.
   */
  description?: ReactNode;
  /** Optional inline link rendered under the label. Makes the tooltip interactive. */
  link?: TooltipLink;
  /**
   * A key or chord that performs the same action, shown as one key cap per
   * key after the label (`@`, `⌘K`). Pass `formatShortcut(id)` so the keys
   * match the platform. Sized to the tooltip's own line.
   */
  shortcut?: string;
  /**
   * More actions the control's keys perform, one row each under the
   * label's row, with their caps in the same column as `shortcut`'s.
   * Only drawn with `shortcut`.
   */
  moreShortcuts?: readonly TooltipShortcutRow[];
  /**
   * How soon a hover opens the tooltip. `'long'` waits half a second, for
   * controls that already show their value (the composer's selectors), so
   * passing over them does not flash help. Keyboard focus always opens at
   * once.
   */
  delay?: 'none' | 'long';
  /** Preferred side to render the tooltip on. Defaults to `'top'`. */
  placement?: TooltipPlacement;
  /**
   * Visual tone. `'default'` uses the quaternary surface; `'inverse'` is the
   * reversed black tooltip in light mode and the regular dark tooltip in dark
   * mode.
   */
  tone?: 'default' | 'inverse';
  /**
   * Applied to the wrapper span, in addition to its default
   * `relative inline-flex shrink-0`. The `shrink-0` default keeps the trigger
   * from being squeezed by flex siblings; callers that need the wrapper to fill
   * its parent (e.g. full-width sidebar buttons) pass `className="w-full"`.
   */
  className?: string;
  /** Surface classes that override the default wrapping. */
  contentClassName?: string;
  /** Limit description previews to five lines. Status and diagnostic text wraps in full by default. */
  clamp?: boolean;
  /**
   * Drops the wrapper's `shrink-0` so a trigger inside a space-constrained flex
   * rail can still be squeezed (the desktop composer toolbar, which compresses
   * its chips as the window narrows). A `className` cannot express this:
   * `shrink` and `shrink-0` are both utilities, so which one wins depends on
   * Tailwind's emitted order rather than on the order the caller writes them.
   */
  allowShrink?: boolean;
  /** Let a text trigger wrap across lines with the surrounding prose. */
  inline?: boolean;
  /**
   * When true, the trigger is rendered directly with no tooltip behavior,
   * wrapper, portal, or `aria-describedby` wiring. Useful when a tooltip would
   * be redundant in a given state — e.g. an expanded sidebar button already
   * shows its text label, so its tooltip is suppressed via `disabled`.
   */
  disabled?: boolean;
  /** Delay before opening; leaving the trigger cancels the pending open. */
  openDelay?: number;
  /**
   * Dismisses and prevents the tooltip without changing the trigger wrapper.
   * Use while a menu or popover owned by the trigger is open so focus and
   * keyboard behavior remain stable.
   */
  suppressed?: boolean;
  /**
   * Blocks the tooltip surface from session replay. Set it when the label is
   * user content (a file name or path): the surface portals to the document
   * body, outside any replay-blocked transcript or panel around the trigger.
   */
  replayBlock?: boolean;
  /** Let a touch user read help on a focusable, unavailable control. */
  showOnTouch?: boolean;
  /** Open when the trigger itself is activated, including a tap or key press. */
  showOnPress?: boolean;
  /**
   * Open only while text inside the trigger is cut off (`truncate`,
   * `truncate-fade`, `line-clamp-*`), for a tip that restores the full value
   * of a clipped label. When the whole label fits, the tip would only repeat
   * it, so it stays closed, and an open tip closes once the text fits. A
   * selector limits the check to the matching elements inside the trigger,
   * for a tip that restores one part of it (a row's description, not its
   * title).
   */
  whenClipped?: boolean | string;
  /** The trigger element. */
  children: ReactNode;
}

interface TooltipTargetProps {
  children?: ReactNode;
  'aria-describedby'?: string;
  tabIndex?: number;
}

// A trigger in an auxiliary window has that window's `Node`, so an
// `instanceof` check against this realm's would fail.
function isDomNode(target: EventTarget): target is Node {
  return 'nodeType' in target && typeof target.nodeType === 'number';
}

function stopPropagation(event: SyntheticEvent): void {
  event.stopPropagation();
}

function mergeDescribedBy(
  existing: string | undefined,
  tooltipId: string | undefined,
): string | undefined {
  if (!existing) return tooltipId;
  if (!tooltipId) return existing;
  return `${existing} ${tooltipId}`;
}

/**
 * Wires `aria-describedby` onto the tooltip trigger.
 *
 * Traversal contract: when the child is a non-focusable `<span>`,
 * we recurse into its children rather than annotating the span itself, then
 * attach `aria-describedby` to the first non-span React element we reach
 * (typically a native `button`/`a`). A span with a tab stop is itself the
 * trigger. This lets callers wrap their trigger in layout spans without
 * losing the description link or describing a decorative child instead.
 *
 * It silently no-ops (returns the node unchanged) when the child is not a valid
 * element. Note that a child which is itself a React component is annotated as a
 * single element — the traversal does not descend into component render output —
 * so if that component renders a `<span>` root the `aria-describedby` lands on
 * the component boundary rather than an interactive element.
 */
function attachTooltipDescription(
  node: ReactNode,
  tooltipId: string | undefined,
): ReactNode {
  if (!isValidElement<TooltipTargetProps>(node)) {
    return node;
  }

  if (
    typeof node.type === 'string' &&
    node.type === 'span' &&
    (node.props.tabIndex === undefined || node.props.tabIndex < 0)
  ) {
    return cloneElement(
      node,
      undefined,
      Children.map(node.props.children, (child) =>
        attachTooltipDescription(child, tooltipId),
      ),
    );
  }

  return cloneElement(node, {
    'aria-describedby': mergeDescribedBy(
      node.props['aria-describedby'],
      tooltipId,
    ),
  });
}

export function Tooltip({
  label,
  description,
  link,
  shortcut,
  moreShortcuts,
  delay = 'none',
  placement = 'top',
  tone = 'default',
  className,
  contentClassName,
  clamp = false,
  allowShrink = false,
  inline = false,
  disabled = false,
  openDelay = 0,
  suppressed = false,
  replayBlock = false,
  showOnTouch = false,
  showOnPress = false,
  whenClipped = false,
  children,
}: TooltipProps): JSX.Element {
  const defaultContent = contentClassName === undefined;
  const described = description !== undefined;
  const labelClassName = clamp ? 'line-clamp-5' : undefined;
  const tooltipId = useId();
  const wrapperRef = useRef<HTMLSpanElement | null>(null);
  const tooltipRef = useRef<HTMLSpanElement | null>(null);
  // The scroll region inside the surface: it carries the height cap, the
  // inset and the arrow and page keys.
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const animationFrameRef = useRef<number | null>(null);
  // Escape closed the tip: it stays closed until the pointer leaves or focus
  // moves, so the resting pointer's next movement does not reopen it.
  const escapeDismissedRef = useRef(false);
  // A right-click on the trigger closed the tip: it stays closed until the
  // pointer leaves or keyboard focus returns. Unlike Escape, a blur does not
  // clear it, because the context menu the right-click opens takes focus.
  const contextMenuDismissedRef = useRef(false);
  const [tooltipMounted, setTooltipMounted] = useState(false);
  // The portal target is the TRIGGER's window body: a wrapper in an
  // auxiliary window must portal into THAT window, not the module-global main
  // document, or the tooltip paints at unrelated coordinates in the wrong
  // window. It is read each time the tooltip opens, because a panel moved to
  // another window keeps its subtree mounted and so its triggers too.
  const [portalBody, setPortalBody] = useState<HTMLElement | null>(null);
  const [scrollable, setScrollable] = useState(false);
  const interactive = Boolean(link) || scrollable;
  const [position, setPosition] = useState<{
    top: number;
    left: number;
  } | null>(null);
  // A scrolling (unclamped) tip above or below its trigger is capped to the
  // larger of those two spaces, so it never has to cover the trigger.
  const [scrollMaxHeight, setScrollMaxHeight] = useState<number | null>(null);

  const updatePosition = useCallback((): void => {
    const wrapper = wrapperRef.current;
    const tooltip = tooltipRef.current;
    const viewport = viewportRef.current;
    if (!wrapper || !tooltip || !viewport) {
      return;
    }

    const rect = wrapper.getBoundingClientRect();
    const view = wrapper.ownerDocument.defaultView ?? window;
    const tooltipWidth = tooltip.offsetWidth;
    const tooltipHeight = tooltip.offsetHeight;
    setScrollable(!clamp && viewport.scrollHeight > viewport.clientHeight);
    const maxTop = Math.max(
      VIEWPORT_PADDING,
      view.innerHeight - tooltipHeight - VIEWPORT_PADDING,
    );
    const maxLeft = Math.max(
      VIEWPORT_PADDING,
      view.innerWidth - tooltipWidth - VIEWPORT_PADDING,
    );

    let top: number;
    let left: number;
    if (placement === 'left' || placement === 'right') {
      const sideGap = TOOLTIP_SIDE_GAP;
      const preferredLeft =
        placement === 'left'
          ? rect.left - sideGap - tooltipWidth
          : rect.right + sideGap;
      const fallbackLeft =
        placement === 'left'
          ? rect.right + sideGap
          : rect.left - sideGap - tooltipWidth;
      const preferredFits =
        placement === 'left'
          ? preferredLeft >= VIEWPORT_PADDING
          : preferredLeft + tooltipWidth <= view.innerWidth - VIEWPORT_PADDING;
      left = preferredFits
        ? Math.min(Math.max(VIEWPORT_PADDING, preferredLeft), maxLeft)
        : Math.min(Math.max(VIEWPORT_PADDING, fallbackLeft), maxLeft);
      const centeredTop = rect.top + rect.height / 2 - tooltipHeight / 2;
      top = Math.min(Math.max(VIEWPORT_PADDING, centeredTop), maxTop);
    } else {
      const preferredTop = rect.top - TOOLTIP_GAP - tooltipHeight;
      const fallbackTop = rect.bottom + TOOLTIP_GAP;
      const spaceAbove = rect.top - TOOLTIP_GAP - VIEWPORT_PADDING;
      const spaceBelow =
        view.innerHeight - rect.bottom - TOOLTIP_GAP - VIEWPORT_PADDING;
      if (!clamp) {
        // Depends only on the trigger and viewport, so it settles in one pass.
        const cap = Math.max(
          0,
          Math.min(view.innerHeight * 0.6, Math.max(spaceAbove, spaceBelow)),
        );
        setScrollMaxHeight((previous) => (previous === cap ? previous : cap));
      }
      if (preferredTop >= VIEWPORT_PADDING) {
        top = preferredTop;
      } else if (clamp || tooltipHeight <= spaceBelow) {
        top = Math.min(fallbackTop, maxTop);
      } else {
        // Too tall for either side until the cap applies: take the roomier
        // side, never the trigger itself.
        top =
          spaceAbove > spaceBelow
            ? Math.max(VIEWPORT_PADDING, preferredTop)
            : fallbackTop;
      }
      const centeredLeft = rect.left + rect.width / 2 - tooltipWidth / 2;
      left = Math.min(Math.max(VIEWPORT_PADDING, centeredLeft), maxLeft);
    }

    setPosition((previous) => {
      if (previous && previous.top === top && previous.left === left) {
        return previous;
      }
      return { top, left };
    });
  }, [clamp, placement]);

  const openTimerRef = useRef<number | null>(null);
  const clearOpenTimer = useCallback((): void => {
    if (openTimerRef.current === null) return;
    (wrapperRef.current?.ownerDocument.defaultView ?? window).clearTimeout(
      openTimerRef.current,
    );
    openTimerRef.current = null;
  }, []);
  useEffect(() => {
    if (disabled) clearOpenTimer();
    return clearOpenTimer;
  }, [clearOpenTimer, disabled, openDelay]);

  const clearHideTimer = useCallback((): void => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const clipSelector =
    typeof whenClipped === 'string' && whenClipped !== ''
      ? whenClipped
      : undefined;
  const isClipped = useCallback(
    (): boolean => isTriggerTextClipped(wrapperRef.current, clipSelector),
    [clipSelector],
  );

  const hideTooltip = useCallback((): void => {
    clearOpenTimer();
    clearHideTimer();
    setTooltipMounted(false);
    setScrollable(false);
    setPosition(null);
  }, [clearOpenTimer, clearHideTimer]);

  const showing = tooltipMounted && !disabled && !suppressed;
  const handoff = useTooltipHandoff({
    open: showing,
    positioned: position !== null,
    close: hideTooltip,
    triggerRef: wrapperRef,
    surfaceRef: tooltipRef,
  });

  useTooltipEscape({
    active: showing,
    triggerRef: wrapperRef,
    onEscape: (): void => {
      escapeDismissedRef.current = true;
      hideTooltip();
    },
  });

  const showTooltipAfter = useCallback(
    (delayMs: number): void => {
      if (
        suppressed ||
        escapeDismissedRef.current ||
        contextMenuDismissedRef.current
      ) {
        return;
      }
      clearHideTimer();
      handoff.setLeaving(false);
      if (openTimerRef.current !== null) return;
      const mount = (): void => {
        if (whenClipped !== false && !isClipped()) return;
        setPortalBody(wrapperRef.current?.ownerDocument.body ?? null);
        setTooltipMounted(true);
      };
      if (delayMs <= 0) {
        mount();
        return;
      }
      openTimerRef.current = (
        wrapperRef.current?.ownerDocument.defaultView ?? window
      ).setTimeout(() => {
        openTimerRef.current = null;
        mount();
      }, delayMs);
    },
    [clearHideTimer, handoff, isClipped, suppressed, whenClipped],
  );

  const showTooltip = useCallback(
    (): void => showTooltipAfter(openDelay),
    [openDelay, showTooltipAfter],
  );

  // `delay="long"` holds a first hover for half a second; once another
  // tooltip is showing or just closed, the hover opens at once (see
  // `useTooltipHandoff`). Keyboard focus uses `showTooltip` and so
  // `openDelay` alone.
  const showTooltipOnHover = useCallback((): void => {
    // A tap's emulated mouseenter is not a hover; `showOnTouch` opts in.
    if (lastPointerWasTouch(wrapperRef.current?.ownerDocument)) return;
    const requested =
      delay === 'long' ? Math.max(LONG_OPEN_DELAY_MS, openDelay) : openDelay;
    showTooltipAfter(handoff.pointerOpenDelay(requested));
  }, [delay, handoff, openDelay, showTooltipAfter]);

  // Native `:focus-visible` semantics: open for focus the user reached by
  // keyboard, never for pointer or programmatic focus. A menu that returns
  // focus to its trigger after a pointer pick (the PR status bar's base-branch
  // picker) would otherwise pop the tooltip open until blur.
  const handleFocus = useCallback(
    (event: FocusEvent<HTMLSpanElement>): void => {
      if (!wasFocusVisible(event.target)) {
        return;
      }
      // Keyboard focus is a fresh request: a right-click, or a context menu
      // opened with the keyboard, no longer holds the tip closed.
      contextMenuDismissedRef.current = false;
      showTooltip();
    },
    [showTooltip],
  );

  // Leaving cancels a pending open. An open tooltip stays for the host's
  // close delay (longer for a link, so the pointer can reach it); a
  // neighbour that opens meanwhile replaces it at once.
  const requestHide = useCallback((): void => {
    escapeDismissedRef.current = false;
    contextMenuDismissedRef.current = false;
    clearOpenTimer();
    clearHideTimer();
    const linger = Math.max(
      handoff.closeDelay,
      interactive ? CLOSE_GRACE_MS : 0,
    );
    if (linger <= 0) {
      hideTooltip();
      return;
    }
    handoff.setLeaving(true);
    hideTimerRef.current = window.setTimeout((): void => {
      hideTimerRef.current = null;
      hideTooltip();
    }, linger);
  }, [clearHideTimer, clearOpenTimer, handoff, hideTooltip, interactive]);

  const handleBlur = useCallback(
    (event: FocusEvent<HTMLSpanElement>): void => {
      const next = event.relatedTarget;
      if (
        next instanceof Node &&
        (wrapperRef.current?.contains(next) ||
          tooltipRef.current?.contains(next))
      ) {
        return;
      }
      escapeDismissedRef.current = false;
      hideTooltip();
    },
    [hideTooltip],
  );

  function handleScrollKey(event: KeyboardEvent<HTMLSpanElement>): void {
    const viewport = viewportRef.current;
    if (
      !viewport ||
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    )
      return;
    const offsets: Readonly<Record<string, number>> = {
      ArrowDown: 24,
      ArrowUp: -24,
      PageDown: viewport.clientHeight,
      PageUp: -viewport.clientHeight,
    };
    const offset = offsets[event.key];
    if (typeof offset !== 'number') return;
    event.preventDefault();
    event.stopPropagation();
    viewport.scrollTop += offset;
  }

  // `label`/`link`/shortcuts are deliberate dependencies: a mounted tooltip
  // can swap content in place (e.g. a toggle button whose action label flips
  // on click while the pointer stays put, or a send that gains a second key
  // row), which changes the tooltip's size and invalidates the centered
  // position. The rows are compared by value: callers build them inline.
  const moreShortcutsKey =
    moreShortcuts
      ?.map((row) => `${row.label}\u0000${row.shortcut}`)
      .join('\u0001') ?? '';
  useLayoutEffect((): void => {
    if (!tooltipMounted) {
      setPosition(null);
      return;
    }

    updatePosition();
  }, [
    tooltipMounted,
    updatePosition,
    label,
    description,
    link,
    shortcut,
    moreShortcutsKey,
    clamp,
    scrollMaxHeight,
  ]);

  // Inline reposition effect (mirrors the desktop
  // `useWindowPositionInvalidation` hook and ui-shared's existing
  // `RepoTooltipTrigger`): keep the portaled tooltip anchored to the trigger
  // while it is mounted by recomputing on rAF-coalesced resize/scroll.
  useEffect((): (() => void) | void => {
    if (!tooltipMounted) {
      return;
    }

    const schedulePositionUpdate = (): void => {
      if (animationFrameRef.current !== null) {
        return;
      }
      animationFrameRef.current = window.requestAnimationFrame((): void => {
        animationFrameRef.current = null;
        updatePosition();
      });
    };

    // The trigger's realm, not the module-global window: an auxiliary-window
    // tooltip must reposition on ITS window's resize/scroll.
    const view = wrapperRef.current?.ownerDocument.defaultView ?? window;
    view.addEventListener('resize', schedulePositionUpdate);
    view.addEventListener('scroll', schedulePositionUpdate, {
      capture: true,
      passive: true,
    });

    return (): void => {
      view.removeEventListener('resize', schedulePositionUpdate);
      view.removeEventListener('scroll', schedulePositionUpdate, {
        capture: true,
      });
      if (animationFrameRef.current !== null) {
        view.cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = null;
      }
    };
  }, [tooltipMounted, updatePosition]);

  // A clipped label can come to fit while its tip is open (the window
  // widens, the text changes); the tip would then repeat it, so it closes.
  useEffect((): (() => void) | void => {
    const wrapper = wrapperRef.current;
    if (!tooltipMounted || whenClipped === false || !wrapper) return;
    const view = wrapper.ownerDocument.defaultView ?? window;
    const recheck = (): void => {
      if (!isClipped()) hideTooltip();
    };
    const resize =
      typeof view.ResizeObserver === 'function'
        ? new view.ResizeObserver(recheck)
        : null;
    resize?.observe(wrapper);
    const mutation =
      typeof view.MutationObserver === 'function'
        ? new view.MutationObserver(recheck)
        : null;
    mutation?.observe(wrapper, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    return (): void => {
      resize?.disconnect();
      mutation?.disconnect();
    };
  }, [hideTooltip, isClipped, tooltipMounted, whenClipped]);

  useEffect((): (() => void) => {
    return (): void => {
      clearHideTimer();
    };
  }, [clearHideTimer]);

  // Record input modality from mount, in the trigger's own document, so the
  // Tab press that precedes the user's first keyboard focus is seen by the
  // time `handleFocus` asks about it.
  useEffect((): void => {
    const doc = wrapperRef.current?.ownerDocument;
    if (doc) trackInputModality(doc);
  }, [disabled]);

  // `disabled` unmounts the wrapper, which never sees the pointer leave: an
  // open tip would come back at its old coordinates, unhovered, once the
  // caller enables it again.
  useEffect((): void => {
    if (suppressed || disabled) {
      hideTooltip();
    }
  }, [disabled, hideTooltip, suppressed]);

  const canPortal = portalBody !== null;

  // Rendered as a bare fragment when disabled so callers can suppress a
  // redundant tooltip without restructuring their JSX. All hooks above still
  // run unconditionally, keeping hook order stable across renders.
  if (disabled) {
    return <>{children}</>;
  }

  const describedChildren = attachTooltipDescription(
    children,
    tooltipMounted && !suppressed ? tooltipId : undefined,
  );

  return (
    <span
      ref={wrapperRef}
      className={`relative ${inline ? 'inline' : 'inline-flex'} ${allowShrink ? 'min-w-0' : 'shrink-0'} ${className ?? ''}`}
      onMouseEnter={showTooltipOnHover}
      // Enter can be swallowed when the trigger mounts under a resting
      // pointer: the node the pointer was on unmounts (e.g. a banner swapping
      // its split row for a single button), Chromium sends no `mouseout` for
      // it and reports a still-connected ancestor as the new `mouseover`'s
      // `relatedTarget`, so React's enter/leave plugin never dispatches
      // `onMouseEnter`. The pointer's next movement inside the trigger only
      // yields `mousemove`; open on it while closed so the hover still shows.
      onMouseMove={tooltipMounted ? undefined : showTooltipOnHover}
      onMouseLeave={requestHide}
      onFocus={handleFocus}
      onBlur={handleBlur}
      onKeyDown={scrollable ? handleScrollKey : undefined}
      onContextMenu={(event): void => {
        // React bubbles a right-click inside the portaled surface here too;
        // only the trigger's own context menu closes the tip.
        const target = event.target;
        if (isDomNode(target) && wrapperRef.current?.contains(target)) {
          contextMenuDismissedRef.current = true;
          hideTooltip();
        }
      }}
      onClick={
        showOnPress
          ? (): void => {
              escapeDismissedRef.current = false;
              contextMenuDismissedRef.current = false;
              showTooltip();
            }
          : undefined
      }
      onPointerUp={
        showOnTouch
          ? (event): void => {
              if (event.pointerType === 'touch') showTooltip();
            }
          : undefined
      }
    >
      {describedChildren}
      {tooltipMounted &&
        !suppressed &&
        canPortal &&
        createPortal(
          <span
            ref={tooltipRef}
            id={tooltipId}
            role="tooltip"
            // Links and overflowing text need pointer input. Short labels can
            // draw over an in-app browser without freezing it.
            {...(interactive ? {} : { [ABOVE_BROWSER_ATTRIBUTE]: 'true' })}
            onMouseEnter={interactive ? showTooltip : undefined}
            onMouseLeave={interactive ? requestHide : undefined}
            onFocus={interactive ? handleFocus : undefined}
            onBlur={interactive ? handleBlur : undefined}
            // React bubbles portal events up the component tree: a click or
            // right-click on a pointer-interactive tip must not reach the
            // row or button that hosts the trigger.
            onClick={interactive ? stopPropagation : undefined}
            onContextMenu={interactive ? stopPropagation : undefined}
            className={`fixed z-tooltip ${contentClassName ?? 'w-max whitespace-normal wrap-anywhere'} rounded-md text-xs font-normal shadow-tooltip ${
              tone === 'inverse'
                ? 'bg-tooltip-inverse fg-tooltip-inverse'
                : 'bg-quaternary fg-primary'
            } ${interactive ? 'electron-no-drag pointer-events-auto' : 'pointer-events-none'}${
              replayBlock ? ` ${REPLAY_BLOCK_CLASS}` : ''
            }`}
            style={{
              // Scrolled text stays inside the rounded corners.
              ...(!clamp ? { overflow: 'hidden' } : {}),
              ...(defaultContent
                ? {
                    maxWidth: `min(${described ? '14rem' : '22rem'}, calc(100vw - ${2 * VIEWPORT_PADDING}px))`,
                  }
                : {}),
              ...(position
                ? { top: position.top, left: position.left }
                : { visibility: 'hidden', top: 0, left: 0 }),
            }}
          >
            {/* The inset sits in the scroller, so it scrolls with the text
                and the thumb rides the surface edge. With a shortcut the key
                cap sits in the corner: its top, bottom and right insets are
                all the 4px vertical padding. A title and description pair
                takes the roomier 10px by 6px inset. */}
            <OverlayScrollArea
              viewportRef={viewportRef}
              viewportClassName={`overscroll-y-contain ${
                shortcut
                  ? 'py-1 pl-2 pr-1'
                  : described
                    ? 'px-2.5 py-1.5'
                    : 'px-2 py-1'
              }`}
              viewportProps={
                clamp
                  ? {}
                  : {
                      style: {
                        maxHeight:
                          scrollMaxHeight === null || placement !== 'top'
                            ? '60vh'
                            : scrollMaxHeight,
                      },
                    }
              }
              contentClassName="flex flex-col gap-1"
              // Clear of the surface's 8px corners.
              thumbEndInset={8}
            >
              {shortcut && moreShortcuts && moreShortcuts.length > 0 ? (
                // Several actions: labels in one column, caps in the next, so
                // every cap keeps the corner inset of a single shortcut.
                <span className="grid grid-cols-[1fr_auto] items-center gap-x-2 gap-y-1">
                  {[{ label, shortcut }, ...moreShortcuts].map((row) => (
                    <Fragment key={row.shortcut}>
                      <span className={labelClassName}>{row.label}</span>
                      <Kbd
                        shortcut={row.shortcut}
                        nest="tooltip"
                        className="justify-self-end"
                        data-testid="tooltip-shortcut"
                      />
                    </Fragment>
                  ))}
                </span>
              ) : shortcut ? (
                <span className="inline-flex items-center gap-2">
                  <span className={labelClassName}>{label}</span>
                  {/* One cap per key, nested in the tooltip: its 4px inset
                    from the top, bottom and end matches the vertical
                    padding, and its corner is the tooltip's less that. */}
                  <Kbd
                    shortcut={shortcut}
                    nest="tooltip"
                    data-testid="tooltip-shortcut"
                  />
                </span>
              ) : described ? (
                <span className="flex flex-col items-center text-center">
                  <span className="text-2xs font-medium leading-tight">
                    {label}
                  </span>
                  <span className="mt-0.5 text-3xs leading-snug fg-secondary">
                    {description}
                  </span>
                </span>
              ) : (
                <span className={labelClassName}>{label}</span>
              )}
              {link &&
                ('href' in link ? (
                  <a
                    href={link.href}
                    {...(link.external === false
                      ? {}
                      : { target: '_blank', rel: 'noopener noreferrer' })}
                    data-testid={link.testId}
                    className={buttonClassName({ variant: 'link' })}
                  >
                    {link.text ?? 'Learn more'}
                  </a>
                ) : (
                  <Button
                    variant="link"
                    onClick={link.onClick}
                    data-testid={link.testId}
                    className="self-start"
                  >
                    {link.text}
                  </Button>
                ))}
            </OverlayScrollArea>
          </span>,
          portalBody,
        )}
    </span>
  );
}
