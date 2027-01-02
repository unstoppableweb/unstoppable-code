import { join } from 'node:path';
import { fsWithoutAsar } from './remove-tree-without-asar';

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'code') === code
  );
}

export async function removeWindowsWorktreeReparsePoints(
  directoryPath: string,
): Promise<void> {
  if (process.platform !== 'win32') return;

  const fs = fsWithoutAsar();

  let entries;
  try {
    entries = await fs.readdir(directoryPath, { withFileTypes: true });
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return;
    throw error;
  }

  for (const entry of entries) {
    const entryPath = join(directoryPath, entry.name);
    let entryStat;
    try {
      entryStat = await fs.lstat(entryPath);
    } catch (error) {
      if (hasErrorCode(error, 'ENOENT')) continue;
      throw error;
    }

    if (entryStat.isSymbolicLink()) {
      await fs.rm(entryPath, { recursive: true, force: true });
    } else if (entryStat.isDirectory()) {
      await removeWindowsWorktreeReparsePoints(entryPath);
    }
  }
}
