import { isSea } from 'node:sea';
import {
  ghChildEnvironment,
  locateBundledGh,
  readGitHubCliStatusWithGh,
} from '@canopy/core-platform/bundled-gh';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  createCoreIntegrationHandlers,
  parseGitHubCliStatusOutput,
  type CoreIntegrationReadHost,
  type GitHubCliStatusReadHost,
  type LinearIntegrationReadPort,
} from '@canopy/core-runtime/node/github';
import {
  createLinearPreviewTransport,
  createLinearReferencePreviewReader,
  type LinearPreviewCredential,
  type LinearReferencePreviewReader,
} from '@canopy/core-runtime/node/linear';
import {
  VAULT_FAMILY_EXECUTION_PURPOSE,
  type VaultFamilyAuthority,
  type VaultFamilyPresenceSource,
} from '@canopy/core-runtime/node/vault';
import {
  CORE_INTEGRATION_CONNECTIONS_PEER_GRANT,
  CORE_INTEGRATION_LINEAR_PREVIEW_SCOPE_QUERY_DEFINITIONS,
  CORE_INTEGRATION_QUERIES,
  type CoreIntegrationLinearPreviewScopeResult,
} from '@canopy/protocol/canopy-core';

export const CORE_INTEGRATION_CONNECTIONS_OPERATIONS: readonly string[] = [
  'core.integration.get',
  'core.integration.list',
  'core.integration.resource.list',
  'core.integration.resource.get',
  'core.integration.linear.preview.scope',
];

function peerOnly<T extends { readonly requiredGrants: readonly string[] }>(
  definition: T,
): T {
  return {
    ...definition,
    requiredGrants: [CORE_INTEGRATION_CONNECTIONS_PEER_GRANT],
  };
}

const QUERY_DEFINITIONS = {
  'core.integration.get': peerOnly(
    CORE_INTEGRATION_QUERIES['core.integration.get'],
  ),
  'core.integration.list': peerOnly(
    CORE_INTEGRATION_QUERIES['core.integration.list'],
  ),
  'core.integration.resource.list': peerOnly(
    CORE_INTEGRATION_QUERIES['core.integration.resource.list'],
  ),
  'core.integration.resource.get': peerOnly(
    CORE_INTEGRATION_QUERIES['core.integration.resource.get'],
  ),
  ...CORE_INTEGRATION_LINEAR_PREVIEW_SCOPE_QUERY_DEFINITIONS,
};

export interface DaemonIntegrationGitHub {
  describe: CoreIntegrationReadHost['github']['describe'];
  listRepositories(
    signal: AbortSignal,
  ): ReturnType<CoreIntegrationReadHost['github']['listRepositories']>;
}

export interface DaemonIntegrationLinearSource {
  readonly credentials: Pick<VaultFamilyAuthority, 'resolve'> &
    VaultFamilyPresenceSource;
  readonly legacyGeneration: (() => Promise<string | null>) | null;
  readonly accountId: () => Promise<string>;
  readonly send?: typeof fetch;
  readonly endpoint?: string | null;
  readonly isBlockedByEgress?: (endpoint: string) => Promise<boolean>;
  readonly isBlockedByEgressSync?: (endpoint: string) => boolean;
}

async function resolveLinearCredential(
  credentials: DaemonIntegrationLinearSource['credentials'],
): Promise<LinearPreviewCredential | null> {
  const resolved = await credentials.resolve(VAULT_FAMILY_EXECUTION_PURPOSE);
  if (resolved.kind !== 'available') return null;
  try {
    return {
      token: new TextDecoder().decode(resolved.material),
      admit: (use) => resolved.admit(use),
    };
  } finally {
    resolved.material.fill(0);
  }
}

export interface DaemonLinearReadPort extends LinearIntegrationReadPort {
  readPreviewScope(): Promise<CoreIntegrationLinearPreviewScopeResult>;
}

export function createDaemonLinearPreviewReader(
  source: DaemonIntegrationLinearSource,
): LinearReferencePreviewReader {
  return createLinearReferencePreviewReader({
    resolveCredential: () => resolveLinearCredential(source.credentials),
    resolveAccountId: source.accountId,
    transport: createLinearPreviewTransport(
      source.endpoint === null
        ? {
            send: source.send ?? globalThis.fetch,
            isBlockedByEgress: () => Promise.resolve(true),
          }
        : {
            send: source.send ?? globalThis.fetch,
            ...(source.endpoint !== undefined && { endpoint: source.endpoint }),
            ...(source.isBlockedByEgress && {
              isBlockedByEgress: source.isBlockedByEgress,
            }),
            ...(source.isBlockedByEgressSync && {
              isBlockedByEgressSync: source.isBlockedByEgressSync,
            }),
          },
    ),
  });
}

export function createDaemonLinearReadPort(
  source: DaemonIntegrationLinearSource,
  reader: LinearReferencePreviewReader = createDaemonLinearPreviewReader(
    source,
  ),
): DaemonLinearReadPort {
  return {
    readCredentialState: async () => {
      const presence = await source.credentials.presence();
      if (presence !== 'absent' || source.legacyGeneration === null)
        return presence;
      try {
        return (await source.legacyGeneration()) === null ? 'absent' : 'stored';
      } catch {
        return 'unreadable';
      }
    },
    readCurrentScope: () => reader.readScope(),
    readPreviewScope:
      async (): Promise<CoreIntegrationLinearPreviewScopeResult> => {
        const scope = await reader.readScope();
        if (scope !== null) return { scope };
        if (source.legacyGeneration !== null) {
          const presence = await source.credentials.presence();
          if (presence === 'absent') {
            const legacy = await source.legacyGeneration().catch(() => null);
            if (legacy !== null) {
              throw new CanopyOperationError({
                kind: 'failed_precondition',
                code: 'core.integration.linear.credentialStale',
                message:
                  'The stored Linear API token must be seeded before reading preview scope.',
                retry: { kind: 'same_request' },
              });
            }
          }
        }
        return { scope: null };
      },
    readTeamKeys: () => reader.readTeamKeys(),
    readIssue: (request) => reader.readIssue(request),
  };
}

export function createDaemonGitHubCliObserver(
  environment: Readonly<Record<string, string | undefined>>,
  run?: GitHubCliStatusReadHost['runGitHubCliStatus'],
): CoreIntegrationReadHost['observeGitHubCli'] {
  return async ({ signal }) => {
    const result = run
      ? await run({
          signal,
          environmentTokens: undefined,
          configDirectory: undefined,
        })
      : await readGitHubCliStatusWithGh({
          ghPath: locateBundledGh({
            isSea: isSea(),
            execPath: process.execPath,
            argv1: process.argv[1],
            platform: process.platform,
            arch: process.arch,
          }),
          env: ghChildEnvironment(environment),
          signal,
        });
    return result.kind === 'output'
      ? parseGitHubCliStatusOutput(result.stdout)
      : result;
  };
}

export function createDaemonIntegrationConnections(options: {
  readonly authorityId: string;
  readonly github: DaemonIntegrationGitHub;
  readonly observeGitHubCli: CoreIntegrationReadHost['observeGitHubCli'];
  readonly linear: LinearIntegrationReadPort & {
    readonly readPreviewScope?: () => Promise<CoreIntegrationLinearPreviewScopeResult>;
  };
}): RuntimeModule {
  const handlers = createCoreIntegrationHandlers({
    authorityId: options.authorityId,
    github: {
      describe: () => options.github.describe(),
      listRepositories: ({ signal }) =>
        options.github.listRepositories(signal ?? new AbortController().signal),
    },
    observeGitHubCli: options.observeGitHubCli,
    linear: options.linear,
  });
  return defineRuntimeModule({
    name: 'core.integration.connections',
    plane: 'core',
    services: [],
    definitions: {
      queries: QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        ...handlers,
        'core.integration.linear.preview.scope': async () =>
          options.linear.readPreviewScope
            ? options.linear.readPreviewScope()
            : { scope: await options.linear.readCurrentScope() },
      },
      instructions: {},
      streams: {},
    },
  });
}
