import type { OverlayLayerSlot } from '../types/overlay-layer';

export const OVERLAY_LAYER_FRAME_PREFIX = 'canopy-overlay-layer:';

export const OVERLAY_LAYER_SLOTS: readonly OverlayLayerSlot[] = [
  'notifications',
  'above-browser',
];

export function isOverlayLayerSlot(value: unknown): value is OverlayLayerSlot {
  return OVERLAY_LAYER_SLOTS.some((slot) => slot === value);
}

export function overlayLayerFrameName(
  slot: OverlayLayerSlot,
  nonce: string,
): string {
  return `${OVERLAY_LAYER_FRAME_PREFIX}${slot}:${nonce}`;
}

export function parseOverlayLayerFrameName(
  frameName: string,
): OverlayLayerSlot | null {
  if (!frameName.startsWith(OVERLAY_LAYER_FRAME_PREFIX)) return null;
  const [slot, nonce, ...rest] = frameName
    .slice(OVERLAY_LAYER_FRAME_PREFIX.length)
    .split(':');
  if (rest.length > 0 || !nonce) return null;
  return isOverlayLayerSlot(slot) ? slot : null;
}
