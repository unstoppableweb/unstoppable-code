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

/**
 * Parse a preferences PATCH body.
 *
 * Deliberately returns the PATCH shape, not a fully-defaulted
 * `DigestPreferences`: an anchor the client omitted must reach the write path
 * as `undefined` so the stored value is preserved. Already-shipped desktop
 * builds send only `{daily, weekly, monthly}`, and defaulting here would reset
 * a user's chosen anchor every time they toggled a cadence.
 */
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

/** Parse an on-demand request body; see `onDemandDigestRange` for the rules. */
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

/** A validated digest sharing mutation. */
export type DigestShareUpdate =
  | { action: 'rotate' }
  | { action: 'set-sharing'; sharingEnabled: boolean };

/**
 * Narrow a sharing-update request body without asserting its shape.
 *
 * Both share routes previously cast `await request.json()` to
 * `Record<string, unknown>`, which the repo's "no `as` casting" rule forbids
 * and which quietly asserts the body is an object — a JSON array or scalar
 * would have reached the property reads.
 */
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
