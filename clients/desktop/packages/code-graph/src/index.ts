import {
  seedCodeGraphDatabase as seedWithSchema,
  type SeedCodeGraphInput,
  type SeedCodeGraphResult,
} from './base-graph';
import { codeGraphSeedSchema } from './store/seed-schema';

// Keep the package entry point bound to the same schema as the build host.
export function seedCodeGraphDatabase(
  input: SeedCodeGraphInput,
): Promise<SeedCodeGraphResult> {
  return seedWithSchema(input, codeGraphSeedSchema);
}

export * from './engine';
export * from './base-graph';
export * from './languages/custom-config';
export * from './ids';
export * from './query/queries';
export * from './grammars/registry';
export * from './parser/runtime';
export * from './scan/scanner';
export * from './extract/tags-extractor';
export * from './extract/imports';
export * from './extract/markdown-extractor';
export * from './extract/extractor-registry';
export * from './store/database';
export * from './store/graph-store';
export * from './store/migrations';
export * from './store/fts';
export * from './resolve/ts-module-resolver';
export * from './resolve/import-edge-resolver';
export * from './resolve/doc-link-resolver';
export * from './resolve/call-resolver';
export * from './resolve/test-linker';
export * from './git/diff';
export * from './impact/changed-symbols';
export * from './impact/before-graph';
export * from './impact/change-impact';
export * from './snapshot/export';
export * from './snapshot/import';
export * from './resources';
