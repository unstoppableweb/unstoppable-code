import type { McpCardAuthStatus } from './mcp-card-display';

export function mcpServerNameList(names: readonly string[]): string {
  return names.length <= 2
    ? names.join(' and ')
    : names.length === 3
      ? `${names[0]}, ${names[1]}, and ${names[2]}`
      : `${names[0]}, ${names[1]}, and ${names.length - 2} more`;
}

export function mcpSignInSummary(names: readonly string[]): string {
  return `Log in to use ${mcpServerNameList(names)}`;
}

export interface SelectedMcpSignInStatus {
  readonly displayName: string;
  readonly authStatus: McpCardAuthStatus;
  readonly authStatusLabel: string;
  readonly canRefresh?: boolean;
  readonly connectActionLabel?: string;
  readonly source?: string;
}

export function mcpSignInStatusLabel(server: SelectedMcpSignInStatus): string {
  if (server.source === 'shared') return server.authStatusLabel;
  if (server.connectActionLabel !== undefined) return server.authStatusLabel;
  if (server.authStatus === 'connected') return 'Connected';
  if (server.authStatus === 'not_connected') return 'Login needed';
  if (server.authStatus === 'expired' && !server.canRefresh)
    return 'Login expired';
  return server.authStatusLabel;
}
