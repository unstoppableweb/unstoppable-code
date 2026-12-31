import type {
  McpServerConfigData,
  McpServerDefinitionData,
} from '@canopy/execution-engine/types/mcp-servers';
import { mcpServerConfigHasAuthToken } from '@canopy/core-runtime/node/catalog/mcp-server-security';
import { standaloneMcpOAuthProbeCacheKey } from '@canopy/core-runtime/node/mcp-oauth/oauth-probe';
import {
  NO_MCP_SERVER_VAULT_SLOTS,
  type McpServerVaultSlots,
} from '@canopy/protocol/mcp-servers';

export function standaloneMcpOAuthProbeCacheLookup(
  definition: McpServerDefinitionData,
  config: McpServerConfigData,
  vaultSlots: McpServerVaultSlots = NO_MCP_SERVER_VAULT_SLOTS,
): { url: string; cacheKey: string } | null {
  if (
    definition.type !== 'http' ||
    !definition.url ||
    definition.oauth ||
    mcpServerConfigHasAuthToken(config, vaultSlots)
  ) {
    return null;
  }
  return {
    url: definition.url,
    cacheKey: standaloneMcpOAuthProbeCacheKey(definition, config),
  };
}
