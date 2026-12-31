export type ManagedMcpServerKind = 'dynamic' | 'proxy' | 'plugin';

export const MANAGED_MCP_SERVER_DIGEST_LENGTH = 16;
export const MANAGED_MCP_SERVER_DIGEST_SEPARATOR = '--';

export function managedMcpServerIdentityText(args: {
  readonly kind: ManagedMcpServerKind;
  readonly identityParts: readonly string[];
}): string {
  return JSON.stringify([
    'managed-mcp-server-name-v1',
    args.kind,
    ...args.identityParts,
  ]);
}

export function readManagedMcpServerNameDigest(
  serverName: string,
): string | null {
  const index = serverName.lastIndexOf(MANAGED_MCP_SERVER_DIGEST_SEPARATOR);
  if (index < 0) return null;
  const digest = serverName.slice(
    index + MANAGED_MCP_SERVER_DIGEST_SEPARATOR.length,
  );
  return digest.length === MANAGED_MCP_SERVER_DIGEST_LENGTH &&
    /^[0-9a-f]+$/.test(digest)
    ? digest
    : null;
}
