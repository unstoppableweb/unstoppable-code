import { wasSavedThenRefused } from '@/lib/saved-refusal';
import type { SendMessageDispatchOptions } from '@/stores/chat/types';

export type FirstSendRecovery = Pick<
  SendMessageDispatchOptions,
  'onPreDispatchRejected' | 'onDispatchRejected' | 'onDispatchUncertain'
>;

export function firstSendRecovery(
  restore: (reason: string) => boolean,
  keepInChat: () => void,
  alreadyDispatched: () => boolean,
): FirstSendRecovery {
  let restored: boolean | undefined;
  const rejected = (refusal?: { message: string }): boolean => {
    restored ??= restore(
      refusal?.message ??
        'Could not send the message. Your draft is available to retry.',
    );
    return restored;
  };
  const staysInChat = (): void => {
    if (restored !== undefined) return;
    restored = false;
    keepInChat();
  };
  return {
    onPreDispatchRejected: rejected,
    onDispatchRejected(refusal) {
      if (wasSavedThenRefused(refusal)) return staysInChat();
      if (!refusal && alreadyDispatched()) return;
      rejected(refusal);
    },
    onDispatchUncertain: staysInChat,
  };
}
