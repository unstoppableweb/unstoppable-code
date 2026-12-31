import 'server-only';
import { ACCOUNT_CHANGED_SERVER_CODE } from '@canopy/protocol/settings/account-precondition';

export function loadedAccount(user: { readonly id: number }): string {
  return String(user.id);
}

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
