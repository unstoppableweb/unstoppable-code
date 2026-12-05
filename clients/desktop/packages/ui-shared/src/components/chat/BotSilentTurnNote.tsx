'use client';

import { memo, type JSX } from 'react';
import { CHAT_META_TEXT_CLASS } from '../../primitives/control-button-shared';

interface BotSilentTurnNoteProps {
  /**
   * What started the silent turn. A person's own message gets "No reply", so
   * the person knows the Bot heard them (D17); background input such as a
   * watcher update was handled without a reply.
   */
  input: 'person' | 'background';
}

/**
 * The quiet line shown in place of a Bot's `[SILENCE]` reply (BOTS-05). The
 * raw token is never shown; the transcript keeps it as sent.
 */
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
