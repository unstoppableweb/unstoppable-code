import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { candidatesIn } from './candidates';
import { searchDirectories } from './commands';

export { candidatesIn };

export type ExecutableProbe = (candidate: string) => Promise<boolean>;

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

export async function resolveBareCommand(
  os: PlatformOperatingSystem,
  name: string,
  searchPath: string | undefined,
  probe: ExecutableProbe,
): Promise<string | undefined> {
  if (name === '' || name === '.') return undefined;
  for (const directory of searchDirectories(os, searchPath))
    for (const candidate of candidatesIn(os, directory, name))
      if (await probe(candidate)) return candidate;
  return undefined;
}
