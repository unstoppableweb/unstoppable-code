import type { ChatTabPluginSelections } from '../execution-types';
import type {
  McpHttpAuthHandler,
  McpHttpAuthPreference,
  McpHttpAuthTarget,
  McpServerDefinitionData,
  McpServerIndexEntry,
} from '../types/mcp-servers';
import { mcpHttpAuthTargetKey } from '@canopy/protocol/mcp-servers';

const MCP_HTTP_AUTH_HANDLERS: Readonly<Record<McpHttpAuthHandler, true>> = {
  canopy: true,
  provider: true,
  account: true,
};

export function isMcpHttpAuthHandler(
  value: unknown,
): value is McpHttpAuthHandler {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(MCP_HTTP_AUTH_HANDLERS, value)
  );
}

export { mcpHttpAuthTargetKey };

export function getMcpHttpAuthHandler(
  selections: ChatTabPluginSelections,
  target: McpHttpAuthTarget,
  defaultHandler: McpHttpAuthHandler,
): { handler: McpHttpAuthHandler; source: 'default' | 'override' } {
  const preferences = selections.mcpHttpAuthPreferences;
  if (!preferences || preferences.length === 0) {
    return { handler: defaultHandler, source: 'default' };
  }

  const key = mcpHttpAuthTargetKey(target);
  for (let index = preferences.length - 1; index >= 0; index -= 1) {
    const preference = preferences[index];
    if (mcpHttpAuthTargetKey(preference.target) !== key) {
      continue;
    }
    if (!isMcpHttpAuthHandler(preference.handler)) {
      continue;
    }
    return { handler: preference.handler, source: 'override' };
  }

  return { handler: defaultHandler, source: 'default' };
}

export function setMcpHttpAuthPreference(
  selections: ChatTabPluginSelections,
  target: McpHttpAuthTarget,
  handler: McpHttpAuthHandler,
): ChatTabPluginSelections {
  const targetKey = mcpHttpAuthTargetKey(target);
  const existing = selections.mcpHttpAuthPreferences ?? [];
  const filtered: McpHttpAuthPreference[] = [];
  for (const preference of existing) {
    if (mcpHttpAuthTargetKey(preference.target) === targetKey) {
      continue;
    }
    filtered.push(preference);
  }
  filtered.push({ target, handler });

  return {
    ...selections,
    mcpHttpAuthPreferences: filtered,
  };
}

export function getMcpHttpAuthDefault<
  Handler extends McpHttpAuthHandler | null,
>(
  definition: Pick<McpServerDefinitionData, 'httpAuthHandler'>,
  entry: Pick<McpServerIndexEntry, 'scope' | 'authHandler'> | undefined,
  globalHandler: Handler,
): McpHttpAuthHandler | Handler {
  return (
    definition.httpAuthHandler ??
    entry?.authHandler ??
    (entry?.scope === 'account' ? 'account' : globalHandler)
  );
}
