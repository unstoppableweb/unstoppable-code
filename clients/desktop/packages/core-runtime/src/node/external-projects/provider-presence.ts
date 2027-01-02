import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { CoreWorkspaceExternalProviderPresence } from '@canopy/protocol/canopy-core';
import { isPathInside } from '../path-safety';
import { isRecord } from '../type-guards';
import { DEFAULT_DISCOVERY_LIMITS } from './discovery-limits';
import {
  createReadPool,
  listFilesNewestFirst,
  parseJsonLinesHead,
  readFileHead,
  type ReadPool,
} from './file-head';
import { safeRealpath } from './excluded-roots';
import { collectOwnOpenCodeSessionIds } from './own-opencode-sessions';
import {
  resolveClaudeGlobalConfigPath,
  resolveClaudeProjectsDir,
  resolveCodexGlobalStatePath,
  resolveCodexSessionsDir,
  resolveOpenCodeDatabasePath,
  resolveT3CodeDatabasePath,
} from './provider-paths';
import {
  claudeProjectDirSlug,
  isClaudeProjectDirUnderRoots,
  listCodexDayDirectoriesNewestFirst,
  readClaudeTranscriptHeadMetadata,
  readCodexRolloutHeadMetadata,
} from './provider-transcript-heads';

const MAX_ROLLOUTS_INSPECTED = 25;
const ROLLOUT_HEAD_BYTES = 16 * 1024;
const MAX_CLAUDE_DIRS_INSPECTED = 40;
const MAX_CLAUDE_TRANSCRIPTS_PER_DIR = 5;
const CLAUDE_HEAD_BYTES = 16 * 1024;

export interface ProviderPresenceOptions {
  claudeProjectsDir?: string;
  claudeGlobalConfigPath?: string;
  codexSessionsDir?: string;
  codexGlobalStatePath?: string;
  excludedRoots: string[];
  extraExcludedRoots?: string[];
  ownOriginators: readonly string[];
  t3DbPath?: string;
  openCodeDbPath?: string;
  ownOpenCodeSessionIds?: ReadonlySet<string>;
  ownOpenCodeDataDirs: readonly string[];
  env?: Readonly<Record<string, string | undefined>>;
}

const MAX_OPENCODE_SESSIONS_INSPECTED = 200;

function isOutsideRoots(candidate: string, roots: string[]): boolean {
  return !roots.some((root) => isPathInside(root, candidate));
}

async function claudeProjectsDirHasExternalEntry(
  projectsDir: string,
  roots: string[],
  pool: ReadPool,
): Promise<boolean> {
  let entries: string[];
  try {
    entries = (await readdir(projectsDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return false;
  }
  const slugs = roots.map(claudeProjectDirSlug);
  const external = entries.filter(
    (name) => !isClaudeProjectDirUnderRoots(name, slugs),
  );
  for (const name of external.slice(0, MAX_CLAUDE_DIRS_INSPECTED)) {
    if (
      await claudeProjectDirHasNativeTranscript(
        path.join(projectsDir, name),
        pool,
      )
    ) {
      return true;
    }
  }
  return false;
}

async function claudeProjectDirHasNativeTranscript(
  directory: string,
  pool: ReadPool,
): Promise<boolean> {
  const files = await listFilesNewestFirst(
    directory,
    (entry) => entry.isFile() && entry.name.endsWith('.jsonl'),
    pool,
  );
  for (const file of files.slice(0, MAX_CLAUDE_TRANSCRIPTS_PER_DIR)) {
    try {
      const head = await readFileHead(file.path, CLAUDE_HEAD_BYTES);
      const metadata = readClaudeTranscriptHeadMetadata(
        parseJsonLinesHead(head, CLAUDE_HEAD_BYTES),
      );
      if (metadata?.native) return true;
    } catch {}
  }
  return false;
}

async function claudeGlobalConfigHasExternalProject(
  filePath: string,
  roots: string[],
): Promise<boolean> {
  try {
    const stats = await stat(filePath);
    if (stats.size > DEFAULT_DISCOVERY_LIMITS.maxGlobalConfigBytes)
      return false;
    const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'));
    if (!isRecord(parsed) || !isRecord(parsed.projects)) return false;
    return Object.keys(parsed.projects).some(
      (key) => path.isAbsolute(key) && isOutsideRoots(key, roots),
    );
  } catch {
    return false;
  }
}

async function codexGlobalStateHasProject(
  filePath: string,
  roots: string[],
): Promise<boolean> {
  try {
    const stats = await stat(filePath);
    if (stats.size > DEFAULT_DISCOVERY_LIMITS.maxGlobalConfigBytes)
      return false;
    const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'));
    if (!isRecord(parsed) || !isRecord(parsed['local-projects'])) return false;
    return Object.values(parsed['local-projects']).some(
      (project) =>
        isRecord(project) &&
        Array.isArray(project.rootPaths) &&
        project.rootPaths.some(
          (root) =>
            typeof root === 'string' &&
            path.isAbsolute(root) &&
            isOutsideRoots(root, roots),
        ),
    );
  } catch {
    return false;
  }
}

async function codexSessionsHaveForeignThread(
  sessionsDir: string,
  roots: string[],
  ownOriginators: ReadonlySet<string>,
  pool: ReadPool,
): Promise<boolean> {
  let inspected = 0;
  for (const dayDir of await listCodexDayDirectoriesNewestFirst(sessionsDir)) {
    const files = await listFilesNewestFirst(
      dayDir,
      (entry) =>
        entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl'),
      pool,
    );
    for (const file of files) {
      if (inspected >= MAX_ROLLOUTS_INSPECTED) return false;
      inspected += 1;
      let head: string;
      try {
        head = await readFileHead(file.path, ROLLOUT_HEAD_BYTES);
      } catch {
        continue;
      }
      const metadata = readCodexRolloutHeadMetadata(
        parseJsonLinesHead(head, ROLLOUT_HEAD_BYTES),
      );
      if (!metadata) continue;
      if (ownOriginators.has(metadata.originator)) continue;
      if (isOutsideRoots(metadata.cwd, roots)) return true;
    }
  }
  return false;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

function liveStoreLocation(dbPath: string): string | URL {
  if (existsSync(`${dbPath}-wal`) && existsSync(`${dbPath}-shm`)) {
    return dbPath;
  }
  const location = pathToFileURL(dbPath);
  location.search = 'mode=ro&immutable=1';
  return location;
}

function withLiveStore<T>(dbPath: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(liveStoreLocation(dbPath), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 0');
    return fn(db);
  } finally {
    db.close();
  }
}

async function t3CodeStoreHasThread(dbPath: string): Promise<boolean> {
  if (!(await fileExists(dbPath))) return false;
  try {
    return withLiveStore(
      dbPath,
      (db) =>
        db
          .prepare(
            `SELECT 1 FROM orchestration_v2_projection_threads t
             JOIN projection_projects p USING (project_id)
             WHERE t.deleted_at IS NULL AND p.deleted_at IS NULL
               AND p.title <> 'No project' LIMIT 1`,
          )
          .get() !== undefined,
    );
  } catch {
    return true;
  }
}

async function openCodeStoreHasForeignSession(
  dbPath: string,
  roots: string[],
  ownSessionIds: ReadonlySet<string> | undefined,
  ownDataDirs: readonly string[],
): Promise<boolean> {
  if (!(await fileExists(dbPath))) return false;
  try {
    const own =
      ownSessionIds ??
      (await collectOwnOpenCodeSessionIds({ dataDirs: ownDataDirs }));
    const rows = withLiveStore(dbPath, (db) =>
      db
        .prepare(
          `SELECT id, directory FROM session_v2 WHERE parent_id IS NULL
           ORDER BY time_updated DESC LIMIT ?`,
        )
        .all(MAX_OPENCODE_SESSIONS_INSPECTED),
    );
    return rows.some(
      (row) =>
        typeof row.id === 'string' &&
        typeof row.directory === 'string' &&
        !own.has(row.id) &&
        isOutsideRoots(row.directory, roots),
    );
  } catch {
    return false;
  }
}

export async function detectProviderStorePresenceByProvider(
  options: ProviderPresenceOptions,
): Promise<CoreWorkspaceExternalProviderPresence> {
  const roots = [...options.excludedRoots];
  for (const extra of options.extraExcludedRoots ?? []) {
    roots.push(await safeRealpath(extra), path.resolve(extra));
  }
  const ownOriginators = new Set(options.ownOriginators);
  const env = options.env ?? process.env;
  const pool = createReadPool(DEFAULT_DISCOVERY_LIMITS.maxConcurrentReads);
  const claudePresent = async (): Promise<boolean> =>
    (await claudeProjectsDirHasExternalEntry(
      options.claudeProjectsDir ?? resolveClaudeProjectsDir(env),
      roots,
      pool,
    )) ||
    (await claudeGlobalConfigHasExternalProject(
      options.claudeGlobalConfigPath ?? resolveClaudeGlobalConfigPath(env),
      roots,
    ));
  const codexPresent = async (): Promise<boolean> =>
    (await codexGlobalStateHasProject(
      options.codexGlobalStatePath ?? resolveCodexGlobalStatePath(env),
      roots,
    )) ||
    (await codexSessionsHaveForeignThread(
      options.codexSessionsDir ?? resolveCodexSessionsDir(env),
      roots,
      ownOriginators,
      pool,
    ));
  const [claude, codex, t3code, opencode] = await Promise.all([
    claudePresent(),
    codexPresent(),
    t3CodeStoreHasThread(options.t3DbPath ?? resolveT3CodeDatabasePath(env)),
    openCodeStoreHasForeignSession(
      options.openCodeDbPath ?? resolveOpenCodeDatabasePath(env),
      roots,
      options.ownOpenCodeSessionIds,
      options.ownOpenCodeDataDirs,
    ),
  ]);
  return { claude, codex, t3code, opencode };
}

export async function detectProviderStorePresence(
  options: ProviderPresenceOptions,
): Promise<boolean> {
  return Object.values(
    await detectProviderStorePresenceByProvider(options),
  ).some(Boolean);
}
