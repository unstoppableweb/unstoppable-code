import { isE2eBuild } from './e2e-gate';

const liveInjectedTurns = new Map<string, Set<string>>();

function scopeKey(projectId: string, worktreeId: string): string {
  return JSON.stringify([projectId, worktreeId]);
}

export function setE2eInjectedTurnLive(
  scope: { projectId: string; worktreeId: string; chatId: string },
  live: boolean,
): void {
  if (!isE2eBuild()) return;
  const key = scopeKey(scope.projectId, scope.worktreeId);
  const chatIds = liveInjectedTurns.get(key) ?? new Set<string>();
  if (live) chatIds.add(scope.chatId);
  else chatIds.delete(scope.chatId);
  if (chatIds.size > 0) liveInjectedTurns.set(key, chatIds);
  else liveInjectedTurns.delete(key);
}

export function getE2eInjectedLiveTurnChatIds(
  projectId: string,
  worktreeId: string,
): string[] {
  if (!isE2eBuild()) return [];
  return Array.from(
    liveInjectedTurns.get(scopeKey(projectId, worktreeId)) ?? [],
  );
}
