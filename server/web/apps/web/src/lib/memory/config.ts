import type { MemoryConfigSnapshot } from '@canopy/memory-engine';
import { isOrganizationMemoryEnabled } from '@/lib/feature-flags/organization-memory';

const CACHE_TTL_MS = 60_000;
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

function parseRerankSkipCosineMargin(): number | null {
  const raw = process.env.MEMORY_RERANK_SKIP_COSINE_MARGIN;
  if (raw === undefined || raw.trim() === '') return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function parseTauCosineOutage(): number | null {
  const raw = process.env.MEMORY_TAU_COSINE_OUTAGE;
  if (raw === undefined || raw.trim() === '') return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 && parsed < 1 ? parsed : null;
}

export function isMemoryIngestPaused(): boolean {
  return isFlagEnabled(process.env.MEMORY_INGEST_PAUSED);
}

export function isMemoryIngestActive(): boolean {
  return !isMemoryIngestPaused();
}

export function isMemoryAutoCalibrationEnabled(): boolean {
  return isFlagEnabled(process.env.MEMORY_AUTO_CALIBRATION_ENABLED);
}

export function isMemoryAutoCalibrationApplyEnabled(): boolean {
  return isFlagEnabled(process.env.MEMORY_AUTO_CALIBRATION_APPLY);
}

export function isMemoryUsefulnessJudgeEnabled(): boolean {
  return isFlagEnabled(process.env.MEMORY_USEFULNESS_JUDGE_ENABLED);
}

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
