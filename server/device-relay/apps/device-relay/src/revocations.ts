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

export const DEFAULT_REVOCATION_PULL_INTERVAL_MS = 10_000;
export const REVOCATION_CYCLE_BUDGET_MS = 9_000;
export const REVOCATION_STARTUP_BUDGET_MS = 45_000;
export const REVOCATION_LIST_STALE_MS = 30_000;
export const MAX_HELD_REVOCATIONS = 20_000;
export const REVOCATION_ENTRY_BYTES = 512;
export const REVOCATION_PAGE_MAX_BYTES =
  DEVICE_RELAY_REVOCATIONS_PAGE_SIZE * 2_048 + 1_024;
export const REVOCATION_LIST_BYTES =
  (MAX_HELD_REVOCATIONS + 2 * DEVICE_RELAY_REVOCATIONS_PAGE_SIZE) *
    REVOCATION_ENTRY_BYTES +
  4 * REVOCATION_PAGE_MAX_BYTES;

export interface RevocationPullOptions {
  url: string;
  secret: string;
  fetch?: typeof fetch;
  intervalMs?: number;
  cycleBudgetMs?: number;
  timers?: RevocationTimers;
}

export interface RevocationTimers {
  now(): number;
  timeout(ms: number): AbortSignal;
  schedule(run: () => void, ms: number): () => void;
}

const SYSTEM_TIMERS: RevocationTimers = {
  now: () => performance.now(),
  timeout: (ms) => AbortSignal.timeout(Math.ceil(ms)),
  schedule: (run, ms) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};

export type RevocationMatch = (claims: DeviceRelayTokenClaims) => boolean;

export interface RevocationList {
  isRevoked: RevocationMatch;
  ageMs(): number | null;
  size(): number;
  start(onPage: (match: RevocationMatch) => void): Promise<void>;
  stop(): void;
}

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

export interface RevocationKind {
  parse(
    body: unknown,
  ): { entries: Map<string, number>; nextAfter: number | null } | null;
  keyOf(claims: DeviceRelayTokenClaims): string | null;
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

  const runCycle = async (
    onPage: (match: RevocationMatch) => void,
  ): Promise<'done' | 'paused' | 'failed'> => {
    const deadline = timers.now() + cycleBudgetMs;
    const liveAfter = now() - DEVICE_RELAY_TOKEN_TTL_MS;
    for (const [entryKey, revokedAt] of held) {
      if (revokedAt <= liveAfter) held.delete(entryKey);
    }
    for (let first = true; ; first = false) {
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
