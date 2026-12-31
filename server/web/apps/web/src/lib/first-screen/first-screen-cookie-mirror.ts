import type { RemoteControlSidebarTarget } from '@/components/remote-control/remote-control-target-types';

type CookieWriter = typeof import('./first-screen-cookie-writer');

let writer: Promise<CookieWriter> | null = null;

function withWriter(write: (module: CookieWriter) => void): void {
  writer ??= import('./first-screen-cookie-writer');
  writer.then(write, () => {
    writer = null;
  });
}

export function mirrorChatSelectionSoon(
  accountKey: string | undefined,
  target: RemoteControlSidebarTarget | null,
): void {
  if (accountKey === undefined) return;
  withWriter((module) => module.mirrorChatSelection(accountKey, target));
}
