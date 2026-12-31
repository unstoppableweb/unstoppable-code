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

export const CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_CALLER_GRANTS = [
  CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_GRANTS.host,
] as const;

export function createDaemonAccountProxySessionAccountsModule(
  store: AccountProxySessionAttributionStore = createAccountProxySessionAttributionStore(),
): RuntimeModule {
  return createCoreAccountProxySessionAccountsModule(store);
}
