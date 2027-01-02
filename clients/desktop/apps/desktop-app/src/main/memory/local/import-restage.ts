import type { LocalMemoryImportPorts } from '@canopy/memory-store/import/destination';
import {
  prepareRestagedImportSource as prepareRestage,
  type PreparedRestagedImport,
} from '@canopy/memory-store/import/restage';
import type { ImportStateStagedEntry } from '@canopy/memory-store/import/ledger';
import type { LocalMemoryScopeRequest } from '@canopy/desktop-shared/types';
import { resolveLocalMemoryPolicy } from './policy';
import { replicaAwareLocalMemoryScopeDir } from './scope-resolver';

export { ImportRestageRefusedError } from '@canopy/memory-store/import/restage';

const mainImportPorts: LocalMemoryImportPorts = {
  policy: (location) => resolveLocalMemoryPolicy(location),
  scopeDir: (scope) => replicaAwareLocalMemoryScopeDir(scope),
};

interface RestageOptions {
  scopeDir: string;
  target: LocalMemoryScopeRequest;
  sourcePath: string;
  previous: ImportStateStagedEntry;
}

export function prepareRestagedImportSource(
  options: RestageOptions,
): Promise<PreparedRestagedImport> {
  return prepareRestage({ ...options, ports: mainImportPorts });
}
