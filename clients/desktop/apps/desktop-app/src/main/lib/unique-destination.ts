import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isErrnoException } from './type-guards';

export async function reserveUniqueDestination(
  baseDir: string,
  preferredName: string,
): Promise<string> {
  let suffix = 1;
  while (true) {
    const name = suffix === 1 ? preferredName : `${preferredName}-${suffix}`;
    const candidate = join(baseDir, name);
    try {
      await mkdir(candidate);
      return candidate;
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'EEXIST') throw error;
      suffix += 1;
    }
  }
}
