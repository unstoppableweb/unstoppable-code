import { readChatTurnRemote } from '../../canopy-runtime/daemon-chat-turn-origin-route';
import { isTerminalRemotePending } from './terminal-input-origin';

export async function readTurnOrigin(
  chat: { projectId: string; worktreeId: string; chatId: string },
  signal?: AbortSignal,
): Promise<'local' | 'remote' | 'unknown'> {
  if (isTerminalRemotePending(chat)) return 'remote';
  let remote: unknown;
  try {
    const { localMainHostedTurn, mainKnowsRemoteInput } =
      await import('../../canopy-runtime/daemon-chat-provider-event-route');
    if (mainKnowsRemoteInput(chat)) return 'remote';
    const local = localMainHostedTurn(chat);
    remote = await readChatTurnRemote(
      chat,
      async () => {
        const { getChatStateService } =
          await import('../../services/chat-state-access');
        return getChatStateService().turnHasRemoteInput(chat);
      },
      signal,
      () => local !== undefined && localMainHostedTurn(chat) === local,
    );
    if (mainKnowsRemoteInput(chat)) return 'remote';
  } catch {
    return 'unknown';
  }
  if (remote === true || isTerminalRemotePending(chat)) return 'remote';
  return remote === false ? 'local' : 'unknown';
}

export async function isRemoteTurn(
  chat: { projectId: string; worktreeId: string; chatId: string },
  signal?: AbortSignal,
): Promise<boolean> {
  return (await readTurnOrigin(chat, signal)) !== 'local';
}
