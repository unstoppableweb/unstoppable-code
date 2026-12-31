import { createHash } from 'node:crypto';
import type {
  McpServerConfigData,
  McpServerDefinitionData,
} from '@canopy/execution-engine/types/mcp-servers';
import {
  McpCredentialBroker,
  type McpCredentialOwner,
} from '@canopy/core-runtime/node/mcp-auth';
import type { VaultMcpOAuthSubject } from '@canopy/protocol/canopy-core';
import {
  McpOAuthAccessUnavailableError,
  readMcpOAuthAccessTokenInDaemon,
  rejectMcpOAuthAccessTokenInDaemon,
} from '../lib/daemon-mcp-server-route';
import { logMainProcessError } from '../lib/main-process-logging';
import { waitForFirstMcpOAuthSeedAttempt } from './oauth-seed-attempt';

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

export function mcpOAuthScope(serverId: string, configId: string): string {
  return `${serverId}\0${configId}`;
}

export function mcpOAuthSubjectForRegistration(registration: {
  serverId: string;
  configId: string;
  oauthDefinition?: McpServerDefinitionData;
  oauthConfig?: McpServerConfigData;
}): McpOAuthSubject {
  return registration.oauthDefinition && registration.oauthConfig
    ? {
        kind: 'declared',
        definition: registration.oauthDefinition,
        config: registration.oauthConfig,
      }
    : {
        kind: 'device',
        serverId: registration.serverId,
        configId: registration.configId,
      };
}

function subjectIds(subject: McpOAuthSubject): {
  serverId: string;
  configId: string;
} {
  return subject.kind === 'device'
    ? { serverId: subject.serverId, configId: subject.configId }
    : { serverId: subject.definition.id, configId: subject.config.id };
}

function wireSubject(subject: McpOAuthSubject): VaultMcpOAuthSubject | null {
  if (subject.kind === 'device')
    return {
      kind: 'device',
      serverId: subject.serverId,
      configId: subject.configId,
    };
  if (subject.definition.type !== 'http') return null;
  return {
    kind: 'declared',
    definition: { ...subject.definition, type: 'http' },
    config: subject.config,
  };
}

export function createMcpOAuthCredentialOwner(
  deps: {
    onInvalidated?: (scope: string) => void;
  } = {},
): McpCredentialOwner<McpOAuthSubject> {
  return {
    scopeOf: (subject): string => {
      const { serverId, configId } = subjectIds(subject);
      return mcpOAuthScope(serverId, configId);
    },
    resolve: async (subject, signal, upstreamUrl): Promise<string | null> => {
      const wire = wireSubject(subject);
      if (!wire) return null;
      if (!upstreamUrl)
        throw new McpOAuthAccessUnavailableError('no_upstream_url');
      await waitForFirstMcpOAuthSeedAttempt(signal);
      return readMcpOAuthAccessTokenInDaemon(wire, upstreamUrl, signal);
    },
    invalidate: async (subject, token, upstreamUrl): Promise<void> => {
      const wire = wireSubject(subject);
      if (!wire) return;
      try {
        const invalidated = await rejectMcpOAuthAccessTokenInDaemon(
          wire,
          upstreamUrl,
          createHash('sha256').update(token).digest('hex'),
        );
        if (!invalidated) return;
        const { serverId, configId } = subjectIds(subject);
        deps.onInvalidated?.(mcpOAuthScope(serverId, configId));
      } catch (error) {
        logMainProcessError('MCP token invalidation failed', error);
      }
    },
  };
}

let credentials: { broker: McpCredentialBroker<McpOAuthSubject> } | null = null;

export function getMcpOAuthCredentials(): McpCredentialBroker<McpOAuthSubject> {
  if (!credentials) {
    let created: McpCredentialBroker<McpOAuthSubject> | null = null;
    const broker = new McpCredentialBroker<McpOAuthSubject>({
      owner: createMcpOAuthCredentialOwner({
        onInvalidated: (scope) => created?.revokeScope(scope),
      }),
    });
    created = broker;
    credentials = { broker };
  }
  return credentials.broker;
}

export function revokeMcpOAuthCredentialScope(
  serverId: string,
  configId: string,
): void {
  credentials?.broker.revokeScope(mcpOAuthScope(serverId, configId));
}

export function revokeAllMcpOAuthCredentialScopes(): void {
  credentials?.broker.revokeAllScopes();
}
