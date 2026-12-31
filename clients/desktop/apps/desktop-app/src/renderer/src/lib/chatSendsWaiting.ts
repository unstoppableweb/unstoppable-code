import { create } from 'zustand';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

const sending = new Map<string, Set<number>>();
const latest = new Map<string, ChatSend>();

export interface ChatSend {
  readonly messageId: string;
  readonly send: Promise<void>;
  readonly ended: Promise<void>;
}

export const isDraftSending = (chatId: string, revision: number): boolean =>
  sending.get(chatId)?.has(revision) === true;

export function claimDraftSend(
  chatId: string,
  revision: number,
): (() => void) | null {
  const claimed = sending.get(chatId) ?? new Set<number>();
  if (claimed.has(revision)) return null;
  claimed.add(revision);
  sending.set(chatId, claimed);
  return () => {
    claimed.delete(revision);
    if (claimed.size === 0 && sending.get(chatId) === claimed)
      sending.delete(chatId);
  };
}

export const earlierChatSend = (chatId: string): ChatSend | undefined =>
  latest.get(chatId);

export function noteChatSend(
  chatId: string,
  messageId: string,
  send: Promise<void>,
): void {
  const ended = send
    .catch((error: unknown) => {
      reportClientAppError(error, { source: 'chat_input.send_order' });
    })
    .then(() => {
      if (latest.get(chatId)?.ended === ended) latest.delete(chatId);
    });
  latest.set(chatId, { messageId, send, ended });
}

const LATE_MS = 10_000;

export interface LateSend {
  readonly chatId: string;
  readonly accountEpoch: number;
  readonly scheduled: boolean;
  readonly sendNow: () => void;
}

export const useLateSends = create<{ readonly sends: readonly LateSend[] }>(
  () => ({ sends: [] }),
);

export function waitForEarlierSend(
  earlier: Promise<unknown>,
  send: Omit<LateSend, 'sendNow'>,
  onSkip: () => void,
  whenEarlierRuns?: (goOn: () => void) => () => void,
): { readonly turn: Promise<unknown>; readonly end: () => void } {
  let waiting = true;
  let skip = (): void => undefined;
  let stopWatching = (): void => undefined;
  const skipped = new Promise<void>((resolve) => {
    skip = resolve;
  });
  const late: LateSend = {
    ...send,
    sendNow: () => {
      if (!waiting) return;
      end();
      onSkip();
      skip();
    },
  };
  const timer = setTimeout(() => {
    useLateSends.setState(({ sends }) => ({ sends: [...sends, late] }));
  }, LATE_MS);
  function end(): void {
    if (!waiting) return;
    waiting = false;
    clearTimeout(timer);
    stopWatching();
    if (useLateSends.getState().sends.includes(late))
      useLateSends.setState(({ sends }) => ({
        sends: sends.filter((each) => each !== late),
      }));
  }
  if (whenEarlierRuns)
    stopWatching = whenEarlierRuns(() => {
      if (!waiting) return;
      end();
      skip();
    });
  return { turn: Promise.race([earlier, skipped]).finally(end), end };
}
