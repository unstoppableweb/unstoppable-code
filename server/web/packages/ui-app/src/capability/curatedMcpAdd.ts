import {
  curatedMcpDesktopOnly,
  curatedMcpSignsInOnDevice,
  type CuratedMcpServerEntry,
} from '@canopy/protocol/mcp-catalog';
import type { McpHttpAuthHandler } from '@canopy/protocol/mcp-servers';

export interface CuratedMcpDeviceServer {
  readonly id: string;
  readonly type: 'http' | 'command';
  readonly configIds: readonly string[];
  readonly httpAuthHandler?: McpHttpAuthHandler;
  readonly matchesCatalogDefaults: boolean;
}

export interface CuratedMcpAddContext {
  readonly accountConnectionsEnabled: boolean;
  readonly accountConnectionsAvailable: boolean | undefined;
  readonly configId?: string;
  readonly deviceServer?: CuratedMcpDeviceServer;
}

export interface CuratedMcpReplacedDeviceServer {
  readonly serverId: string;
  readonly configId: string;
}

export type CuratedMcpAddTarget =
  | {
      readonly kind: 'account';
      readonly serverKey: string;
      readonly configId: string;
      readonly replacesDeviceServer?: CuratedMcpReplacedDeviceServer;
    }
  | {
      readonly kind: 'device';
      readonly curatedKey: string;
      readonly httpAuthHandler: 'canopy';
      readonly serverId?: string;
      readonly keepsDeviceSetup?: true;
    };

type CuratedMcpAddEntry = Pick<
  CuratedMcpServerEntry,
  | 'key'
  | 'providerConnector'
  | 'oauthHints'
  | 'platformOAuth'
  | 'requiredConfigFields'
  | 'availability'
>;

function curatedMcpReplaceableDeviceServer(
  entry: CuratedMcpAddEntry,
  server: CuratedMcpDeviceServer,
): CuratedMcpReplacedDeviceServer | undefined {
  const [configId] = server.configIds;
  if (
    server.type !== 'http' ||
    server.configIds.length !== 1 ||
    configId === undefined ||
    (server.httpAuthHandler !== undefined &&
      server.httpAuthHandler !== 'canopy') ||
    (entry.requiredConfigFields?.length ?? 0) > 0 ||
    !server.matchesCatalogDefaults
  )
    return undefined;
  return { serverId: server.id, configId };
}

export function curatedMcpAddTarget(
  entry: CuratedMcpAddEntry,
  context: CuratedMcpAddContext,
): CuratedMcpAddTarget {
  const accountReady =
    context.accountConnectionsEnabled &&
    context.accountConnectionsAvailable === true &&
    !curatedMcpDesktopOnly(entry) &&
    !curatedMcpSignsInOnDevice(entry);
  const device = context.deviceServer;
  const replaced =
    accountReady && device
      ? curatedMcpReplaceableDeviceServer(entry, device)
      : undefined;
  if (accountReady && (!device || replaced)) {
    return {
      kind: 'account',
      serverKey: entry.key,
      configId: context.configId ?? 'default',
      ...(replaced ? { replacesDeviceServer: replaced } : {}),
    };
  }
  return {
    kind: 'device',
    curatedKey: entry.key,
    httpAuthHandler: 'canopy',
    ...(device ? { serverId: device.id } : {}),
    ...(accountReady && device ? { keepsDeviceSetup: true } : {}),
  };
}
