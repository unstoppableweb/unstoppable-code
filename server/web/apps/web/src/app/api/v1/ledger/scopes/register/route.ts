import {
  LEDGER_SYNC_LIMITS,
  LedgerScopeRegisterRequestSchema,
} from '@canopy/protocol/ledger-sync';
import { ledgerErrorResponse } from '@/lib/ledger/errors';
import { registerLedgerScope } from '@/lib/ledger/register-service';
import {
  authenticateLedgerRequest,
  readLedgerRequest,
  requireLedgerIngest,
} from '@/lib/ledger/route-support';
import { v1Route } from '@/lib/observability/api-route';

export const POST = v1Route(
  'ledger/scopes/register',
  async (request: Request): Promise<Response> => {
    const user = await authenticateLedgerRequest(request);
    if (user instanceof Response) return user;
    try {
      await requireLedgerIngest();
      const body = await readLedgerRequest(
        request,
        LEDGER_SYNC_LIMITS.requestMaxBytes,
        // Version 1 registers a task scope and version 2 a global one; a
        // version that does not match its scope kind is not the contract.
        LedgerScopeRegisterRequestSchema,
      );
      return Response.json(await registerLedgerScope(user, body));
    } catch (error) {
      return ledgerErrorResponse(error);
    }
  },
);
