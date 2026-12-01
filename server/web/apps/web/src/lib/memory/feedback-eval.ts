import type { LlmJson, MemoryEvalPairInput } from '@canopy/memory-engine';
import { decryptSecret } from '@/lib/crypto/envelope-encryption';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { getMemoryConfig } from './config';
import { encryptEvalPairQuery } from './eval-pair-crypto';
import {
  FEEDBACK_EVAL_SLICE,
  FEEDBACK_NEGATIVE_EVAL_SLICE,
  FEEDBACK_NEGATIVE_REJECTED_SLICE,
} from './eval-slices';
import { GatewayLlmJson } from './llm';

const logger = loggerFor('memory-feedback-eval');

export {
  FEEDBACK_EVAL_SLICE,
  FEEDBACK_NEGATIVE_EVAL_SLICE,
  FEEDBACK_NEGATIVE_REJECTED_SLICE,
};

const DEFAULT_MAX_LIKES = 200;

/** Candidate search logs examined per negative-mining run. */
export const NEGATIVE_MINE_MAX_LOGS_PER_RUN = 25;

export interface DeriveFeedbackEvalPairsOptions {
  signal?: AbortSignal;
  /** Newest like-feedback rows considered per run. */
  maxLikes?: number;
}

export interface SyncFeedbackEvalPairsResult {
  derived: number;
  created: number;
  /** Existing rows whose expectedFactIds were widened by newer likes. */
  updated: number;
}

/**
 * A derived pair plus the provenance persistence needs: the originating
 * user (erasure cascade + encryption AAD scope), the source log's keyed
 * query hash (stable dedupe identity — the stored query text is encrypted
 * with a random per-row salt, so plaintext equality cannot dedupe it), and
 * the source log's createdAt (the worker anchors the retention TTL on it so
 * the derived copy never outlives the source search's own window).
 */
export interface DerivedFeedbackEvalPair extends MemoryEvalPairInput {
  sourceUserId: number;
  queryHash: string;
  sourceLogCreatedAt: Date;
}

const SEARCH_LOG_SELECT = {
  queryTextEncrypted: true,
  queryKeyVersion: true,
  queryHash: true,
  userId: true,
  createdAt: true,
} as const;

function decryptQueryText(
  organizationId: number,
  log: {
    queryTextEncrypted: string;
    queryKeyVersion: number;
    userId: number;
  },
): string | null {
  try {
    return decryptSecret(
      log.queryTextEncrypted,
      `v${log.queryKeyVersion}`,
      `memory-search-log:v1:${organizationId}:${log.userId}`,
    );
  } catch (error) {
    // A rotated-away key version or tampered row: skip the pair rather than
    // failing the whole mining run.
    logger.warn('Skipping feedback eval pair: query decryption failed', {
      organizationId,
      error,
    });
    return null;
  }
}

/**
 * Turn "like" feedback into labeled retrieval pairs: pair the liked facts
 * with the decrypted query text of the search that injected them. Rows
 * carrying the exact `searchLogId` link (recorded at feedback time,
 * CAN-1812) join that log directly; older rows with a null link fall back to
 * the most recent same-user search (at or before the feedback) whose
 * injection included the fact. Dislikes are deliberately not represented
 * here — they feed suppression and the negative miner instead.
 *
 * Likes are aggregated per originating search (queryHash) BEFORE pairs are
 * built: ONE pair per query whose expectedFactIds is the union of every
 * liked fact attributed to that search. Calibration scores an observation
 * useful only when the TOP injected fact is in its expected set, so
 * splitting a multi-like search into sibling single-fact rows would let at
 * most one sibling ever count as useful and structurally depress precision
 * at every tau — the same one-observation-per-query invariant the near-miss
 * miner keeps for `feedback_judge` rows.
 */
export async function deriveFeedbackEvalPairs(
  organizationId: number,
  options: DeriveFeedbackEvalPairsOptions = {},
): Promise<DerivedFeedbackEvalPair[]> {
  const { signal } = options;
  signal?.throwIfAborted();
  signal?.throwIfAborted();
  const likes = await prisma.memoryFactFeedback.findMany({
    where: { organizationId, rating: 'LIKE' },
    orderBy: { createdAt: 'desc' },
    take: options.maxLikes ?? DEFAULT_MAX_LIKES,
    select: {
      userId: true,
      factId: true,
      createdAt: true,
      searchLogId: true,
    },
  });

  // queryHash is stable per (query, key version), so it groups likes born
  // from the same search — and dedupes repeat likes of the same fact —
  // without decrypting first.
  const groups = new Map<
    string,
    { pair: DerivedFeedbackEvalPair; factIds: Set<string> }
  >();
  for (const like of likes) {
    signal?.throwIfAborted();
    // The exact join re-checks everything the fallback heuristic proves:
    // same org (defense in depth — recordFactFeedback only links same-org
    // logs, but a mismatched row must not leak another org's query text),
    // same user, and the liked fact actually among the log's injected facts.
    // Without the user+fact constraints, a member could pair an arbitrary
    // same-org search log id with an arbitrary fact id at feedback time and
    // mint a false calibration observation.
    const log =
      like.searchLogId !== null
        ? await prisma.memorySearchLog.findFirst({
            where: {
              id: like.searchLogId,
              organizationId,
              userId: like.userId,
              injectedFactIds: { has: like.factId },
            },
            select: SEARCH_LOG_SELECT,
          })
        : await prisma.memorySearchLog.findFirst({
            where: {
              organizationId,
              userId: like.userId,
              injectedFactIds: { has: like.factId },
              createdAt: { lte: like.createdAt },
            },
            orderBy: { createdAt: 'desc' },
            select: SEARCH_LOG_SELECT,
          });
    if (log === null) continue;
    const group = groups.get(log.queryHash);
    if (group !== undefined) {
      if (!group.factIds.has(like.factId)) {
        group.factIds.add(like.factId);
        group.pair.expectedFactIds.push(like.factId);
      }
      continue;
    }
    const queryText = decryptQueryText(organizationId, log);
    if (queryText === null) continue;
    groups.set(log.queryHash, {
      pair: {
        slice: FEEDBACK_EVAL_SLICE,
        queryText,
        expectedFactIds: [like.factId],
        sourceUserId: log.userId,
        queryHash: log.queryHash,
        sourceLogCreatedAt: log.createdAt,
      },
      factIds: new Set([like.factId]),
    });
  }
  return [...groups.values()].map((group) => group.pair);
}

/**
 * Persist derived pairs into memory_eval_pairs, one row per originating
 * search: dedupe/idempotence keys on the queryHash marker in sourceNote —
 * never on expectedFactIds equality, which would mint a sibling row every
 * time a later like widened the derived set. Append-only like the feedback
 * source, with ONE deliberate exception: when the query's existing row holds
 * a subset of the freshly derived fact ids (an earlier run saw only the
 * first like), the row's expectedFactIds is widened in place to the union
 * instead of inserting a sibling — derived rows are regeneratable mining
 * artifacts, sibling rows would violate the one-observation-per-query
 * invariant calibration depends on, and the sourceNote marker stays stable
 * across the update. Stored rows keep the search-log protections: query text
 * is envelope-encrypted under the eval-pair AAD, the originating user is
 * recorded for the erasure cascade, and the worker sweeps derived rows on
 * the search-log TTL anchored to the SOURCE log's createdAt (recorded as
 * sourceLogCreatedAt), so a copy minted from an old log never outlives the
 * source search's own window.
 */
export async function syncFeedbackEvalPairs(
  organizationId: number,
  options: DeriveFeedbackEvalPairsOptions = {},
): Promise<SyncFeedbackEvalPairsResult> {
  const { signal } = options;
  signal?.throwIfAborted();
  signal?.throwIfAborted();
  const pairs = await deriveFeedbackEvalPairs(organizationId, options);
  let created = 0;
  let updated = 0;
  for (const pair of pairs) {
    signal?.throwIfAborted();
    // Dedupe by the keyed query hash marker, never by stored query text:
    // encryption salts every envelope, so equal queries produce different
    // ciphertexts and only the hash is a stable identity.
    signal?.throwIfAborted();
    const existing = await prisma.memoryEvalPair.findFirst({
      where: {
        organizationId,
        slice: pair.slice,
        sourceNote: { contains: `[queryHash ${pair.queryHash}]` },
      },
      select: { id: true, expectedFactIds: true },
    });
    if (existing !== null) {
      // Widen in place, never insert a sibling: the union keeps the existing
      // ids' order and appends newly liked facts. When nothing new was
      // derived the row is left untouched.
      const known = new Set(existing.expectedFactIds);
      const missing = pair.expectedFactIds.filter((id) => !known.has(id));
      if (missing.length === 0) continue;
      signal?.throwIfAborted();
      await prisma.memoryEvalPair.update({
        where: { id: existing.id },
        data: { expectedFactIds: [...existing.expectedFactIds, ...missing] },
      });
      updated += 1;
      continue;
    }
    const encrypted = encryptEvalPairQuery(
      pair.queryText,
      organizationId,
      pair.sourceUserId,
    );
    // organizationId scopes the pair so evaluator reads for one org never
    // see another org's queries/fact ids (curated global slices stay null).
    signal?.throwIfAborted();
    await prisma.memoryEvalPair.create({
      data: {
        organizationId,
        createdByUserId: pair.sourceUserId,
        slice: pair.slice,
        queryText: encrypted.queryText,
        queryKeyVersion: encrypted.queryKeyVersion,
        expectedFactIds: pair.expectedFactIds,
        sourceNote: `auto-derived from user like feedback (org ${organizationId}) [queryHash ${pair.queryHash}]`,
        sourceLogCreatedAt: pair.sourceLogCreatedAt,
      },
    });
    created += 1;
  }
  return { derived: pairs.length, created, updated };
}

interface NegativeCandidateLogRow {
  id: string;
  query_text_encrypted: string;
  query_key_version: number;
  query_hash: string;
  user_id: number;
  injected_fact_ids: string[];
  created_at: Date;
}

const NEGATIVE_JUDGE_SYSTEM_PROMPT = `You audit an organizational memory retrieval system. A user searched; the
system injected stored facts into their session; every injected fact later
drew net-negative user feedback. Decide whether ANY of the injected facts (or
the organization's stored memory generally) was actually relevant to the
query. Answer anyRelevant=false only when the retrieval should have stayed
completely silent for this query. Respond with JSON matching the schema.`;

const NEGATIVE_JUDGE_SCHEMA = {
  type: 'object',
  properties: { anyRelevant: { type: 'boolean' } },
  required: ['anyRelevant'],
  additionalProperties: false,
} as const;

interface NegativeJudgeResponse {
  anyRelevant: boolean;
}

function negativeSourceNote(queryHash: string): string {
  return `auto-mined negative: all injected facts net-disliked, judge confirmed silence [queryHash ${queryHash}]`;
}

function negativeRejectedSourceNote(queryHash: string): string {
  return `auto-mined negative candidate rejected: judge found a relevant injected fact [queryHash ${queryHash}]`;
}

export interface MineNegativeEvalPairsOptions {
  signal?: AbortSignal;
  /** Candidate search logs examined per run. */
  maxLogs?: number;
  /** Injected for tests; defaults to the shared AI Gateway JSON client. */
  llm?: LlmJson;
}

export interface MineNegativeEvalPairsResult {
  scanned: number;
  judged: number;
  created: number;
  /** Judge-rejected candidates marked processed without creating a pair. */
  rejected: number;
}

/**
 * Mine `feedback_negative` pairs (empty expectedFactIds = retrieval should
 * stay silent) from searches whose gate opened but whose EVERY injected fact
 * now carries net-negative latest-vote feedback. Each candidate is verified
 * by the LLM judge before insert so a query is only labeled negative when
 * nothing relevant should have fired. Idempotent: EVERY judged outcome
 * writes a queryHash-tagged row — a `feedback_negative` pair when the judge
 * confirms silence, a text-free `feedback_negative_rejected` marker when it
 * finds a relevant fact — so a candidate is decrypted and judged (a paid LLM
 * call) at most once. Mirroring mineNearMissEvalPairs, processed hashes are
 * excluded in SQL BEFORE the LIMIT so a fully processed newest window never
 * fills the per-run cap and starves older eligible logs.
 */
export async function mineNegativeEvalPairs(
  organizationId: number,
  options: MineNegativeEvalPairsOptions = {},
): Promise<MineNegativeEvalPairsResult> {
  const { signal } = options;
  signal?.throwIfAborted();
  const maxLogs = options.maxLogs ?? NEGATIVE_MINE_MAX_LOGS_PER_RUN;
  const llm = options.llm ?? new GatewayLlmJson();
  signal?.throwIfAborted();
  const config = await getMemoryConfig(organizationId);
  // Latest rated row per (fact, user) — the same effective-vote semantics as
  // PrismaMemoryStore.listSuppressedFactIds — then net dislikes per fact.
  // A log qualifies only when every injected fact is net-negative (>= 1).
  // Already-judged query hashes (created pairs AND rejected markers) are
  // excluded BEFORE the LIMIT, mirroring mineNearMissEvalPairs: a fully
  // processed newest window must not repeatedly fill the cap and starve
  // older eligible logs that have never been judged.
  signal?.throwIfAborted();
  const rows = await prisma.$queryRaw<NegativeCandidateLogRow[]>`
    WITH latest_vote AS (
      SELECT DISTINCT ON (feedback.fact_id, feedback.user_id)
        feedback.fact_id, feedback.rating
      FROM memory_fact_feedback feedback
      WHERE feedback.organization_id = ${organizationId}
        AND feedback.rating IS NOT NULL
      ORDER BY feedback.fact_id, feedback.user_id,
        feedback.created_at DESC, feedback.id DESC
    ), net AS (
      SELECT latest_vote.fact_id,
             SUM(CASE WHEN latest_vote.rating = 'DISLIKE' THEN 1 ELSE -1 END)
               AS net_dislikes
      FROM latest_vote
      GROUP BY latest_vote.fact_id
    )
    SELECT log.id, log.query_text_encrypted, log.query_key_version,
           log.query_hash, log.user_id, log.injected_fact_ids, log.created_at
    FROM memory_search_logs log
    WHERE log.organization_id = ${organizationId}
      AND log.gate_passed = true
      AND cardinality(log.injected_fact_ids) > 0
      AND NOT EXISTS (
        SELECT 1
        FROM unnest(log.injected_fact_ids) AS injected(fact_id)
        LEFT JOIN net ON net.fact_id = injected.fact_id
        WHERE COALESCE(net.net_dislikes, 0) < 1
      )
      AND NOT EXISTS (
        SELECT 1 FROM memory_eval_pairs pair
        WHERE pair.organization_id = ${organizationId}
          AND pair.slice IN (${FEEDBACK_NEGATIVE_EVAL_SLICE}, ${FEEDBACK_NEGATIVE_REJECTED_SLICE})
          AND pair.source_note LIKE '%[queryHash ' || log.query_hash || ']%'
      )
    ORDER BY log.created_at DESC
    LIMIT ${maxLogs}
  `;

  const result: MineNegativeEvalPairsResult = {
    scanned: rows.length,
    judged: 0,
    created: 0,
    rejected: 0,
  };
  const seenHashes = new Set<string>();
  for (const row of rows) {
    signal?.throwIfAborted();
    if (seenHashes.has(row.query_hash)) continue;
    seenHashes.add(row.query_hash);
    // The SQL above already excludes processed hashes (created pairs and
    // rejected markers alike); this re-check guards the window between
    // enumeration and judging against a concurrent pass mining the same
    // query, mirroring mineNearMissEvalPairs.
    signal?.throwIfAborted();
    const alreadyMined = await prisma.memoryEvalPair.findFirst({
      where: {
        organizationId,
        slice: {
          in: [FEEDBACK_NEGATIVE_EVAL_SLICE, FEEDBACK_NEGATIVE_REJECTED_SLICE],
        },
        sourceNote: { contains: `[queryHash ${row.query_hash}]` },
      },
      select: { id: true },
    });
    if (alreadyMined !== null) continue;
    const queryText = decryptQueryText(organizationId, {
      queryTextEncrypted: row.query_text_encrypted,
      queryKeyVersion: row.query_key_version,
      userId: row.user_id,
    });
    if (queryText === null) continue;
    signal?.throwIfAborted();
    const facts = await prisma.memoryFact.findMany({
      where: { id: { in: row.injected_fact_ids }, organizationId },
      select: { factText: true },
    });
    if (facts.length === 0) continue;
    signal?.throwIfAborted();
    const verdict = await llm.complete<NegativeJudgeResponse>({
      model: config.judgeModel,
      system: NEGATIVE_JUDGE_SYSTEM_PROMPT,
      user: [
        `Search query:\n${queryText}`,
        'Injected facts (all net-disliked):',
        ...facts.map((fact, index) => `[${index}] ${fact.factText}`),
      ].join('\n\n'),
      signal,
      schema: NEGATIVE_JUDGE_SCHEMA,
    });
    signal?.throwIfAborted();
    result.judged += 1;
    if (verdict.value.anyRelevant) {
      // Judge-rejected candidate: some injected fact WAS relevant, so no
      // negative pair exists — but the verdict must still be recorded or the
      // next pass would re-decrypt and re-judge the same log forever. The
      // marker row stores no query text (empty, queryKeyVersion null), only
      // the queryHash tag the SQL exclusion matches; provenance mirrors real
      // pairs so erasure cascade and the source-anchored sweep apply.
      signal?.throwIfAborted();
      await prisma.memoryEvalPair.create({
        data: {
          organizationId,
          createdByUserId: row.user_id,
          slice: FEEDBACK_NEGATIVE_REJECTED_SLICE,
          queryText: '',
          expectedFactIds: [],
          sourceNote: negativeRejectedSourceNote(row.query_hash),
          sourceLogCreatedAt: row.created_at,
        },
      });
      result.rejected += 1;
      continue;
    }
    const encrypted = encryptEvalPairQuery(
      queryText,
      organizationId,
      row.user_id,
    );
    signal?.throwIfAborted();
    await prisma.memoryEvalPair.create({
      data: {
        organizationId,
        createdByUserId: row.user_id,
        slice: FEEDBACK_NEGATIVE_EVAL_SLICE,
        queryText: encrypted.queryText,
        queryKeyVersion: encrypted.queryKeyVersion,
        expectedFactIds: [],
        sourceNote: negativeSourceNote(row.query_hash),
        sourceLogCreatedAt: row.created_at,
      },
    });
    result.created += 1;
  }
  return result;
}
