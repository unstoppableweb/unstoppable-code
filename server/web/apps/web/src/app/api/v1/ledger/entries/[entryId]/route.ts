import { ledgerErrorResponse } from '@/lib/ledger/errors';
import { getLedgerMirrorEntry } from '@/lib/ledger/entry-service';
import {
  authenticateLedgerRequest,
  ledgerHistoryPage,
  ledgerMirrorOperationsEnabled,
  ledgerReadVersion,
} from '@/lib/ledger/route-support';
import { v1Route } from '@/lib/observability/api-route';

interface LedgerEntryRouteContext {
  params: Promise<{ entryId: string }>;
}

export const GET = v1Route(
  'ledger/entries/[entryId]',
  async (
    request: Request,
    { params }: LedgerEntryRouteContext,
  ): Promise<Response> => {
    const user = await authenticateLedgerRequest(request);
    if (user instanceof Response) return user;
    try {
      const { entryId } = await params;
      const operations = ledgerMirrorOperationsEnabled(request);
      return Response.json(
        await getLedgerMirrorEntry(user, entryId, {
          operations,
          ...ledgerHistoryPage(request),
          // `X-Canopy-Ledger-Version`: a version-1 reader never sees a global
          // entry.
          readVersion: ledgerReadVersion(request),
        }),
      );
    } catch (error) {
      return ledgerErrorResponse(error);
    }
  },
);
