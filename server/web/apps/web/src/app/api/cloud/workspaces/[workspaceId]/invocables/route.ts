import { cloudRoute } from '@/lib/observability/api-route';
import { loadCloudWorkspaceInvocables } from '@/lib/cloud/read-responses/invocables';
import {
  CAPABILITY_INVOCABLE_INVENTORY_CONTRACT_VERSION,
  type CapabilityInvocableInventoryRow,
} from '@/lib/capabilities/invocable-inventory-contract';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ workspaceId: string }>;
}

interface LegacyCompatInvocableRow extends CapabilityInvocableInventoryRow {
  insertText: string;
  section: 'promoted' | 'available';
}

/**
 * List slash-invocable defaults and available capabilities before a chat
 * exists. The web core serves the same rows as `core.catalog.invocables.list`
 * (CAN-6111).
 */
export const GET = cloudRoute(
  'workspaces/[workspaceId]/invocables',
  async (request: Request, context: RouteContext) => {
    const { workspaceId } = await context.params;
    const inventory = await loadCloudWorkspaceInvocables(request, workspaceId);
    if (inventory instanceof Response) return inventory;
    if (
      new URL(request.url).searchParams.get('contractVersion') ===
      CAPABILITY_INVOCABLE_INVENTORY_CONTRACT_VERSION
    ) {
      return Response.json(inventory);
    }

    const compatRows: LegacyCompatInvocableRow[] = inventory.rows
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
