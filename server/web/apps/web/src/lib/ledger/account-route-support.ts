import { isLedgerEnabledForBrowserUser } from '@/lib/feature-flags/ledger';
import {
  getCurrentSessionUser,
  jsonError,
  type CurrentSessionUserResult,
} from '@/lib/session-user';
import { ledgerErrorResponse } from './errors';

/*
 * The browser-session transport of the web Feed's mirror reads
 * (`/api/account/ledger/*`, CAN-4545). The desktop's bearer routes under
 * `/api/v1/ledger/*` stay as they are; these read the same services for the
 * signed-in browser account, always at read version 2. Every answer, refusals
 * included, is private and never stored.
 */

type SessionReader = Extract<CurrentSessionUserResult, { ok: true }>['user'];

/** `Cache-Control` of every answer: entries are the account's own data. */
export const LEDGER_ACCOUNT_CACHE_CONTROL = 'private, no-store';

function noStore(response: Response): Response {
  response.headers.set('Cache-Control', LEDGER_ACCOUNT_CACHE_CONTROL);
  return response;
}

/**
 * Runs a Feed read for the signed-in account. A missing session, an inactive
 * account or a pending two-factor check answer as every account route does.
 * With `canopy-ledger-enabled` off the route answers as an unknown route
 * would. A mirror refusal is a `LedgerSyncErrorResponse`; anything else is
 * rethrown, so the platform answers 500.
 */
export async function ledgerAccountRead(
  request: Request,
  read: (reader: SessionReader) => Promise<unknown>,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return noStore(auth.response);
  if (!(await isLedgerEnabledForBrowserUser(auth.user))) {
    return noStore(jsonError(404, 'Not found'));
  }
  try {
    return noStore(Response.json(await read(auth.user)));
  } catch (error) {
    return noStore(ledgerErrorResponse(error));
  }
}
