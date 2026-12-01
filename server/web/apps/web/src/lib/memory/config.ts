import type { MemoryConfigSnapshot } from '@canopy/memory-engine';
import { isOrganizationMemoryEnabled } from '@/lib/feature-flags/organization-memory';

const CACHE_TTL_MS = 60_000;
// Upper bound on distinct orgs held in the process-local cache. Prevents the
// map from growing without limit as new orgIds are queried over the process
// lifetime; the oldest entry is evicted once the bound is reached.
const CACHE_MAX_ENTRIES = 1024;

interface CacheEntry {
  expiresAt: number;
  value: MemoryConfigSnapshot;
}

const cache = new Map<number, CacheEntry>();

function isFlagEnabled(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

/**
 * Optional operational tuning: when set to a finite number > 0, search skips
 * the reranker network round trip whenever the top cosine score clears
 * `tauCosine` by at least this margin. Anything else (unset, empty, NaN,
 * non-positive) disables skipping. Read from the environment on every snapshot
 * build so tests can change it without reloading this module. Deployed changes
 * still require updating the pod environment and restarting the pod.
 */
function parseRerankSkipCosineMargin(): number | null {
  const raw = process.env.MEMORY_RERANK_SKIP_COSINE_MARGIN;
  if (raw === undefined || raw.trim() === '') return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Optional reranker-outage cosine gate: when set to a finite number strictly
 * between 0 and 1, searches whose reranker call failed gate on vector cosine
 * at this threshold instead of failing closed. Anything else (unset, empty,
 * NaN, out of range) disables the outage gate. Read from the environment on
 * every snapshot build like the rerank-skip margin so tests can change it
 * without reloading this module. Deployed changes still require updating the
 * pod environment and restarting the pod.
 */
function parseTauCosineOutage(): number | null {
  const raw = process.env.MEMORY_TAU_COSINE_OUTAGE;
  if (raw === undefined || raw.trim() === '') return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 && parsed < 1 ? parsed : null;
}

/**
 * Operational kill switch: when set, ingestion should stop claiming work even
 * while search keeps serving. Callers gate ingest on this.
 */
export function isMemoryIngestPaused(): boolean {
  return isFlagEnabled(process.env.MEMORY_INGEST_PAUSED);
}

/**
 * Global ingestion gate. Organization rollout is evaluated separately through
 * the server-only LaunchDarkly organization-memory flag.
 */
export function isMemoryIngestActive(): boolean {
  return !isMemoryIngestPaused();
}

/**
 * Hard gate for the judged auto-calibration loop (CAN-1968):
 * daily LLM-judged injection sampling spends judge-model tokens, so it stays
 * OFF unless MEMORY_AUTO_CALIBRATION_ENABLED is explicitly '1' or 'true'.
 * Read from the environment on every call so each worker pass re-evaluates
 * it without a process restart.
 */
export function isMemoryAutoCalibrationEnabled(): boolean {
  return isFlagEnabled(process.env.MEMORY_AUTO_CALIBRATION_ENABLED);
}

/**
 * Opt-in for the calibration loop to APPLY its recommendation to the global
 * memory config (one bounded step per worker pass; see auto-calibration.ts).
 * Separate from the judging flag so an environment can measure without
 * self-tuning.
 */
export function isMemoryAutoCalibrationApplyEnabled(): boolean {
  return isFlagEnabled(process.env.MEMORY_AUTO_CALIBRATION_APPLY);
}

/**
 * Hard gate for the usefulness judge worker pass (CAN-2253): judging
 * delivered injections against their turn transcripts spends judge-model
 * tokens, so it stays OFF unless MEMORY_USEFULNESS_JUDGE_ENABLED is
 * explicitly '1' or 'true'. Read from the environment on every call so each
 * worker pass re-evaluates it without a process restart.
 */
export function isMemoryUsefulnessJudgeEnabled(): boolean {
  return isFlagEnabled(process.env.MEMORY_USEFULNESS_JUDGE_ENABLED);
}

/**
 * Whether an organization may serve memory search right now: it is a live,
 * non-Personal organization and the server-only organization-memory rollout
 * flag is on for it. This is the chokepoint the search/delivered/feedback
 * routes all call.
 *
 * The numeric id stays in the signature for callers and for policy checks that
 * key on the internal id when the lifecycle schema lands later in the stack.
 */
export async function isMemorySearchAllowed(
  organizationId: number,
  organizationExternalId: string,
): Promise<boolean> {
  const { prisma } = await import('@/lib/prisma');
  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { personalOwnerUserId: true, deletedAt: true },
  });
  if (
    !organization ||
    organization.deletedAt != null ||
    organization.personalOwnerUserId != null
  )
    return false;
  return isOrganizationMemoryEnabled(organizationExternalId);
}

export async function getMemoryConfig(
  orgId: number,
): Promise<MemoryConfigSnapshot> {
  const cached = cache.get(orgId);
  if (cached !== undefined && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  const { prisma } = await import('@/lib/prisma');
  const rows = await prisma.memoryConfig.findMany({
    where: { id: { in: [0, orgId] } },
  });
  const global = rows.find((row) => row.id === 0);
  if (global === undefined) {
    throw new Error('Global memory configuration row is missing');
  }
  const organization = rows.find((row) => row.id === orgId);
  const value: MemoryConfigSnapshot = {
    embedderId: organization?.embedderId ?? global.embedderId,
    rerankerId: organization?.rerankerId ?? global.rerankerId,
    tauRerank: organization?.tauRerank ?? global.tauRerank,
    tauCosine: organization?.tauCosine ?? global.tauCosine,
    rerankSkipCosineMargin: parseRerankSkipCosineMargin(),
    tauCosineOutage: parseTauCosineOutage(),
    efSearch: organization?.efSearch ?? global.efSearch,
    triageModel: organization?.triageModel ?? global.triageModel,
    distillModel: organization?.distillModel ?? global.distillModel,
    judgeModel: organization?.judgeModel ?? global.judgeModel,
  };
  // Refresh insertion order (Map preserves it) so the entry counts as most
  // recently used, then evict the oldest entries while over the size bound.
  cache.delete(orgId);
  cache.set(orgId, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return value;
}

export function clearMemoryConfigCache(): void {
  cache.clear();
}
