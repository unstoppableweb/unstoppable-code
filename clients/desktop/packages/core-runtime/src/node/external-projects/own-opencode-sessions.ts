import { readdir, stat } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { join } from 'node:path';
import { isRecord } from '../type-guards';
import { DEFAULT_DISCOVERY_LIMITS } from './discovery-limits';
import { createReadPool, readFileHead, type ReadPool } from './file-head';

export interface OwnOpenCodeSessionOptions {
  dataDirs: readonly string[];
  limits?: { maxFiles: number };
  onTruncated?: (skipped: number) => void;
}

const DEFAULT_MAX_FILES = 20000;
const BINDING_HEAD_BYTES = 64 * 1024;
const BINDING_FILE = 'host-session.json';
const OPENCODE_SESSIONS = 'opencode-sessions';
const WORKSPACE_ROOTS = ['workspaces', 'app-workspaces'];

async function listEntries(pool: ReadPool, dir: string): Promise<Dirent[]> {
  try {
    return await pool.run(() => readdir(dir, { withFileTypes: true }));
  } catch {
    return [];
  }
}

async function listSubdirectories(
  pool: ReadPool,
  dir: string,
): Promise<string[]> {
  const entries = await listEntries(pool, dir);
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(dir, entry.name));
}

async function flatMapAsync<T, R>(
  items: readonly T[],
  fn: (item: T) => Promise<R[]>,
): Promise<R[]> {
  return (await Promise.all(items.map(fn))).flat();
}

async function hostSessionBindings(
  pool: ReadPool,
  dataDir: string,
): Promise<string[]> {
  const workspaces = await flatMapAsync(WORKSPACE_ROOTS, (root) =>
    listSubdirectories(pool, join(dataDir, root)),
  );
  const worktrees = await flatMapAsync(workspaces, (workspace) =>
    listSubdirectories(pool, join(workspace, 'worktree-data')),
  );
  const profileRoots = worktrees.flatMap((worktree) => [
    join(worktree, OPENCODE_SESSIONS),
    join(worktree, 'delegation', OPENCODE_SESSIONS),
  ]);
  const profiles = await flatMapAsync(profileRoots, (root) =>
    listSubdirectories(pool, root),
  );
  return profiles.map((profile) => join(profile, BINDING_FILE));
}

async function pipelineBindings(
  pool: ReadPool,
  dataDir: string,
): Promise<string[]> {
  const executions = await listSubdirectories(
    pool,
    join(dataDir, 'pipeline-executions'),
  );
  return flatMapAsync(executions, async (execution) => {
    const root = join(execution, OPENCODE_SESSIONS);
    const entries = await listEntries(pool, root);
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => join(root, entry.name));
  });
}

async function readSessionId(
  pool: ReadPool,
  file: string,
): Promise<string | null> {
  try {
    const text = await pool.run(() => readFileHead(file, BINDING_HEAD_BYTES));
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return null;
    const { sessionId } = parsed;
    return typeof sessionId === 'string' && sessionId !== '' ? sessionId : null;
  } catch {
    return null;
  }
}

async function modifiedMs(pool: ReadPool, file: string): Promise<number> {
  try {
    return (await pool.run(() => stat(file))).mtimeMs;
  } catch {
    return 0;
  }
}

async function newestFiles(
  pool: ReadPool,
  files: string[],
  maxFiles: number,
): Promise<string[]> {
  const times = await Promise.all(files.map((file) => modifiedMs(pool, file)));
  return files
    .map((file, index) => ({ file, time: times[index] }))
    .sort((left, right) => right.time - left.time)
    .slice(0, maxFiles)
    .map((entry) => entry.file);
}

export async function collectOwnOpenCodeSessionIds(
  options: OwnOpenCodeSessionOptions,
): Promise<Set<string>> {
  const dataDirs = Array.from(new Set(options.dataDirs));
  const maxFiles = Math.max(0, options.limits?.maxFiles ?? DEFAULT_MAX_FILES);
  const pool = createReadPool(DEFAULT_DISCOVERY_LIMITS.maxConcurrentReads);
  const found = Array.from(
    new Set(
      await flatMapAsync(dataDirs, async (dataDir) =>
        (
          await Promise.all([
            hostSessionBindings(pool, dataDir),
            pipelineBindings(pool, dataDir),
          ])
        ).flat(),
      ),
    ),
  );
  let files = found;
  if (found.length > maxFiles) {
    files = await newestFiles(pool, found, maxFiles);
    options.onTruncated?.(found.length - files.length);
  }
  const ids = await Promise.all(files.map((file) => readSessionId(pool, file)));
  const own = new Set<string>();
  for (const id of ids) if (id !== null) own.add(id);
  return own;
}
