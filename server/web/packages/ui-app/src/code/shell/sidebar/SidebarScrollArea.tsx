import { SidebarScrollThumb } from '@canopy/ui-shared/components';
import {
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
import { useScrollbarBehavior } from '@canopy/ui-shared/lib';

interface SidebarScrollAreaProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  'children' | 'onScroll'
> {
  readonly children: ReactNode;
  readonly contentClassName?: string;
  readonly viewportClassName?: string;
  readonly viewportTestId?: string;
  readonly onViewportScroll?: HTMLAttributes<HTMLDivElement>['onScroll'];
  readonly onViewportWheel?: (event: WheelEvent) => void;
  readonly onViewportLayout?: (viewport: HTMLDivElement) => void;
}

interface DragState {
  readonly pointerId: number;
  readonly startClientY: number;
  readonly startScrollTop: number;
}

const EDGE_TOLERANCE_PX = 1;
const MIN_THUMB_HEIGHT_PX = 24;
const THUMB_END_INSET_PX = 2;

export const SIDEBAR_SCROLLBAR_HIDE_DELAY_MS = 600;

export function SidebarScrollArea({
  children,
  className = '',
  contentClassName = '',
  viewportClassName = '',
  viewportTestId,
  onViewportScroll,
  onViewportWheel,
  onViewportLayout,
  ...wrapperProps
}: SidebarScrollAreaProps): JSX.Element {
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const railHoverRef = useRef(false);
  const hideTimerRef = useRef<number | null>(null);
  const isRevealedRef = useRef(false);
  const onViewportWheelRef = useRef(onViewportWheel);
  const onViewportLayoutRef = useRef(onViewportLayout);
  const [hasOverflow, setHasOverflow] = useState(false);
  const [isRevealed, setIsRevealed] = useState(false);
  const [isHovered, setIsHovered] = useState(false);
  const scrollbarBehavior = useScrollbarBehavior(viewportRef);
  const isVisible =
    hasOverflow &&
    (scrollbarBehavior === 'always' ||
      (scrollbarBehavior === 'scroll' && isRevealed) ||
      (scrollbarBehavior === 'hover' && isHovered));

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
    }, SIDEBAR_SCROLLBAR_HIDE_DELAY_MS);
  }, [clearHideTimer]);

  const reveal = useCallback((): void => {
    isRevealedRef.current = true;
    setIsRevealed(true);
    scheduleHide();
  }, [scheduleHide]);

  const updateRef = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    onViewportWheelRef.current = onViewportWheel;
    onViewportLayoutRef.current = onViewportLayout;
    updateRef.current = (): void => {
      const viewport = viewportRef.current;
      const thumb = thumbRef.current;
      if (!viewport || !thumb) return;

      const maxScrollTop = viewport.scrollHeight - viewport.clientHeight;
      const overflow = maxScrollTop > EDGE_TOLERANCE_PX;
      setHasOverflow(overflow);
      if (!overflow) {
        clearHideTimer();
        isRevealedRef.current = false;
        setIsRevealed(false);
        return;
      }

      const paintedHeight = viewport.getBoundingClientRect().height;
      const trackHeight = paintedHeight - THUMB_END_INSET_PX * 2;
      const thumbHeight = Math.max(
        MIN_THUMB_HEIGHT_PX,
        (paintedHeight / viewport.scrollHeight) * trackHeight,
      );
      const maxThumbTop = trackHeight - thumbHeight;
      const scrollProgress =
        maxScrollTop > 0
          ? Math.min(1, Math.max(0, viewport.scrollTop / maxScrollTop))
          : 0;
      const thumbTop = THUMB_END_INSET_PX + scrollProgress * maxThumbTop;

      const height = `${thumbHeight}px`;
      const transform = `translateY(${thumbTop}px)`;
      if (thumb.style.height !== height) thumb.style.height = height;
      if (thumb.style.transform !== transform) {
        thumb.style.transform = transform;
      }
    };
  }, [clearHideTimer, onViewportLayout, onViewportWheel]);

  useEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport) return undefined;

    const view = viewport.ownerDocument.defaultView;
    let layoutFrameId: number | null = null;
    let hostLayoutPending = false;
    let hostLayoutWasDeferred = false;
    const scheduleFrame = (): void => {
      if (!view || typeof view.requestAnimationFrame !== 'function') {
        updateLayout();
        return;
      }
      if (layoutFrameId !== null) return;
      layoutFrameId = view.requestAnimationFrame(() => {
        layoutFrameId = null;
        updateLayout();
      });
    };
    const updateLayout = (): void => {
      const shouldUpdateHostLayout = hostLayoutPending;
      hostLayoutPending = false;
      updateRef.current();
      if (shouldUpdateHostLayout) {
        if (
          !hostLayoutWasDeferred &&
          view &&
          typeof view.requestAnimationFrame === 'function'
        ) {
          hostLayoutWasDeferred = true;
          hostLayoutPending = true;
          scheduleFrame();
          return;
        }
        hostLayoutWasDeferred = false;
        onViewportLayoutRef.current?.(viewport);
      }
    };
    const scheduleLayout = (includeHostLayout: boolean): void => {
      hostLayoutPending ||= includeHostLayout;
      scheduleFrame();
    };
    const resizeObserver =
      view && 'ResizeObserver' in view
        ? new view.ResizeObserver(() => scheduleLayout(true))
        : null;
    const STICKY_RAIL_NODE_SELECTOR =
      '[data-sidebar-sticky-slot-workspace-id], .sidebar-workspace-sticky-header, [data-sidebar-workspace-header], [data-sidebar-item-group-id], [data-sidebar-item-group-header]';
    const touchesStickyRail = (nodes: NodeList): boolean =>
      Array.from(nodes).some(
        (node) =>
          node instanceof Element &&
          (node.matches(STICKY_RAIL_NODE_SELECTOR) ||
            node.querySelector(STICKY_RAIL_NODE_SELECTOR) !== null),
      );
    const windowedRow = (node: Element): boolean =>
      node.hasAttribute('data-index') &&
      !node.matches(STICKY_RAIL_NODE_SELECTOR) &&
      node.querySelector(
        `${STICKY_RAIL_NODE_SELECTOR}, [data-sidebar-selected-item]`,
      ) === null;
    const windowedBlock = (node: Element): boolean =>
      node.hasAttribute('data-head-index') &&
      node.querySelector('[data-sidebar-selected-item]') === null;
    const windowedRowsOnly = (record: MutationRecord): boolean =>
      [...record.addedNodes, ...record.removedNodes].every(
        (node) =>
          node instanceof Element && (windowedRow(node) || windowedBlock(node)),
      );
    let selectedPlace: string | null = null;
    const readSelected = (): Element | null =>
      viewport.querySelector('[data-sidebar-selected-item]');
    const selectedPlaceMoved = (selected: Element | null): boolean => {
      const block = selected?.closest<HTMLElement>('[data-head-index]');
      const row = selected?.closest<HTMLElement>('[data-index]');
      const place =
        selected === null
          ? null
          : `${block?.style.top || block?.dataset['headIndex'] || ''}|${row?.style.top || row?.dataset['index'] || ''}`;
      const moved = place !== selectedPlace;
      selectedPlace = place;
      return moved;
    };
    selectedPlaceMoved(readSelected());
    const movesFlowRows = (
      record: MutationRecord,
      selected: Element,
    ): boolean =>
      record.target.contains(selected) &&
      [...record.addedNodes, ...record.removedNodes].some(
        (node) =>
          node instanceof HTMLElement &&
          node.matches('[data-head-index], [data-index]') &&
          node.style.position !== 'absolute' &&
          !node.style.top,
      );
    const mutationObserver =
      view && 'MutationObserver' in view
        ? new view.MutationObserver((records) => {
            const selected = readSelected();
            const placeMoved = selectedPlaceMoved(selected);
            scheduleLayout(
              (placeMoved &&
                records.some((record) => record.type === 'childList')) ||
                records.some(
                  (record) =>
                    (record.type === 'attributes' &&
                      [
                        'data-sidebar-selected-item',
                        'data-sidebar-item-group-id',
                      ].includes(record.attributeName ?? '')) ||
                    (record.type === 'childList' &&
                      ((selected !== null && movesFlowRows(record, selected)) ||
                        (!windowedRowsOnly(record) &&
                          ((record.target instanceof Element &&
                            record.target.closest(
                              '[data-sidebar-item-group-id]',
                            ) !== null) ||
                            touchesStickyRail(record.addedNodes) ||
                            touchesStickyRail(record.removedNodes))))),
                ),
            );
          })
        : null;

    resizeObserver?.observe(viewport);
    if (content) {
      resizeObserver?.observe(content);
    }
    mutationObserver?.observe(viewport, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        'data-sidebar-selected-item',
        'data-sidebar-item-group-id',
      ],
    });
    const handleWheel = (event: WheelEvent): void => {
      onViewportWheelRef.current?.(event);
      if (viewport.scrollHeight - viewport.clientHeight > EDGE_TOLERANCE_PX) {
        reveal();
      }
    };
    viewport.addEventListener('wheel', handleWheel, { passive: false });
    const rail = railRef.current;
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
    rail?.addEventListener('pointerenter', handleRailPointerEnter);
    rail?.addEventListener('pointerleave', handleRailPointerLeave);
    updateRef.current();
    scheduleLayout(true);

    return (): void => {
      viewport.removeEventListener('wheel', handleWheel);
      rail?.removeEventListener('pointerenter', handleRailPointerEnter);
      rail?.removeEventListener('pointerleave', handleRailPointerLeave);
      clearHideTimer();
      if (layoutFrameId !== null && view) {
        view.cancelAnimationFrame(layoutFrameId);
      }
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [clearHideTimer, reveal, scheduleHide]);

  const handleThumbPointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
  ): void => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startClientY: event.clientY,
      startScrollTop: viewport.scrollTop,
    };
    reveal();
  };

  const handleThumbPointerMove = (
    event: ReactPointerEvent<HTMLDivElement>,
  ): void => {
    const viewport = viewportRef.current;
    const drag = dragRef.current;
    if (!viewport || !drag || drag.pointerId !== event.pointerId) return;

    const maxScrollTop = viewport.scrollHeight - viewport.clientHeight;
    const thumbHeight = thumbRef.current?.getBoundingClientRect().height ?? 0;
    const availableTrack =
      viewport.getBoundingClientRect().height -
      THUMB_END_INSET_PX * 2 -
      thumbHeight;
    if (availableTrack <= 0) return;

    viewport.scrollTop =
      drag.startScrollTop +
      ((event.clientY - drag.startClientY) / availableTrack) * maxScrollTop;
  };

  const endThumbDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    scheduleHide();
  };

  return (
    <div
      {...wrapperProps}
      className={`relative ${className}`}
      data-sidebar-scroll-area=""
      onPointerEnter={(event) => {
        setIsHovered(true);
        wrapperProps.onPointerEnter?.(event);
      }}
      onPointerLeave={(event) => {
        setIsHovered(false);
        wrapperProps.onPointerLeave?.(event);
      }}
    >
      <div
        ref={viewportRef}
        className={`scrollbar-hide h-full overflow-y-auto ${viewportClassName}`}
        data-testid={viewportTestId}
        onScroll={(event) => {
          updateRef.current();
          onViewportScroll?.(event);
        }}
      >
        <div
          ref={contentRef}
          className={contentClassName}
          data-sidebar-scroll-content=""
        >
          {children}
        </div>
      </div>
      <div
        ref={railRef}
        aria-hidden="true"
        className={`absolute inset-y-0 right-0 z-50 ${
          isVisible
            ? 'pointer-events-auto opacity-100'
            : 'pointer-events-none opacity-0'
        }`}
        data-sidebar-scrollbar=""
      >
        <SidebarScrollThumb
          ref={thumbRef}
          interactive={isVisible}
          data-sidebar-scrollbar-thumb=""
          onPointerDown={handleThumbPointerDown}
          onPointerMove={handleThumbPointerMove}
          onPointerUp={endThumbDrag}
          onPointerCancel={endThumbDrag}
          onLostPointerCapture={endThumbDrag}
        />
      </div>
    </div>
  );
}
