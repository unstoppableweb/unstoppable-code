import { MEMORY_CONSTANTS } from '@canopy/memory-engine';
import {
  DEFAULT_DIGEST_LLM_MAX_REQUESTS_PER_MODEL,
  digestDefaultModel,
  digestLlmAttemptTimeoutMs,
  digestLlmChunkedAttemptTimeoutMs,
  digestLlmChunkedRequestTimeoutMs,
  digestLlmRequestTimeoutMs,
  digestModelProfile,
  digestNarrativeChunkConcurrency,
  digestNarrativeReduceFanIn,
  type DigestModelProfile,
} from './config';

export interface DigestNarrativePlan {
  model: string;
  chunked: boolean;
  chunkCount: number;
  chunkSize: number;
  concurrency: number;
  reduceRounds: number;
  maxGatewayRequests: number;
  candidateTimeoutMs: number;
  requestTimeoutMs: number;
  reduceFanIn: number;
}

const TOPICS_PER_CHUNK_ESTIMATE = 5;
const REQUEST_SLACK = 2;
const MAP_COMPLETION_ATTEMPTS = 2;
const REDUCE_COMPLETION_ATTEMPTS = 2;
const MAX_GATEWAY_REQUESTS_PER_COMPLETION = 2;
const MAX_INTERMEDIATE_THEMES = 4;

export function digestNarrativeIntermediateMaxThemes(
  topicCount: number,
): number {
  return Math.max(
    1,
    Math.min(MAX_INTERMEDIATE_THEMES, Math.floor(topicCount / 2)),
  );
}

function widestIntermediateResult(topicCount: number): number {
  if (topicCount <= 2) return 1;
  return Math.min(
    topicCount - 1,
    digestNarrativeIntermediateMaxThemes(topicCount) + 1,
  );
}

function reduceShape(
  chunkCount: number,
  fanIn: number,
): {
  rounds: number;
  calls: number;
} {
  let width = Math.max(1, chunkCount * TOPICS_PER_CHUNK_ESTIMATE);
  let rounds = 0;
  let calls = 0;
  while (width > fanIn) {
    let nextWidth = 0;
    for (let offset = 0; offset < width; offset += fanIn) {
      nextWidth += widestIntermediateResult(Math.min(fanIn, width - offset));
    }
    calls += Math.ceil(width / fanIn);
    width = nextWidth;
    rounds += 1;
  }
  calls += 1;
  rounds += 1;
  return { rounds, calls };
}

function chunkedPlan(
  totalCount: number,
  model: string,
  env: Record<string, string | undefined>,
  chunkTargetItems: number,
): DigestNarrativePlan {
  const concurrency = Math.max(
    1,
    Math.min(
      digestNarrativeChunkConcurrency(env),
      MEMORY_CONSTANTS.LLM_MAX_CONCURRENCY - 1,
    ),
  );
  const reduceFanIn = digestNarrativeReduceFanIn(env);
  const requestTimeoutMs = digestLlmChunkedRequestTimeoutMs(env);
  const candidateTimeoutMs = digestLlmChunkedAttemptTimeoutMs(env);
  let chunkSize = Math.min(totalCount, chunkTargetItems);
  let chunkCount = Math.ceil(totalCount / chunkSize);
  let reduce = reduceShape(chunkCount, reduceFanIn);
  const availableWaves = Math.max(
    2,
    Math.floor(candidateTimeoutMs / requestTimeoutMs),
  );

  while (
    Math.ceil(chunkCount / concurrency) + reduce.rounds > availableWaves &&
    chunkSize < totalCount
  ) {
    chunkSize = Math.min(totalCount, Math.ceil(chunkSize * 1.5));
    chunkCount = Math.ceil(totalCount / chunkSize);
    reduce = reduceShape(chunkCount, reduceFanIn);
  }

  return {
    model,
    chunked: true,
    chunkCount,
    chunkSize,
    concurrency,
    reduceRounds: reduce.rounds,
    maxGatewayRequests:
      MAX_GATEWAY_REQUESTS_PER_COMPLETION *
        (MAP_COMPLETION_ATTEMPTS * chunkCount +
          REDUCE_COMPLETION_ATTEMPTS * reduce.calls) +
      REQUEST_SLACK,
    candidateTimeoutMs,
    requestTimeoutMs,
    reduceFanIn,
  };
}

export function planDigestNarrativeForModel(
  totalCount: number,
  model: string,
  env: Record<string, string | undefined> = process.env,
  promptCharacters?: number,
  profile: DigestModelProfile = digestModelProfile(model),
): DigestNarrativePlan {
  const normalizedCount = Math.max(0, Math.floor(totalCount));
  const promptFits =
    promptCharacters === undefined ||
    promptCharacters <= profile.singleCallMaxPromptCharacters;
  if (
    normalizedCount === 0 ||
    (normalizedCount <= profile.singleCallMaxItems && promptFits)
  ) {
    return {
      model,
      chunked: false,
      chunkCount: 0,
      chunkSize: 0,
      concurrency: 1,
      reduceRounds: 0,
      maxGatewayRequests: DEFAULT_DIGEST_LLM_MAX_REQUESTS_PER_MODEL,
      candidateTimeoutMs: digestLlmAttemptTimeoutMs(env),
      requestTimeoutMs: digestLlmRequestTimeoutMs(env),
      reduceFanIn: digestNarrativeReduceFanIn(env),
    };
  }
  return chunkedPlan(normalizedCount, model, env, profile.chunkTargetItems);
}

/** Plans for the configured primary model, `DIGEST_LLM_MODEL`. */
export function planDigestNarrative(
  totalCount: number,
  env: Record<string, string | undefined> = process.env,
  promptCharacters?: number,
): DigestNarrativePlan {
  return planDigestNarrativeForModel(
    totalCount,
    digestDefaultModel(env),
    env,
    promptCharacters,
  );
}
