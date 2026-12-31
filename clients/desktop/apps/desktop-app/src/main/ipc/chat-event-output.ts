import type { IpcMainInvokeEvent } from 'electron';
import { IPC_CHANNELS, type ChatEvent } from '@canopy/desktop-shared/types';
import { ChatEventOutputEncoder } from '@canopy/desktop-shared/lib/chat-event-output';
import { getCodexCommandOutputTruncationNotice } from '@canopy/core-runtime/node/agent/providers/codex';
import { setRendererMessageEncoder } from '../lib/web-contents-send';
import { validateId } from '../lib/validation';
import { registerIpcHandler } from './register';

function isChatEvent(value: unknown): value is ChatEvent {
  return (
    typeof value === 'object' &&
    value !== null &&
    'projectId' in value &&
    typeof value.projectId === 'string' &&
    'worktreeId' in value &&
    typeof value.worktreeId === 'string' &&
    'chatId' in value &&
    typeof value.chatId === 'string' &&
    'data' in value
  );
}

export class ChatEventOutputDelivery {
  private readonly encoders = new WeakMap<object, ChatEventOutputEncoder>();
  private rev = 0;

  encode(target: object, message: unknown): unknown {
    if (!isChatEvent(message)) return message;
    return this.encoderFor(target).encode(message);
  }

  discard(target: object, message: unknown): void {
    if (!isChatEvent(message)) return;
    this.encoders.get(target)?.discard(message);
  }

  reset(target: object, epoch: string): void {
    this.encoderFor(target).reset(epoch);
  }

  private encoderFor(target: object): ChatEventOutputEncoder {
    let encoder = this.encoders.get(target);
    if (!encoder) {
      encoder = new ChatEventOutputEncoder({
        nextRev: (): number => ++this.rev,
        heads: [getCodexCommandOutputTruncationNotice()],
      });
      this.encoders.set(target, encoder);
    }
    return encoder;
  }
}

function isMainFrameSender(event: IpcMainInvokeEvent): boolean {
  return (
    event.senderFrame !== null && event.senderFrame === event.sender.mainFrame
  );
}

export function registerChatEventOutputHandlers(): () => void {
  const delivery = new ChatEventOutputDelivery();
  const removeEncoder = setRendererMessageEncoder(IPC_CHANNELS.chatEvent, {
    encode: (target, message) => delivery.encode(target, message),
    discard: (target, message): void => {
      delivery.discard(target, message);
    },
  });
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.chatEventOutputReset,
    (event, epoch) => {
      if (!isMainFrameSender(event)) return;
      validateId(epoch, 'chat event output epoch');
      delivery.reset(event.sender, epoch);
    },
  );
  return removeEncoder;
}
