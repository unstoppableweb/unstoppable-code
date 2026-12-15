import {
  DEVICE_RELAY_REVOCATIONS_AFTER_PARAM,
  DEVICE_RELAY_REVOCATIONS_PAGE_SIZE,
  DEVICE_RELAY_REVOCATIONS_PULL_TIMEOUT_MS,
  DEVICE_RELAY_TOKEN_TTL_MS,
  DeviceRelayLiveShareRevocationsResponseSchema,
  DeviceRelayRevocationsResponseSchema,
  deviceRelayLiveShareGrant,
  deviceRelayTokenMintedAt,
  type DeviceRelayTokenClaims,
} from '@canopy/protocol/device-relay';
import { safeErrorMeta } from '@canopy/backend-logging';

import type { Logger } from './logger';

/**
 * Pull cycles start this often, start to start. With the cycle budget and
 * the server's 1 s close grace, a revoked device closes within about 20 s of
 * the revocation committing, while one walk of the list fits the budget
 * (about 9,000 entries); a walk that doesn't warns and resumes next tick.
 */
export const DEFAULT_REVOCATION_PULL_INTERVAL_MS = 10_000;
/** How long one cycle may run before it stops and resumes on the next tick. */
export const REVOCATION_CYCLE_BUDGET_MS = 9_000;
/** How long the relay keeps reading pages before it listens: under the 60 s startup probe. */
export const REVOCATION_STARTUP_BUDGET_MS = 45_000;
/** No cycle completed for this long (three cycles): the list is stale. */
export const REVOCATION_LIST_STALE_MS = 30_000;
/**
 * Revocations held for refusing tokens at upgrade: only those a live token
 * can still match, so the last token lifetime's worth. 20,000 is 2,000 a
 * minute, far above real sign-out and forget traffic.
 */
export const MAX_HELD_REVOCATIONS = 20_000;
/** Memory one revocation can take as a parsed object or a map entry. */
export const REVOCATION_ENTRY_BYTES = 512;
/**
 * The largest page body read: every row at its schema maximum with each
 * userId character escaped (about 1,650 bytes), rounded up, plus the
 * envelope. A bigger body fails the pull unread.
 */
export const REVOCATION_PAGE_MAX_BYTES =
  DEVICE_RELAY_REVOCATIONS_PAGE_SIZE * 2_048 + 1_024;
/**
 * Reserved from the memory budget: the held map; one page's body as read
 * chunks, joined, and as decoded text (up to two bytes a character); and
 * its parsed rows and map.
 */
export const REVOCATION_LIST_BYTES =
  (MAX_HELD_REVOCATIONS + 2 * DEVICE_RELAY_REVOCATIONS_PAGE_SIZE) *
    REVOCATION_ENTRY_BYTES +
  4 * REVOCATION_PAGE_MAX_BYTES;

export interface RevocationPullOptions {
  /** The web app's internal revocations endpoint. */
  url: string;
  /** Bearer secret the endpoint checks. */
  secret: string;
  /** Injected in tests; the global `fetch` otherwise. */
  fetch?: typeof fetch;
  intervalMs?: number;
  cycleBudgetMs?: number;
  /** Injected in tests; the system's monotonic clock and timers otherwise. */
  timers?: RevocationTimers;
}

/**
 * The clock and timers for the cycle budget, the startup budget and the
 * interval. These are local durations, never compared with a remote
 * timestamp, so they run on a monotonic clock that wall-clock changes
 * can't stretch or cut.
 */
export interface RevocationTimers {
  now(): number;
  /** A signal that aborts after `ms`. */
  timeout(ms: number): AbortSignal;
  /** Runs `run` after `ms`; the returned function cancels it. */
  schedule(run: () => void, ms: number): () => void;
}

const SYSTEM_TIMERS: RevocationTimers = {
  now: () => performance.now(),
  // The monotonic clock reads fractions of a millisecond, and this timeout
  // takes whole ones: rounding up never cuts a page before its budget.
  timeout: (ms) => AbortSignal.timeout(Math.ceil(ms)),
  schedule: (run, ms) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};

/** Whether a token for these claims was minted at or before a revocation. */
export type RevocationMatch = (claims: DeviceRelayTokenClaims) => boolean;

export interface RevocationList {
  isRevoked: RevocationMatch;
  /** Milliseconds since the last completed cycle, or null before the first. */
  ageMs(): number | null;
  /** Revocations held now. */
  size(): number;
  /**
   * Reads every page, unless a pull fails, then runs a cycle every interval. `onPage` gets a match for each
   * pulled page, whatever its entries' age, to close open connections.
   */
  start(onPage: (match: RevocationMatch) => void): Promise<void>;
  stop(): void;
}

/** The body as text, or null once it passes `maxBytes` (then cancelled). */
async function readCapped(
  response: Response,
  maxBytes: number,
): Promise<string | null> {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}

/**
 * What one list revokes: how a pulled page parses into keyed cutoffs, and
 * which key a token's claims match. A token with no key is never matched.
 */
export interface RevocationKind {
  parse(
    body: unknown,
  ): { entries: Map<string, number>; nextAfter: number | null } | null;
  keyOf(claims: DeviceRelayTokenClaims): string | null;
  /** Added to the list's log lines; empty for the device list. */
  logFields: Readonly<Record<string, string>>;
}

function keyed<T>(
  rows: readonly T[],
  keyOf: (row: T) => string,
  revokedAtOf: (row: T) => number,
): Map<string, number> {
  const entries = new Map<string, number>();
  for (const row of rows) {
    const entryKey = keyOf(row);
    entries.set(
      entryKey,
      Math.max(entries.get(entryKey) ?? 0, revokedAtOf(row)),
    );
  }
  return entries;
}

const deviceKey = (userId: string, deviceId: string): string =>
  `${userId}\u0000${deviceId}`;

/** Revoked devices (CAN-7468): every token for an account's device. */
export const DEVICE_REVOCATIONS: RevocationKind = {
  parse(body) {
    const parsed = DeviceRelayRevocationsResponseSchema.safeParse(body);
    if (!parsed.success) return null;
    return {
      entries: keyed(
        parsed.data.revocations,
        (row) => deviceKey(row.userId, row.deviceId),
        (row) => row.revokedAt,
      ),
      nextAfter: parsed.data.nextAfter,
    };
  },
  keyOf: (claims) => deviceKey(claims.userId, claims.deviceId),
  logFields: {},
};

/** Revoked live-share grants (CAN-10166): every viewer token for a grant. */
export const LIVE_SHARE_GRANT_REVOCATIONS: RevocationKind = {
  parse(body) {
    const parsed =
      DeviceRelayLiveShareRevocationsResponseSchema.safeParse(body);
    if (!parsed.success) return null;
    return {
      entries: keyed(
        parsed.data.revocations,
        (row) => row.grantId,
        (row) => row.revokedAt,
      ),
      nextAfter: parsed.data.nextAfter,
    };
  },
  keyOf: (claims) => deviceRelayLiveShareGrant(claims)?.grantId ?? null,
  logFields: { list: 'live-share' },
};

function matcher(
  kind: RevocationKind,
  entries: ReadonlyMap<string, number>,
): RevocationMatch {
  return (claims) => {
    const entryKey = kind.keyOf(claims);
    if (entryKey === null) return false;
    const revokedAt = entries.get(entryKey);
    return (
      revokedAt !== undefined && deviceRelayTokenMintedAt(claims) <= revokedAt
    );
  };
}

/**
 * The revoked-token list (CAN-7468). Each cycle walks every page of the web
 * app's list in id order; a cycle cut short resumes from its cursor on the
 * next tick and wraps to the first page only at the end. Every pulled entry
 * closes matching open connections, which outlive their token. Only entries
 * a live token can match are held for refusing upgrades: a token minted at
 * or before `revokedAt` expires by `revokedAt` plus the token lifetime, on
 * the clock the relay checks expiry with. A failed pull keeps what is held
 * and the relay keeps serving.
 */
export function createRevocationList(
  options: RevocationPullOptions,
  logger: Logger,
  now: () => number = Date.now,
  kind: RevocationKind = DEVICE_REVOCATIONS,
): RevocationList {
  const fetchList = options.fetch ?? fetch;
  const warn = (message: string, meta?: Record<string, unknown>): void => {
    const fields = { ...meta, ...kind.logFields };
    if (Object.keys(fields).length === 0) logger.warn(message);
    else logger.warn(message, fields);
  };
  const intervalMs = options.intervalMs ?? DEFAULT_REVOCATION_PULL_INTERVAL_MS;
  const cycleBudgetMs = options.cycleBudgetMs ?? REVOCATION_CYCLE_BUDGET_MS;
  const timers = options.timers ?? SYSTEM_TIMERS;
  const held = new Map<string, number>();
  let cursor = 0;
  let lastCompletedAt: number | null = null;
  let cancelTick: (() => void) | null = null;
  let stopped = false;
  const stopping = new AbortController();
  // The newest cutoff evicted over the bound: upgrades minted at or before it
  // are refused, so an evicted entry fails closed until its tokens expire.
  let evictedFloor = Number.NEGATIVE_INFINITY;

  const pullPage = async (
    timeout: AbortSignal,
  ): Promise<{
    entries: Map<string, number>;
    nextAfter: number | null;
  } | null> => {
    try {
      const url = new URL(options.url);
      url.searchParams.set(
        DEVICE_RELAY_REVOCATIONS_AFTER_PARAM,
        String(cursor),
      );
      const response = await fetchList(url, {
        headers: { authorization: `Bearer ${options.secret}` },
        redirect: 'error',
        signal: AbortSignal.any([stopping.signal, timeout]),
      });
      if (!response.ok) {
        warn('device relay revocation pull refused', {
          status: response.status,
        });
        return null;
      }
      const text = await readCapped(response, REVOCATION_PAGE_MAX_BYTES);
      if (text === null) {
        warn('device relay revocation page over its size limit', {
          maxBytes: REVOCATION_PAGE_MAX_BYTES,
        });
        return null;
      }
      const page = kind.parse(JSON.parse(text));
      if (page === null) {
        warn('device relay revocation pull returned an invalid list');
        return null;
      }
      return page;
    } catch (error) {
      if (stopped) return null;
      warn('device relay revocation pull failed', safeErrorMeta(error));
      return null;
    }
  };

  /** Drops the held entry nearest expiry: a bounded scan, no copy. */
  const evictOldest = (): void => {
    let oldestKey: string | null = null;
    let oldest = Number.POSITIVE_INFINITY;
    for (const [entryKey, revokedAt] of held) {
      if (revokedAt < oldest) {
        oldest = revokedAt;
        oldestKey = entryKey;
      }
    }
    if (oldestKey === null) return;
    held.delete(oldestKey);
    evictedFloor = Math.max(evictedFloor, oldest);
  };

  const hold = (entries: ReadonlyMap<string, number>): void => {
    const liveAfter = now() - DEVICE_RELAY_TOKEN_TTL_MS;
    let evicted = 0;
    for (const [entryKey, revokedAt] of entries) {
      if (revokedAt <= liveAfter) continue;
      held.set(entryKey, Math.max(held.get(entryKey) ?? 0, revokedAt));
      if (held.size > MAX_HELD_REVOCATIONS) {
        evictOldest();
        evicted += 1;
      }
    }
    if (evicted > 0) {
      warn('device relay revocation list over its bound', {
        held: held.size,
        evicted,
      });
    }
  };

  /**
   * `paused`: pages are left, or a later page failed, and the next cycle
   * resumes at the cursor with that page first, on the full timeout.
   * `failed`: the first page failed, so the cursor goes back to the start;
   * a page that keeps failing can't keep earlier pages from being re-read.
   * At startup the relay listens only after it has read every page, or
   * after a first page really failed, or after 45 s (under the 60 s
   * startup probe).
   */
  const runCycle = async (
    onPage: (match: RevocationMatch) => void,
  ): Promise<'done' | 'paused' | 'failed'> => {
    const deadline = timers.now() + cycleBudgetMs;
    const liveAfter = now() - DEVICE_RELAY_TOKEN_TTL_MS;
    for (const [entryKey, revokedAt] of held) {
      if (revokedAt <= liveAfter) held.delete(entryKey);
    }
    for (let first = true; ; first = false) {
      // The first page always runs, so a zero budget still makes progress.
      const left = first
        ? DEVICE_RELAY_REVOCATIONS_PULL_TIMEOUT_MS
        : deadline - timers.now();
      if (left <= 0) {
        warn('device relay revocation cycle did not finish', {
          resumesAfter: cursor,
        });
        return 'paused';
      }
      const timeout = timers.timeout(
        Math.min(DEVICE_RELAY_REVOCATIONS_PULL_TIMEOUT_MS, left),
      );
      const page = await pullPage(timeout);
      if (stopped) return 'paused';
      if (page === null) {
        if (!first) {
          // A page cut at what was left of the budget ran out of it, even
          // when its timer fires a moment before the clock reads the
          // deadline.
          const cut =
            left < DEVICE_RELAY_REVOCATIONS_PULL_TIMEOUT_MS && timeout.aborted;
          if (cut || timers.now() >= deadline) {
            warn('device relay revocation cycle did not finish', {
              resumesAfter: cursor,
            });
          }
          return 'paused';
        }
        cursor = 0;
        return 'failed';
      }
      hold(page.entries);
      onPage(matcher(kind, page.entries));
      if (page.nextAfter === null) {
        cursor = 0;
        lastCompletedAt = now();
        return 'done';
      }
      cursor = page.nextAfter;
    }
  };

  const ageMs = (): number | null =>
    lastCompletedAt === null ? null : now() - lastCompletedAt;

  return {
    isRevoked: (claims) =>
      kind.keyOf(claims) !== null &&
      (matcher(kind, held)(claims) ||
        deviceRelayTokenMintedAt(claims) <= evictedFloor),
    ageMs,
    size: () => held.size,
    async start(onPage) {
      const tick = async (beforeListening: boolean): Promise<void> => {
        const startedAt = timers.now();
        let status = await runCycle(onPage);
        // Before listening, every page is read: a paused cycle continues,
        // and only a failed first page or the startup budget lets the relay
        // start without the rest. The budget bounds when the last cycle
        // starts, not when it ends: one more full cycle can follow, so startup
        // takes at most about 54 s (45 s plus a 9 s cycle), under the 60 s
        // startup probe.
        const startupDeadline = startedAt + REVOCATION_STARTUP_BUDGET_MS;
        while (
          beforeListening &&
          status === 'paused' &&
          !stopped &&
          timers.now() < startupDeadline
        )
          status = await runCycle(onPage);
        const age = ageMs();
        if (age === null || age > REVOCATION_LIST_STALE_MS) {
          warn('device relay revocation list is stale', {
            ageMs: age,
          });
        }
        if (stopped) return;
        // Start to start: a slow cycle shortens the wait, never stacks.
        const elapsed = timers.now() - startedAt;
        cancelTick = timers.schedule(
          () => void tick(false),
          Math.max(0, intervalMs - elapsed),
        );
      };
      await tick(true);
    },
    stop() {
      stopped = true;
      stopping.abort();
      cancelTick?.();
      cancelTick = null;
    },
  };
}
