import {
  CORE_VAULT_EXECUTION_SECRET_INSTRUCTION_DEFINITIONS,
  CORE_VAULT_EXECUTION_SECRET_QUERY_DEFINITIONS,
  vaultError,
  type VaultExecutionReadPurpose,
  type VaultExecutionReadSource,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import {
  DAEMON_VAULT_FAMILY_ROWS,
  daemonVaultFamilyRow,
  type DaemonVaultFamily,
  type DaemonVaultFamilyRow,
} from './families';

/** `<kind>:<provider or family>`: one row of the compiled table per source. */
export type VaultExecutionReadSourceKey =
  | 'integration-token:github-pat'
  | 'integration-token:linear'
  | 'stored-secret:environment'
  | 'stored-secret:mcp.server'
  | 'mcp-oauth-access';

export interface VaultExecutionReadRow {
  readonly source: VaultExecutionReadSourceKey;
  /** The vault family that holds it; null while no row exists for it yet. */
  readonly family: DaemonVaultFamily | null;
  readonly purposes: readonly VaultExecutionReadPurpose[];
}

const EXECUTION = Object.freeze([
  'pipeline.execution',
  'script.execute',
  'harness.spawnEnv',
] as const);

/**
 * q-10 (a), r6 §7.4: the compiled family and purpose table. Each row is named
 * debt (CAN-10238-vault-execution-read.yaml), deleted when its consumer runs
 * in the daemon (Lane 3, CAN-9909; Lane 5). A source or purpose outside it is
 * `notGranted`. `stored-secret:environment` keeps `family: null` while the
 * `user-environment-secrets` family is a mirror (CAN-10295); its consumers
 * are Lane 4's pipelines and scripts (CAN-9910) and Lane 3's
 * `harness.spawnEnv`. `mcp.server` has no family: the daemon's in-process reader
 * (`createDaemonExecutionSecretReader`) reads its plaintext server files and
 * never maps `definition/oauth/clientSecret` (MCP_OAUTH_CLIENT_SECRET_SLOT),
 * while its wire read stays `custodyLegacy`; `mcp-oauth-access`
 * returns the access token only, for the agent MCP HTTP proxy, cloud
 * reach-back and main's `owner.mcp.*` owner (tool refresh and settings probes
 * move into the daemon instead of reading back).
 */
export const VAULT_EXECUTION_READ_TABLE: readonly VaultExecutionReadRow[] =
  Object.freeze([
    Object.freeze({
      source: 'integration-token:github-pat',
      family: 'github-pat',
      purposes: EXECUTION,
    } as const),
    Object.freeze({
      source: 'integration-token:linear',
      family: 'linear-token',
      purposes: EXECUTION,
    } as const),
    Object.freeze({
      source: 'stored-secret:environment',
      family: null,
      purposes: EXECUTION,
    } as const),
    Object.freeze({
      source: 'stored-secret:mcp.server',
      family: null,
      purposes: Object.freeze([
        'catalog.materialize',
        'mcp.upstream.forward',
        'harness.spawnEnv',
      ] as const),
    } as const),
    Object.freeze({
      source: 'mcp-oauth-access',
      family: null,
      purposes: Object.freeze(['mcp.upstream.forward'] as const),
    } as const),
  ]);

/** Never readable over the wire, by any purpose (q-10 (a), q-7). */
export const VAULT_EXECUTION_NEVER_READABLE = Object.freeze([
  'mcp-oauth-refresh-token',
  'oauth-client-secret',
  'workflow-data-key',
  'agent.chat',
  'cloud-account',
  'copilot-account',
  'remote-control-device-key',
  'remote-control-device-key.mirror',
  'workflow-vault-keys',
] as const);

export function vaultExecutionReadSourceKey(
  source: VaultExecutionReadSource,
): VaultExecutionReadSourceKey {
  switch (source.kind) {
    case 'integration-token':
      return source.provider === 'linear'
        ? 'integration-token:linear'
        : 'integration-token:github-pat';
    case 'stored-secret':
      return source.family === 'environment'
        ? 'stored-secret:environment'
        : 'stored-secret:mcp.server';
    case 'mcp-oauth-access':
      return 'mcp-oauth-access';
  }
}

function refused(
  code:
    | 'core.vault.executionSecret.notGranted'
    | 'core.vault.executionSecret.unavailable'
    | 'core.vault.executionSecret.custodyLegacy',
): never {
  // Codes only: never a family, ref, purpose or value.
  throw new CanopyOperationError(vaultError(code));
}

/**
 * CF-0r (CAN-10238): the definitions and refusals of
 * `core.vault.executionSecret.read` / `reject`. A row is served only when its
 * family is `active`, `executionRead: 'debt'` and `owned`; no row is, and no
 * reader is composed, so every call is refused and nothing is ever read,
 * cached or logged. The daemon grants it only to the launching desktop's
 * proven peer (CAN-9910), each call under its live lease (CAN-10311).
 */
export function createVaultExecutionReadModule(
  options: {
    /** Trusted composition only; defaults to the compiled table. */
    readonly rows?: readonly DaemonVaultFamilyRow[];
  } = {},
): RuntimeModule {
  const rows = options.rows ?? DAEMON_VAULT_FAMILY_ROWS;
  const tableRow = (
    source: VaultExecutionReadSource,
  ): VaultExecutionReadRow | null => {
    const key = vaultExecutionReadSourceKey(source);
    return VAULT_EXECUTION_READ_TABLE.find((row) => row.source === key) ?? null;
  };
  function admit(
    sources: readonly VaultExecutionReadSource[],
    purpose: VaultExecutionReadPurpose | null,
  ): never {
    const found = sources.map(tableRow);
    // Every source is checked before any custody: one refusal, no partial read.
    for (const row of found)
      if (!row || (purpose !== null && !row.purposes.includes(purpose)))
        refused('core.vault.executionSecret.notGranted');
    for (const row of found) {
      const family = row?.family
        ? daemonVaultFamilyRow(row.family, rows)
        : null;
      if (
        !family ||
        family.state !== 'active' ||
        family.executionRead !== 'debt' ||
        family.custody !== 'owned'
      )
        refused('core.vault.executionSecret.custodyLegacy');
    }
    // An owned family's reader arrives with its custody switch (CF-0b).
    refused('core.vault.executionSecret.unavailable');
  }
  return defineRuntimeModule({
    name: 'core.vault.executionSecret',
    plane: 'core',
    services: [],
    definitions: {
      queries: CORE_VAULT_EXECUTION_SECRET_QUERY_DEFINITIONS,
      instructions: CORE_VAULT_EXECUTION_SECRET_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.vault.executionSecret.read': ({ purpose, sources }) =>
          admit(sources, purpose),
      },
      instructions: {
        'core.vault.executionSecret.reject': ({ source, upstreamUrl }) =>
          admit([{ ...source, upstreamUrl }], null),
      },
      streams: {},
    },
  });
}
