import { rebuildSymbolFts } from './fts';
import { runCodeGraphMigrations } from './migrations';

export const codeGraphSeedSchema = Object.freeze({
  runCodeGraphMigrations,
  rebuildSymbolFts,
});
