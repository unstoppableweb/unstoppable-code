import type { DecodedBoxModel } from './cdp-decode';

const AXIS_ALIGNED_TOLERANCE = 0.5;

export function isAxisAlignedQuad(quad: number[]): boolean {
  const [x1, y1, x2, y2, x3, y3, x4, y4] = quad;
  if (
    x1 === undefined ||
    y1 === undefined ||
    x2 === undefined ||
    y2 === undefined ||
    x3 === undefined ||
    y3 === undefined ||
    x4 === undefined ||
    y4 === undefined
  ) {
    return false;
  }
  const near = (first: number, second: number): boolean =>
    Math.abs(first - second) <= AXIS_ALIGNED_TOLERANCE;
  return (
    near(y1, y2) &&
    near(x2, x3) &&
    near(y3, y4) &&
    near(x4, x1) &&
    x2 - x1 > AXIS_ALIGNED_TOLERANCE &&
    y4 - y1 > AXIS_ALIGNED_TOLERANCE
  );
}

export interface FrameMapping {
  originX: number;
  originY: number;
  scaleX: number;
  scaleY: number;
  width: number;
  height: number;
}

export function frameMappingOf(
  box: DecodedBoxModel,
): FrameMapping | 'transformed' | undefined {
  const content = box.content;
  if (!content) return undefined;
  if (!isAxisAlignedQuad(box.border) || !isAxisAlignedQuad(content)) {
    return 'transformed';
  }
  const borderWidth = (box.border[2] ?? 0) - (box.border[0] ?? 0);
  const borderHeight = (box.border[7] ?? 0) - (box.border[1] ?? 0);
  const scaleX = box.width > 0 ? borderWidth / box.width : 1;
  const scaleY = box.height > 0 ? borderHeight / box.height : 1;
  const originX = content[0] ?? 0;
  const originY = content[1] ?? 0;
  return {
    originX,
    originY,
    scaleX,
    scaleY,
    width: (content[2] ?? originX) - originX,
    height: (content[7] ?? originY) - originY,
  };
}
