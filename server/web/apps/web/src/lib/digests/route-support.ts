import { parseDigestPreferencesPatch as parseSharedDigestPreferencesPatch } from '@canopy/protocol/digests';
import {
  isDigestsEnabled,
  type DigestFlagSurface,
} from '@/lib/feature-flags/digests';
import { jsonError } from '@/lib/session-user';
import type { DigestPreferencesPatch } from './preferences-service';
import {
  onDemandDigestRange,
  type OnDemandDigestRange,
} from './on-demand-range';
import { z } from 'zod';

export async function requireDigestsEnabled(
  contextKey: DigestFlagSurface,
): Promise<Response | null> {
  return (await isDigestsEnabled(contextKey))
    ? null
    : jsonError(404, 'Not found');
}

export async function parseDigestPreferencesPatch(
  request: Request,
): Promise<DigestPreferencesPatch | Response> {
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    return jsonError(400, 'Request body must be valid JSON');
  }
  const parsed = parseSharedDigestPreferencesPatch(value);
  if (!parsed) {
    return jsonError(
      400,
      'daily, weekly, and monthly must be booleans; weeklyAnchorDay must be 1-7 and monthlyAnchorDay must be 1-31',
    );
  }
  return parsed;
}

const OnDemandDigestRequestSchema = z.object({
  startDate: z.iso.date(),
  endDate: z.iso.date(),
});

export type ParsedOnDemandDigestRequest = OnDemandDigestRange;

export async function parseOnDemandDigestRequest(
  request: Request,
  now: Date,
): Promise<ParsedOnDemandDigestRequest | Response> {
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    return jsonError(400, 'Request body must be valid JSON');
  }
  const parsed = OnDemandDigestRequestSchema.safeParse(value);
  if (!parsed.success) {
    return jsonError(400, 'startDate and endDate must be calendar dates');
  }
  const range = onDemandDigestRange(
    parsed.data.startDate,
    parsed.data.endDate,
    now,
  );
  return 'error' in range ? jsonError(400, range.error) : range;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type DigestShareUpdate =
  | { action: 'rotate' }
  | { action: 'set-sharing'; sharingEnabled: boolean };

export async function parseDigestShareUpdate(
  request: Request,
): Promise<DigestShareUpdate | null> {
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const { action, sharingEnabled } = value;
  if (action === 'rotate') return { action: 'rotate' };
  if (action === 'set-sharing' && typeof sharingEnabled === 'boolean') {
    return { action: 'set-sharing', sharingEnabled };
  }
  return null;
}
