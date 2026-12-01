export const DEFAULT_DIGEST_MIN_TURNS = 5;
export const DEFAULT_DIGEST_MAX_ATTEMPTS = 5;

/**
 * How long a worker's claim on a digest stays exclusive before another worker
 * may reclaim it. A worker that is SIGKILLed, evicted, or OOMs mid-generation
 * cannot release its own claim, so without an expiry the row would sit in
 * `GENERATING` forever: redelivery could claim neither a `PENDING` row nor an
 * unemailed `READY` one and would remain `busy` until the lease or minute
 * recovery makes the work reclaimable.
 *
 * Sized well above a realistic generation (one LLM narrative call plus the
 * rollup query) so a slow-but-alive worker is never raced by a reclaim.
 */
export const DEFAULT_DIGEST_CLAIM_LEASE_MS = 15 * 60 * 1000;

/**
 * Interactive-transaction budget for the insufficient-credits notice, which
 * submits its email event while holding the subject/period advisory lock.
 *
 * MUST stay above `EMAIL_SUBMIT_MAX_TIMEOUT_MS` (10s, `lib/email/email-transport.ts`),
 * the ceiling every email transport's `submit` finishes within.
 * `lib/prisma.ts` constructs its client with no `transactionOptions`, so
 * without this the notice transaction would inherit Prisma's 5s interactive
 * default: a submit taking 5-10s — slow but ultimately SUCCESSFUL — would abort
 * the transaction with P2028 *after* the mail was sent, rolling back the
 * `emailedAt` marker that `alreadyNotified` keys on and letting the retry
 * duplicate the notice. Raise this together with the submit ceiling, never
 * below it.
 */
export const DIGEST_NOTICE_TRANSACTION_TIMEOUT_MS = 20_000;

/**
 * Marks a `lastError` recording that a digest shipped with the deterministic
 * narrative because model generation failed. `docs/digests.md` documents the
 * matching `LIKE '[narrative-fallback]%'` operator query; change both together.
 *
 * It lives here rather than in `digest-service.ts` because it is a contract
 * between two services: `digest-service` writes and composes it, and
 * `fanout-service`'s abandonment sweep must recognize it so a bulk
 * `updateMany` does not overwrite the one fact nothing else records. Sharing
 * the constant is what keeps that from drifting into two string literals.
 *
 * Delimiter-shaped on purpose: the column also stores raw error text, so a
 * plain English prefix would be spoofable by any thrown error beginning with
 * the same words.
 */
export const NARRATIVE_FALLBACK_TAG = '[narrative-fallback]';

/** Separates the durable degradation notice from the reason that settled the row. */
export const DELIVERY_ERROR_SEPARATOR = ' | delivery error: ';

/** Ceiling for every value written to `Digest.lastError`. */
export const DIGEST_LAST_ERROR_MAX_CHARS = 2_000;

/**
 * Headroom the degradation notice leaves for the separator plus a useful
 * prefix of the reason appended after it. Without a reserve the notice could
 * consume the whole budget, so a later composition would either drop the
 * reason entirely or bisect the separator — leaving the two halves
 * unsplittable by the very function the bound exists to protect.
 */
export const DIGEST_LAST_ERROR_REASON_RESERVE =
  DELIVERY_ERROR_SEPARATOR.length + 200;
export const DEFAULT_DIGEST_MODEL = 'openai/gpt-6.1-sol';
export const DEFAULT_DIGEST_MODEL_LADDER = [
  'openai/gpt-6-luna',
  'anthropic/claude-sonnet-5.5',
] as const;
export const DEFAULT_DIGEST_LLM_REQUEST_TIMEOUT_MS = 120_000;
export const DEFAULT_DIGEST_LLM_CHUNKED_REQUEST_TIMEOUT_MS = 90_000;
export const DEFAULT_DIGEST_LLM_ATTEMPT_TIMEOUT_MS = 300_000;
export const DEFAULT_DIGEST_LLM_CHUNKED_ATTEMPT_TIMEOUT_MS = 600_000;
export const DEFAULT_DIGEST_LLM_TOTAL_TIMEOUT_MS = 600_000;
export const DEFAULT_DIGEST_LLM_MAX_MODELS = 3;
export const DEFAULT_DIGEST_LLM_MAX_REQUESTS_PER_MODEL = 2;
export const DEFAULT_DIGEST_NARRATIVE_CHUNK_CONCURRENCY = 3;
export const DEFAULT_DIGEST_NARRATIVE_REDUCE_FAN_IN = 20;

type DigestReasoningEffort = 'low' | 'medium' | 'high';

/** Per-model narrative sizing, output ceiling, and reasoning effort. */
export interface DigestModelProfile {
  singleCallMaxItems: number;
  singleCallMaxPromptCharacters: number;
  chunkTargetItems: number;
  maxOutputTokens: number;
  reasoningEffort: DigestReasoningEffort;
}

export const DEFAULT_DIGEST_MODEL_PROFILE: DigestModelProfile = {
  singleCallMaxItems: 0,
  singleCallMaxPromptCharacters: 100_000,
  chunkTargetItems: 50,
  maxOutputTokens: 32_000,
  reasoningEffort: 'medium',
};

const TUNED_DIGEST_SIZE_PROFILE = {
  singleCallMaxItems: 25,
  singleCallMaxPromptCharacters: 115_000,
  chunkTargetItems: 100,
} as const;

const DIGEST_MODEL_PROFILES: ReadonlyMap<string, DigestModelProfile> = new Map<
  string,
  DigestModelProfile
>([
  [
    'openai/gpt-6.1-sol',
    {
      ...TUNED_DIGEST_SIZE_PROFILE,
      maxOutputTokens: 128_000,
      reasoningEffort: 'low',
    },
  ],
  [
    'openai/gpt-6.2-sol',
    {
      ...TUNED_DIGEST_SIZE_PROFILE,
      maxOutputTokens: 128_000,
      reasoningEffort: 'low',
    },
  ],
  [
    'openai/gpt-6-luna',
    {
      ...TUNED_DIGEST_SIZE_PROFILE,
      maxOutputTokens: 128_000,
      reasoningEffort: 'medium',
    },
  ],
  [
    'anthropic/claude-sonnet-5.5',
    {
      ...TUNED_DIGEST_SIZE_PROFILE,
      maxOutputTokens: 128_000,
      reasoningEffort: 'medium',
    },
  ],
]);

export function digestModelProfile(model: string): DigestModelProfile {
  return DIGEST_MODEL_PROFILES.get(model) ?? DEFAULT_DIGEST_MODEL_PROFILE;
}

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function digestMinTurns(
  env: Record<string, string | undefined> = process.env,
): number {
  return positiveInteger(env.DIGEST_MIN_TURNS, DEFAULT_DIGEST_MIN_TURNS);
}

export function digestMaxAttempts(
  env: Record<string, string | undefined> = process.env,
): number {
  return positiveInteger(env.DIGEST_MAX_ATTEMPTS, DEFAULT_DIGEST_MAX_ATTEMPTS);
}

export function digestClaimLeaseMs(
  env: Record<string, string | undefined> = process.env,
): number {
  return positiveInteger(
    env.DIGEST_CLAIM_LEASE_MS,
    DEFAULT_DIGEST_CLAIM_LEASE_MS,
  );
}

export function digestDefaultModel(
  env: Record<string, string | undefined> = process.env,
): string {
  return env.DIGEST_LLM_MODEL?.trim() || DEFAULT_DIGEST_MODEL;
}

export function digestModelLadder(
  env: Record<string, string | undefined> = process.env,
): string[] {
  const configured = env.DIGEST_LLM_MODEL_LADDER?.split(',')
    .map((model) => model.trim())
    .filter(Boolean);
  const ladder =
    configured && configured.length > 0
      ? [...new Set(configured)]
      : [...DEFAULT_DIGEST_MODEL_LADDER];
  const defaultModel = digestDefaultModel(env);
  return ladder.filter((model) => model !== defaultModel);
}

export function digestLlmAttemptTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  return positiveInteger(
    env.DIGEST_LLM_ATTEMPT_TIMEOUT_MS,
    DEFAULT_DIGEST_LLM_ATTEMPT_TIMEOUT_MS,
  );
}

export function digestLlmRequestTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  return positiveInteger(
    env.DIGEST_LLM_REQUEST_TIMEOUT_MS,
    DEFAULT_DIGEST_LLM_REQUEST_TIMEOUT_MS,
  );
}

export function digestLlmChunkedRequestTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  return positiveInteger(
    env.DIGEST_LLM_CHUNKED_REQUEST_TIMEOUT_MS,
    DEFAULT_DIGEST_LLM_CHUNKED_REQUEST_TIMEOUT_MS,
  );
}

export function digestLlmChunkedAttemptTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  return positiveInteger(
    env.DIGEST_LLM_CHUNKED_ATTEMPT_TIMEOUT_MS,
    DEFAULT_DIGEST_LLM_CHUNKED_ATTEMPT_TIMEOUT_MS,
  );
}

export function digestLlmTotalTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  return positiveInteger(
    env.DIGEST_LLM_TOTAL_TIMEOUT_MS,
    DEFAULT_DIGEST_LLM_TOTAL_TIMEOUT_MS,
  );
}

export function digestLlmMaxModels(
  env: Record<string, string | undefined> = process.env,
): number {
  return Math.min(
    positiveInteger(env.DIGEST_LLM_MAX_MODELS, DEFAULT_DIGEST_LLM_MAX_MODELS),
    3,
  );
}

export function digestNarrativeChunkConcurrency(
  env: Record<string, string | undefined> = process.env,
): number {
  return positiveInteger(
    env.DIGEST_NARRATIVE_CHUNK_CONCURRENCY,
    DEFAULT_DIGEST_NARRATIVE_CHUNK_CONCURRENCY,
  );
}

export function digestNarrativeReduceFanIn(
  env: Record<string, string | undefined> = process.env,
): number {
  return Math.max(
    2,
    positiveInteger(
      env.DIGEST_NARRATIVE_REDUCE_FAN_IN,
      DEFAULT_DIGEST_NARRATIVE_REDUCE_FAN_IN,
    ),
  );
}
