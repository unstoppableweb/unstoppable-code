import type { ChatQueueUpdatedEvent } from '@canopy/desktop-shared/types';
import { BRAND } from '@canopy/brand/current';
import { logMainProcessWarn } from '../lib/main-process-logging';

export const QUEUED_IN_TERMINAL_MESSAGE = `Queued message waiting. Switch from Claude Code or Auto to ${BRAND.displayName} to send it, or remove it.`;

const TELL_AFTER_MS = 4_000;
const MAX_TOLD = 512;

type Chat = Pick<ChatQueueUpdatedEvent, 'projectId' | 'worktreeId' | 'chatId'>;

export interface QueuedInTerminalNoticeOptions {
  readonly tell: (chat: Chat) => Promise<void>;
  readonly delayMs?: number;
}

export function createQueuedInTerminalNotice({
  tell,
  delayMs = TELL_AFTER_MS,
}: QueuedInTerminalNoticeOptions): (event: ChatQueueUpdatedEvent) => void {
  const told = new Set<string>();
  const waiting = new Map<
    string,
    { rowIds: ReadonlySet<string>; timer: ReturnType<typeof setTimeout> }
  >();
  return ({ projectId, worktreeId, chatId, queue }) => {
    const chat = { projectId, worktreeId, chatId };
    const key = JSON.stringify([projectId, worktreeId, chatId]);
    const rowIds = new Set(
      queue
        .filter(({ waitingReason }) => waitingReason === 'terminal_view')
        .map(({ id }) => id),
    );
    const known = waiting.get(key);
    if (known) {
      known.rowIds = rowIds;
      return;
    }
    const lineOf = (id: string): string => `${key}/${id}`;
    if (![...rowIds].some((id) => !told.has(lineOf(id)))) return;
    const timer = setTimeout(() => {
      const still = waiting.get(key)?.rowIds ?? new Set<string>();
      waiting.delete(key);
      const untold = [...still].filter((id) => !told.has(lineOf(id)));
      if (untold.length === 0) return;
      if (told.size >= MAX_TOLD) told.clear();
      for (const id of untold) told.add(lineOf(id));
      void tell(chat).catch((error: unknown) => {
        for (const id of untold) told.delete(lineOf(id));
        logMainProcessWarn(
          '[chat] Could not explain why a queued message waits',
          error,
        );
      });
    }, delayMs);
    timer.unref?.();
    waiting.set(key, { rowIds, timer });
  };
}

export const noteQueuedInTerminal = createQueuedInTerminalNotice({
  tell: async (chat) => {
    const { tellInChat } =
      await import('../agent-host-adapters/lost-notice-report');
    await tellInChat(chat, {
      id: 'queued-message-waits',
      title: 'Queued message is waiting',
      text: QUEUED_IN_TERMINAL_MESSAGE,
    });
  },
});
