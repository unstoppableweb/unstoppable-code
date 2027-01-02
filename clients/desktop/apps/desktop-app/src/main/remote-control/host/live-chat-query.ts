import { getDesktopCanopyRuntime } from '../../canopy-runtime/desktop-runtime-access';
import { desktopChatReader } from '../../canopy-runtime/desktop-runtime-identity';
import { readArchivedContainerChatInDaemon } from '../../lib/daemon-archive-list-route';
import { validateId } from '../../lib/validation';

const LIVENESS_READER = desktopChatReader('paired-chat-liveness');

export const LIVE_CHAT_QUERY_TIMEOUT_MS = 10_000;

interface TaskChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export async function findChatOfTask({
  projectId,
  worktreeId,
  chatId,
}: TaskChat): Promise<'live' | 'archived' | null> {
  try {
    validateId(projectId, 'projectId');
    validateId(worktreeId, 'worktreeId');
    validateId(chatId, 'chatId');
    const snapshot = await getDesktopCanopyRuntime().query(
      'core.chat.snapshot.get',
      { scope: { workspaceId: projectId, worktreeId }, chatId },
      {
        caller: LIVENESS_READER,
        signal: AbortSignal.timeout(LIVE_CHAT_QUERY_TIMEOUT_MS),
      },
    );
    if (
      snapshot.workspaceId !== projectId ||
      snapshot.worktreeId !== worktreeId
    )
      return null;
    if (snapshot.tabs.items.some((tab) => tab.chatId === chatId)) return 'live';
    return snapshot.archives.some((archive) => archive.chatId === chatId)
      ? 'archived'
      : null;
  } catch {
    return null;
  }
}

export async function findChatOfArchive(
  { projectId, worktreeId, chatId }: TaskChat,
  archiveId: string,
): Promise<'archived' | null> {
  try {
    validateId(projectId, 'projectId');
    validateId(archiveId, 'archivedContainerId');
    validateId(chatId, 'chatId');
    if (archiveId !== worktreeId) return null;
    const list = await readArchivedContainerChatInDaemon(
      projectId,
      archiveId,
      'core.archive.chat.summaries.list',
      (client) =>
        client.query(
          'core.archive.chat.summaries.list',
          { workspaceId: projectId, archiveId },
          { signal: AbortSignal.timeout(LIVE_CHAT_QUERY_TIMEOUT_MS) },
        ),
    );
    return list?.chats.some((chat) => chat.chatId === chatId)
      ? 'archived'
      : null;
  } catch {
    return null;
  }
}

export async function isLiveChatOfTask(scope: TaskChat): Promise<boolean> {
  return (await findChatOfTask(scope)) === 'live';
}
