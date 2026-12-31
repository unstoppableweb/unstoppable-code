import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { mapWithConcurrency, normalizeLimit } from '../concurrency';
import { isRecord } from '../type-guards';
import { claudeProjectDirSlug } from './claude-discovery';
import { listCodexDayDirectoriesNewestFirst } from './codex-discovery';
import {
  createReadPool,
  isoFromValue,
  laterIso,
  type ReadPool,
} from './file-head';
import {
  resolveClaudeConfigDir,
  resolveT3CodeDatabasePath,
  resolveT3CodeHome,
  resolveT3CodeStateDir,
  resolveCodexSessionsDir,
} from './provider-paths';
import type { StoreReadRunner } from './store-read-runner';
import { readStoreSnapshot } from './store-snapshot-read';
import { isT3Snapshot, type T3Project, type T3Thread } from './t3code-store';
import {
  DEFAULT_DISCOVERY_LIMITS,
  type AdapterResult,
  type DiscoveredRoot,
  type DiscoveredSession,
  type DiscoveryDiagnostic,
  type DiscoveryEnvironment,
  type DiscoveryLimits,
} from './types';

export interface T3DiscoveryOptions {
  runner: StoreReadRunner;
  openCodeSessionSizes: ReadonlyMap<string, number>;
  openCodeDbPath: string;
  env: DiscoveryEnvironment;
  windows: boolean;
  productName: string;
  signal: AbortSignal;
}

type NativeProvider = 'claude' | 'codex' | 'opencode';
type Backing = NonNullable<DiscoveredSession['backing']>;

function nativeProviderOf(driver: string | null): NativeProvider | null {
  if (driver === 'claudeAgent' || driver === 'claude') return 'claude';
  if (driver === 'codex') return 'codex';
  if (driver === 'opencode') return 'opencode';
  return null;
}

function isSafeNativeId(id: string): boolean {
  return id !== '.' && id !== '..' && !/[\\/\0]/.test(id);
}

function samePath(a: string, b: string, windows: boolean): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return windows ? left.toLowerCase() === right.toLowerCase() : left === right;
}

async function findCodexRollouts(
  sessionsDir: string,
  wanted: ReadonlySet<string>,
  limits: DiscoveryLimits,
  pool: ReadPool,
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (wanted.size === 0) return found;
  const dayDirs = await listCodexDayDirectoriesNewestFirst(sessionsDir);
  const width = normalizeLimit(limits.maxConcurrentReads);
  for (
    let start = 0;
    start < dayDirs.length && found.size < wanted.size;
    start += width
  ) {
    const batch = dayDirs.slice(start, start + width);
    const listings = await mapWithConcurrency(
      batch,
      width,
      async (dayDir): Promise<string[]> => {
        try {
          return await pool.run(() => readdir(dayDir));
        } catch {
          return [];
        }
      },
    );
    listings.forEach((names, index) => {
      const dayDir = batch[index];
      if (dayDir === undefined) return;
      for (const name of names) {
        if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
        const stem = name.slice(0, -'.jsonl'.length);
        for (
          let dash = stem.indexOf('-');
          dash >= 0;
          dash = stem.indexOf('-', dash + 1)
        ) {
          const id = stem.slice(dash + 1);
          if (wanted.has(id) && !found.has(id)) {
            found.set(id, path.join(dayDir, name));
          }
        }
      }
    });
  }
  return found;
}

async function readClaudeInstanceConfigDirs(
  settingsPath: string,
  limits: DiscoveryLimits,
  pool: ReadPool,
  diagnostics: DiscoveryDiagnostic[],
): Promise<Map<string, string>> {
  const dirs = new Map<string, string>();
  let raw: string;
  try {
    const stats = await pool.run(() => stat(settingsPath));
    if (stats.size > limits.maxGlobalConfigBytes) {
      diagnostics.push({
        source: 't3code',
        message: `The T3 Code settings file is larger than ${Math.round(limits.maxGlobalConfigBytes / (1024 * 1024))} MB and was skipped; Claude threads were looked up in the default location.`,
      });
      return dirs;
    }
    raw = await pool.run(() => readFile(settingsPath, 'utf8'));
  } catch {
    return dirs;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return dirs;
  }
  if (!isRecord(parsed) || !isRecord(parsed.providerInstances)) return dirs;
  for (const [instanceId, instance] of Object.entries(
    parsed.providerInstances,
  )) {
    if (!isRecord(instance) || !isRecord(instance.environment)) continue;
    const configured = instance.environment.CLAUDE_CONFIG_DIR;
    if (typeof configured !== 'string') continue;
    const dir = configured.trim();
    if (dir && path.isAbsolute(dir)) dirs.set(instanceId, dir);
  }
  return dirs;
}

async function fileSize(
  filePath: string,
  pool: ReadPool,
): Promise<number | null> {
  try {
    const stats = await pool.run(() => stat(filePath));
    return stats.isFile() ? stats.size : null;
  } catch {
    return null;
  }
}

interface NativeResolvers {
  codexRollouts: ReadonlyMap<string, string>;
  claudeInstanceDirs: ReadonlyMap<string, string>;
  defaultClaudeDir: string;
  openCodeSessionSizes: ReadonlyMap<string, number>;
  openCodeDbPath: string;
  pool: ReadPool;
}

async function resolveBacking(
  thread: T3Thread,
  project: T3Project,
  resolvers: NativeResolvers,
): Promise<Backing | undefined> {
  const provider = nativeProviderOf(thread.driver);
  const nativeId = thread.nativeId;
  if (!provider || !nativeId || !isSafeNativeId(nativeId)) return undefined;
  if (provider === 'codex') {
    const sourcePath = resolvers.codexRollouts.get(nativeId);
    const sizeBytes = sourcePath
      ? await fileSize(sourcePath, resolvers.pool)
      : null;
    return sourcePath && sizeBytes !== null
      ? { provider, kind: 'codex-rollout', sourcePath, id: nativeId, sizeBytes }
      : undefined;
  }
  if (provider === 'opencode') {
    const sizeBytes = resolvers.openCodeSessionSizes.get(nativeId);
    if (sizeBytes === undefined) return undefined;
    return {
      provider,
      kind: 'opencode-session',
      sourcePath: resolvers.openCodeDbPath,
      id: nativeId,
      sizeBytes,
    };
  }
  const cwd = thread.worktreePath ?? project.workspaceRoot;
  const configured = thread.providerInstanceId
    ? resolvers.claudeInstanceDirs.get(thread.providerInstanceId)
    : undefined;
  const sourcePath = path.join(
    configured ?? resolvers.defaultClaudeDir,
    'projects',
    claudeProjectDirSlug(cwd),
    `${nativeId}.jsonl`,
  );
  const sizeBytes = await fileSize(sourcePath, resolvers.pool);
  return sizeBytes !== null
    ? { provider, kind: 'claude-jsonl', sourcePath, id: nativeId, sizeBytes }
    : undefined;
}

function sessionFor(
  thread: T3Thread,
  project: T3Project,
  dbPath: string,
  backing: Backing | undefined,
): DiscoveredSession {
  return {
    id: backing ? backing.id : thread.threadId,
    storeId: thread.threadId,
    provider: 't3code',
    surface: 't3-code',
    kind: 't3-thread',
    cwd: thread.worktreePath ?? project.workspaceRoot,
    sourcePath: dbPath,
    title: thread.title.trim() || null,
    startedAt: isoFromValue(thread.createdAt),
    lastActivityAt: isoFromValue(thread.updatedAt),
    sizeBytes: thread.messageBytes,
    native: true,
    archived: thread.archivedAt !== null,
    ...(thread.driver ? { driver: thread.driver } : {}),
    ...(backing ? { backing } : {}),
    ...(thread.nativeId && isSafeNativeId(thread.nativeId)
      ? { aliasIds: [thread.nativeId] }
      : {}),
  };
}

export async function discoverT3CodeProjects(
  options: T3DiscoveryOptions,
): Promise<AdapterResult & { scratchThreadsSkipped: number }> {
  const { env } = options;
  const limits = DEFAULT_DISCOVERY_LIMITS;
  const dbPath = resolveT3CodeDatabasePath(env);
  const diagnostics: DiscoveryDiagnostic[] = [];
  const empty = (
    detected: boolean,
  ): AdapterResult & { scratchThreadsSkipped: number } => ({
    roots: [],
    diagnostics,
    detected,
    scratchThreadsSkipped: 0,
  });

  const result = await readStoreSnapshot(
    options.runner,
    { store: 't3code', dbPath, mode: 'snapshot' },
    {
      source: 't3code',
      label: 'T3 Code',
      productName: options.productName,
      guard: isT3Snapshot,
      signal: options.signal,
    },
  );
  if (result.kind === 'absent') return empty(false);
  if (result.kind === 'failed') {
    diagnostics.push(result.diagnostic);
    return empty(true);
  }
  const { snapshot } = result;

  const scratchRoot = path.join(resolveT3CodeHome(env), 'scratch');
  const scratchIds = new Set(
    snapshot.projects
      .filter(
        (project) =>
          snapshot.scratchProjectIds.includes(project.projectId) &&
          samePath(project.workspaceRoot, scratchRoot, options.windows),
      )
      .map((project) => project.projectId),
  );
  const projects = snapshot.projects.filter(
    (project) =>
      !scratchIds.has(project.projectId) &&
      path.isAbsolute(project.workspaceRoot),
  );
  const projectsById = new Map(
    projects.map((project) => [project.projectId, project]),
  );
  const scratchThreadsSkipped = snapshot.threads.filter((thread) =>
    scratchIds.has(thread.projectId),
  ).length;
  const threads = snapshot.threads.filter((thread) =>
    projectsById.has(thread.projectId),
  );

  const pool = createReadPool(limits.maxConcurrentReads);
  const nativeProviders = new Set(
    threads.map((thread) => nativeProviderOf(thread.driver)),
  );
  const codexIds = new Set(
    threads
      .filter(
        (thread) =>
          nativeProviderOf(thread.driver) === 'codex' &&
          thread.nativeId !== null &&
          isSafeNativeId(thread.nativeId),
      )
      .map((thread) => thread.nativeId ?? ''),
  );
  const [codexRollouts, claudeInstanceDirs] = await Promise.all([
    nativeProviders.has('codex')
      ? findCodexRollouts(resolveCodexSessionsDir(env), codexIds, limits, pool)
      : new Map<string, string>(),
    nativeProviders.has('claude')
      ? readClaudeInstanceConfigDirs(
          path.join(resolveT3CodeStateDir(env), 'settings.json'),
          limits,
          pool,
          diagnostics,
        )
      : new Map<string, string>(),
  ]);
  const resolvers: NativeResolvers = {
    codexRollouts,
    claudeInstanceDirs,
    defaultClaudeDir: resolveClaudeConfigDir(env),
    openCodeSessionSizes: options.openCodeSessionSizes,
    openCodeDbPath: options.openCodeDbPath,
    pool,
  };

  const resolved = await mapWithConcurrency(
    threads,
    limits.maxConcurrentReads,
    async (thread): Promise<DiscoveredSession | null> => {
      const project = projectsById.get(thread.projectId);
      if (!project) return null;
      const backing = await resolveBacking(thread, project, resolvers);
      if (thread.messageBytes === 0 && (backing?.sizeBytes ?? 0) === 0)
        return null;
      return sessionFor(thread, project, dbPath, backing);
    },
  );
  const sessionsByProject = new Map<string, DiscoveredSession[]>();
  threads.forEach((thread, index) => {
    const session = resolved[index];
    if (!session) return;
    const list = sessionsByProject.get(thread.projectId) ?? [];
    list.push(session);
    sessionsByProject.set(thread.projectId, list);
  });

  const roots: DiscoveredRoot[] = projects.map((project) => {
    const sessions = sessionsByProject.get(project.projectId) ?? [];
    return {
      provider: 't3code',
      surface: 't3-code',
      rootPath: project.workspaceRoot,
      displayName: project.title,
      lastActivityAt: sessions.reduce<string | null>(
        (latest, session) => laterIso(latest, session.lastActivityAt),
        isoFromValue(project.updatedAt),
      ),
      sessions,
    };
  });

  return { roots, diagnostics, detected: true, scratchThreadsSkipped };
}
