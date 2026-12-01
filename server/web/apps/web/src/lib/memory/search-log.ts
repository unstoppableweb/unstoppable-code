import { randomUUID } from 'node:crypto';
import {
  MEMORY_CONSTANTS,
  type SearchDiagnostics,
} from '@canopy/memory-engine';
import { encryptSecret, keyedHashHex } from '@/lib/crypto/envelope-encryption';
import { prisma } from '@/lib/prisma';
import { getMemoryConfig } from './config';

/** Domain separator for the keyed query hash stored on MemorySearchLog. */
const QUERY_HASH_CONTEXT = 'memory-search-log-query';

interface LogSearchInput {
  userId: number;
  organizationId: number;
  query: string;
  diagnostics: SearchDiagnostics;
  injectedFactIds: string[];
  truncated: boolean;
}

function parseKeyVersion(value: string): number {
  const match = /^v(\d+)$/.exec(value);
  if (match === null) {
    throw new Error(`Invalid encrypted query key version: ${value}`);
  }
  const parsed = Number(match[1]);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid encrypted query key version: ${value}`);
  }
  return parsed;
}

function roundScores(scores: number[]): number[] {
  return scores
    .slice(0, MEMORY_CONSTANTS.RERANK_CANDIDATES)
    .map((score) => Number(score.toFixed(4)));
}

export interface LogSearchHandle {
  /** Row id generated synchronously; expose it only after `written` commits. */
  searchId: string;
  /** Resolves when the audit row is committed; rejects on write failure. */
  written: Promise<void>;
}

/**
 * Encryption and hashing are cheap CPU and stay synchronous; only the DB
 * round trip (plus the config lookup it needs) runs in the returned `written`
 * promise. Callers that expose `searchId` for a dependent write must await that
 * promise; diagnostics-only callers may handle it in the background. The row
 * id is generated here with `randomUUID()` and passed explicitly —
 * `memory_search_logs.id` has no DB-side default (Prisma supplies the uuid
 * today), so an explicit id is equivalent.
 */
export function logSearch(input: LogSearchInput): LogSearchHandle {
  const aad = `memory-search-log:v1:${input.organizationId}:${input.userId}`;
  const encrypted = encryptSecret(input.query, aad);
  // Pin the keyed query hash to the SAME master-key version as the ciphertext
  // so the single persisted `queryKeyVersion` authoritatively describes both.
  // `keyedHashHex` derives its subkey from that version's master key, so equal
  // queries only collide within one key version; recording the version lets
  // grouping/dedup consumers bucket by it across a SECRET_ENCRYPTION rotation
  // instead of silently treating pre- and post-rotation hashes as distinct.
  const queryKeyVersion = parseKeyVersion(encrypted.keyVersion);
  const queryHash = keyedHashHex(
    input.query,
    QUERY_HASH_CONTEXT,
    process.env,
    encrypted.keyVersion,
  );
  // Every lane counts — a graph-only retrieval still produces candidates, and
  // missing it here would record a rerankerId for searches where reranking
  // never ran, erasing the reranker-degradation signal.
  const hasCandidates =
    input.diagnostics.laneCounts.vector > 0 ||
    input.diagnostics.laneCounts.fts > 0 ||
    input.diagnostics.laneCounts.trigram > 0 ||
    input.diagnostics.laneCounts.graph > 0;
  const searchId = randomUUID();

  const written = (async (): Promise<void> => {
    const config = await getMemoryConfig(input.organizationId);
    await prisma.memorySearchLog.create({
      data: {
        id: searchId,
        organizationId: input.organizationId,
        userId: input.userId,
        queryTextEncrypted: encrypted.envelope,
        queryKeyVersion,
        queryHash,
        embedderId: config.embedderId,
        rerankerId:
          !hasCandidates || input.diagnostics.rerankUsed
            ? config.rerankerId
            : null,
        // laneErrors/shadow are additive keys inside the existing top_scores
        // jsonb (no migration): they appear only when the diagnostics carry
        // them, so rows logged without them keep today's exact shape.
        topScores: {
          rerank: roundScores(input.diagnostics.topScores.rerank),
          cosine: roundScores(input.diagnostics.topScores.cosine),
          rrf: roundScores(input.diagnostics.topScores.rrf),
          ...(input.diagnostics.laneErrors === undefined
            ? {}
            : { laneErrors: input.diagnostics.laneErrors }),
          ...(input.diagnostics.laneErrorClasses === undefined
            ? {}
            : { laneErrorClasses: input.diagnostics.laneErrorClasses }),
          ...(input.diagnostics.rerankError === undefined
            ? {}
            : { rerankError: input.diagnostics.rerankError }),
          ...(input.diagnostics.cosineShadow === undefined
            ? {}
            : { shadow: input.diagnostics.cosineShadow }),
        },
        injectedFactIds: input.injectedFactIds,
        gatePassed: input.diagnostics.gatePassed,
        truncated: input.truncated,
        latencyMs: Math.round(input.diagnostics.latencyMs),
      },
    });
  })();
  return { searchId, written };
}

export const searchLogTestUtils = { parseKeyVersion, roundScores };
