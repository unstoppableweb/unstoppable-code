/**
 * The token document could not be read or written now (vault locked,
 * unavailable, or an unresolved write conflict). Fixed text; never carries
 * the vault's error. Never means "signed out".
 */
export class McpOAuthTokenStoreUnavailableError extends Error {
  constructor() {
    super('MCP sign-in storage is temporarily unavailable. Try again shortly.');
    this.name = 'McpOAuthTokenStoreUnavailableError';
  }
}

/**
 * A refresh could not decide now: a network error, a 5xx, a rate limit or
 * any token-endpoint answer that does not revoke the grant. The grant stays;
 * the broker reports unavailable (main's proxy answers 503). Same text as
 * main's `McpOAuthRefreshUnavailable`.
 */
export class McpOAuthRefreshUnavailable extends Error {
  constructor(readonly revision: string) {
    super('MCP authorization is temporarily unavailable. Try again shortly.');
    this.name = 'McpOAuthRefreshUnavailable';
  }
}

/**
 * A token endpoint answered with an error status. Terminal only for a 4xx
 * with `invalid_grant`, `invalid_client` or `unauthorized_client`, 429
 * included, as main classifies it.
 */
export class McpOAuthTokenEndpointError extends Error {
  readonly requiresReauthorization: boolean;
  constructor(
    readonly status: number,
    code: string | undefined,
  ) {
    super(`OAuth token endpoint returned HTTP ${String(status)}.`);
    this.name = 'McpOAuthTokenEndpointError';
    this.requiresReauthorization =
      status >= 400 &&
      status < 500 &&
      ['invalid_grant', 'invalid_client', 'unauthorized_client'].includes(
        code ?? '',
      );
  }
}
