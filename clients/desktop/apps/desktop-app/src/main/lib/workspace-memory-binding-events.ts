type Listener = (workspaceId: string) => void;

const listeners = new Set<Listener>();

export function onWorkspaceMemoryBindingChanged(
  listener: Listener,
): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function notifyWorkspaceMemoryBindingChanged(workspaceId: string): void {
  for (const listener of listeners) listener(workspaceId);
}
