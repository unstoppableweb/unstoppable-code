import { useCallback, useRef } from 'react';
import type { UseVoiceTranscriptionResult } from './useVoiceTranscription';

const DICTATION_TAP_MS = 300;

export function useHoldToDictate(
  voice: UseVoiceTranscriptionResult,
  options: {
    readonly blocked?: boolean;
    readonly interceptStart?: () => boolean;
  } = {},
): {
  onDictationPress: () => void;
  onDictationRelease: (heldMs: number) => void;
} {
  const voiceRef = useRef(voice);
  voiceRef.current = voice;
  const blockedRef = useRef(options.blocked === true);
  blockedRef.current = options.blocked === true;
  const interceptRef = useRef(options.interceptStart);
  interceptRef.current = options.interceptStart;
  const pressRef = useRef<'started' | 'stopped' | null>(null);
  const onDictationPress = useCallback((): void => {
    if (blockedRef.current) return;
    const current = voiceRef.current;
    if (current.state === 'listening' || current.state === 'connecting') {
      pressRef.current = 'stopped';
      void current.stop();
    } else if (interceptRef.current?.() === true) {
      pressRef.current = null;
    } else {
      pressRef.current = 'started';
      void current.start();
    }
  }, []);
  const onDictationRelease = useCallback((heldMs: number): void => {
    if (blockedRef.current) return;
    const press = pressRef.current;
    pressRef.current = null;
    if (press !== 'started' || heldMs < DICTATION_TAP_MS) return;
    void voiceRef.current.stop();
  }, []);
  return { onDictationPress, onDictationRelease };
}
