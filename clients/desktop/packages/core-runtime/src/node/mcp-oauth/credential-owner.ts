import type {
  McpServerConfigData,
  McpServerDefinitionData,
} from '@canopy/protocol/mcp-servers';
import { McpOAuthUpstreamMismatchError } from './errors';
import {
  mcpOAuthStoredUpstreamUrl,
  mcpOAuthSubjectIds,
  type McpOAuthSubject,
} from './subject';
import type { McpOAuthTokenAuthority } from './token-authority';
import type { McpOAuthTokenClient } from './token-client';

function sameUpstream(
  definition: McpServerDefinitionData,
  upstreamUrl: string,
): boolean {
  try {
    return (
      definition.url !== undefined &&
      mcpOAuthStoredUpstreamUrl(definition.url) ===
        mcpOAuthStoredUpstreamUrl(upstreamUrl)
    );
  } catch {
    return false;
  }
}

export function createMcpOAuthAccessCustody(deps: {
  tokens: Pick<McpOAuthTokenClient, 'getValidAccessToken'>;
  authority: Pick<McpOAuthTokenAuthority, 'rejectAccessToken'>;
  readDeviceSubject(
    serverId: string,
    configId: string,
    signal?: AbortSignal,
  ): Promise<{
    definition: McpServerDefinitionData;
    config: McpServerConfigData;
  } | null>;
}): {
  read(request: {
    readonly subject: McpOAuthSubject;
    readonly upstreamUrl: string;
    readonly signal: AbortSignal;
  }): Promise<string | null>;
  reject(request: {
    readonly subject: McpOAuthSubject;
    readonly upstreamUrl: string;
    readonly accessTokenSha256: string;
  }): Promise<{ readonly invalidated: boolean }>;
} {
  return {
    read: async ({ subject, upstreamUrl, signal }) => {
      const loaded =
        subject.kind === 'declared'
          ? subject
          : await deps.readDeviceSubject(
              subject.serverId,
              subject.configId,
              signal,
            );
      if (!loaded) return null;
      if (!sameUpstream(loaded.definition, upstreamUrl))
        throw new McpOAuthUpstreamMismatchError();
      return deps.tokens.getValidAccessToken(
        loaded.definition,
        loaded.config,
        signal,
      );
    },
    reject: ({ subject, upstreamUrl, accessTokenSha256 }) => {
      const { serverId, configId } = mcpOAuthSubjectIds(subject);
      return deps.authority.rejectAccessToken({
        serverId,
        configId,
        upstreamUrl,
        accessTokenSha256,
      });
    },
  };
}
