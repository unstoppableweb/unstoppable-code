import type {
  McpServerConfigData,
  McpServerDefinitionData,
} from '@canopy/protocol/mcp-servers';

/**
 * Types only (r3 §4): the shape of an MCP access-token read through
 * `core.vault.executionSecret.read`. CF-0r owns the operation; nothing
 * registers or serves it here.
 */
export interface McpOAuthAccessSecretSource {
  readonly kind: 'mcp-oauth-access';
  readonly subject:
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
  readonly upstreamUrl: string;
}

/** The only purpose an MCP access token is read for. */
export type McpOAuthAccessSecretPurpose = 'mcp.upstream.forward';

/**
 * The access token only; the daemon refreshes first. An outage throws
 * (the proxy answers 503), never resolves to "no token" (which reads 401).
 */
export interface McpOAuthAccessSecretReadResult {
  readonly status: 'ok';
  readonly value: string;
}

/** The stateless rejection of a forwarded token, by digest (r3 correction 7). */
export interface McpOAuthAccessSecretReject {
  readonly source: McpOAuthAccessSecretSource;
  readonly upstreamUrl: string;
  /** Lower-case hex SHA-256 of the rejected access token. */
  readonly accessTokenSha256: string;
}
