import type { RuntimeModule } from '@canopy/core-runtime';
import {
  createAccountProxySessionAttributionStore,
  createCoreAccountProxySessionAccountsModule,
  type AccountProxySessionAttributionStore,
} from '@canopy/core-runtime/node/account-proxy/session-attribution';
import {
  CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_GRANTS,
  CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_OPERATIONS,
} from '@canopy/protocol/canopy-core';

export { CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_OPERATIONS };

/** Only the launching desktop's proven peer gets it (`connectionCaller`). */
export const CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_CALLER_GRANTS = [
  CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_GRANTS.host,
] as const;

/**
 * Account proxy session attribution (`account-proxy:session-accounts`,
 * CAN-9912 L6 row 33): core-daemon owns the bounded LRU session-account
 * attribution store on macOS, Linux and Windows. No credentials or keys ever
 * enter this module.
 */
export function createDaemonAccountProxySessionAccountsModule(
  store: AccountProxySessionAttributionStore = createAccountProxySessionAttributionStore(),
): RuntimeModule {
  return createCoreAccountProxySessionAccountsModule(store);
}
