import { join } from 'node:path';
import type { CoreArchiveHost } from '@canopy/core-runtime/node/archive/core-archive-list';
import { createDaemonArchiveWorkspaceNames } from '@canopy/core-runtime/node/archive/daemon-archive-reads';
import { validateId } from '@canopy/core-runtime/node/identifiers';
import { isArchivedContainerExpired } from '@canopy/desktop-shared/lib/archive-retention';
import { toArchivedContainerSummary } from '@canopy/desktop-shared/lib/archived-container-contracts';
import {
  listArchivedContainerManifestsIn,
  readArchivedContainerManifestFile,
} from '@canopy/desktop-shared/node/archive/archived-container-manifest-reader';

/**
 * The archive Electron main writes, read under the same data root with the
 * manifest reader main uses (CAN-4098). It writes nothing: an expired
 * container is left for main's retention sweep and no disk usage is measured.
 */
export function createDaemonArchiveListHost(options: {
  /** The canonical data root the daemon serves. */
  readonly dataRoot: string;
  /** The clock the expiry filter reads; `Date.now` by default. */
  readonly now?: () => number;
}): CoreArchiveHost {
  const { dataRoot } = options;
  const now = options.now ?? Date.now;
  const archiveRoot = (workspaceId: string): string => {
    validateId(workspaceId, 'workspaceId');
    return join(dataRoot, 'workspaces', workspaceId, 'archived-containers');
  };
  const manifestPath = (workspaceId: string, containerId: string): string => {
    validateId(containerId, 'containerId');
    return join(archiveRoot(workspaceId), containerId, 'container.json');
  };
  return {
    async list(workspaceId) {
      const at = now();
      const manifests = await listArchivedContainerManifestsIn(
        workspaceId,
        archiveRoot,
        (projectId, containerId) =>
          readArchivedContainerManifestFile(
            projectId,
            containerId,
            manifestPath(projectId, containerId),
          ),
      );
      return manifests
        .filter((manifest) => !isArchivedContainerExpired(manifest, at))
        .map(toArchivedContainerSummary);
    },
    workspaceName: createDaemonArchiveWorkspaceNames(dataRoot),
  };
}
