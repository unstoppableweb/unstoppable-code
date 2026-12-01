import { ingestEpisode as ingest } from './ingest';
import { resolveAndLinkEntities, type EntityLinkStats } from './entities';
import { evaluateMemory } from './evaluate';
import type {
  Embedder,
  LlmJson,
  MemoryStore,
  Redactor,
  Reranker,
} from './ports';
import { reembedAllFacts } from './reembed';
import { retrieveMemory, searchMemory } from './search';
import {
  ENTITY_EXTRACT_SYSTEM_PROMPT,
  buildEntityExtractPrompt,
  type EntityExtractResponse,
} from './prompts/entities';
import { ENTITY_EXTRACT_RESPONSE_SCHEMA } from './prompts/schemas';
import type {
  CandidateEntity,
  Episode,
  FactRow,
  IngestResult,
  InjectionBlock,
  MemoryEvalPairInput,
  MemoryEvalResult,
  MemoryConfigSnapshot,
  Query,
  RetrievalCandidate,
  RetrievalResult,
  SearchDiagnostics,
} from './types';

export interface MemoryEngineDependencies {
  store: MemoryStore;
  embedder: Embedder;
  reranker: Reranker;
  llm: LlmJson;
  redactor: Redactor;
  hash: (text: string) => string;
  config: (organizationId: number) => Promise<MemoryConfigSnapshot>;
  log: (event: object) => void;
}

export class MemoryEngine {
  constructor(private readonly deps: MemoryEngineDependencies) {}

  async ingestEpisode(
    episode: Episode,
    options?: { signal?: AbortSignal },
  ): Promise<IngestResult> {
    options?.signal?.throwIfAborted();
    return ingest(
      {
        ...this.deps,
        signal: options?.signal,
        config: await this.deps.config(episode.organizationId),
      },
      episode,
    );
  }

  async search(query: Query): Promise<{
    block: InjectionBlock | null;
    diagnostics: SearchDiagnostics;
    postRerank: RetrievalCandidate[];
  }> {
    const result = await searchMemory(
      { ...this.deps, config: await this.deps.config(query.organizationId) },
      query,
    );
    this.deps.log({ event: 'search', ...result.diagnostics });
    return result;
  }

  async retrieve(
    query: Query,
    options?: { signal?: AbortSignal },
  ): Promise<RetrievalResult> {
    options?.signal?.throwIfAborted();
    return retrieveMemory(
      {
        ...this.deps,
        signal: options?.signal,
        config: await this.deps.config(query.organizationId),
      },
      query,
    );
  }

  async evaluate(
    organizationId: number,
    pairs: MemoryEvalPairInput[],
  ): Promise<MemoryEvalResult> {
    return evaluateMemory(
      { ...this.deps, config: await this.deps.config(organizationId) },
      organizationId,
      pairs,
    );
  }

  async reembedAll(
    embedder: Embedder,
    opts: { onProgress: (done: number, total: number) => void },
  ): Promise<void> {
    await reembedAllFacts(this.deps.store, embedder, opts);
  }

  async backfillEntities(
    organizationId: number,
    facts: FactRow[],
    options?: { signal?: AbortSignal },
  ): Promise<EntityLinkStats> {
    options?.signal?.throwIfAborted();
    if (facts.length === 0) {
      return { linked: 0, created: 0, aliased: 0 };
    }
    const config = await this.deps.config(organizationId);
    options?.signal?.throwIfAborted();
    const extraction = await this.deps.llm.complete<EntityExtractResponse>({
      signal: options?.signal,
      model: config.distillModel,
      system: ENTITY_EXTRACT_SYSTEM_PROMPT,
      user: buildEntityExtractPrompt(
        facts.map((fact, index) => ({ index, factText: fact.factText })),
      ),
      schema: ENTITY_EXTRACT_RESPONSE_SCHEMA,
    });
    options?.signal?.throwIfAborted();
    const factIdToCandidates = new Map<string, CandidateEntity[]>();
    for (const mention of extraction.value.mentions) {
      options?.signal?.throwIfAborted();
      const fact = facts[mention.factIndex];
      if (fact === undefined) continue;
      const candidates = mention.entities.map((entity) => ({
        name: this.deps.redactor.anonymize(entity.name),
        entityType: entity.entityType,
      }));
      factIdToCandidates.set(fact.id, [
        ...(factIdToCandidates.get(fact.id) ?? []),
        ...candidates,
      ]);
    }
    return resolveAndLinkEntities(
      {
        ...this.deps,
        signal: options?.signal,
        config,
      },
      organizationId,
      factIdToCandidates,
    );
  }
}
