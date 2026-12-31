import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  electronDaemonChatTurnStop,
  type DaemonChatTurnStop,
} from '../canopy-runtime/core-chat-turn-adapter';
import {
  cancelDaemonChatTransientRetry,
  stopDaemonChatRetry,
  type DaemonChatCallLimit,
} from '../canopy-runtime/daemon-chat-sessions-route';

const CHAT_STOP_LIMIT_MS = 20_000;

export function limitedDaemonStop(): {
  readonly cancelRetry: typeof cancelDaemonChatTransientRetry;
  readonly stopRetry: typeof stopDaemonChatRetry;
  readonly stop: DaemonChatTurnStop;
} {
  let limit: DaemonChatCallLimit | undefined;
  const within = async <T>(
    send: (limit: DaemonChatCallLimit) => Promise<T>,
  ): Promise<T> => {
    limit ??= {
      signal: AbortSignal.timeout(CHAT_STOP_LIMIT_MS),
      deadlineAt: new Date(Date.now() + CHAT_STOP_LIMIT_MS).toISOString(),
    };
    const { signal } = limit;
    if (signal.aborted) throw new CanopyOutcomeUnknownError();
    let onLimit: () => void = () => undefined;
    const ended = new Promise<never>((_resolve, reject) => {
      onLimit = (): void => reject(new CanopyOutcomeUnknownError());
    });
    signal.addEventListener('abort', onLimit, { once: true });
    try {
      return await Promise.race([ended, send(limit)]);
    } finally {
      signal.removeEventListener('abort', onLimit);
    }
  };
  return {
    cancelRetry: (target, options = {}) =>
      within((callLimit) =>
        cancelDaemonChatTransientRetry(target, options, callLimit),
      ),
    stopRetry: (target, options = {}) =>
      within((callLimit) => stopDaemonChatRetry(target, options, callLimit)),
    stop: (params, attempt) =>
      within(({ signal }) =>
        electronDaemonChatTurnStop(params, attempt, signal),
      ),
  };
}
