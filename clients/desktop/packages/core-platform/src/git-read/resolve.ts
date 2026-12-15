import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { candidatesIn } from './candidates';
import { searchDirectories } from './commands';

export { candidatesIn };

/** Whether `candidate` is a file spawn could start. */
export type ExecutableProbe = (candidate: string) => Promise<boolean>;

/** libuv's Windows test (exists, not a directory); execvp's on POSIX. */
export function nodeExecutableProbe(
  os: PlatformOperatingSystem,
): ExecutableProbe {
  return async (candidate) => {
    try {
      const found = await stat(candidate);
      if (os === 'win32') return !found.isDirectory();
      if (!found.isFile()) return false;
      await access(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
}

/**
 * The first candidate, in PATH order, that `probe` accepts; `undefined` when
 * none does. Only the supplied PATH is searched: never the cwd or the host's.
 */
export async function resolveBareCommand(
  os: PlatformOperatingSystem,
  name: string,
  searchPath: string | undefined,
  probe: ExecutableProbe,
): Promise<string | undefined> {
  // libuv refuses these before searching; execvp finds no file for either.
  if (name === '' || name === '.') return undefined;
  for (const directory of searchDirectories(os, searchPath))
    for (const candidate of candidatesIn(os, directory, name))
      if (await probe(candidate)) return candidate;
  return undefined;
}
