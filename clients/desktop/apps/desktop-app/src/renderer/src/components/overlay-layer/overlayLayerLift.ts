import { isOverlayLayerSlot } from '@canopy/desktop-shared/lib/overlay-layer';
import { OVERLAY_LAYER_UNLIFTABLE_ATTRIBUTE } from '@/lib/browserNativeOverlay';
import { isOverlayLayerAvailable } from '@/lib/overlayLayer';

export const OVERLAY_LAYER_SLOT_ATTRIBUTE = 'data-overlay-layer-slot';

export function liftsOverNativePages(element: Element): boolean {
  const placeholder = element.closest(`[${OVERLAY_LAYER_SLOT_ATTRIBUTE}]`);
  const slot = placeholder?.getAttribute(OVERLAY_LAYER_SLOT_ATTRIBUTE);
  return (
    isOverlayLayerSlot(slot) &&
    placeholder?.getAttribute(OVERLAY_LAYER_UNLIFTABLE_ATTRIBUTE) !== 'true' &&
    isOverlayLayerAvailable(slot)
  );
}
