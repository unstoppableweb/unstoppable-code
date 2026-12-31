import { isClaudeAuthenticationFailureMessage } from '@canopy/agent-transcript';
import type { AuthDependencyFailure } from '@canopy/protocol/auth-recovery';
import {
  parseMcpToolName,
  prettifyToolName,
} from '@canopy/ui-shared/components';

export type HarnessConnectionProvider = 'claude' | 'codex';

export function getHarnessConnectionProvider(
  message: string,
): HarnessConnectionProvider | null {
  const normalized = message.trim();
  if (
    isClaudeAuthenticationFailureMessage(normalized) ||
    /^You're not signed in to Claude\b/i.test(normalized)
  ) {
    return 'claude';
  }
  if (
    normalized === 'Codex is not authenticated.' ||
    /^Error: Unauthorized$/i.test(normalized) ||
    /^You're not signed in to Codex\b/i.test(normalized)
  ) {
    return 'codex';
  }
  return null;
}

export type { CanopyProxyError, CanopyProxyErrorCode } from '@canopy/protocol';
export { parseCanopyProxyError } from '@canopy/protocol';

const STATUS_401 = String.raw`(?:\bhttp[\s/]+(?:\d\.\d\s+)?401\b|\(\s*401\s*\)|\bstatus(?:\s*code)?\b["']?\s*[:=]?\s*401\b)`;

const UNAUTHORIZED_MARKER = String.raw`\b(?:unauthorized|invalid_token)\b`;

const NEARBY = String.raw`[\s\S]{0,64}?`;

const HTTP_401_UNAUTHORIZED = new RegExp(
  [
    `${STATUS_401}${NEARBY}${UNAUTHORIZED_MARKER}`,
    `${UNAUTHORIZED_MARKER}${NEARBY}${STATUS_401}`,
  ].join('|'),
  'i',
);

export function isMcpConnectionError(message: string): boolean {
  const normalized = message.trim();
  return (
    /MCP server (?:authentication|authorization) required/i.test(normalized) ||
    /\b(?:MCP|OAuth)\b.*\b(?:not connected|not authenticated|unauthorized|authentication required|authorization required|token (?:expired|invalid|missing|rejected))\b/i.test(
      normalized,
    ) ||
    HTTP_401_UNAUTHORIZED.test(normalized)
  );
}

export function legacyProviderAuthFailure(
  provider: HarnessConnectionProvider,
  message: string,
): AuthDependencyFailure {
  return {
    dependencyClass: 'provider',
    dependencyId: provider,
    displayName: provider === 'claude' ? 'Claude' : 'Codex',
    failureClass: 'unauthenticated',
    recovery: { kind: 'provider_terminal', provider },
    detail: message,
  };
}

export function legacyMcpAuthFailure(toolName: string): AuthDependencyFailure {
  const parsed = parseMcpToolName(toolName);
  return {
    dependencyClass: 'mcp',
    dependencyId: parsed ? `mcp-tool:${parsed.server}` : 'mcp-tool:unknown',
    displayName: parsed ? prettifyToolName(parsed.server) : 'MCP server',
    failureClass: 'unauthenticated',
    recovery: { kind: 'settings_deeplink', target: { page: 'mcp-servers' } },
  };
}
