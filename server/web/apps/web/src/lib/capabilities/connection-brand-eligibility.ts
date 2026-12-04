import 'server-only';
import { missingCloudUsableCuratedMcpKeys } from '@/lib/curated-mcp/catalog-service';

export async function connectionBrandListsServer(
  connectionBrandExternalId: string | null,
  requestBrandExternalId: string,
  serverKey: string,
): Promise<boolean> {
  if (connectionBrandExternalId === null) return false;
  if (connectionBrandExternalId === requestBrandExternalId) return true;
  return !(
    await missingCloudUsableCuratedMcpKeys(connectionBrandExternalId, [
      serverKey,
    ])
  ).has(serverKey);
}
