import { dirname } from 'node:path';

import {
  OperationLedgerError,
  OperationService,
  createCoreOperationHandlers,
  type OperationLedger,
} from '@canopy/core-runtime/node/operations';
import {
  assertRowWritable,
  StorageRowOwnerError,
} from '@canopy/core-runtime/node/pipeline/store';
import type { CoreOperationAdapter } from '../main/canopy-runtime/core-operation-adapter';

/*
 * Test-only (CAN-9905): the daemon owns the operation ledger on every
 * platform, so production Electron main never opens one. Jest has no daemon,
 * so suites that build the desktop runtime use this SQLite-backed ledger
 * under the isolated data directory instead.
 */

async function assertLedgerWritable(ledgerFile: string): Promise<void> {
  try {
    // The owner record sits under the data root, beside operations/.
    await assertRowWritable(
      dirname(dirname(ledgerFile)),
      'operation_ledger',
      'electron_main',
    );
  } catch (error) {
    if (error instanceof StorageRowOwnerError)
      throw new OperationLedgerError(
        'WRITER_UNAVAILABLE',
        error.message,
        error,
      );
    throw error;
  }
}

export function createCoreOperationAdapter(options: {
  ledgerPath: () => string;
}): Omit<CoreOperationAdapter, 'service'> & {
  readonly service: OperationService;
} {
  const { ledgerPath } = options;
  const service = new OperationService({
    openLedger: async (): Promise<OperationLedger> => {
      const ledgerFile = ledgerPath();
      await assertLedgerWritable(ledgerFile);
      const { OperationLedger } =
        await import('@canopy/core-runtime/node/operations/ledger');
      return OperationLedger.open(ledgerFile);
    },
  });
  const handlers = createCoreOperationHandlers(service);
  return {
    queries: {
      'core.operation.get': handlers.queries['core.operation.get'],
      'core.operation.list': handlers.queries['core.operation.list'],
    },
    instructions: {
      'core.operation.cancel': handlers.instructions['core.operation.cancel'],
    },
    streams: {
      'core.operation.events': handlers.streams['core.operation.events'],
    },
    service,
    close: (): void => {
      service.close();
    },
  };
}
