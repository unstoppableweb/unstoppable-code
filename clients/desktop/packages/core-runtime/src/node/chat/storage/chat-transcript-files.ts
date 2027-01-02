import { errorCodeOf, type ConfinedFs } from './confined-fs';

export function isSystemError(error: unknown): boolean {
  const code = errorCodeOf(error);
  return typeof code === 'string' && /^E[A-Z0-9]+$/.test(code);
}

export async function assertPathsConfined(
  files: ConfinedFs,
  paths: readonly string[],
): Promise<void> {
  for (const path of paths)
    try {
      await files.lstat(path);
    } catch (error) {
      if (errorCodeOf(error) !== 'ENOENT') throw error;
    }
}

export async function removeEach(
  files: ConfinedFs,
  paths: readonly string[],
): Promise<void> {
  const errors: unknown[] = [];
  for (const path of paths)
    try {
      await files.rm(path, { force: true });
    } catch (error) {
      errors.push(error);
    }
  if (errors.length > 0) throw errors[0];
}

export async function copyBetween(
  sourceFiles: ConfinedFs,
  source: string,
  targetFiles: ConfinedFs,
  target: string,
): Promise<void> {
  const input = await sourceFiles.open(source, 'r');
  try {
    const output = await targetFiles.open(target, 'wx', 0o600);
    try {
      for await (const chunk of input.createReadStream({ autoClose: false })) {
        if (!Buffer.isBuffer(chunk))
          throw new Error('Copied transcript file must contain bytes');
        await output.writeFile(chunk);
      }
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
}
