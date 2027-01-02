import { stat } from 'node:fs/promises';

export class ImportFolderNotFoundError extends Error {
  constructor(
    readonly folderPath: string,
    reason: 'missing' | 'not-a-folder' = 'missing',
  ) {
    super(
      reason === 'missing'
        ? `Couldn't add the folder because it doesn't exist: ${folderPath}. Choose an existing folder.`
        : `Couldn't add the folder because it isn't a folder: ${folderPath}. Choose a folder.`,
    );
    this.name = 'ImportFolderNotFoundError';
  }
}

function isMissingPathError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code: unknown = Reflect.get(error, 'code');
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export async function assertImportFolderExists(
  folderPath: string,
): Promise<void> {
  let isDirectory: boolean;
  try {
    isDirectory = (await stat(folderPath)).isDirectory();
  } catch (error) {
    if (isMissingPathError(error)) {
      throw new ImportFolderNotFoundError(folderPath);
    }
    throw error;
  }
  if (!isDirectory) {
    throw new ImportFolderNotFoundError(folderPath, 'not-a-folder');
  }
}
