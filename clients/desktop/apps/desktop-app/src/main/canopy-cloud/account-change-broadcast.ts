import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  hasCanopyCloudIdentityChanged,
  readCanopyCloudAccountWithStatus,
  subscribeCanopyCloudAccountChanges,
  type CanopyCloudAccountEntry,
} from '../lib/canopy-cloud-account-store';
import { sendToAllWindows } from '../lib/window-send';

/**
 * Tells every window when the signed-in account changes here in the main
 * process (CAN-8160). Settings and sign-in screens announce their own
 * changes in the renderer, but an App Advisor key save or the shared browser
 * sign-in changes the account without them.
 *
 * Only a change of identity is sent: a sign-in, a sign-out, another account,
 * or a new sign-in session for the same account. A refresh of the same
 * session's organizations, billing or profile also notifies the store's
 * listeners, and those windows reread on their own.
 */
export function broadcastCanopyCloudAccountChanges(
  send: (channel: string) => void = sendToAllWindows,
): () => void {
  // The account the windows last heard about; undefined until a conclusive
  // read (an unreadable store is no account), and any change before then is
  // sent.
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

/**
 * A sign-in session's identity: its account, when it was signed in, and
 * the kind of credential it holds (a manual key over a browser sign-in for
 * the same account keeps the sign-in time). A refreshed token keeps all
 * three.
 */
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
