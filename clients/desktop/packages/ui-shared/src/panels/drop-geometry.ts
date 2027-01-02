/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *
 *  Adapted from VS Code OSS src/vs/workbench/browser/parts/editor/editorDropTarget.ts
 *  (commit c4632cac, 2026-06-30): the DropOverlay.positionOverlay and
 *  doPositionOverlay geometry only, no DOM.
 *--------------------------------------------------------------------------------------------*/

import type { PanelRootDropEdge } from './registry-types';

export type DropDirection = 'up' | 'down' | 'left' | 'right' | 'center';

export const EDGE_THRESHOLD_FACTOR = 0.1;

export const GROUP_PREFERRED_AXIS_EDGE_THRESHOLD_FACTOR = 0.3;

export const SPLIT_THRESHOLD_DIVISOR = 3;

export interface DropTargetBounds {
  readonly width: number;
  readonly height: number;
}

export interface DropTargetPointer {
  readonly x: number;
  readonly y: number;
}

export interface ComputeDropTargetOptions {
  readonly isDraggingGroup?: boolean;
  readonly enableSplitting?: boolean;
  readonly preferSplitVertically?: boolean;
}

export interface DropOverlayBox {
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
}

export interface DropTargetResult {
  readonly direction: DropDirection;
  readonly overlayBox: DropOverlayBox;
}

const OVERLAY_BOXES: Readonly<Record<DropDirection, DropOverlayBox>> = {
  up: { top: 0, left: 0, width: 1, height: 0.5 },
  down: { top: 0.5, left: 0, width: 1, height: 0.5 },
  left: { top: 0, left: 0, width: 0.5, height: 1 },
  right: { top: 0, left: 0.5, width: 0.5, height: 1 },
  center: { top: 0, left: 0, width: 1, height: 1 },
};

export function computeDropTarget(
  bounds: DropTargetBounds,
  pointer: DropTargetPointer,
  options?: ComputeDropTargetOptions,
): DropTargetResult {
  const isDraggingGroup = options?.isDraggingGroup ?? false;
  const enableSplitting = options?.enableSplitting ?? true;
  const preferSplitVertically = options?.preferSplitVertically ?? true;

  const editorControlWidth = bounds.width;
  const editorControlHeight = bounds.height;
  const mousePosX = pointer.x;
  const mousePosY = pointer.y;

  let edgeWidthThresholdFactor: number;
  let edgeHeightThresholdFactor: number;
  if (enableSplitting) {
    if (isDraggingGroup) {
      edgeWidthThresholdFactor = preferSplitVertically
        ? GROUP_PREFERRED_AXIS_EDGE_THRESHOLD_FACTOR
        : EDGE_THRESHOLD_FACTOR;
    } else {
      edgeWidthThresholdFactor = EDGE_THRESHOLD_FACTOR;
    }

    if (isDraggingGroup) {
      edgeHeightThresholdFactor = preferSplitVertically
        ? EDGE_THRESHOLD_FACTOR
        : GROUP_PREFERRED_AXIS_EDGE_THRESHOLD_FACTOR;
    } else {
      edgeHeightThresholdFactor = EDGE_THRESHOLD_FACTOR;
    }
  } else {
    edgeWidthThresholdFactor = 0;
    edgeHeightThresholdFactor = 0;
  }

  const edgeWidthThreshold = editorControlWidth * edgeWidthThresholdFactor;
  const edgeHeightThreshold = editorControlHeight * edgeHeightThresholdFactor;

  const splitWidthThreshold = editorControlWidth / SPLIT_THRESHOLD_DIVISOR;
  const splitHeightThreshold = editorControlHeight / SPLIT_THRESHOLD_DIVISOR;

  let direction: DropDirection;
  if (
    mousePosX > edgeWidthThreshold &&
    mousePosX < editorControlWidth - edgeWidthThreshold &&
    mousePosY > edgeHeightThreshold &&
    mousePosY < editorControlHeight - edgeHeightThreshold
  ) {
    direction = 'center';
  } else {
    if (preferSplitVertically) {
      if (mousePosX < splitWidthThreshold) {
        direction = 'left';
      } else if (mousePosX > splitWidthThreshold * 2) {
        direction = 'right';
      } else if (mousePosY < editorControlHeight / 2) {
        direction = 'up';
      } else {
        direction = 'down';
      }
    } else {
      if (mousePosY < splitHeightThreshold) {
        direction = 'up';
      } else if (mousePosY > splitHeightThreshold * 2) {
        direction = 'down';
      } else if (mousePosX < editorControlWidth / 2) {
        direction = 'left';
      } else {
        direction = 'right';
      }
    }
  }

  return { direction, overlayBox: OVERLAY_BOXES[direction] };
}

type DragKind = 'source' | 'incoming' | 'group';

export interface DropRegion {
  id: string;
  rect: DOMRect;
  body: DOMRect;
}

export function workspaceRegionAt<Region extends DropRegion>(
  regions: readonly Region[],
  bounds: DOMRect,
  x: number,
  y: number,
): Region | null {
  if (
    x < bounds.left ||
    x >= bounds.right ||
    y < bounds.top ||
    y >= bounds.bottom
  )
    return null;
  let closest: Region | null = null;
  let distance = 9;
  for (const region of regions) {
    const { left, right, top, bottom } = region.rect;
    const gap = Math.max(left - x, x - right, top - y, y - bottom, 0);
    if (gap < distance) {
      closest = region;
      distance = gap;
      if (!gap) break;
    }
  }
  return closest && y >= closest.body.top ? closest : null;
}

export function tabSplitEdge(
  { width, height }: DropTargetBounds,
  { x, y }: DropTargetPointer,
  held: PanelRootDropEdge | null,
  kind: DragKind = 'group',
): PanelRootDropEdge | null {
  if (width <= 0 || height <= 0 || x < 0 || x >= width || y >= height || y < 0)
    return null;
  if (kind === 'source' && y < Math.min(held ? 12 : 34, height * 0.14))
    return null;
  const divisor = kind === 'source' ? 4 : SPLIT_THRESHOLD_DIVISOR;
  const sides = width / divisor;
  const ends = height / divisor;
  let nearest: PanelRootDropEdge | null = null;
  let best = kind === 'incoming' ? Infinity : 1;
  function consider(
    edge: PanelRootDropEdge,
    distance: number,
    reach: number,
  ): void {
    const score = (distance - (held === edge ? 7 : 0)) / reach;
    if (score < best) {
      nearest = edge;
      best = score;
    }
  }
  consider('left', x, sides);
  consider('right', width - x, sides);
  consider('top', y, ends);
  consider('bottom', height - y, ends);
  return nearest;
}

export function workspaceSplitTarget(
  body: DOMRect,
  panel: DOMRect,
  grid: DOMRect,
  x: number,
  y: number,
  held: PanelRootDropEdge | null,
  allowRoot: boolean,
  kind: DragKind,
  heldRoot?: boolean,
): { edge: PanelRootDropEdge; root: boolean } | null {
  const edge = tabSplitEdge(
    body,
    {
      x: Math.max(0, Math.min(body.width - 1, x - body.left)),
      y: Math.min(body.height - 1, y - body.top),
    },
    held,
    kind,
  );
  if (!edge) return null;
  const vertical = edge === 'top' || edge === 'bottom';
  const span = vertical ? 'width' : 'height';
  const atBoundary = Math.abs(panel[edge] - grid[edge]) <= 8;
  const axis = vertical ? body.height : body.width;
  const distance = Math.abs((vertical ? y : x) - body[edge]);
  const fraction = edge !== 'top' ? 0.14 : kind === 'source' ? 0.19 : 0.22;
  const reach = Math.min(96, axis * fraction);
  const drift = Math.min(5, axis * 0.02);
  const bias =
    held !== edge || heldRoot === undefined ? 0 : heldRoot ? drift : -drift;
  return {
    edge,
    root:
      allowRoot &&
      atBoundary &&
      panel[span] < grid[span] - 16 &&
      distance < reach + bias,
  };
}
