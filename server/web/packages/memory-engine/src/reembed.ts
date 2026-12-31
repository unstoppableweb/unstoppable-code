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
      opts.onProgress(Math.min(done, total), total);
    }
  } finally {
    await store.createVectorIndex();
  }
}
