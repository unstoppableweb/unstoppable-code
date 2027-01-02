import type { PersistedChatMessage } from '@canopy/desktop-shared/types';
import { desktopChatReader } from '../canopy-runtime/desktop-runtime-identity';
import { canonicalDaemonChatScope } from '../lib/cowork-migration-map';

const READER = desktopChatReader('transcript-tail');

const READ_ATTEMPTS = 3;

export async function readDaemonTranscriptTail(
  target: { projectId: string; worktreeId: string; chatId: string },
  enough: (messages: readonly PersistedChatMessage[], pages: number) => boolean,
): Promise<PersistedChatMessage[]> {
  const [{ getDesktopCanopyRuntime }, { daemonTranscriptPage }] =
    await Promise.all([
      import('../canopy-runtime/desktop-runtime-access'),
      import('../canopy-runtime/daemon-chat-view'),
    ]);
  const { projectId, worktreeId } = canonicalDaemonChatScope({
    projectId: target.projectId,
    worktreeId: target.worktreeId,
  });
  const scope = { workspaceId: projectId, worktreeId, chatId: target.chatId };
  const readBack = async (): Promise<PersistedChatMessage[]> => {
    let messages: PersistedChatMessage[] = [];
    let older: { before: number; transcriptRevision: number } | undefined;
    for (let pages = 1; ; pages += 1) {
      const page = daemonTranscriptPage(
        await getDesktopCanopyRuntime().query(
          'core.chat.transcript.page',
          { ...older, scope },
          { caller: READER },
        ),
      );
      const { before, transcriptRevision } = page;
      if (older && before !== undefined && before >= older.before)
        throw new Error('The transcript page did not advance');
      messages = [...page.messages, ...messages];
      if (before === undefined || enough(messages, pages)) return messages;
      older = { before, transcriptRevision };
    }
  };
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await readBack();
    } catch (error) {
      if (attempt >= READ_ATTEMPTS) throw error;
    }
  }
}
