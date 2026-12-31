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

interface LegacyCompatInvocableRow extends CapabilityInvocableInventoryRow {
  insertText: string;
  section: 'promoted' | 'available';
}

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
