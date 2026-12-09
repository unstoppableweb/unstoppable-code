// ---------------------------------------------------------------------------
// Per-client cap on opening web core connections.
//
// Every open costs a credential lookup and an INSERT, and every connection
// then takes pooled database clients for its calls and event polls. The
// failed-bearer limiter counts failures only, so a client with a valid
// credential that opens connections in a loop is never slowed by it. This
// caps opens per credential before any of that work.
//
// Only the open is capped. Clients treat a 429 on open as final for that
// attempt, while refused calls on a live connection end it and the client
// reopens, which would add churn rather than shed it.
//
// A fixed window per credential, per process (so the effective cap is this
// times the replica count). An open counts against every credential it
// carries that could authenticate it: the bearer and the first copy of this
// environment's session cookie. It is refused when any of them is full, so rotating junk in
// one slot never escapes the count of the credential that signs in, and a
// real credential admits at most the cap's worth of junk keys per window.
// Keys are keyed hashes under a random per-process key, so the map never
// holds a credential. A request with no credential is not counted: it is
// refused as unauthorized anyway. The map is bounded and evicts oldest-first,
// which only ever lets a request through.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHmac, randomBytes } from 'node:crypto';
import { getBearerToken } from '@/lib/api-keys';
import { activeBetterAuthCookieNames } from '@/lib/better-auth-cookie-names';
import { readParsedSetting } from '@/lib/config/env';
import { integerBetween } from '@/lib/config/setting-kit';
import { loggerFor } from '@/lib/logger';

const logger = loggerFor('web-core-open-limit');

const MAX_TRACKED_KEYS = 10_000;
const fingerprintKey = randomBytes(32);

interface OpenWindow {
  count: number;
  startedAt: number;
  warned: boolean;
}

const windows = new Map<string, OpenWindow>();

/** better-call's `tryDecode`: a malformed escape keeps the raw value. */
function decoded(value: string): string {
  try {
    return value.includes('%') ? decodeURIComponent(value) : value;
  } catch {
    return value;
  }
}

/**
 * The first copy of this environment's session cookie, read as better-call
 * reads it for Better Auth's session lookup (trimmed name, unquoted,
 * URI-decoded), so every spelling of the cookie that signs in lands in one
 * bucket. The other cookie family never signs in here, so it is not counted.
 */
function sessionCookie(header: string | null): string | undefined {
  const active = activeBetterAuthCookieNames().sessionToken;
  for (const pair of header?.split(';') ?? []) {
    const eq = pair.indexOf('=');
    if (eq === -1 || pair.slice(0, eq).trim() !== active) continue;
    const raw = pair.slice(eq + 1).trim();
    return decoded(raw.startsWith('"') ? raw.slice(1, -1) : raw);
  }
  return undefined;
}

/**
 * A signed session token (`token.signature`) keys on its token, the part
 * better-call verifies the signature over, so every spelling of the signature
 * shares one bucket, and the bearer plugin's bare or signed session token
 * shares the cookie's. Desktop keys and connection tokens never contain '.'.
 */
function sessionToken(value: string): string {
  const dot = value.lastIndexOf('.');
  return dot >= 1 ? value.slice(0, dot) : value;
}

function credentialsOf(request: Request): string[] {
  const bearer = getBearerToken(request);
  const cookie = sessionCookie(request.headers.get('cookie'));
  const values = cookie === undefined ? [] : [cookie];
  if (bearer !== null) values.push(decoded(bearer));
  return [...new Set(values.map(sessionToken))];
}

/**
 * The 429 for a client that opened too many web core connections in the
 * window, or null when this open may proceed (and is counted against each of
 * its credentials).
 */
export function webCoreOpenThrottled(request: Request): Response | null {
  // Defaults and bounds match env-schema.ts; an invalid value reads as unset.
  const max = Number(
    readParsedSetting(
      'CANOPY_WEB_CORE_OPEN_MAX_PER_CLIENT',
      integerBetween(0, 100_000),
    ) ?? 60,
  );
  if (max === 0) return null;

  const windowMs =
    Number(
      readParsedSetting(
        'CANOPY_WEB_CORE_OPEN_WINDOW_SECONDS',
        integerBetween(1, 3_600),
      ) ?? 60,
    ) * 1000;
  const now = Date.now();
  const counted = credentialsOf(request).map((credential) => {
    const key = createHmac('sha256', fingerprintKey)
      .update(credential)
      .digest('base64url');
    const current = windows.get(key);
    const window: OpenWindow =
      current && now - current.startedAt < windowMs
        ? current
        : { count: 0, startedAt: now, warned: false };
    return { key, window };
  });

  const full = counted.filter(({ window }) => window.count >= max);
  if (full.length > 0) {
    const retryAfterSeconds = Math.max(
      1,
      ...full.map(({ window }) =>
        Math.ceil((window.startedAt + windowMs - now) / 1000),
      ),
    );
    if (full.some(({ window }) => !window.warned)) {
      for (const { window } of full) window.warned = true;
      logger.warn('web_core_open_limit.throttled', {
        maxPerClient: max,
        windowSeconds: windowMs / 1000,
      });
    }
    return Response.json(
      { error: 'Too many connections opened. Try again later.' },
      {
        status: 429,
        headers: {
          'Cache-Control': 'no-store',
          'Retry-After': String(retryAfterSeconds),
        },
      },
    );
  }

  for (const { key, window } of counted) {
    window.count += 1;
    // Re-insert so iteration order is oldest-first, then evict from the front.
    windows.delete(key);
    while (windows.size >= MAX_TRACKED_KEYS) {
      const oldest = windows.keys().next().value;
      if (oldest === undefined) break;
      windows.delete(oldest);
    }
    windows.set(key, window);
  }
  return null;
}
