import { createHmac, randomBytes } from 'node:crypto';
import { normalizeIpLiteral, resolveTrustedClientIp } from '@/lib/client-ip';
import { loggerFor } from '@/lib/logger';

// ---------------------------------------------------------------------------
// Pre-auth limit on failed bearer authentication (CAN-8014).
//
// A request with an unknown or expired bearer token costs a key hash and a
// database lookup before it is refused. This limiter counts those failures and,
// past a threshold, refuses the next attempt with 429 before any of that work.
// A resolver whose refused token still proves it was real (a revoked or
// expired MCP token, an expired web core connection) records a refusal: it
// counts against that token only, never its client (CAN-8220).
//
// Three fixed-window counters, all per process (like every web limiter):
//
// - per token fingerprint: a keyed hash of the token under a random
//   per-process key, so the map never holds the token or the database lookup
//   hash. It stops one bad key, such as a revoked desktop key on retry,
//   without touching anyone else behind the same address. A key prefix is
//   never a bucket: every desktop key starts `csk_`.
// - per trusted client (CAN-7951 resolver): one IPv4 address or one IPv6 /64,
//   since a host with a routed prefix can rotate through every address in it.
//   It stops one caller rotating junk tokens.
// - one global bucket, used instead of the client bucket when no trusted
//   client IP resolves, with a higher threshold.
//
// An attempt reserves its slots in the token and client buckets when it passes
// the gate, before the lookup runs, so concurrent requests can't all slip past
// the threshold while their lookups are in flight. Concurrent requests with the
// same token join one attempt (the resolver shares its lookup too, through
// `createSharedBearerLookup`), so a burst on one token, valid or not, holds one
// slot and costs one lookup. A request joins before the per-token check, so a
// burst is never throttled by its own reservation (CAN-8220). An attempt older
// than `INFLIGHT_JOIN_MAX_AGE_MS` is not joined: it is released and a new one
// starts, so a stuck lookup can't hold every later request with its token. A
// success or a lookup error refunds the reservation; a failure keeps it as the
// count.
//
// Three bearer kinds share these buckets (CAN-8220): `csk_` API keys
// (`canopy-api-auth.ts`), hosted MCP access tokens (`oauth-server/bearer.ts`)
// and web core connection tokens (`web-core/connections.ts`).
//
// A success also marks the fingerprint known-good for a while. A known-good
// token skips the client and global buckets and reserves no client slot, so a
// busy healthy client never fills its client's bucket, and a flood of junk from
// a shared or unresolved address does not stop a client that authenticated
// recently. If a known-good token fails, the failure is charged to its client
// then.
// Known-good state is per process: a valid token this process has not yet seen
// (first request after a deploy, another replica, a new key) is still held to
// the client or global bucket, for at most one window.
//
// The maps are bounded and evict oldest-first, so an attacker with very many
// source prefixes can push older counters out. That only makes the limiter
// best-effort against such an attacker; it never blocks anyone extra. Nothing
// here logs the token, its fingerprint or the client address.
// ---------------------------------------------------------------------------

const logger = loggerFor('bearer-auth-failure-limit');

/**
 * Defaults and accepted ranges. env-schema.ts declares the same bounds for
 * `web:env:check`; a value outside them falls back to the default here.
 */
export const BEARER_AUTH_FAILURE_SETTINGS = Object.freeze({
  windowSeconds: { default: 60, min: 1, max: 3_600 },
  maxPerToken: { default: 20, min: 1, max: 100_000 },
  maxPerIp: { default: 60, min: 1, max: 100_000 },
  maxGlobal: { default: 600, min: 1, max: 1_000_000 },
});

/** Refusal copy for a throttled attempt. Names no token or bucket. */
export const BEARER_AUTH_THROTTLED_ERROR =
  'Too many failed authentication attempts. Try again later.';

const MAX_TRACKED_KEYS = 10_000;
/**
 * How long a request may join an attempt still in flight (CAN-8220). A key
 * lookup is one indexed read, so an attempt this old is stuck; the requests
 * after it start their own instead of waiting on it.
 */
export const INFLIGHT_JOIN_MAX_AGE_MS = 10_000;
const KNOWN_GOOD_TTL_MS = 15 * 60_000;
const LOG_INTERVAL_MS = 60_000;
const GLOBAL_SOURCE = 'global';

const fingerprintKey = randomBytes(32);

type Bucket = 'token' | 'ip' | 'global';

interface Settings {
  windowMs: number;
  maxPerToken: number;
  maxPerIp: number;
  maxGlobal: number;
}

interface FailureWindow {
  count: number;
  startedAt: number;
}

type AttemptState = 'pending' | 'failed' | 'succeeded' | 'released';

/**
 * One bearer attempt that passed the gate, shared by every concurrent request
 * with the same token. Its slots are reserved until it is settled by a failure
 * (kept), a success or an error (refunded). A known-good token reserves no
 * client slot (`sourceWindowStartedAt` is null).
 */
export interface BearerAuthAttempt {
  readonly fingerprint: string;
  readonly sourceKey: string;
  /** When the attempt passed the gate; joins stop at the age cap. */
  readonly startedAt: number;
  readonly tokenWindowStartedAt: number;
  sourceWindowStartedAt: number | null;
  state: AttemptState;
}

export type BearerAuthGate =
  | { limited: false; attempt: BearerAuthAttempt }
  | { limited: true; retryAfterSeconds: number };

interface RateLimitedLog {
  lastLoggedAt: number | null;
  suppressed: number;
}

const tokenFailures = new Map<string, FailureWindow>();
const sourceFailures = new Map<string, FailureWindow>();
const knownGood = new Map<string, number>();
/** Unsettled attempts by fingerprint, joined by concurrent requests. */
const inflight = new Map<string, BearerAuthAttempt>();
/** One gate per request and token, so re-resolving a request counts once. */
const gatesByRequest = new WeakMap<Request, Map<string, BearerAuthGate>>();
const throttledRetryAfter = new WeakMap<Request, number>();
let lastSweepAt = 0;

const fallbackLog: RateLimitedLog = { lastLoggedAt: null, suppressed: 0 };
const throttleLogs: Record<Bucket, RateLimitedLog> = {
  token: { lastLoggedAt: null, suppressed: 0 },
  ip: { lastLoggedAt: null, suppressed: 0 },
  global: { lastLoggedAt: null, suppressed: 0 },
};

function boundedInteger(
  value: string | undefined,
  bounds: { default: number; min: number; max: number },
): number {
  const raw = value?.trim();
  if (!raw || !/^\d+$/.test(raw)) return bounds.default;
  const parsed = Number(raw);
  return parsed >= bounds.min && parsed <= bounds.max ? parsed : bounds.default;
}

/** Read on every call, like the trusted-hops setting, so tests and ops agree. */
function settings(): Settings {
  const bounds = BEARER_AUTH_FAILURE_SETTINGS;
  return {
    windowMs:
      boundedInteger(
        process.env.CANOPY_BEARER_AUTH_FAILURE_WINDOW_SECONDS,
        bounds.windowSeconds,
      ) * 1000,
    maxPerToken: boundedInteger(
      process.env.CANOPY_BEARER_AUTH_FAILURE_MAX_PER_TOKEN,
      bounds.maxPerToken,
    ),
    maxPerIp: boundedInteger(
      process.env.CANOPY_BEARER_AUTH_FAILURE_MAX_PER_IP,
      bounds.maxPerIp,
    ),
    maxGlobal: boundedInteger(
      process.env.CANOPY_BEARER_AUTH_FAILURE_MAX_GLOBAL,
      bounds.maxGlobal,
    ),
  };
}

function fingerprintOf(token: string): string {
  return createHmac('sha256', fingerprintKey)
    .update(token)
    .digest('base64url')
    .slice(0, 22);
}

function noteRateLimited(
  state: RateLimitedLog,
  now: number,
  emit: (suppressed: number) => void,
): void {
  if (
    state.lastLoggedAt !== null &&
    now - state.lastLoggedAt < LOG_INTERVAL_MS
  ) {
    state.suppressed += 1;
    return;
  }
  emit(state.suppressed);
  state.lastLoggedAt = now;
  state.suppressed = 0;
}

/** `ip:<IPv4>` or `ip:<first four IPv6 groups>::/64`, else the global bucket. */
function resolveSourceKey(request: Request, now: number): string {
  const resolved = resolveTrustedClientIp(request);
  const ip = resolved === null ? null : normalizeIpLiteral(resolved);
  if (ip !== null) {
    return ip.includes(':')
      ? `ip:${ip.split(':').slice(0, 4).join(':')}::/64`
      : `ip:${ip}`;
  }
  noteRateLimited(fallbackLog, now, (suppressed) => {
    logger.warn('bearer_auth_failure_limit.global_fallback', {
      suppressedSinceLastLog: suppressed,
    });
  });
  return GLOBAL_SOURCE;
}

function sweep(now: number, windowMs: number): void {
  if (now - lastSweepAt < windowMs) return;
  lastSweepAt = now;
  for (const map of [tokenFailures, sourceFailures]) {
    for (const [key, window] of map) {
      if (now - window.startedAt >= windowMs) map.delete(key);
    }
  }
  for (const [key, expiresAt] of knownGood) {
    if (expiresAt <= now) knownGood.delete(key);
  }
}

/** Seconds until a full window reopens, or null when under the limit. */
function blockedFor(
  map: Map<string, FailureWindow>,
  key: string,
  limit: number,
  now: number,
  windowMs: number,
): number | null {
  const window = map.get(key);
  if (!window || now - window.startedAt >= windowMs) return null;
  if (window.count < limit) return null;
  return Math.max(1, Math.ceil((window.startedAt + windowMs - now) / 1000));
}

function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
  // Re-insert so iteration order is oldest-first, then evict from the front.
  map.delete(key);
  while (map.size >= MAX_TRACKED_KEYS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

/** Add one to the key's window and return that window's start. */
function reserve(
  map: Map<string, FailureWindow>,
  key: string,
  now: number,
  windowMs: number,
): number {
  const window = map.get(key);
  const next =
    !window || now - window.startedAt >= windowMs
      ? { count: 1, startedAt: now }
      : { count: window.count + 1, startedAt: window.startedAt };
  setBounded(map, key, next);
  return next.startedAt;
}

/** Take back one reservation, only from the window it was made in. */
function refund(
  map: Map<string, FailureWindow>,
  key: string,
  startedAt: number,
): void {
  const window = map.get(key);
  if (!window || window.startedAt !== startedAt) return;
  if (window.count <= 1) map.delete(key);
  else window.count -= 1;
}

function isKnownGood(fingerprint: string, now: number): boolean {
  const expiresAt = knownGood.get(fingerprint);
  if (expiresAt === undefined) return false;
  if (expiresAt > now) return true;
  knownGood.delete(fingerprint);
  return false;
}

function evaluate(request: Request, fingerprint: string): BearerAuthGate {
  const now = Date.now();
  const config = settings();
  sweep(now, config.windowMs);

  // Join an attempt in flight before any bucket check: its reservation is
  // this burst's, so the burst is never throttled by itself. A stuck one is
  // released instead, and this request starts its own.
  const joined = inflight.get(fingerprint);
  if (joined) {
    if (now - joined.startedAt <= INFLIGHT_JOIN_MAX_AGE_MS)
      return { limited: false, attempt: joined };
    releaseBearerAuthAttempt(joined);
  }

  const sourceKey = resolveSourceKey(request, now);
  let bucket: Bucket | null = null;
  let retryAfterSeconds = blockedFor(
    tokenFailures,
    fingerprint,
    config.maxPerToken,
    now,
    config.windowMs,
  );
  const knownGoodToken =
    retryAfterSeconds === null && isKnownGood(fingerprint, now);
  if (retryAfterSeconds !== null) bucket = 'token';
  else {
    if (!knownGoodToken) {
      const global = sourceKey === GLOBAL_SOURCE;
      retryAfterSeconds = blockedFor(
        sourceFailures,
        sourceKey,
        global ? config.maxGlobal : config.maxPerIp,
        now,
        config.windowMs,
      );
      if (retryAfterSeconds !== null) bucket = global ? 'global' : 'ip';
    }
  }

  if (bucket === null || retryAfterSeconds === null) {
    const attempt: BearerAuthAttempt = {
      fingerprint,
      sourceKey,
      startedAt: now,
      tokenWindowStartedAt: reserve(
        tokenFailures,
        fingerprint,
        now,
        config.windowMs,
      ),
      sourceWindowStartedAt: knownGoodToken
        ? null
        : reserve(sourceFailures, sourceKey, now, config.windowMs),
      state: 'pending',
    };
    inflight.set(fingerprint, attempt);
    return { limited: false, attempt };
  }

  const limitedBucket = bucket;
  const seconds = retryAfterSeconds;
  noteRateLimited(throttleLogs[limitedBucket], now, (suppressed) => {
    logger.warn('bearer_auth_failure_limit.throttled', {
      bucket: limitedBucket,
      retryAfterSeconds: seconds,
      suppressedSinceLastLog: suppressed,
    });
  });
  return { limited: true, retryAfterSeconds: seconds };
}

/**
 * Decide before the key hash and lookup whether this bearer attempt may run,
 * and reserve its slots when it may. The same request and token always get the
 * same answer. A refusal is remembered on the request so the route wrapper can
 * answer 429 with `Retry-After`.
 */
export function checkBearerAuthFailureLimit(
  request: Request,
  token: string,
): BearerAuthGate {
  const fingerprint = fingerprintOf(token);
  let gates = gatesByRequest.get(request);
  const existing = gates?.get(fingerprint);
  // A released attempt (lookup error, or a stuck one replaced) proved
  // nothing, so decide again.
  if (existing && (existing.limited || existing.attempt.state !== 'released'))
    return existing;
  const gate = evaluate(request, fingerprint);
  if (!gates) {
    gates = new Map();
    gatesByRequest.set(request, gates);
  }
  gates.set(fingerprint, gate);
  if (gate.limited) throttledRetryAfter.set(request, gate.retryAfterSeconds);
  return gate;
}

function settle(attempt: BearerAuthAttempt, state: AttemptState): boolean {
  if (attempt.state !== 'pending') return false;
  attempt.state = state;
  if (inflight.get(attempt.fingerprint) === attempt)
    inflight.delete(attempt.fingerprint);
  return true;
}

/** An unknown or expired token: its reservation stays as the failure count. */
export function recordBearerAuthFailure(attempt: BearerAuthAttempt): void {
  knownGood.delete(attempt.fingerprint);
  if (!settle(attempt, 'failed')) return;
  // A token that was known-good reserved no client slot; charge it now.
  if (attempt.sourceWindowStartedAt === null) {
    attempt.sourceWindowStartedAt = reserve(
      sourceFailures,
      attempt.sourceKey,
      Date.now(),
      settings().windowMs,
    );
  }
}

/**
 * A token that authenticated is never penalized: its client slot is refunded,
 * its own failures are cleared, and it skips the client and global buckets
 * while known-good.
 */
export function recordBearerAuthSuccess(attempt: BearerAuthAttempt): void {
  if (settle(attempt, 'succeeded') && attempt.sourceWindowStartedAt !== null)
    refund(sourceFailures, attempt.sourceKey, attempt.sourceWindowStartedAt);
  tokenFailures.delete(attempt.fingerprint);
  setBounded(knownGood, attempt.fingerprint, Date.now() + KNOWN_GOOD_TTL_MS);
}

/**
 * The token proved real but was refused (revoked, expired, or its
 * connection's key no longer stands, CAN-8220). Its client refreshes or
 * reconnects on the 401, and hosted clients share egress addresses, so its
 * client slot is refunded; the token keeps its reservation, so a client
 * looping on it is still held to the per-token bucket.
 */
export function recordBearerAuthRefusal(attempt: BearerAuthAttempt): void {
  knownGood.delete(attempt.fingerprint);
  if (settle(attempt, 'failed') && attempt.sourceWindowStartedAt !== null)
    refund(sourceFailures, attempt.sourceKey, attempt.sourceWindowStartedAt);
}

/**
 * The lookup failed for another reason (a database error), or the attempt
 * was stuck past its join cap: refund both slots.
 */
export function releaseBearerAuthAttempt(attempt: BearerAuthAttempt): void {
  if (!settle(attempt, 'released')) return;
  refund(tokenFailures, attempt.fingerprint, attempt.tokenWindowStartedAt);
  if (attempt.sourceWindowStartedAt !== null)
    refund(sourceFailures, attempt.sourceKey, attempt.sourceWindowStartedAt);
}

/**
 * One key lookup per attempt and `key` (CAN-8014). Concurrent requests with
 * the same token join one attempt, so they share its lookup instead of each
 * hashing and querying; `key` separates lookups whose inputs other than the
 * token differ (a connection id, a loader). A lookup that throws (a database
 * error), synchronously or not, proves nothing about the token, so its
 * reservation is refunded before the error propagates.
 */
export function createSharedBearerLookup<T>(): (
  attempt: BearerAuthAttempt,
  key: string,
  load: () => Promise<T>,
) => Promise<T> {
  const lookups = new WeakMap<BearerAuthAttempt, Map<string, Promise<T>>>();
  return (attempt, key, load) => {
    let byKey = lookups.get(attempt);
    if (!byKey) {
      byKey = new Map();
      lookups.set(attempt, byKey);
    }
    const existing = byKey.get(key);
    if (existing) return existing;
    const pending = (async () => load())().catch((error: unknown) => {
      releaseBearerAuthAttempt(attempt);
      throw error;
    });
    byKey.set(key, pending);
    return pending;
  };
}

/** `Retry-After` seconds when this request's bearer attempt was throttled. */
export function bearerAuthThrottleRetryAfter(request: Request): number | null {
  return throttledRetryAfter.get(request) ?? null;
}

/** The 429 every throttled bearer attempt answers. */
export function bearerAuthThrottledResponse(
  retryAfterSeconds: number,
): Response {
  return Response.json(
    { error: BEARER_AUTH_THROTTLED_ERROR },
    {
      status: 429,
      headers: {
        'Cache-Control': 'no-store',
        'Retry-After': String(retryAfterSeconds),
      },
    },
  );
}
