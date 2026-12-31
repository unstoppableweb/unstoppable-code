'use client';

import type { JSX } from 'react';
import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import {
  DelayedLoadingPlaceholder,
  Skeleton,
} from '@canopy/ui-shared/components';
import {
  TranscriptReadingColumn,
  TranscriptTurnSection,
} from '@canopy/ui-shared/components/chat';
import { ChatMessageView } from './ChatMessageView';

const SAMPLE_CHAT_ID = 'chat-transcript-skeleton';

function sample(
  messageId: string,
  role: 'user' | 'assistant',
  text: string,
): RemoteControlChatMessage {
  return {
    messageId,
    chatId: SAMPLE_CHAT_ID,
    role,
    status: 'complete',
    text,
    createdAtMs: 0,
  };
}

/** Two short turns: a one-line request and a reply of a few lines. */
const SAMPLE_TURNS: readonly (readonly RemoteControlChatMessage[])[] = [
  [
    sample('sample-user-1', 'user', 'Add a retry to the upload step.'),
    sample(
      'sample-reply-1',
      'assistant',
      'The upload step now retries up to three times with a short wait between tries, and the tests cover a failed first attempt.',
    ),
  ],
  [
    sample('sample-user-2', 'user', 'Run the tests again.'),
    sample('sample-reply-2', 'assistant', 'All 42 tests passed.'),
  ],
];

/**
 * A chat transcript that has not arrived yet: the real message rows,
 * rendered from plain samples inside the measured `Skeleton`, in the
 * transcript's own reading column, so the bars sit where the messages will.
 * Held back for the shared loading delay so a fast load never flashes it;
 * `slowNote` says what is still coming once the load runs long.
 *
 * It is a `ChatPanel` `emptyState`, which sits in the empty transcript's
 * centered slot. That slot pads `p-6`; the transcript it stands in for pads
 * `p-3`, so `-mx-3` steps the skeleton back out to the transcript's inset,
 * and it reads left to right, as the messages will. Change both together.
 */
export function ChatTranscriptSkeleton({
  slowNote,
}: {
  readonly slowNote?: string;
}): JSX.Element {
  return (
    <DelayedLoadingPlaceholder
      {...(slowNote === undefined ? {} : { slowNote })}
      className="-mx-3 self-stretch text-left"
    >
      <Skeleton
        loading
        label="Loading conversation"
        testId="chat-transcript-skeleton"
      >
        <TranscriptReadingColumn>
          {SAMPLE_TURNS.map((turn) => (
            <TranscriptTurnSection key={turn[0]?.messageId}>
              {turn.map((message) => (
                <ChatMessageView key={message.messageId} message={message} />
              ))}
            </TranscriptTurnSection>
          ))}
        </TranscriptReadingColumn>
      </Skeleton>
    </DelayedLoadingPlaceholder>
  );
}
