import { createHash } from 'node:crypto';
import { readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';

export const LOCAL_MEMORY_IMPORT_MAX_FILE_BYTES = 4 * 1024 * 1024;

type Environment = Readonly<Record<string, string | undefined>>;

export type LocalMemoryImportSourceTarget =
  | { readonly tool: 'claude-code'; readonly repoPath: string }
  | { readonly tool: 'codex' };

export interface LocalMemoryImportSourceFile {
  readonly tool: 'claude-code' | 'codex';
  readonly label: string;
  readonly sourcePath: string;
}

export function claudeCodeProjectsDirFor(
  env: Environment,
  cwd: string,
  home: string = homedir(),
): string {
  return path.join(
    path.resolve(cwd, env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude')),
    'projects',
  );
}

export function codexHomeFor(env: Environment): string {
  return env.CODEX_HOME?.trim() || path.join(env.HOME ?? homedir(), '.codex');
}

function normalizeClaudeProjectCwd(
  cwd: string,
  platform: NodeJS.Platform | null,
): string {
  return platform === 'darwin' ? cwd.normalize('NFC') : cwd;
}

function slugClaudeProjectCwd(cwd: string): string {
  const sanitized = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  if (sanitized.length <= 200) return sanitized;
  let hash = 0;
  for (let index = 0; index < cwd.length; index++)
    hash = ((hash << 5) - hash + cwd.charCodeAt(index)) | 0;
  return `${sanitized.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

function currentClaudeProjectSlug(
  cwd: string,
  platform: NodeJS.Platform | null,
): string {
  return slugClaudeProjectCwd(normalizeClaudeProjectCwd(cwd, platform));
}

export async function claudeProjectDirCandidates(
  cwd: string,
  platform: NodeJS.Platform | null = hostOperatingSystem(),
): Promise<string[]> {
  const resolved = path.resolve(cwd);
  let real = resolved;
  try {
    real = await realpath(resolved);
  } catch {}
  const normalizedReal = normalizeClaudeProjectCwd(real, platform);
  const normalizedResolved = normalizeClaudeProjectCwd(resolved, platform);
  const modernSlug = (value: string): string =>
    value.replace(/[^A-Za-z0-9-]/g, '-');
  const legacySlug = (value: string): string =>
    value.replace(/[^A-Za-z0-9_-]/g, '-');
  return Array.from(
    new Set([
      currentClaudeProjectSlug(
        platform === 'linux' ? resolved : real,
        platform,
      ),
      currentClaudeProjectSlug(real, platform),
      currentClaudeProjectSlug(resolved, platform),
      modernSlug(normalizedReal),
      modernSlug(normalizedResolved),
      legacySlug(normalizedReal),
      legacySlug(normalizedResolved),
      slugClaudeProjectCwd(real),
      slugClaudeProjectCwd(resolved),
      modernSlug(real),
      modernSlug(resolved),
      legacySlug(real),
      legacySlug(resolved),
    ]),
  );
}

function isNodeError(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return false;
    throw error;
  }
}

async function firstExistingMemoryDir(
  repoPath: string,
  projectsDir: string,
  platform: NodeJS.Platform | null,
): Promise<string | null> {
  for (const candidate of await claudeProjectDirCandidates(
    repoPath,
    platform,
  )) {
    const memoryDir = path.join(projectsDir, candidate, 'memory');
    if (await isDirectory(memoryDir)) return memoryDir;
  }
  return null;
}

async function claudeSourcePaths(memoryDir: string): Promise<string[]> {
  const paths = [path.join(memoryDir, 'MEMORY.md')];
  const topicsDir = path.join(memoryDir, 'topics');
  try {
    const entries = await readdir(topicsDir, { withFileTypes: true });
    paths.push(
      ...entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
        .map((entry) => path.join(topicsDir, entry.name))
        .sort((left, right) => left.localeCompare(right)),
    );
  } catch (error) {
    if (!isNodeError(error, 'ENOENT')) throw error;
  }
  return paths;
}

async function supportedFiles(
  sourcePaths: readonly string[],
): Promise<string[]> {
  const files: string[] = [];
  for (const sourcePath of sourcePaths) {
    let info;
    try {
      info = await stat(sourcePath);
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) continue;
      throw error;
    }
    if (!info.isFile() || info.size > LOCAL_MEMORY_IMPORT_MAX_FILE_BYTES)
      continue;
    files.push(sourcePath);
  }
  return files;
}

export interface LocalMemoryImportDiscoveredFile {
  readonly sourcePath: string;
  readonly originalName: string;
  readonly size: number;
  readonly modifiedAt: Date;
}

export interface LocalMemoryImportDiscovery {
  readonly sourceDir: string | null;
  readonly files: LocalMemoryImportDiscoveredFile[];
  readonly oversizeFiles: string[];
}

export async function discoverLocalMemoryImportFiles(
  target: LocalMemoryImportSourceTarget,
  options: {
    readonly claudeProjectsDir: string;
    readonly codexHome: string;
    readonly platform?: NodeJS.Platform | null;
  },
): Promise<LocalMemoryImportDiscovery> {
  const platform =
    options.platform === undefined ? hostOperatingSystem() : options.platform;
  let sourceDir: string | null;
  let sourcePaths: string[];
  if (target.tool === 'codex') {
    sourceDir = path.join(options.codexHome, 'memories');
    if (!(await isDirectory(sourceDir)))
      return { sourceDir: null, files: [], oversizeFiles: [] };
    sourcePaths = [
      path.join(sourceDir, 'MEMORY.md'),
      path.join(sourceDir, 'memory_summary.md'),
    ];
  } else {
    sourceDir = await firstExistingMemoryDir(
      target.repoPath,
      options.claudeProjectsDir,
      platform,
    );
    if (sourceDir === null)
      return { sourceDir: null, files: [], oversizeFiles: [] };
    sourcePaths = await claudeSourcePaths(sourceDir);
  }
  const files: LocalMemoryImportDiscoveredFile[] = [];
  const oversizeFiles: string[] = [];
  for (const sourcePath of sourcePaths) {
    let info;
    try {
      info = await stat(sourcePath);
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) continue;
      throw error;
    }
    if (!info.isFile()) continue;
    if (info.size > LOCAL_MEMORY_IMPORT_MAX_FILE_BYTES) {
      oversizeFiles.push(sourcePath);
      continue;
    }
    files.push({
      sourcePath,
      originalName: path.basename(sourcePath),
      size: info.size,
      modifiedAt: info.mtime,
    });
  }
  return { sourceDir, files, oversizeFiles };
}

async function discover(
  target: LocalMemoryImportSourceTarget,
  claudeProjectsDir: string,
  codexHome: string,
  platform: NodeJS.Platform | null,
): Promise<{ sourceDir: string; files: string[] } | null> {
  if (target.tool === 'codex') {
    const sourceDir = path.join(codexHome, 'memories');
    if (!(await isDirectory(sourceDir))) return null;
    return {
      sourceDir,
      files: await supportedFiles([
        path.join(sourceDir, 'MEMORY.md'),
        path.join(sourceDir, 'memory_summary.md'),
      ]),
    };
  }
  const sourceDir = await firstExistingMemoryDir(
    target.repoPath,
    claudeProjectsDir,
    platform,
  );
  if (sourceDir === null) return null;
  return {
    sourceDir,
    files: await supportedFiles(await claudeSourcePaths(sourceDir)),
  };
}

export async function listLocalMemoryImportSources(options: {
  readonly targets: readonly LocalMemoryImportSourceTarget[];
  readonly claudeProjectsDir: string;
  readonly codexHome: string;
  readonly platform?: NodeJS.Platform | null;
}): Promise<LocalMemoryImportSourceFile[]> {
  const platform =
    options.platform === undefined ? hostOperatingSystem() : options.platform;
  const sources = new Map<string, LocalMemoryImportSourceFile>();
  for (const target of options.targets) {
    const discovery = await discover(
      target,
      options.claudeProjectsDir,
      options.codexHome,
      platform,
    );
    if (discovery === null) continue;
    const folder =
      target.tool === 'codex' ? 'Codex' : path.basename(target.repoPath);
    for (const sourcePath of discovery.files) {
      if (sources.has(sourcePath)) continue;
      sources.set(sourcePath, {
        tool: target.tool,
        label: `${folder}: ${path.relative(discovery.sourceDir, sourcePath)}`,
        sourcePath,
      });
    }
  }
  return [...sources.values()].sort((left, right) =>
    left.label.localeCompare(right.label),
  );
}

export function usesDefaultMemoryImportHomes(env: Environment): boolean {
  return env.CLAUDE_CONFIG_DIR === undefined && !env.CODEX_HOME?.trim();
}

export interface MemoryImportHomesDiffer {
  readonly reason: 'codex_home_differs' | 'claude_config_dir' | 'home_differs';
  readonly setting: string;
  readonly value: string | undefined;
}

type HomeSpelling = 'exact' | 'folder';

function sameHomeFolder(
  left: string,
  right: string,
  windows: boolean,
  spelling: HomeSpelling,
): boolean {
  if (!windows) return left === right;
  const normal = (value: string): string => {
    const folder = path.win32.normalize(value).replace(/[\\]+$/, '');
    return spelling === 'folder' ? folder.toLowerCase() : folder;
  };
  return normal(left) === normal(right);
}

function asBefore(
  refusal: (spelling: HomeSpelling) => MemoryImportHomesDiffer | null,
): MemoryImportHomesDiffer | null {
  const before = refusal('exact');
  return before === null || refusal('folder') === null ? null : before;
}

function homesDiffer(
  env: Environment,
  windows: boolean,
  observedCodexHome: string | null,
  spelling: HomeSpelling,
): MemoryImportHomesDiffer | null {
  if (env.CLAUDE_CONFIG_DIR !== undefined)
    return {
      reason: 'claude_config_dir',
      setting: 'CLAUDE_CONFIG_DIR',
      value: env.CLAUDE_CONFIG_DIR,
    };
  let home: string;
  if (windows) {
    const profile = env.USERPROFILE;
    if (!profile?.trim())
      return { reason: 'home_differs', setting: 'USERPROFILE', value: profile };
    if (
      env.HOME !== undefined &&
      !sameHomeFolder(env.HOME, profile, true, spelling)
    )
      return {
        reason: 'home_differs',
        setting: `HOME (USERPROFILE is ${profile})`,
        value: env.HOME,
      };
    home = env.HOME ?? profile;
  } else {
    if (!env.HOME)
      return { reason: 'codex_home_differs', setting: 'HOME', value: env.HOME };
    home = env.HOME;
  }
  const defaultCodexHome = path.join(home, '.codex');
  const codexHome = codexHomeFor(env);
  if (
    codexHome !==
    (env.HOME === undefined ? path.join(homedir(), '.codex') : defaultCodexHome)
  )
    return {
      reason: 'codex_home_differs',
      setting: 'CODEX_HOME',
      value: codexHome,
    };
  if (
    observedCodexHome !== null &&
    (spelling === 'exact'
      ? observedCodexHome !== defaultCodexHome
      : !sameHomeFolder(observedCodexHome, defaultCodexHome, windows, spelling))
  )
    return {
      reason: 'codex_home_differs',
      setting: 'the Codex home in use',
      value: observedCodexHome,
    };
  return null;
}

export function memoryImportHomesRefusal(
  env: Environment,
  windows: boolean,
  observedCodexHome: string | null,
): MemoryImportHomesDiffer | null {
  return asBefore((spelling) => {
    const differs = homesDiffer(env, windows, observedCodexHome, spelling);
    if (differs !== null) return differs;
    return usesDefaultMemoryImportHomes(env)
      ? null
      : {
          reason: 'codex_home_differs',
          setting: 'CODEX_HOME',
          value: env.CODEX_HOME,
        };
  });
}

export const NON_DEFAULT_MEMORY_IMPORT_HOMES_MESSAGE =
  'Memory can only be imported from the default Claude Code and Codex folders (~/.claude and ~/.codex). Unset CLAUDE_CONFIG_DIR and CODEX_HOME, and on Windows make HOME match your user folder (USERPROFILE), then try again.';

export function localMemoryImportSourcesDigest(
  sourcePaths: readonly string[],
  platform: NodeJS.Platform | null = hostOperatingSystem(),
): string {
  const spelled =
    platform === 'win32'
      ? sourcePaths.map((sourcePath) =>
          path.win32.normalize(sourcePath).toLowerCase(),
        )
      : sourcePaths;
  return createHash('sha256')
    .update(JSON.stringify([...spelled].sort()))
    .digest('hex')
    .slice(0, 32);
}
