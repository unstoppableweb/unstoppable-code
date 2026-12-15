import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

// CAN-9907: Jest maps @canopy/brand/* to files the brand generator writes
// under .cache/brand. Only the `pretest` npm hook ran that generator, so a
// direct `pnpm exec jest <file>` in a fresh worktree or a Crabbox lease (which
// syncs no ignored files) failed to load every suite importing a brand. Jest's
// globalSetup calls this before any suite loads: it generates the cache when
// a mapped brand module is missing and does nothing when they are all there.

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const PREPARE_BRAND = join(REPO_ROOT, 'scripts', 'brand', 'prepare-brand.mjs');
// prepare-brand.mjs holds this lock while it writes, and treats one older
// than 10 minutes as stale.
const LOCK_STALE_MS = 10 * 60_000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));

/** The mapped modules of a Jest project config that live under .cache/brand. */
export function brandCacheModules(projectConfig, repoRoot = REPO_ROOT) {
  const cacheRoot = join(resolve(repoRoot), '.cache', 'brand') + sep;
  const modules = new Set();
  for (const [, mapped] of projectConfig?.moduleNameMapper ?? [])
    for (const path of [mapped].flat())
      if (typeof path === 'string' && resolve(path).startsWith(cacheRoot))
        modules.add(resolve(path));
  return [...modules];
}

/** Waits while another preparation holds a fresh lock. */
function waitForOtherPreparation(lock) {
  while (true) {
    let mtimeMs;
    try {
      mtimeMs = statSync(lock).mtimeMs;
    } catch {
      return;
    }
    if (Date.now() - mtimeMs > LOCK_STALE_MS) return;
    Atomics.wait(sleeper, 0, 0, 100);
  }
}

/**
 * Generates the brand cache when any of `modules` is missing; returns whether
 * it ran the generator. Throws when generation fails or leaves one missing.
 */
export function ensureBrandCache(
  modules,
  {
    repoRoot = REPO_ROOT,
    generator = [process.execPath, PREPARE_BRAND, '--all'],
  } = {},
) {
  if (modules.length === 0) return false;
  const lock = join(repoRoot, '.cache', 'brand', '.prepare.lock');
  const present = () => modules.every((path) => existsSync(path));
  // Files first, then the lock: a preparation that wrote some of them may
  // still be writing the rest, and holds the lock until it is done.
  if (present() && !existsSync(lock)) return false;
  // Another Jest process may be preparing it right now. A second run would
  // delete and rewrite asset folders its suites may already be reading.
  waitForOtherPreparation(lock);
  if (present()) return false;

  const [command, ...args] = generator;
  // Its output goes to stderr so `jest --json` keeps a clean stdout.
  const run = spawnSync(command, args, {
    cwd: repoRoot,
    stdio: ['ignore', 2, 2],
  });
  if (run.error || run.status !== 0)
    throw new Error(
      `Jest globalSetup: brand cache generation failed (${run.error ? run.error.message : `exit ${run.status ?? run.signal}`}): ${[command, ...args].join(' ')}`,
    );
  const missing = modules.filter((path) => !existsSync(path));
  if (missing.length > 0)
    throw new Error(
      `Jest globalSetup: brand modules still missing after generation: ${missing.map((path) => relative(repoRoot, path)).join(', ')}`,
    );
  return true;
}

/** Jest globalSetup entry: prepares the brand modules this project maps. */
export default function prepareJestBrandCache(_globalConfig, projectConfig) {
  ensureBrandCache(brandCacheModules(projectConfig));
}
