'use client';

import { useCallback, type JSX } from 'react';
import type { VoiceChatTarget } from '@canopy/protocol/canopy-core';
import { ChatReadAloudAction } from '@canopy/ui-shared/components';
import { stripOpaqueAgentCitationMarkers } from '@canopy/ui-shared/lib';
import {
  useReadAloudMemberKey,
  useReadAloudTurnState,
  useVoiceFeatures,
} from './use-voice-features';

/**
 * The speaker button in a finished reply's action row (CAN-8467). It reads
 * the turn's final reply aloud in the chosen voice, a sentence at a time,
 * and the same button stops it. Only one reply plays at a time. Renders
 * nothing where voice features are unavailable or off, or when the reply
 * has no text.
 */
export function TurnReadAloudAction({
  readKey,
  memberKeys,
  text,
  chat,
}: {
  /** Identifies the reply, unique across chats (its turn's user message id). */
  readonly readKey: string;
  /**
   * Other keys of the same reading (a run of messages): while one of them
   * plays, this button shows and stops it, so the control survives the run
   * growing at either end.
   */
  readonly memberKeys?: readonly string[];
  /**
   * The reply's Markdown, as its Copy button copies it, or several messages'
   * Markdown, each sanitized and read as it would be on its own.
   */
  readonly text: string | readonly string[];
  /** The reply's chat, whose work owner pays for a paid voice. */
  readonly chat?: VoiceChatTarget;
}): JSX.Element | null {
  const voice = useVoiceFeatures();
  const key = useReadAloudMemberKey(voice, memberKeys ?? [], readKey);
  const state = useReadAloudTurnState(voice, key);
  const onToggle = useCallback((): void => {
    // Sanitizing and parsing wait for the click, one message at a time.
    voice?.readAloud.toggle(
      key,
      typeof text === 'string'
        ? stripOpaqueAgentCitationMarkers(text)
        : text.map(stripOpaqueAgentCitationMarkers),
      chat ? { chat } : undefined,
    );
  }, [voice, key, text, chat]);
  const empty =
    typeof text === 'string'
      ? text.trim() === ''
      : text.every((part) => part.trim() === '');
  if (voice === null || empty) return null;
  return (
    <ChatReadAloudAction
      state={state}
      onToggle={onToggle}
      dataTestId="turn-read-aloud"
    />
  );
}
