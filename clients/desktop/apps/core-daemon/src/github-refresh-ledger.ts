import type { RuntimeModule } from '@canopy/core-runtime';
import {
  CORE_PULL_REQUEST_WATCH_LEDGER_OPERATIONS,
  createCorePullRequestWatchLedgerModule,
  createRefreshLedgerStore,
  type RefreshLedgerStore,
} from '@canopy/core-runtime/node/github/refresh-ledger-store';
import { CORE_PULL_REQUEST_WATCH_LEDGER_GRANTS } from '@canopy/protocol/canopy-core';

export { CORE_PULL_REQUEST_WATCH_LEDGER_OPERATIONS };

export const CORE_PULL_REQUEST_WATCH_LEDGER_CALLER_GRANTS = [
  CORE_PULL_REQUEST_WATCH_LEDGER_GRANTS.host,
] as const;

export function createDaemonGitHubRefreshLedger(options: {
  readonly dataRoot: string;
  readonly platform: string | null;
}): { readonly store: RefreshLedgerStore; readonly module: RuntimeModule } {
  const store = createRefreshLedgerStore(options);
  return { store, module: createCorePullRequestWatchLedgerModule(store) };
}
