import { createHash } from 'node:crypto';
import {
  managedMcpServerIdentityText,
  MANAGED_MCP_SERVER_DIGEST_LENGTH,
} from '@canopy/protocol/mcp-servers';

export function managedMcpProxyServerDigest(
  serverId: string,
  configId: string,
): string {
  return createHash('sha256')
    .update(
      managedMcpServerIdentityText({
        kind: 'proxy',
        identityParts: [serverId, configId],
      }),
    )
    .digest('hex')
    .slice(0, MANAGED_MCP_SERVER_DIGEST_LENGTH);
}

export interface TurnMcpRouteIdentity {
  readonly serverId: string;
  readonly configId: string;
  readonly upstreamUrl: string;
  readonly headerNames: readonly string[];
  readonly authSupplier: string;
  readonly oauthEnabled: boolean;
  readonly oauthRequired: boolean;
  readonly snapshotKey?: string;
}

export function turnMcpRouteContentId(route: TurnMcpRouteIdentity): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        route.serverId,
        route.configId,
        new URL(route.upstreamUrl).origin,
        route.headerNames.map((name) => name.toLowerCase()).sort(),
        route.authSupplier,
        route.oauthEnabled,
        route.oauthRequired,
        route.snapshotKey ?? null,
      ]),
    )
    .digest('hex');
}
