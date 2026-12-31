import type {
  McpServerConfigData,
  McpServerDefinitionData,
} from '@canopy/protocol/mcp-servers';

/**
 * What an MCP OAuth credential stands for, over the portable protocol
 * definition types (CAN-10239). Electron main keeps its own copy in
 * `mcp/oauth-credentials.ts` until the cutover; the two are structurally the
 * same, so a main subject is assignable to this one.
 */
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

/** The token document key of one server config. */
export function mcpOAuthTokenKey(serverId: string, configId: string): string {
  return `${serverId}:${configId}`;
}

/** Revocation scope of one server config: `${serverId}\0${configId}`, as main's. */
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

/**
 * The token store's canonical upstream URL: the URL without its fragment.
 * Unlike `@canopy/mcp-oauth-core`'s helper it accepts any scheme, as main's
 * token store does; an unparseable URL throws `TypeError('Invalid URL')`.
 */
export function mcpOAuthStoredUpstreamUrl(url: string): string {
  const parsed = new URL(url);
  parsed.hash = '';
  return parsed.toString();
}

/**
 * The parts of a definition a status read compares a stored token against.
 * `upstreamUrl` is null when the definition's URL does not parse; main's
 * definition-aware status reports that as an error once a token is stored.
 */
export interface McpOAuthStatusBinding {
  readonly upstreamUrl: string | null;
  /** Why `upstreamUrl` is null, in the words main's status would report. */
  readonly upstreamUrlError?: string;
  readonly clientIdConfigured: boolean;
  readonly tokenUrlConfigured: boolean;
}

/** One binding helper for device and declared subjects, so the port never reads the repository. */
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
