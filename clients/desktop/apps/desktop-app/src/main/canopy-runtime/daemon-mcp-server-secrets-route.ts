import { randomUUID } from 'node:crypto';
import {
  VAULT_EXECUTION_READ_GRANT,
  VAULT_EXECUTION_READ_SOURCES_MAX,
  type VaultExecutionReadSource,
  type VaultExecutionSecretReadResult,
} from '@canopy/protocol/canopy-core';
import {
  daemonNotOfferedError,
  daemonOutageError,
} from '../lib/daemon-mcp-curated-route';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import { storedSecretRef } from '../lib/stored-secrets';
import { MCP_OAUTH_CLIENT_SECRET_SLOT } from '../mcp/server-secret-view';
import {
  DAEMON_LINEAR_ISSUE_SEARCH_PLATFORMS,
  extractOperationCode,
  runDaemonPeerOperation,
  type DaemonPeer,
  type LinearIssueSearchRoute,
} from './daemon-linear-issue-search-route';
import { getElectronDaemonFilesContext } from './electron-daemon-access';

const EXECUTION_READ_QUERY = 'core.vault.executionSecret.read';

const DAEMON_MCP_SERVER_EXECUTION_READ_DEADLINE_MS = 15_000;

class McpServerSecretsNotOfferedError extends Error {
  constructor() {
    super('The background service does not offer execution reads.');
    this.name = 'McpServerSecretsNotOfferedError';
  }
}

class McpServerSecretsUnreachableError extends Error {
  constructor() {
    super('The background service is unreachable.');
    this.name = 'McpServerSecretsUnreachableError';
  }
}

const PEER: DaemonPeer = {
  clientInstanceId: 'electron-main:mcp-server-secrets',
  grants: [VAULT_EXECUTION_READ_GRANT],
  platforms: DAEMON_LINEAR_ISSUE_SEARCH_PLATFORMS,
  unreachable: () => new McpServerSecretsUnreachableError(),
  notOffered: () => new McpServerSecretsNotOfferedError(),
};

export type DeviceMcpServerSecretsPurpose =
  | 'mcp.upstream.forward'
  | 'harness.spawnEnv';

export interface DeviceMcpServerSecretsRequest {
  readonly serverId: string;
  readonly slots: readonly string[];
}

export interface DeviceMcpServerSecrets {
  readonly values: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly unsupported: ReadonlyMap<string, ReadonlySet<string>>;
  readonly failed: ReadonlyMap<string, Error>;
}

export interface DeviceMcpServerSecretsRoute extends LinearIssueSearchRoute {
  readonly sameDataRoot?: () => Promise<boolean>;
}

interface Named {
  readonly serverId: string;
  readonly slot: string;
}

async function defaultSameDataRoot(): Promise<boolean> {
  return isSameDataRoot(
    (await getElectronDaemonFilesContext()).canonicalDataRoot,
    getDataDir(),
  );
}

function chunked(
  requests: readonly DeviceMcpServerSecretsRequest[],
): Named[][] {
  const slotsByServer = new Map<string, Set<string>>();
  for (const { serverId, slots } of requests) {
    const kept = slotsByServer.get(serverId) ?? new Set<string>();
    for (const slot of slots)
      if (slot !== MCP_OAUTH_CLIENT_SECRET_SLOT) kept.add(slot);
    slotsByServer.set(serverId, kept);
  }
  const chunks: Named[][] = [];
  let current: Named[] = [];
  for (const [serverId, slots] of slotsByServer) {
    const named = [...slots].map((slot) => ({ serverId, slot }));
    if (named.length === 0) continue;
    if (current.length + named.length > VAULT_EXECUTION_READ_SOURCES_MAX) {
      if (current.length > 0) chunks.push(current);
      current = [];
    }
    if (named.length > VAULT_EXECUTION_READ_SOURCES_MAX) {
      while (named.length > 0)
        chunks.push(named.splice(0, VAULT_EXECUTION_READ_SOURCES_MAX));
      continue;
    }
    current.push(...named);
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function readFailure(error: unknown): Error {
  if (
    error instanceof McpServerSecretsNotOfferedError ||
    extractOperationCode(error) === 'core.vault.executionSecret.custodyLegacy'
  )
    return daemonNotOfferedError();
  return daemonOutageError();
}

export async function readDeviceMcpServerSecretsOnDaemon(
  requests: readonly DeviceMcpServerSecretsRequest[],
  purpose: DeviceMcpServerSecretsPurpose,
  route: DeviceMcpServerSecretsRoute = {},
  cancel?: AbortSignal,
): Promise<DeviceMcpServerSecrets> {
  const values = new Map<string, Map<string, string>>();
  const unsupported = new Map<string, Set<string>>();
  const failed = new Map<string, Error>();
  const chunks = chunked(requests);
  if (chunks.length === 0) return { values, unsupported, failed };
  let sameRoot: Promise<boolean> | undefined;
  const checkSameRoot = async (): Promise<void> => {
    sameRoot ??= (route.sameDataRoot ?? defaultSameDataRoot)().catch(
      () => false,
    );
    if (!(await sameRoot)) throw new McpServerSecretsUnreachableError();
  };
  for (const named of chunks) {
    const chunk = named.filter(({ serverId }) => !failed.has(serverId));
    if (chunk.length === 0) continue;
    const fail = (error: Error): void => {
      for (const { serverId } of chunk)
        if (!failed.has(serverId)) failed.set(serverId, error);
    };
    const sources: VaultExecutionReadSource[] = chunk.map(
      ({ serverId, slot }) => ({
        kind: 'stored-secret',
        family: 'mcp.server',
        record: serverId,
        ref: storedSecretRef('mcp.server', serverId, slot),
      }),
    );
    let reads: VaultExecutionSecretReadResult['reads'];
    try {
      ({ reads } = await runDaemonPeerOperation(
        PEER,
        EXECUTION_READ_QUERY,
        route,
        DAEMON_MCP_SERVER_EXECUTION_READ_DEADLINE_MS,
        async (client, options) => {
          await checkSameRoot();
          return await client.query(
            EXECUTION_READ_QUERY,
            { purpose, key: randomUUID(), sources },
            options,
          );
        },
        cancel,
      ));
    } catch (error) {
      fail(readFailure(error));
      continue;
    }
    if (reads.length !== chunk.length) {
      fail(daemonOutageError());
      continue;
    }
    for (const [index, { serverId, slot }] of chunk.entries()) {
      const read = reads[index];
      if (read?.status === 'ok') {
        const served = values.get(serverId) ?? new Map<string, string>();
        served.set(slot, read.value);
        values.set(serverId, served);
      } else if (read?.status === 'unsupported') {
        const tooLong = unsupported.get(serverId) ?? new Set<string>();
        tooLong.add(slot);
        unsupported.set(serverId, tooLong);
      }
    }
  }
  for (const serverId of failed.keys()) {
    values.delete(serverId);
    unsupported.delete(serverId);
  }
  return { values, unsupported, failed };
}
