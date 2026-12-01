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
