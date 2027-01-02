import { useMemo, useRef } from 'react';
import { reuseEqualValue } from '@canopy/app-state';
import { extractUserMessageHistory } from './message-history';
import type { ActiveTranscriptView } from './types';

const NO_HISTORY: readonly string[] = [];

export function useUserMessageHistory(
  transcript: Pick<
    ActiveTranscriptView,
    'messages' | 'pendingUserMessages'
  > | null,
): readonly string[] {
  const messages = transcript?.messages;
  const pending = transcript?.pendingUserMessages;
  const extracted = useMemo(
    () => extractUserMessageHistory(messages ?? [], pending),
    [messages, pending],
  );
  const historyRef = useRef(NO_HISTORY);
  historyRef.current = reuseEqualValue(historyRef.current, extracted);
  return historyRef.current;
}
