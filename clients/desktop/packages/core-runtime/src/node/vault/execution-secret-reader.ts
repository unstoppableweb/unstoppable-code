import { Buffer } from 'node:buffer';
import type {
  ExecutionSecretBinding,
  ExecutionSecretIntegration,
} from '@canopy/protocol/canopy-core';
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

export const EXECUTION_SECRET_INTEGRATION_KINDS = Object.freeze({
  'github-pat': 'github.pat',
  linear: 'linear.apiToken',
} as const satisfies Readonly<Record<string, VaultCredentialKind>>);

export type ExecutionSecretServedIntegration =
  keyof typeof EXECUTION_SECRET_INTEGRATION_KINDS;

export function executionSecretIntegrationServed(
  provider: ExecutionSecretIntegration,
): provider is ExecutionSecretServedIntegration {
  return Object.keys(EXECUTION_SECRET_INTEGRATION_KINDS).includes(provider);
}

export interface VaultFamilyExecutionSource {
  readonly row: DaemonVaultFamilyRow;
  readonly authority: VaultFamilyAuthority;
}

export type McpServerExecutionSecretFiles = Pick<
  McpServerDiskRepository,
  'readServersWithSecrets'
>;

export interface DaemonExecutionSecretReaderOptions {
  readonly families?: readonly VaultFamilyExecutionSource[];
  readonly mcpServers?: McpServerExecutionSecretFiles;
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

async function readMcpServers(
  files: McpServerExecutionSecretFiles,
  requested: ReadonlyMap<string, ReadonlySet<string>>,
  signal: AbortSignal,
): Promise<ReadonlyMap<string, ReadonlyMap<string, string>>> {
  const servers = new Map<string, ReadonlyMap<string, string>>();
  for (const [record, document] of await files.readServersWithSecrets(
    requested.keys(),
    signal,
    (id, slot) =>
      requested.get(id)?.has(storedSecretRef('mcp.server', id, slot)) === true,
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
): ReadonlyMap<string, ReadonlySet<string>> {
  const records = new Map<string, Set<string>>();
  for (const { source } of bindings)
    if (source.kind === 'stored-secret' && source.family === 'mcp.server') {
      const refs = records.get(source.record) ?? new Set<string>();
      refs.add(source.ref);
      records.set(source.record, refs);
    }
  return records;
}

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
      let serverValues:
        | Promise<ReadonlyMap<string, ReadonlyMap<string, string>>>
        | undefined;
      let environmentValues: Promise<ReadonlyMap<string, string>> | undefined;
      const results: ExecutionSecretRead[] = [];
      for (const { source } of bindings) {
        signal.throwIfAborted();
        if (source.kind === 'integration-token') {
          if (!executionSecretIntegrationServed(source.provider)) {
            results.push({ status: 'notGranted' });
            continue;
          }
          const family = EXECUTION_SECRET_INTEGRATION_KINDS[source.provider];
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
