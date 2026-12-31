import type * as Operations from '@canopy/core-runtime/node/operations';
import type * as CutoverModule from '../main/canopy-runtime/daemon-operations-cutover';
import type * as LocalLedgerModule from './local-core-operation-adapter';
import type * as PathsModule from '../main/lib/paths';

// The desktop runtime builds the daemon-backed operation service where the
// daemon holds the ledger (CAN-6986 L5). Jest has no daemon, so the runtime's
// default service stays in-process here; suites that exercise the daemon
// path build that adapter themselves.
jest.mock('@canopy/core-runtime/node/operations', () => ({
  ...jest.requireActual<typeof Operations>(
    '@canopy/core-runtime/node/operations',
  ),
  DAEMON_OPERATION_LEDGER_PLATFORMS: {
    darwin: false,
    linux: false,
    win32: false,
  },
}));

// Production main opens no local ledger (CAN-9905): without daemon ownership
// its cutover refuses. Jest builds the runtime over the test-only SQLite
// ledger instead; suites that test the production gate unmock this module.
jest.mock('../main/canopy-runtime/daemon-operations-cutover', () => {
  const cutover: typeof CutoverModule = {
    requireDaemonOperationAdapter: () => {
      const { operationLedgerPath } = jest.requireActual<typeof Operations>(
        '@canopy/core-runtime/node/operations',
      );
      const { createCoreOperationAdapter } = jest.requireActual<
        typeof LocalLedgerModule
      >('./local-core-operation-adapter');
      // Resolved per call through the registry, so a suite's own path mock
      // still decides the data root.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getDataDir } = require('../main/lib/paths') as typeof PathsModule;
      return createCoreOperationAdapter({
        ledgerPath: () => operationLedgerPath(getDataDir()),
      });
    },
  };
  return cutover;
});
