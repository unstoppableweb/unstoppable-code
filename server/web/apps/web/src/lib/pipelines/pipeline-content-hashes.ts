import { prisma } from '@/lib/prisma';
import { hashRawPipeline } from './pipeline-revisions';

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
