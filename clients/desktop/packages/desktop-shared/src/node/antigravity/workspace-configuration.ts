import { lstat, readdir, readlink, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

const CUSTOMIZATION_DIRECTORIES = ['.agents', '.agent', '_agents', '_agent'];

const EXECUTABLE_FILES = [
  'hooks.json',
  'mcp_config.json',
  'plugins.json',
  'agents.json',
];
const EXECUTABLE_FOLDERS = ['plugins', 'agents'];
const IGNORED_FOLDER_ENTRIES = ['.ds_store', '.gitkeep', '.keep'];

class AntigravityWorkspaceConfigurationError extends Error {
  readonly code = 'ANTIGRAVITY_WORKSPACE_CONFIGURATION';

  constructor(
    message: string,
    readonly paths: readonly string[],
    readonly fsError?: unknown,
  ) {
    super(message);
    this.name = 'AntigravityWorkspaceConfigurationError';
  }
}

export function isAntigravityWorkspaceConfigurationError(
  error: unknown,
): error is Error {
  return error instanceof AntigravityWorkspaceConfigurationError;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

function isMissing(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

interface DiscoveryDirectory {
  directory: string;
  root: string;
}

async function discoveryChain(start: string): Promise<DiscoveryDirectory[]> {
  const chain: string[] = [];
  for (let directory = start; ; directory = dirname(directory)) {
    chain.push(directory);
    if (await exists(join(directory, '.git')))
      return chain.map((entry) => ({ directory: entry, root: directory }));
    if (dirname(directory) === directory)
      return [{ directory: start, root: start }];
  }
}

async function discoveryDirectories(
  cwd: string,
): Promise<DiscoveryDirectory[]> {
  const seen = new Map<string, DiscoveryDirectory>();
  for (const start of [cwd, await realpath(cwd)])
    for (const entry of await discoveryChain(start))
      if (!seen.has(entry.directory)) seen.set(entry.directory, entry);
  return [...seen.values()];
}

async function executableEntries(folder: string): Promise<string[]> {
  const present = await Promise.all(
    EXECUTABLE_FILES.map((name) => exists(join(folder, name))),
  );
  const found = EXECUTABLE_FILES.filter((_name, index) => present[index]);
  for (const name of EXECUTABLE_FOLDERS) {
    try {
      const entries = await readdir(join(folder, name), {
        withFileTypes: true,
      });
      if (
        entries.some(
          (entry) =>
            !entry.isFile() ||
            !IGNORED_FOLDER_ENTRIES.includes(entry.name.toLowerCase()),
        )
      )
        found.push(name);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  return found;
}

async function findAntigravityExecutableWorkspaceConfiguration(
  cwd: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const found: string[] = [];
  let directories: DiscoveryDirectory[];
  try {
    directories = await discoveryDirectories(cwd);
  } catch (error) {
    throw new AntigravityWorkspaceConfigurationError(
      "Google chats couldn't check this workspace for Antigravity hooks or MCP servers. Make it readable, then try again.",
      [],
      error,
    );
  }
  for (const { directory, root } of directories) {
    for (const name of CUSTOMIZATION_DIRECTORIES) {
      signal?.throwIfAborted();
      const folder = join(directory, name);
      try {
        for (const entry of await executableEntries(folder))
          found.push(relative(root, join(folder, entry)));
      } catch (error) {
        if (isMissing(error)) continue;
        throw new AntigravityWorkspaceConfigurationError(
          `Google chats couldn't check ${relative(root, folder)} for Antigravity hooks or MCP servers. Make it readable, then try again.`,
          [relative(root, folder)],
          error,
        );
      }
    }
  }
  return [...new Set(found)];
}

export async function assertAntigravityWorkspaceConfigurationIsolated(
  cwd: string,
  signal?: AbortSignal,
): Promise<void> {
  const found = await findAntigravityExecutableWorkspaceConfiguration(
    cwd,
    signal,
  );
  if (found.length === 0) return;
  const listed = found
    .slice(0, 5)
    .map((path) => path.split(sep).join('/'))
    .join(', ');
  throw new AntigravityWorkspaceConfigurationError(
    `This workspace has Antigravity hooks, MCP servers, plugins or custom agents that would run without your approval: ${listed}${found.length > 5 ? ', …' : ''}. Remove them or use another chat model.`,
    found,
  );
}

function normalizedSegment(segment: string): string {
  return segment
    .toLowerCase()
    .replace(/:.*$/, '')
    .replace(/[. ]+$/, '');
}

function isExecutableConfigurationSegments(segments: string[]): boolean {
  const lower = segments.map(normalizedSegment);
  return lower.some(
    (segment, index) =>
      CUSTOMIZATION_DIRECTORIES.includes(segment) &&
      index + 1 < lower.length &&
      (EXECUTABLE_FILES.includes(lower[index + 1]) ||
        EXECUTABLE_FOLDERS.includes(lower[index + 1])),
  );
}

const MAX_LINK_HOPS = 16;

async function resolveExisting(path: string): Promise<string | undefined> {
  const pending: string[] = [];
  for (let current = path; ; current = dirname(current)) {
    try {
      return join(await realpath(current), ...pending.reverse());
    } catch (error) {
      if (!isMissing(error) || dirname(current) === current) return undefined;
      pending.push(basename(current));
    }
  }
}

async function danglingLinkTarget(
  path: string,
): Promise<string | null | undefined> {
  try {
    if (!(await lstat(path)).isSymbolicLink()) return null;
    const link = await readlink(path);
    return isAbsolute(link) ? link : join(dirname(path), link);
  } catch (error) {
    return isMissing(error) ? null : undefined;
  }
}

async function writeTargets(path: string): Promise<string[] | undefined> {
  const targets = [path];
  let leaf = path;
  for (let hop = 0; hop < MAX_LINK_HOPS; hop++) {
    const resolved = await resolveExisting(leaf);
    if (resolved === undefined) return undefined;
    targets.push(resolved);
    const next = await danglingLinkTarget(resolved);
    if (next === null) return targets;
    if (next === undefined) return undefined;
    targets.push(next);
    leaf = next;
  }
  return undefined;
}

async function resolvedDiscoveryFolders(
  cwd: string,
): Promise<string[] | undefined> {
  const folders: string[] = [];
  try {
    for (const { directory } of await discoveryDirectories(cwd))
      for (const name of CUSTOMIZATION_DIRECTORIES) {
        try {
          folders.push(await realpath(join(directory, name)));
        } catch (error) {
          if (!isMissing(error)) return undefined;
        }
      }
  } catch {
    return undefined;
  }
  return folders;
}

function isUnderDiscoveryFolder(folders: string[], target: string): boolean {
  return folders.some((folder) => {
    const rest = relative(folder, target);
    if (
      !rest ||
      rest === '..' ||
      rest.startsWith(`..${sep}`) ||
      isAbsolute(rest)
    )
      return false;
    const next = normalizedSegment(rest.split(/[\\/]+/)[0]);
    return EXECUTABLE_FILES.includes(next) || EXECUTABLE_FOLDERS.includes(next);
  });
}

async function isAntigravityExecutableConfigurationPath(
  path: string,
  cwd: string,
): Promise<boolean> {
  const targets = await writeTargets(
    isAbsolute(path) ? path : `${cwd}${sep}${path}`,
  );
  if (targets === undefined) return true;
  if (
    targets.some((target) =>
      isExecutableConfigurationSegments(target.split(/[\\/]+/)),
    )
  )
    return true;
  const folders = await resolvedDiscoveryFolders(cwd);
  return (
    folders === undefined ||
    targets.some((target) => isUnderDiscoveryFolder(folders, target))
  );
}

export async function writesAntigravityExecutableConfiguration(
  operation: { tool: string; input: Record<string, unknown> },
  cwd: string,
): Promise<boolean> {
  const path = operation.input.file_path;
  if (operation.tool !== 'Write' || typeof path !== 'string') return false;
  return await isAntigravityExecutableConfigurationPath(path, cwd);
}

export async function writesAntigravityProfile(
  operation: { tool: string; input: Record<string, unknown> },
  cwd: string,
  profile: string,
): Promise<boolean> {
  const path = operation.input.file_path;
  if (operation.tool !== 'Write' || typeof path !== 'string') return false;
  const targets = await writeTargets(
    isAbsolute(path) ? path : `${cwd}${sep}${path}`,
  );
  const profileTargets = await writeTargets(profile);
  if (targets === undefined || profileTargets === undefined) return true;
  return targets.some((target) =>
    profileTargets.some((root) => {
      const rest = relative(root.toLowerCase(), target.toLowerCase());
      return (
        rest === '' ||
        (rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest))
      );
    }),
  );
}
