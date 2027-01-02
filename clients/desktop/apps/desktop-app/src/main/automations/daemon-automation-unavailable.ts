import { BRAND } from '@canopy/brand/current';
import { toCanopyClientError } from '@canopy/core-client';
import {
  canopyDaemonRefusal,
  canopyPathSharedWithAnotherAccount,
} from '@canopy/core-client/node';
import {
  isOwnerClaimNotOffered,
  isOwnerStillRunning,
  OWNER_STILL_RUNNING_MESSAGE,
} from '../canopy-runtime/daemon-owner-refusal';
import { isElectronW5HandoffPending } from '../canopy-runtime/electron-daemon-access';
import { daemonUnreachableReason } from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';

export const AUTOMATIONS_TRY_AGAIN =
  'Automations are unavailable. Try again shortly.';

export const AUTOMATIONS_NOT_OFFERED =
  "The app's background service doesn't offer this. Quit all copies of the app, then reopen it.";

const ANOTHER_VERSION =
  'The background service is from another version of the app. Quit all copies of the app, then reopen it.';

function refusedDaemonMessage(error: unknown): string | undefined {
  if (isElectronW5HandoffPending()) return undefined;
  switch (canopyDaemonRefusal(error)) {
    case 'version_skew':
      return ANOTHER_VERSION;
    case 'writer_held':
      return 'Another app holds the workspace records. Quit it, then restart this app.';
    case 'peer_held':
      return "The background service can't serve this app right now. Try again shortly, and quit any other copies of the app if it keeps failing.";
    default: {
      const { kind, message } = toCanopyClientError(error).payload;
      return kind === 'failed_precondition' && /protocol version/i.test(message)
        ? ANOTHER_VERSION
        : undefined;
    }
  }
}

export function automationsSetupFailureMessage(error: unknown): string {
  if (isOwnerStillRunning(error)) return OWNER_STILL_RUNNING_MESSAGE;
  if (isOwnerClaimNotOffered(error)) return AUTOMATIONS_NOT_OFFERED;
  if (daemonUnreachableReason(error) === 'security_policy_blocked')
    return "Your computer's security policy may be blocking the background service. Ask your IT team to allow the app, then restart it.";
  if (canopyPathSharedWithAnotherAccount(error))
    return "The app's data folder is shared with another account. Remove the other account's access to it, then restart the app.";
  const refusal = canopyDaemonRefusal(error);
  if (refusal === 'data_folder_mismatch')
    return "The app's data folder appears to have been copied or moved from another install, or its records can't be read. Keep that folder and any original or backup copies, and contact support.";
  if (refusal === 'endpoint_repair_required')
    return `Files left by an earlier run are blocking the background service. Run ${BRAND.cliName} daemon repair-endpoint in a terminal, then restart the app.`;
  const refused = refusedDaemonMessage(error);
  if (refused !== undefined) return refused;
  const { kind } = toCanopyClientError(error).payload;
  if (kind === 'capability_unavailable') return AUTOMATIONS_NOT_OFFERED;
  if (kind === 'unauthenticated')
    return "The background service didn't accept this app. Quit all copies of the app, then reopen it.";
  if (getElectronDaemonHealth().getHold() === 'restart_required')
    return 'Restart the app to start the background service.';
  return AUTOMATIONS_TRY_AGAIN;
}
