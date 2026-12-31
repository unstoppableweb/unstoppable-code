'use client';

import type { RefObject } from 'react';
import {
  DOM_TEXT_FIND_DEBOUNCE_MS,
  DOM_TEXT_FIND_MIN_LENGTH,
  useDomTextFind,
  type DomTextFind,
  type DomTextFindSurfaceProps,
} from './useDomTextFind';

export const CHAT_FIND_DEBOUNCE_MS = DOM_TEXT_FIND_DEBOUNCE_MS;
export const CHAT_FIND_MIN_LENGTH = DOM_TEXT_FIND_MIN_LENGTH;
export const CHAT_TRANSCRIPT_FIND_SELECTOR = '[data-testid="chat-transcript"]';

export interface ChatTranscriptFindOptions {
  enabled: boolean;
  scopeKey: string;
  title: string;
  rootRef: RefObject<HTMLElement | null>;
}

export type ChatTranscriptFindSurfaceProps = DomTextFindSurfaceProps<'chat'>;

export type ChatTranscriptFind = DomTextFind<'chat'>;

export function useChatTranscriptFind(
  options: ChatTranscriptFindOptions,
): ChatTranscriptFind {
  return useDomTextFind({
    ...options,
    mode: 'chat',
    contentSelector: CHAT_TRANSCRIPT_FIND_SELECTOR,
    visibleOnly: true,
  });
}
