import { rebuildSymbolFts } from './fts';
import { runCodeGraphMigrations } from './migrations';

// Only seed fusion builds a new schema and full-text index. Bind these on
// the worker side so reading a base manifest never loads either writer.
export const codeGraphSeedSchema = Object.freeze({
  runCodeGraphMigrations,
  rebuildSymbolFts,
});
