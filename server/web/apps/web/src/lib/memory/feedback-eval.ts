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
import { GatewayLlmJson } from '@/lib/ai-gateway/llm';

const logger = loggerFor('memory-feedback-eval');

export {
  FEEDBACK_EVAL_SLICE,
  FEEDBACK_NEGATIVE_EVAL_SLICE,
  FEEDBACK_NEGATIVE_REJECTED_SLICE,
};

const DEFAULT_MAX_LIKES = 200;

export const NEGATIVE_MINE_MAX_LOGS_PER_RUN = 25;

export interface DeriveFeedbackEvalPairsOptions {
  signal?: AbortSignal;
  maxLikes?: number;
}

export interface SyncFeedbackEvalPairsResult {
  derived: number;
  created: number;
  updated: number;
}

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
    logger.warn('Skipping feedback eval pair: query decryption failed', {
      organizationId,
      error,
    });
    return null;
  }
}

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

  const groups = new Map<
    string,
    { pair: DerivedFeedbackEvalPair; factIds: Set<string> }
  >();
  for (const like of likes) {
    signal?.throwIfAborted();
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
  maxLogs?: number;
  llm?: LlmJson;
}

export interface MineNegativeEvalPairsResult {
  scanned: number;
  judged: number;
  created: number;
  rejected: number;
}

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
