import { MEMORY_CONSTANTS, type Reranker } from '@canopy/memory-engine';
import {
  gatewayBaseUrl,
  memoryGatewayApiKey,
  GatewayRequestCancelledError,
} from './gateway';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Reranking rides the AI Gateway like every other memory inference call, so the
// whole read path runs on the dedicated MEMORY_AI_GATEWAY_API_KEY. The gateway
// takes the provider-namespaced model id (e.g. 'voyage/rerank-2.5') verbatim and
// answers with a Cohere-shaped envelope: results[].{index, relevance_score}.
export class GatewayReranker implements Reranker {
  readonly id: string;

  // Accepts the configured reranker id (MemoryConfigSnapshot.rerankerId) so the
  // request model tracks config instead of a hardcoded literal; defaults to the
  // shared MVP model when constructed without one.
  constructor(rerankerId: string = MEMORY_CONSTANTS.RERANKER_MODEL_ID) {
    this.id = rerankerId;
  }

  async rank(
    query: string,
    docs: string[],
    rerankerId?: string,
    options?: { signal?: AbortSignal },
  ): Promise<number[]> {
    // Honor the per-request resolved config id when supplied; the engine is a
    // module-level singleton, so this is how per-org/global overrides reach the
    // actual API call. Fall back to the constructed default (this.id) otherwise.
    if (options?.signal?.aborted)
      throw new GatewayRequestCancelledError('AI Gateway request cancelled');
    const model = rerankerId === undefined ? this.id : rerankerId;
    const controller = new AbortController();
    const cancel = (): void => controller.abort(options?.signal?.reason);
    options?.signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(
      () => controller.abort(),
      MEMORY_CONSTANTS.RERANK_TIMEOUT_MS,
    );
    try {
      const response = await fetch(`${gatewayBaseUrl()}/rerank`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${memoryGatewayApiKey()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          query,
          documents: docs,
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`Gateway rerank failed with HTTP ${response.status}`);
      }
      const payload: unknown = await response.json();
      if (!isRecord(payload) || !Array.isArray(payload['results'])) {
        throw new Error('Gateway returned an invalid rerank response');
      }
      const scores = new Array<number>(docs.length).fill(Number.NaN);
      for (const item of payload['results']) {
        if (!isRecord(item)) {
          throw new Error('Gateway returned an invalid rerank item');
        }
        const index = item['index'];
        const relevanceScore = item['relevance_score'];
        if (
          typeof index !== 'number' ||
          !Number.isInteger(index) ||
          typeof relevanceScore !== 'number' ||
          !Number.isFinite(relevanceScore)
        ) {
          throw new Error('Gateway returned an invalid rerank item');
        }
        if (index < 0 || index >= docs.length) {
          throw new Error('Gateway returned an out-of-range rerank index');
        }
        scores[index] = relevanceScore;
      }
      if (scores.some((score) => !Number.isFinite(score))) {
        throw new Error('Gateway returned incomplete rerank scores');
      }
      return scores;
    } catch (error) {
      if (options?.signal?.aborted)
        throw new GatewayRequestCancelledError('AI Gateway request cancelled');
      throw error;
    } finally {
      options?.signal?.removeEventListener('abort', cancel);
      clearTimeout(timer);
    }
  }
}
