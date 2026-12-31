import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { getEnhancedEnv } from '@canopy/execution-engine/pipelines/config-paths';
import { getResolvedGitExecutableForSpawn } from '../lib/git-executable';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

const UNTRUSTED_REPOSITORY_ARGS = [
  '--no-pager',
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.untrackedCache=false',
  '-c',
  `core.hooksPath=${os.devNull}`,
] as const;

const runGit = async (
  cwd: string,
  args: readonly string[],
): Promise<string> => {
  const { stdout } = await execFileAsync(
    await getResolvedGitExecutableForSpawn(),
    [...UNTRUSTED_REPOSITORY_ARGS, ...args],
    {
      cwd,
      env: {
        ...getEnhancedEnv({ includeCanopySecrets: false, environment: false }),
        LC_ALL: 'C',
        GIT_TERMINAL_PROMPT: '0',
      },
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      encoding: 'utf8',
    },
  );
  return stdout;
};

const succeeds = (pending: Promise<unknown>): Promise<boolean> =>
  pending.then(
    () => true,
    () => false,
  );

async function listIgnored(dir: string): Promise<readonly string[] | null> {
  let listed: string;
  try {
    listed = await runGit(dir, [
      'ls-files',
      '-z',
      '--others',
      '--ignored',
      '--exclude-standard',
      '--directory',
    ]);
  } catch {
    return null;
  }
  return listed
    .split('\0')
    .map((entry) => entry.replace(/\/$/, ''))
    .filter((entry) => entry !== '')
    .map((entry) => path.resolve(dir, entry));
}

function holdsRepository(dir: string): boolean {
  try {
    fs.lstatSync(path.join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

export interface GitIgnoredAnswer {
  isIgnored: (absolutePath: string) => boolean;
  checked: boolean;
}

export async function gitIgnoredPredicate(
  root: string,
): Promise<GitIgnoredAnswer> {
  const base = path.resolve(root);
  const canonicalBase = canonicalPath(base);
  const inside = (candidate: string): boolean => {
    const relative = path.relative(canonicalBase, candidate);
    return (
      relative !== '' &&
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };
  const outer = (await succeeds(
    runGit(base, ['check-ignore', '-q', '--', base]),
  ))
    ? []
    : await listIgnored(base);
  const ignored = new Set<string>();
  const ignoredFiles = new Set<string>();
  const add = (absolute: string): void => {
    ignored.add(canonicalPath(absolute));
    const id = fileIdentity(absolute);
    if (id !== null) ignoredFiles.add(id);
  };
  for (const absolute of outer ?? []) add(absolute);
  const isIgnored = (absolutePath: string): boolean => {
    for (
      let current = canonicalPath(absolutePath);
      inside(current);
      current = path.dirname(current)
    ) {
      if (ignored.has(current)) return true;
      const id = ignoredFiles.size === 0 ? null : fileIdentity(current);
      if (id !== null && ignoredFiles.has(id)) return true;
    }
    return false;
  };
  const pending: string[] = [base];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === '.git') continue;
      const child = path.join(dir, entry.name);
      if (isIgnored(child)) continue;
      if (holdsRepository(child)) {
        const nested = await listIgnored(child);
        if (nested === null) {
          add(child);
          continue;
        }
        for (const absolute of nested) add(absolute);
      }
      pending.push(child);
    }
  }
  return { isIgnored, checked: outer !== null };
}

function canonicalPath(absolutePath: string): string {
  const resolved = path.resolve(absolutePath);
  const rest: string[] = [];
  for (let current = resolved; ; current = path.dirname(current)) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      rest.push(path.basename(current));
    }
  }
}

function fileIdentity(absolutePath: string): string | null {
  try {
    const stat = fs.lstatSync(absolutePath, { bigint: true });
    return `${String(stat.dev)}:${String(stat.ino)}`;
  } catch {
    return null;
  }
}
