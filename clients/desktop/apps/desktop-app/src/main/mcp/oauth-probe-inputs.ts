import { createHash } from 'node:crypto';
import type {
  McpServerConfigData,
  McpServerDefinitionData,
} from '@canopy/execution-engine/types/mcp-servers';
import {
  buildPluginHttpMcpServerForAuth,
  hasPluginManagedAuth,
  hasPluginOAuthLikeMetadata,
  type PluginMcpAuthIdentity,
} from '../plugins/plugin-mcp-auth';

interface McpOAuthProbeInputs {
  url: string;
  headers: Record<string, string>;
  /** Overrides the probe cache's value-based key. */
  cacheKey?: string;
}

/**
 * The OAuth probe cache key for a standalone config. Headers contribute only
 * their names, so a stripped file and merged vault values agree and no secret
 * is hashed (CAN-10799). Every save bumps `updatedAt`, which invalidates a
 * value-only edit.
 */
export function standaloneMcpOAuthProbeCacheKey(
  definition: Pick<
    McpServerDefinitionData,
    'id' | 'url' | 'headers' | 'updatedAt'
  >,
  config: Pick<McpServerConfigData, 'id' | 'extraHeaders' | 'updatedAt'>,
): string {
  const headerNames = new Set<string>();
  for (const name of Object.keys(definition.headers ?? {}))
    headerNames.add(name.toLowerCase());
  for (const name of Object.keys(config.extraHeaders))
    headerNames.add(name.toLowerCase());
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        definition.url,
        definition.id,
        config.id,
        Array.from(headerNames).sort(),
        definition.updatedAt,
        config.updatedAt,
      ]),
    )
    .digest('hex');
  return `standalone-v2:${digest}`;
}

/** What a passive inventory read needs: never a header value. */
export function standaloneMcpOAuthProbeCacheLookup(
  definition: McpServerDefinitionData,
  config: McpServerConfigData,
): { url: string; cacheKey: string } | null {
  if (
    definition.type !== 'http' ||
    !definition.url ||
    definition.oauth ||
    config.authToken
  ) {
    return null;
  }
  return {
    url: definition.url,
    cacheKey: standaloneMcpOAuthProbeCacheKey(definition, config),
  };
}

/** Identical cache key for passive cache reads and explicit Connect discovery. */
export function standaloneMcpOAuthProbeInputs(
  definition: McpServerDefinitionData,
  config: McpServerConfigData,
): McpOAuthProbeInputs | null {
  const lookup = standaloneMcpOAuthProbeCacheLookup(definition, config);
  if (!lookup) return null;
  return {
    ...lookup,
    headers: { ...definition.headers, ...config.extraHeaders },
  };
}

export function pluginMcpOAuthProbeInputs(
  identity: PluginMcpAuthIdentity,
  rawValue: Record<string, unknown>,
): McpOAuthProbeInputs | null {
  if (hasPluginManagedAuth(rawValue) || hasPluginOAuthLikeMetadata(rawValue)) {
    return null;
  }
  const server = buildPluginHttpMcpServerForAuth(identity, rawValue, false);
  return server?.definition.url
    ? { url: server.definition.url, headers: server.headers }
    : null;
}
