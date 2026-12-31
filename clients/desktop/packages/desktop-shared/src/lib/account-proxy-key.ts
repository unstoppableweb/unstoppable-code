export function accountProxyAccountKey(
  connectionId: string,
  authIndex: string,
): string {
  return `proxy:${connectionId}:${authIndex}`;
}
