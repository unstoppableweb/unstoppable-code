/*
 * The launch posture of a connector-read helper (CAN-10503): one Claude turn
 * that may call exactly one tool of a claude.ai account connector, such as
 * Gmail's search, and nothing else. The connector's provider keeps the
 * account's auth; Canopy never reads a Claude credential. This module is the
 * one place the posture is defined, and the structured helper query spreads
 * it after every other option, so nothing a caller passes widens it.
 *
 * - `dontAsk` denies every tool `allowedTools` doesn't name. That allow-list
 *   is the isolation; the deny list only keeps other connectors' schemas out
 *   of the model's context (cost), so a wrong list can't let a tool run.
 * - No setting source, plugin, Mod or MCP config of the host loads; account
 *   connectors still do (they don't come from a setting source).
 * - MCP startup blocks: without it the connector is still connecting at the
 *   first model call, which then has no tool to call.
 * - No session is saved, so nothing is resumed and no transcript is left.
 */

/** The one connector tool a connector-read helper may call. */
export interface ClaudeConnectorRead {
  /** `mcp__<server>__<tool>`, exactly as the init event lists it. */
  readonly tool: string;
  /**
   * Tools and `mcp__<server>` rules to keep out of the model's context,
   * from {@link connectorReadDisallowedTools} over an earlier init event.
   * Empty when none is known yet; schemas then stay deferred.
   */
  readonly disallowedTools: readonly string[];
  /** Every SDK event of the run, raw and in order. Nothing else keeps them. */
  readonly onEvent: (event: unknown) => void;
}

/** What the init event said about the connector read. */
export type ConnectorReadInitStatus =
  | 'ready'
  /** The CLI didn't start in `dontAsk`. */
  | 'permission_mode'
  /** An API key, not the claude.ai login, pays: connectors are off. */
  | 'api_key'
  /** Not signed in, connector not linked, failed or still connecting. */
  | 'tool_missing'
  /** Another event came before init. */
  | 'no_init';

/**
 * A connector read's failure text. Stream error text can quote the tool's
 * result, so it never leaves the run.
 */
export const CONNECTOR_READ_FAILED_MESSAGE = 'The connector read failed.';

/** The run stopped at init because the connector read can't run. */
export class ConnectorReadUnavailableError extends Error {
  constructor(readonly status: Exclude<ConnectorReadInitStatus, 'ready'>) {
    super('The connector tool is not available to this helper.');
    this.name = 'ConnectorReadUnavailableError';
  }
}

/** Only these characters, so no entry is a wildcard or another rule kind. */
const TOOL_NAME = /^mcp__[A-Za-z0-9_-]+$/;

/** `mcp__<server>` for `mcp__<server>__<tool>`, or null. */
function serverRule(name: string): string | null {
  const end = name.indexOf('__', 'mcp__'.length);
  return name.startsWith('mcp__') && end > 'mcp__'.length
    ? name.slice(0, end)
    : null;
}

/**
 * Throws unless `read` names one tool and no deny entry names it or its
 * server, in any letter case.
 */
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

/**
 * The deny list for the next run, from the tools an init event listed: a
 * `mcp__<server>` rule for every other server, and the other tools of the
 * read tool's own server by name. Built-in tools are left alone (`tools`
 * already limits them).
 */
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

/** The SDK options a connector read fixes, every one of them explicit. */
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

/** The SDK options of a connector read, spread after every other option. */
export function connectorReadQueryOptions(
  read: ClaudeConnectorRead,
): ConnectorReadQueryOptions {
  return {
    permissionMode: 'dontAsk',
    settingSources: [],
    // ToolSearch keeps every schema deferred until a deny list is known.
    tools: read.disallowedTools.length === 0 ? ['ToolSearch'] : [],
    allowedTools: [read.tool],
    disallowedTools: [...read.disallowedTools],
    mcpServers: {},
    plugins: [],
    strictMcpConfig: false,
    persistSession: false,
  };
}

/**
 * Env a connector read's CLI starts with, after every other source. The tool
 * result is the run's last turn and never goes back to the model, so the
 * output cap only decides whether the caller can read it: a large result
 * (a mail with many recipients, say) must not turn into the CLI's
 * "too large" text, which would fail the same page on every poll.
 */
export const CONNECTOR_READ_ENV: Readonly<Record<string, string>> = {
  MCP_CONNECTION_NONBLOCKING: 'false',
  MAX_MCP_OUTPUT_TOKENS: '400000',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The status an event before init gives the connector read: `null` for a
 * system event that isn't init (a managed hook's notice, say), which says
 * nothing yet; `no_init` for any other event, since init comes first.
 */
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
