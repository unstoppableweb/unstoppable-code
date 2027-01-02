export interface RunningSecretCommandScope {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

const running = new Map<string, Set<() => void>>();

function chatKey(scope: RunningSecretCommandScope): string {
  return [scope.projectId, scope.worktreeId, scope.chatId].join('\0');
}

export function registerRunningSecretCommand(
  scope: RunningSecretCommandScope,
  stop: () => void,
): () => void {
  const key = chatKey(scope);
  const stops = running.get(key) ?? new Set<() => void>();
  stops.add(stop);
  running.set(key, stops);
  return () => {
    stops.delete(stop);
    if (!stops.size && running.get(key) === stops) running.delete(key);
  };
}

export function stopRunningSecretCommands(
  scope: RunningSecretCommandScope,
): void {
  for (const stop of [...(running.get(chatKey(scope)) ?? [])]) {
    try {
      stop();
    } catch {}
  }
}
