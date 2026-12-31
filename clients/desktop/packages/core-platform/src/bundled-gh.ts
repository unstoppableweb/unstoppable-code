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

/*
 * The bundled GitHub CLI for hosts that cannot use the execution engine's
 * resolver (the core daemon), and the one `gh api` star request every host
 * runs. The star runs as `gh`'s own github.com account and reads no Canopy
 * credential.
 */

const execFileAsync = promisify(execFile);

/** Where the daemon runs from, as `node:sea` and `process` report it. */
export interface BundledGhLocation {
  readonly isSea: boolean;
  readonly execPath: string;
  readonly argv1: string | undefined;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  /** Test seam; defaults to `existsSync`. */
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

/**
 * The checkout a daemon built from it runs in: `<checkout>/dist/core-daemon`
 * (the app's unpackaged launch) or `<checkout>/.cache/e2e-core-daemon-build`
 * (E2E). Any other folder, such as a packaged bundle's `bin/`, is none.
 */
function checkoutOfBuild(directory: string): string | null {
  const parent = dirname(directory);
  const name = basename(directory);
  return (name === 'core-daemon' && basename(parent) === 'dist') ||
    (name === 'e2e-core-daemon-build' && basename(parent) === '.cache')
    ? dirname(parent)
    : null;
}

/** The checkout a source run's entry script (`apps/core-daemon/src`) is in. */
function checkoutOfSource(directory: string): string | null {
  const app = dirname(directory);
  return basename(directory) === 'src' &&
    basename(app) === 'core-daemon' &&
    basename(dirname(app)) === 'apps'
    ? dirname(dirname(app))
    : null;
}

/**
 * The bundled `gh`, or `null` when none is found or the host is unsupported.
 * A packaged daemon is staged in the bundle's `bin/` next to `gh`, and that is
 * the only place it looks. A daemon built into a checkout's `dist/core-daemon`
 * or E2E build folder, and a source run, look in that checkout's
 * `.cache/bin/<target>/`, where the app's own resolver finds `gh`, and in no
 * other folder. No environment override: `gh` is always the bundled one.
 */
export function locateBundledGh(location: BundledGhLocation): string | null {
  return locateBundledExecutable('gh', location);
}

/**
 * A bundled executable, found exactly as {@link locateBundledGh} finds `gh`
 * (CAN-9911: also the provider CLIs `claude` and `codex`).
 */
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

/** The only variables `gh` gets: the daemon's own launch allowlist. */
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

/**
 * The environment `gh` runs under: only the launch allowlist's keys from
 * `environment`, so a daemon started directly with a full shell still passes
 * no token (`GH_TOKEN`, `GITHUB_TOKEN`), config dir (`GH_CONFIG_DIR`), proxy
 * or Canopy variable. `gh` uses its stored login in its default config dir.
 */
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

// Duck-typed, not `instanceof Error`: a child process error may come from
// another realm (a test VM context), where the class check fails.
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

/**
 * Stars `owner/repo` on github.com with `gh`'s own account. One exec: its
 * exit status and stderr classify a missing or signed-out CLI. `--hostname`
 * and a non-repository cwd keep a `GH_HOST` or a checkout's remote from
 * redirecting the request. A `null` path is a missing CLI. Never throws.
 */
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

/**
 * Runs `gh auth status --json hosts` once, as Electron main's status check
 * did: 10 s, no shell, a non-repository cwd. A `null` path or ENOENT is a
 * missing CLI; any other failure, a timeout included, is `failed`. `signal`
 * stops `gh` and rejects with its reason, so an ended call is never read as
 * an observation. The caller decides the environment.
 */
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
