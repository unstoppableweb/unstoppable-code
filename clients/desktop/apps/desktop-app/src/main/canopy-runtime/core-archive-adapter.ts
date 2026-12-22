import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type CanopyHandlerContext } from '@canopy/core-runtime';
import type {
  ArchiveContainerSummary,
  ArchiveChatGetResult,
} from '@canopy/protocol/canopy-core';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations/keyed-outcomes';
import { archivedChatPage } from '@canopy/desktop-shared/lib/chat-history-serialization';
import type {
  ArchivedContainerSummary,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import type { DesktopDomainAdapter } from './desktop-runtime';
import { withDaemonArchiveListRead } from '../lib/daemon-archive-list-route';
import {
  answerWorkspaceLifecycleProjection,
  takeWorkspaceLifecycleProjection,
} from './workspace-lifecycle-dispatch';
import {
  createCoreArchiveListQueries,
  nameOf,
  notServed,
  toArchiveContainerSummary,
  validWorkspaceId,
} from '@canopy/core-runtime/node/archive/core-archive-list';

/** The archive owners behind `core.archive.*`; tests inject them. */
export interface CoreArchiveHost {
  list(workspaceId: string): Promise<ArchivedContainerSummary[]>;
  /** The project's name, or null when the index has no such project. */
  workspaceName(workspaceId: string): Promise<string | null>;
  /** The chat among the container's chats and archived chats, or null. */
  readChat(
    workspaceId: string,
    archiveId: string,
    chatId: string,
  ): Promise<PersistedChatTab | null>;
  setLocked(
    workspaceId: string,
    archiveId: string,
    locked: boolean,
  ): Promise<ArchivedContainerSummary>;
}

const desktopArchiveHost: CoreArchiveHost = {
  list: async (workspaceId) =>
    (await import('../lib/archived-containers')).listArchivedContainers(
      workspaceId,
    ),
  workspaceName: async (workspaceId) =>
    (
      await (
        await import('../lib/sidebar-items')
      ).readWorkspaceIndexEntry(workspaceId)
    )?.name ?? null,
  readChat: async (workspaceId, archiveId, chatId) => {
    const { readArchivedContainerChats, readArchivedContainerChatArchives } =
      await import('../lib/archived-containers');
    const [chats, archives] = await Promise.all([
      readArchivedContainerChats(workspaceId, archiveId, {
        chatIds: [chatId],
        pageOnly: true,
      }),
      readArchivedContainerChatArchives(workspaceId, archiveId, {
        chatIds: [chatId],
        pageOnly: true,
      }),
    ]);
    return (
      chats.tabs.find((tab) => tab.id === chatId) ??
      archives.archived.find((entry) => entry.tab.id === chatId)?.tab ??
      null
    );
  },
  setLocked: async (workspaceId, archiveId, locked) =>
    (await import('../lib/archived-containers')).setArchivedContainerLocked(
      workspaceId,
      archiveId,
      locked,
    ),
};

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

/** Only this desktop's own callers read or lock its archive. */
function ownAuthority(context: CanopyHandlerContext): void {
  if (context.caller.authorityId !== LOCAL_DESKTOP_AUTHORITY_ID)
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: "Only this desktop's own archive answers.",
      code: 'core.archive.foreignAuthority',
      retry: { kind: 'never' },
    });
}

/** The project's live container, or not_found: never another project's. */
async function containerOf(
  host: CoreArchiveHost,
  workspaceId: string,
  archiveId: string,
): Promise<ArchivedContainerSummary> {
  const container = (await host.list(validWorkspaceId(workspaceId))).find(
    (entry) => entry.id === archiveId,
  );
  if (!container)
    throw notFound(
      'core.archive.container.notFound',
      `Archived container ${archiveId} was not found in project ${workspaceId}.`,
    );
  return container;
}

/**
 * `core.archive.container.list`, `core.archive.chat.get` and
 * `core.archive.container.update` on the desktop dispatcher (CAN-6007), over
 * the owners the window's archive handlers call.
 */
export function createCoreArchiveAdapter(
  host: CoreArchiveHost = desktopArchiveHost,
): DesktopDomainAdapter {
  const updates = new KeyedOutcomes<{ container: ArchiveContainerSummary }>({
    reusedError: (): CanopyOperationError =>
      new CanopyOperationError({
        kind: 'conflict',
        message: 'This idempotency key was used with other parameters.',
        retry: { kind: 'never' },
      }),
  });
  const adapter: DesktopDomainAdapter = {
    queries: {
      'core.archive.container.list': createCoreArchiveListQueries(
        host,
        ownAuthority,
      ).queries['core.archive.container.list'],
      'core.archive.chat.get': async (
        params,
        context,
      ): Promise<ArchiveChatGetResult> => {
        ownAuthority(context);
        await containerOf(host, params.workspaceId, params.archiveId);
        const tab = await host.readChat(
          params.workspaceId,
          params.archiveId,
          params.chatId,
        );
        if (!tab)
          throw notFound(
            'core.archive.chat.notFound',
            `Archived chat ${params.chatId} was not found.`,
          );
        return {
          workspaceId: params.workspaceId,
          archiveId: params.archiveId,
          chatId: params.chatId,
          ...archivedChatPage(tab, params.limit),
        };
      },
    },
    instructions: {
      'core.archive.container.update': (params, context) => {
        ownAuthority(context);
        // CAN-9252: the window's lock answers from its own request, before
        // the archive list below (which can purge and measure) is read.
        const projection = takeWorkspaceLifecycleProjection(
          'core.archive.container.update',
        );
        if (projection) return answerWorkspaceLifecycleProjection(projection);
        // The preimage is produced under the archive locks by this host,
        // never accepted from a dispatcher caller.
        if (params.prepared !== undefined)
          throw notServed('prepared', 'Archive preparation is internal.');
        if (params.expectedRevision !== undefined)
          throw notServed(
            'expectedRevision',
            'This desktop keeps no revision per archived container.',
          );
        return updates.run(context, params, async () => {
          // Keep the direct caller's typed not-found result. The host then
          // prepares the exact target for the daemon under the archive locks.
          await containerOf(host, params.workspaceId, params.archiveId);
          return {
            container: toArchiveContainerSummary(
              await host.setLocked(
                params.workspaceId,
                params.archiveId,
                params.locked,
              ),
              params.workspaceId,
              await nameOf(host, params.workspaceId),
            ),
          };
        });
      },
    },
  };
  // CAN-4098, CAN-9908: the desktop host's list and chat reads are routed to
  // the daemon where selected.
  return host === desktopArchiveHost
    ? withDaemonArchiveListRead(adapter)
    : adapter;
}
