export interface ClaudeConnectorRead {
  readonly tool: string;
  readonly disallowedTools: readonly string[];
  readonly onEvent: (event: unknown) => void;
}

export type ConnectorReadInitStatus =
  | 'ready'
  | 'permission_mode'
  | 'api_key'
  | 'tool_missing'
  | 'no_init';

export const CONNECTOR_READ_FAILED_MESSAGE = 'The connector read failed.';

export class ConnectorReadUnavailableError extends Error {
  constructor(readonly status: Exclude<ConnectorReadInitStatus, 'ready'>) {
    super('The connector tool is not available to this helper.');
    this.name = 'ConnectorReadUnavailableError';
  }
}

const TOOL_NAME = /^mcp__[A-Za-z0-9_-]+$/;

function serverRule(name: string): string | null {
  const end = name.indexOf('__', 'mcp__'.length);
  return name.startsWith('mcp__') && end > 'mcp__'.length
    ? name.slice(0, end)
    : null;
}

export function assertConnectorRead(read: ClaudeConnectorRead): void {
  const ownServer = serverRule(read.tool)?.toLowerCase();
  if (!TOOL_NAME.test(read.tool) || ownServer === undefined)
    throw new Error('A connector read names one connector tool.');
  const tool = read.tool.toLowerCase();
  for (const entry of read.disallowedTools) {
    const lower = entry.toLowerCase();
    if (!TOOL_NAME.test(entry) || lower === tool || lower === ownServer)
      throw new Error('A connector read cannot disallow its own tool.');
  }
}

export function connectorReadDisallowedTools(
  initTools: readonly string[],
  tool: string,
): string[] {
  const ownServer = serverRule(tool);
  const out = new Set<string>();
  for (const name of initTools) {
    if (name === tool || !TOOL_NAME.test(name)) continue;
    const server = serverRule(name);
    if (server === null) continue;
    out.add(server === ownServer ? name : server);
  }
  return [...out].sort();
}

export interface ConnectorReadQueryOptions {
  readonly permissionMode: 'dontAsk';
  readonly settingSources: [];
  readonly tools: string[];
  readonly allowedTools: string[];
  readonly disallowedTools: string[];
  readonly mcpServers: Record<string, never>;
  readonly plugins: [];
  readonly strictMcpConfig: false;
  readonly persistSession: false;
}

export function connectorReadQueryOptions(
  read: ClaudeConnectorRead,
): ConnectorReadQueryOptions {
  return {
    permissionMode: 'dontAsk',
    settingSources: [],
    tools: read.disallowedTools.length === 0 ? ['ToolSearch'] : [],
    allowedTools: [read.tool],
    disallowedTools: [...read.disallowedTools],
    mcpServers: {},
    plugins: [],
    strictMcpConfig: false,
    persistSession: false,
  };
}

export const CONNECTOR_READ_ENV: Readonly<Record<string, string>> = {
  MCP_CONNECTION_NONBLOCKING: 'false',
  MAX_MCP_OUTPUT_TOKENS: '400000',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function connectorReadInitStatus(
  event: unknown,
  tool: string,
): ConnectorReadInitStatus | null {
  if (!isRecord(event)) return 'no_init';
  if (event.type === 'system' && event.subtype !== 'init') return null;
  if (event.type !== 'system') return 'no_init';
  if (event.permissionMode !== 'dontAsk') return 'permission_mode';
  if (event.apiKeySource !== 'none') return 'api_key';
  return Array.isArray(event.tools) && event.tools.includes(tool)
    ? 'ready'
    : 'tool_missing';
}
