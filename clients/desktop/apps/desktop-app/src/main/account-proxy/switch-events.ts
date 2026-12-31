import { CANOPY_ACCOUNT_PROXY_SWITCH_EVENT_TYPE } from '@canopy/agent-transcript/types';
import { onAccountProxyAccountChange } from './attribution';
import { findAccountProxyAccount } from './service';

export interface AccountProxySwitchEvent {
  readonly type: typeof CANOPY_ACCOUNT_PROXY_SWITCH_EVENT_TYPE;
  readonly sourceEventId: string;
  readonly timestamp: number;
  readonly account: string;
  readonly previousAccount: string;
  readonly previousAtLimit?: boolean;
  readonly provider?: string;
}

function fallbackName(authIndex: string): string {
  return `Account ${authIndex.slice(0, 8)}`;
}

export function watchAccountProxySwitches(
  sessionId: string,
  emit: (event: AccountProxySwitchEvent) => void | Promise<void>,
): () => void {
  let sequence = 0;
  return onAccountProxyAccountChange((change) => {
    if (change.sessionId !== sessionId) return;
    const account = findAccountProxyAccount(change.authIndex);
    const previous = findAccountProxyAccount(change.previousAuthIndex);
    const timestamp = Date.now();
    sequence += 1;
    const event: AccountProxySwitchEvent = {
      type: CANOPY_ACCOUNT_PROXY_SWITCH_EVENT_TYPE,
      sourceEventId: `account-proxy-switch:${String(timestamp)}:${String(sequence)}`,
      timestamp,
      account: account?.label ?? fallbackName(change.authIndex),
      previousAccount:
        previous?.label ?? fallbackName(change.previousAuthIndex),
      ...(previous?.status === 'cooling' ? { previousAtLimit: true } : {}),
      ...(account?.provider ? { provider: account.provider } : {}),
    };
    void Promise.resolve()
      .then(() => emit(event))
      .catch(() => undefined);
  });
}
