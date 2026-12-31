/*
 * The worker-side entry of the shared SQLite store foundation (CAN-7173).
 * It loads `node:sqlite`, so only a worker bundle entry imports it.
 */
export {
  runSqliteStoreWorker,
  type SqliteStoreWorkerPorts,
} from './worker-runtime';
