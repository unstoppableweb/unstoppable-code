import { Buffer } from 'node:buffer';
import type { ExecutionSecretBinding } from '@canopy/protocol/canopy-core';
import type {
  ExecutionSecretRead,
  ExecutionSecretReader,
} from '../execution-secrets/types';
import {
  ENVIRONMENT_SECRET_RECORD,
  storedSecretRef,
} from '../execution-secrets/stored-secret-ref';
import type { McpServerDiskRepository } from '../catalog/mcp-server-repository';
import {
  MCP_OAUTH_CLIENT_SECRET_SLOT,
  mcpServerStoredSecretSlots,
} from '../catalog/mcp-server-security';
import {
  VAULT_FAMILY_EXECUTION_PURPOSE,
  type DaemonVaultFamilyRow,
  type VaultCredentialKind,
} from './families';
import type { VaultFamilyAuthority } from './github-credential-authority';
import type { UserEnvironmentExecutionSource } from './user-environment-copy';

/**
 * Which credential kind each integration token is. The composed row of that
 * kind holds it: the Linear mirror today, `linear-token.owned` once L-3b
 * activates it (CAN-10593), so the reader follows the custody switch.
 */
const INTEGRATION_TOKEN_KINDS = Object.freeze({
  'github-pat': 'github.pat',
  linear: 'linear.apiToken',
} as const satisfies Record<string, VaultCredentialKind>);

export interface VaultFamilyExecutionSource {
  readonly row: DaemonVaultFamilyRow;
  readonly authority: VaultFamilyAuthority;
}

/**
 * The daemon's MCP server files, read strictly and merged with the
 * `mcp-server` vault document (CAN-10581 M-1c-1), every server of one read
 * in one disk turn.
 */
export type McpServerExecutionSecretFiles = Pick<
  McpServerDiskRepository,
  'readServersWithSecrets'
>;

export interface DaemonExecutionSecretReaderOptions {
  /** `integration-token` sources, read from vault family copies. */
  readonly families?: readonly VaultFamilyExecutionSource[];
  /** `stored-secret` `mcp.server` sources: the server files merged with their vault document. */
  readonly mcpServers?: McpServerExecutionSecretFiles;
  /** `stored-secret` `environment` sources, read from the family's vault copy. */
  readonly environment?: UserEnvironmentExecutionSource;
}

async function readFamily(
  authority: VaultFamilyAuthority,
): Promise<ExecutionSecretRead> {
  const resolved = await authority.resolve(VAULT_FAMILY_EXECUTION_PURPOSE);
  if (resolved.kind === 'absent') return { status: 'missing' };
  if (resolved.kind === 'blocked')
    throw new Error('Execution secret unavailable.');
  try {
    return {
      status: 'ok',
      value: Buffer.from(resolved.material).toString('utf8'),
    };
  } finally {
    resolved.material.fill(0);
  }
}

/**
 * Each listed server's values by reference, as main's
 * `desktopExecutionSecretReader` maps them (CAN-4125 D9): absent reads as no
 * values, a damaged file throws, and the OAuth client secret is never mapped.
 */
async function readMcpServers(
  files: McpServerExecutionSecretFiles,
  records: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<ReadonlyMap<string, ReadonlyMap<string, string>>> {
  const servers = new Map<string, ReadonlyMap<string, string>>();
  for (const [record, document] of await files.readServersWithSecrets(
    records,
    signal,
  )) {
    const values = new Map<string, string>();
    servers.set(record, values);
    if (document === undefined) continue;
    for (const { slot, value } of mcpServerStoredSecretSlots(document.server))
      if (slot !== MCP_OAUTH_CLIENT_SECRET_SLOT)
        values.set(storedSecretRef('mcp.server', record, slot), value);
  }
  return servers;
}

function mcpServerRecords(
  bindings: readonly ExecutionSecretBinding[],
): ReadonlySet<string> {
  const records = new Set<string>();
  for (const { source } of bindings)
    if (source.kind === 'stored-secret' && source.family === 'mcp.server')
      records.add(source.record);
  return records;
}

/**
 * The daemon's in-process `ExecutionSecretReader` (CAN-10238, r6 §7.1 part
 * 1), for consumers hosted in the daemon: Lane 4's pipelines and scripts
 * (CAN-9910), Lane 3's `harness.spawnEnv` (CAN-9909) and Lane 5. Nothing
 * crosses the wire. Each source kind has its own branch:
 *
 * - `integration-token`: through the family's authority, so a mirror copy is
 *   fence- and generation-checked per read, as the PAT's resolve is. A
 *   family serves only while its row is active and lists
 *   {@link VAULT_FAMILY_EXECUTION_PURPOSE}.
 * - `stored-secret` `mcp.server` (CAN-10294): the server's file, read
 *   strictly under the repository's disk lock, with references computed as
 *   main computes them, merged with the `mcp-server` family's document
 *   (CAN-10581); an empty value is served empty.
 * - `stored-secret` `environment` (CAN-10295): the `user-environment-secrets`
 *   family's copy, admitted as `families` are. A record other than
 *   `config` is `missing` with no read, as in main; with no file every
 *   reference is `missing`, and an unseeded or stale copy throws.
 *
 * Any other source, and every `agent.chat` secret (q-7), is `unsupported`.
 * Each source is read once per call; a blocked copy or damaged file throws,
 * which the grants report as unavailable; values are never cached across
 * reads.
 */
export function createDaemonExecutionSecretReader(
  options: DaemonExecutionSecretReaderOptions,
): ExecutionSecretReader {
  const families = new Map<VaultCredentialKind, VaultFamilyAuthority>();
  for (const { row, authority } of options.families ?? [])
    if (
      row.state === 'active' &&
      row.wire.op === 'credential.set' &&
      row.readPurposes.includes(VAULT_FAMILY_EXECUTION_PURPOSE)
    )
      families.set(row.wire.kind, authority);
  const { mcpServers } = options;
  const environment =
    options.environment?.row.state === 'active' &&
    options.environment.row.readPurposes.includes(
      VAULT_FAMILY_EXECUTION_PURPOSE,
    )
      ? options.environment
      : undefined;
  return {
    read: async (bindings, signal): Promise<readonly ExecutionSecretRead[]> => {
      const tokens = new Map<
        VaultCredentialKind,
        Promise<ExecutionSecretRead>
      >();
      // Every server of the call is read at its first binding, so the vault
      // document is read once per call, not once per server.
      let serverValues:
        | Promise<ReadonlyMap<string, ReadonlyMap<string, string>>>
        | undefined;
      let environmentValues: Promise<ReadonlyMap<string, string>> | undefined;
      const results: ExecutionSecretRead[] = [];
      for (const { source } of bindings) {
        signal.throwIfAborted();
        if (source.kind === 'integration-token') {
          const family = INTEGRATION_TOKEN_KINDS[source.provider];
          const authority = families.get(family);
          if (!authority) {
            results.push({ status: 'unsupported' });
            continue;
          }
          let read = tokens.get(family);
          if (!read) {
            read = readFamily(authority);
            tokens.set(family, read);
          }
          results.push(await read);
          continue;
        }
        if (
          source.kind === 'stored-secret' &&
          source.family === 'environment' &&
          environment
        ) {
          if (source.record !== ENVIRONMENT_SECRET_RECORD) {
            results.push({ status: 'missing' });
            continue;
          }
          environmentValues ??= environment.values(signal);
          const value = (await environmentValues).get(source.ref);
          results.push(
            value === undefined
              ? { status: 'missing' }
              : { status: 'ok', value },
          );
          continue;
        }
        if (
          source.kind !== 'stored-secret' ||
          source.family !== 'mcp.server' ||
          !mcpServers
        ) {
          results.push({ status: 'unsupported' });
          continue;
        }
        serverValues ??= readMcpServers(
          mcpServers,
          mcpServerRecords(bindings),
          signal,
        );
        const value = (await serverValues).get(source.record)?.get(source.ref);
        results.push(
          value === undefined ? { status: 'missing' } : { status: 'ok', value },
        );
      }
      return results;
    },
  };
}
