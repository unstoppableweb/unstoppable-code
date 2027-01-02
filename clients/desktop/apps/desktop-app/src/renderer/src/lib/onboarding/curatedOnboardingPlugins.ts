export function curatedPluginKey(
  marketplaceId: string,
  pluginName: string,
): string {
  return `${marketplaceId}/${pluginName}`.toLowerCase();
}
