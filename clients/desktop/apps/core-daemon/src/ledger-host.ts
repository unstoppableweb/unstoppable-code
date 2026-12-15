import { join } from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import type { LedgerLifecycleIntentFile } from '@canopy/core-runtime/node/ledger/lifecycle-intents';
import type { LedgerStorageClient } from '@canopy/core-runtime/node/ledger/ledger-store-client';
import { createWorkerLedgerStoreClient } from '@canopy/core-runtime/node/ledger/storage-client';
import { LedgerStorageHostError } from '@canopy/core-runtime/node/ledger/storage-host';
import { openLedgerStoreCustody } from '@canopy/core-runtime/node/ledger/store-custody';
import {
  LEDGER_STORE_GRANT,
  LEDGER_STORE_INSTRUCTION_DEFINITIONS,
  LEDGER_STORE_QUERY_DEFINITIONS,
  type LedgerJournal,
  type LedgerStoreCallOutcome,
} from '@canopy/protocol/canopy-core';

/*
 * CAN-9905 LG-2a (boss Ruling 12:23 UK Dec 14): the Agent Ledger store on
 * core-daemon, its only writer, on macOS, Linux and Windows. The daemon holds
 * `<dataRoot>/ledger/ledger.sqlite` (EXCLUSIVE lock, opened on the first
 * store call) and the intent journals beside it. Electron main still runs the
 * Ledger engine and reaches them only through these operations:
 * - `core.ledger.store.call`, TRANSITIONAL until LG-3 moves the engine here
 *   and deletes it: one storage contract call (a fixed method list and each
 *   method's typed arguments, never SQL);
 * - `core.ledger.store.exists`, the database probe;
 * - `core.ledger.journal.read` and `core.ledger.journal.write`.
 * Each needs `core.ledger.store`, which only the launching desktop's proven
 * peer holds.
 */

/** The grants Electron main's ledger store connection holds. */
export const CORE_LEDGER_STORE_CALLER_GRANTS = [LEDGER_STORE_GRANT] as const;

export interface DaemonLedgerHostOptions {
  readonly dataRoot: string;
}

export interface DaemonLedgerHost {
  databaseMayExist(): Promise<boolean>;
  call(method: string, args: unknown): Promise<LedgerStoreCallOutcome>;
  /** The daemon's own typed client over the same custody (tests, LG-3). */
  store(): LedgerStorageClient;
  journal(name: LedgerJournal): LedgerLifecycleIntentFile;
  close(): Promise<void>;
}

export function createDaemonLedgerHost({
  dataRoot,
}: DaemonLedgerHostOptions): DaemonLedgerHost {
  const custody = openLedgerStoreCustody({
    ledgerDir: join(dataRoot, 'ledger'),
    files: { renameWithRetry, flushDirectory },
  });
  let client: LedgerStorageClient | undefined;
  return {
    databaseMayExist: () => custody.databaseMayExist(),
    call: (method, args) => custody.call(method, args),
    store: (): LedgerStorageClient => {
      client ??= createWorkerLedgerStoreClient({
        call: async (method, args): Promise<unknown> => {
          const outcome = await custody.call(method, args);
          if (outcome.ok) return outcome.result;
          throw new LedgerStorageHostError(
            outcome.error.reason,
            outcome.error.message,
            outcome.error.details,
          );
        },
      });
      return client;
    },
    journal: (name) => custody.journal(name),
    close: (): Promise<void> => {
      custody.close();
      return Promise.resolve();
    },
  };
}

/** The runtime module serving main's ledger store operations. */
export function createDaemonLedgerStoreModule(
  host: DaemonLedgerHost,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.ledger.store',
    plane: 'core',
    definitions: {
      queries: {
        'core.ledger.store.exists':
          LEDGER_STORE_QUERY_DEFINITIONS['core.ledger.store.exists'],
        'core.ledger.journal.read':
          LEDGER_STORE_QUERY_DEFINITIONS['core.ledger.journal.read'],
      },
      instructions: {
        'core.ledger.store.call':
          LEDGER_STORE_INSTRUCTION_DEFINITIONS['core.ledger.store.call'],
        'core.ledger.journal.write':
          LEDGER_STORE_INSTRUCTION_DEFINITIONS['core.ledger.journal.write'],
      },
      streams: {},
    },
    handlers: {
      queries: {
        'core.ledger.store.exists': async () => ({
          mayExist: await host.databaseMayExist(),
        }),
        'core.ledger.journal.read': async (params) => ({
          content: await host.journal(params.journal).read(),
        }),
      },
      instructions: {
        'core.ledger.store.call': async (params) => ({
          outcome: await host.call(params.method, params.args),
        }),
        'core.ledger.journal.write': async (params) => {
          const file = host.journal(params.journal);
          const { write } = params;
          await (write.kind === 'replace'
            ? file.replace(write.content)
            : file.preserveDamaged(write.content, write.detectedAt));
          return { written: true as const };
        },
      },
      streams: {},
    },
  });
}
