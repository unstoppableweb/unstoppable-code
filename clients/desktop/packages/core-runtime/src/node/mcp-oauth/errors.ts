import { legacySecretNeedsAppMessage } from '@canopy/protocol/canopy-core';

export const MCP_OAUTH_NEEDS_APP_MESSAGE =
  legacySecretNeedsAppMessage('mcp-oauth-tokens');

export class McpOAuthTokenStoreUnavailableError extends Error {
  constructor(
    message = 'MCP sign-in storage is temporarily unavailable. Try again shortly.',
  ) {
    super(message);
    this.name = 'McpOAuthTokenStoreUnavailableError';
  }
}

export class McpOAuthUpstreamMismatchError extends Error {
  constructor() {
    super("The MCP server's address changed. Try again.");
    this.name = 'McpOAuthUpstreamMismatchError';
  }
}

export class McpOAuthAttachUnavailableError extends Error {
  constructor(
    message = 'MCP sign-in is temporarily unavailable. Try again shortly.',
  ) {
    super(message);
    this.name = 'McpOAuthAttachUnavailableError';
  }
}

export class McpOAuthRefreshUnavailable extends Error {
  constructor(readonly revision: string) {
    super('MCP authorization is temporarily unavailable. Try again shortly.');
    this.name = 'McpOAuthRefreshUnavailable';
  }
}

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
