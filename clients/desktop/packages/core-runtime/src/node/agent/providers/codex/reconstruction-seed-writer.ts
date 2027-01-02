import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  type StorageHostPlatform,
  type StorageOwnershipRow,
} from '../../../../storage';
import {
  codexSeedPath,
  codexSeedRoot,
  maskCodexSeedItemInputs,
} from './reconstruction-seed-items';
import type { CodexJsonValue } from './types';

export async function publishCodexReconstructionSeed(
  dataRoot: string,
  items: readonly CodexJsonValue[],
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
  platform?: StorageHostPlatform,
): Promise<string> {
  assertStorageWriteAllowed(
    'codex_reconstruction_seeds',
    'daemon',
    rows,
    platform,
  );
  if (items.length === 0) {
    throw new Error('Cannot publish an empty Codex reconstruction seed');
  }
  const serialized = JSON.stringify({
    version: 1,
    items: maskCodexSeedItemInputs(items),
  });
  const seedId = createHash('sha256').update(serialized).digest('hex');
  const root = codexSeedRoot(dataRoot);
  const destination = codexSeedPath(dataRoot, seedId);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const temporary = join(root, `.${seedId}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, serialized, { encoding: 'utf8', mode: 0o600 });
    await link(temporary, destination);
  } catch (error) {
    const existing = await readFile(destination, 'utf8').catch(() => null);
    if (existing !== serialized) throw error;
  } finally {
    await unlink(temporary).catch(() => {});
  }
  return seedId;
}
