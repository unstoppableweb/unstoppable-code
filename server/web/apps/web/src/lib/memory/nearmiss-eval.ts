import type { LlmJson, RetrievalResult } from '@canopy/memory-engine';
import { decryptSecret } from '@/lib/crypto/envelope-encryption';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { getMemoryConfig } from './config';
import { getMemoryEngine } from './engine';
import { encryptEvalPairQuery } from './eval-pair-crypto';
import {
  FEEDBACK_JUDGE_EVAL_SLICE,
  FEEDBACK_NEGATIVE_EVAL_SLICE,
} from './eval-slices';
import { GatewayLlmJson } from './llm';

const logger = loggerFor('memory-nearmiss-eval');

export { FEEDBACK_JUDGE_EVAL_SLICE };

/** Near-miss search logs examined per mining run. */
export const NEARMISS_MINE_MAX_LOGS_PER_RUN = 25;
/** Top retrieval candidates shown to the judge per near-miss query. */
export const NEARMISS_JUDGE_CANDIDATES = 5;

/**
 * The retrieval surface the miner replays queries through. Matches
 * `MemoryEngine.retrieve`; injected so tests can script candidates.
 */
export interface NearMissRetriever {
  retrieve(
    query: {
      organizationId: number;
      text: string;
    },
    options?: { signal?: AbortSignal },
  ): Promise<RetrievalResult>;
}

const NEARMISS_JUDGE_SYSTEM_PROMPT = `You audit an organizational memory retrieval system. A user searched and the
confidence gate stayed CLOSED, so nothing was injected — but candidate facts
existed. Given the query and the current top candidate facts, list the indexes
of candidates that are CLEARLY relevant to the query (facts a teammate would
genuinely want surfaced for it). Be strict: partial topic overlap alone is not
clear relevance. Return an empty array when no candidate is clearly relevant.
Respond with JSON matching the schema.`;

const NEARMISS_JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    relevantIndexes: { type: 'array', items: { type: 'integer' } },
  },
  required: ['relevantIndexes'],
  additionalProperties: false,
} as const;

interface NearMissJudgeResponse {
  relevantIndexes: number[];
}

interface NearMissLogRow {
  id: string;
  query_text_encrypted: string;
  query_key_version: number;
  query_hash: string;
  user_id: number;
  created_at: Date;
}

function queryHashTag(queryHash: string): string {
  return `[queryHash ${queryHash}]`;
}

export interface MineNearMissEvalPairsOptions {
  signal?: AbortSignal;
  /** Near-miss search logs examined per run. */
  maxLogs?: number;
  /** Injected for tests; defaults to the shared AI Gateway JSON client. */
  llm?: LlmJson;
  /** Injected for tests; defaults to the singleton memory engine. */
  retriever?: NearMissRetriever;
}

export interface MineNearMissEvalPairsResult {
  scanned: number;
  judged: number;
  positivesCreated: number;
  negativesCreated: number;
}

/**
 * Censoring fix for feedback-driven calibration: users can only rate facts
 * that were injected, so gate false-negatives (relevant fact retrieved but
 * gate closed) never appear in feedback. This miner samples recent search
 * logs where the gate stayed closed while candidates existed and asks the
 * LLM judge about them. A query with clearly relevant candidates becomes ONE
 * positive `feedback_judge` pair listing every relevant fact; a query with no
 * relevant candidate becomes a `feedback_negative` pair (retrieval should
 * stay silent).
 *
 * Search logs persist only score arrays for candidates — not their fact ids
 * (`injectedFactIds` is empty for closed-gate logs) — so the miner re-runs
 * retrieval on the decrypted query and judges the CURRENT candidates.
 *
 * Idempotent: every insert carries a queryHash tag in sourceNote which later
 * runs use as a processed marker; repeat logs for the same query are skipped
 * within and across runs. Decrypt failures skip the log.
 */
export async function mineNearMissEvalPairs(
  organizationId: number,
  options: MineNearMissEvalPairsOptions = {},
): Promise<MineNearMissEvalPairsResult> {
  const { signal } = options;
  signal?.throwIfAborted();
  const maxLogs = options.maxLogs ?? NEARMISS_MINE_MAX_LOGS_PER_RUN;
  const llm = options.llm ?? new GatewayLlmJson();
  const retriever = options.retriever ?? getMemoryEngine();
  signal?.throwIfAborted();
  const config = await getMemoryConfig(organizationId);
  // Closed gate with a non-empty rrf score array ⇔ candidates existed
  // (topScores.rrf carries one entry per merged candidate). Already-mined
  // query hashes are excluded BEFORE the LIMIT: a fully processed newest
  // window must not repeatedly fill the cap and starve older eligible
  // near-miss logs that have never been judged.
  signal?.throwIfAborted();
  const rows = await prisma.$queryRaw<NearMissLogRow[]>`
    SELECT log.id, log.query_text_encrypted, log.query_key_version,
           log.query_hash, log.user_id, log.created_at
    FROM memory_search_logs log
    WHERE log.organization_id = ${organizationId}
      AND log.gate_passed = false
      AND jsonb_array_length(log.top_scores->'rrf') > 0
      AND NOT EXISTS (
        SELECT 1 FROM memory_eval_pairs pair
        WHERE pair.organization_id = ${organizationId}
          AND pair.slice IN (${FEEDBACK_JUDGE_EVAL_SLICE}, ${FEEDBACK_NEGATIVE_EVAL_SLICE})
          AND pair.source_note LIKE '%[queryHash ' || log.query_hash || ']%'
      )
    ORDER BY log.created_at DESC
    LIMIT ${maxLogs}
  `;

  const result: MineNearMissEvalPairsResult = {
    scanned: rows.length,
    judged: 0,
    positivesCreated: 0,
    negativesCreated: 0,
  };
  const seenHashes = new Set<string>();
  for (const row of rows) {
    signal?.throwIfAborted();
    if (seenHashes.has(row.query_hash)) continue;
    seenHashes.add(row.query_hash);
    // The SQL above already excludes processed hashes; this re-check guards
    // the window between enumeration and judging against a concurrent pass
    // mining the same query.
    signal?.throwIfAborted();
    const alreadyMined = await prisma.memoryEvalPair.findFirst({
      where: {
        organizationId,
        slice: {
          in: [FEEDBACK_JUDGE_EVAL_SLICE, FEEDBACK_NEGATIVE_EVAL_SLICE],
        },
        sourceNote: { contains: queryHashTag(row.query_hash) },
      },
      select: { id: true },
    });
    if (alreadyMined !== null) continue;
    let queryText: string;
    try {
      queryText = decryptSecret(
        row.query_text_encrypted,
        `v${row.query_key_version}`,
        `memory-search-log:v1:${organizationId}:${row.user_id}`,
      );
    } catch (error) {
      logger.warn('Skipping near-miss eval pair: query decryption failed', {
        organizationId,
        error,
      });
      continue;
    }
    signal?.throwIfAborted();
    const retrieval = await retriever.retrieve(
      {
        organizationId,
        text: queryText,
      },
      signal ? { signal } : undefined,
    );
    signal?.throwIfAborted();
    const candidates = retrieval.postRerank.slice(0, NEARMISS_JUDGE_CANDIDATES);
    // The corpus may have changed since the logged search; with no current
    // candidates there is nothing to judge, and labeling the query negative
    // on that basis alone would overstate what the judge saw.
    if (candidates.length === 0) continue;
    signal?.throwIfAborted();
    const verdict = await llm.complete<NearMissJudgeResponse>({
      model: config.judgeModel,
      system: NEARMISS_JUDGE_SYSTEM_PROMPT,
      user: [
        `Search query:\n${queryText}`,
        'Candidate facts:',
        ...candidates.map(
          (candidate, index) => `[${index}] ${candidate.factText}`,
        ),
      ].join('\n\n'),
      signal,
      schema: NEARMISS_JUDGE_SCHEMA,
    });
    signal?.throwIfAborted();
    result.judged += 1;
    // The schema only constrains indexes to integers, so a malformed verdict
    // like [99] must be rejected — dropping unresolvable indexes and falling
    // through would record a negative indistinguishable from a genuine
    // all-irrelevant answer. No marker is written, so a later run retries.
    const returnedIndexes = [...new Set(verdict.value.relevantIndexes)];
    const invalidIndexes = returnedIndexes.filter(
      (index) =>
        !Number.isInteger(index) || index < 0 || index >= candidates.length,
    );
    if (invalidIndexes.length > 0) {
      logger.warn(
        'Skipping near-miss eval pair: judge returned out-of-range indexes',
        { organizationId, invalidIndexes, candidates: candidates.length },
      );
      continue;
    }
    const relevant = returnedIndexes
      .map((index) => candidates[index])
      .filter(
        (candidate): candidate is (typeof candidates)[number] =>
          candidate !== undefined,
      );
    const encrypted = encryptEvalPairQuery(
      queryText,
      organizationId,
      row.user_id,
    );
    if (relevant.length === 0) {
      signal?.throwIfAborted();
      await prisma.memoryEvalPair.create({
        data: {
          organizationId,
          createdByUserId: row.user_id,
          slice: FEEDBACK_NEGATIVE_EVAL_SLICE,
          queryText: encrypted.queryText,
          queryKeyVersion: encrypted.queryKeyVersion,
          expectedFactIds: [],
          sourceNote: `auto-mined negative: near-miss candidates all judged irrelevant ${queryHashTag(row.query_hash)}`,
          sourceLogCreatedAt: row.created_at,
        },
      });
      result.negativesCreated += 1;
      continue;
    }
    // One observation per query carrying EVERY relevant fact: calibration
    // scores an observation useful when the top injected fact is in the
    // expected set, so splitting multi-relevant judgments into sibling rows
    // would count a query as failed whenever a different approved fact
    // happened to rank first.
    signal?.throwIfAborted();
    await prisma.memoryEvalPair.create({
      data: {
        organizationId,
        createdByUserId: row.user_id,
        slice: FEEDBACK_JUDGE_EVAL_SLICE,
        queryText: encrypted.queryText,
        queryKeyVersion: encrypted.queryKeyVersion,
        expectedFactIds: relevant.map((candidate) => candidate.factId),
        sourceNote: `auto-mined positive: near-miss candidates judged relevant ${queryHashTag(row.query_hash)}`,
        sourceLogCreatedAt: row.created_at,
      },
    });
    result.positivesCreated += 1;
  }
  return result;
}
