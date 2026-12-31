'use client';

import { memo, type JSX } from 'react';
import { CHAT_META_TEXT_CLASS } from '../../primitives/control-button-shared';

interface BotSilentTurnNoteProps {
  input: 'person' | 'background';
}

export const BotSilentTurnNote = memo(function BotSilentTurnNote({
  input,
}: BotSilentTurnNoteProps): JSX.Element {
  return (
    <div className="px-3">
      <span
        data-testid="bot-silent-turn-note"
        data-silent-input={input}
        className={CHAT_META_TEXT_CLASS}
      >
        {input === 'person' ? 'No reply' : 'Handled quietly'}
      </span>
    </div>
  );
});
