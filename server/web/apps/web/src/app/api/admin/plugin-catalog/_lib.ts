import { PluginCatalogAdminServiceError } from '@/lib/curated-plugins/admin/errors';

/**
 * Shared `[id]` key validation for every curated plugin catalog admin route
 * (`plugins/[id]`, `skills/[id]`, `reference-files/[id]`). The `[id]` path
 * segment is the catalog's stable slug `key`, not a numeric row id — mirrors
 * `mcp-catalog/servers/[id]/route.ts`'s `readIdentifier`.
 */
export async function readCatalogKey(
  params: Promise<{ id: string }>,
): Promise<{ key: string }> {
  const key = (await params).id.trim();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key) || key.length > 64) {
    throw new PluginCatalogAdminServiceError(
      400,
      'Invalid curated catalog key',
    );
  }
  return { key };
}
