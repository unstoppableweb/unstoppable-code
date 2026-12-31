import type { RuntimeModule } from '@canopy/core-runtime';
import {
  CORE_PULL_REQUEST_WATCH_LEDGER_OPERATIONS,
  createCorePullRequestWatchLedgerModule,
  createRefreshLedgerStore,
} from '@canopy/core-runtime/node/github/refresh-ledger-store';
import { CORE_PULL_REQUEST_WATCH_LEDGER_GRANTS } from '@canopy/protocol/canopy-core';

export { CORE_PULL_REQUEST_WATCH_LEDGER_OPERATIONS };

/** Only the launching desktop's proven peer gets it (`connectionCaller`). */
export const CORE_PULL_REQUEST_WATCH_LEDGER_CALLER_GRANTS = [
  CORE_PULL_REQUEST_WATCH_LEDGER_GRANTS.host,
] as const;

/**
 * The PR watcher's refresh ledger (CAN-9912): core-daemon is the only reader
 * and writer of `github_refresh_ledger` on macOS, Linux and Windows.
 */
export function createDaemonGitHubRefreshLedgerModule(options: {
  readonly dataRoot: string;
  readonly platform: string | null;
}): RuntimeModule {
  return createCorePullRequestWatchLedgerModule(
    createRefreshLedgerStore(options),
  );
}
