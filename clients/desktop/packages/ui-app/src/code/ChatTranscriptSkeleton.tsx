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
