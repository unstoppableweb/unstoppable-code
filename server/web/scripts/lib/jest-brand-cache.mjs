import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const PREPARE_BRAND = join(REPO_ROOT, 'scripts', 'brand', 'prepare-brand.mjs');
const LOCK_STALE_MS = 10 * 60_000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));

export function brandCacheModules(projectConfig, repoRoot = REPO_ROOT) {
  const cacheRoot = join(resolve(repoRoot), '.cache', 'brand') + sep;
  const modules = new Set();
  for (const [, mapped] of projectConfig?.moduleNameMapper ?? [])
    for (const path of [mapped].flat())
      if (typeof path === 'string' && resolve(path).startsWith(cacheRoot))
        modules.add(resolve(path));
  return [...modules];
}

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
  if (present() && !existsSync(lock)) return false;
  waitForOtherPreparation(lock);
  if (present()) return false;

  const [command, ...args] = generator;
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

export default function prepareJestBrandCache(_globalConfig, projectConfig) {
  ensureBrandCache(brandCacheModules(projectConfig));
}
