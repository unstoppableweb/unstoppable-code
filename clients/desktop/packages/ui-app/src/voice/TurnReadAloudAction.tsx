'use client';

import { useCallback, type JSX } from 'react';
import { ChatReadAloudAction } from '@canopy/ui-shared/components';
import { stripOpaqueAgentCitationMarkers } from '@canopy/ui-shared/lib';
import { useReadAloudTurnState, useVoiceFeatures } from './use-voice-features';

/**
 * The speaker button in a finished reply's action row (CAN-8467). It reads
 * the turn's final reply aloud in the chosen voice, a sentence at a time,
 * and the same button stops it. Only one reply plays at a time. Renders
 * nothing where voice features are unavailable or off, or when the reply
 * has no text.
 */
export function TurnReadAloudAction({
  readKey,
  text,
}: {
  /** Identifies the reply, unique across chats (its turn's user message id). */
  readonly readKey: string;
  /** The reply's Markdown, as its Copy button copies it. */
  readonly text: string;
}): JSX.Element | null {
  const voice = useVoiceFeatures();
  const state = useReadAloudTurnState(voice, readKey);
  const onToggle = useCallback((): void => {
    voice?.readAloud.toggle(readKey, stripOpaqueAgentCitationMarkers(text));
  }, [voice, readKey, text]);
  if (voice === null || text.trim() === '') return null;
  return (
    <ChatReadAloudAction
      state={state}
      onToggle={onToggle}
      dataTestId="turn-read-aloud"
    />
  );
}
