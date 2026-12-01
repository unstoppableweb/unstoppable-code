import { MEMORY_CONSTANTS } from './constants';
import type { Embedder, MemoryStore } from './ports';

export async function reembedAllFacts(
  store: MemoryStore,
  newEmbedder: Embedder,
  opts: { onProgress: (done: number, total: number) => void },
): Promise<void> {
  const total = await store.countLiveFacts();
  let done = 0;
  await store.dropVectorIndex();
  // The vector index is dropped up front for throughput; guarantee it is always
  // recreated so a mid-run failure (embedder/store error) cannot leave the
  // retrieval lane permanently disabled.
  try {
    for await (const batch of store.streamFactsForReembed(
      MEMORY_CONSTANTS.EMBED_BATCH_SIZE,
    )) {
      const embeddings = await newEmbedder.embed(
        batch.map((row) => row.factText),
      );
      await store.updateEmbeddings(
        batch.map((row, index) => ({
          id: row.id,
          embedding: embeddings[index] ?? [],
        })),
        newEmbedder.id,
      );
      done += batch.length;
      // Clamp progress: countLiveFacts() and streamFactsForReembed() are not
      // contractually guaranteed to cover the same row population, so never
      // report done > total (which would surface as >100% to hosts).
      opts.onProgress(Math.min(done, total), total);
    }
  } finally {
    await store.createVectorIndex();
  }
}
