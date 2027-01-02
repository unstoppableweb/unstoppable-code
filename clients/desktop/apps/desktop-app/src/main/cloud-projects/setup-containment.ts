import type { Stats } from 'node:fs';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';
import { isErrnoException } from '../lib/type-guards';

function segmentsOf(relativePath: string | null): string[] | null {
  if (relativePath === null) return [];
  if (isAbsolute(relativePath) || normalize(relativePath) !== relativePath)
    return null;
  const segments = relativePath.split(/[\\/]/);
  return segments.every(
    (segment) => segment !== '' && segment !== '.' && segment !== '..',
  )
    ? segments
    : null;
}

async function entryAt(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (
      isErrnoException(error) &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    )
      return null;
    throw error;
  }
}

export async function isContainedDirectory(
  root: string,
  relativePath: string | null,
): Promise<boolean> {
  const segments = segmentsOf(relativePath);
  if (segments === null) return false;
  let path = root;
  if (!(await entryAt(path))?.isDirectory()) return false;
  for (const segment of segments) {
    path = join(path, segment);
    if (!(await entryAt(path))?.isDirectory()) return false;
  }
  return (await realpath(path)) === join(await realpath(root), ...segments);
}

export async function createContainedDirectory(
  root: string,
  relativePath: string,
): Promise<boolean> {
  const segments = segmentsOf(relativePath);
  if (
    segments === null ||
    segments.length === 0 ||
    !(await isContainedDirectory(root, null))
  )
    return false;
  let path = root;
  for (const [index, segment] of segments.entries()) {
    path = join(path, segment);
    const found = await entryAt(path);
    if (found !== null) {
      if (index === segments.length - 1 || !found.isDirectory()) return false;
      continue;
    }
    try {
      await mkdir(path);
    } catch (error) {
      if (isErrnoException(error) && error.code === 'EEXIST') return false;
      throw error;
    }
  }
  return isContainedDirectory(root, relativePath);
}
