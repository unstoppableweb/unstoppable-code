import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  ensurePrivateLockDirectory,
  withOwnerLockFile,
} from './owner-lock-file';

/*
 * CAN-9911 T06 (D3): the cross-process marketplace mutation lock. Every
 * daemon marketplace mutation and every remaining Electron main marketplace
 * mutation holds it, so provider effects (known_marketplaces.json, Codex
 * registrations) never interleave between the two processes. The lock files
 * are the ones Electron main's refresh lock has always used: one per
 * canonical provider state root, under `<data>/locks/marketplace-refresh`.
 *
 * The lock does not order catalog publication: the T03 store's token fence
 * does. A publisher refused as stale re-reads and rebuilds instead.
 */

export interface MarketplaceMutationLock {
  /** Runs `operation` holding the lock; re-entrant within one held scope. */
  run<T>(operation: () => Promise<T>): Promise<T>;
}

export interface MarketplaceMutationLockOptions {
  /** The data root whose `locks/marketplace-refresh` folder holds the lock files. */
  readonly dataRoot: string;
  /** Canonical provider state roots; defaults to Claude's and Codex's from the environment. */
  readonly providerStateRoots?: () => Promise<readonly string[]>;
  readonly maxWaitMs?: number;
  readonly pollMs?: number;
  /** Appended to each identity before hashing; Electron main's tests scope by PID. */
  readonly identityScope?: string;
}

export const MARKETPLACE_LOCK_TIMEOUT_MESSAGE =
  'Timed out waiting for the provider marketplace refresh lock.';
const LOCK_MAX_WAIT_MS = 10 * 60 * 1000;

function errorCode(error: unknown): string | undefined {
  const code: unknown = Reflect.get(Object(error), 'code');
  return typeof code === 'string' ? code : undefined;
}

async function canonicalizeProviderRoot(root: string): Promise<string> {
  const suffix: string[] = [];
  let existingAncestor = path.resolve(root);
  while (true) {
    try {
      return path.join(await realpath(existingAncestor), ...suffix.reverse());
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      const parent = path.dirname(existingAncestor);
      if (parent === existingAncestor) return path.resolve(root);
      suffix.push(path.basename(existingAncestor));
      existingAncestor = parent;
    }
  }
}

/** Claude's and Codex's state roots, canonical, deduplicated and sorted. */
export async function defaultProviderStateRoots(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  const claudeConfigDir =
    env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude');
  const codexHome = env.CODEX_HOME?.trim() || path.join(home, '.codex');
  const roots = await Promise.all(
    [claudeConfigDir, codexHome].map(canonicalizeProviderRoot),
  );
  return Array.from(
    new Set(
      roots.map((root) => (platform === 'win32' ? root.toLowerCase() : root)),
    ),
  ).sort();
}

/** The lock file for one provider root; the name Electron main has always used. */
export function marketplaceLockPath(
  lockRoot: string,
  providerRoot: string,
  identityScope = '',
): string {
  const identityHash = createHash('sha256')
    .update(`${providerRoot}${identityScope}`)
    .digest('hex')
    .slice(0, 24);
  return path.join(lockRoot, `provider-${identityHash}.lock`);
}

/** The lock paths this async scope holds, while it holds them. */
interface HeldScope {
  active: boolean;
  readonly paths: ReadonlySet<string>;
}
const held = new AsyncLocalStorage<HeldScope | undefined>();

export function createMarketplaceMutationLock(
  options: MarketplaceMutationLockOptions,
): MarketplaceMutationLock {
  const lockRoot = path.join(options.dataRoot, 'locks', 'marketplace-refresh');
  const providerStateRoots =
    options.providerStateRoots ??
    ((): Promise<string[]> => defaultProviderStateRoots());
  return {
    run: async <T>(operation: () => Promise<T>): Promise<T> => {
      // Acquired in sorted root order in every process, so two holders never
      // wait on each other's second lock.
      const lockPaths = [...(await providerStateRoots())]
        .sort()
        .map((root) =>
          marketplaceLockPath(lockRoot, root, options.identityScope),
        );
      const scope = held.getStore();
      // Re-entrant only while the enclosing hold is still live: detached work
      // that outlives it must take the lock itself.
      if (scope?.active && lockPaths.every((lock) => scope.paths.has(lock)))
        return operation();
      await ensurePrivateLockDirectory(lockRoot);
      const acquireAt = (index: number): Promise<T> => {
        if (index < lockPaths.length)
          return withOwnerLockFile(
            lockPaths[index],
            () => acquireAt(index + 1),
            {
              maxWaitMs: options.maxWaitMs ?? LOCK_MAX_WAIT_MS,
              ...(options.pollMs !== undefined
                ? { pollMs: options.pollMs }
                : {}),
              timeoutMessage: MARKETPLACE_LOCK_TIMEOUT_MESSAGE,
            },
          );
        const inner: HeldScope = {
          active: true,
          paths: new Set([...(scope?.active ? scope.paths : []), ...lockPaths]),
        };
        return held.run(inner, async () => {
          try {
            return await operation();
          } finally {
            inner.active = false;
          }
        });
      };
      return acquireAt(0);
    },
  };
}
