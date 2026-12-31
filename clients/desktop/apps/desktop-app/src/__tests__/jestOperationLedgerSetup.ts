import type * as Operations from '@canopy/core-runtime/node/operations';
import type * as CutoverModule from '../main/canopy-runtime/daemon-operations-cutover';
import type * as LocalLedgerModule from './local-core-operation-adapter';
import type * as PathsModule from '../main/lib/paths';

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

jest.mock('../main/canopy-runtime/daemon-operations-cutover', () => {
  const cutover: typeof CutoverModule = {
    requireDaemonOperationAdapter: () => {
      const { operationLedgerPath } = jest.requireActual<typeof Operations>(
        '@canopy/core-runtime/node/operations',
      );
      const { createCoreOperationAdapter } = jest.requireActual<
        typeof LocalLedgerModule
      >('./local-core-operation-adapter');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getDataDir } = require('../main/lib/paths') as typeof PathsModule;
      return createCoreOperationAdapter({
        ledgerPath: () => operationLedgerPath(getDataDir()),
      });
    },
  };
  return cutover;
});
