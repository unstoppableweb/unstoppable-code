import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  AgentProviderType,
  WorktreeDiscovery,
} from '@canopy/desktop-shared/types';
import { writeFileAtomically } from '@canopy/execution-engine/node/lib/atomic-file';
import {
  worktreeStorageKeyOfRow,
  type WorktreeKeyRow,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { logMainProcessWarn } from './main-process-logging';
import { isRecord } from './type-guards';

export type WorktreeDiscoveryPath = (
  workspaceId: string,
  storageKey: string,
) => string;

const VERSION = 1;
const loaded = new Map<string, Promise<WorktreeDiscovery | undefined>>();
const writes = new Map<string, Promise<void>>();

const PROVIDERS: readonly AgentProviderType[] = [
  'claude',
  'codex',
  'ollama',
  'cursor',
  'opencode',
  'copilot',
];

function isProvider(value: unknown): value is AgentProviderType {
  return PROVIDERS.some((provider) => provider === value);
}

function isDiscovery(value: unknown): value is WorktreeDiscovery {
  return (
    isRecord(value) &&
    typeof value.discoveredAt === 'string' &&
    (value.providerType === undefined || isProvider(value.providerType)) &&
    Array.isArray(value.slashCommands) &&
    value.slashCommands.every(
      (command) =>
        isRecord(command) &&
        typeof command.name === 'string' &&
        typeof command.description === 'string',
    ) &&
    Array.isArray(value.mcpServers) &&
    value.mcpServers.every(
      (server) =>
        isRecord(server) &&
        typeof server.name === 'string' &&
        typeof server.status === 'string',
    )
  );
}

function parse(raw: string): WorktreeDiscovery | undefined {
  const file: unknown = JSON.parse(raw);
  return isRecord(file) &&
    file.version === VERSION &&
    isDiscovery(file.discovery)
    ? file.discovery
    : undefined;
}

function load(path: string): Promise<WorktreeDiscovery | undefined> {
  let discovery = loaded.get(path);
  if (!discovery) {
    discovery = readFile(path, 'utf8')
      .then(parse)
      .catch((): undefined => undefined);
    loaded.set(path, discovery);
  }
  return discovery;
}

function newer(
  left: WorktreeDiscovery | undefined,
  right: WorktreeDiscovery | undefined,
): WorktreeDiscovery | undefined {
  if (!left || !right) return left ?? right;
  return Date.parse(right.discoveredAt) > Date.parse(left.discoveredAt)
    ? right
    : left;
}

export async function withCachedWorktreeDiscovery<
  Row extends WorktreeKeyRow & { discovery?: WorktreeDiscovery },
>(
  workspaceId: string,
  rows: Row[],
  pathOf: WorktreeDiscoveryPath,
): Promise<Row[]> {
  const stored = await Promise.all(
    rows.map((row) => load(pathOf(workspaceId, worktreeStorageKeyOfRow(row)))),
  );
  return rows.map((row, index) => {
    const discovery = newer(row.discovery, stored[index]);
    return discovery === row.discovery ? row : { ...row, discovery };
  });
}

function warn(action: string, error: unknown): void {
  logMainProcessWarn(`Worktree discovery file ${action} failed`, {
    error: error instanceof Error ? error.message : String(error),
  });
}

function storeOne(
  path: string,
  discovery: WorktreeDiscovery | undefined,
): Promise<void> {
  const write = (writes.get(path) ?? Promise.resolve()).then(async () => {
    if ((await load(path)) === discovery) return;
    if (discovery) {
      await mkdir(dirname(path), { recursive: true });
      await writeFileAtomically(
        path,
        JSON.stringify({ version: VERSION, discovery }),
        { encoding: 'utf8' },
      );
    } else {
      await rm(path, { force: true });
    }
    loaded.set(path, Promise.resolve(discovery));
  });
  const settled = write.catch((error: unknown) => warn('write', error));
  writes.set(path, settled);
  return settled;
}

export async function storeWorktreeDiscovery(
  workspaceId: string,
  rows: readonly (WorktreeKeyRow & { discovery?: WorktreeDiscovery })[],
  pathOf: WorktreeDiscoveryPath,
): Promise<void> {
  await Promise.all(
    rows.map((row) =>
      storeOne(
        pathOf(workspaceId, worktreeStorageKeyOfRow(row)),
        row.discovery,
      ),
    ),
  );
}

export async function forgetWorktreeDiscovery(
  workspaceId: string,
  rows: readonly WorktreeKeyRow[],
  pathOf: WorktreeDiscoveryPath,
): Promise<void> {
  const paths = rows.map((row) =>
    pathOf(workspaceId, worktreeStorageKeyOfRow(row)),
  );
  await Promise.all(paths.map((path) => writes.get(path) ?? Promise.resolve()));
  for (const path of paths) loaded.delete(path);
}
