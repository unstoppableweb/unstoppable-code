import { join } from 'node:path';
import { isValidId } from '@canopy/core-runtime/node/identifiers';

/*
 * CAN-9905: the cost index's own root, `<dataRoot>/cost-index/`. The daemon
 * is its only writer, on macOS, Linux and Windows. Live entries and the cost
 * kept for archived containers both live here, so nothing in Electron main's
 * workspace or archive folders is written for cost any more:
 *
 *   cost-index/checkpoint.json
 *   cost-index/legacy-import.json
 *   cost-index/entries/<projectId>/<storageKey>/
 *   cost-index/retained/<projectId>/<containerId>/
 *
 * The folders before this move (`<chat root>/cost/<storageKey>` and
 * `<chat root>/archived-containers/<containerId>/cost`) are only read, once,
 * by the legacy import; Electron main's own purge and deletion remove them.
 */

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
