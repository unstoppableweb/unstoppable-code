import type { JSX } from 'react';
import { VoiceModeIcon } from '../../icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { TRANSCRIPT_PROSE_CLASS } from '../transcript-prose';
import { UserBubble } from '../UserBubble';

export interface ChatVoiceTurnProps {
  /** `user`: what the person said. `agent`: the voice agent's reply. */
  readonly speaker: 'user' | 'agent';
  readonly text: string;
}

/**
 * One saved voice mode turn (CAN-8468), pure display. The person's turn is
 * their ordinary message bubble. The voice agent's reply carries the voice
 * glyph, so it reads apart from the chat's own agent, which real work goes
 * to.
 *
 * Both take the transcript's prose type, and they space themselves the way a
 * typed exchange reads: a turn's 8px gap plus room above each thing the
 * person said (a new exchange) and a little above each reply.
 */
export function ChatVoiceTurn({
  speaker,
  text,
}: ChatVoiceTurnProps): JSX.Element {
  if (speaker === 'user')
    return (
      <div className="pt-6">
        <UserBubble copyText={text} dataTestId="chat-voice-turn-user">
          <p
            className={`${REPLAY_BLOCK_CLASS} ${TRANSCRIPT_PROSE_CLASS} whitespace-pre-wrap text-pretty`}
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
        className={`${REPLAY_BLOCK_CLASS} ${TRANSCRIPT_PROSE_CLASS} min-w-0 text-pretty`}
      >
        {text}
      </p>
    </div>
  );
}
