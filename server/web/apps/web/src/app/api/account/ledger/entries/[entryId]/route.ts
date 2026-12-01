import { LEDGER_MIRROR_GLOBAL_READ_VERSION } from '@canopy/protocol/ledger-sync';
import { ledgerAccountRead } from '@/lib/ledger/account-route-support';
import { getLedgerMirrorEntry } from '@/lib/ledger/entry-service';
import {
  ledgerHistoryPage,
  ledgerMirrorOperationsEnabled,
} from '@/lib/ledger/route-support';
import { accountRoute } from '@/lib/observability/api-route';

interface LedgerEntryRouteContext {
  params: Promise<{ entryId: string }>;
}

/** One Feed entry with a page of its history, `?beforeRevision=&limit=`. */
export const GET = accountRoute(
  'ledger/entries/[entryId]',
  (request: Request, { params }: LedgerEntryRouteContext): Promise<Response> =>
    ledgerAccountRead(request, async (reader) =>
      getLedgerMirrorEntry(reader, (await params).entryId, {
        ...ledgerHistoryPage(request),
        ...(ledgerMirrorOperationsEnabled(request) ? { operations: true } : {}),
        readVersion: LEDGER_MIRROR_GLOBAL_READ_VERSION,
      }),
    ),
);
