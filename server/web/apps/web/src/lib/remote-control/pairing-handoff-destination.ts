import { CHAT_PAGE } from '@/lib/account-api-contracts';
import { CALLBACK_URL_PARAM } from '@/lib/callback-url';

export const REMOTE_CONTROL_PAIRING_DIALOG_PATH = `${CHAT_PAGE}?pair=1`;

export function resolveRemoteControlPairingDestination(
  viewer: { isAnonymous: boolean } | null,
): string {
  if (viewer !== null && !viewer.isAnonymous) {
    return REMOTE_CONTROL_PAIRING_DIALOG_PATH;
  }
  const params = new URLSearchParams({
    [CALLBACK_URL_PARAM]: REMOTE_CONTROL_PAIRING_DIALOG_PATH,
  });
  return `/login?${params.toString()}`;
}
