// ---------------------------------------------------------------------------
// Linear webhook authentication (CAN-10229, CAN-10220 R1 and R2). The body
// is read as bytes under a 256 KiB cap; `Linear-Signature` must be the hex
// HMAC-SHA256 of exactly those bytes, compared in constant time. Only then
// is the body parsed, and its `webhookTimestamp` must be fresh.
//
// - `LINEAR_APP_WEBHOOK_SECRET`: the app's current signing secret.
// - `LINEAR_APP_WEBHOOK_SECRET_PREVIOUS` and `..._PREVIOUS_UNTIL` (an ISO
//   time): during a rotation the previous secret verifies until then, and
//   not at all while that time is more than 24 hours away.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  RequestBodyTooLargeError,
  readBoundedRequestBytes,
} from '@/lib/read-bounded-request-text';

const MAX_BODY_BYTES = 256 * 1024;
const PREVIOUS_SECRET_MAX_MS = 24 * 60 * 60 * 1000;
const SIGNATURE_PATTERN = /^[0-9a-f]{64}$/i;

/**
 * How far `webhookTimestamp` may be from our clock, either way: Linear's
 * recommended minute. If Linear's retries keep the first delivery's
 * timestamp (to check with the dev app, CAN-10229 handoff), this becomes
 * 7 hours, its last retry, and the record-once key absorbs the replays.
 */
export const LINEAR_WEBHOOK_TIMESTAMP_WINDOW_MS = 60_000;

export interface LinearWebhookSecrets {
  readonly current: string;
  readonly previous: { readonly secret: string; readonly until: Date } | null;
}

/** The signing secrets, or null when no current secret is configured. */
export function readLinearWebhookSecrets(
  env: Readonly<Record<string, string | undefined>> = process.env,
): LinearWebhookSecrets | null {
  const current = env.LINEAR_APP_WEBHOOK_SECRET?.trim() ?? '';
  const previous = env.LINEAR_APP_WEBHOOK_SECRET_PREVIOUS?.trim() ?? '';
  const until = new Date(env.LINEAR_APP_WEBHOOK_SECRET_PREVIOUS_UNTIL ?? '');
  if (current === '') return null;
  return {
    current,
    previous:
      previous === '' || Number.isNaN(until.getTime())
        ? null
        : { secret: previous, until },
  };
}

export type LinearRequestVerification =
  | { readonly ok: true; readonly payload: unknown }
  | {
      readonly ok: false;
      readonly reason:
        | 'too_large'
        | 'unreadable'
        | 'missing'
        | 'mismatch'
        | 'unparseable'
        | 'stale';
    };

function validSecrets(secrets: LinearWebhookSecrets, now: number): string[] {
  const { previous } = secrets;
  const left = previous === null ? 0 : previous.until.getTime() - now;
  return previous !== null && left > 0 && left <= PREVIOUS_SECRET_MAX_MS
    ? [secrets.current, previous.secret]
    : [secrets.current];
}

/** Reads and authenticates one delivery; the payload is not validated. */
export async function verifyLinearRequest(
  request: Request,
  secrets: LinearWebhookSecrets,
  now: Date,
): Promise<LinearRequestVerification> {
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedRequestBytes(request, MAX_BODY_BYTES);
  } catch (error) {
    const tooLarge = error instanceof RequestBodyTooLargeError;
    return { ok: false, reason: tooLarge ? 'too_large' : 'unreadable' };
  }
  const header = request.headers.get('linear-signature')?.trim() ?? '';
  if (header === '') return { ok: false, reason: 'missing' };
  if (!SIGNATURE_PATTERN.test(header)) return { ok: false, reason: 'mismatch' };
  const given = Buffer.from(header, 'hex');
  const signed = validSecrets(secrets, now.getTime()).some((secret) =>
    timingSafeEqual(createHmac('sha256', secret).update(bytes).digest(), given),
  );
  if (!signed) return { ok: false, reason: 'mismatch' };

  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { ok: false, reason: 'unparseable' };
  }
  const timestamp =
    typeof payload === 'object' && payload !== null
      ? Reflect.get(payload, 'webhookTimestamp')
      : undefined;
  const fresh =
    typeof timestamp === 'number' &&
    Math.abs(now.getTime() - timestamp) <= LINEAR_WEBHOOK_TIMESTAMP_WINDOW_MS;
  return fresh ? { ok: true, payload } : { ok: false, reason: 'stale' };
}
