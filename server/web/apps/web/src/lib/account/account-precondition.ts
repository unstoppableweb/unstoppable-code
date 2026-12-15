import 'server-only';
import { ACCOUNT_CHANGED_SERVER_CODE } from '@canopy/protocol/settings/account-precondition';

/**
 * Account → Appearance (CAN-9860): the account a read hands out, which every
 * save sends back. It is the user id the protected layout already gives the
 * browser, so it exposes nothing new, and it stays the same across sessions.
 */
export function loadedAccount(user: { readonly id: number }): string {
  return String(user.id);
}

/**
 * Refuses a save from a page loaded for another account than the session's,
 * before anything is written. The answer never repeats the request.
 */
export function refuseOtherAccount(
  user: { readonly id: number },
  account: string,
): Response | null {
  if (account === loadedAccount(user)) return null;
  return Response.json(
    {
      error: 'This page was loaded for another account',
      code: ACCOUNT_CHANGED_SERVER_CODE,
    },
    { status: 409 },
  );
}
