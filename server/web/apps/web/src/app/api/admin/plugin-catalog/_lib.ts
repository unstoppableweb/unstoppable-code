import { PluginCatalogAdminServiceError } from '@/lib/curated-plugins/admin/errors';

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
