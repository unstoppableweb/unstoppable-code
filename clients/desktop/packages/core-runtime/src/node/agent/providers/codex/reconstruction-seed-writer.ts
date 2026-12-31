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

/*
 * The single writer of `codex_reconstruction_seeds` (CAN-9909 P4a), in the
 * core-daemon process on macOS, Linux and Windows. Electron main publishes
 * through `core.agent.codexReconstructionSeed.publish` and never opens the
 * directory to write. A seed is content-addressed: its id is the SHA-256 of its masked version 1
 * text, written to a temporary file and hard-linked into place, so a
 * published seed is never seen half-written and publishing the same items
 * again is a no-op. The caller passes its host platform so a row scoped by
 * platform decides the write. Serializing here after the protocol's 48 MiB
 * check holds up to about twice that in memory for one publish, which the
 * peer-only operation accepts.
 */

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
    // Inside the try, so a partial temporary file (a full disk) is removed.
    await writeFile(temporary, serialized, { encoding: 'utf8', mode: 0o600 });
    await link(temporary, destination);
  } catch (error) {
    // Content-addressed: an existing seed with the same text is this one.
    const existing = await readFile(destination, 'utf8').catch(() => null);
    if (existing !== serialized) throw error;
  } finally {
    await unlink(temporary).catch(() => {});
  }
  return seedId;
}
