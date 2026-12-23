import { Buffer } from 'node:buffer';
import {
  CORE_VAULT_EXECUTION_SECRET_INSTRUCTION_DEFINITIONS,
  CORE_VAULT_EXECUTION_SECRET_QUERY_DEFINITIONS,
  vaultError,
  type VaultExecutionReadPurpose,
  type VaultExecutionReadSource,
  type VaultExecutionSecretReadResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import {
  DAEMON_VAULT_FAMILY_ROWS,
  VAULT_FAMILY_EXECUTION_PURPOSE,
  daemonVaultFamilyRow,
  type DaemonVaultFamily,
  type DaemonVaultFamilyRow,
} from './families';
import type { VaultFamilyAuthority } from './github-credential-authority';
import type { VaultFamilyExecutionSource } from './execution-secret-reader';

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
      // CAN-10593: served once the owned row is active; the mirror never is.
      family: 'linear-token.owned',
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
  // CAN-10597: a read would hand out every account's keys; the gateway
  // custody's lease selects one key after its owner check.
  'model-gateway',
  'local-model-gateway',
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

type VaultExecutionSecretRead = VaultExecutionSecretReadResult['reads'][number];

/**
 * Whether an owned family's execution source is served (CF-0r): active,
 * `owned`, `executionRead: 'debt'` and readable for the execution purpose.
 * Every reader composed from `VaultFamilyExecutionSource` admits through it
 * (CAN-6998's lease op too).
 */
export function vaultFamilyExecutionReadServed(
  row: DaemonVaultFamilyRow,
): boolean {
  return (
    row.state === 'active' &&
    row.custody === 'owned' &&
    row.executionRead === 'debt' &&
    row.readPurposes.includes(VAULT_FAMILY_EXECUTION_PURPOSE)
  );
}

/** One owned family's copy, read for this call only; the material is zeroed. */
async function readOwned(
  authority: VaultFamilyAuthority,
): Promise<VaultExecutionSecretRead> {
  const resolved = await authority.resolve(VAULT_FAMILY_EXECUTION_PURPOSE);
  if (resolved.kind === 'absent') return { status: 'missing' };
  if (resolved.kind === 'blocked')
    return refused('core.vault.executionSecret.unavailable');
  try {
    const { material } = resolved;
    // A view, not a copy: the only bytes left are the ones zeroed below.
    return {
      status: 'ok',
      value: Buffer.from(
        material.buffer,
        material.byteOffset,
        material.byteLength,
      ).toString('utf8'),
    };
  } finally {
    resolved.material.fill(0);
  }
}

/**
 * CF-0r (CAN-10238): the definitions and refusals of
 * `core.vault.executionSecret.read` / `reject`. A row is served only when its
 * family is `active`, `executionRead: 'debt'` and `owned`, and trusted
 * composition passed that family's authority in `families` (CAN-10593: the
 * Linear token once `linear-token.owned` is active). Every source is checked
 * before any copy is read, so a refusal reads nothing; a read resolves each
 * family once, answers `ok` or `missing`, and refuses a blocked copy as
 * `unavailable`. Nothing is cached or logged. `reject` serves no family yet.
 * The daemon grants both only to the launching desktop's proven peer
 * (CAN-9910), each call under its live lease (CAN-10311).
 */
export function createVaultExecutionReadModule(
  options: {
    /** Trusted composition only; defaults to the compiled table. */
    readonly rows?: readonly DaemonVaultFamilyRow[];
    /** Trusted composition only: the owned families' authorities. */
    readonly families?: readonly VaultFamilyExecutionSource[];
  } = {},
): RuntimeModule {
  const rows = options.rows ?? DAEMON_VAULT_FAMILY_ROWS;
  const served = new Map<string, VaultFamilyAuthority>();
  for (const { row, authority } of options.families ?? [])
    if (vaultFamilyExecutionReadServed(row)) served.set(row.family, authority);
  const tableRow = (
    source: VaultExecutionReadSource,
  ): VaultExecutionReadRow | null => {
    const key = vaultExecutionReadSourceKey(source);
    return VAULT_EXECUTION_READ_TABLE.find((row) => row.source === key) ?? null;
  };
  /** Each source's owned authority, or the refusal for the whole call. */
  function admit(
    sources: readonly VaultExecutionReadSource[],
    purpose: VaultExecutionReadPurpose | null,
  ): VaultFamilyAuthority[] {
    const found = sources.map(tableRow);
    // Every source is checked before any custody: one refusal, no partial read.
    for (const row of found)
      if (!row || (purpose !== null && !row.purposes.includes(purpose)))
        refused('core.vault.executionSecret.notGranted');
    const authorities: VaultFamilyAuthority[] = [];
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
      const authority = served.get(family.family);
      // An owned family whose reader composition didn't pass is unavailable.
      if (!authority) refused('core.vault.executionSecret.unavailable');
      authorities.push(authority);
    }
    return authorities;
  }
  async function read(
    sources: readonly VaultExecutionReadSource[],
    purpose: VaultExecutionReadPurpose,
  ): Promise<VaultExecutionSecretReadResult> {
    const authorities = admit(sources, purpose);
    const copies = new Map<
      VaultFamilyAuthority,
      Promise<VaultExecutionSecretRead>
    >();
    const reads: VaultExecutionSecretRead[] = [];
    for (const authority of authorities) {
      let copy = copies.get(authority);
      if (!copy) {
        copy = readOwned(authority);
        copies.set(authority, copy);
      }
      reads.push(await copy);
    }
    return { reads };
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
          read(sources, purpose),
      },
      instructions: {
        // No owned family serves an MCP access token yet: refused as before.
        'core.vault.executionSecret.reject': ({ source, upstreamUrl }) => {
          admit([{ ...source, upstreamUrl }], null);
          return refused('core.vault.executionSecret.unavailable');
        },
      },
      streams: {},
    },
  });
}
