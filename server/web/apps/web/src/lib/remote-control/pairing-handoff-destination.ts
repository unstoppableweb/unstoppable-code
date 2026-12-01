import { CHAT_PAGE } from '@/lib/account-api-contracts';
import { CALLBACK_URL_PARAM } from '@/lib/callback-url';

/**
 * The `/chat` deep link that opens the pairing dialog on arrival (CAN-2357).
 * The scanned QR code's pairing hand-off (CAN-2938) always ends here.
 */
export const REMOTE_CONTROL_PAIRING_DIALOG_PATH = `${CHAT_PAGE}?pair=1`;

/**
 * Where `/portal/pair` sends a phone after stashing the scanned code.
 *
 * A signed-in account goes straight to the pairing dialog. Everyone else —
 * signed out, or a browser guest, who has no Remote Control entitlement —
 * signs in first and returns to the same dialog through `callbackURL`. The
 * destination never carries the code: it rides in the tab's sessionStorage.
 * Account status gates (pending, inactive, two-factor) stay with the
 * protected layout that serves `/chat`.
 */
export function resolveRemoteControlPairingDestination(
  viewer: { isAnonymous: boolean } | null,
): string {
  if (viewer !== null && !viewer.isAnonymous) {
    return REMOTE_CONTROL_PAIRING_DIALOG_PATH;
  }
  // Same `/login?callbackURL=<path>` shape `protectedRouteLoginPath` builds;
  // that helper lives beside the server-only session gate, so it is not
  // imported here.
  const params = new URLSearchParams({
    [CALLBACK_URL_PARAM]: REMOTE_CONTROL_PAIRING_DIALOG_PATH,
  });
  return `/login?${params.toString()}`;
}
