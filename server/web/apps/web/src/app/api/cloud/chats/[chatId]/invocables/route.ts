import { cloudRoute } from '@/lib/observability/api-route';
import { loadCloudChatInvocables } from '@/lib/cloud/read-responses/invocables';
import {
  CAPABILITY_INVOCABLE_INVENTORY_CONTRACT_VERSION,
  type CapabilityInvocableInventoryRow,
} from '@/lib/capabilities/invocable-inventory-contract';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

/**
 * Rolling-deploy compatibility shim (remove after pre-slim clients drain):
 * clients loaded before the slim contract landed validate `version === 1`, a
 * non-empty per-row `insertText`, and a `section` on every row, and would
 * reject the slim `{ rows }` response until their tab reloads. The current
 * client guard is property-presence based and ignores these extra fields.
 */
interface LegacyCompatInvocableRow extends CapabilityInvocableInventoryRow {
  insertText: string;
  section: 'promoted' | 'available';
}

/**
 * List slash-invocable skills for one owned cloud chat (REG-2832). The web
 * core serves the same rows as `core.catalog.invocables.list` (CAN-6111).
 */
export const GET = cloudRoute(
  'chats/[chatId]/invocables',
  async (request: Request, context: RouteContext) => {
    const { chatId } = await context.params;
    const rows = await loadCloudChatInvocables(request, chatId);
    if (rows instanceof Response) return rows;
    if (
      new URL(request.url).searchParams.get('contractVersion') ===
      CAPABILITY_INVOCABLE_INVENTORY_CONTRACT_VERSION
    ) {
      return Response.json({ rows });
    }

    // Shape: `CapabilityInvocableInventoryResponse`
    // (`@/lib/capabilities/invocable-inventory-contract`) — the slim rows are
    // the source of truth. `version` and the legacy per-row fields are added
    // only at this serialization edge for pre-slim clients still open across
    // a rolling deploy (see `LegacyCompatInvocableRow`).
    // Those clients always insert `/${name} ` and cannot disable unavailable
    // rows, so omit anything their contract cannot represent faithfully.
    const compatRows: LegacyCompatInvocableRow[] = rows
      .filter(
        (row) =>
          (row.enableRef === undefined || 'sourceId' in row.enableRef) &&
          row.unavailableReason === undefined &&
          row.insertText === `/${row.name} `,
      )
      .map((row) => ({
        ...row,
        section: row.enableRef === undefined ? 'promoted' : 'available',
      }));
    return Response.json({ version: 1, rows: compatRows });
  },
);
