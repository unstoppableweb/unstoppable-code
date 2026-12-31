export const MAX_MCP_EXTRA_HEADERS = 16;
export const MAX_MCP_EXTRA_HEADER_NAME_LENGTH = 256;
export const MAX_MCP_EXTRA_HEADER_VALUE_LENGTH = 4096;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

export const MCP_EXTRA_HEADER_STORED_ALLOWED_STRIPPED: ReadonlySet<string> =
  new Set(['x-api-key']);

const BLOCKED_NAMES: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'accept-encoding',
  'cookie',
  'mcp-session-id',
  'te',
  'trailer',
  'upgrade',
  'keep-alive',
  'x-canopy-workspace',
  'x-canopy-worktree',
  'x-canopy-org-project',
  'x-canopy-work-owner',
  'x-canopy-codex-multi-agent-v2',
]);

export type McpExtraHeadersProblem =
  | { kind: 'not_object' }
  | { kind: 'too_many' }
  | { kind: 'invalid_name'; header: string }
  | { kind: 'blocked_name'; header: string }
  | { kind: 'duplicate_name'; header: string }
  | { kind: 'invalid_value'; header: string }
  | { kind: 'value_too_long'; header: string };

export function isBlockedMcpExtraHeaderName(name: string): boolean {
  return BLOCKED_NAMES.has(name.toLowerCase());
}

export function mcpExtraHeadersProblem(
  value: unknown,
): McpExtraHeadersProblem | null {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { kind: 'not_object' };
  const entries = Object.entries(value);
  if (entries.length > MAX_MCP_EXTRA_HEADERS) return { kind: 'too_many' };
  const seen = new Set<string>();
  for (const [header, headerValue] of entries) {
    const lower = header.toLowerCase();
    if (
      header.length > MAX_MCP_EXTRA_HEADER_NAME_LENGTH ||
      !HEADER_NAME.test(header)
    )
      return { kind: 'invalid_name', header };
    if (BLOCKED_NAMES.has(lower)) return { kind: 'blocked_name', header };
    if (seen.has(lower)) return { kind: 'duplicate_name', header };
    if (typeof headerValue !== 'string' || !HEADER_VALUE.test(headerValue))
      return { kind: 'invalid_value', header };
    if (headerValue.length > MAX_MCP_EXTRA_HEADER_VALUE_LENGTH)
      return { kind: 'value_too_long', header };
    seen.add(lower);
  }
  return null;
}

export function parseMcpExtraHeaders(
  value: unknown,
): Record<string, string> | null {
  if (
    !value ||
    typeof value !== 'object' ||
    mcpExtraHeadersProblem(value) !== null
  )
    return null;
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}
