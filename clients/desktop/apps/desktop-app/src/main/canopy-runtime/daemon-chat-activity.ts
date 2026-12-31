export interface DaemonChatActivityScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface DaemonChatActivityListener {
  readonly connected: () => void;
  readonly changed: (scope: DaemonChatActivityScope) => void;
}

let listener: DaemonChatActivityListener | null = null;
let everConnected = false;

export function setDaemonChatActivityListener(
  next: DaemonChatActivityListener | null,
): void {
  listener = next;
  if (everConnected) next?.connected();
}

export function noteDaemonChatConnected(): void {
  everConnected = true;
  listener?.connected();
}

export function noteDaemonChatChange(scope: DaemonChatActivityScope): void {
  listener?.changed(scope);
}
