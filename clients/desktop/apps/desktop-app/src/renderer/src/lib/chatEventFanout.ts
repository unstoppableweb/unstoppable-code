import type { ChatEvent } from '@canopy/desktop-shared/types';
import { createListenerFanout } from '@canopy/desktop-shared/lib/listener-fanout';
import {
  subscribeEachChatBackend,
  type ChatBackendChatApi,
} from '@/stores/chat/backend';

type ChatEventSubscribe = (listener: (event: ChatEvent) => void) => () => void;

const fanouts = new WeakMap<ChatBackendChatApi, ChatEventSubscribe>();

export function subscribeToChatEvents(
  listener: (event: ChatEvent) => void,
): () => void {
  return subscribeEachChatBackend(({ chat }) => {
    let subscribe = fanouts.get(chat);
    if (!subscribe) {
      subscribe = createListenerFanout<ChatEvent>((dispatch) =>
        chat.onChatEvent(dispatch),
      );
      fanouts.set(chat, subscribe);
    }
    return subscribe(listener);
  });
}
