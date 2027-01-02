import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { ENVIRONMENT_CONFIG_FILE_NAME } from './store';

export interface UserEnvironmentFolders {
  readonly dataRoot: string;
  readonly secureDataRoot: string;
}

const OLD_FILES = [ENVIRONMENT_CONFIG_FILE_NAME, 'user-environment.json'];

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (Reflect.get(Object(error), 'code') === 'ENOENT') return false;
    throw error;
  }
}

export async function settingsOnlyInOldFile({
  dataRoot,
  secureDataRoot,
}: UserEnvironmentFolders): Promise<boolean> {
  const old = await Promise.all(
    OLD_FILES.map((name) => exists(join(dataRoot, name))),
  );
  return (
    old.includes(true) &&
    !(await exists(join(secureDataRoot, ENVIRONMENT_CONFIG_FILE_NAME)))
  );
}
