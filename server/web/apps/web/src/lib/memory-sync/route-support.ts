import type { z } from 'zod';
import {
  MEMORY_SYNC_ACCOUNT_HEADER,
  MEMORY_SYNC_DEVICE_SESSION_HEADER,
  MEMORY_SYNC_LIMITS,
  MEMORY_SYNC_PROTOCOL_HEADER,
} from '@canopy/protocol/memory-sync';
import {
  getCurrentCanopyApiUser,
  isGuestPrincipal,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { keyedHashHex } from '@/lib/crypto/envelope-encryption';
import { isMemorySyncEnabledForApiUser } from '@/lib/feature-flags/memory-sync';
import {
  RequestBodyTooLargeError,
  readBoundedRequestText,
} from '@/lib/read-bounded-request-text';
import {
  checkMemorySyncDeviceSession,
  type MemorySyncDeviceSession,
} from './device-store';
import {
  MEMORY_SYNC_MINIMUM_PROTOCOL_VERSION,
  MEMORY_SYNC_UNAVAILABLE_RETRY_AFTER_MS,
  memorySyncError,
  memorySyncErrorResponse,
  memorySyncFailureError,
} from './errors';
import { consumeMemorySyncRateWindow } from './rate-window';
import { readMemorySyncSettings } from './settings-service';

/*
 * The memory sync routes' shared transport (CAN-5184, contract section 7.1).
 * Gates run in the contract's order: bearer authentication (401/403 as
 * elsewhere), the rollout flag (off: 404 with no body code), guest accounts
 * (`memory_account_ineligible`), the protocol version
 * (`memory_unsupported_protocol`), the account header
 * (`memory_account_mismatch`); then, for content writes, the content key
 * (503), the device session, sync being on for the account, and the device's
 * write rate. Route handlers stay thin: parse, call a service,
 * serialize.
 */

const NO_STORE = 'private, no-store';

/**
 * A usage push holds up to `usageDeltasMax` deltas of a file key, a count
 * and a time each; 512 bytes a delta leaves room for the longest key escaped.
 */
export const MEMORY_SYNC_USAGE_REQUEST_MAX_BYTES =
  MEMORY_SYNC_LIMITS.usageDeltasMax * 512;

export interface MemorySyncCaller {
  readonly user: CurrentCanopyApiUser;
}

export interface MemorySyncWriter extends MemorySyncCaller {
  readonly session: MemorySyncDeviceSession;
}

function parseProtocolVersion(value: string | null): number | null {
  if (value === null || !/^[1-9][0-9]{0,5}$/.test(value.trim())) return null;
  return Number(value.trim());
}

function checkCallerHeaders(
  request: Request,
  user: CurrentCanopyApiUser,
): void {
  if (isGuestPrincipal(user))
    throw memorySyncError('memory_account_ineligible');
  const version = parseProtocolVersion(
    request.headers.get(MEMORY_SYNC_PROTOCOL_HEADER),
  );
  if (version === null || version < MEMORY_SYNC_MINIMUM_PROTOCOL_VERSION) {
    throw memorySyncError('memory_unsupported_protocol', {
      minimumProtocolVersion: MEMORY_SYNC_MINIMUM_PROTOCOL_VERSION,
    });
  }
  if (request.headers.get(MEMORY_SYNC_ACCOUNT_HEADER) !== user.externalId) {
    throw memorySyncError('memory_account_mismatch');
  }
}

/** Refuses with a retryable 503 when the content key is not configured. */
export function assertMemorySyncEncryptionAvailable(): void {
  try {
    keyedHashHex('', 'memory-sync/availability');
  } catch {
    throw memorySyncError('memory_ingest_disabled', {
      message:
        'Memory sync is unavailable. Keep the outbox and try again later.',
      retryAfterMs: MEMORY_SYNC_UNAVAILABLE_RETRY_AFTER_MS,
    });
  }
}

function withNoStore(response: Response): Response {
  if (!response.headers.has('Cache-Control')) {
    response.headers.set('Cache-Control', NO_STORE);
  }
  return response;
}

/**
 * Authenticates a memory sync request and runs `handle` behind the shared
 * gates. A `MemorySyncHttpError` from anywhere in `handle` becomes its wire
 * error; anything else propagates, so the platform answers 500.
 */
export async function handleMemorySyncRequest(
  request: Request,
  handle: (caller: MemorySyncCaller) => Promise<Response>,
): Promise<Response> {
  const auth = await getCurrentCanopyApiUser(request);
  if (!auth.ok) {
    return Response.json({ error: auth.error }, { status: auth.status });
  }
  if (!(await isMemorySyncEnabledForApiUser(auth.user))) {
    return withNoStore(Response.json({ error: 'Not found' }, { status: 404 }));
  }
  try {
    checkCallerHeaders(request, auth.user);
    return withNoStore(await handle({ user: auth.user }));
  } catch (error) {
    return memorySyncErrorResponse(error);
  }
}

/**
 * The content-write gates: the content key, the device session, sync on for
 * the account, and the device's write rate. Registration, settings and
 * deletion are not content writes and skip them.
 */
export async function requireMemorySyncWriter(
  request: Request,
  caller: MemorySyncCaller,
  now: Date = new Date(),
): Promise<MemorySyncWriter> {
  assertMemorySyncEncryptionAvailable();
  const sessionId = request.headers.get(MEMORY_SYNC_DEVICE_SESSION_HEADER);
  if (sessionId === null) throw memorySyncError('memory_device_unregistered');
  const session = await checkMemorySyncDeviceSession({
    userId: caller.user.id,
    sessionId: sessionId.trim().toLowerCase(),
    now,
  });
  if (!session.ok) throw memorySyncFailureError(session);
  const settings = await readMemorySyncSettings(caller.user.id);
  if (!settings.enabled) throw memorySyncError('memory_sync_disabled');
  const rate = await consumeMemorySyncRateWindow({
    userId: caller.user.id,
    bucket: 'DEVICE_WRITES',
    subjectId: session.session.deviceId,
  });
  if (rate.limited) {
    throw memorySyncError('memory_rate_limited', {
      retryAfterMs: rate.retryAfterMs,
    });
  }
  return { ...caller, session: session.session };
}

/** Reads a JSON body of at most `maxBytes` and parses it with `schema`. */
export async function readMemorySyncBody<Schema extends z.ZodType>(
  request: Request,
  maxBytes: number,
  schema: Schema,
): Promise<z.output<Schema>> {
  let text: string;
  try {
    text = await readBoundedRequestText(request, maxBytes);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      throw memorySyncError('memory_request_too_large');
    }
    throw error;
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw memorySyncError('memory_invalid_request', {
      message: 'The request is not JSON.',
    });
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw memorySyncError('memory_invalid_request');
  return parsed.data;
}

/** An optional positive integer query parameter at most `max`. */
export function memorySyncQueryInteger(
  request: Request,
  name: string,
  max: number,
  min = 1,
): number | undefined {
  const value = new URL(request.url).searchParams.get(name);
  if (value === null || value === '') return undefined;
  if (!/^(0|[1-9][0-9]{0,9})$/.test(value)) {
    throw memorySyncError('memory_invalid_request', {
      message: `${name} must be an integer.`,
    });
  }
  const parsed = Number(value);
  if (parsed < min || parsed > max) {
    throw memorySyncError('memory_invalid_request', {
      message: `${name} is out of range.`,
    });
  }
  return parsed;
}

/** An optional string query parameter of at most `maxLength` characters. */
export function memorySyncQueryString(
  request: Request,
  name: string,
  maxLength: number,
): string | null {
  const value = new URL(request.url).searchParams.get(name);
  if (value === null || value === '') return null;
  if (value.length > maxLength) {
    throw memorySyncError('memory_invalid_request', {
      message: `${name} is too long.`,
    });
  }
  return value;
}

/** The empty success of release, usage, delete and purge. */
export function memorySyncNoContent(): Response {
  return new Response(null, { status: 204 });
}
