import { readFile } from 'node:fs/promises';

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

export async function readReviewStateText(
  statePath: string,
): Promise<string | null> {
  try {
    return await readFile(statePath, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
}
