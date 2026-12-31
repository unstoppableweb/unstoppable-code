export const DESKTOP_SERVER_KEY_PREFIX = 'desktop:';

export function desktopServerKey(
  hostKeyExternalId: string,
  serverId: string,
): string {
  return `${DESKTOP_SERVER_KEY_PREFIX}${hostKeyExternalId}:${serverId}`;
}

export function isDesktopServerKey(serverKey: string): boolean {
  return serverKey.startsWith(DESKTOP_SERVER_KEY_PREFIX);
}

export function isDesktopCatalogEntryId(entryId: string): boolean {
  return entryId.startsWith(`app:${DESKTOP_SERVER_KEY_PREFIX}`);
}
