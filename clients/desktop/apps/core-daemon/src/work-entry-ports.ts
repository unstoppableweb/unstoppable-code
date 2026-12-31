import { join } from 'node:path';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import {
  createW5WorkEntryHost,
  type W5WorkEntryHost,
  type W5WorkEntryHostDeps,
} from '@canopy/core-runtime/node/work-entries/daemon-host';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { isCustomBotProject } from '@canopy/protocol/chat-targets';
import { daemonBotStorageAuthority } from './chat-repository-port';

export function daemonWorkEntries(dataRoot: string): W5WorkEntryHostDeps {
  const bots = daemonBotStorageAuthority(dataRoot);
  return {
    appWorkspacesRoot: join(dataRoot, 'app-workspaces'),
    rename: renameWithRetry,
    guardBotStorage: (workspaceId, targets) =>
      bots.guardStorage(workspaceId, targets),
  };
}

export type DaemonWorkEntryList =
  W5WorkEntryHost['handlers']['core.workEntry.list'];

export function daemonWorkEntryList(dataRoot: string): DaemonWorkEntryList {
  const root = join(dataRoot, 'workspaces');
  const manifests = createW5RecordImageReaders({
    root: () => root,
    store: { read: readNodeW5File },
  }).manifest();
  return createW5WorkEntryHost({
    ...daemonWorkEntries(dataRoot),
    root,
    readManifest: (workspaceId) => manifests.read(workspaceId),
    isIndexed: () => Promise.resolve(null),
    orderGroups: ({ groups }) => groups,
  }).handlers['core.workEntry.list'];
}

export function daemonWorkEntryAutoDeleteBotGuard(
  dataRoot: string,
): (workspaceId: string, targets: readonly string[]) => Promise<void> {
  const bots = daemonBotStorageAuthority(dataRoot);
  return (workspaceId, targets) =>
    isCustomBotProject(workspaceId)
      ? bots.guardStorage(workspaceId, targets)
      : Promise.resolve();
}
