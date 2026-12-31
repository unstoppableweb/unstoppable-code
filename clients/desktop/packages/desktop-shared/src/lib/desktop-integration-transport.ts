import { buildDesktopIntegrationRoutes } from '@canopy/protocol/brand';
import {
  CLAUDE_HOOK_EVENT_NAMES,
  type ClaudeHookEventName,
} from '@canopy/protocol/canopy-core';
import { BRAND } from '@canopy/brand/current';

export const DESKTOP_INTEGRATION_SERVER_HOST = '127.0.0.1';

const DESKTOP_INTEGRATION_ROUTES = buildDesktopIntegrationRoutes(BRAND);

export const DESKTOP_INTEGRATION_ROUTE_PREFIX: string =
  DESKTOP_INTEGRATION_ROUTES.routePrefix;

export const CANOPY_MCP_WORKTREE_SESSION_PATH: string =
  DESKTOP_INTEGRATION_ROUTES.mcpWorktreeSession;

export const CANOPY_HOOKS_CLAUDE_TERMINAL_WORKTREE_SESSION_PATH: string =
  DESKTOP_INTEGRATION_ROUTES.hooksClaudeTerminalWorktreeSession;

export const CANOPY_HOOKS_CLAUDE_TERMINAL_MCP_HEADERS_PATH: string =
  DESKTOP_INTEGRATION_ROUTES.hooksClaudeTerminalMcpHeaders;

export const CANOPY_MCP_PROXY_PATH: string =
  DESKTOP_INTEGRATION_ROUTES.mcpProxy;

export function buildCanopyMcpWorktreeSessionRoute(sessionKey: string): string {
  return `${CANOPY_MCP_WORKTREE_SESSION_PATH}/${encodeURIComponent(sessionKey)}`;
}

export function buildCanopyHooksClaudeTerminalRoute(
  sessionKey: string,
): string {
  return `${CANOPY_HOOKS_CLAUDE_TERMINAL_WORKTREE_SESSION_PATH}/${encodeURIComponent(
    sessionKey,
  )}`;
}

export function buildCanopyHooksClaudeTerminalMcpHeadersRoute(
  sessionKey: string,
): string {
  return `${CANOPY_HOOKS_CLAUDE_TERMINAL_MCP_HEADERS_PATH}/${encodeURIComponent(
    sessionKey,
  )}`;
}

export function buildCanopyMcpProxyRoute(routeId: string): string {
  return `${CANOPY_MCP_PROXY_PATH}/${encodeURIComponent(routeId)}`;
}

export const DESKTOP_INTEGRATION_BEARER_HEADER = 'Authorization';

export const DESKTOP_INTEGRATION_BEARER_PREFIX = 'Bearer ';

export const DESKTOP_INTEGRATION_ALT_TOKEN_HEADER: string =
  BRAND.desktopIntegration.tokenHeaderName;

export const DESKTOP_INTEGRATION_TOKEN_ENV_VAR: string =
  BRAND.desktopIntegration.tokenEnvVar;

export const DESKTOP_INTEGRATION_HOOK_SCRIPT_FILENAME: string = `${BRAND.internalName}-hook-callback.js`;

export function extractDesktopIntegrationToken(
  headerLookup: (name: string) => string | null | undefined,
): string | null {
  const authHeader = headerLookup(DESKTOP_INTEGRATION_BEARER_HEADER);
  if (typeof authHeader === 'string' && authHeader.length > 0) {
    if (authHeader.startsWith(DESKTOP_INTEGRATION_BEARER_PREFIX)) {
      const token = authHeader
        .slice(DESKTOP_INTEGRATION_BEARER_PREFIX.length)
        .trim();
      if (token.length > 0) {
        return token;
      }
    }
  }

  const altHeader = headerLookup(DESKTOP_INTEGRATION_ALT_TOKEN_HEADER);
  if (typeof altHeader === 'string' && altHeader.trim().length > 0) {
    return altHeader.trim();
  }

  return null;
}

export type ClaudeTerminalHookEventName = ClaudeHookEventName;

export const CLAUDE_TERMINAL_HOOK_EVENT_NAMES: readonly ClaudeTerminalHookEventName[] =
  CLAUDE_HOOK_EVENT_NAMES;

export function isClaudeTerminalHookEventName(
  value: unknown,
): value is ClaudeTerminalHookEventName {
  return (
    typeof value === 'string' &&
    (CLAUDE_TERMINAL_HOOK_EVENT_NAMES as readonly string[]).includes(value)
  );
}

export interface ClaudeTerminalHookCallbackBody {
  hookEventName: ClaudeTerminalHookEventName;
  hookPayload: unknown;
}

export function isClaudeTerminalHookCallbackBody(
  value: unknown,
): value is ClaudeTerminalHookCallbackBody {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    isClaudeTerminalHookEventName(
      (value as Record<string, unknown>).hookEventName,
    ) &&
    'hookPayload' in value
  );
}
