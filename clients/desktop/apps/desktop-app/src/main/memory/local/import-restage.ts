import type { LocalMemoryImportPorts } from '@canopy/memory-store/import/destination';
import {
  prepareRestagedImportSource as prepareRestage,
  restageImportSource as restage,
  type PreparedRestagedImport,
} from '@canopy/memory-store/import/restage';
import type { ImportStateStagedEntry } from '@canopy/memory-store/import/ledger';
import type { LocalMemoryScopeRequest } from '@canopy/desktop-shared/types';
import { resolveLocalMemoryPolicy } from './policy';
import { replicaAwareLocalMemoryScopeDir } from './scope-resolver';

export { ImportRestageRefusedError } from '@canopy/memory-store/import/restage';

/*
 * CAN-9905: a rebuild's restage of one imported source, routed as the
 * importer routes it. core-daemon runs every import; Electron main keeps only
 * this, for its own rebuild and for the daemon's rebuild host callback, with
 * the policy and the replica-aware folders main resolves.
 */
const mainImportPorts: LocalMemoryImportPorts = {
  policy: (location) => resolveLocalMemoryPolicy(location),
  scopeDir: (scope) => replicaAwareLocalMemoryScopeDir(scope),
};

interface RestageOptions {
  scopeDir: string;
  target: LocalMemoryScopeRequest;
  sourcePath: string;
  previous: ImportStateStagedEntry;
  checkedAt?: string;
}

export function prepareRestagedImportSource(
  options: RestageOptions,
): Promise<PreparedRestagedImport> {
  return prepareRestage({ ...options, ports: mainImportPorts });
}

export function restageImportSource(
  options: RestageOptions,
): Promise<ImportStateStagedEntry> {
  return restage({ ...options, ports: mainImportPorts });
}
