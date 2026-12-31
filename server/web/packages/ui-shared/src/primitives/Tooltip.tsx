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
import { REPLAY_BLOCK_CLASS, replayBlockOf } from '../lib/replay-privacy';
import { Button, buttonClassName } from './Button';
import { Kbd } from './Kbd';
import { OverlayScrollArea } from './OverlayScrollArea';
import { useTooltipEscape } from './tooltip-escape';
import { useTooltipHandoff } from './tooltip-handoff';

const TOOLTIP_GAP = 6;
const TOOLTIP_SIDE_GAP = TOOLTIP_GAP + 4;
const VIEWPORT_PADDING = 8;
const CLOSE_GRACE_MS = 120;
const LONG_OPEN_DELAY_MS = 500;

export interface TooltipHrefLink {
  href: string;
  text?: string;
  external?: boolean;
  testId?: string;
}

export interface TooltipActionLink {
  onClick: () => void;
  text: string;
  testId?: string;
}

export type TooltipLink = TooltipHrefLink | TooltipActionLink;

export type TooltipPlacement = 'top' | 'left' | 'right';

const CLIPPED_TEXT_SCAN_LIMIT = 64;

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

export interface TooltipShortcutRow {
  readonly label: string;
  readonly shortcut: string;
}

export interface TooltipProps {
  label: ReactNode;
  description?: ReactNode;
  link?: TooltipLink;
  shortcut?: string;
  moreShortcuts?: readonly TooltipShortcutRow[];
  delay?: 'none' | 'long';
  placement?: TooltipPlacement;
  tone?: 'default' | 'inverse';
  className?: string;
  contentClassName?: string;
  clamp?: boolean;
  allowShrink?: boolean;
  inline?: boolean;
  disabled?: boolean;
  openDelay?: number;
  suppressed?: boolean;
  replayBlock?: boolean;
  showOnTouch?: boolean;
  showOnPress?: boolean;
  whenClipped?: boolean | string;
  children: ReactNode;
}

interface TooltipTargetProps {
  children?: ReactNode;
  'aria-describedby'?: string;
  tabIndex?: number;
}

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
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const animationFrameRef = useRef<number | null>(null);
  const escapeDismissedRef = useRef(false);
  const contextMenuDismissedRef = useRef(false);
  const [tooltipMounted, setTooltipMounted] = useState(false);
  const [portalBody, setPortalBody] = useState<HTMLElement | null>(null);
  const [scrollable, setScrollable] = useState(false);
  const interactive = Boolean(link) || scrollable;
  const [position, setPosition] = useState<{
    top: number;
    left: number;
  } | null>(null);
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

  const showTooltipOnHover = useCallback((): void => {
    if (lastPointerWasTouch(wrapperRef.current?.ownerDocument)) return;
    const requested =
      delay === 'long' ? Math.max(LONG_OPEN_DELAY_MS, openDelay) : openDelay;
    showTooltipAfter(handoff.pointerOpenDelay(requested));
  }, [delay, handoff, openDelay, showTooltipAfter]);

  const handleFocus = useCallback(
    (event: FocusEvent<HTMLSpanElement>): void => {
      if (!wasFocusVisible(event.target)) {
        return;
      }
      contextMenuDismissedRef.current = false;
      showTooltip();
    },
    [showTooltip],
  );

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

  useEffect((): void => {
    const doc = wrapperRef.current?.ownerDocument;
    if (doc) trackInputModality(doc);
  }, [disabled]);

  useEffect((): void => {
    if (suppressed || disabled) {
      hideTooltip();
    }
  }, [disabled, hideTooltip, suppressed]);

  const canPortal = portalBody !== null;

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
      onMouseMove={tooltipMounted ? undefined : showTooltipOnHover}
      onMouseLeave={requestHide}
      onFocus={handleFocus}
      onBlur={handleBlur}
      onKeyDown={scrollable ? handleScrollKey : undefined}
      onContextMenu={(event): void => {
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
            {...(interactive ? {} : { [ABOVE_BROWSER_ATTRIBUTE]: 'true' })}
            onMouseEnter={interactive ? showTooltip : undefined}
            onMouseLeave={interactive ? requestHide : undefined}
            onFocus={interactive ? handleFocus : undefined}
            onBlur={interactive ? handleBlur : undefined}
            onClick={interactive ? stopPropagation : undefined}
            onContextMenu={interactive ? stopPropagation : undefined}
            className={`fixed z-tooltip ${contentClassName ?? 'w-max whitespace-normal wrap-anywhere'} rounded-md text-xs font-normal shadow-tooltip ${
              tone === 'inverse'
                ? 'bg-tooltip-inverse fg-tooltip-inverse'
                : 'bg-quaternary fg-primary'
            } ${interactive ? 'electron-no-drag pointer-events-auto' : 'pointer-events-none'}${
              replayBlock
                ? ` ${REPLAY_BLOCK_CLASS}`
                : replayBlockOf(wrapperRef.current)
            }`}
            style={{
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
              thumbEndInset={8}
            >
              {shortcut && moreShortcuts && moreShortcuts.length > 0 ? (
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
