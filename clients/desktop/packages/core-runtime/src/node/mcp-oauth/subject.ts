import type {
  McpServerConfigData,
  McpServerDefinitionData,
} from '@canopy/protocol/mcp-servers';

export type McpOAuthSubject =
  | {
      readonly kind: 'device';
      readonly serverId: string;
      readonly configId: string;
    }
  | {
      readonly kind: 'declared';
      readonly definition: McpServerDefinitionData;
      readonly config: McpServerConfigData;
    };

export function mcpOAuthAttachReadsStore(
  definition: Pick<McpServerDefinitionData, 'url'>,
  config: Pick<McpServerConfigData, 'authToken'>,
): boolean {
  if (definition.url === undefined || config.authToken) return false;
  try {
    return new URL(definition.url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function mcpOAuthTokenKey(serverId: string, configId: string): string {
  return `${serverId}:${configId}`;
}

export function mcpOAuthScope(serverId: string, configId: string): string {
  return `${serverId}\0${configId}`;
}

export function mcpOAuthSubjectIds(subject: McpOAuthSubject): {
  serverId: string;
  configId: string;
} {
  return subject.kind === 'device'
    ? { serverId: subject.serverId, configId: subject.configId }
    : { serverId: subject.definition.id, configId: subject.config.id };
}

export function mcpOAuthStoredUpstreamUrl(url: string): string {
  const parsed = new URL(url);
  parsed.hash = '';
  return parsed.toString();
}

export interface McpOAuthStatusBinding {
  readonly upstreamUrl: string | null;
  readonly upstreamUrlError?: string;
  readonly clientIdConfigured: boolean;
  readonly tokenUrlConfigured: boolean;
}

export function mcpOAuthStatusBindingForDefinition(
  definition: Pick<McpServerDefinitionData, 'url' | 'oauth'>,
): McpOAuthStatusBinding {
  let upstreamUrl: string | null;
  let upstreamUrlError: string | undefined;
  try {
    upstreamUrl = mcpOAuthStoredUpstreamUrl(definition.url ?? '');
  } catch (error: unknown) {
    upstreamUrl = null;
    upstreamUrlError = error instanceof Error ? error.message : 'Unknown error';
  }
  return {
    upstreamUrl,
    ...(upstreamUrlError !== undefined ? { upstreamUrlError } : {}),
    clientIdConfigured: Boolean(definition.oauth?.clientId?.trim()),
    tokenUrlConfigured: Boolean(definition.oauth?.tokenUrl?.trim()),
  };
}
