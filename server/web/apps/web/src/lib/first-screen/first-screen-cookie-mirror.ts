import type { RemoteControlSidebarTarget } from '@/components/remote-control/remote-control-target-types';

/**
 * The first-screen cookie writers, loaded on first use (CAN-3751). A mirror
 * is only read by the server on a later page load, so no page needs the
 * encoders in its first-load JavaScript. Writes run in the order they were
 * asked for: each waits on the same load.
 */
type CookieWriter = typeof import('./first-screen-cookie-writer');

let writer: Promise<CookieWriter> | null = null;

function withWriter(write: (module: CookieWriter) => void): void {
  writer ??= import('./first-screen-cookie-writer');
  writer.then(write, () => {
    // A failed load leaves today's client-side restore; the next write retries.
    writer = null;
  });
}

/** See `mirrorChatSelection` in the writer. */
export function mirrorChatSelectionSoon(
  accountKey: string | undefined,
  target: RemoteControlSidebarTarget | null,
): void {
  if (accountKey === undefined) return;
  withWriter((module) => module.mirrorChatSelection(accountKey, target));
}
