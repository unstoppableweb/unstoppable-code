import type { JSX } from 'react';
import { VoiceModeIcon } from '../../icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { TRANSCRIPT_PROSE_CLASS } from '../transcript-prose';
import { UserBubble } from '../UserBubble';

export interface ChatVoiceTurnProps {
  readonly speaker: 'user' | 'agent';
  readonly text: string;
}

export function ChatVoiceTurn({
  speaker,
  text,
}: ChatVoiceTurnProps): JSX.Element {
  if (speaker === 'user')
    return (
      <div className="pt-6">
        <UserBubble copyText={text} dataTestId="chat-voice-turn-user">
          <p
            className={`${REPLAY_BLOCK_CLASS} ${TRANSCRIPT_PROSE_CLASS} whitespace-pre-wrap`}
          >
            {text}
          </p>
        </UserBubble>
      </div>
    );
  return (
    <div
      className="flex items-start gap-3 px-3 pt-3"
      data-testid="chat-voice-turn-agent"
    >
      <span className="flex h-6 shrink-0 items-center fg-tertiary">
        <VoiceModeIcon size="sm" title="Voice agent" />
      </span>
      <p
        className={`${REPLAY_BLOCK_CLASS} ${TRANSCRIPT_PROSE_CLASS} canopy-transcript-body min-w-0 text-pretty`}
      >
        {text}
      </p>
    </div>
  );
}
