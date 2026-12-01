import { prisma } from '@/lib/prisma';
import { hashRawPipeline } from './pipeline-revisions';

/**
 * Current content hash of each pipeline row. Saving a copy of a public share
 * stores the pinned YAML verbatim, so a copy is unedited exactly when this
 * equals the pin's `pinnedContentHash`. Comparing hashes avoids loading either
 * side's YAML (up to 10 MiB each). Rows last saved before `contentHash` was
 * stored, or rewritten by an older deploy (a trigger clears the stale hash),
 * are hashed from their YAML; they predate the 10 MiB limit, so each is at
 * most 1 MiB.
 */
export async function currentPipelineContentHashes(
  rows: ReadonlyArray<{ id: number; contentHash: string | null }>,
): Promise<Map<number, string>> {
  const hashes = new Map<number, string>();
  const legacyIds: number[] = [];
  for (const row of rows) {
    if (row.contentHash === null) legacyIds.push(row.id);
    else hashes.set(row.id, row.contentHash);
  }
  if (legacyIds.length > 0) {
    const legacyRows = await prisma.pipeline.findMany({
      where: { id: { in: legacyIds } },
      select: { id: true, rawPipeline: true },
    });
    for (const row of legacyRows) {
      hashes.set(row.id, hashRawPipeline(row.rawPipeline));
    }
  }
  return hashes;
}
