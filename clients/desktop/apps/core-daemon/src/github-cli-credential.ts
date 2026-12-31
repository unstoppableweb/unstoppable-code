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

export type GitHubCliTokenRun = () => Promise<
  | { readonly kind: 'token'; readonly material: Uint8Array }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unavailable' }
>;

export const GH_AUTH_TOKEN_TIMEOUT_MS = 5_000;
const TOKEN_TTL_MS = 60_000;
const REFUSAL_TTL_MS = 15_000;
const MAX_TOKEN_BYTES = 512;
const MAX_OUTPUT_BYTES = 4096;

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

export function ghTokenMaterial(stdout: Uint8Array): Uint8Array | null {
  try {
    let start = 0;
    let end = stdout.length;
    while (start < end && isAsciiSpace(stdout[start] ?? 0)) start += 1;
    while (end > start && isAsciiSpace(stdout[end - 1] ?? 0)) end -= 1;
    const material = Uint8Array.from(stdout.subarray(start, end));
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

export function createGitHubCliTokenRun(options: {
  readonly ghPath: () => string | null;
  readonly env: Readonly<Record<string, string>>;
  readonly platform: NodeJS.Platform;
  readonly timeoutMs?: number;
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

export function createGitHubCliCredentialSource(options: {
  readonly run: GitHubCliTokenRun;
  readonly legacyGeneration: () => Promise<string | null>;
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
        if (outcome.kind === 'absent') remember(null, REFUSAL_TTL_MS);
        return outcome.kind;
      })
      .catch(() => 'unavailable' as const)
      .finally(() => {
        running = undefined;
      });
    return running;
  };
  const withoutDesktopPat = async (): Promise<boolean | null> => {
    try {
      return (await options.legacyGeneration()) === null;
    } catch {
      return null;
    }
  };
  return {
    async resolve(purpose): Promise<GitHubCredentialResolution> {
      if (purpose !== 'github-api' && purpose !== 'github-api-write')
        return { kind: 'blocked', reason: 'denied' };
      if (options.signal?.aborted)
        return { kind: 'blocked', reason: 'unavailable' };
      const unbound = await withoutDesktopPat();
      if (unbound === null) return { kind: 'blocked', reason: 'unavailable' };
      if (!unbound) return { kind: 'absent', reason: 'absent' };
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
          const still = await withoutDesktopPat();
          if (still === null) return { kind: 'refused', reason: 'unavailable' };
          if (!still) return { kind: 'refused', reason: 'stale' };
          return { kind: 'admitted', value: use() };
        },
      };
    },
  };
}

const PAT_UNAVAILABLE: ReadonlySet<string> = new Set([
  'absent',
  'locked',
  'unavailable',
  'key_missing',
  'unconfirmed',
  'source_failed',
]);

export function createGitHubCliFallbackLeasePort(options: {
  readonly primary: GitHubCredentialLeasePort;
  readonly fallback: GitHubCredentialLeasePort;
}): GitHubCredentialLeasePort {
  return {
    async mint(request) {
      if (request.audience.githubCliFallback !== true)
        return options.primary.mint(request);
      if (
        request.purpose !== 'github-api' &&
        request.purpose !== 'github-api-write'
      )
        return { kind: 'refused', reason: 'purpose' };
      const first = await options.primary.mint(request);
      if (first.kind === 'minted') {
        first.lease.revoke();
        return { kind: 'refused', reason: 'stale' };
      }
      if (!PAT_UNAVAILABLE.has(first.reason)) return first;
      const second = await options.fallback.mint(request);
      if (second.kind === 'minted' || first.reason === 'absent') return second;
      return first;
    },
  };
}

export function createDaemonGitHubCliLeases(options: {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly legacyGeneration: () => Promise<string | null>;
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
    ...(options.signal && { signal: options.signal }),
  });
  return createGitHubCredentialLeasePort({
    source,
    ...(options.signal && { signal: options.signal }),
  });
}
