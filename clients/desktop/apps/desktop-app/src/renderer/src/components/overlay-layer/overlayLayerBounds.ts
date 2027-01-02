import type {
  OverlayLayerFollow,
  OverlayLayerRect,
} from '@canopy/desktop-shared/types';
import type { InAppNotificationPlacement } from '@canopy/ui-shared';

const SHADOW_MARGIN = 12;
const SHADOW_DROP = 36;

export function calculateOverlayLayerBounds(
  rect: Pick<DOMRectReadOnly, 'left' | 'right' | 'top' | 'bottom'>,
  placement: InAppNotificationPlacement,
  viewportWidth: number,
  viewportHeight: number,
  expanded: boolean,
  swiping: boolean,
): OverlayLayerRect {
  const width = Math.max(0, Math.ceil(viewportWidth));
  const height = Math.max(0, Math.ceil(viewportHeight));
  const growsRight = placement.endsWith('right');
  const growsDown = placement.startsWith('top');

  const left = growsRight
    ? clamp(Math.floor(rect.left - SHADOW_MARGIN), 0, width)
    : 0;
  const right = growsRight
    ? width
    : clamp(Math.ceil(rect.right + SHADOW_MARGIN), 0, width);

  let top = clamp(Math.floor(rect.top - SHADOW_MARGIN), 0, height);
  let bottom = clamp(Math.ceil(rect.bottom + SHADOW_DROP), 0, height);

  if (expanded && !growsDown) top = 0;
  if (swiping || (expanded && growsDown)) bottom = height;

  return {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

export function overlayLayerEdges(
  placement: InAppNotificationPlacement,
  expanded: boolean,
  swiping: boolean,
): OverlayLayerFollow['edges'] {
  const growsRight = placement.endsWith('right');
  const growsDown = placement.startsWith('top');
  const side = growsRight ? 'end' : 'start';
  return {
    left: side,
    right: side,
    top: growsDown || expanded ? 'start' : 'end',
    bottom: growsDown && !(swiping || expanded) ? 'start' : 'end',
  };
}
