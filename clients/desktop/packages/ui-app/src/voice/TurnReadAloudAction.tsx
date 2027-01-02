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

export function TurnReadAloudAction({
  readKey,
  memberKeys,
  text,
  chat,
}: {
  readonly readKey: string;
  readonly memberKeys?: readonly string[];
  readonly text: string | readonly string[];
  readonly chat?: VoiceChatTarget;
}): JSX.Element | null {
  const voice = useVoiceFeatures();
  const key = useReadAloudMemberKey(voice, memberKeys ?? [], readKey);
  const state = useReadAloudTurnState(voice, key);
  const onToggle = useCallback((): void => {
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
