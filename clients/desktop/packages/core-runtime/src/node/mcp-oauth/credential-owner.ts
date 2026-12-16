import type {
  McpServerConfigData,
  McpServerDefinitionData,
} from '@canopy/protocol/mcp-servers';
import type { McpCredentialOwner } from '../mcp-auth/types';
import {
  mcpOAuthScope,
  mcpOAuthSubjectIds,
  type McpOAuthSubject,
} from './subject';
import type { McpOAuthTokenAuthority } from './token-authority';
import type { McpOAuthTokenClient } from './token-client';

/**
 * Lane 5's owner over the portable subject: main's
 * `createMcpOAuthCredentialOwner` with the daemon's authority and refresh
 * client. A device subject's definition comes from the injected repository
 * read (null when the server or config is gone).
 */
export function createPortableMcpOAuthCredentialOwner(deps: {
  tokens: McpOAuthTokenClient;
  authority: McpOAuthTokenAuthority;
  readDeviceSubject(
    serverId: string,
    configId: string,
  ): Promise<{
    definition: McpServerDefinitionData;
    config: McpServerConfigData;
  } | null>;
  /** Reports an invalidation failure; the owner never throws from invalidate. */
  reportInvalidationFailure?(error: unknown): void;
}): McpCredentialOwner<McpOAuthSubject> {
  return {
    scopeOf: (subject): string => {
      const { serverId, configId } = mcpOAuthSubjectIds(subject);
      return mcpOAuthScope(serverId, configId);
    },
    resolve: async (subject, signal): Promise<string | null> => {
      if (subject.kind === 'declared')
        return deps.tokens.getValidAccessToken(
          subject.definition,
          subject.config,
          signal,
        );
      const loaded = await deps
        .readDeviceSubject(subject.serverId, subject.configId)
        .catch(() => null);
      if (!loaded) return null;
      return deps.tokens.getValidAccessToken(
        loaded.definition,
        loaded.config,
        signal,
      );
    },
    invalidate: async (subject, token, upstreamUrl): Promise<void> => {
      const { serverId, configId } = mcpOAuthSubjectIds(subject);
      await deps.authority
        .invalidateAccessToken(serverId, configId, token, upstreamUrl)
        .catch((error: unknown) => deps.reportInvalidationFailure?.(error));
    },
  };
}
