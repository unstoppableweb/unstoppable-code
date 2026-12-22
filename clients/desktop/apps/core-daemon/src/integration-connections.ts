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

/*
 * CAN-9907 L0: core-daemon serves `core.integration.get`, `list`,
 * `resource.list` and `resource.get`, which Electron main served in process.
 * The portable handlers run over the daemon's own sources: the GitHub
 * credential's configured state and repository listing (the vault PAT, else
 * the `gh` sign-in while the desktop holds no PAT), the bundled `gh auth
 * status` with the launch allowlist environment, and the Linear vault family
 * for the connection, team keys and issue previews. Main forwards the four
 * queries here and reads none of these sources for them.
 *
 * A Linear copy the desktop's file outran, or one never seeded, reads as no
 * token: the resource reads answer `core.integration.notAuthenticated` and the
 * connection still reads as stored from the legacy generation, so main seeds
 * once and asks again, as Linear issue search does.
 */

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

/** The daemon's GitHub listing module, as the reads use it. */
export interface DaemonIntegrationGitHub {
  describe: CoreIntegrationReadHost['github']['describe'];
  listRepositories(
    signal: AbortSignal,
  ): ReturnType<CoreIntegrationReadHost['github']['listRepositories']>;
}

export interface DaemonIntegrationLinearSource {
  /** The Linear family's active authority (the mirror until owned custody). */
  readonly credentials: Pick<VaultFamilyAuthority, 'resolve'> &
    VaultFamilyPresenceSource;
  /**
   * The desktop's legacy `linear-token.enc` generation; `null` under owned
   * custody, where the vault holds the only copy.
   */
  readonly legacyGeneration: (() => Promise<string | null>) | null;
  /** The Canopy account the preview scope binds; `''` when signed out. */
  readonly accountId: () => Promise<string>;
  readonly send?: typeof fetch;
  /** Linear's GraphQL endpoint; `null` refuses every request. */
  readonly endpoint?: string | null;
  readonly isBlockedByEgress?: (endpoint: string) => Promise<boolean>;
  readonly isBlockedByEgressSync?: (endpoint: string) => boolean;
}

/** The usable Linear token and its admission, or `null`; material zeroed. */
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

/** The Linear connection's read port, plus the daemon-served preview scope. */
export interface DaemonLinearReadPort extends LinearIntegrationReadPort {
  readPreviewScope(): Promise<CoreIntegrationLinearPreviewScopeResult>;
}

/** The Linear connection's read port over the daemon's vault family. */
export function createDaemonLinearReadPort(
  source: DaemonIntegrationLinearSource,
  reader: LinearReferencePreviewReader = createLinearReferencePreviewReader({
    resolveCredential: () => resolveLinearCredential(source.credentials),
    resolveAccountId: source.accountId,
    transport: createLinearPreviewTransport(
      // No endpoint (an unconfigured E2E build) sends nothing anywhere.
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
  }),
): DaemonLinearReadPort {
  return {
    readCredentialState: async () => {
      const presence = await source.credentials.presence();
      if (presence !== 'absent' || source.legacyGeneration === null)
        return presence;
      // Mirror custody: the desktop's file is the key's authority until the
      // copy is seeded, so a saved file reads as stored.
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
    // The reader coalesces reads across callers and caches the catalog for
    // five minutes, so one caller's signal must not abort them.
    readTeamKeys: () => reader.readTeamKeys(),
    readIssue: (request) => reader.readIssue(request),
  };
}

/** `gh auth status --json hosts` with the launch allowlist environment only. */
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
