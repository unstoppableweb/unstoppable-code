import {
  LEDGER_SYNC_LIMITS,
  LedgerMirrorSearchRequestSchema,
  LedgerMirrorSearchRequestV2Schema,
} from '@canopy/protocol/ledger-sync';
import { ledgerErrorResponse } from '@/lib/ledger/errors';
import {
  authenticateLedgerRequest,
  ledgerMirrorOperationsEnabled,
  ledgerReadVersion,
  readLedgerRequest,
} from '@/lib/ledger/route-support';
import { searchLedgerMirror } from '@/lib/ledger/search-service';
import { v1Route } from '@/lib/observability/api-route';

export const POST = v1Route(
  'ledger/search',
  async (request: Request): Promise<Response> => {
    const user = await authenticateLedgerRequest(request);
    if (user instanceof Response) return user;
    try {
      const readVersion = ledgerReadVersion(request);
      const operations = ledgerMirrorOperationsEnabled(request);
      if (operations) {
        const body = await readLedgerRequest(
          request,
          LEDGER_SYNC_LIMITS.requestMaxBytes,
          LedgerMirrorSearchRequestV2Schema,
        );
        return Response.json(
          await searchLedgerMirror(user, body, new Date(), {
            operations: true,
            readVersion,
          }),
        );
      }
      const body = await readLedgerRequest(
        request,
        LEDGER_SYNC_LIMITS.requestMaxBytes,
        LedgerMirrorSearchRequestSchema,
      );
      return Response.json(
        await searchLedgerMirror(user, body, new Date(), {
          operations: false,
          readVersion,
        }),
      );
    } catch (error) {
      return ledgerErrorResponse(error);
    }
  },
);
