import type { ChatEvent } from '@canopy/desktop-shared/types';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  ChatEventOutputDecoder,
  type ChatEventMessage,
} from '@canopy/desktop-shared/lib/chat-event-output';
import { createListenerFanout } from '@canopy/desktop-shared/lib/listener-fanout';

type ChatEventListener = (event: unknown, payload: ChatEventMessage) => void;

type ChatEventIpc = {
  on(channel: string, listener: ChatEventListener): void;
  removeListener(channel: string, listener: ChatEventListener): void;
  invoke(
    channel: typeof IPC_CHANNELS.chatEventOutputReset,
    epoch: string,
  ): Promise<void>;
};

function randomEpoch(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}

export function createChatEventSubscription(
  ipc: ChatEventIpc,
): (callback: (event: ChatEvent) => void) => () => void {
  return createListenerFanout<ChatEvent>((dispatch) => {
    const decoder = new ChatEventOutputDecoder({
      newEpoch: randomEpoch,
      requestReset: (epoch): Promise<void> =>
        ipc.invoke(IPC_CHANNELS.chatEventOutputReset, epoch),
    });
    const handler: ChatEventListener = (_event, payload) => {
      const event = decoder.decode(payload);
      if (event !== undefined) dispatch(event);
    };
    ipc.on(IPC_CHANNELS.chatEvent, handler);
    return (): void => {
      ipc.removeListener(IPC_CHANNELS.chatEvent, handler);
    };
  });
}
