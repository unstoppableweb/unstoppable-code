export interface ClosingNewChat {
  readonly key: string;
  readonly chatId: string;
  live: boolean;
  sent: boolean;
  readonly settled: Promise<void>;
  readonly end: () => void;
}

const closing = new Set<ClosingNewChat>();

export function beginNewChatClose(key: string, chatId: string): ClosingNewChat {
  let settle = (): void => undefined;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const end = (): void => {
    closing.delete(close);
    settle();
  };
  const close: ClosingNewChat = {
    key,
    chatId,
    live: false,
    sent: false,
    settled,
    end,
  };
  closing.add(close);
  return close;
}

export function isCloseCurrent(close: ClosingNewChat): boolean {
  return closing.has(close);
}

const closesIn = (key: string): ClosingNewChat[] =>
  Array.from(closing).filter((close) => close.key === key);

export function isNewChatClosing(key: string, chatId: string): boolean {
  return closesIn(key).some((close) => close.chatId === chatId);
}

export function newChatClosesSettled(
  key: string,
): Promise<unknown> | undefined {
  const live = closesIn(key).filter((close) => close.live);
  return live.length > 0
    ? Promise.all(live.map((close) => close.settled))
    : undefined;
}

export function reopenClosingNewChat(
  key: string,
  chatId: string,
): Promise<void> | undefined {
  const close = closesIn(key).find((entry) => entry.chatId === chatId);
  if (!close?.sent) close?.end();
  else closing.delete(close);
  return close?.sent ? close.settled : undefined;
}

export function dropNewChatCloses(key: string): void {
  for (const close of closesIn(key)) close.end();
}
