import { Buffer } from 'node:buffer';
import {
  CORE_VAULT_EXECUTION_SECRET_INSTRUCTION_DEFINITIONS,
  CORE_VAULT_EXECUTION_SECRET_QUERY_DEFINITIONS,
  VAULT_EXECUTION_SECRET_VALUE_MAX,
  VAULT_MCP_SERVER_EXECUTION_READ_PURPOSES,
  vaultError,
  type ExecutionSecretBinding,
  type VaultExecutionReadPurpose,
  type VaultExecutionReadSource,
  type VaultExecutionSecretReadResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { ExecutionSecretReader } from '../execution-secrets/types';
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
 * `harness.spawnEnv`. `mcp.server` is the `mcp-server` owned family
 * (CAN-10581 M-1b), the first served per reference: trusted composition
 * passes a reader over the server files merged with the family's document
 * (`createDaemonExecutionSecretReader`), which never maps
 * `definition/oauth/clientSecret` (MCP_OAUTH_CLIENT_SECRET_SLOT), and a
 * document it can't read is `unavailable`; `mcp-oauth-access`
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
      family: 'mcp-server',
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

/**
 * CAN-10901 (q-15): `core.vault.executionSecret.mcpServer.read`'s narrowed
 * table, for leased non-window callers that don't hold
 * `core.vault.executionRead`. Standalone MCP server values only, without
 * `catalog.materialize`; the reader never maps the client secret. Named debt,
 * deleted with CAN-5092 / CAN-6009.
 */
export const VAULT_MCP_SERVER_EXECUTION_READ_TABLE: readonly VaultExecutionReadRow[] =
  Object.freeze([
    Object.freeze({
      source: 'stored-secret:mcp.server',
      family: 'mcp-server',
      // The wire schema's purposes, so the schema and the table can't drift.
      purposes: Object.freeze([...VAULT_MCP_SERVER_EXECUTION_READ_PURPOSES]),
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
  // CAN-10761: a server's Remote Control key never leaves the daemon.
  'remote-control-host-key',
  'workflow-vault-keys',
  // CAN-10597: a read would hand out every account's keys; the gateway
  // custody's lease selects one key after its owner check.
  'model-gateway',
  'local-model-gateway',
  // CAN-10736: the demoted Linear mirror; only `linear-token.owned` is served.
  'linear-token',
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
 * An owned family read per reference rather than as one copy (CAN-10581:
 * `mcp-server`, one document of every server's values, read per server).
 */
export interface VaultFamilyExecutionReader {
  readonly row: DaemonVaultFamilyRow;
  readonly reader: ExecutionSecretReader;
}

/** How an admitted source is read: its family's one copy, or a reader. */
type Custody =
  | { readonly kind: 'copy'; readonly authority: VaultFamilyAuthority }
  | { readonly kind: 'reader'; readonly reader: ExecutionSecretReader };

/** A wire source as the reader's binding; the name only keeps them distinct. */
function readerBinding(
  source: VaultExecutionReadSource,
  index: number,
): ExecutionSecretBinding | null {
  const name = `SOURCE_${String(index)}`;
  switch (source.kind) {
    case 'stored-secret':
      return {
        name,
        source: {
          kind: 'stored-secret',
          family: source.family,
          record: source.record,
          ref: source.ref,
        },
      };
    case 'integration-token':
      return {
        name,
        source: { kind: 'integration-token', provider: source.provider },
      };
    case 'mcp-oauth-access':
      return null;
  }
}

/** One reader's values for `sources`, in order; any failure is `unavailable`. */
async function readReferences(
  reader: ExecutionSecretReader,
  sources: readonly VaultExecutionReadSource[],
  signal: AbortSignal,
): Promise<VaultExecutionSecretRead[]> {
  const bindings: ExecutionSecretBinding[] = [];
  for (const [index, source] of sources.entries()) {
    const binding = readerBinding(source, index);
    if (!binding) return refused('core.vault.executionSecret.unavailable');
    bindings.push(binding);
  }
  let reads: Awaited<ReturnType<ExecutionSecretReader['read']>>;
  try {
    reads = await reader.read(bindings, signal);
  } catch {
    return refused('core.vault.executionSecret.unavailable');
  }
  if (reads.length !== bindings.length)
    return refused('core.vault.executionSecret.unavailable');
  return reads.map((read): VaultExecutionSecretRead => {
    if (read.status !== 'ok') return { status: read.status };
    // Server files allow longer legacy values than one response carries. Only
    // that reference can't be served here; the rest of the call still is.
    return read.value.length > VAULT_EXECUTION_SECRET_VALUE_MAX
      ? { status: 'unsupported' }
      : { status: 'ok', value: read.value };
  });
}

/**
 * CF-0r (CAN-10238): the definitions and refusals of
 * `core.vault.executionSecret.read` / `reject`. A row is served only when its
 * family is `active`, `executionRead: 'debt'` and `owned`, and trusted
 * composition passed that family's authority in `families` (CAN-10593: the
 * Linear token once `linear-token.owned` is active). Every source is checked
 * before any copy is read, so a refusal reads nothing; a read resolves each
 * family once, answers `ok` or `missing`, and refuses a blocked copy as
 * `unavailable`. A family served per reference (CAN-10581: `mcp-server`)
 * instead passes a reader in `readers`, called once per call with all of its
 * sources; any failure of it is `unavailable`. Nothing is cached or logged.
 * `reject` serves no family yet.
 * The daemon grants both only to the launching desktop's proven peer
 * (CAN-9910), each call under its live lease (CAN-10311). CAN-10901:
 * `core.vault.executionSecret.mcpServer.read` admits and reads the same way
 * over VAULT_MCP_SERVER_EXECUTION_READ_TABLE, for every leased non-window
 * caller but the owner-proof session.
 */
export function createVaultExecutionReadModule(
  options: {
    /** Trusted composition only; defaults to the compiled table. */
    readonly rows?: readonly DaemonVaultFamilyRow[];
    /** Trusted composition only: the owned families' authorities. */
    readonly families?: readonly VaultFamilyExecutionSource[];
    /** Trusted composition only: owned families read per reference. */
    readonly readers?: readonly VaultFamilyExecutionReader[];
  } = {},
): RuntimeModule {
  const rows = options.rows ?? DAEMON_VAULT_FAMILY_ROWS;
  const served = new Map<string, Custody>();
  for (const { row, authority } of options.families ?? [])
    if (vaultFamilyExecutionReadServed(row))
      served.set(row.family, { kind: 'copy', authority });
  for (const { row, reader } of options.readers ?? [])
    if (vaultFamilyExecutionReadServed(row))
      served.set(row.family, { kind: 'reader', reader });
  const tableRow = (
    table: readonly VaultExecutionReadRow[],
    source: VaultExecutionReadSource,
  ): VaultExecutionReadRow | null => {
    const key = vaultExecutionReadSourceKey(source);
    return table.find((row) => row.source === key) ?? null;
  };
  /** Each source's owned custody, or the refusal for the whole call. */
  function admit(
    table: readonly VaultExecutionReadRow[],
    sources: readonly VaultExecutionReadSource[],
    purpose: VaultExecutionReadPurpose | null,
  ): Custody[] {
    const found = sources.map((source) => tableRow(table, source));
    // Every source is checked before any custody: one refusal, no partial read.
    for (const row of found)
      if (!row || (purpose !== null && !row.purposes.includes(purpose)))
        refused('core.vault.executionSecret.notGranted');
    const custodies: Custody[] = [];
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
      const custody = served.get(family.family);
      // An owned family whose reader composition didn't pass is unavailable.
      if (!custody) refused('core.vault.executionSecret.unavailable');
      custodies.push(custody);
    }
    return custodies;
  }
  async function read(
    table: readonly VaultExecutionReadRow[],
    sources: readonly VaultExecutionReadSource[],
    purpose: VaultExecutionReadPurpose,
    signal: AbortSignal,
  ): Promise<VaultExecutionSecretReadResult> {
    const custodies = admit(table, sources, purpose);
    const byReader = new Map<
      ExecutionSecretReader,
      { readonly index: number; readonly source: VaultExecutionReadSource }[]
    >();
    for (const [index, source] of sources.entries()) {
      const custody = custodies[index];
      if (custody?.kind !== 'reader') continue;
      const pending = byReader.get(custody.reader) ?? [];
      pending.push({ index, source });
      byReader.set(custody.reader, pending);
    }
    // One call per reader with all of its sources, before any copy is read.
    const referenced = new Map<number, VaultExecutionSecretRead>();
    for (const [reader, pending] of byReader) {
      const values = await readReferences(
        reader,
        pending.map(({ source }) => source),
        signal,
      );
      for (const [n, { index }] of pending.entries()) {
        const value = values[n];
        if (value) referenced.set(index, value);
      }
    }
    const copies = new Map<
      VaultFamilyAuthority,
      Promise<VaultExecutionSecretRead>
    >();
    const reads: VaultExecutionSecretRead[] = [];
    for (const [index, custody] of custodies.entries()) {
      if (custody.kind === 'reader') {
        const value = referenced.get(index);
        if (!value) return refused('core.vault.executionSecret.unavailable');
        reads.push(value);
        continue;
      }
      const { authority } = custody;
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
        'core.vault.executionSecret.read': ({ purpose, sources }, context) =>
          read(VAULT_EXECUTION_READ_TABLE, sources, purpose, context.signal),
        // CAN-10901: the same admission and reader over the narrowed table.
        'core.vault.executionSecret.mcpServer.read': (
          { purpose, sources },
          context,
        ) =>
          read(
            VAULT_MCP_SERVER_EXECUTION_READ_TABLE,
            sources,
            purpose,
            context.signal,
          ),
      },
      instructions: {
        // No owned family serves an MCP access token yet: refused as before.
        'core.vault.executionSecret.reject': ({ source, upstreamUrl }) => {
          admit(VAULT_EXECUTION_READ_TABLE, [{ ...source, upstreamUrl }], null);
          return refused('core.vault.executionSecret.unavailable');
        },
      },
      streams: {},
    },
  });
}
