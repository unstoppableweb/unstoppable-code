import type { WorkerAgentTurnRunParams } from '@canopy/protocol/canopy-core';

interface StoppedMessage {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly messageId: string;
}

const REMEMBERED = 512;
const stopped = new Set<string>();

const keyOf = ({
  projectId,
  worktreeId,
  chatId,
  messageId,
}: StoppedMessage): string =>
  JSON.stringify([projectId, worktreeId, chatId, messageId]);

export function notePersonStoppedTurn(message: StoppedMessage): void {
  stopped.add(keyOf(message));
  for (const oldest of stopped) {
    if (stopped.size <= REMEMBERED) break;
    stopped.delete(oldest);
  }
}

export function takePersonStoppedTurn(message: StoppedMessage): boolean {
  return stopped.delete(keyOf(message));
}

export function codexTurnStoppedByPerson({
  scope,
  launch,
}: WorkerAgentTurnRunParams): boolean {
  return (
    launch !== undefined &&
    takePersonStoppedTurn({
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      chatId: scope.chatId,
      messageId: launch.prompt.messageId,
    })
  );
}
