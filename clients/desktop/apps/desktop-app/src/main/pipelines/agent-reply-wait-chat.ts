import { setTimeout as delay } from 'node:timers/promises';
import {
  ChatStateUnreadableError,
  type ChatReplyWaitServices,
} from '@canopy/core-runtime/node/chat/reply-wait';
import type { ChatReadContext } from '../project-discovery/chat-target';
export {
  createChatReplyWaitDeps,
  locateInputInChat,
  type ChatReplyWaitServices,
} from '@canopy/core-runtime/node/chat/reply-wait';

const READ_ATTEMPTS = 3;
const READ_RETRY_MS = 200;

export async function desktopChatReplyWaitServices(
  context: ChatReadContext,
): Promise<ChatReplyWaitServices> {
  const [
    { getActiveChatInputProvider },
    { TranscriptReader },
    turns,
    { onDaemonChatScopeChanged },
  ] = await Promise.all([
    import('../services/active-chat-input'),
    import('../project-discovery/reads/transcript'),
    import('../services/daemon-chat-turn-outcome'),
    import('../services/daemon-chat-turn-ends'),
  ]);
  const { chatId, workspaceId: projectId, worktreeId } = context.scope;
  const scope = { projectId, worktreeId };
  const target = { ...scope, chatId };
  const readable = async <T>(read: () => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt += 1)
      try {
        return await read();
      } catch (error) {
        if (attempt >= READ_ATTEMPTS)
          throw new ChatStateUnreadableError(
            "The chat's committed state could not be read.",
            { cause: error },
          );
        await delay(READ_RETRY_MS * attempt);
      }
  };
  const observed = getActiveChatInputProvider({
    readSnapshot: ({ projectId: project, worktreeId: worktree }) =>
      turns.readDaemonTurnSnapshot({
        projectId: project,
        worktreeId: worktree,
      }),
  });
  return {
    chatState: {
      settledTurn: (turn) => turns.awaitedDaemonTurn(turn),
      hasTranscriptMessage: (of, chat, messageId) =>
        readable(() => turns.daemonHasTranscriptMessage(of, chat, messageId)),
      subscribe: (listener) =>
        onDaemonChatScopeChanged(scope, () => listener(scope)),
    },
    readSnapshot: () => readable(() => turns.readDaemonTurnSnapshot(scope)),
    activeInput: () =>
      turns.daemonActiveChatInput(target, () =>
        observed.getActiveChatInput(context.address),
      ),
    async latestSettledTurnId(): Promise<string | null | undefined> {
      const page = await readable(() =>
        new TranscriptReader(context).readPage({ view: 'turns' }),
      );
      const newestFirst = [...(page.turns ?? [])].sort(
        (left, right) => right.start - left.start || right.end - left.end,
      );
      for (const turn of newestFirst) {
        if (turn.complete) return turn.id;
        const end = await readable(() =>
          turns.recordedDaemonTurnEnd(target, turn.id),
        );
        if (end === 'ended') return turn.id;
        if (end === 'open') return undefined;
      }
      return null;
    },
  };
}
