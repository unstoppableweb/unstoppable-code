import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  codexSeedPath,
  codexSeedRoot,
  maskCodexSeedItemInputs,
} from './reconstruction-seed-items';
import type { CodexJsonValue } from './types';

/*
 * Writer for `codex_reconstruction_seeds` (CAN-9909 P4-0). Lives in
 * core-runtime so core-daemon can become the single writer in P4a while
 * Electron main still delegates publication here through desktop-shared.
 * A seed is content-addressed: its id is the SHA-256 of its masked version 1
 * text, written to a temporary file and hard-linked into place, so a
 * published seed is never seen half-written and publishing the same items
 * again is a no-op.
 */

export async function publishCodexReconstructionSeed(
  dataRoot: string,
  items: readonly CodexJsonValue[],
): Promise<string> {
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
  await writeFile(temporary, serialized, { encoding: 'utf8', mode: 0o600 });
  try {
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
