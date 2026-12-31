import type { TerminalOutputProgressEvent } from '@canopy/desktop-shared/types';

type ProgressListener = (event: TerminalOutputProgressEvent) => void;

const directListeners = new Set<ProgressListener>();

/** Bytes this window's router read on its own connection (CAN-8071). */
export function publishDirectTerminalOutputProgress(
  event: TerminalOutputProgressEvent,
): void {
  for (const listener of Array.from(directListeners)) listener(event);
}

/**
 * Output progress for a daemon terminal this window reads itself, so it
 * gets no bytes from main: at once from its own stream, and from main's
 * byte-free push, which follows the daemon's events stream by up to about a
 * second. Listeners order by `seq` or read any call as fresh bytes.
 */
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
