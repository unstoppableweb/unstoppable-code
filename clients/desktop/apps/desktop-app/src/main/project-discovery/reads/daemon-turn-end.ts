import type { ChatReadContext } from '../chat-target';
import type { ReadPage, ReadTurn, TranscriptReader } from './transcript';

export async function endedInDaemon(
  {
    scope: { workspaceId, worktreeId, chatId },
  }: Pick<ChatReadContext, 'scope'>,
  turnId: string,
): Promise<boolean> {
  const { isChatStateConstructionAdmitted } =
    await import('../../services/chat-state-construction-gate');
  if (isChatStateConstructionAdmitted()) return false;
  const { recordedDaemonTurnEnd } =
    await import('../../services/daemon-chat-turn-outcome');
  const target = { projectId: workspaceId, worktreeId, chatId };
  const end = await recordedDaemonTurnEnd(target, turnId).catch(() => 'open');
  return end === 'ended';
}

export async function withFinalRows(
  reader: TranscriptReader,
  { page, turn }: { readonly page: ReadPage; readonly turn: ReadTurn },
): Promise<ReadPage> {
  return turn.complete ||
    turn.finalMessageIds.every((id) =>
      page.messages.some((message) => message.id === id),
    )
    ? page
    : reader.readPage({ before: turn.end });
}
