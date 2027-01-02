import { parentPort, workerData } from 'node:worker_threads';
import type { SqliteStoreDefinition } from '@canopy/core-runtime/node/sqlite-store/definition';
import { runSqliteStoreWorker } from '../../../packages/core-runtime/src/node/sqlite-store/worker';

const definitions: readonly SqliteStoreDefinition[] = [];
if (parentPort === null) throw new Error('Expected a SQLite worker port');
runSqliteStoreWorker(parentPort, workerData, definitions, {});
