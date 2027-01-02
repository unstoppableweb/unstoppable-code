import { tryChatStoreApi } from './store-ref';
import type { ChatState } from './state';
import type { ChatTab, CloudStopState } from './types';

export const CLOUD_STOP_RETRY_AFTER_MS = 10_000;

export type PresentedCloudStop = 'stopping' | 'retryable' | 'not_stopped';

export function cloudStopPromptId(tab: ChatTab): string | undefined {
  if (tab.pendingTurn) return tab.pendingTurn.userMessageId;
  for (let index = tab.messages.length - 1; index >= 0; index -= 1) {
    const message = tab.messages[index];
    if (message?.role === 'user') return message.id;
  }
  return undefined;
}

export function presentedCloudStop(
  tab: ChatTab | undefined,
): PresentedCloudStop | undefined {
  const stop = tab?.cloudStop;
  if (tab === undefined || stop === undefined) return undefined;
  if (stop.promptMessageId !== cloudStopPromptId(tab)) return undefined;
  if (stop.phase === 'not_stopped') return 'not_stopped';
  return stop.retryable ? 'retryable' : 'stopping';
}

interface PendingRetry {
  readonly worktreeKey: string;
  readonly chatId: string;
  readonly stop: CloudStopState;
  readonly timer: ReturnType<typeof setTimeout>;
}

const retries = new Map<string, PendingRetry>();
let unsubscribe: (() => void) | null = null;

const retryKey = (
  worktreeKey: string,
  chatId: string,
  stop: CloudStopState,
): string =>
  `${worktreeKey}\u0000${chatId}\u0000${stop.promptMessageId ?? ''}\u0000${stop.attempt ?? 1}`;

function tabOf(
  state: ChatState,
  worktreeKey: string,
  chatId: string,
): ChatTab | undefined {
  return state.worktreeChats[worktreeKey]?.tabs.find(
    (tab) => tab.id === chatId,
  );
}

function turnSettled(tab: ChatTab, stop: CloudStopState): boolean {
  return (
    stop.promptMessageId !== undefined &&
    tab.turnEnds?.[stop.promptMessageId] !== undefined
  );
}

function dropRetry(key: string): void {
  const retry = retries.get(key);
  if (retry === undefined) return;
  clearTimeout(retry.timer);
  retries.delete(key);
  if (retries.size === 0) {
    unsubscribe?.();
    unsubscribe = null;
  }
}

function sweep(state: ChatState): void {
  for (const [key, retry] of [...retries]) {
    const tab = tabOf(state, retry.worktreeKey, retry.chatId);
    if (
      tab === undefined ||
      tab.cloudStop !== retry.stop ||
      turnSettled(tab, retry.stop)
    )
      dropRetry(key);
  }
}

export function armCloudStopRetry(worktreeKey: string, chatId: string): void {
  const api = tryChatStoreApi();
  if (api === undefined) return;
  const tab = tabOf(api.getState(), worktreeKey, chatId);
  const stop = tab?.cloudStop;
  if (tab === undefined || stop === undefined || stop.phase !== 'stopping')
    return;
  const key = retryKey(worktreeKey, chatId, stop);
  dropRetry(key);
  const timer = setTimeout(() => {
    dropRetry(key);
    api.setState((state) => {
      const wc = state.worktreeChats[worktreeKey];
      if (wc === undefined) return state;
      let changed = false;
      const tabs = wc.tabs.map((entry) => {
        if (entry.id !== chatId || entry.cloudStop !== stop) return entry;
        changed = true;
        return { ...entry, cloudStop: { ...stop, retryable: true } };
      });
      if (!changed) return state;
      return {
        worktreeChats: {
          ...state.worktreeChats,
          [worktreeKey]: { ...wc, tabs },
        },
      };
    });
  }, CLOUD_STOP_RETRY_AFTER_MS);
  retries.set(key, { worktreeKey, chatId, stop, timer });
  unsubscribe ??= api.subscribe(sweep);
}
