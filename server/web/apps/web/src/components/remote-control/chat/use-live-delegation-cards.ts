'use client';

import { useCallback, useRef, useSyncExternalStore } from 'react';
import { useChatStoreApi } from '@canopy/app-state';
import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import {
  delegationCardMessages,
  delegationCardsSignature,
} from '@/lib/remote-control/cloud-delegation-overlay';

const NO_MESSAGES: readonly RemoteControlChatMessage[] = [];

interface CardsRead {
  readonly chatId: string;
  readonly messages: readonly RemoteControlChatMessage[];
  readonly signature: string;
  readonly cards: readonly RemoteControlChatMessage[];
}

export function useLiveDelegationCards(
  chatId: string,
): readonly RemoteControlChatMessage[] {
  const store = useChatStoreApi();
  const last = useRef<CardsRead | null>(null);
  const read = useCallback((): readonly RemoteControlChatMessage[] => {
    const messages = store.getState().threads[chatId]?.messages ?? NO_MESSAGES;
    const previous = last.current;
    if (previous?.chatId === chatId && previous.messages === messages)
      return previous.cards;
    const signature = delegationCardsSignature(messages);
    const cards =
      previous?.chatId === chatId && previous.signature === signature
        ? previous.cards
        : signature === ''
          ? NO_MESSAGES
          : delegationCardMessages(messages);
    last.current = { chatId, messages, signature, cards };
    return cards;
  }, [store, chatId]);
  return useSyncExternalStore(store.subscribe, read, read);
}
