'use client';

import {
  type ForwardedRef,
  type HTMLAttributes,
  type JSX,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useScrollbarBehavior } from '../lib/useAlwaysVisibleScrollbars';

export type OverlayScrollAreaViewport =
  | 'plain'
  | 'menu'
  | 'pickerList'
  | 'drawer'
  | 'table';

const VIEWPORT_CLASS_NAMES: Record<OverlayScrollAreaViewport, string> = {
  plain: '',
  menu: 'canopy-floating-menu-scroll-viewport',
  pickerList: 'canopy-picker-menu-list',
  drawer: 'overflow-x-hidden overscroll-contain rounded-drawer-row',
  table:
    'data-table-scroll focus-ring focus-ring-inset overflow-x-auto rounded-xl',
};

const CONTENT_INSET_CLASS_NAMES: Record<OverlayScrollAreaViewport, string> = {
  plain: '',
  menu: 'canopy-floating-menu-scroll-content',
  pickerList: 'canopy-picker-menu-list-content',
  drawer: '',
  table: '',
};

export interface OverlayScrollAreaProps {
  readonly children: ReactNode;
  readonly className?: string;
  readonly viewport?: OverlayScrollAreaViewport;
  readonly viewportClassName?: string;
  readonly contentInset?: boolean;
  readonly viewportProps?: HTMLAttributes<HTMLDivElement> &
    Record<`data-${string}`, string>;
  readonly viewportRef?: ForwardedRef<HTMLDivElement>;
  readonly keyboardScrollLabel?: string;
  readonly contentClassName?: string;
  readonly railClassName?: string;
  readonly thumbEndInset?: number;
  readonly edgeFadeSize?: number;
  readonly edgeFadeEdges?: 'both' | 'bottom';
  readonly edgeFadeTopSize?: number;
  readonly edgeFadeBottomInset?: number;
  readonly edgeFadeTopInset?: number;
  readonly observeMutations?: boolean;
  readonly horizontalScroll?: boolean;
}

type ScrollAxis = 'x' | 'y';

interface DragState {
  readonly axis: ScrollAxis;
  readonly pointerId: number;
  readonly startClient: number;
  readonly startScroll: number;
}

const EDGE_TOLERANCE_PX = 1;
const MIN_THUMB_HEIGHT_PX = 24;
const THUMB_END_INSET_PX = 2;

export const OVERLAY_SCROLLBAR_HIDE_DELAY_MS = 600;

export interface OverlayThumbGeometryInput {
  readonly paintedLength: number;
  readonly scrollLength: number;
  readonly scrollOffset: number;
  readonly maxScrollOffset: number;
  readonly endInset: number;
  readonly cornerReserve: number;
}

export interface OverlayThumbGeometry {
  readonly size: number;
  readonly offset: number;
  readonly travel: number;
}

export function overlayThumbGeometry({
  paintedLength,
  scrollLength,
  scrollOffset,
  maxScrollOffset,
  endInset,
  cornerReserve,
}: OverlayThumbGeometryInput): OverlayThumbGeometry {
  const trackLength = Math.max(0, paintedLength - endInset * 2 - cornerReserve);
  const size = Math.min(
    trackLength,
    Math.max(
      MIN_THUMB_HEIGHT_PX,
      scrollLength > 0 ? (paintedLength / scrollLength) * trackLength : 0,
    ),
  );
  const travel = trackLength - size;
  const progress =
    maxScrollOffset > 0
      ? Math.min(1, Math.max(0, scrollOffset / maxScrollOffset))
      : 0;
  return { size, offset: endInset + progress * travel, travel };
}

export function OverlayScrollArea({
  children,
  className = '',
  viewport = 'plain',
  viewportClassName = '',
  viewportProps,
  viewportRef: forwardedViewportRef,
  keyboardScrollLabel,
  contentInset = false,
  contentClassName = '',
  railClassName = 'right-0',
  thumbEndInset = THUMB_END_INSET_PX,
  edgeFadeSize = 0,
  edgeFadeEdges = 'both',
  edgeFadeTopSize,
  edgeFadeBottomInset = 0,
  edgeFadeTopInset = 0,
  observeMutations = true,
  horizontalScroll = false,
}: OverlayScrollAreaProps): JSX.Element {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const xRailRef = useRef<HTMLDivElement>(null);
  const xThumbRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const railHoverRef = useRef(false);
  const hideTimerRef = useRef<number | null>(null);
  const isRevealedRef = useRef(false);
  const [hasOverflow, setHasOverflow] = useState(false);
  const [hasXOverflow, setHasXOverflow] = useState(false);
  const focusableViewport =
    (hasOverflow || hasXOverflow) && keyboardScrollLabel !== undefined;
  const [isRevealed, setIsRevealed] = useState(false);
  const [isHovered, setIsHovered] = useState(false);
  const scrollbarBehavior = useScrollbarBehavior(viewportRef);
  const isShown =
    scrollbarBehavior === 'always' ||
    (scrollbarBehavior === 'scroll' && isRevealed) ||
    (scrollbarBehavior === 'hover' && isHovered);
  const isVisible = hasOverflow && isShown;
  const isXVisible = horizontalScroll && hasXOverflow && isShown;

  const attachViewport = useCallback(
    (node: HTMLDivElement | null): void => {
      viewportRef.current = node;
      if (typeof forwardedViewportRef === 'function') {
        forwardedViewportRef(node);
      } else if (forwardedViewportRef) {
        forwardedViewportRef.current = node;
      }
    },
    [forwardedViewportRef],
  );

  const clearHideTimer = useCallback((): void => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const scheduleHide = useCallback((): void => {
    clearHideTimer();
    if (railHoverRef.current || dragRef.current !== null) return;
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      isRevealedRef.current = false;
      setIsRevealed(false);
    }, OVERLAY_SCROLLBAR_HIDE_DELAY_MS);
  }, [clearHideTimer]);

  const reveal = useCallback((): void => {
    isRevealedRef.current = true;
    setIsRevealed(true);
    scheduleHide();
  }, [scheduleHide]);

  const updateRef = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    let paintedMask: string | null = null;
    updateRef.current = (): void => {
      const viewport = viewportRef.current;
      const thumb = thumbRef.current;
      if (!viewport || !thumb) return;

      const maxScrollTop = viewport.scrollHeight - viewport.clientHeight;
      const overflow = maxScrollTop > EDGE_TOLERANCE_PX;
      const maxScrollLeft = viewport.scrollWidth - viewport.clientWidth;
      const xOverflow = horizontalScroll && maxScrollLeft > EDGE_TOLERANCE_PX;
      setHasOverflow(overflow);
      setHasXOverflow(xOverflow);
      if (edgeFadeSize > 0) {
        const top =
          edgeFadeEdges === 'both' &&
          overflow &&
          viewport.scrollTop > EDGE_TOLERANCE_PX;
        const bottom =
          overflow && maxScrollTop - viewport.scrollTop > EDGE_TOLERANCE_PX;
        const topFade = edgeFadeTopSize ?? edgeFadeSize;
        const topStops =
          edgeFadeTopInset > 0
            ? `black ${edgeFadeTopInset}px, ${top ? 'transparent' : 'black'} ${edgeFadeTopInset}px, black ${edgeFadeTopInset + (top ? topFade : 0)}px`
            : `${top ? 'transparent' : 'black'}, black ${top ? topFade : 0}px`;
        const mask =
          top || bottom
            ? `linear-gradient(to bottom, ${topStops}, black calc(100% - ${bottom ? edgeFadeSize + edgeFadeBottomInset : 0}px), ${bottom ? `transparent calc(100% - ${edgeFadeBottomInset}px), transparent` : 'black'})`
            : 'none';
        if (paintedMask !== mask) {
          viewport.style.maskImage = mask;
          paintedMask = mask;
        }
      }
      if (!overflow && !xOverflow) {
        clearHideTimer();
        isRevealedRef.current = false;
        setIsRevealed(false);
        return;
      }

      const painted = viewport.getBoundingClientRect();
      const bothAxes = overflow && xOverflow;
      if (overflow) {
        const geometry = overlayThumbGeometry({
          paintedLength: painted.height,
          scrollLength: viewport.scrollHeight,
          scrollOffset: viewport.scrollTop,
          maxScrollOffset: maxScrollTop,
          endInset: thumbEndInset,
          cornerReserve: bothAxes ? (xRailRef.current?.offsetHeight ?? 0) : 0,
        });
        thumb.style.height = `${geometry.size}px`;
        thumb.style.transform = `translateY(${geometry.offset}px)`;
      }
      const xThumb = xThumbRef.current;
      if (xOverflow && xThumb) {
        const geometry = overlayThumbGeometry({
          paintedLength: painted.width,
          scrollLength: viewport.scrollWidth,
          scrollOffset: viewport.scrollLeft,
          maxScrollOffset: maxScrollLeft,
          endInset: thumbEndInset,
          cornerReserve: bothAxes ? (railRef.current?.offsetWidth ?? 0) : 0,
        });
        xThumb.style.width = `${geometry.size}px`;
        xThumb.style.transform = `translateX(${geometry.offset}px)`;
      }
    };
    const viewport = viewportRef.current;
    return (): void => {
      if (edgeFadeSize > 0 && viewport) viewport.style.maskImage = 'none';
    };
  }, [
    clearHideTimer,
    thumbEndInset,
    edgeFadeSize,
    edgeFadeEdges,
    edgeFadeTopSize,
    edgeFadeBottomInset,
    edgeFadeTopInset,
    horizontalScroll,
  ]);

  useEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport) return undefined;

    const view = viewport.ownerDocument.defaultView;
    let layoutFrameId: number | null = null;
    const scheduleLayout = (): void => {
      if (!view || typeof view.requestAnimationFrame !== 'function') {
        updateRef.current();
        return;
      }
      if (layoutFrameId !== null) return;
      layoutFrameId = view.requestAnimationFrame(() => {
        layoutFrameId = null;
        updateRef.current();
      });
    };
    const resizeObserver =
      view && 'ResizeObserver' in view
        ? new view.ResizeObserver(scheduleLayout)
        : null;
    const mutationObserver =
      observeMutations && view && 'MutationObserver' in view
        ? new view.MutationObserver(scheduleLayout)
        : null;

    resizeObserver?.observe(viewport);
    if (content) {
      resizeObserver?.observe(content);
    }
    mutationObserver?.observe(viewport, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    const handleWheel = (): void => {
      if (
        viewport.scrollHeight - viewport.clientHeight > EDGE_TOLERANCE_PX ||
        (horizontalScroll &&
          viewport.scrollWidth - viewport.clientWidth > EDGE_TOLERANCE_PX)
      ) {
        reveal();
      }
    };
    viewport.addEventListener('wheel', handleWheel, { passive: true });
    const rails = [railRef.current, xRailRef.current].filter(
      (rail): rail is HTMLDivElement => rail !== null,
    );
    const handleRailPointerEnter = (): void => {
      railHoverRef.current = true;
      if (isRevealedRef.current) {
        reveal();
      }
    };
    const handleRailPointerLeave = (): void => {
      railHoverRef.current = false;
      if (isRevealedRef.current) {
        scheduleHide();
      }
    };
    for (const rail of rails) {
      rail.addEventListener('pointerenter', handleRailPointerEnter);
      rail.addEventListener('pointerleave', handleRailPointerLeave);
    }
    updateRef.current();
    scheduleLayout();

    return (): void => {
      viewport.removeEventListener('wheel', handleWheel);
      for (const rail of rails) {
        rail.removeEventListener('pointerenter', handleRailPointerEnter);
        rail.removeEventListener('pointerleave', handleRailPointerLeave);
      }
      clearHideTimer();
      if (layoutFrameId !== null && view) {
        view.cancelAnimationFrame(layoutFrameId);
      }
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [
    clearHideTimer,
    horizontalScroll,
    observeMutations,
    reveal,
    scheduleHide,
  ]);

  const startThumbDrag = (
    axis: ScrollAxis,
    event: ReactPointerEvent<HTMLDivElement>,
  ): void => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      axis,
      pointerId: event.pointerId,
      startClient: axis === 'y' ? event.clientY : event.clientX,
      startScroll: axis === 'y' ? viewport.scrollTop : viewport.scrollLeft,
    };
    reveal();
  };

  const handleThumbPointerMove = (
    event: ReactPointerEvent<HTMLDivElement>,
  ): void => {
    const viewport = viewportRef.current;
    const drag = dragRef.current;
    if (!viewport || !drag || drag.pointerId !== event.pointerId) return;

    const painted = viewport.getBoundingClientRect();
    const bothAxes = hasOverflow && hasXOverflow;
    if (drag.axis === 'y') {
      const maxScrollTop = viewport.scrollHeight - viewport.clientHeight;
      const thumbHeight = thumbRef.current?.offsetHeight ?? 0;
      const cornerReserve = bothAxes
        ? (xRailRef.current?.offsetHeight ?? 0)
        : 0;
      const availableTrack =
        painted.height - thumbEndInset * 2 - cornerReserve - thumbHeight;
      if (availableTrack <= 0) return;
      viewport.scrollTop =
        drag.startScroll +
        ((event.clientY - drag.startClient) / availableTrack) * maxScrollTop;
      return;
    }
    const maxScrollLeft = viewport.scrollWidth - viewport.clientWidth;
    const thumbWidth = xThumbRef.current?.offsetWidth ?? 0;
    const cornerReserve = bothAxes ? (railRef.current?.offsetWidth ?? 0) : 0;
    const availableTrack =
      painted.width - thumbEndInset * 2 - cornerReserve - thumbWidth;
    if (availableTrack <= 0) return;
    viewport.scrollLeft =
      drag.startScroll +
      ((event.clientX - drag.startClient) / availableTrack) * maxScrollLeft;
  };

  const endThumbDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    scheduleHide();
  };

  const viewportRoleClassName =
    viewport === 'plain' ? '' : ` ${VIEWPORT_CLASS_NAMES[viewport]}`;
  const resolvedContentClassName = [
    contentInset ? CONTENT_INSET_CLASS_NAMES[viewport] : '',
    contentClassName,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={`flex min-h-0 flex-col ${className}`}
      data-overlay-scroll-area=""
      onPointerEnter={() => setIsHovered(true)}
      onPointerLeave={() => setIsHovered(false)}
    >
      <div
        role={focusableViewport ? 'region' : undefined}
        aria-label={focusableViewport ? keyboardScrollLabel : undefined}
        tabIndex={focusableViewport ? 0 : undefined}
        {...viewportProps}
        ref={attachViewport}
        className={`scrollbar-hide min-h-0 flex-1 overflow-y-auto${horizontalScroll ? ' overflow-x-auto' : ''}${viewportRoleClassName} ${focusableViewport ? 'focus-ring focus-ring-inset' : ''} ${viewportClassName}`}
        onScroll={(event) => {
          updateRef.current();
          viewportProps?.onScroll?.(event);
        }}
      >
        <div
          ref={contentRef}
          className={resolvedContentClassName}
          data-overlay-scroll-content=""
        >
          {children}
        </div>
      </div>
      <div
        ref={railRef}
        aria-hidden="true"
        className={`absolute inset-y-0 z-10 overflow-hidden ${railClassName} ${
          isVisible
            ? 'pointer-events-auto opacity-100'
            : 'pointer-events-none opacity-0'
        }`}
        data-overlay-scrollbar=""
      >
        <div
          ref={thumbRef}
          className={`absolute top-0 touch-none rounded-full bg-fg-quaternary/50 ${
            isVisible ? 'pointer-events-auto' : 'pointer-events-none'
          }`}
          data-overlay-scrollbar-thumb=""
          onPointerDown={(event) => startThumbDrag('y', event)}
          onPointerMove={handleThumbPointerMove}
          onPointerUp={endThumbDrag}
          onPointerCancel={endThumbDrag}
          onLostPointerCapture={endThumbDrag}
        />
      </div>
      {horizontalScroll ? (
        <div
          ref={xRailRef}
          aria-hidden="true"
          className={`absolute inset-x-0 bottom-0 z-10 overflow-hidden ${
            isXVisible
              ? 'pointer-events-auto opacity-100'
              : 'pointer-events-none opacity-0'
          }`}
          data-overlay-scrollbar=""
          data-overlay-scrollbar-axis="x"
        >
          <div
            ref={xThumbRef}
            className={`absolute left-0 touch-none rounded-full bg-fg-quaternary/50 ${
              isXVisible ? 'pointer-events-auto' : 'pointer-events-none'
            }`}
            data-overlay-scrollbar-thumb=""
            onPointerDown={(event) => startThumbDrag('x', event)}
            onPointerMove={handleThumbPointerMove}
            onPointerUp={endThumbDrag}
            onPointerCancel={endThumbDrag}
            onLostPointerCapture={endThumbDrag}
          />
        </div>
      ) : null}
    </div>
  );
}
