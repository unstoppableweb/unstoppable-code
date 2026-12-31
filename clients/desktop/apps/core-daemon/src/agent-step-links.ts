import type { Stats } from 'node:fs';
import { lstat, readdir, readlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, sep } from 'node:path';
import { isJsonObject } from '@canopy/core-runtime/node/w5/file-store';

const MAX_WORK = 50_000;
const LINK_WORK = 10;
const MAX_LINKS_IN_A_ROW = 40;
const SEPARATORS = sep === '/' ? '/' : /[\\/]/;

interface Place {
  readonly real: string;
  readonly links: readonly string[];
  readonly isFolder: boolean;
}

async function statsIfThere(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (
      isJsonObject(error) &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    )
      return undefined;
    throw error;
  }
}

function splitRoot(path: string): { root: string; names: string[] } {
  const { root } = parse(path);
  return { root, names: path.slice(root.length).split(SEPARATORS) };
}

async function follow(path: string): Promise<Place> {
  const { root, names: left } = splitRoot(path);
  const links: string[] = [];
  let real = root;
  let isFolder = true;
  while (left.length > 0) {
    const name = left.shift() ?? '';
    if (name === '' || name === '.') continue;
    if (name === '..') {
      real = dirname(real);
      isFolder = true;
      continue;
    }
    const next = join(real, name);
    const stats = await statsIfThere(next);
    if (stats?.isSymbolicLink()) {
      links.push(next);
      if (links.length > MAX_LINKS_IN_A_ROW)
        throw new Error('These links go in circles.');
      const target = await readlink(next);
      const { root: targetRoot, names } = splitRoot(target);
      if (isAbsolute(target)) real = targetRoot;
      left.unshift(...names);
    } else {
      real = next;
      isFolder = stats?.isDirectory() ?? false;
    }
  }
  return { real, links, isFolder };
}

export async function findPlacesBehind(
  paths: readonly string[],
  signal: AbortSignal,
  foldersToSkip: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const places = new Set<string>();
  const searched = new Set<string>();
  let work = MAX_WORK;
  const spend = (amount: number): void => {
    signal.throwIfAborted();
    work -= amount;
    if (work < 0) throw new Error('There is too much here to search.');
  };

  const searchFolder = async (folder: string): Promise<void> => {
    if (searched.has(folder)) return;
    searched.add(folder);
    const entries = await readdir(folder, { withFileTypes: true });
    spend(entries.length);
    for (const entry of entries) {
      const path = join(folder, entry.name);
      if (entry.isSymbolicLink()) await search(path);
      else if (entry.isDirectory() && !foldersToSkip.has(path))
        await searchFolder(path);
    }
  };
  const search = async (path: string): Promise<void> => {
    spend(LINK_WORK);
    const { real, links, isFolder } = await follow(path);
    for (const place of [...links, real]) places.add(place);
    if (isFolder) await searchFolder(real);
  };

  for (const path of paths) await search(path);
  return [...places];
}
