'use client';

/**
 * The delegation cards of a chat's live transcript (CAN-6788). A cloud
 * chat's snapshot gets a turn's messages only once the turn ends, while the
 * shared chat store holds them as they stream; the background tray adds
 * these cards to the snapshot's, so its delegates and Stop all show while
 * the parent's turn runs, as desktop's drawer does. The view re-renders
 * only when a card appears or changes, never for a streamed token.
 */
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
