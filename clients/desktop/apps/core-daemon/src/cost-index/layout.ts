import { join } from 'node:path';
import { isValidId } from '@canopy/core-runtime/node/identifiers';

function checkedId(value: string, name: string): string {
  if (!isValidId(value)) throw new Error(`Invalid cost ${name}`);
  return value;
}

export interface CostIndexLayout {
  readonly root: string;
  readonly checkpointPath: string;
  readonly legacyImportPath: string;
  readonly entriesRoot: string;
  readonly retainedRoot: string;
  entryDir(projectId: string, storageKey: string): string;
  retainedDir(projectId: string, containerId: string): string;
}

export function costIndexLayout(dataRoot: string): CostIndexLayout {
  const root = join(dataRoot, 'cost-index');
  const entriesRoot = join(root, 'entries');
  const retainedRoot = join(root, 'retained');
  return {
    root,
    checkpointPath: join(root, 'checkpoint.json'),
    legacyImportPath: join(root, 'legacy-import.json'),
    entriesRoot,
    retainedRoot,
    entryDir: (projectId, storageKey) =>
      join(
        entriesRoot,
        checkedId(projectId, 'project'),
        checkedId(storageKey, 'entry'),
      ),
    retainedDir: (projectId, containerId) =>
      join(
        retainedRoot,
        checkedId(projectId, 'project'),
        checkedId(containerId, 'container'),
      ),
  };
}
