'use client';

import { marketingConversions } from '@/hosted/registry.client';

/**
 * Marketing conversion for a stable desktop-installer control. Attribution is
 * recorded server-side by the `/download/started` tracker hop, so this is the
 * only client-side report, and the confirmation document publishes it. Mobile
 * store and internal-release links never call it. Marketing must never block
 * the navigation, even if its helper regresses.
 */
export function reportDownloadConversion(): void {
  try {
    marketingConversions.trackDownloadAcrossNavigation();
  } catch {
    // Best-effort by design.
  }
}

/**
 * Marketing conversion for a desktop-installer link that downloads in place:
 * `/api/download/track` records the download and answers with the file, so
 * the page stays open and there is no confirmation document to publish it.
 * The conversion is pushed here, in this document, on every click. Never
 * blocks the download.
 */
export function reportInPlaceDownloadConversion(): void {
  try {
    marketingConversions.trackDownloadInPlace();
  } catch {
    // Best-effort by design.
  }
}
