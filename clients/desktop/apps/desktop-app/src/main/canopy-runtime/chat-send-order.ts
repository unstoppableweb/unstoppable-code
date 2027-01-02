import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChatCancelRequest } from '@canopy/desktop-shared/types';

type Message = ChatCancelRequest & { readonly userMessageId: string };

interface SendPlace {
  readonly messageId: string;
  readonly earlierSaved: Promise<void>;
  readonly leave: () => void;
}

const SEND_PLACE_LIMIT_MS = 60_000;
const QUIT_PLACE_LIMIT_MS = 1_000;
const QUIT_TOTAL_LIMIT_MS = 3_000;

const lines = new Map<string, Promise<void>>();
const places = new AsyncLocalStorage<SendPlace>();

let quitWaitsEndAt: number | undefined;
const waits = new Set<() => void>();

export function shortenSendWaits(): void {
  if (quitWaitsEndAt !== undefined) return;
  quitWaitsEndAt = performance.now() + QUIT_TOTAL_LIMIT_MS;
  for (const restart of waits) restart();
}

function placeLimitMs(): number {
  if (quitWaitsEndAt === undefined) return SEND_PLACE_LIMIT_MS;
  const left = quitWaitsEndAt - performance.now();
  return Math.min(QUIT_PLACE_LIMIT_MS, Math.max(0, left));
}

async function withinPlaceLimit(left: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  let giveUp = (): void => undefined;
  const limit = new Promise<void>((resolve) => {
    giveUp = resolve;
  });
  const start = (): void => {
    clearTimeout(timer);
    timer = setTimeout(giveUp, placeLimitMs());
    timer.unref();
  };
  start();
  waits.add(start);
  await Promise.race([left, limit]);
  waits.delete(start);
  clearTimeout(timer);
}

export function sendPlaceOf(messageId: string): SendPlace | undefined {
  const place = places.getStore();
  return place?.messageId === messageId ? place : undefined;
}

export async function inSendOrder<T>(
  { projectId, worktreeId, chatId, userMessageId }: Message,
  send: () => Promise<T>,
): Promise<T> {
  const chat = JSON.stringify([projectId, worktreeId, chatId]);
  const earlierSaved = lines.get(chat) ?? Promise.resolve();
  let leave = (): void => undefined;
  const left = new Promise<void>((resolve) => {
    leave = resolve;
  });
  const passed = earlierSaved.then(() => withinPlaceLimit(left));
  lines.set(chat, passed);
  void passed.then(() => {
    if (lines.get(chat) === passed) lines.delete(chat);
  });
  try {
    return await places.run(
      { messageId: userMessageId, earlierSaved, leave },
      send,
    );
  } finally {
    leave();
  }
}
