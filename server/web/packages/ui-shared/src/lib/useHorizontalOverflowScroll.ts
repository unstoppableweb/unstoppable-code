'use client';

import { useEffect, useRef, useState, type RefObject } from 'react';
import { useScrollbarBehavior } from './useAlwaysVisibleScrollbars';

export interface HorizontalOverflowScroll<T extends HTMLElement> {
  readonly ref: RefObject<T | null>;
  readonly overflowRef: RefObject<boolean | null>;
  readonly showStartFade: boolean;
  readonly showEndFade: boolean;
  readonly thumbRef: RefObject<HTMLDivElement | null>;
  readonly hasOverflow: boolean;
  readonly isScrollbarRevealed: boolean;
  readonly trackRef: RefObject<HTMLDivElement | null>;
  readonly isScrollbarActive: boolean;
}

const EDGE_TOLERANCE_PX = 1;
const MIN_THUMB_WIDTH_PX = 24;
const SCROLLBAR_HIDE_DELAY_MS = 600;
const THUMB_EDGE_INSET_PX = 2;
export const SCROLL_TRACK_HOVER_DELAY_MS = 250;

export function useHorizontalOverflowScroll<
  T extends HTMLElement,
>(): HorizontalOverflowScroll<T> {
  const ref = useRef<T | null>(null);
  const overflowRef = useRef<boolean | null>(null);
  const thumbRef = useRef<HTMLDivElement | null>(null);
  const [showStartFade, setShowStartFade] = useState(false);
  const [showEndFade, setShowEndFade] = useState(false);
  const [hasOverflow, setHasOverflow] = useState(false);
  const [isScrollbarRevealed, setIsScrollbarRevealed] = useState(false);
  const [isScrollAreaHovered, setIsScrollAreaHovered] = useState(false);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [isTrackHovered, setIsTrackHovered] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const scrollbarBehavior = useScrollbarBehavior(ref);
  const revealedRef = useRef(false);
  const hideTimerRef = useRef<number | null>(null);
  const thumbHoverRef = useRef(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startScrollLeft: number;
  } | null>(null);

  const clearHideTimer = (): void => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  };

  const scheduleHide = (): void => {
    clearHideTimer();
    if (thumbHoverRef.current || dragRef.current !== null) return;
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      revealedRef.current = false;
      setIsScrollbarRevealed(false);
    }, SCROLLBAR_HIDE_DELAY_MS);
  };

  const reveal = (): void => {
    revealedRef.current = true;
    setIsScrollbarRevealed(true);
    scheduleHide();
  };

  const updateRef = useRef<() => void>(() => {});
  updateRef.current = (): void => {
    const el = ref.current;
    if (!el) {
      overflowRef.current = null;
      return;
    }
    const maxScrollLeft = el.scrollWidth - el.clientWidth;
    const overflow = maxScrollLeft > EDGE_TOLERANCE_PX;
    overflowRef.current = overflow;
    setShowStartFade(el.scrollLeft > EDGE_TOLERANCE_PX);
    setShowEndFade(el.scrollLeft < maxScrollLeft - EDGE_TOLERANCE_PX);
    setHasOverflow(overflow);
    if (!overflow) {
      clearHideTimer();
      revealedRef.current = false;
      setIsScrollbarRevealed(false);
    }

    const thumb = thumbRef.current;
    if (thumb && overflow) {
      const trackWidth = el.clientWidth - THUMB_EDGE_INSET_PX * 2;
      const thumbWidth = Math.max(
        MIN_THUMB_WIDTH_PX,
        (el.clientWidth / el.scrollWidth) * trackWidth,
      );
      const maxThumbLeft = trackWidth - thumbWidth;
      const thumbLeft =
        maxScrollLeft > 0 ? (el.scrollLeft / maxScrollLeft) * maxThumbLeft : 0;
      thumb.style.width = `${thumbWidth}px`;
      thumb.style.transform = `translateX(${thumbLeft}px)`;
    }
  };

  const boundNodeRef = useRef<T | null>(null);
  const detachRef = useRef<(() => void) | null>(null);

  const bindListeners = (el: T): void => {
    const update = (): void => updateRef.current();

    const handleWheel = (event: WheelEvent): void => {
      if (el.scrollWidth <= el.clientWidth) {
        return;
      }
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) {
        return;
      }
      const maxScrollLeft = el.scrollWidth - el.clientWidth;
      const nextScrollLeft = Math.min(
        maxScrollLeft,
        Math.max(0, el.scrollLeft + event.deltaY),
      );
      if (nextScrollLeft === el.scrollLeft) {
        return;
      }
      event.preventDefault();
      el.scrollLeft = nextScrollLeft;
    };

    const handleWheelReveal = (): void => {
      if (el.scrollWidth - el.clientWidth > EDGE_TOLERANCE_PX) reveal();
    };

    const handleScrollAreaEnter = (): void => setIsScrollAreaHovered(true);
    const handleScrollAreaLeave = (): void => setIsScrollAreaHovered(false);
    const hoverTarget = el.parentElement ?? el;

    const thumb = thumbRef.current;
    const handleThumbEnter = (): void => {
      thumbHoverRef.current = true;
      if (revealedRef.current) reveal();
    };
    const handleThumbLeave = (): void => {
      thumbHoverRef.current = false;
      if (revealedRef.current) scheduleHide();
    };
    const handleThumbPointerDown = (event: PointerEvent): void => {
      if (!thumb) return;
      event.preventDefault();
      event.stopPropagation();
      thumb.setPointerCapture(event.pointerId);
      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startScrollLeft: el.scrollLeft,
      };
      reveal();
    };
    const scrollPerPixel = (): number => {
      if (!thumb) return 0;
      const travel =
        el.clientWidth - THUMB_EDGE_INSET_PX * 2 - thumb.offsetWidth;
      return travel > 0 ? (el.scrollWidth - el.clientWidth) / travel : 0;
    };
    const dragTo = (event: PointerEvent): void => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const maxScrollLeft = el.scrollWidth - el.clientWidth;
      el.style.scrollBehavior = 'auto';
      el.scrollLeft = Math.min(
        maxScrollLeft,
        Math.max(
          0,
          drag.startScrollLeft +
            (event.clientX - drag.startX) * scrollPerPixel(),
        ),
      );
    };
    const handleThumbPointerMove = (event: PointerEvent): void => {
      dragTo(event);
    };
    const endThumbDrag = (event: PointerEvent): void => {
      if (dragRef.current?.pointerId !== event.pointerId) return;
      dragRef.current = null;
      setIsDragging(false);
      el.style.scrollBehavior = '';
      el.ownerDocument.documentElement.style.userSelect = '';
      if (thumb?.hasPointerCapture?.(event.pointerId)) {
        thumb.releasePointerCapture(event.pointerId);
      }
      if (track?.hasPointerCapture?.(event.pointerId)) {
        track.releasePointerCapture(event.pointerId);
      }
      scheduleHide();
    };

    const track = trackRef.current;
    let trackHoverTimer: number | null = null;
    const clearTrackHoverTimer = (): void => {
      if (trackHoverTimer !== null) {
        window.clearTimeout(trackHoverTimer);
        trackHoverTimer = null;
      }
    };
    const handleTrackEnter = (): void => {
      if (el.scrollWidth - el.clientWidth <= EDGE_TOLERANCE_PX) return;
      clearTrackHoverTimer();
      trackHoverTimer = window.setTimeout(() => {
        trackHoverTimer = null;
        thumbHoverRef.current = true;
        setIsTrackHovered(true);
        reveal();
      }, SCROLL_TRACK_HOVER_DELAY_MS);
    };
    const handleTrackLeave = (): void => {
      clearTrackHoverTimer();
      thumbHoverRef.current = false;
      setIsTrackHovered(false);
      if (revealedRef.current) scheduleHide();
    };
    const handleTrackPointerDown = (event: PointerEvent): void => {
      if (!track || !thumb || event.button !== 0) return;
      if (el.scrollWidth - el.clientWidth <= EDGE_TOLERANCE_PX) return;
      event.preventDefault();
      const rect = thumb.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right) {
        el.style.scrollBehavior = 'auto';
        el.scrollLeft = Math.min(
          el.scrollWidth - el.clientWidth,
          Math.max(
            0,
            el.scrollLeft +
              (event.clientX - (rect.left + rect.right) / 2) * scrollPerPixel(),
          ),
        );
      }
      track.setPointerCapture(event.pointerId);
      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startScrollLeft: el.scrollLeft,
      };
      el.ownerDocument.documentElement.style.userSelect = 'none';
      setIsDragging(true);
      reveal();
    };

    el.addEventListener('wheel', handleWheel, { passive: false });
    el.addEventListener('wheel', handleWheelReveal, { passive: true });
    el.addEventListener('scroll', update, { passive: true });
    hoverTarget.addEventListener('pointerenter', handleScrollAreaEnter);
    hoverTarget.addEventListener('pointerleave', handleScrollAreaLeave);
    thumb?.addEventListener('pointerenter', handleThumbEnter);
    thumb?.addEventListener('pointerleave', handleThumbLeave);
    thumb?.addEventListener('pointerdown', handleThumbPointerDown);
    thumb?.addEventListener('pointermove', handleThumbPointerMove);
    thumb?.addEventListener('pointerup', endThumbDrag);
    thumb?.addEventListener('pointercancel', endThumbDrag);
    thumb?.addEventListener('lostpointercapture', endThumbDrag);
    track?.addEventListener('pointerenter', handleTrackEnter);
    track?.addEventListener('pointerleave', handleTrackLeave);
    track?.addEventListener('pointerdown', handleTrackPointerDown);
    track?.addEventListener('pointermove', dragTo);
    track?.addEventListener('pointerup', endThumbDrag);
    track?.addEventListener('pointercancel', endThumbDrag);
    track?.addEventListener('lostpointercapture', endThumbDrag);

    const view = el.ownerDocument.defaultView;
    const resizeObserver =
      view && 'ResizeObserver' in view ? new view.ResizeObserver(update) : null;
    resizeObserver?.observe(el);
    let mutationFrame: number | null = null;
    const updateOnNextFrame = (): void => {
      if (!view || typeof view.requestAnimationFrame !== 'function') {
        update();
        return;
      }
      if (mutationFrame !== null) return;
      mutationFrame = view.requestAnimationFrame(() => {
        mutationFrame = null;
        update();
      });
    };
    const mutationObserver =
      view && 'MutationObserver' in view
        ? new view.MutationObserver(updateOnNextFrame)
        : null;
    mutationObserver?.observe(el, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    update();

    detachRef.current = (): void => {
      el.removeEventListener('wheel', handleWheel);
      el.removeEventListener('wheel', handleWheelReveal);
      el.removeEventListener('scroll', update);
      hoverTarget.removeEventListener('pointerenter', handleScrollAreaEnter);
      hoverTarget.removeEventListener('pointerleave', handleScrollAreaLeave);
      thumb?.removeEventListener('pointerenter', handleThumbEnter);
      thumb?.removeEventListener('pointerleave', handleThumbLeave);
      thumb?.removeEventListener('pointerdown', handleThumbPointerDown);
      thumb?.removeEventListener('pointermove', handleThumbPointerMove);
      thumb?.removeEventListener('pointerup', endThumbDrag);
      thumb?.removeEventListener('pointercancel', endThumbDrag);
      thumb?.removeEventListener('lostpointercapture', endThumbDrag);
      clearTrackHoverTimer();
      track?.removeEventListener('pointerenter', handleTrackEnter);
      track?.removeEventListener('pointerleave', handleTrackLeave);
      track?.removeEventListener('pointerdown', handleTrackPointerDown);
      track?.removeEventListener('pointermove', dragTo);
      track?.removeEventListener('pointerup', endThumbDrag);
      track?.removeEventListener('pointercancel', endThumbDrag);
      track?.removeEventListener('lostpointercapture', endThumbDrag);
      el.ownerDocument.documentElement.style.userSelect = '';
      clearHideTimer();
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      if (mutationFrame !== null) view?.cancelAnimationFrame(mutationFrame);
    };
  };

  useEffect(() => {
    const el = ref.current;
    if (el !== boundNodeRef.current) {
      detachRef.current?.();
      detachRef.current = null;
      boundNodeRef.current = el;
      overflowRef.current = null;
      if (el) {
        bindListeners(el);
      }
    }
  });

  useEffect(() => {
    return (): void => {
      detachRef.current?.();
      detachRef.current = null;
      boundNodeRef.current = null;
      overflowRef.current = null;
    };
  }, []);

  return {
    ref,
    trackRef,
    isScrollbarActive: hasOverflow && (isTrackHovered || isDragging),
    overflowRef,
    showStartFade,
    showEndFade,
    thumbRef,
    hasOverflow,
    isScrollbarRevealed:
      scrollbarBehavior === 'always'
        ? hasOverflow
        : scrollbarBehavior === 'never'
          ? false
          : scrollbarBehavior === 'hover'
            ? hasOverflow && isScrollAreaHovered
            : isScrollbarRevealed,
  };
}
