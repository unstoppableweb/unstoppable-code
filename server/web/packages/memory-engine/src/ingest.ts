import { chunkEpisodeDetailed } from './chunk';
import { isCancellation } from './cancellation';
import { errorClass } from './error-class';
import { MEMORY_CONSTANTS } from './constants';
import { resolveAndLinkEntities, type EntityLinkStats } from './entities';
import type {
  Embedder,
  LlmJson,
  MemoryStore,
  ProvenanceInput,
  Redactor,
} from './ports';
import {
  DISTILL_SYSTEM_PROMPT,
  buildDistillUserPrompt,
  type DistillResponse,
} from './prompts/distill';
import {
  JUDGE_SYSTEM_PROMPT,
  buildJudgeUserPrompt,
  type JudgeResponse,
  type JudgeVerdict,
} from './prompts/judge';
import {
  DISTILL_RESPONSE_SCHEMA,
  JUDGE_RESPONSE_SCHEMA,
  TRIAGE_RESPONSE_SCHEMA,
} from './prompts/schemas';
import {
  TRIAGE_SYSTEM_PROMPT,
  buildTriageUserPrompt,
  type TriageResponse,
} from './prompts/triage';
import { rrfMerge } from './rrf';
import { tokenJaccard } from './similarity';
import type {
  CandidateFact,
  CandidateEntity,
  Episode,
  FactRow,
  IngestResult,
  MemoryConfigSnapshot,
} from './types';

type Relation = {
  candidate: CandidateFact;
  contentHash: string;
  verdict: JudgeVerdict;
  target: FactRow | null;
};

export interface IngestDependencies {
  signal?: AbortSignal;
  store: MemoryStore;
  embedder: Embedder;
  llm: LlmJson;
  redactor: Redactor;
  hash: (text: string) => string;
  config: MemoryConfigSnapshot;
  log: (event: object) => void;
  now?: () => Date;
}

function parseValidAt(value: string | null): Date | null {
  if (value === null) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function normalizedContentHash(
  factText: string,
  hash: (text: string) => string,
): string {
  return hash(factText.toLowerCase().replace(/\s+/g, ' ').trim());
}

function emptyResult(): IngestResult {
  return {
    triagedIn: false,
    candidates: 0,
    committed: { new: 0, duplicate: 0, updated: 0, contradicted: 0 },
    entities: { linked: 0, created: 0, aliased: 0 },
    tokens: { input: 0, output: 0 },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseCandidateEntities(
  value: unknown,
  redactor: Redactor,
): CandidateEntity[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!isRecord(item) || typeof item['name'] !== 'string') return [];
    const entityType = item['entityType'];
    if (
      entityType !== 'SERVICE' &&
      entityType !== 'CODE' &&
      entityType !== 'TOOL'
    ) {
      return [];
    }
    return [
      {
        name: redactor.anonymize(item['name']),
        entityType,
      },
    ];
  });
}

function pendingFact(
  episode: Episode,
  relation: Relation,
  createdAt: Date,
): FactRow {
  return {
    id: `pending:${relation.contentHash}`,
    organizationId: episode.organizationId,
    factText: relation.candidate.factText,
    evidenceType: relation.candidate.evidenceType,
    evidenceQuote: relation.candidate.evidenceQuote,
    embedding: null,
    embeddingModel: '',
    validAt: relation.candidate.validAt,
    invalidAt: null,
    createdAt,
    expiredAt: null,
    invalidatedById: null,
    contentHash: relation.contentHash,
    sourceTurnIds: relation.candidate.sourceTurnIds,
  };
}

function provenanceOf(
  candidate: CandidateFact,
  episode: Episode,
): ProvenanceInput[] {
  const byId = new Map(
    episode.turns.map((turn) => [turn.transcriptTurnId, turn]),
  );
  return candidate.sourceTurnIds.flatMap((id) => {
    const turn = byId.get(id);
    return turn
      ? [
          {
            transcriptTurnId: id,
            actorUserId: turn.actorUserId,
            referenceTime: turn.referenceTime,
          },
        ]
      : [];
  });
}

function accepted(verdict: JudgeVerdict): boolean {
  return verdict !== 'DUPLICATE';
}

export async function ingestEpisode(
  deps: IngestDependencies,
  episode: Episode,
): Promise<IngestResult> {
  deps.signal?.throwIfAborted();
  if (
    episode.turns.every(
      (turn) => turn.summaryText === null && turn.bodyText === null,
    )
  ) {
    return emptyResult();
  }

  const tokens = { input: 0, output: 0 };
  const triage = await deps.llm.complete<TriageResponse>({
    signal: deps.signal,
    model: deps.config.triageModel,
    system: TRIAGE_SYSTEM_PROMPT,
    user: buildTriageUserPrompt(episode),
    schema: TRIAGE_RESPONSE_SCHEMA,
  });
  tokens.input += triage.inputTokens;
  tokens.output += triage.outputTokens;
  if (!triage.value.worthDistilling) {
    return { ...emptyResult(), tokens };
  }

  const chunks = chunkEpisodeDetailed(episode);
  const deduped = new Map<string, CandidateFact>();
  let nearDuplicateFlagged = 0;
  // Candidate contentHash -> contentHash of the earlier batch-mate the
  // candidate was Jaccard-flagged against. Consulted during judge-pool
  // construction to guarantee the flagged mate is reachable by the judge.
  const nearDuplicateMates = new Map<string, string>();
  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
    deps.signal?.throwIfAborted();
    const chunk = chunks[chunkIndex];
    if (!chunk) continue;
    const response = await deps.llm.complete<DistillResponse>({
      signal: deps.signal,
      model: deps.config.distillModel,
      system: DISTILL_SYSTEM_PROMPT,
      user: buildDistillUserPrompt({
        episode,
        chunkText: chunk.text,
        chunkIndex,
        chunkCount: chunks.length,
      }),
      schema: DISTILL_RESPONSE_SCHEMA,
      reasoningEffort: 'high',
    });
    tokens.input += response.inputTokens;
    tokens.output += response.outputTokens;
    for (const raw of response.value.facts) {
      const trimmedText = raw.factText.trim();
      // Enforce the ≤300-char evidence-quote bound from the distill prompt so a
      // non-compliant model response cannot persist an oversized quote.
      const quote = raw.evidenceQuote
        .trim()
        .slice(0, MEMORY_CONSTANTS.MAX_EVIDENCE_QUOTE_CHARS);
      if (
        trimmedText.length === 0 ||
        trimmedText.length > MEMORY_CONSTANTS.MAX_FACT_TEXT_CHARS ||
        quote.length === 0
      ) {
        continue;
      }
      const validIds = raw.sourceTurnIndices
        .map((index) => chunk.turnIds[index])
        .filter((id): id is string => id !== undefined);
      const candidate: CandidateFact = {
        factText: deps.redactor.anonymize(trimmedText),
        evidenceType: raw.evidenceType,
        evidenceQuote: deps.redactor.anonymize(quote),
        validAt: parseValidAt(raw.validAt),
        sourceTurnIds:
          validIds.length > 0 ? Array.from(new Set(validIds)) : chunk.turnIds,
        entities: parseCandidateEntities(raw.entities, deps.redactor),
      };
      const contentHash = normalizedContentHash(candidate.factText, deps.hash);
      if (deduped.has(contentHash)) continue;
      // Advisory intra-batch near-duplicate flag: a candidate that mostly
      // restates an already-accepted candidate from this episode is flagged,
      // NOT dropped. Token overlap cannot distinguish a restatement from an
      // enum/config substitution ("deploys to staging" vs "deploys to
      // production"), so a terminal deterministic verdict here would silently
      // discard corrected values. The flagged batch-mate is recorded so the
      // judge-pool construction below guarantees the judge sees the pair and
      // decides DUPLICATE vs UPDATES/CONTRADICTS/NEW itself. Threshold
      // calibration is documented in test/__tests__/similarity.test.ts.
      const flaggedMate = Array.from(deduped.entries()).find(
        ([, existing]) =>
          tokenJaccard(existing.factText, candidate.factText) >
          MEMORY_CONSTANTS.NEAR_DUPLICATE_JACCARD,
      );
      if (flaggedMate !== undefined) {
        nearDuplicateFlagged += 1;
        nearDuplicateMates.set(contentHash, flaggedMate[0]);
      }
      deduped.set(contentHash, candidate);
    }
  }
  // Transcript-wide fact budget: the distill prompt promises at most
  // MAX_FACTS_PER_EPISODE facts per transcript, but distillation runs per
  // chunk, so a multi-chunk episode can accumulate more accepted candidates.
  // Enforce the budget deterministically after the cross-chunk filters and
  // dedup by keeping the first candidates in distill emission order.
  const budgetOverflow = Array.from(deduped.keys()).slice(
    MEMORY_CONSTANTS.MAX_FACTS_PER_EPISODE,
  );
  const budgetRejected = budgetOverflow.length;
  for (const overflowHash of budgetOverflow) {
    deduped.delete(overflowHash);
  }
  deps.log({
    event: 'distill',
    chunks: chunks.length,
    candidates: deduped.size,
    nearDuplicateFlagged,
    budgetRejected,
  });

  const relations: Relation[] = [];
  // Cache the query embedding computed for each candidate during judge-candidate
  // search, keyed by contentHash, so the identical vector can be reused when
  // building the stored embedding instead of embedding the same text twice.
  const queryEmbeddings = new Map<string, number[]>();
  const candidates = Array.from(deduped.entries());
  for (const [contentHash, candidate] of candidates) {
    deps.signal?.throwIfAborted();
    const exact = await deps.store.findByContentHash(
      episode.organizationId,
      contentHash,
    );
    if (exact) {
      relations.push({
        candidate,
        contentHash,
        verdict: 'DUPLICATE',
        target: exact,
      });
      continue;
    }
    const [embedding] = await deps.embedder.embed(
      [candidate.factText],
      deps.config.embedderId,
      { signal: deps.signal },
    );
    queryEmbeddings.set(contentHash, embedding ?? []);
    const lanes = await deps.store.hybridSearch({
      organizationId: episode.organizationId,
      embedding: embedding ?? [],
      text: candidate.factText,
      laneLimit: MEMORY_CONSTANTS.JUDGE_CANDIDATES,
      efSearch: deps.config.efSearch,
    });
    const pending = relations
      .filter((relation) => accepted(relation.verdict))
      .map((relation) =>
        pendingFact(episode, relation, deps.now?.() ?? new Date()),
      );
    // Reserve pool capacity for same-episode pending targets first so an
    // already-full hybrid result set cannot crowd them out during truncation —
    // otherwise intra-episode duplicate/update/contradiction detection silently
    // stops working once hybrid search returns JUDGE_CANDIDATES matches.
    const hybridBudget = Math.max(
      0,
      MEMORY_CONSTANTS.JUDGE_CANDIDATES - pending.length,
    );
    const hybrid = rrfMerge(lanes)
      .slice(0, hybridBudget)
      .map((item) => item.fact);
    const pool = [...hybrid, ...pending].slice(
      0,
      MEMORY_CONSTANTS.JUDGE_CANDIDATES,
    );
    // Judge-pool guarantee for the Jaccard-flagged batch-mate: the mate is an
    // earlier candidate in emission order, so its relation already exists. An
    // accepted mate is a pending fact and pool construction reserves capacity
    // for every pending fact, so it is normally present already; if the mate
    // was itself resolved as a DUPLICATE its canonical target row stands in
    // for it. Force-include the row if truncation or hybrid saturation ever
    // left it out, so the judge can always weigh the flagged pair.
    const flaggedMateHash = nearDuplicateMates.get(contentHash);
    if (flaggedMateHash !== undefined) {
      const mateRelation = relations.find(
        (relation) => relation.contentHash === flaggedMateHash,
      );
      const mateRow =
        mateRelation === undefined
          ? null
          : accepted(mateRelation.verdict)
            ? (pending.find(
                (fact) => fact.id === `pending:${flaggedMateHash}`,
              ) ?? null)
            : mateRelation.target;
      if (mateRow !== null && !pool.some((fact) => fact.id === mateRow.id)) {
        if (pool.length < MEMORY_CONSTANTS.JUDGE_CANDIDATES) {
          pool.push(mateRow);
        } else if (hybrid.length > 0) {
          // Hybrid rows precede pending rows in the pool, so replacing the
          // last hybrid entry never evicts a same-episode pending fact.
          pool[hybrid.length - 1] = mateRow;
        } else {
          // Every entry is a pending fact that must stay reachable, so exceed
          // the nominal cap by one instead of evicting a pending fact.
          pool.push(mateRow);
        }
      }
    }
    if (pool.length === 0) {
      relations.push({ candidate, contentHash, verdict: 'NEW', target: null });
      continue;
    }
    const judgment = await deps.llm.complete<JudgeResponse>({
      signal: deps.signal,
      model: deps.config.judgeModel,
      system: JUDGE_SYSTEM_PROMPT,
      user: buildJudgeUserPrompt(candidate.factText, candidate.validAt, pool),
      schema: JUDGE_RESPONSE_SCHEMA,
      reasoningEffort: 'high',
    });
    tokens.input += judgment.inputTokens;
    tokens.output += judgment.outputTokens;
    const target =
      judgment.value.targetIndex === null
        ? null
        : (pool[judgment.value.targetIndex] ?? null);
    const invalidTarget = judgment.value.verdict !== 'NEW' && target === null;
    if (invalidTarget) {
      deps.log({ event: 'judge_invalid_target', count: 1 });
    }
    relations.push({
      candidate,
      contentHash,
      verdict: invalidTarget ? 'NEW' : judgment.value.verdict,
      target: invalidTarget ? null : target,
    });
  }

  const acceptedRelations = relations.filter((relation) =>
    accepted(relation.verdict),
  );
  const embeddings = new Map<string, number[]>();
  // Reuse the query embedding computed during judge-candidate search where
  // available; only batch-embed accepted relations that were never embedded
  // (defensive — every accepted relation passes through the query-embed path).
  const needsEmbedding: Relation[] = [];
  for (const relation of acceptedRelations) {
    const cached = queryEmbeddings.get(relation.contentHash);
    if (cached) {
      embeddings.set(relation.contentHash, cached);
    } else {
      needsEmbedding.push(relation);
    }
  }
  for (
    let offset = 0;
    offset < needsEmbedding.length;
    offset += MEMORY_CONSTANTS.EMBED_BATCH_SIZE
  ) {
    const batch = needsEmbedding.slice(
      offset,
      offset + MEMORY_CONSTANTS.EMBED_BATCH_SIZE,
    );
    const values = await deps.embedder.embed(
      batch.map((relation) => relation.candidate.factText),
      deps.config.embedderId,
      { signal: deps.signal },
    );
    batch.forEach((relation, index) => {
      embeddings.set(relation.contentHash, values[index] ?? []);
    });
  }

  const realIds = new Map<string, string>();
  const now = deps.now?.() ?? new Date();
  deps.signal?.throwIfAborted();
  await deps.store.runInTransaction(async (tx) => {
    for (const relation of acceptedRelations) {
      const id = await tx.insertFact(
        {
          organizationId: episode.organizationId,
          factText: relation.candidate.factText,
          evidenceType: relation.candidate.evidenceType,
          evidenceQuote: relation.candidate.evidenceQuote,
          embedding: embeddings.get(relation.contentHash) ?? [],
          embeddingModel: deps.config.embedderId,
          validAt: relation.candidate.validAt,
          invalidAt: null,
          expiredAt: null,
          invalidatedById: null,
          contentHash: relation.contentHash,
        },
        provenanceOf(relation.candidate, episode),
      );
      realIds.set(`pending:${relation.contentHash}`, id);
    }

    const resolve = (target: FactRow): string =>
      realIds.get(target.id) ?? target.id;
    for (const relation of relations) {
      if (relation.verdict === 'DUPLICATE' && relation.target) {
        await tx.appendProvenance(
          resolve(relation.target),
          provenanceOf(relation.candidate, episode),
        );
      } else if (
        (relation.verdict === 'UPDATES' ||
          relation.verdict === 'CONTRADICTS') &&
        relation.target
      ) {
        const invalidatedById = realIds.get(`pending:${relation.contentHash}`);
        if (invalidatedById === undefined) {
          // Every accepted relation is inserted above, so this id must exist.
          // Fail the transaction rather than persist a dangling reference.
          throw new Error(
            `Missing inserted fact id for content hash ${relation.contentHash}`,
          );
        }
        await tx.invalidateFact({
          factId: resolve(relation.target),
          invalidAt: relation.candidate.validAt ?? now,
          invalidatedById,
        });
      }
    }
  });

  let entityStats: EntityLinkStats = {
    linked: 0,
    created: 0,
    aliased: 0,
  };
  const factIdToCandidates = new Map<string, CandidateEntity[]>();
  for (const relation of acceptedRelations) {
    const factId = realIds.get(`pending:${relation.contentHash}`);
    if (factId !== undefined && relation.candidate.entities.length > 0) {
      factIdToCandidates.set(factId, relation.candidate.entities);
    }
  }
  if (factIdToCandidates.size > 0) {
    try {
      entityStats = await resolveAndLinkEntities(
        deps,
        episode.organizationId,
        factIdToCandidates,
      );
    } catch (error) {
      deps.log({
        event: isCancellation(error, deps.signal)
          ? 'entity_link_cancelled'
          : 'entity_link_failed',
        ...errorClass(error),
      });
    }
  }

  const committed = {
    new: relations.filter((relation) => relation.verdict === 'NEW').length,
    duplicate: relations.filter((relation) => relation.verdict === 'DUPLICATE')
      .length,
    updated: relations.filter((relation) => relation.verdict === 'UPDATES')
      .length,
    contradicted: relations.filter(
      (relation) => relation.verdict === 'CONTRADICTS',
    ).length,
  };
  deps.log({ event: 'ingest_commit', ...committed, entities: entityStats });
  return {
    triagedIn: true,
    candidates: candidates.length,
    committed,
    entities: entityStats,
    tokens,
  };
}
