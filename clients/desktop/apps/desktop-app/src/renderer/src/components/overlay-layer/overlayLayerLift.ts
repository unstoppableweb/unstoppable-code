import { isOverlayLayerSlot } from '@canopy/desktop-shared/lib/overlay-layer';
import { OVERLAY_LAYER_UNLIFTABLE_ATTRIBUTE } from '@/lib/browserNativeOverlay';
import { isOverlayLayerAvailable } from '@/lib/overlayLayer';

/** Names the slot on an `OverlayLayerSlot`'s placeholder. */
export const OVERLAY_LAYER_SLOT_ATTRIBUTE = 'data-overlay-layer-slot';

/**
 * Whether `element` sits in an `OverlayLayerSlot` whose layer lifts it over
 * native pages. Such a slot's content (a toast) is drawn in this document
 * only until its controller moves it into the layer on the next frame, so
 * it never covers a native page: the docked Bot page must not hide for it,
 * which would take keyboard focus from its composer. Once the controller
 * could not open a layer it marks the slot unliftable, and the content
 * covers the page as any overlay does.
 */
export function liftsOverNativePages(element: Element): boolean {
  const placeholder = element.closest(`[${OVERLAY_LAYER_SLOT_ATTRIBUTE}]`);
  const slot = placeholder?.getAttribute(OVERLAY_LAYER_SLOT_ATTRIBUTE);
  return (
    isOverlayLayerSlot(slot) &&
    placeholder?.getAttribute(OVERLAY_LAYER_UNLIFTABLE_ATTRIBUTE) !== 'true' &&
    isOverlayLayerAvailable(slot)
  );
}
