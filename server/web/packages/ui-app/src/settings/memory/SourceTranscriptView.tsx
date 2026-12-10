'use client';

import type { JSX } from 'react';
import { Markdown } from '@canopy/ui-shared/components/Markdown';
import type { ExplorerSourceTranscript } from '@canopy/protocol/settings/organization-memory';
import type { MemoryTranscriptMessageProps } from './memory-settings-slots';
import {
  SourceTranscriptPanel,
  TranscriptMessageFrame,
} from './source-transcript-panel';

/** The slot-less transcript message: its text as Markdown. */
export function MarkdownTranscriptMessage({
  message,
}: MemoryTranscriptMessageProps): JSX.Element {
  return (
    <TranscriptMessageFrame role={message.role}>
      <Markdown>{message.content}</Markdown>
    </TranscriptMessageFrame>
  );
}

export function SourceTranscriptView({
  transcript,
}: {
  readonly transcript: ExplorerSourceTranscript;
}): JSX.Element {
  return (
    <SourceTranscriptPanel
      transcript={transcript}
      fallbackMessage={MarkdownTranscriptMessage}
    />
  );
}
