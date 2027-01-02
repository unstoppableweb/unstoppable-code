import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  hasCanopyCloudIdentityChanged,
  readCanopyCloudAccountWithStatus,
  subscribeCanopyCloudAccountChanges,
  type CanopyCloudAccountEntry,
} from '../lib/canopy-cloud-account-store';
import { sendToAllWindows } from '../lib/window-send';

export function broadcastCanopyCloudAccountChanges(
  send: (channel: string) => void = sendToAllWindows,
): () => void {
  let known: CanopyCloudAccountEntry | null | undefined;
  void readCanopyCloudAccountWithStatus().then(
    (read) => {
      if (known === undefined && read.status === 'ok') known = read.entry;
    },
    () => undefined,
  );
  return subscribeCanopyCloudAccountChanges((entry): void => {
    const previous = known;
    known = entry;
    if (previous !== undefined && !isNewSession(previous, entry)) return;
    send(IPC_CHANNELS.canopyCloudAccountChanged);
  });
}

function isNewSession(
  previous: CanopyCloudAccountEntry | null,
  next: CanopyCloudAccountEntry | null,
): boolean {
  if (previous === null || next === null) return previous !== next;
  return (
    hasCanopyCloudIdentityChanged(previous, next) ||
    previous.createdAt !== next.createdAt ||
    previous.authMode !== next.authMode ||
    previous.credentialSource !== next.credentialSource
  );
}
