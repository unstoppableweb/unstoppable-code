import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { isHomePath } from '@canopy/core-runtime/node/agent/approvals/home-path';

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined;
}

function expandHome(path: string): string {
  return isHomePath(path, hostOperatingSystem())
    ? join(homedir(), path.slice(2))
    : path;
}

export function agentToolPath(path: string): string {
  return expandHome(path.trim());
}

export function agentPathSpellings(path: string): string[] {
  return Array.from(
    new Set([path, path.trim(), expandHome(path), agentToolPath(path)]),
  );
}

export function hasUnclearSpelling(path: string): boolean {
  return agentToolPath(path) !== path;
}

export async function resolveExistingAncestorPath(
  inputPath: string,
  basePath: string,
): Promise<string | undefined> {
  const absolutePath = isAbsolute(inputPath)
    ? resolve(inputPath)
    : resolve(basePath, inputPath);
  const missingSegments: string[] = [];
  let cursor = absolutePath;
  for (;;) {
    try {
      const existingPath = await realpath(cursor);
      return resolve(existingPath, ...missingSegments);
    } catch (error) {
      const code = errorCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return undefined;
      }
      try {
        await lstat(cursor);
        return undefined;
      } catch (lstatError) {
        const lstatCode = errorCode(lstatError);
        if (lstatCode !== 'ENOENT' && lstatCode !== 'ENOTDIR') {
          return undefined;
        }
      }
      const parent = dirname(cursor);
      if (parent === cursor) {
        return undefined;
      }
      missingSegments.unshift(basename(cursor));
      cursor = parent;
    }
  }
}

function toggleFirstAlphabeticCase(value: string): string | undefined {
  const index = value.search(/[A-Za-z]/);
  if (index === -1) {
    return undefined;
  }
  const char = value[index];
  const toggled =
    char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase();
  return `${value.slice(0, index)}${toggled}${value.slice(index + 1)}`;
}

export async function isPathCaseInsensitiveAt(
  canonicalRoot: string | undefined,
): Promise<boolean> {
  const platform = hostOperatingSystem();
  if (platform === 'win32') {
    return true;
  }
  if (platform !== 'darwin' || !canonicalRoot) {
    return false;
  }
  let cursor = canonicalRoot;
  while (true) {
    const parent = dirname(cursor);
    const name = basename(cursor);
    const probeName = toggleFirstAlphabeticCase(name);
    if (probeName && probeName !== name) {
      const resolvedProbe = await realpath(join(parent, probeName)).catch(
        () => undefined,
      );
      if (resolvedProbe !== undefined) {
        return resolvedProbe === cursor;
      }
    }
    if (parent === cursor) {
      return false;
    }
    cursor = parent;
  }
}
