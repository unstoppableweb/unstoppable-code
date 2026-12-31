'use client';

import { marketingConversions } from '@/hosted/registry.client';

export function reportDownloadConversion(): void {
  try {
    marketingConversions.trackDownloadAcrossNavigation();
  } catch {}
}

export function reportInPlaceDownloadConversion(): void {
  try {
    marketingConversions.trackDownloadInPlace();
  } catch {}
}
