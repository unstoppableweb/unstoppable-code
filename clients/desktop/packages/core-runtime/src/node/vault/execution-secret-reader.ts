import { Buffer } from 'node:buffer';
import type {
  ExecutionSecretRead,
  ExecutionSecretReader,
} from '../execution-secrets/types';
import { storedSecretRef } from '../execution-secrets/stored-secret-ref';
import type { McpServerDiskRepository } from '../catalog/mcp-server-repository';
import {
  MCP_OAUTH_CLIENT_SECRET_SLOT,
  mcpServerStoredSecretSlots,
} from '../catalog/mcp-server-security';
import {
  VAULT_FAMILY_EXECUTION_PURPOSE,
  type DaemonVaultFamily,
  type DaemonVaultFamilyRow,
} from './families';
import type { VaultFamilyAuthority } from './github-credential-authority';

/** Which family holds each integration token. */
const INTEGRATION_TOKEN_FAMILIES = Object.freeze({
  'github-pat': 'github-pat',
  linear: 'linear-token',
} as const satisfies Record<string, DaemonVaultFamily>);

export interface VaultFamilyExecutionSource {
  readonly row: DaemonVaultFamilyRow;
  readonly authority: VaultFamilyAuthority;
}

/** The daemon's MCP server files; only the strict read is used. */
export type McpServerExecutionSecretFiles = Pick<
  McpServerDiskRepository,
  'readServerForMutation'
>;

export interface DaemonExecutionSecretReaderOptions {
  /** `integration-token` sources, read from vault family copies. */
  readonly families?: readonly VaultFamilyExecutionSource[];
  /** `stored-secret` `mcp.server` sources, read from the plaintext server files. */
  readonly mcpServers?: McpServerExecutionSecretFiles;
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
 * One server's values by reference, as main's `desktopExecutionSecretReader`
 * maps them (CAN-4125 D9): absent reads as no values, a damaged file throws,
 * and the OAuth client secret is never mapped.
 */
async function readMcpServer(
  files: McpServerExecutionSecretFiles,
  record: string,
): Promise<ReadonlyMap<string, string>> {
  const values = new Map<string, string>();
  const document = await files.readServerForMutation(record);
  if (document === undefined) return values;
  for (const { slot, value } of mcpServerStoredSecretSlots(document.server))
    if (slot !== MCP_OAUTH_CLIENT_SECRET_SLOT)
      values.set(storedSecretRef('mcp.server', record, slot), value);
  return values;
}

/**
 * The daemon's in-process `ExecutionSecretReader` (CAN-10238, r6 §7.1 part
 * 1), for consumers Lane 3 or Lane 5 hosts in the daemon. Nothing crosses
 * the wire. Each source kind has its own branch:
 *
 * - `integration-token`: through the family's authority, so a mirror copy is
 *   fence- and generation-checked per read, as the PAT's resolve is. A
 *   family serves only while its row is active and lists
 *   {@link VAULT_FAMILY_EXECUTION_PURPOSE}.
 * - `stored-secret` `mcp.server` (CAN-10294): the server's file, read
 *   strictly under the repository's disk lock, with references computed as
 *   main computes them. No vault family holds these.
 *
 * Any other source, and every `agent.chat` secret (q-7), is `unsupported`.
 * Each source is read once per call; a blocked copy or damaged file throws,
 * which the grants report as unavailable; values are never cached across
 * reads.
 */
export function createDaemonExecutionSecretReader(
  options: DaemonExecutionSecretReaderOptions,
): ExecutionSecretReader {
  const families = new Map<DaemonVaultFamily, VaultFamilyAuthority>();
  for (const { row, authority } of options.families ?? [])
    if (
      row.state === 'active' &&
      row.readPurposes.includes(VAULT_FAMILY_EXECUTION_PURPOSE)
    )
      families.set(row.family, authority);
  const { mcpServers } = options;
  return {
    read: async (bindings, signal): Promise<readonly ExecutionSecretRead[]> => {
      const tokens = new Map<DaemonVaultFamily, Promise<ExecutionSecretRead>>();
      const servers = new Map<string, Promise<ReadonlyMap<string, string>>>();
      const results: ExecutionSecretRead[] = [];
      for (const { source } of bindings) {
        signal.throwIfAborted();
        if (source.kind === 'integration-token') {
          const family = INTEGRATION_TOKEN_FAMILIES[source.provider];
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
          source.kind !== 'stored-secret' ||
          source.family !== 'mcp.server' ||
          !mcpServers
        ) {
          results.push({ status: 'unsupported' });
          continue;
        }
        let values = servers.get(source.record);
        if (!values) {
          values = readMcpServer(mcpServers, source.record);
          servers.set(source.record, values);
        }
        const value = (await values).get(source.ref);
        results.push(
          value === undefined ? { status: 'missing' } : { status: 'ok', value },
        );
      }
      return results;
    },
  };
}
