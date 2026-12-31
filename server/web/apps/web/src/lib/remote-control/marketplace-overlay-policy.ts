import type { CanopyClient } from '@canopy/app-core';

interface MarketplaceReceiptLeg {
  readonly deviceId: string | null;
  readonly connection: string;
  readonly client: CanopyClient | null;
}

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

export function replaceReconciledMarketplaceOverlay<Overlay>(
  current: Overlay,
  reconciled: Overlay,
  expected: Overlay,
): Overlay {
  return current === expected ? reconciled : current;
}
