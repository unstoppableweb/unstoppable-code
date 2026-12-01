import { MEMORY_CONSTANTS, type Embedder } from '@canopy/memory-engine';
import { fetchGatewayWithRetry, type RetryDependencies } from './gateway';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseEmbeddings(value: unknown): number[][] {
  if (!isRecord(value) || !Array.isArray(value['data'])) {
    throw new Error('AI Gateway returned an invalid embeddings response');
  }
  return value['data'].map((item) => {
    if (!isRecord(item) || !Array.isArray(item['embedding'])) {
      throw new Error('AI Gateway returned an invalid embedding');
    }
    const embedding = item['embedding'].map((entry) => {
      if (typeof entry !== 'number') {
        throw new Error('AI Gateway embedding contains a non-number');
      }
      return entry;
    });
    if (embedding.length !== MEMORY_CONSTANTS.EMBEDDING_DIMS) {
      throw new Error(
        `Expected ${MEMORY_CONSTANTS.EMBEDDING_DIMS} embedding dimensions, received ${embedding.length}`,
      );
    }
    return embedding;
  });
}

export class GatewayEmbedder implements Embedder {
  readonly id = MEMORY_CONSTANTS.EMBEDDING_MODEL_ID;
  readonly dims = MEMORY_CONSTANTS.EMBEDDING_DIMS;

  constructor(private readonly retryDependencies: RetryDependencies = {}) {}

  async embed(
    texts: string[],
    embedderId?: string,
    options?: { signal?: AbortSignal },
  ): Promise<number[][]> {
    // Honor the per-request resolved config id when supplied; the engine is a
    // module-level singleton, so this is how per-org/global overrides reach the
    // actual API call. Fall back to the constructed default otherwise.
    const model = embedderId ?? this.id;
    const embeddings: number[][] = [];
    for (
      let offset = 0;
      offset < texts.length;
      offset += MEMORY_CONSTANTS.EMBED_BATCH_SIZE
    ) {
      const input = texts.slice(
        offset,
        offset + MEMORY_CONSTANTS.EMBED_BATCH_SIZE,
      );
      const payload = await fetchGatewayWithRetry(
        '/embeddings',
        { model, input },
        this.retryDependencies,
        {
          signal: options?.signal,
          timeoutMs: MEMORY_CONSTANTS.GATEWAY_EMBED_TIMEOUT_MS,
          maxRetries: MEMORY_CONSTANTS.LLM_RETRIES,
        },
      );
      const batch = parseEmbeddings(payload);
      if (batch.length !== input.length) {
        throw new Error('AI Gateway returned the wrong number of embeddings');
      }
      embeddings.push(...batch);
    }
    return embeddings;
  }
}
