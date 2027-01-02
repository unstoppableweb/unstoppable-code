import type { CuratedMcpConnectorProvider } from '@canopy/protocol/mcp-catalog';

export type McpConnectionCopyState =
  | 'account-connected'
  | 'account-reauth'
  | 'account-not-connected'
  | 'device-connected-only'
  | 'device-connected'
  | 'device-not-connected';

export const CLAUDE_CODE_MCP_SOURCE = 'From Claude Code';

export type ClaudeCodeMcpSignInFailure =
  | 'failed'
  | 'expired'
  | 'busy'
  | 'settings_changed'
  | 'settings_unavailable';

export const CLAUDE_CODE_MCP_SIGN_IN_FAILURES: Record<
  ClaudeCodeMcpSignInFailure,
  string
> = {
  failed: "Claude Code couldn't log in to this server. Try again.",
  expired: 'The login took too long, so it was stopped. Try again.',
  settings_changed:
    "Review the changed agent settings in this project's chat first. If you trust the changes, choose Allow, then try logging in again.",
  settings_unavailable:
    "We couldn't check this project's agent settings, so the login didn't start. Try again.",
  busy: 'A login to this server is already open. Finish it in your browser.',
};

const UNNAMED_SERVER = 'This server';

function serviceName(name: string): string {
  const trimmed = name.trim();
  return trimmed.length > 0 ? trimmed : UNNAMED_SERVER;
}

export function mcpConnectionStatusLabel(
  name: string,
  state: McpConnectionCopyState,
  added?: boolean,
): string {
  const service = serviceName(name);
  switch (state) {
    case 'account-connected':
      return `${service} is connected to your account`;
    case 'account-reauth':
      return `${service} needs reconnecting`;
    case 'account-not-connected':
      return added === undefined
        ? `${service} isn't connected to your account`
        : added
          ? 'Login required'
          : 'Not connected — add first';
    case 'device-connected-only':
      return `${service} is connected on this desktop only`;
    case 'device-connected':
      return `${service} is connected on this desktop`;
    case 'device-not-connected':
      return added === undefined
        ? `${service} isn't connected on this desktop`
        : added
          ? 'Login required'
          : 'Not connected — add first';
  }
}

export function mcpConnectActionLabel(name: string, reconnect = false): string {
  return `${reconnect ? 'Reconnect' : 'Connect'} ${serviceName(name)}`;
}

export function mcpConnectToAccountActionLabel(name: string): string {
  return `Connect ${serviceName(name)} to your account`;
}

export function mcpCustomSetupStaysDescription(name: string): string {
  const service = serviceName(name);
  return `${service} has a custom setup on this desktop, so it stays here. Connect ${service} on the web to use it in cloud chats too.`;
}

export function mcpUseAccountConnectionActionLabel(name: string): string {
  return `Use ${serviceName(name)} from your account`;
}

export function mcpConnectToAccountDescription(
  name: string,
  accountAlreadyConnected: boolean,
): string {
  const service = serviceName(name);
  return accountAlreadyConnected
    ? `${service} is connected to your account. Use that connection on this desktop too, so it matches the web and cloud chats.`
    : `Connect it to your account to use ${service} on the web and in cloud chats. You'll log in to ${service} once more.`;
}

export function mcpDesktopInstallNote(
  name: string,
  desktopName: string | null,
  accountConnected: boolean,
): string {
  const desktop = desktopName?.trim() || 'your desktop';
  return accountConnected
    ? `Also installed on ${desktop}`
    : `Installed on ${desktop} only. Connect ${serviceName(name)} to use it here and in cloud chats.`;
}

export const MCP_SHARED_ACROSS_HARNESSES =
  'Shared across your supported harnesses.';

export const MCP_CONNECTS_ON_THIS_COMPUTER =
  'Works in chats on this computer. Cloud chats can’t use it yet.';

export function mcpFoldedPluginSkillsNote(pluginName: string): string {
  return `Add also installs the ${pluginName} skills.`;
}

export function mcpAppRouteTitle(appName: string): string {
  return `${appName} MCP server`;
}

export function mcpAppRouteDescription(appName: string): string {
  return `Connects through ${appName}. Works with every supported harness.`;
}

export const MCP_PROVIDER_ROUTES_TITLE = 'Provider connections';

export function mcpProviderAccountPhrase(providers: readonly string[]): string {
  const names = joinProviderNames(providers);
  return names === undefined
    ? 'your provider account'
    : `your ${names} account`;
}

export const MCP_PROVIDER_CONNECTOR_LABELS: Record<
  CuratedMcpConnectorProvider,
  string
> = {
  claude: 'Claude',
  codex: 'Codex',
};

function joinProviderNames(providers: readonly string[]): string | undefined {
  const names = [...providers];
  const last = names.pop();
  if (last === undefined) return undefined;
  if (names.length === 0) return last;
  const serialComma = names.length > 1 ? ',' : '';
  return `${names.join(', ')}${serialComma} or ${last}`;
}

export function mcpProviderOnlyGuidance(
  name: string,
  providers: readonly string[],
): string {
  const names = joinProviderNames(providers);
  if (names === undefined) return "This server can't be connected from here.";
  const service = serviceName(name);
  return `${service} connects through your ${names} account. Connect ${names} first, then link ${service} there.`;
}

export function mcpProviderRoutesDescription(
  appName: string,
  providers: readonly string[],
): string {
  return `Connects through ${mcpProviderAccountPhrase(providers)}. ${appName} never sees these credentials.`;
}
