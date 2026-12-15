/*
 * CAN-9905 (Ruling 15:13, option C): the daemon's cost operations. The
 * read-only reads CAN-9231 served over Electron main's cost files are now
 * answered by the cost index itself, which moved here whole and is the only
 * writer of `<dataRoot>/cost-index/` (see ./cost-index/module.ts).
 */

export {
  CORE_COST_INDEX_CALLER_GRANTS as CORE_COST_READ_CALLER_GRANTS,
  createDaemonCostIndex,
  type DaemonCostIndex,
  type DaemonCostIndexOptions,
} from './cost-index/module';
