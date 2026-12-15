/**
 * The key one proxy account goes by in cost views (CAN-4021):
 * `proxy:<connectionId>:<auth_index>`. An `auth_index` names a credential on
 * one proxy only, so the connection is part of the key.
 */
export function accountProxyAccountKey(
  connectionId: string,
  authIndex: string,
): string {
  return `proxy:${connectionId}:${authIndex}`;
}
