import type { TranscriptReadClient } from '@canopy/app-core';

/**
 * A paired chat's delegated agents' child transcripts (CAN-9185) pass from
 * the paired backend to the window's transcript reads through this seam
 * rather than an import, as its workflow runs do.
 */
let reads: TranscriptReadClient | null = null;

export function setPairedDelegationPageReads(
  next: TranscriptReadClient | null,
): void {
  reads = next;
}

export function pairedDelegationPageReads(): TranscriptReadClient | null {
  return reads;
}
