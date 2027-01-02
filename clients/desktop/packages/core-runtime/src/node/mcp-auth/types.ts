export const MCP_CREDENTIAL_ID_PATTERN = /^mcpc1_[A-Za-z0-9_-]{22}$/;
export const MCP_AUTHORIZATION_PURPOSES = ['mcp.upstream.forward'] as const;
export type McpAuthorizationPurpose =
  (typeof MCP_AUTHORIZATION_PURPOSES)[number];
export const MCP_AUTHORIZATION_TTL_MS = 60_000;
export const MCP_CREDENTIAL_BINDINGS_MAX = 8_192;

export interface McpCredentialRef {
  readonly credentialId: string;
}

export interface McpAuthorizationRequest {
  readonly credential: McpCredentialRef;
  readonly purpose: McpAuthorizationPurpose;
  readonly upstreamUrl: string;
  readonly signal?: AbortSignal;
}

export interface McpUpstreamAuthorization {
  apply(headers: Record<string, string>): 'applied' | 'stale';
  rejected(): Promise<void>;
}

export type McpAuthorizationOutcome =
  | { readonly status: 'none' }
  | {
      readonly status: 'authorized';
      readonly authorization: McpUpstreamAuthorization;
    };

export interface McpUpstreamAuthorizer {
  authorize(request: McpAuthorizationRequest): Promise<McpAuthorizationOutcome>;
}

export interface McpConnectionCredentials extends McpUpstreamAuthorizer {
  release(credential: McpCredentialRef): void;
  generation?(credential: McpCredentialRef): number | undefined;
}

export interface McpCredentialOwner<TSubject> {
  scopeOf(subject: TSubject): string;
  resolve(
    subject: TSubject,
    signal: AbortSignal | undefined,
    upstreamUrl?: string,
  ): Promise<string | null>;
  invalidate(
    subject: TSubject,
    token: string,
    upstreamUrl: string,
  ): Promise<void>;
}
