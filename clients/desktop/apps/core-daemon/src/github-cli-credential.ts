import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { isSea } from 'node:sea';
import {
  ghChildEnvironment,
  locateBundledGh,
} from '@canopy/core-platform/bundled-gh';
import type {
  GitHubCredentialLeasePort,
  GitHubCredentialResolution,
  GitHubCredentialSource,
} from '@canopy/core-runtime/node/git';
import { createGitHubCredentialLeasePort } from '@canopy/core-runtime/node/git/github-credential-lease';

/*
 * CAN-9912 (Executive Ruling 11:17Z Dec 13): the GitHub CLI's own sign-in as
 * the daemon's fallback for pull request reads, for users signed in to GitHub
 * only through `gh`. The vault PAT always comes first; this source is asked
 * only for a `github-api` read the launching desktop's proven peer started,
 * and only while the desktop holds no PAT at all, which is when Electron main
 * itself reads GitHub as `gh` (github-auth.ts resolveGitHubCredential).
 *
 * Nothing runs `gh` while the vault is not unlocked and available: a locked,
 * unprobed or failing vault fails closed, whatever the PAT family holds.
 *
 * The token is read with `gh auth token`, never through a shell, under a short
 * timeout, and held only as bytes: a lease gets its own copy (zeroed by the
 * lease port), and the cached copy is zeroed when it expires or the daemon
 * stops. No error, refusal, log line or response carries the token, `gh`'s
 * output or its stderr: every outcome is one of the lease port's fixed
 * reasons.
 */

/** One `gh auth token` run, as `gh` ended it. Never throws. */
export type GitHubCliTokenRun = () => Promise<
  | { readonly kind: 'token'; readonly material: Uint8Array }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unavailable' }
>;

/** A run longer than this is killed and refused. */
export const GH_AUTH_TOKEN_TIMEOUT_MS = 5_000;
/** How long a token `gh` gave is reused before `gh` is asked again. */
const TOKEN_TTL_MS = 60_000;
/** How long a refused run is reused, so a signed-out CLI is not run per read. */
const REFUSAL_TTL_MS = 15_000;
const MAX_TOKEN_BYTES = 512;
const MAX_OUTPUT_BYTES = 4096;

/** GitHub token shapes (classic, fine-grained, OAuth): `[A-Za-z0-9_.-]`. */
function isTokenByte(byte: number): boolean {
  return (
    (byte >= 0x30 && byte <= 0x39) ||
    (byte >= 0x41 && byte <= 0x5a) ||
    (byte >= 0x61 && byte <= 0x7a) ||
    byte === 0x5f ||
    byte === 0x2e ||
    byte === 0x2d
  );
}

function isAsciiSpace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

/**
 * The token in `gh auth token`'s stdout, as a fresh copy, or `null` when the
 * output is not one token. Zeroes `stdout`.
 */
export function ghTokenMaterial(stdout: Uint8Array): Uint8Array | null {
  try {
    let start = 0;
    let end = stdout.length;
    while (start < end && isAsciiSpace(stdout[start] ?? 0)) start += 1;
    while (end > start && isAsciiSpace(stdout[end - 1] ?? 0)) end -= 1;
    const material = Uint8Array.from(stdout.subarray(start, end));
    // Checked over the bytes: no string copy of the token is made.
    const valid =
      material.length > 0 &&
      material.length <= MAX_TOKEN_BYTES &&
      material.every(isTokenByte);
    if (valid) return material;
    material.fill(0);
    return null;
  } finally {
    stdout.fill(0);
  }
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined;
}

function wasKilled(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (('killed' in error && error.killed === true) ||
      ('signal' in error &&
        typeof error.signal === 'string' &&
        error.signal !== ''))
  );
}

/**
 * Runs the bundled `gh auth token --hostname github.com` once: `execFile`, no
 * shell (on Windows too, where `ghPath` is `gh.exe`), from the temp directory
 * so no checkout's config applies, with only the launch allowlist's
 * environment (`ghChildEnvironment`: no GH_TOKEN, GH_HOST or GH_CONFIG_DIR),
 * bounded in time and output. A missing CLI or a signed-out one is `absent`;
 * a timeout or any other failure is `unavailable`.
 */
export function createGitHubCliTokenRun(options: {
  /** `locateBundledGh`'s answer; `null` is a missing CLI. */
  readonly ghPath: () => string | null;
  readonly env: Readonly<Record<string, string>>;
  readonly platform: NodeJS.Platform;
  readonly timeoutMs?: number;
  /** Test seam; defaults to `child_process.execFile`. */
  readonly execFile?: typeof execFile;
}): GitHubCliTokenRun {
  const run = options.execFile ?? execFile;
  return () =>
    new Promise((resolve) => {
      let ghPath: string | null;
      try {
        ghPath = options.ghPath();
      } catch {
        resolve({ kind: 'unavailable' });
        return;
      }
      if (ghPath === null) {
        resolve({ kind: 'absent' });
        return;
      }
      try {
        run(
          ghPath,
          ['auth', 'token', '--hostname', 'github.com'],
          {
            encoding: 'buffer',
            shell: false,
            cwd: tmpdir(),
            env: { ...options.env },
            timeout: options.timeoutMs ?? GH_AUTH_TOKEN_TIMEOUT_MS,
            killSignal: 'SIGKILL',
            maxBuffer: MAX_OUTPUT_BYTES,
            windowsHide: options.platform === 'win32',
          },
          (error, stdout, stderr) => {
            // Neither stream is kept, logged or returned.
            if (stderr instanceof Uint8Array) stderr.fill(0);
            if (error) {
              if (stdout instanceof Uint8Array) stdout.fill(0);
              const code = errorCode(error);
              resolve(
                code === 'ENOENT' ||
                  (typeof code === 'number' && !wasKilled(error))
                  ? { kind: 'absent' }
                  : { kind: 'unavailable' },
              );
              return;
            }
            const material =
              stdout instanceof Uint8Array ? ghTokenMaterial(stdout) : null;
            resolve(
              material ? { kind: 'token', material } : { kind: 'unavailable' },
            );
          },
        );
      } catch {
        resolve({ kind: 'unavailable' });
      }
    });
}

/**
 * The `gh` sign-in as a `GitHubCredentialSource` for `github-api` reads only.
 * It refuses `locked` or `unavailable` unless the vault is unlocked and
 * available, answers `absent` while the desktop holds a PAT
 * (`legacyGeneration` is not `null`: Electron main reads as the PAT then, and
 * so must the daemon), and `unavailable` when that cannot be read. Every
 * admission checks all of them again.
 */
export function createGitHubCliCredentialSource(options: {
  readonly run: GitHubCliTokenRun;
  /** The desktop PAT's generation; `null` when the desktop holds no PAT. */
  readonly legacyGeneration: () => Promise<string | null>;
  /**
   * The vault's key protection state (`available`, `locked`, `unknown`, ...),
   * read from the opened vault. Only `available` lets `gh` run or a token be
   * used; a throw is `unavailable`.
   */
  readonly vaultProtection: () => Promise<string>;
  /** The daemon's lifetime: once aborted, nothing is read or admitted. */
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}): GitHubCredentialSource {
  const now = options.now ?? ((): number => performance.now());
  let cached:
    | {
        readonly material: Uint8Array | null;
        readonly expiresAt: number;
        readonly timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  let running: Promise<'token' | 'absent' | 'unavailable'> | undefined;
  const forget = (): void => {
    if (!cached) return;
    clearTimeout(cached.timer);
    cached.material?.fill(0);
    cached = undefined;
  };
  options.signal?.addEventListener('abort', forget, { once: true });
  const remember = (material: Uint8Array | null, ttl: number): void => {
    forget();
    const timer = setTimeout(forget, ttl);
    timer.unref?.();
    cached = { material, expiresAt: now() + ttl, timer };
  };
  /** One run at a time; concurrent reads share it. */
  const refresh = (): Promise<'token' | 'absent' | 'unavailable'> => {
    running ??= options
      .run()
      .then((outcome) => {
        if (options.signal?.aborted) {
          if (outcome.kind === 'token') outcome.material.fill(0);
          return 'unavailable' as const;
        }
        if (outcome.kind === 'token') {
          remember(outcome.material, TOKEN_TTL_MS);
          return 'token' as const;
        }
        // A timeout is not remembered; a missing or signed-out CLI is.
        if (outcome.kind === 'absent') remember(null, REFUSAL_TTL_MS);
        return outcome.kind;
      })
      .catch(() => 'unavailable' as const)
      .finally(() => {
        running = undefined;
      });
    return running;
  };
  /** Why the vault refuses `gh` now, or `null` when it is unlocked. */
  const vaultRefusal = async (): Promise<'locked' | 'unavailable' | null> => {
    let state: string;
    try {
      state = await options.vaultProtection();
    } catch {
      return 'unavailable';
    }
    if (state === 'available') return null;
    return state === 'locked' ? 'locked' : 'unavailable';
  };
  /** Whether the desktop holds no PAT now; `null` when that is unknown. */
  const withoutDesktopPat = async (): Promise<boolean | null> => {
    try {
      return (await options.legacyGeneration()) === null;
    } catch {
      return null;
    }
  };
  return {
    async resolve(purpose): Promise<GitHubCredentialResolution> {
      if (purpose !== 'github-api')
        return { kind: 'blocked', reason: 'denied' };
      if (options.signal?.aborted)
        return { kind: 'blocked', reason: 'unavailable' };
      // A locked vault fails closed: `gh` never runs, no cached token is used.
      const vault = await vaultRefusal();
      if (vault !== null) return { kind: 'blocked', reason: vault };
      const unbound = await withoutDesktopPat();
      if (unbound === null) return { kind: 'blocked', reason: 'unavailable' };
      if (!unbound) return { kind: 'absent', reason: 'absent' };
      // The daemon may have begun stopping during the lookup: run nothing.
      if (options.signal?.aborted)
        return { kind: 'blocked', reason: 'unavailable' };
      if (!cached || cached.expiresAt <= now()) {
        const outcome = await refresh();
        if (outcome === 'unavailable')
          return { kind: 'blocked', reason: 'unavailable' };
      }
      const held = cached?.material;
      if (!held || options.signal?.aborted)
        return held === null
          ? { kind: 'absent', reason: 'absent' }
          : { kind: 'blocked', reason: 'unavailable' };
      return {
        kind: 'available',
        material: Uint8Array.from(held),
        admit: async (use) => {
          if (options.signal?.aborted)
            return { kind: 'refused', reason: 'unavailable' };
          const vault = await vaultRefusal();
          if (vault !== null) return { kind: 'refused', reason: vault };
          const still = await withoutDesktopPat();
          if (still === null) return { kind: 'refused', reason: 'unavailable' };
          // A PAT saved since: the PAT answers from now on, never `gh`.
          if (!still) return { kind: 'refused', reason: 'stale' };
          return { kind: 'admitted', value: use() };
        },
      };
    },
  };
}

/** The only operations whose dispatch the `gh` sign-in may serve. */
export const GITHUB_CLI_READ_OPERATIONS: ReadonlySet<string> = new Set([
  'core.pullRequest.get',
  'core.pullRequest.list',
  'core.pullRequest.mergeQueue.get',
]);

/**
 * The pull request reads' lease port (CAN-9912). An audience without
 * `githubCliFallback` gets the vault PAT's leases only. A marked audience
 * (one of the three reads the launching desktop's proven peer started with no
 * desktop PAT) is served by the `gh` sign-in only, so the broker quota scope
 * it was dispatched under is always the credential's own: the vault is still
 * asked first, and any credential it has (a PAT saved since the dispatch
 * started) refuses `stale` rather than being sent under `gh`'s scope; a
 * locked, damaged or unconfirmed vault refuses as it is. Writes, Git and
 * every other purpose or operation never reach `gh`.
 */
export function createGitHubCliFallbackLeasePort(options: {
  readonly primary: GitHubCredentialLeasePort;
  readonly fallback: GitHubCredentialLeasePort;
}): GitHubCredentialLeasePort {
  return {
    async mint(request) {
      if (request.audience.githubCliFallback !== true)
        return options.primary.mint(request);
      if (
        request.purpose !== 'github-api' ||
        !GITHUB_CLI_READ_OPERATIONS.has(request.audience.operation)
      )
        return { kind: 'refused', reason: 'purpose' };
      const first = await options.primary.mint(request);
      if (first.kind === 'minted') {
        first.lease.revoke();
        return { kind: 'refused', reason: 'stale' };
      }
      if (first.reason !== 'absent') return first;
      return options.fallback.mint(request);
    },
  };
}

/**
 * The daemon's `gh` sign-in leases (CAN-9912): the bundled `gh` (`gh.exe` on
 * Windows) located once, run under the launch allowlist's environment only,
 * revoked with the daemon's lifetime.
 */
export function createDaemonGitHubCliLeases(options: {
  /** The daemon's environment snapshot; `gh` gets only allowlisted keys. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly legacyGeneration: () => Promise<string | null>;
  /** See {@link createGitHubCliCredentialSource}'s `vaultProtection`. */
  readonly vaultProtection: () => Promise<string>;
  readonly signal?: AbortSignal;
}): GitHubCredentialLeasePort {
  let located: { readonly path: string | null } | undefined;
  const source = createGitHubCliCredentialSource({
    run: createGitHubCliTokenRun({
      ghPath: () =>
        (located ??= {
          path: locateBundledGh({
            isSea: isSea(),
            execPath: process.execPath,
            argv1: process.argv[1],
            platform: process.platform,
            arch: process.arch,
          }),
        }).path,
      env: ghChildEnvironment(options.environment),
      platform: process.platform,
    }),
    legacyGeneration: options.legacyGeneration,
    vaultProtection: options.vaultProtection,
    ...(options.signal && { signal: options.signal }),
  });
  return createGitHubCredentialLeasePort({
    source,
    ...(options.signal && { signal: options.signal }),
  });
}
