import type { TranscriptReadSource } from '@canopy/app-core';

export function pairedDelegateCardSource(
  paired: TranscriptReadSource | null,
  served: boolean,
  transcriptStore: string | undefined,
): TranscriptReadSource | null {
  const streamBacked =
    transcriptStore !== undefined && transcriptStore !== 'chat-log-v1';
  return served && streamBacked ? paired : null;
}
