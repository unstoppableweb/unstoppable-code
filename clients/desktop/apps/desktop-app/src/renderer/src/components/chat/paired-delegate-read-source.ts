import type { TranscriptReadSource } from '@canopy/app-core';

/**
 * Where a paired chat's delegate card reads its child pages (CAN-9185): that
 * computer's source, where it serves delegate transcript reads, and only for
 * a stream-backed card (`isStreamBackedDelegation`'s rule). A logged card
 * (`chat-log-v1`) has no child pages there, so it reads none and keeps the
 * "on the other computer" notice.
 */
export function pairedDelegateCardSource(
  paired: TranscriptReadSource | null,
  served: boolean,
  transcriptStore: string | undefined,
): TranscriptReadSource | null {
  const streamBacked =
    transcriptStore !== undefined && transcriptStore !== 'chat-log-v1';
  return served && streamBacked ? paired : null;
}
