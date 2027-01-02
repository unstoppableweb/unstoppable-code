import type { ChatCancelRequest } from '@canopy/desktop-shared/types';

type Message = ChatCancelRequest & { readonly userMessageId: string };

interface ArrivingSend {
  readonly chat: string;
  readonly messageId: string;
  readonly stoppable: Promise<void>;
  readonly noteStoppable: () => void;
}

const arriving = new Set<ArrivingSend>();

const chatOf = ({ projectId, worktreeId, chatId }: ChatCancelRequest): string =>
  JSON.stringify([projectId, worktreeId, chatId]);

export function arrivingSends(
  chat: ChatCancelRequest,
  messageId?: string,
): readonly ArrivingSend[] {
  const key = chatOf(chat);
  return [...arriving].filter(
    (send) =>
      send.chat === key &&
      (messageId === undefined || send.messageId === messageId),
  );
}

export function noteSendStoppable(message: Message): void {
  for (const send of arrivingSends(message, message.userMessageId)) {
    arriving.delete(send);
    send.noteStoppable();
  }
}

export async function whileSendArrives<T>(
  message: Message,
  run: () => Promise<T>,
): Promise<T> {
  let noteStoppable = (): void => undefined;
  const stoppable = new Promise<void>((resolve) => {
    noteStoppable = resolve;
  });
  const send: ArrivingSend = {
    chat: chatOf(message),
    messageId: message.userMessageId,
    stoppable,
    noteStoppable,
  };
  arriving.add(send);
  try {
    return await run();
  } finally {
    arriving.delete(send);
    noteStoppable();
  }
}
