import { createHmac, randomBytes } from 'node:crypto';
import { normalizeIpLiteral, resolveTrustedClientIp } from '@/lib/client-ip';
import { loggerFor } from '@/lib/logger';

const logger = loggerFor('bearer-auth-failure-limit');

export const BEARER_AUTH_FAILURE_SETTINGS = Object.freeze({
  windowSeconds: { default: 60, min: 1, max: 3_600 },
  maxPerToken: { default: 20, min: 1, max: 100_000 },
  maxPerIp: { default: 60, min: 1, max: 100_000 },
  maxGlobal: { default: 600, min: 1, max: 1_000_000 },
});

export const BEARER_AUTH_THROTTLED_ERROR =
  'Too many failed authentication attempts. Try again later.';

const MAX_TRACKED_KEYS = 10_000;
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

export interface BearerAuthAttempt {
  readonly fingerprint: string;
  readonly sourceKey: string;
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
const inflight = new Map<string, BearerAuthAttempt>();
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
  map.delete(key);
  while (map.size >= MAX_TRACKED_KEYS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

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

export function checkBearerAuthFailureLimit(
  request: Request,
  token: string,
): BearerAuthGate {
  const fingerprint = fingerprintOf(token);
  let gates = gatesByRequest.get(request);
  const existing = gates?.get(fingerprint);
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

export function recordBearerAuthFailure(attempt: BearerAuthAttempt): void {
  knownGood.delete(attempt.fingerprint);
  if (!settle(attempt, 'failed')) return;
  if (attempt.sourceWindowStartedAt === null) {
    attempt.sourceWindowStartedAt = reserve(
      sourceFailures,
      attempt.sourceKey,
      Date.now(),
      settings().windowMs,
    );
  }
}

export function recordBearerAuthSuccess(attempt: BearerAuthAttempt): void {
  if (settle(attempt, 'succeeded') && attempt.sourceWindowStartedAt !== null)
    refund(sourceFailures, attempt.sourceKey, attempt.sourceWindowStartedAt);
  tokenFailures.delete(attempt.fingerprint);
  setBounded(knownGood, attempt.fingerprint, Date.now() + KNOWN_GOOD_TTL_MS);
}

export function recordBearerAuthRefusal(attempt: BearerAuthAttempt): void {
  knownGood.delete(attempt.fingerprint);
  if (settle(attempt, 'failed') && attempt.sourceWindowStartedAt !== null)
    refund(sourceFailures, attempt.sourceKey, attempt.sourceWindowStartedAt);
}

export function releaseBearerAuthAttempt(attempt: BearerAuthAttempt): void {
  if (!settle(attempt, 'released')) return;
  refund(tokenFailures, attempt.fingerprint, attempt.tokenWindowStartedAt);
  if (attempt.sourceWindowStartedAt !== null)
    refund(sourceFailures, attempt.sourceKey, attempt.sourceWindowStartedAt);
}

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

export function bearerAuthThrottleRetryAfter(request: Request): number | null {
  return throttledRetryAfter.get(request) ?? null;
}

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
