import { sep } from 'node:path';

export interface PairedChatCopies {
  readonly chatIds: readonly string[];
  readonly createdAt: number;
  readonly incomplete: boolean;
  readonly ownSessionId?: string;
}

export async function readPairedChatCopies(
  request: unknown,
): Promise<PairedChatCopies | null> {
  if (
    typeof request !== 'object' ||
    request === null ||
    !('projectId' in request) ||
    !('worktreeId' in request) ||
    !('chatId' in request) ||
    typeof request.projectId !== 'string' ||
    typeof request.worktreeId !== 'string' ||
    typeof request.chatId !== 'string'
  )
    return null;
  try {
    const { readChatCopySourcesOnDaemon } =
      await import('../../canopy-runtime/daemon-chat-copy-sources-route');
    const chat = await readChatCopySourcesOnDaemon(
      request.projectId,
      request.worktreeId,
      request.chatId,
    );
    return (
      chat && {
        chatIds: chat.chatIds,
        createdAt: Date.parse(chat.createdAt),
        incomplete: chat.incomplete === true,
        ...(chat.ownSessionId !== undefined && {
          ownSessionId: chat.ownSessionId,
        }),
      }
    );
  } catch {
    return null;
  }
}

export async function pairedReaderMaySeeRun(
  request: unknown,
  runDir: string,
): Promise<boolean> {
  const copies = await readPairedChatCopies(request);
  if (!copies) return false;
  if (!copies.incomplete) return true;
  const folders = runDir.split(sep);
  return folders[folders.length - 4] === copies.ownSessionId;
}
