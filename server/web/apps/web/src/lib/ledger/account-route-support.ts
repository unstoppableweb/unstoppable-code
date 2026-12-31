import { isLedgerEnabledForBrowserUser } from '@/lib/feature-flags/ledger';
import {
  getCurrentSessionUser,
  jsonError,
  type CurrentSessionUserResult,
} from '@/lib/session-user';
import { ledgerErrorResponse } from './errors';

type SessionReader = Extract<CurrentSessionUserResult, { ok: true }>['user'];

export const LEDGER_ACCOUNT_CACHE_CONTROL = 'private, no-store';

function noStore(response: Response): Response {
  response.headers.set('Cache-Control', LEDGER_ACCOUNT_CACHE_CONTROL);
  return response;
}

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
