export const ANCHORED_POPOVER_PADDING = 8;

export interface PopoverBoundary {
  left: number;
  right: number;
}

export function computePopoverViewportShift(rect: {
  left: number;
  right: number;
  boundary: PopoverBoundary;
  padding?: number;
}): number {
  const padding = rect.padding ?? ANCHORED_POPOVER_PADDING;
  if (rect.boundary.right <= rect.boundary.left) return 0;
  const minLeft = rect.boundary.left + padding;
  const maxRight = rect.boundary.right - padding;
  if (rect.left < minLeft) return minLeft - rect.left;
  if (rect.right > maxRight) return maxRight - rect.right;
  return 0;
}

export function findPopoverBoundary(element: HTMLElement): PopoverBoundary {
  const view = element.ownerDocument.defaultView;
  const viewportRight = view?.innerWidth ?? 0;
  let boundary: PopoverBoundary = { left: 0, right: viewportRight };

  for (
    let ancestor = element.parentElement;
    ancestor !== null && ancestor !== element.ownerDocument.documentElement;
    ancestor = ancestor.parentElement
  ) {
    const overflowX = view?.getComputedStyle(ancestor).overflowX;
    if (
      overflowX !== 'hidden' &&
      overflowX !== 'clip' &&
      overflowX !== 'auto' &&
      overflowX !== 'scroll' &&
      overflowX !== 'overlay'
    ) {
      continue;
    }
    const rect = ancestor.getBoundingClientRect();
    if (rect.right <= rect.left) continue;
    boundary = {
      left: Math.max(boundary.left, rect.left),
      right: Math.min(boundary.right, rect.right),
    };
  }

  return boundary;
}
