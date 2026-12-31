import {
  LEDGER_MIRROR_GLOBAL_READ_VERSION,
  LEDGER_SYNC_LIMITS,
  LedgerMirrorSearchRequestSchema,
  LedgerMirrorSearchRequestV2Schema,
} from '@canopy/protocol/ledger-sync';
import { ledgerAccountRead } from '@/lib/ledger/account-route-support';
import {
  ledgerMirrorOperationsEnabled,
  readLedgerRequest,
} from '@/lib/ledger/route-support';
import { searchLedgerMirror } from '@/lib/ledger/search-service';
import { accountRoute } from '@/lib/observability/api-route';

export const POST = accountRoute(
  'ledger/search',
  (request: Request): Promise<Response> =>
    ledgerAccountRead(request, async (reader) => {
      if (ledgerMirrorOperationsEnabled(request)) {
        return searchLedgerMirror(
          reader,
          await readLedgerRequest(
            request,
            LEDGER_SYNC_LIMITS.requestMaxBytes,
            LedgerMirrorSearchRequestV2Schema,
          ),
          new Date(),
          {
            readVersion: LEDGER_MIRROR_GLOBAL_READ_VERSION,
            includeOwnScopes: true,
            operations: true,
          },
        );
      }
      return searchLedgerMirror(
        reader,
        await readLedgerRequest(
          request,
          LEDGER_SYNC_LIMITS.requestMaxBytes,
          LedgerMirrorSearchRequestSchema,
        ),
        new Date(),
        {
          readVersion: LEDGER_MIRROR_GLOBAL_READ_VERSION,
          includeOwnScopes: true,
        },
      );
    }),
);
