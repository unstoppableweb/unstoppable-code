import type { CanopyClient } from '@canopy/app-core';

interface MarketplaceReceiptLeg {
  readonly deviceId: string | null;
  readonly connection: string;
  readonly client: CanopyClient | null;
}

/** Only the identical, still-live leg may record a receipt. */
export function marketplaceReceiptDeviceId(
  current: MarketplaceReceiptLeg | null,
  submitted: MarketplaceReceiptLeg,
): string | null {
  return current === submitted &&
    submitted.connection === 'live' &&
    submitted.client !== null
    ? submitted.deviceId
    : null;
}

/** Do not replace a snapshot another receipt has changed. */
export function replaceReconciledMarketplaceOverlay<Overlay>(
  current: Overlay,
  reconciled: Overlay,
  expected: Overlay,
): Overlay {
  return current === expected ? reconciled : current;
}
