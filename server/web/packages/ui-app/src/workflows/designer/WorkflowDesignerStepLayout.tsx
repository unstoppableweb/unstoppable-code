'use client';

import {
  useEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import {
  OverlayScrollArea,
  ResizeRailIndicator,
  Surface,
} from '@canopy/ui-shared/components';
import {
  DESIGNER_RESIZE_RAIL_WIDTH,
  type DesignerStepPlacement,
} from './designer-layout';
import {
  WorkflowDesignerDrillIn,
  type WorkflowDesignerDrillInProps,
} from './WorkflowDesignerDrillIn';

export interface WorkflowDesignerStepLayoutProps {
  readonly placement: DesignerStepPlacement;
  /** The canvas or outline, shown when details are closed or beside it. */
  readonly view: ReactNode;
  /** Kept under one stable key across placement changes. */
  readonly details: ReactNode | null;
  readonly panelWidth: number;
  readonly panelMaxWidth: number;
  readonly isResizing: boolean;
  readonly onResizeStart: (event: MouseEvent) => void;
  readonly onDetailsKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
  readonly drillIn?: WorkflowDesignerDrillInProps;
}

const RAIL_MIN_WIDTH = 220;
const RAIL_MAX_WIDTH = 420;
/** The step editor always keeps at least this much beside the rail. */
const EDITOR_MIN_WIDTH = 320;

/** The widest the rail may be in a layout this wide (unmeasured: no cap). */
function railMaxWidth(layoutWidth: number): number {
  if (layoutWidth <= 0) return RAIL_MAX_WIDTH;
  return Math.min(
    RAIL_MAX_WIDTH,
    layoutWidth - DESIGNER_RESIZE_RAIL_WIDTH - EDITOR_MIN_WIDTH,
  );
}

function clampRailWidth(width: number, max: number): number {
  return Math.max(RAIL_MIN_WIDTH, Math.min(max, width));
}

export function WorkflowDesignerStepLayout({
  placement,
  view,
  details,
  panelWidth,
  panelMaxWidth,
  isResizing,
  onResizeStart,
  onDetailsKeyDown,
  drillIn,
}: WorkflowDesignerStepLayoutProps): JSX.Element {
  const drilledIn =
    placement === 'drill-in' && drillIn !== undefined && details !== null;
  const [railWidth, setRailWidth] = useState(288);
  // The rail is capped by the layout's own width, so the editor keeps its
  // minimum; when not even the rail's minimum fits, the rail hides and the
  // bar (All steps, previous and next) still navigates.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [layoutWidth, setLayoutWidth] = useState(0);
  useEffect((): (() => void) | undefined => {
    const element = rootRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries): void => {
      const width = entries[0]?.contentRect.width;
      if (width !== undefined) setLayoutWidth(Math.round(width));
    });
    observer.observe(element);
    return (): void => observer.disconnect();
  }, []);
  const railMax = railMaxWidth(layoutWidth);
  const showRail = railMax >= RAIL_MIN_WIDTH;
  const shownRailWidth = clampRailWidth(railWidth, railMax);
  // When a resize changes what is drawn (beside, drilled in with or without
  // the rail) and the focused control (All steps, a rail row or separator)
  // unmounts, focus moves to the details panel so Escape still closes it.
  // Focus that survived, such as a field in details, stays put.
  const detailsRef = useRef<HTMLElement | null>(null);
  const shape = drilledIn ? (showRail ? 'rail' : 'drill-in') : 'beside';
  const lastShape = useRef(shape);
  useEffect((): void => {
    if (lastShape.current === shape) return;
    lastShape.current = shape;
    const active = document.activeElement;
    if (active !== null && active !== document.body && active.isConnected)
      return;
    const cell = detailsRef.current;
    (cell?.querySelector<HTMLElement>('[tabindex="-1"]') ?? cell)?.focus();
  }, [shape]);
  const [drag, setDrag] = useState<{
    readonly x: number;
    readonly width: number;
  } | null>(null);
  useEffect((): (() => void) | undefined => {
    if (drag === null || !drilledIn) return undefined;
    function move(event: globalThis.MouseEvent): void {
      if (drag !== null)
        setRailWidth(
          clampRailWidth(drag.width + event.clientX - drag.x, railMax),
        );
    }
    function stop(): void {
      setDrag(null);
    }
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', stop);
    window.addEventListener('blur', stop);
    return (): void => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', stop);
      window.removeEventListener('blur', stop);
    };
  }, [drag, drilledIn, railMax]);
  useEffect((): void => {
    if (!drilledIn) setDrag(null);
  }, [drilledIn]);

  return (
    <div
      ref={rootRef}
      data-testid="workflow-designer-step-layout"
      data-placement={drilledIn ? 'drill-in' : 'beside'}
      className="grid min-h-0 min-w-0 flex-1 overflow-hidden"
      style={{
        gridTemplateColumns: drilledIn
          ? showRail
            ? `${String(shownRailWidth)}px ${String(DESIGNER_RESIZE_RAIL_WIDTH)}px minmax(0, 1fr)`
            : // Details keep their own column (and so their subtree).
              '0px 0px minmax(0, 1fr)'
          : details !== null
            ? `minmax(0, 1fr) ${String(DESIGNER_RESIZE_RAIL_WIDTH)}px ${String(panelWidth)}px`
            : 'minmax(0, 1fr)',
        gridTemplateRows: drilledIn ? 'auto minmax(0, 1fr)' : 'minmax(0, 1fr)',
      }}
    >
      {drilledIn && showRail ? (
        <div
          key="rail"
          data-testid="workflow-designer-drill-in-rail"
          className="col-start-1 row-span-2 row-start-1 min-h-0 min-w-0"
        >
          <OverlayScrollArea
            className="h-full min-h-0"
            viewportClassName="h-full"
          >
            {drillIn.rail}
          </OverlayScrollArea>
        </div>
      ) : drilledIn ? null : (
        <div
          key="view"
          // The view scrolls itself here, as it did in the host's column.
          className="col-start-1 row-start-1 min-h-0 min-w-0 overflow-auto"
        >
          {view}
        </div>
      )}
      {drilledIn && showRail ? (
        <div
          key="rail-resize"
          className="group col-start-2 row-span-2 row-start-1 flex cursor-col-resize items-stretch justify-center"
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="Resize step list"
          aria-valuemin={RAIL_MIN_WIDTH}
          aria-valuemax={railMax}
          aria-valuenow={Math.round(shownRailWidth)}
          onMouseDown={(event): void => {
            if (event.button !== 0) return;
            event.preventDefault();
            setDrag({ x: event.clientX, width: shownRailWidth });
          }}
          onKeyDown={(event): void => {
            // A tab stop of the drill-in, so Escape leaves it as the bar does.
            if (event.key === 'Escape') {
              if (event.defaultPrevented) return;
              event.preventDefault();
              drillIn?.onBack();
              return;
            }
            const next =
              event.key === 'ArrowLeft'
                ? shownRailWidth - 8
                : event.key === 'ArrowRight'
                  ? shownRailWidth + 8
                  : event.key === 'Home'
                    ? RAIL_MIN_WIDTH
                    : event.key === 'End'
                      ? railMax
                      : null;
            if (next === null) return;
            event.preventDefault();
            setRailWidth(clampRailWidth(next, railMax));
          }}
        >
          <ResizeRailIndicator active={drag !== null} />
        </div>
      ) : details !== null ? (
        <div
          key="panel-resize"
          className="group col-start-2 row-start-1 flex w-2 shrink-0 cursor-col-resize items-stretch justify-center"
          onMouseDown={onResizeStart}
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize detail panel"
          aria-valuemin={240}
          aria-valuemax={panelMaxWidth}
          aria-valuenow={Math.round(panelWidth)}
        >
          <ResizeRailIndicator active={isResizing} />
        </div>
      ) : null}
      {drilledIn ? <WorkflowDesignerDrillIn key="bar" {...drillIn} /> : null}
      {/* Keep this direct keyed child last: only its grid cell changes. */}
      {details !== null ? (
        <Surface
          key="details"
          ref={detailsRef}
          variant="section"
          boundary="left"
          // The details panel scrolls its own body under a fixed header.
          className={`col-start-3 min-h-0 min-w-0 overflow-auto ${drilledIn ? 'row-start-2' : 'row-start-1'}`}
          paneWidth={drilledIn ? undefined : panelWidth}
          onKeyDown={onDetailsKeyDown}
        >
          {details}
        </Surface>
      ) : null}
    </div>
  );
}
