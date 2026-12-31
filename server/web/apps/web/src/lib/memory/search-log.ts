import { randomUUID } from 'node:crypto';
import {
  MEMORY_CONSTANTS,
  type SearchDiagnostics,
} from '@canopy/memory-engine';
import { encryptSecret, keyedHashHex } from '@/lib/crypto/envelope-encryption';
import { prisma } from '@/lib/prisma';
import { getMemoryConfig } from './config';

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
  searchId: string;
  written: Promise<void>;
}

export function logSearch(input: LogSearchInput): LogSearchHandle {
  const aad = `memory-search-log:v1:${input.organizationId}:${input.userId}`;
  const encrypted = encryptSecret(input.query, aad);
  const queryKeyVersion = parseKeyVersion(encrypted.keyVersion);
  const queryHash = keyedHashHex(
    input.query,
    QUERY_HASH_CONTEXT,
    process.env,
    encrypted.keyVersion,
  );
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
