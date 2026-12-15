import { createHash } from 'node:crypto';
import { readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';

/*
 * CAN-9123: the files a manual memory import reads, found as Electron main
 * finds them (apps/desktop-app main memory/local/import/discovery.ts and
 * lib/claude-project-paths.ts, copied here unchanged in behavior), so the
 * daemon can list them with the digest main's import checks. Discovery only
 * stats; it never reads a file's content. CAN-9905: the importer itself
 * (import/runner.ts) discovers through the same rules, in whichever process
 * runs it.
 */

/** A file larger than this is left out, as main leaves it out. */
export const LOCAL_MEMORY_IMPORT_MAX_FILE_BYTES = 4 * 1024 * 1024;

type Environment = Readonly<Record<string, string | undefined>>;

/** What a manual import reads: a folder's Claude Code memory, or Codex's. */
export type LocalMemoryImportSourceTarget =
  | { readonly tool: 'claude-code'; readonly repoPath: string }
  | { readonly tool: 'codex' };

/** A file a manual import reads, and how a person is shown it. */
export interface LocalMemoryImportSourceFile {
  readonly tool: 'claude-code' | 'codex';
  /** The folder's name and the file within its tool's memory folder. */
  readonly label: string;
  readonly sourcePath: string;
}

/**
 * Claude Code's projects folder: its config folder resolved against `cwd`,
 * as Claude resolves it, even when empty or only whitespace.
 */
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

/**
 * The Codex state folder main uses before it has observed one from a Codex
 * app-server: `CODEX_HOME`, then `HOME/.codex`, then the platform home.
 */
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

/**
 * Candidate `<Claude config>/projects/<dir>` names for a cwd, most likely
 * first, in main's order.
 */
export async function claudeProjectDirCandidates(
  cwd: string,
  platform: NodeJS.Platform | null = hostOperatingSystem(),
): Promise<string[]> {
  const resolved = path.resolve(cwd);
  let real = resolved;
  try {
    real = await realpath(resolved);
  } catch {
    // Removed worktrees still need to fall back to the unresolved path.
  }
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

/** The files that exist, are regular and are within the size cap. */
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

/** A file the importer reads, with what it stages it by. */
export interface LocalMemoryImportDiscoveredFile {
  readonly sourcePath: string;
  readonly originalName: string;
  readonly size: number;
  readonly modifiedAt: Date;
}

/** One target's memory folder, its files and those over the size cap. */
export interface LocalMemoryImportDiscovery {
  readonly sourceDir: string | null;
  readonly files: LocalMemoryImportDiscoveredFile[];
  readonly oversizeFiles: string[];
}

/**
 * What the importer reads for one target (CAN-9905): the same folder and
 * files the list names, with their sizes and times, and the files over the
 * size cap apart, which the importer records as skipped.
 */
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

/**
 * The files a manual import of `targets` reads, each once under the first
 * target that names it, sorted by label as main sorts them.
 */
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

/**
 * Whether an environment names only the default tool homes (CAN-9905): no
 * Claude config folder (an empty one names the working folder) and no
 * non-blank Codex home, even one spelled as the default. The daemon is
 * started with neither, so only then can an import read the same folders.
 */
export function usesDefaultMemoryImportHomes(env: Environment): boolean {
  return env.CLAUDE_CONFIG_DIR === undefined && !env.CODEX_HOME?.trim();
}

/**
 * Which setting makes Electron main read other import homes than the
 * daemon's, and its value: the route reason for telemetry, the setting and
 * value for main's local log only (never telemetry). `value` is undefined
 * where the setting is unset.
 */
export interface MemoryImportHomesDiffer {
  readonly reason: 'codex_home_differs' | 'claude_config_dir' | 'home_differs';
  readonly setting: string;
  readonly value: string | undefined;
}

/**
 * How home paths are compared. `exact`: as before CAN-9905's Windows fix,
 * the Codex home observed exactly as spelled and HOME against USERPROFILE
 * save / or \\ and a trailing separator; `folder`: on Windows both in any
 * case and with either separator.
 */
type HomeSpelling = 'exact' | 'folder';

/**
 * Whether a home path names the same folder as `right`. Windows folder
 * names ignore case and take / or \\ alike, with or without a trailing
 * separator, so under `folder` they are compared normalized and case-folded.
 * Elsewhere only the exact spelling matches. Where they match, the daemon
 * lists and imports under its own spelling, so the import digest is always
 * the daemon's.
 */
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

/**
 * Whether Electron main's environment `env` reads any but the default homes
 * the daemon it starts is limited to (CAN-9123). The daemon's environment is
 * filtered: neither the Claude config folder nor the Codex home variable, so
 * it lists only the default homes under HOME. Main matches only with
 * CLAUDE_CONFIG_DIR undefined (an empty one names main's working folder),
 * HOME set, main's own Codex home (before any is observed) equal to
 * $HOME/.codex, and `observedCodexHome`, the Codex home main observed by real
 * path, equal to it too (a symlinked ~/.codex differs). This only reads the
 * environment; it sets nothing for a spawn.
 *
 * Windows (CAN-9905): the daemon's child carries USERPROFILE and no HOME, so
 * its default homes are under USERPROFILE. Main reads its Codex home from
 * HOME, else the platform home (USERPROFILE), and its Claude folder from the
 * platform home, so it matches only with USERPROFILE set and HOME absent or
 * naming the same folder (`home_differs` otherwise). There HOME and the
 * Codex home observed match in any case and with either separator
 * (`sameHomeFolder`); a set Codex home variable must be spelled exactly as
 * the default, as before, since any set one is refused anyway.
 */
export function memoryImportHomesDiffer(
  env: Environment,
  windows: boolean,
  observedCodexHome: string | null,
): MemoryImportHomesDiffer | null {
  return asBefore((spelling) =>
    homesDiffer(env, windows, observedCodexHome, spelling),
  );
}

/**
 * The refusal as it was before CAN-9905's Windows fix, unless the homes now
 * match as folders. Only a home spelled another way is let through: any
 * import still refused keeps the reason, setting and path (so telemetry and
 * the automatic-import log) it had before.
 */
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
    // Node's platform home on Windows is USERPROFILE, the daemon's only home.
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
  // The default home as resolveCodexHomeWithoutSpawn writes it.
  const defaultCodexHome = path.join(home, '.codex');
  // A set, non-blank Codex home variable names another folder. Without
  // HOME, codexHomeFor reads the platform home, USERPROFILE on Windows.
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

/**
 * Why an import can't read the folders main would, or null when it can:
 * main's homes are the daemon's (`memoryImportHomesDiffer`), and neither tool
 * home is set at all, since the daemon refuses any set one, even the default
 * spelled out (`usesDefaultMemoryImportHomes`).
 */
export function memoryImportHomesRefusal(
  env: Environment,
  windows: boolean,
  observedCodexHome: string | null,
): MemoryImportHomesDiffer | null {
  return asBefore((spelling) => {
    const differs = homesDiffer(env, windows, observedCodexHome, spelling);
    if (differs !== null) return differs;
    // CLAUDE_CONFIG_DIR is unset here, so only a set Codex home is left.
    return usesDefaultMemoryImportHomes(env)
      ? null
      : {
          reason: 'codex_home_differs',
          setting: 'CODEX_HOME',
          value: env.CODEX_HOME,
        };
  });
}

/** What a person is told when an import can't read their tool homes. */
export const NON_DEFAULT_MEMORY_IMPORT_HOMES_MESSAGE =
  'Memory can only be imported from the default Claude Code and Codex folders (~/.claude and ~/.codex). Unset CLAUDE_CONFIG_DIR and CODEX_HOME, and on Windows make HOME match your user folder (USERPROFILE), then try again.';

/**
 * The digest an import checks before it reads anything: the sorted paths,
 * hashed alike by main's list and the daemon's list and import. On Windows
 * each path is normalized and case-folded first, so the same files listed
 * under another spelling of the same home (HOME or the Codex home in use,
 * against the daemon's USERPROFILE) hash alike.
 */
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
