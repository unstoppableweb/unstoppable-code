import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { useModalFocusTrap } from '../../primitives/DialogModal';
import { createPortal } from 'react-dom';
import { REPLAY_MASK_CLASS } from '../../lib/replay-privacy';
import { PanelDropPreview } from './PanelDropPreview';
import { AlignmentFeedbackContext } from '../AlignmentFeedbackContext';
import type { PanelGridController } from './grid-host-types';
import type { Box } from '../../panels/grid';
import { PanelSplitDirectionIcon } from '../../icons/PanelMenuIcons';
import { Tooltip } from '../../primitives/Tooltip';
import { Button } from '../../primitives/Button';
import {
  type DropRegion,
  workspaceRegionAt,
  workspaceSplitTarget,
} from '../../panels/drop-geometry';
import type {
  PanelIntentCallbacks,
  PanelGroupModel,
  PanelDropEdge,
  PanelRootDropEdge,
} from '../../panels/registry-types';
import { PanelTabNumber, type PanelTabBarProps } from './PanelTabBar';
import {
  dropDirectionToDropEdge,
  insetPanelBox,
  measureDropRegions,
} from './panel-dnd';

interface Region extends DropRegion {
  label: string;
  canPopOut: boolean;
}
interface Surface {
  host: HTMLElement;
  bounds: DOMRect;
  regions: Region[];
  project: (id: string | null, edge: PanelRootDropEdge) => Box | null;
}
interface Target {
  id: string | null;
  edge: PanelDropEdge;
  box: Box;
}
interface MoveProps extends Pick<
  PanelTabBarProps,
  'renderTabIcon' | 'getTabTitle' | 'isTabTitlePrivate'
> {
  enabled: boolean;
  projectEdgeDrop?: PanelGridController['projectEdgeDrop'];
  group: PanelGroupModel;
  hasMoveTarget: boolean;
  fill: boolean;
  children: ReactNode;
  callbacks: PanelIntentCallbacks;
  hasMultipleGroups: boolean;
  canPopOut?: boolean;
}

// Measure only once per gesture. Moving the pointer never edits the live grid.
function measure(
  title: HTMLElement,
  source: string,
  projectEdgeDrop: MoveProps['projectEdgeDrop'],
): Surface | null {
  const host = title.closest<HTMLElement>('.canopy-panel-grid-host');
  if (!host) return null;
  const regions: Region[] = [];
  for (const { id, rect, body, element: group } of measureDropRegions(host)) {
    const active = group.querySelector('[role="tab"][aria-selected="true"]');
    const tabTitle =
      active?.querySelector('.canopy-panel-tab-title')?.textContent?.trim() ||
      active?.getAttribute('aria-label') ||
      'Empty panel';
    const label =
      active?.getAttribute('data-panel-kind') === 'chat' &&
      /^new chat$/i.test(tabTitle)
        ? 'Chat'
        : tabTitle;
    regions.push({
      id,
      rect,
      body,
      label,
      canPopOut: !!group.querySelector('[data-panel-pop-out]'),
    });
  }
  const group = title.closest('.canopy-panel-group');
  const inset = group ? parseFloat(getComputedStyle(group).marginLeft) : 0;
  // Cache valid and rejected edges alike until the gesture ends.
  const boxes = new Map<string, Box | null>();
  return {
    host,
    bounds: host.getBoundingClientRect(),
    regions,
    project(id, edge) {
      const key = edge + ':' + (id ?? '');
      if (!boxes.has(key)) {
        const cell = projectEdgeDrop?.(id, edge, source);
        boxes.set(key, cell ? insetPanelBox(cell, inset) : null);
      }
      return boxes.get(key) ?? null;
    },
  };
}

function destination(
  { bounds, regions, project }: Surface,
  source: string,
  x: number,
  y: number,
  previous: Target | undefined,
): Target | null {
  if (regions.length < 2) return null;
  const region = workspaceRegionAt(regions, bounds, x, y);
  if (!region) return null;
  const { rect, id, body } = region;
  const split = workspaceSplitTarget(
    body,
    rect,
    bounds,
    x,
    y,
    previous &&
      (previous.id === id || previous.id === null) &&
      previous.edge !== 'center'
      ? previous.edge
      : null,
    regions.length > 2,
    'group',
    previous?.id === null,
  );
  if (split?.root) {
    const box = project(null, split.edge);
    if (box) return { id: null, edge: split.edge, box };
  }
  if (id === source) return null;
  const edge = split?.edge ?? 'center';
  const box =
    edge === 'center'
      ? {
          left: rect.left - bounds.left,
          top: rect.top - bounds.top,
          width: rect.width,
          height: rect.height,
        }
      : project(id, edge);
  return box ? { id, edge, box } : null;
}

interface SnapPoint {
  x: number;
  y: number;
  target: Target;
}

// Measure from the last point clearly inside the selected zone. A few
// pixels of drift at the boundary shouldn't turn a split into a swap.
// Empty space, an invalid drop and leaving the grid clear it immediately.
function snapTarget(
  previous: SnapPoint | undefined,
  target: Target | null,
  x: number,
  y: number,
): SnapPoint | undefined {
  if (!target) return undefined;
  if (previous) {
    const last = previous.target;
    if (last.id === target.id && last.edge === target.edge)
      return { x, y, target: last };
    if (Math.hypot(previous.x - x, previous.y - y) < 6) return previous;
  }
  return { x, y, target };
}

const directions = ['up', 'left', 'right', 'down'] as const;

// A tab only moves the whole panel with Shift. Ignore interactive controls
// and menus that bubble through the title from a React portal.
function dragOrigin(
  title: HTMLElement,
  target: EventTarget,
  wholePanel = false,
): HTMLElement | null {
  if (!(target instanceof Element) || !title.contains(target)) return null;
  if (
    target.closest(
      'button, a, input, textarea, select, [role="button"], [contenteditable], .canopy-scroll-thumb, .canopy-scroll-track',
    )
  )
    return null;
  const tab = target.closest<HTMLElement>('[role="tab"]');
  if (tab) return wholePanel && tab.draggable ? tab : null;
  return target === title || target.closest('.canopy-panel-tab-bar')
    ? title
    : null;
}

export function PanelGroupMove({
  enabled,
  projectEdgeDrop,
  group: { groupId, tabs, activePanelId },
  renderTabIcon,
  getTabTitle,
  isTabTitlePrivate,
  hasMoveTarget,
  fill,
  children,
  callbacks,
  canPopOut,
  hasMultipleGroups,
}: MoveProps): JSX.Element {
  const onAlign = useContext(AlignmentFeedbackContext);
  const canDragGroup = enabled && hasMoveTarget;
  const title = useRef<HTMLDivElement>(null);
  const chip = useRef<HTMLDivElement>(null);
  const pointer = useRef<{
    id: number;
    x: number;
    y: number;
    origin: HTMLElement;
    grid?: Surface;
    snap?: SnapPoint;
  } | null>(null);
  // Follow the pointer without laying out the grid or re-rendering the bar.
  // Stop at the boundary instead of jumping to the other side of the cursor.
  const positionChip = useCallback((element: HTMLDivElement | null) => {
    chip.current = element;
    const point = pointer.current;
    if (!element || !point?.grid) return;
    const { x, y, grid } = point;
    // Leave room for the two 4px layers behind the front tab.
    const top = `clamp(${grid.bounds.top + 4}px, ${y + 22}px, ${grid.bounds.bottom - 12}px - 100%)`;
    const left = `clamp(${grid.bounds.left + 4}px, ${x + 12}px, ${grid.bounds.right - 12}px - 100%)`;
    element.style.transform = `translate(${left}, ${top})`;
  }, []);
  const overlay = useRef<HTMLDivElement>(null);
  const placementId = useId();
  const dragged = useRef(false);
  const [surface, setSurface] = useState<Surface | null>(null);
  const [dragging, setDragging] = useState(false);
  const [preview, setPreview] = useState<Target | null>(null);
  const close = useCallback(() => {
    const active = pointer.current;
    pointer.current = null;
    if (active?.origin.hasPointerCapture(active.id))
      active.origin.releasePointerCapture(active.id);
    setSurface(null);
    setDragging(false);
    setPreview(null);
  }, []);
  const placing = !!surface && !dragging;
  const activeIndex = dragging
    ? Math.max(
        0,
        tabs.findIndex((tab) => tab.panelId === activePanelId),
      )
    : -1;
  const activeTab = tabs[activeIndex];
  const leading =
    activeTab?.kind === 'chat' ? (
      <PanelTabNumber position={activeIndex + 1} />
    ) : (
      activeTab && renderTabIcon?.(activeTab)
    );
  useModalFocusTrap(overlay, {
    enabled: placing,
    focusSurface: false,
    initialFocusRef: undefined,
    restoreFocusRef: title,
    restoreFocusWhen: undefined,
    containment: 'parent',
    ownerDocument: surface?.host.ownerDocument,
  });
  useEffect(() => {
    if (!surface) return;
    const doc = surface.host.ownerDocument;
    const win = doc.defaultView;
    // The focused arrow can have its own tooltip. One Escape cancels placement.
    const cancelPlacement = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const path = event.composedPath();
      if (
        !pointer.current &&
        event.target !== doc.body &&
        !(overlay.current && path.includes(overlay.current)) &&
        !(title.current && path.includes(title.current))
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    win?.addEventListener('keydown', cancelPlacement, true);
    win?.addEventListener('blur', close);
    win?.addEventListener('resize', close);
    return (): void => {
      win?.removeEventListener('keydown', cancelPlacement, true);
      win?.removeEventListener('blur', close);
      win?.removeEventListener('resize', close);
    };
  }, [surface, close]);

  const move = (next: Pick<Target, 'id' | 'edge'>): void => {
    close();
    callbacks.onMoveGroup?.(groupId, next.id, next.edge);
  };

  const placeWithButtons = (element: HTMLElement): void => {
    dragged.current = false;
    setSurface(measure(element, groupId, projectEdgeDrop));
  };

  const locate = (
    grid: Surface,
    x: number,
    y: number,
  ): SnapPoint | undefined => {
    const next = destination(
      grid,
      groupId,
      x,
      y,
      pointer.current?.snap?.target,
    );
    return snapTarget(pointer.current?.snap, next, x, y);
  };

  const gesture = {
    onPointerMove: (event: PointerEvent<HTMLElement>): void => {
      const start = pointer.current;
      if (!start || event.pointerId !== start.id) return;
      const { clientX: x, clientY: y } = event;
      if (!start.grid) {
        if (Math.hypot(x - start.x, y - start.y) < 5) return;
        const grid = measure(event.currentTarget, groupId, projectEdgeDrop);
        if (!grid || grid.regions.length < 2) {
          pointer.current = null;
          return;
        }
        start.grid = grid;
        dragged.current = true;
        setDragging(true);
        setSurface(grid);
      }
      start.x = x;
      start.y = y;
      positionChip(chip.current);
      const previous = start.snap;
      start.snap = locate(start.grid, x, y);
      if (start.snap?.target !== previous?.target) {
        setPreview(start.snap?.target ?? null);
        if (start.snap) onAlign?.();
      }
    },
    onPointerUp: (event: PointerEvent<HTMLElement>): void => {
      const start = pointer.current;
      if (!start || event.pointerId !== start.id) return;
      if (!start.grid) {
        pointer.current = null;
        return;
      }
      const next = locate(start.grid, event.clientX, event.clientY)?.target;
      if (next) move(next);
      else close();
    },
    onPointerCancel: (event: PointerEvent<HTMLElement>): void => {
      if (pointer.current?.id === event.pointerId) close();
    },
    onLostPointerCapture: (event: PointerEvent<HTMLElement>): void => {
      if (pointer.current?.id === event.pointerId) close();
    },
  };

  return (
    <>
      <div
        ref={title}
        className="canopy-panel-group-title focus-ring-inset"
        data-testid={`panel-group-title-${groupId}`}
        data-fill-tabs={fill ? '' : undefined}
        data-panel-movable={canDragGroup ? '' : undefined}
        data-panel-pop-out={canPopOut ? '' : undefined}
        role={enabled ? 'group' : undefined}
        tabIndex={enabled ? 0 : undefined}
        aria-label={enabled ? 'Arrange panels' : undefined}
        onContextMenu={(event) => {
          if (
            !enabled ||
            event.defaultPrevented ||
            dragOrigin(event.currentTarget, event.target) !==
              event.currentTarget
          )
            return;
          event.preventDefault();
          placeWithButtons(event.currentTarget);
        }}
        onKeyDown={(event) => {
          if (
            !enabled ||
            event.target !== event.currentTarget ||
            (event.key !== 'Enter' && event.key !== ' ')
          )
            return;
          event.preventDefault();
          placeWithButtons(event.currentTarget);
        }}
        onPointerDown={(event) => {
          if (
            !canDragGroup ||
            pointer.current ||
            !event.isPrimary ||
            event.button !== 0 ||
            event.ctrlKey ||
            event.defaultPrevented
          )
            return;
          dragged.current = false;
          const origin = dragOrigin(
            event.currentTarget,
            event.target,
            event.shiftKey,
          );
          if (!origin) return;
          // Suppress the native single-tab drag for this gesture only.
          if (event.shiftKey && origin.draggable) event.preventDefault();
          pointer.current = {
            id: event.pointerId,
            origin,
            x: event.clientX,
            y: event.clientY,
          };
          // Keep the click on the tab until the pointer crosses the threshold.
          origin.setPointerCapture(event.pointerId);
        }}
        {...gesture}
        onClickCapture={(event) => {
          if (
            dragged.current &&
            event.detail !== 0 &&
            dragOrigin(event.currentTarget, event.target, true)
          ) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
      >
        {children}
      </div>
      {surface &&
        createPortal(
          <div
            ref={overlay}
            className="canopy-panel-placement electron-no-drag"
            data-testid="panel-placement"
            data-dragging={dragging}
            role="group"
            aria-label="Arrange panels"
            onClick={(event) => {
              if (event.target === event.currentTarget) close();
            }}
          >
            {dragging && activeTab && (
              <div
                ref={positionChip}
                aria-hidden="true"
                className="canopy-panel-tab-drag-chip"
                data-tab-style="fill"
                data-tabs={Math.min(3, tabs.length)}
                style={{ maxWidth: Math.max(0, surface.bounds.width - 16) }}
              >
                <span className="canopy-panel-tab-main">
                  {leading && (
                    <span className="canopy-panel-tab-icon">{leading}</span>
                  )}
                  <span className="canopy-panel-tab-label">
                    <span
                      className={`canopy-panel-tab-title${isTabTitlePrivate?.(activeTab) ? ' ' + REPLAY_MASK_CLASS : ''}`}
                    >
                      {getTabTitle?.(activeTab) ?? activeTab.title}
                    </span>
                  </span>
                </span>
              </div>
            )}
            {placing &&
              surface.regions.map(
                ({ id, rect, label, canPopOut: popOut }, index) => {
                  const titleId = `${placementId}-target-${index}`;
                  const source = id === groupId;
                  return (
                    <div
                      key={id}
                      className="canopy-panel-placement-region"
                      data-source={source}
                      style={{
                        top: rect.top - surface.bounds.top,
                        left: rect.left - surface.bounds.left,
                        width: rect.width,
                        height: rect.height,
                      }}
                    >
                      <div
                        className="canopy-panel-placement-targets"
                        role="group"
                        aria-labelledby={titleId}
                      >
                        <span
                          className={`sr-only ${REPLAY_MASK_CLASS}`}
                          id={titleId}
                        >
                          {label}
                        </span>
                        {directions.map((direction) => {
                          const edge = dropDirectionToDropEdge(direction);
                          if (
                            !source &&
                            edge !== 'center' &&
                            !surface.project(id, edge)
                          )
                            return null;
                          const instruction = source
                            ? `Split ${direction}`
                            : `Move to ${edge}`;
                          const action = source
                            ? instruction
                            : `${instruction} of ${label}`;
                          const instructionId = `${titleId}-${direction}`;
                          return (
                            <div
                              key={direction}
                              style={{ gridArea: direction }}
                            >
                              <Tooltip label={action} replayBlock>
                                <Button
                                  size="compact"
                                  iconOnly
                                  aria-label={instruction}
                                  aria-labelledby={
                                    source
                                      ? undefined
                                      : `${instructionId} ${titleId}`
                                  }
                                  data-testid={
                                    source
                                      ? `panel-group-split-${id}-${direction}`
                                      : `panel-group-dock-${id}-${edge}`
                                  }
                                  onClick={() => {
                                    if (source) {
                                      close();
                                      callbacks.onSplitGroup(id, direction);
                                    } else move({ id, edge });
                                  }}
                                >
                                  {!source && (
                                    <span
                                      className="sr-only"
                                      id={instructionId}
                                    >
                                      {instruction} of
                                    </span>
                                  )}
                                  <PanelSplitDirectionIcon
                                    direction={direction}
                                  />
                                </Button>
                              </Tooltip>
                            </div>
                          );
                        })}
                        <div style={{ gridArea: 'center' }}>
                          {source ? (
                            popOut && callbacks.onPopOutGroup ? (
                              <Button
                                size="compact"
                                disabled={!hasMultipleGroups}
                                data-testid={`panel-group-pop-out-${id}`}
                                onClick={() => {
                                  close();
                                  callbacks.onPopOutGroup?.(id);
                                }}
                              >
                                New window
                              </Button>
                            ) : (
                              <span className="canopy-panel-placement-hint">
                                Split
                              </span>
                            )
                          ) : (
                            <Button
                              size="compact"
                              aria-labelledby={`${titleId}-swap ${titleId}`}
                              onClick={() => move({ id, edge: 'center' })}
                            >
                              <span id={`${titleId}-swap`}>
                                Swap<span className="sr-only"> with</span>
                              </span>
                            </Button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                },
              )}
            {preview && (
              <PanelDropPreview
                box={preview.box}
                edge={preview.edge}
                testId="panel-placement-preview"
              />
            )}
            {placing && (
              <div className="canopy-panel-placement-actions">
                <Button size="sm" variant="ghost" onClick={close}>
                  Cancel
                </Button>
              </div>
            )}
          </div>,
          surface.host,
        )}
    </>
  );
}
