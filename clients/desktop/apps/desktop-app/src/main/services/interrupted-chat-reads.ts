import type { PersistedChatMessage } from '@canopy/desktop-shared/types';
import { readChatTabsFile } from '../lib/chat-tabs-reader';
import { isChatStateConstructionAdmitted } from './chat-state-construction-gate';

export async function readInterruptedChatTranscript({
  projectId,
  worktreeId,
  chatId,
}: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): Promise<PersistedChatMessage[] | undefined> {
  if (isChatStateConstructionAdmitted()) {
    const file = await readChatTabsFile(projectId, worktreeId, {
      chatIds: [chatId],
      fullTranscript: true,
    });
    return file.tabs.find((tab) => tab.id === chatId)?.messages;
  }
  const [
    { getActiveDesktopRuntimeIfAccepting },
    { desktopChatReader },
    { daemonTranscriptPage },
  ] = await Promise.all([
    import('../canopy-runtime/desktop-runtime'),
    import('../canopy-runtime/desktop-runtime-identity'),
    import('../canopy-runtime/daemon-chat-view'),
  ]);
  const runtime = getActiveDesktopRuntimeIfAccepting();
  if (!runtime?.daemonChatStatePort)
    throw new Error('The desktop daemon is not reachable now.');
  const caller = desktopChatReader('chat-state-port');
  const scope = { workspaceId: projectId, worktreeId, chatId };
  const read = async (
    earlier: { before?: number; transcriptRevision?: number } = {},
  ): Promise<ReturnType<typeof daemonTranscriptPage>> =>
    daemonTranscriptPage(
      await runtime.query(
        'core.chat.transcript.page',
        { scope, ...earlier },
        { caller },
      ),
    );
  let page = await read();
  const { transcriptRevision } = page;
  const pages = [page.messages];
  while (page.before !== undefined && page.before > 0) {
    const { before } = page;
    page = await read({ before, transcriptRevision });
    if (
      page.transcriptRevision !== transcriptRevision ||
      (page.before ?? 0) >= before
    )
      throw new Error('The chat transcript changed while it was read.');
    pages.push(page.messages);
  }
  return pages.reverse().flat();
}
