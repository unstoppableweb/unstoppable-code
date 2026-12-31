import { registerChatStateHandlers } from './chat-state';

/** A flipped host has no main service or main scope residency to pin. */
export function registerWindowChatState(
  mainPort: Parameters<typeof registerChatStateHandlers>[0] | null | undefined,
  getWindows: Parameters<typeof registerChatStateHandlers>[1],
  runtime: Parameters<typeof registerChatStateHandlers>[2],
): () => void {
  const daemonPort = runtime.dispatcher.daemonChatStatePort;
  const port = daemonPort ?? mainPort;
  if (!port) return (): void => undefined;
  return registerChatStateHandlers(
    port,
    getWindows,
    daemonPort ? { ...runtime, installScopePinProvider: undefined } : runtime,
  );
}
