import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  validWorkspaceId,
  type CoreArchiveHost,
} from '@canopy/core-runtime/node/archive/core-archive-list';
import {
  createDaemonArchiveWorkspaceNames,
  type CoreArchiveChatGetHandler,
} from '@canopy/core-runtime/node/archive/daemon-archive-reads';
import { readCommittedChatStateOfDirectory } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { validateId } from '@canopy/core-runtime/node/identifiers';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import { archivedChatPage } from '@canopy/desktop-shared/lib/chat-history-serialization';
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

function notFound(
  code: 'core.archive.container.notFound' | 'core.archive.chat.notFound',
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message,
    code,
    retry: { kind: 'never' },
  });
}

/**
 * `core.archive.chat.get` over the archive main writes (CAN-9908), with main's
 * answers: the container must be listed (unexpired), its chat is read from
 * its live tabs or archived chats, and the page is main's. The chats are read
 * from committed v2 storage through the lease-free view: nothing is migrated,
 * leased or repaired. A legacy archive is main's to migrate; main reads one
 * in process and never routes it here, so one is refused as unavailable.
 */
export function createDaemonArchiveChatGet(options: {
  readonly dataRoot: string;
  readonly host: Pick<CoreArchiveHost, 'list'>;
  readonly ownership: readonly StorageOwnershipRow[];
}): CoreArchiveChatGetHandler {
  const { dataRoot, host, ownership } = options;
  return async (params) => {
    const workspaceId = validWorkspaceId(params.workspaceId);
    const { archiveId, chatId } = params;
    const container = (await host.list(workspaceId)).find(
      (entry) => entry.id === archiveId,
    );
    if (!container)
      throw notFound(
        'core.archive.container.notFound',
        `Archived container ${archiveId} was not found in project ${workspaceId}.`,
      );
    // Main's reader refuses a restored container the same way (internal).
    if (container.restoredTo)
      throw new Error('Archived chat payloads have already been restored');
    validateId(archiveId, 'containerId');
    const dir = join(
      dataRoot,
      'workspaces',
      workspaceId,
      'archived-containers',
      archiveId,
    );
    const state = await readCommittedChatStateOfDirectory(
      dir,
      archiveId,
      {
        tabs: join(dir, 'chats.json'),
        archives: join(dir, 'chat-archives.json'),
        journal: join(dir, 'chat-journal.jsonl'),
      },
      ownership,
      { chatIds: [chatId], pageOnly: true },
    );
    if (!state)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'This archive is read by the desktop app until it migrates.',
        retry: { kind: 'never' },
      });
    const tab =
      state.tabsFile.tabs.find((entry) => entry.id === chatId) ??
      state.archivesFile.archived.find((entry) => entry.tab.id === chatId)?.tab;
    if (!tab)
      throw notFound(
        'core.archive.chat.notFound',
        `Archived chat ${chatId} was not found.`,
      );
    return {
      workspaceId,
      archiveId,
      chatId,
      ...archivedChatPage(tab, params.limit),
    };
  };
}
