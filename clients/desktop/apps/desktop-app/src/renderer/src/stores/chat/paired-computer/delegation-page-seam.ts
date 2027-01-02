import type { TranscriptReadClient } from '@canopy/app-core';

let reads: TranscriptReadClient | null = null;

export function setPairedDelegationPageReads(
  next: TranscriptReadClient | null,
): void {
  reads = next;
}

export function pairedDelegationPageReads(): TranscriptReadClient | null {
  return reads;
}
