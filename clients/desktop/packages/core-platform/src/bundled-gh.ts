import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type {
  GitHubCliStarOutcome,
  GitHubCliStatusRun,
  GitHubRepositoryTarget,
} from '@canopy/core-runtime/node/github';
import { hostOperatingSystem } from './host-platform';

const execFileAsync = promisify(execFile);

export interface BundledGhLocation {
  readonly isSea: boolean;
  readonly execPath: string;
  readonly argv1: string | undefined;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly pathExists?: (candidate: string) => boolean;
}

function bundledTarget(platform: NodeJS.Platform, arch: string): string | null {
  if (
    (platform === 'darwin' || platform === 'linux' || platform === 'win32') &&
    (arch === 'x64' || arch === 'arm64')
  )
    return `${platform}-${arch}`;
  return null;
}

function checkoutOfBuild(directory: string): string | null {
  const parent = dirname(directory);
  const name = basename(directory);
  return (name === 'core-daemon' && basename(parent) === 'dist') ||
    (name === 'e2e-core-daemon-build' && basename(parent) === '.cache')
    ? dirname(parent)
    : null;
}

function checkoutOfSource(directory: string): string | null {
  const app = dirname(directory);
  return basename(directory) === 'src' &&
    basename(app) === 'core-daemon' &&
    basename(dirname(app)) === 'apps'
    ? dirname(dirname(app))
    : null;
}

export function locateBundledGh(location: BundledGhLocation): string | null {
  return locateBundledExecutable('gh', location);
}

export function locateBundledExecutable(
  name: 'gh' | 'claude' | 'codex' | 'rg',
  location: BundledGhLocation,
): string | null {
  const target = bundledTarget(location.platform, location.arch);
  if (target === null) return null;
  const executable = location.platform === 'win32' ? `${name}.exe` : name;
  const pathExists = location.pathExists ?? existsSync;
  const staged = (checkout: string | null): string | null => {
    if (checkout === null) return null;
    const candidate = join(checkout, '.cache', 'bin', target, executable);
    return pathExists(candidate) ? candidate : null;
  };
  if (location.isSea) {
    const directory = dirname(location.execPath);
    const sibling = join(directory, executable);
    if (pathExists(sibling)) return sibling;
    return staged(checkoutOfBuild(directory)) ?? sibling;
  }
  if (!location.argv1 || !isAbsolute(location.argv1)) return null;
  return staged(checkoutOfSource(dirname(location.argv1)));
}

const GH_ENVIRONMENT_KEYS = [
  'HOME',
  'TMPDIR',
  'PATH',
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
  'XDG_RUNTIME_DIR',
  'SystemRoot',
  'WINDIR',
  'ComSpec',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'ProgramFiles',
  'ProgramFiles(x86)',
] as const;

export function ghChildEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of GH_ENVIRONMENT_KEYS) {
    const value = environment[key];
    if (value !== undefined && value !== '') env[key] = value;
  }
  return env;
}

const GH_NOT_AUTHENTICATED =
  /not logged in|gh auth login|authentication|HTTP 401/i;

function execFailureCode(err: unknown): unknown {
  return typeof err === 'object' && err !== null && 'code' in err
    ? err.code
    : undefined;
}

function execFailureStderr(err: unknown): string {
  if (typeof err !== 'object' || err === null)
    return typeof err === 'string' ? err : 'The GitHub CLI failed.';
  if ('stderr' in err && typeof err.stderr === 'string') {
    const stderr = err.stderr.trim();
    if (stderr !== '') return stderr;
  }
  return 'message' in err && typeof err.message === 'string'
    ? err.message
    : 'The GitHub CLI failed.';
}

export async function starGitHubRepositoryWithGh(
  { owner, repo }: GitHubRepositoryTarget,
  options: {
    readonly ghPath: string | null;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly signal: AbortSignal;
  },
): Promise<GitHubCliStarOutcome> {
  if (options.ghPath === null) return { kind: 'not-installed' };
  try {
    await execFileAsync(
      options.ghPath,
      [
        'api',
        '--hostname',
        'github.com',
        '--method',
        'PUT',
        `/user/starred/${owner}/${repo}`,
      ],
      {
        timeout: 10_000,
        signal: options.signal,
        cwd: tmpdir(),
        env: { ...options.env },
        windowsHide: hostOperatingSystem() === 'win32',
      },
    );
    return { kind: 'starred' };
  } catch (err: unknown) {
    if (execFailureCode(err) === 'ENOENT') return { kind: 'not-installed' };
    const detail = execFailureStderr(err);
    if (GH_NOT_AUTHENTICATED.test(detail)) return { kind: 'not-authenticated' };
    return { kind: 'failed', detail };
  }
}

export async function readGitHubCliStatusWithGh(options: {
  readonly ghPath: string | null;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signal: AbortSignal;
}): Promise<GitHubCliStatusRun> {
  options.signal.throwIfAborted();
  if (options.ghPath === null) return { kind: 'not-installed' };
  try {
    const { stdout } = await execFileAsync(
      options.ghPath,
      ['auth', 'status', '--json', 'hosts'],
      {
        timeout: 10_000,
        signal: options.signal,
        cwd: tmpdir(),
        env: { ...options.env },
        windowsHide: hostOperatingSystem() === 'win32',
      },
    );
    return { kind: 'output', stdout };
  } catch (err: unknown) {
    options.signal.throwIfAborted();
    if (execFailureCode(err) === 'ENOENT') return { kind: 'not-installed' };
    return { kind: 'failed' };
  }
}
