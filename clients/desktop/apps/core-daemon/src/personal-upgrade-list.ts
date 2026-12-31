import { access, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { createCoreWorkspacePersonalUpgradeListModule } from '@canopy/core-runtime/node/workspace/personal-upgrade-list';

export async function countCommittedArchivedContainersForWorkspace(
  dataRoot: string,
  workspaceId: string,
): Promise<number> {
  if (!isValidId(workspaceId)) return 0;
  const archiveRoot = join(
    dataRoot,
    'workspaces',
    workspaceId,
    'archived-containers',
  );
  let entries;
  try {
    entries = await readdir(archiveRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !isValidId(entry.name)) continue;
    try {
      await access(join(archiveRoot, entry.name, 'container.json'));
      count += 1;
    } catch {
      // Manifest-less (uncommitted/janitor-pending) directories are invisible.
    }
  }
  return count;
}

export interface DaemonPersonalUpgradeListModuleOptions {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
}

export function createDaemonPersonalUpgradeListModule(
  options: DaemonPersonalUpgradeListModuleOptions,
): RuntimeModule {
  return createCoreWorkspacePersonalUpgradeListModule({
    dataRoot: options.dataRoot,
    pathFlavor: options.os === 'win32' ? 'win32' : 'posix',
    countArchivedContainers: (workspaceId) =>
      countCommittedArchivedContainersForWorkspace(
        options.dataRoot,
        workspaceId,
      ),
  });
}
