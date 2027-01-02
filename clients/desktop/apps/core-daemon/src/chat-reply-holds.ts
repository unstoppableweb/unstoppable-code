import { AsyncLocalStorage } from 'node:async_hooks';
import { CHAT_REPLY_HOLD } from './lifetime-health';

export interface DaemonChatReplyHolds {
  readonly countStart: <T>(run: () => Promise<T>) => Promise<T>;
  readonly keepAlive: (reason: string) => () => void;
}

export function createDaemonChatReplyHolds(
  hold: (reason: string) => () => void,
): DaemonChatReplyHolds {
  const starting = new AsyncLocalStorage<() => void>();
  return {
    countStart: async (run) => {
      const started = hold(CHAT_REPLY_HOLD);
      try {
        return await starting.run(started, run);
      } finally {
        started();
      }
    },
    keepAlive: (reason) => {
      const release = hold(reason);
      if (reason === CHAT_REPLY_HOLD) starting.getStore()?.();
      return release;
    },
  };
}
