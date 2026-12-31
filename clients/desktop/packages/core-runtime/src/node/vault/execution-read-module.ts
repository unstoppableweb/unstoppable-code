import { Buffer } from 'node:buffer';
import {
  CORE_VAULT_EXECUTION_SECRET_INSTRUCTION_DEFINITIONS,
  CORE_VAULT_EXECUTION_SECRET_QUERY_DEFINITIONS,
  JIRA_ISSUE_TRACKER_PROVIDER_ID,
  VAULT_EXECUTION_SECRET_VALUE_MAX,
  LINEAR_ISSUE_TRACKER_PROVIDER_ID,
  VAULT_MCP_SERVER_EXECUTION_READ_PURPOSES,
  vaultError,
  type ExecutionSecretBinding,
  type VaultExecutionReadPurpose,
  type VaultExecutionReadSource,
  type VaultExecutionSecretReadResult,
  type VaultExecutionSecretRejectParams,
  type VaultMcpOAuthSubject,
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

export type VaultExecutionReadSourceKey =
  | 'integration-token:github-pat'
  | 'integration-token:linear'
  | 'integration-token:jira'
  | 'stored-secret:environment'
  | 'stored-secret:mcp.server'
  | 'mcp-oauth-access';

export interface VaultExecutionReadRow {
  readonly source: VaultExecutionReadSourceKey;
  readonly family: DaemonVaultFamily | null;
  readonly purposes: readonly VaultExecutionReadPurpose[];
}

const EXECUTION = Object.freeze([
  'pipeline.execution',
  'script.execute',
  'harness.spawnEnv',
] as const);

export const VAULT_EXECUTION_READ_TABLE: readonly VaultExecutionReadRow[] =
  Object.freeze([
    Object.freeze({
      source: 'integration-token:github-pat',
      family: 'github-pat',
      purposes: EXECUTION,
    } as const),
    Object.freeze({
      source: 'integration-token:linear',
      family: 'linear-token.owned',
      purposes: EXECUTION,
    } as const),
    Object.freeze({
      source: 'integration-token:jira',
      family: 'jira-connections',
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
      family: 'mcp-oauth-tokens',
      purposes: Object.freeze(['mcp.upstream.forward'] as const),
    } as const),
  ]);

export const VAULT_MCP_SERVER_EXECUTION_READ_TABLE: readonly VaultExecutionReadRow[] =
  Object.freeze([
    Object.freeze({
      source: 'stored-secret:mcp.server',
      family: 'mcp-server',
      purposes: Object.freeze([...VAULT_MCP_SERVER_EXECUTION_READ_PURPOSES]),
    } as const),
  ]);

export const VAULT_EXECUTION_NEVER_READABLE = Object.freeze([
  'mcp-oauth-refresh-token',
  'oauth-client-secret',
  'workflow-data-key',
  'agent.chat',
  'cloud-account',
  'copilot-account',
  'remote-control-device-key',
  'remote-control-device-key.mirror',
  'remote-control-host-key',
  'workflow-vault-keys',
  'model-gateway',
  'local-model-gateway',
  'linear-token',
  'account-proxy-keys',
] as const);

export function vaultExecutionReadSourceKey(
  source: VaultExecutionReadSource,
): VaultExecutionReadSourceKey | null {
  switch (source.kind) {
    case 'integration-token':
      switch (source.provider) {
        case 'github-pat':
          return 'integration-token:github-pat';
        case LINEAR_ISSUE_TRACKER_PROVIDER_ID:
          return 'integration-token:linear';
        case JIRA_ISSUE_TRACKER_PROVIDER_ID:
          return 'integration-token:jira';
        default:
          return null;
      }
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
  throw new CanopyOperationError(vaultError(code));
}

type VaultExecutionSecretRead = VaultExecutionSecretReadResult['reads'][number];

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

async function readOwned(
  authority: VaultFamilyAuthority,
): Promise<VaultExecutionSecretRead> {
  const resolved = await authority.resolve(VAULT_FAMILY_EXECUTION_PURPOSE);
  if (resolved.kind === 'absent') return { status: 'missing' };
  if (resolved.kind === 'blocked')
    return refused('core.vault.executionSecret.unavailable');
  try {
    const { material } = resolved;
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

export interface VaultFamilyExecutionReader {
  readonly row: DaemonVaultFamilyRow;
  readonly reader: ExecutionSecretReader;
}

export interface VaultMcpOAuthAccessCustody {
  readonly row: DaemonVaultFamilyRow;
  read(request: {
    readonly subject: VaultMcpOAuthSubject;
    readonly upstreamUrl: string;
    readonly signal: AbortSignal;
  }): Promise<string | null>;
  reject(
    request: Omit<VaultExecutionSecretRejectParams, 'source'> & {
      readonly subject: VaultMcpOAuthSubject;
    },
  ): Promise<{ readonly invalidated: boolean }>;
}

export function vaultMcpOAuthAccessServed(row: DaemonVaultFamilyRow): boolean {
  return (
    row.state === 'active' &&
    row.custody === 'owned' &&
    row.executionRead === 'debt'
  );
}

type Custody =
  | { readonly kind: 'copy'; readonly authority: VaultFamilyAuthority }
  | { readonly kind: 'reader'; readonly reader: ExecutionSecretReader }
  | { readonly kind: 'access'; readonly custody: VaultMcpOAuthAccessCustody };

async function readAccess(
  custody: VaultMcpOAuthAccessCustody,
  source: VaultExecutionReadSource,
  signal: AbortSignal,
): Promise<VaultExecutionSecretRead> {
  if (source.kind !== 'mcp-oauth-access')
    return refused('core.vault.executionSecret.unavailable');
  let value: string | null;
  try {
    value = await custody.read({
      subject: source.subject,
      upstreamUrl: source.upstreamUrl,
      signal,
    });
  } catch {
    return refused('core.vault.executionSecret.unavailable');
  }
  if (value === null || value === '') return { status: 'missing' };
  return value.length > VAULT_EXECUTION_SECRET_VALUE_MAX
    ? { status: 'unsupported' }
    : { status: 'ok', value };
}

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
    if (read.status === 'notGranted')
      return refused('core.vault.executionSecret.notGranted');
    if (read.status !== 'ok') return { status: read.status };
    return read.value.length > VAULT_EXECUTION_SECRET_VALUE_MAX
      ? { status: 'unsupported' }
      : { status: 'ok', value: read.value };
  });
}

export function createVaultExecutionReadModule(
  options: {
    readonly rows?: readonly DaemonVaultFamilyRow[];
    readonly families?: readonly VaultFamilyExecutionSource[];
    readonly readers?: readonly VaultFamilyExecutionReader[];
    readonly mcpOAuthAccess?: VaultMcpOAuthAccessCustody | null;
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
  const access = options.mcpOAuthAccess;
  if (access && vaultMcpOAuthAccessServed(access.row))
    served.set(access.row.family, { kind: 'access', custody: access });
  const tableRow = (
    table: readonly VaultExecutionReadRow[],
    source: VaultExecutionReadSource,
  ): VaultExecutionReadRow | null => {
    const key = vaultExecutionReadSourceKey(source);
    if (key === null) return null;
    return table.find((row) => row.source === key) ?? null;
  };
  function admit(
    table: readonly VaultExecutionReadRow[],
    sources: readonly VaultExecutionReadSource[],
    purpose: VaultExecutionReadPurpose | null,
  ): Custody[] {
    const found = sources.map((source) => tableRow(table, source));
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
      if (!custody) refused('core.vault.executionSecret.unavailable');
      if ((custody.kind === 'access') !== (row?.source === 'mcp-oauth-access'))
        refused('core.vault.executionSecret.unavailable');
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
      const source = sources[index];
      if (custody.kind === 'access') {
        if (!source) return refused('core.vault.executionSecret.unavailable');
        reads.push(await readAccess(custody.custody, source, signal));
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
        'core.vault.executionSecret.reject': async ({
          source,
          upstreamUrl,
          accessTokenSha256,
        }) => {
          const [custody] = admit(
            VAULT_EXECUTION_READ_TABLE,
            [{ ...source, upstreamUrl }],
            null,
          );
          if (custody?.kind !== 'access')
            return refused('core.vault.executionSecret.unavailable');
          try {
            const { invalidated } = await custody.custody.reject({
              subject: source.subject,
              upstreamUrl,
              accessTokenSha256,
            });
            return { invalidated };
          } catch {
            return refused('core.vault.executionSecret.unavailable');
          }
        },
      },
      streams: {},
    },
  });
}
