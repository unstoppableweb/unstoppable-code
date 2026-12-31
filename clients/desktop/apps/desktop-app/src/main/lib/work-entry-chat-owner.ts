import { StorageWriteRefusedError } from '@canopy/core-runtime/storage';
import {
  readWorkEntriesFileStrict,
  readWorkEntryChatCatalog,
  resolveWorkEntryForChat,
} from './cowork-work-entries';

export type WorkEntryChatOwner = Awaited<
  ReturnType<typeof resolveWorkEntryForChat>
>;

export interface WorkEntrySearchProgress {
  answered(): void;
}

export async function findWorkEntryForChat(
  workspaceId: string,
  chatId: string,
  progress?: WorkEntrySearchProgress,
  options?: { readonly strict: boolean },
): Promise<WorkEntryChatOwner> {
  try {
    return await resolveWorkEntryForChat(
      workspaceId,
      chatId,
      options,
      progress,
    );
  } catch (error) {
    if (!(error instanceof StorageWriteRefusedError)) throw error;
    return findChatInSavedIndexes(workspaceId, chatId, progress);
  }
}

async function findChatInSavedIndexes(
  workspaceId: string,
  chatId: string,
  progress: WorkEntrySearchProgress | undefined,
): Promise<WorkEntryChatOwner> {
  const { entries } = await readWorkEntriesFileStrict(workspaceId);
  const failures: unknown[] = [];
  let archivedInEntryId: string | null = null;
  for (const { id } of [
    ...entries.filter((entry) => entry.id === chatId),
    ...entries.filter((entry) => entry.id !== chatId),
  ]) {
    try {
      const catalog = await readWorkEntryChatCatalog(workspaceId, id);
      if (catalog.liveChatIds.includes(chatId))
        return { entryId: id, archivedInEntryId: null };
      if (catalog.archives.some((archive) => archive.chatId === chatId))
        archivedInEntryId ??= id;
    } catch (error) {
      failures.push(error);
    }
    progress?.answered();
  }
  if (!archivedInEntryId && failures.length > 0) throw failures[0];
  return { entryId: null, archivedInEntryId };
}
