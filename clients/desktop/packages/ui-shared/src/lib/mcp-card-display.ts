import { badgeClassName, type BadgeTone } from './badge';

export type McpCardAuthStatus =
  | 'unsupported'
  | 'not_configured'
  | 'not_connected'
  | 'connected'
  | 'expired'
  | 'error';

export type McpCardConnectionStatus =
  | 'connected'
  | 'auth_required'
  | 'unreachable'
  | 'unknown';

export interface McpCardDisplayServer {
  readonly source:
    | 'standalone'
    | 'collection'
    | 'bundle'
    | 'plugin'
    | 'account'
    | 'shared';
  readonly configName?: string;
  readonly collectionId?: string;
  readonly bundleId?: string;
  readonly pluginName?: string;
  readonly viaPluginName?: string;
  readonly sharedBy?: 'organization' | 'project';
}

export function mcpAuthStatusLabel(
  status: McpCardAuthStatus,
  canRefresh = false,
): string {
  if (status === 'expired' && canRefresh) return 'Renews automatically';
  switch (status) {
    case 'connected':
      return 'Connected';
    case 'not_connected':
      return 'Needs auth';
    case 'expired':
      return 'Expired';
    case 'error':
      return 'Error';
    case 'not_configured':
      return 'No auth';
    case 'unsupported':
      return 'Unsupported';
  }
}

export function mcpAuthConnectLabel(
  status: McpCardAuthStatus,
  canRefresh = false,
): 'Connect' | 'Reconnect' | undefined {
  if (status === 'not_connected') return 'Connect';
  if (status === 'error' || (status === 'expired' && !canRefresh))
    return 'Reconnect';
  return undefined;
}

export function mcpRequirementUnknown(server: {
  readonly authStatus: McpCardAuthStatus;
  readonly canConnect: boolean;
}): boolean {
  return server.authStatus === 'not_configured' && server.canConnect === true;
}

export function mcpAuthStatusBadgeTone(
  status: McpCardAuthStatus,
  canRefresh = false,
): BadgeTone {
  if (status === 'expired' && canRefresh) return 'neutral';
  switch (status) {
    case 'connected':
      return 'success';
    case 'not_connected':
    case 'expired':
      return 'warning';
    case 'error':
      return 'danger';
    case 'not_configured':
    case 'unsupported':
      return 'neutral';
  }
}

export function mcpAuthStatusBadgeClass(
  status: McpCardAuthStatus,
  canRefresh = false,
): string {
  return badgeClassName(mcpAuthStatusBadgeTone(status, canRefresh));
}

export function mcpConnectionStatusLabel(
  status: McpCardConnectionStatus,
): string {
  switch (status) {
    case 'connected':
      return 'Connected';
    case 'auth_required':
      return 'Auth required';
    case 'unreachable':
      return 'Unreachable';
    case 'unknown':
      return 'Not checked';
  }
}

export function mcpConnectionStatusBadgeTone(
  status: McpCardConnectionStatus,
): BadgeTone {
  switch (status) {
    case 'connected':
      return 'success';
    case 'auth_required':
      return 'warning';
    case 'unreachable':
      return 'danger';
    case 'unknown':
      return 'neutral';
  }
}

export function mcpRowSecondaryText(server: McpCardDisplayServer): string {
  switch (server.source) {
    case 'standalone':
      return `Standalone · ${server.configName ?? ''}`;
    case 'collection':
      return `Collection · ${server.collectionId ?? server.bundleId ?? ''}`;
    case 'bundle':
      return `Collection · ${server.bundleId ?? ''}`;
    case 'plugin':
      return `Plugin · ${server.pluginName ?? ''}`;
    case 'account':
      if (server.viaPluginName)
        return `From the ${server.viaPluginName} plugin`;
      return server.configName
        ? `Account connection · ${server.configName}`
        : 'Account connection';
    case 'shared':
      return server.sharedBy === 'organization'
        ? 'Shared by your organization'
        : 'Shared with this project';
  }
}

export function mcpRowSecondaryTextNamesAccount(
  server: McpCardDisplayServer,
): boolean {
  switch (server.source) {
    case 'standalone':
      return true;
    case 'account':
      return !server.viaPluginName && !!server.configName;
    case 'collection':
    case 'bundle':
    case 'plugin':
    case 'shared':
      return false;
  }
}

interface PanelCardSubtitleArgs {
  loading: boolean;
  serverCount: number;
}

export function mcpPanelCardSubtitle({
  loading,
  serverCount,
}: PanelCardSubtitleArgs): string {
  if (loading) return 'Checking servers';
  if (serverCount === 0) return 'No servers';
  return `${serverCount} server${serverCount === 1 ? '' : 's'}`;
}

export interface McpConnectionStatusSource {
  readonly connectionStatus: string;
  readonly reachability: string;
  readonly handler?: string;
  readonly lastCheckedAt?: string;
  readonly configs?: ReadonlyArray<{ readonly authStatus: string }>;
}

export interface McpConnectionBadge {
  readonly status: McpCardConnectionStatus;
  readonly isProvider: boolean;
}

function knownConnectionStatus(value: string): McpCardConnectionStatus {
  return value === 'connected' ||
    value === 'auth_required' ||
    value === 'unreachable'
    ? value
    : 'unknown';
}

export function deriveMcpConnectionBadge(
  entry: McpConnectionStatusSource | undefined,
): McpConnectionBadge {
  if (!entry) return { status: 'unknown', isProvider: false };
  if (entry.handler === 'provider') {
    return {
      status:
        entry.reachability === 'reachable'
          ? 'connected'
          : entry.reachability === 'unreachable'
            ? 'unreachable'
            : 'unknown',
      isProvider: true,
    };
  }
  if (
    entry.handler === 'account' &&
    entry.lastCheckedAt === undefined &&
    entry.reachability === 'unknown' &&
    entry.configs &&
    entry.configs.length > 0
  ) {
    return {
      status: entry.configs.some(
        (config) =>
          config.authStatus === 'error' || config.authStatus === 'expired',
      )
        ? 'auth_required'
        : entry.configs.every((config) => config.authStatus === 'connected')
          ? 'connected'
          : 'unknown',
      isProvider: false,
    };
  }
  return {
    status: knownConnectionStatus(entry.connectionStatus),
    isProvider: false,
  };
}

export function resolveMcpConnectionBadge(
  status: McpConnectionStatusSource | undefined,
  accountConnectionStatus?: string,
): McpConnectionBadge {
  if (status) return deriveMcpConnectionBadge(status);
  switch (accountConnectionStatus) {
    case 'CONNECTED':
      return { status: 'connected', isProvider: false };
    case 'REAUTH_REQUIRED':
      return { status: 'auth_required', isProvider: false };
    default:
      return { status: 'unknown', isProvider: false };
  }
}

export type McpServerPlacement = 'device' | 'cloud' | 'provider';

export function mcpPlacementLabel(placement: McpServerPlacement): string {
  switch (placement) {
    case 'device':
      return 'This device';
    case 'cloud':
      return 'Cloud account';
    case 'provider':
      return 'Agent provider';
  }
}

export function mcpDeleteImpact(
  scope: 'cloud' | 'device-and-cloud' | 'device-retaining-cloud',
): string {
  switch (scope) {
    case 'device-and-cloud':
      return 'Deletes it from your cloud account and this device. Cloud chats and your other desktops lose it.';
    case 'cloud':
      return 'Deletes it from your cloud account. Cloud chats and every signed-in desktop lose it.';
    case 'device-retaining-cloud':
      return 'Deletes the copy on this device. It stays in your cloud account.';
  }
}

export function mcpDeleteScopeDescription(
  serverName: string,
  placement: McpServerPlacement | 'device-and-cloud' | 'device-retaining-cloud',
): string {
  switch (placement) {
    case 'device-retaining-cloud':
      return `${serverName}: ${mcpDeleteImpact('device-retaining-cloud')}`;
    case 'device-and-cloud':
      return `${serverName}: ${mcpDeleteImpact('device-and-cloud')}`;
    case 'device':
      return `This deletes ${serverName} and its configurations from this device. Chats that use it lose access.`;
    case 'cloud':
      return `${serverName}: ${mcpDeleteImpact('cloud')}`;
    case 'provider':
      return `${serverName} is managed by the agent provider and is removed there.`;
  }
}

const MCP_NO_CONFIG_TEST_ERROR = 'Account MCP connection requires a config.';

export function isMcpNoConfigTestError(error: unknown): boolean {
  return (
    error instanceof Error && error.message.includes(MCP_NO_CONFIG_TEST_ERROR)
  );
}

export const MCP_MANAGEMENT_REASONS = {
  disconnected: 'Reconnect your desktop to manage this server.',
  noMutations: 'This session cannot change MCP servers.',
  olderDesktop: 'Update the desktop app to manage MCP servers here.',
  desktopOnly: 'Available in the desktop app.',
  noTarget: 'This server can only be tested from the desktop app.',
  provider: 'This connection is managed by the agent provider.',
  cloudTest: 'This cloud connection cannot be tested from this device.',
  noConfig: 'Add a configuration before testing this server.',
  loadingSettings: 'Loading settings. Try again in a moment.',
} as const;
