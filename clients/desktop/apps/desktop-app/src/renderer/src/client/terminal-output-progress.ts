import type { TerminalOutputProgressEvent } from '@canopy/desktop-shared/types';

type ProgressListener = (event: TerminalOutputProgressEvent) => void;

const directListeners = new Set<ProgressListener>();

export function publishDirectTerminalOutputProgress(
  event: TerminalOutputProgressEvent,
): void {
  for (const listener of Array.from(directListeners)) listener(event);
}

export function onTerminalOutputProgress(
  listener: ProgressListener,
): () => void {
  directListeners.add(listener);
  const stopMain = window.api.terminal.onOutputProgress(listener);
  return (): void => {
    directListeners.delete(listener);
    stopMain();
  };
}
