import { CanopyOperationError, type RuntimeModule } from '@canopy/core-runtime';
import { readCommittedChatIndexes } from '@canopy/core-runtime/node/chat/storage/chat-storage-read';
import type {
  DaemonCloudAccountServices,
  DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  createCorePublicationCommentWritesModule,
  type SharedRunCommentChat,
} from '@canopy/core-runtime/node/publication/run-comment-writes';
import { resolveDaemonChatLegacyPaths } from './chat-host-ports';
import { assertDerivedChatStorageConfined } from './chat-host-reads';

/*
 * CAN-10301 (A1): core.publication.comment.create, .reply and .update on
 * core-daemon, over the CAN-6997 Cloud account request port. A chat names
 * its hosted run through its committed share metadata, read without a scope
 * lease: Electron main commits that metadata before it acknowledges a share,
 * and stays the chat store's only writer. A scope this daemon does not serve,
 * or one still in the legacy (v1) format that only main migrates, is
 * `capability_unavailable` before anything is sent: a typed failure, never an
 * in-process write (a Known limit of CAN-10301).
 */

function unservedScope(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'capability_unavailable',
      message: 'This chat is not served by the background service.',
      details: { reason: 'chat_scope_unserved' },
      retry: { kind: 'never' },
    },
    cause,
  );
}

/** The hosted run id in a chat's committed share metadata, or null. */
async function committedSharedRun(
  dataRoot: string,
  chat: SharedRunCommentChat,
): Promise<string | null> {
  let read: Awaited<ReturnType<typeof readCommittedChatIndexes>>;
  try {
    await assertDerivedChatStorageConfined(dataRoot, {
      workspaceId: chat.projectId,
      worktreeId: chat.worktreeId,
    });
    read = await readCommittedChatIndexes(
      resolveDaemonChatLegacyPaths(chat.projectId, chat.worktreeId),
    );
  } catch (error) {
    throw unservedScope(error);
  }
  // A legacy scope: main migrates it on its own read.
  if (!read) throw unservedScope(undefined);
  const tab = read.live.tabs.find((candidate) => candidate.id === chat.chatId);
  return tab?.sharedRun?.externalId ?? null;
}

export function createDaemonPublicationCommentsModule(
  cloudAccount: DaemonCloudAccountServices,
  cloud: DaemonCloudEndpoint,
  dataRoot: string,
): RuntimeModule {
  return createCorePublicationCommentWritesModule({
    requests: cloudAccount.requests,
    apiPrefix: `/api/v1/${cloud.apiNamespace}`,
    supports: async (capability) => {
      const read = await cloudAccount.authority.read();
      const capabilities =
        read.kind === 'ok' ? read.record?.entry.capabilities : undefined;
      // No list to check: the route answers for itself.
      return Array.isArray(capabilities)
        ? capabilities.includes(capability)
        : null;
    },
    sharedRun: (chat) => committedSharedRun(dataRoot, chat),
  });
}
