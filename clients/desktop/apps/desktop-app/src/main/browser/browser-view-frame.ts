import { View } from 'electron';
import type { Rectangle, WebContentsView } from 'electron';
import type { BrowserCornerRadii } from '@canopy/desktop-shared/types';

export interface BrowserViewFrame {
  readonly frame: View;
  readonly clip: View;
}

export interface BrowserViewFrameLayout {
  frame: Rectangle;
  clip: Rectangle;
  page: Rectangle;
  radius: number;
}

export const SQUARE_CORNERS: BrowserCornerRadii = {
  topLeft: 0,
  topRight: 0,
  bottomRight: 0,
  bottomLeft: 0,
};

function cornerRadius(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function layoutBrowserViewFrame(
  bounds: Rectangle,
  radii: BrowserCornerRadii,
): BrowserViewFrameLayout {
  const topLeft = cornerRadius(radii.topLeft);
  const topRight = cornerRadius(radii.topRight);
  const bottomRight = cornerRadius(radii.bottomRight);
  const bottomLeft = cornerRadius(radii.bottomLeft);
  const radius = Math.max(
    1,
    Math.round(Math.max(topLeft, topRight, bottomRight, bottomLeft)),
  );
  const reach = (first: number, second: number): number =>
    first === 0 && second === 0 ? radius : 0;
  const top = reach(topLeft, topRight);
  const right = reach(topRight, bottomRight);
  const bottom = reach(bottomRight, bottomLeft);
  const left = reach(bottomLeft, topLeft);
  return {
    frame: { ...bounds },
    clip: {
      x: -left || 0,
      y: -top || 0,
      width: bounds.width + left + right,
      height: bounds.height + top + bottom,
    },
    page: { x: left, y: top, width: bounds.width, height: bounds.height },
    radius,
  };
}

export function createBrowserViewFrame(
  page: WebContentsView,
): BrowserViewFrame {
  const frame = new View();
  const clip = new View();
  clip.setBounds(
    { x: 0, y: 0, width: 0, height: 0 },
    {
      animate: { duration: 0 },
    },
  );
  clip.addChildView(page);
  frame.addChildView(clip);
  return { frame, clip };
}

const appliedLayouts = new WeakMap<BrowserViewFrame, string>();

export function applyBrowserViewFrameLayout(
  views: BrowserViewFrame,
  page: WebContentsView,
  layout: BrowserViewFrameLayout,
): void {
  const key = JSON.stringify(layout);
  if (appliedLayouts.get(views) === key) return;
  appliedLayouts.set(views, key);
  views.frame.setBounds(layout.frame);
  views.clip.setBounds(layout.clip);
  page.setBounds(layout.page);
  views.clip.setBorderRadius(layout.radius);
}
