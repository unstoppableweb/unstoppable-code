'use client';

import {
  ScrollableTabFrame,
  type ScrollableTabFrameVariant,
} from '@canopy/ui-shared/components';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';

export type ScrollableTabStripFrame = ScrollableTabFrameVariant;

interface ScrollableTabStripProps {
  children: ReactNode;
  frame?: ScrollableTabStripFrame;
  className?: string;
  contentClassName?: string;
}

interface EdgeState {
  start: boolean;
  end: boolean;
}

const FADE_SIZE = '24px';

export function ScrollableTabStrip({
  children,
  frame,
  className,
  contentClassName,
}: ScrollableTabStripProps): JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState<EdgeState>({ start: false, end: false });

  const updateEdges = useCallback((): void => {
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    const start = el.scrollLeft > 1;
    const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdges((prev) =>
      prev.start === start && prev.end === end ? prev : { start, end },
    );
  }, []);

  useLayoutEffect(() => {
    updateEdges();
  }, [updateEdges]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(() => updateEdges());
    observer.observe(el);
    const content = el.firstElementChild;
    if (content) {
      observer.observe(content);
    }
    return (): void => observer.disconnect();
  }, [updateEdges]);

  let maskImage: string | undefined;
  if (edges.start && edges.end) {
    maskImage = `linear-gradient(to right, transparent, black ${FADE_SIZE}, black calc(100% - ${FADE_SIZE}), transparent)`;
  } else if (edges.start) {
    maskImage = `linear-gradient(to right, transparent, black ${FADE_SIZE})`;
  } else if (edges.end) {
    maskImage = `linear-gradient(to right, black calc(100% - ${FADE_SIZE}), transparent)`;
  }

  const strip = (
    <div
      ref={scrollRef}
      onScroll={updateEdges}
      className={`overflow-x-auto pb-px scrollbar-hide ${contentClassName ?? ''}`}
      style={maskImage ? { maskImage, WebkitMaskImage: maskImage } : undefined}
    >
      {children}
    </div>
  );
  return frame === undefined ? (
    <div className={className}>{strip}</div>
  ) : (
    <ScrollableTabFrame variant={frame}>{strip}</ScrollableTabFrame>
  );
}
