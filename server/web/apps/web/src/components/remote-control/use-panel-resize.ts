import {
  PANEL_RESIZE_MAX_FRACTION,
  PANEL_RESIZE_MIN_PX,
} from './panel-resize-bounds';
import {
  useCallback,
  useState,
  type PointerEvent,
  type RefObject,
} from 'react';

interface UsePanelResizeOptions {
  containerRef: RefObject<HTMLElement | null>;
  side: 'left' | 'right';
  cssVariable: string;
  min?: number;
  maxFraction?: number;
  onResizeEnd?: (widthPx: number) => void;
}

interface UsePanelResizeResult {
  onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
  isResizing: boolean;
}

export { PANEL_RESIZE_MAX_FRACTION, PANEL_RESIZE_MIN_PX };

export function clampPanelWidth(
  widthPx: number,
  containerWidthPx: number,
  min = PANEL_RESIZE_MIN_PX,
  maxFraction = PANEL_RESIZE_MAX_FRACTION,
): number {
  return Math.round(
    Math.max(min, Math.min(containerWidthPx * maxFraction, widthPx)),
  );
}

export function usePanelResize({
  containerRef,
  side,
  cssVariable,
  min = PANEL_RESIZE_MIN_PX,
  maxFraction = PANEL_RESIZE_MAX_FRACTION,
  onResizeEnd,
}: UsePanelResizeOptions): UsePanelResizeResult {
  const [isResizing, setIsResizing] = useState(false);

  const onPointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>): void => {
      if (event.button !== 0) return;
      const container = containerRef.current;
      if (!container) return;
      event.preventDefault();
      const target = event.currentTarget;
      let latestWidth: number | null = null;
      target.setPointerCapture(event.pointerId);
      setIsResizing(true);

      const handleMove = (moveEvent: globalThis.PointerEvent): void => {
        const rect = container.getBoundingClientRect();
        const raw =
          side === 'left'
            ? moveEvent.clientX - rect.left
            : rect.right - moveEvent.clientX;
        latestWidth = clampPanelWidth(raw, rect.width, min, maxFraction);
        container.style.setProperty(cssVariable, `${latestWidth}px`);
      };

      const handleEnd = (): void => {
        target.releasePointerCapture(event.pointerId);
        target.removeEventListener('pointermove', handleMove);
        target.removeEventListener('pointerup', handleEnd);
        target.removeEventListener('pointercancel', handleEnd);
        if (latestWidth !== null) onResizeEnd?.(latestWidth);
        setIsResizing(false);
      };

      target.addEventListener('pointermove', handleMove);
      target.addEventListener('pointerup', handleEnd);
      target.addEventListener('pointercancel', handleEnd);
    },
    [containerRef, side, cssVariable, min, maxFraction, onResizeEnd],
  );

  return { onPointerDown, isResizing };
}
