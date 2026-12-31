import { existsSync, realpathSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from './constants.mjs';

const ROOT_PREFIX = 'canopy-browser-agent-probe-';

export async function createSyntheticRoot(label) {
  if (!/^[a-z0-9-]{1,32}$/.test(label))
    throw new Error(`Invalid label ${label}`);
  const base = realpathSync.native(os.tmpdir());
  const root = realpathSync.native(
    await mkdtemp(path.join(base, `${ROOT_PREFIX}${label}-`)),
  );
  assertOutsideRepository(root);
  const layout = {
    root,
    home: path.join(root, 'home'),
    codexHome: path.join(root, 'home', '.codex'),
    claudeHomeDir: path.join(root, 'home', '.claude'),
    claudeConfigDir: path.join(root, 'claude-config'),
    canopyDataDir: path.join(root, 'canopy-data'),
    tmp: path.join(root, 'tmp'),
    ancestor: path.join(root, 'ancestor'),
    project: path.join(root, 'ancestor', 'project'),
    epochs: path.join(root, 'epochs'),
    records: path.join(root, 'records'),
  };
  for (const dir of Object.values(layout))
    await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(layout.home, '.gitconfig'),
    '[protocol]\n    allow = never\n[protocol "file"]\n    allow = always\n',
    { mode: 0o600 },
  );
  await mkdir(path.join(layout.ancestor, '.git'), { recursive: true });
  await writeFile(
    path.join(layout.ancestor, '.git', 'HEAD'),
    'ref: refs/heads/main\n',
  );
  const usedEpochs = new Set();
  return {
    ...layout,
    async newEpochDir(name) {
      if (!/^[a-z0-9-]{1,48}$/.test(name) || usedEpochs.has(name))
        throw new Error(`Epoch dir name must be unique and simple: ${name}`);
      usedEpochs.add(name);
      const dir = path.join(layout.epochs, name);
      await mkdir(dir, { mode: 0o700 });
      assertOutsideRepository(dir);
      if ((await readdir(dir)).length !== 0)
        throw new Error(`Epoch dir not empty: ${dir}`);
      return dir;
    },
    cleanup: () => removeSyntheticRoot(root),
  };
}

export function layoutManifest(layout) {
  const keys = [
    'root',
    'home',
    'codexHome',
    'claudeHomeDir',
    'claudeConfigDir',
    'canopyDataDir',
    'tmp',
    'ancestor',
    'project',
    'epochs',
    'records',
  ];
  return Object.fromEntries(keys.map((key) => [key, layout[key]]));
}

export function attachLayoutHelpers(layout) {
  const childTemp = realpathSync.native(os.tmpdir());
  const ownedTemp = path.join(path.resolve(layout.root), 'tmp');
  const base =
    childTemp === ownedTemp
      ? path.dirname(path.resolve(layout.root))
      : childTemp;
  assertSyntheticRoot(layout.root, base);
  if (layout.tmp !== ownedTemp)
    throw new Error('Synthetic TMPDIR must be root/tmp');
  for (const candidate of Object.values(layout)) {
    if (typeof candidate !== 'string' || !isInside(layout.root, candidate))
      throw new Error('Synthetic layout path escapes its root');
  }
  const usedEpochs = new Set();
  return {
    ...layout,
    async newEpochDir(name) {
      if (!/^[a-z0-9-]{1,48}$/.test(name) || usedEpochs.has(name))
        throw new Error(`Epoch dir name must be unique and simple: ${name}`);
      usedEpochs.add(name);
      const dir = path.join(layout.epochs, name);
      await mkdir(dir, { mode: 0o700 });
      assertOutsideRepository(dir);
      if ((await readdir(dir)).length !== 0)
        throw new Error(`Epoch dir not empty: ${dir}`);
      return dir;
    },
  };
}

export function assertSyntheticRoot(
  dir,
  base = realpathSync.native(os.tmpdir()),
) {
  const resolved = path.resolve(dir);
  if (
    path.dirname(resolved) !== base ||
    !path.basename(resolved).startsWith(ROOT_PREFIX)
  )
    throw new Error(`Not a synthetic probe root: ${resolved}`);
}

export function isInside(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return (
    relative === '' ||
    (!relative.startsWith('..') && !path.isAbsolute(relative))
  );
}

export function assertOutsideRepository(dir) {
  const resolved = path.resolve(dir);
  if (isInside(REPO_ROOT, resolved))
    throw new Error(`Inside the Canopy repository: ${resolved}`);
  let current = resolved;
  while (true) {
    if (existsSync(path.join(current, '.git')))
      throw new Error(`Inside a repository or worktree: ${resolved}`);
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

async function makeWritable(dir) {
  await chmod(dir, 0o700).catch(() => {});
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(
    () => [],
  )) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) await makeWritable(target);
    else if (!entry.isSymbolicLink())
      await chmod(target, 0o600).catch(() => {});
  }
}

export async function removeSyntheticRoot(root) {
  assertSyntheticRoot(root);
  if (!existsSync(root)) return;
  await makeWritable(root);
  await rm(root, { recursive: true, force: true });
}

export async function listFiles(dir) {
  const out = [];
  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true }).catch(
      () => [],
    )) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(target);
      else {
        const info = await stat(target).catch(() => null);
        out.push({
          path: path.relative(dir, target),
          bytes: info?.size ?? null,
        });
      }
    }
  }
  await walk(dir);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}
