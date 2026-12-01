import {
  LEDGER_SYNC_LIMITS,
  LedgerSyncPushRequestSchema,
} from '@canopy/protocol/ledger-sync';
import { ledgerErrorResponse } from '@/lib/ledger/errors';
import { pushLedgerEvents } from '@/lib/ledger/push-service';
import {
  authenticateLedgerRequest,
  readLedgerRequest,
  requireLedgerIngest,
} from '@/lib/ledger/route-support';
import { v1Route } from '@/lib/observability/api-route';

export const POST = v1Route(
  'ledger/sync/push',
  async (request: Request): Promise<Response> => {
    const user = await authenticateLedgerRequest(request);
    if (user instanceof Response) return user;
    try {
      await requireLedgerIngest();
      const body = await readLedgerRequest(
        request,
        LEDGER_SYNC_LIMITS.pushRequestMaxBytes,
        LedgerSyncPushRequestSchema,
      );
      return Response.json(await pushLedgerEvents(user, body));
    } catch (error) {
      return ledgerErrorResponse(error);
    }
  },
);
