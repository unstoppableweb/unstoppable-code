import { isOrganizationMemoryEnabled } from '@/lib/feature-flags/organization-memory';
import { jsonError } from '@/lib/session-user';
import { TeamServiceError } from '@/lib/teams/team-service';
import {
  requireMemoryExplorerAccess,
  type MemoryExplorerAccess,
} from './authz';
import type { ExplorerEvidenceType, ExplorerIngestJobStatus } from './types';

export async function requireEnabledMemoryExplorerAccess(
  orgExternalId: string,
): Promise<MemoryExplorerAccess> {
  const access = await requireMemoryExplorerAccess(orgExternalId);
  if (!(await isOrganizationMemoryEnabled(orgExternalId))) {
    throw new TeamServiceError(404, 'Memory explorer not found');
  }
  return access;
}

export function readLimit(params: URLSearchParams): number | undefined {
  const raw = params.get('limit');
  if (raw === null || raw.trim().length === 0) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function readDate(
  params: URLSearchParams,
  key: string,
  boundary: 'start' | 'end' = 'start',
): Date | null | undefined {
  const raw = params.get(key);
  if (raw === null || raw.trim().length === 0) {
    return undefined;
  }
  // Day-granularity upper bounds are inclusive: '2026-07-29' as an end
  // boundary means the whole selected day, not midnight at its start.
  const dayOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw.trim());
  const parsed =
    boundary === 'end' && dayOnly
      ? new Date(`${raw.trim()}T23:59:59.999Z`)
      : new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function readPositiveInteger(
  params: URLSearchParams,
  key: string,
): number | null | undefined {
  const raw = params.get(key);
  if (raw === null || raw.trim().length === 0) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function readEvidenceType(
  params: URLSearchParams,
): ExplorerEvidenceType | null | undefined {
  const value = params.get('evidenceType');
  if (value === null || value.length === 0) {
    return undefined;
  }
  if (value === 'OBSERVED' || value === 'ASSERTED' || value === 'INFERRED') {
    return value;
  }
  return null;
}

export function readJobStatus(
  params: URLSearchParams,
): ExplorerIngestJobStatus | null | undefined {
  const value = params.get('status');
  if (value === null || value.length === 0) {
    return undefined;
  }
  if (
    value === 'PENDING' ||
    value === 'RUNNING' ||
    value === 'DONE' ||
    value === 'FAILED' ||
    value === 'DEAD'
  ) {
    return value;
  }
  return null;
}

export function invalidQueryResponse(message: string): Response {
  return jsonError(400, message);
}
