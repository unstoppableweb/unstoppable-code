// A DESKTOP connection's server key names the desktop that serves it
// (CAN-6176 reach-back): `desktop:<host key external id>:<server id>`. Pure,
// so client components can tell a desktop's own server from the catalog.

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

/**
 * Whether a catalog entry (`app:<server key>/<config>`) is a desktop's own
 * server. Its tools are chosen on that desktop, which enforces them, so the
 * web never edits them.
 */
export function isDesktopCatalogEntryId(entryId: string): boolean {
  return entryId.startsWith(`app:${DESKTOP_SERVER_KEY_PREFIX}`);
}
