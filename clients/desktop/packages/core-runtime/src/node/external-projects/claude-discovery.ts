import { readdir, readFile, stat } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { mapWithConcurrency } from '../concurrency';
import { isPathInside } from '../path-safety';
import { isRecord } from '../type-guards';
import {
  CLAUDE_TITLE_MAX_LENGTH,
  claudeProjectDirSlug,
  isClaudeProjectDirUnderRoots,
  readClaudeTranscriptHeadMetadata,
  summarizeTitle,
} from './provider-transcript-heads';

export { claudeProjectDirSlug, summarizeTitle };
import { mapValues } from './file-head';
import {
  createReadPool,
  isoFromMs,
  isoFromValue,
  laterIso,
  lastMessageAt,
  listFilesNewestFirst,
  parseJsonLinesHead,
  readFileHead,
  type FileEntryWithStats,
  type ReadPool,
} from './file-head';
import {
  resolveClaudeDesktopCoworkSessionsDir,
  resolveClaudeGlobalConfigPath,
  resolveClaudeProjectsDir,
} from './provider-paths';
import {
  DEFAULT_DISCOVERY_LIMITS,
  type AdapterResult,
  type DiscoveredRoot,
  type DiscoveredSession,
  type DiscoveryDiagnostic,
  type DiscoveryEnvironment,
  type DiscoveryLimits,
} from './types';

export interface ClaudeDiscoveryOptions {
  desktopDataDir: string | null;
  excludedRoots: readonly string[];
  env: DiscoveryEnvironment;
}

async function readGlobalConfigProjectKeys(
  filePath: string,
  limits: DiscoveryLimits,
  pool: ReadPool,
  diagnostics: DiscoveryDiagnostic[],
): Promise<{ keys: string[]; detected: boolean }> {
  let raw: string;
  try {
    const stats = await pool.run(() => stat(filePath));
    if (stats.size > limits.maxGlobalConfigBytes) {
      diagnostics.push({
        source: 'claude-code',
        message: `The Claude Code settings file is larger than ${Math.round(limits.maxGlobalConfigBytes / (1024 * 1024))} MB and was skipped; projects were found from transcripts only.`,
      });
      return { keys: [], detected: true };
    }
    raw = await pool.run(() => readFile(filePath, 'utf8'));
  } catch {
    return { keys: [], detected: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    diagnostics.push({
      source: 'claude-code',
      message: 'The Claude Code settings file could not be read as JSON.',
    });
    return { keys: [], detected: true };
  }
  if (!isRecord(parsed) || !isRecord(parsed.projects)) {
    return { keys: [], detected: true };
  }
  const keys = Object.keys(parsed.projects).filter(
    (key) => typeof key === 'string' && path.isAbsolute(key),
  );
  if (keys.length > limits.maxRegistryEntries) {
    diagnostics.push({
      source: 'claude-code',
      message: `Only the first ${limits.maxRegistryEntries} Claude Code project entries were considered.`,
    });
  }
  return { keys: keys.slice(0, limits.maxRegistryEntries), detected: true };
}

interface ProjectDirEntry {
  path: string;
  mtimeMs: number;
}

async function readClaudeSession(
  file: FileEntryWithStats,
  limits: DiscoveryLimits,
  pool: ReadPool,
): Promise<DiscoveredSession | null> {
  if (file.sizeBytes === 0) return null;
  let head: string;
  try {
    head = await pool.run(() => readFileHead(file.path, limits.headBytes));
  } catch {
    return null;
  }
  const metadata = readClaudeTranscriptHeadMetadata(
    parseJsonLinesHead(head, limits.headBytes),
  );
  if (!metadata) return null;
  const messageAt = await lastMessageAt(
    file,
    head,
    limits.headBytes,
    pool,
    (record) => record.type === 'user' || record.type === 'assistant',
  );
  return {
    id: metadata.sessionId,
    provider: 'claude',
    surface: 'claude-code',
    kind: 'claude-jsonl',
    cwd: metadata.cwd,
    sourcePath: file.path,
    title: metadata.title,
    startedAt: metadata.startedAt,
    lastActivityAt: messageAt ?? isoFromMs(file.mtimeMs),
    sizeBytes: file.sizeBytes,
    native: metadata.native,
  };
}

async function scanProjectsDir(
  projectsDir: string,
  limits: DiscoveryLimits,
  excludedRootSlugs: readonly string[],
  pool: ReadPool,
  diagnostics: DiscoveryDiagnostic[],
): Promise<{ sessions: DiscoveredSession[]; detected: boolean }> {
  let entries: Dirent[];
  try {
    entries = await readdir(projectsDir, { withFileTypes: true });
  } catch {
    return { sessions: [], detected: false };
  }
  const candidateDirs = entries.filter(
    (entry) =>
      entry.isDirectory() &&
      !isClaudeProjectDirUnderRoots(entry.name, excludedRootSlugs),
  );
  const projectDirs = (
    await mapWithConcurrency(
      candidateDirs,
      limits.maxConcurrentReads,
      async (entry): Promise<ProjectDirEntry | null> => {
        const dirPath = path.join(projectsDir, entry.name);
        try {
          const stats = await pool.run(() => stat(dirPath));
          return { path: dirPath, mtimeMs: stats.mtimeMs };
        } catch {
          return null;
        }
      },
    )
  ).filter((dir): dir is ProjectDirEntry => dir !== null);
  projectDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const queues = (
    await mapWithConcurrency(projectDirs, limits.maxConcurrentReads, (dir) =>
      listFilesNewestFirst(
        dir.path,
        (entry) => entry.name.endsWith('.jsonl'),
        pool,
      ),
    )
  )
    .filter((files) => files.length > 0)
    .map((files) => files.slice(0, limits.maxSessionFilesPerProject));

  const planned: FileEntryWithStats[] = [];
  let truncated = false;
  rounds: for (let round = 0; ; round += 1) {
    let anyLeft = false;
    for (const queue of queues) {
      const file = queue[round];
      if (!file) continue;
      anyLeft = true;
      if (planned.length >= limits.maxSessionFiles) {
        truncated = true;
        break rounds;
      }
      planned.push(file);
    }
    if (!anyLeft) break;
  }
  const sessions = (
    await mapWithConcurrency(planned, limits.maxConcurrentReads, (file) =>
      readClaudeSession(file, limits, pool),
    )
  ).filter((session): session is DiscoveredSession => session !== null);
  if (truncated) {
    diagnostics.push({
      source: 'claude-code',
      message: `Only ${limits.maxSessionFiles} Claude Code sessions were scanned, the newest of each project first.`,
    });
  }
  return { sessions, detected: true };
}

async function listDesktopRecordFiles(
  root: string,
  limit: number,
): Promise<string[]> {
  const files: string[] = [];
  let accounts: Dirent[];
  try {
    accounts = await readdir(root, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const account of accounts) {
    if (!account.isDirectory()) continue;
    const accountDir = path.join(root, account.name);
    let orgs: Dirent[];
    try {
      orgs = await readdir(accountDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const org of orgs) {
      if (!org.isDirectory()) continue;
      const orgDir = path.join(accountDir, org.name);
      let records: Dirent[];
      try {
        records = await readdir(orgDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const record of records) {
        if (!record.isFile()) continue;
        if (
          !record.name.startsWith('local_') ||
          !record.name.endsWith('.json')
        ) {
          continue;
        }
        files.push(path.join(orgDir, record.name));
        if (files.length >= limit) return files;
      }
    }
  }
  return files;
}

interface DesktopRecord {
  cwd: string | null;
  folders: string[];
  title: string | null;
  createdAt: string | null;
  lastActivityAt: string | null;
  cliSessionId: string | null;
  archived: boolean;
}

function readDesktopRecord(value: unknown): DesktopRecord | null {
  if (!isRecord(value)) return null;
  const cwd =
    typeof value.cwd === 'string' && path.isAbsolute(value.cwd)
      ? value.cwd
      : typeof value.originCwd === 'string' && path.isAbsolute(value.originCwd)
        ? value.originCwd
        : null;
  const folders = Array.isArray(value.userSelectedFolders)
    ? value.userSelectedFolders.filter(
        (folder): folder is string =>
          typeof folder === 'string' && path.isAbsolute(folder),
      )
    : [];
  if (!cwd && folders.length === 0) return null;
  return {
    cwd,
    folders,
    title:
      typeof value.title === 'string'
        ? value.title.trim().slice(0, CLAUDE_TITLE_MAX_LENGTH) || null
        : null,
    createdAt: isoFromValue(value.createdAt),
    lastActivityAt: isoFromValue(value.lastActivityAt),
    cliSessionId:
      typeof value.cliSessionId === 'string' ? value.cliSessionId : null,
    archived: value.isArchived === true,
  };
}

async function scanDesktopRecords(
  desktopDir: string,
  limits: DiscoveryLimits,
  pool: ReadPool,
): Promise<{
  roots: DiscoveredRoot[];
  titles: Map<string, string>;
  detected: boolean;
}> {
  const roots: DiscoveredRoot[] = [];
  const titles = new Map<string, string>();
  let detected = false;
  const coworkSessionsDir = resolveClaudeDesktopCoworkSessionsDir(desktopDir);
  for (const tree of ['claude-code-sessions', 'local-agent-mode-sessions']) {
    const treeRoot = path.join(desktopDir, tree);
    const files = await listDesktopRecordFiles(
      treeRoot,
      limits.maxDesktopRecords,
    );
    if (files.length > 0) detected = true;
    for (const filePath of files) {
      let record: DesktopRecord | null;
      try {
        const stats = await pool.run(() => stat(filePath));
        if (stats.size > limits.maxDesktopRecordBytes) continue;
        record = readDesktopRecord(
          JSON.parse(await pool.run(() => readFile(filePath, 'utf8'))),
        );
      } catch {
        continue;
      }
      if (!record) continue;
      if (record.archived) continue;
      if (record.cliSessionId && record.title) {
        titles.set(record.cliSessionId, record.title);
      }
      const folderRoots = record.cwd
        ? [record.cwd, ...record.folders]
        : record.folders;
      for (const folder of Array.from(new Set(folderRoots))) {
        const scratch =
          folder === record.cwd && isPathInside(coworkSessionsDir, folder);
        roots.push({
          provider: 'claude',
          surface: 'claude-desktop',
          rootPath: folder,
          ...(scratch && record.title ? { displayName: record.title } : {}),
          lastActivityAt: record.lastActivityAt ?? record.createdAt,
          sessions: [],
        });
      }
    }
  }
  return { roots, titles, detected };
}

export async function discoverClaudeProjects(
  options: ClaudeDiscoveryOptions,
): Promise<AdapterResult> {
  const { env } = options;
  const limits = DEFAULT_DISCOVERY_LIMITS;
  const diagnostics: DiscoveryDiagnostic[] = [];
  const globalConfigPath = resolveClaudeGlobalConfigPath(env);
  const projectsDir = resolveClaudeProjectsDir(env);
  const desktopDir = options.desktopDataDir;

  const excludedRootSlugs = Array.from(
    new Set(
      options.excludedRoots.flatMap((root) => [
        claudeProjectDirSlug(root),
        claudeProjectDirSlug(path.resolve(root)),
      ]),
    ),
  );

  const pool = createReadPool(limits.maxConcurrentReads);
  const [registry, transcripts, desktop] = await Promise.all([
    readGlobalConfigProjectKeys(globalConfigPath, limits, pool, diagnostics),
    scanProjectsDir(projectsDir, limits, excludedRootSlugs, pool, diagnostics),
    desktopDir
      ? scanDesktopRecords(desktopDir, limits, pool)
      : Promise.resolve({
          roots: [],
          titles: new Map<string, string>(),
          detected: false,
        }),
  ]);

  const rootsByPath = new Map<string, DiscoveredRoot>();
  const upsertRoot = (root: DiscoveredRoot): DiscoveredRoot => {
    const existing = rootsByPath.get(root.rootPath);
    if (!existing) {
      rootsByPath.set(root.rootPath, root);
      return root;
    }
    existing.lastActivityAt = laterIso(
      existing.lastActivityAt,
      root.lastActivityAt,
    );
    existing.displayName ??= root.displayName;
    existing.sessions.push(...root.sessions);
    if (existing.surface !== root.surface) {
      const surfaces = existing.surfaces ?? [existing.surface];
      if (!surfaces.includes(root.surface)) surfaces.push(root.surface);
      existing.surfaces = surfaces;
    }
    return existing;
  };

  for (const key of registry.keys) {
    upsertRoot({
      provider: 'claude',
      surface: 'claude-code',
      rootPath: key,
      lastActivityAt: null,
      sessions: [],
    });
  }
  for (const session of transcripts.sessions) {
    const desktopTitle = desktop.titles.get(session.id);
    const withTitle = desktopTitle
      ? { ...session, title: desktopTitle }
      : session;
    upsertRoot({
      provider: 'claude',
      surface: 'claude-code',
      rootPath: session.cwd,
      lastActivityAt: session.lastActivityAt,
      sessions: [withTitle],
    });
  }
  for (const root of desktop.roots) {
    upsertRoot(root);
  }

  return {
    roots: mapValues(rootsByPath),
    diagnostics,
    detected: registry.detected || transcripts.detected || desktop.detected,
  };
}
