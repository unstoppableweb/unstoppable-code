import { createHash } from 'node:crypto';
import {
  managedMcpServerIdentityText,
  MANAGED_MCP_SERVER_DIGEST_LENGTH,
  MANAGED_MCP_SERVER_DIGEST_SEPARATOR,
  type ManagedMcpServerKind,
} from '@canopy/protocol/mcp-servers';

export {
  MANAGED_MCP_SERVER_DIGEST_LENGTH,
  MANAGED_MCP_SERVER_DIGEST_SEPARATOR,
  readManagedMcpServerNameDigest,
  type ManagedMcpServerKind,
} from '@canopy/protocol/mcp-servers';

export const MANAGED_MCP_SERVER_NAME_MAX_LENGTH = 48;

const PREFIXES = {
  dynamic: 'appdyn',
  proxy: 'appproxy',
  plugin: 'appplugin',
} as const satisfies Record<ManagedMcpServerKind, string>;

export function normalizeManagedMcpServerLabel(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .replace(/-{2,}/g, '-');
}

export function buildManagedMcpServerIdentityDigest(args: {
  kind: ManagedMcpServerKind;
  identityParts: readonly string[];
}): string {
  return createHash('sha256')
    .update(managedMcpServerIdentityText(args))
    .digest('hex')
    .slice(0, MANAGED_MCP_SERVER_DIGEST_LENGTH);
}

export function buildManagedMcpServerName(args: {
  kind: ManagedMcpServerKind;
  friendlyParts: readonly string[];
  identityParts: readonly string[];
}): string {
  const prefix = PREFIXES[args.kind];
  const normalizedFriendlyLabel =
    args.friendlyParts
      .map(normalizeManagedMcpServerLabel)
      .filter(Boolean)
      .join('-') || 'server';
  const friendlyBudget =
    MANAGED_MCP_SERVER_NAME_MAX_LENGTH -
    prefix.length -
    1 -
    2 -
    MANAGED_MCP_SERVER_DIGEST_LENGTH;
  const friendlyLabel = normalizedFriendlyLabel
    .slice(0, friendlyBudget)
    .replace(/-+$/g, '');
  const digest = buildManagedMcpServerIdentityDigest({
    kind: args.kind,
    identityParts: args.identityParts,
  });

  return `${prefix}-${friendlyLabel}${MANAGED_MCP_SERVER_DIGEST_SEPARATOR}${digest}`;
}

export function managedMcpServerFriendlyLabel(
  name: string,
): string | undefined {
  const separator = name.lastIndexOf(MANAGED_MCP_SERVER_DIGEST_SEPARATOR);
  if (separator < 0) return undefined;
  const digest = name.slice(
    separator + MANAGED_MCP_SERVER_DIGEST_SEPARATOR.length,
  );
  if (
    !/^[0-9a-f]+$/.test(digest) ||
    digest.length !== MANAGED_MCP_SERVER_DIGEST_LENGTH
  )
    return undefined;
  const labelled = name.slice(0, separator);
  for (const prefix of Object.values(PREFIXES)) {
    if (
      labelled.startsWith(`${prefix}-`) &&
      labelled.length > prefix.length + 1
    )
      return labelled.slice(prefix.length + 1);
  }
  return undefined;
}

export function buildAccountMcpServerName(
  connection: {
    serverKey: string;
    configId: string;
    displayName: string;
  },
  account?: string,
): string {
  return buildManagedMcpServerName({
    kind: 'proxy',
    friendlyParts:
      account === undefined
        ? [connection.displayName]
        : [connection.displayName, account],
    identityParts: [connection.serverKey, connection.configId],
  });
}
