import { readFile } from 'node:fs/promises';

function isMissingFile(error: unknown): boolean {
  // Not `instanceof Error`: fs errors can come from another realm.
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

/** The raw state text, or null before the first write. */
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
