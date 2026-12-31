import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import { Prisma } from '../../../generated/client';
import { ownerPredicate } from '@/lib/feed/feed-sql';
import type { TelemetryRollupScope } from '@/lib/telemetry/telemetry-rollup';
import type {
  RealtimeEventEnvelope,
  RealtimeEventType,
} from '@canopy/protocol/realtime';
import {
  assertSubscriberCapacity,
  deregisterSubscriber,
  registerSubscriber,
  scopeKey,
  type RealtimeSubscriber,
} from './subscriber-registry';
import { registerRealtimeShutdownHook } from './pg-listener';

const KEEPALIVE_INTERVAL_MS = 25_000;
const REPLAY_PAGE_SIZE = 100;
const RECONNECT_ADVICE_MS = 3_000;
const logger = loggerFor('realtime');

export const SSE_HEADERS: Record<string, string> = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};

export interface RealtimeRow {
  id: number;
  event_id: string;
  type: RealtimeEventType;
  payload: unknown;
  occurred_at: Date;
}

export function parseCursor(request: Request): number | null {
  const fromHeader =
    request.headers.get('Last-Event-ID') ??
    new URL(request.url).searchParams.get('after');

  if (fromHeader === null) {
    return null;
  }

  if (!/^\d+$/.test(fromHeader)) {
    return null;
  }

  const parsed = Number.parseInt(fromHeader, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

export interface RealtimeEventFilter {
  type: RealtimeEventType | readonly RealtimeEventType[];
  payloadKey?: string;
  payloadValue?: string;
}

function buildEventFilterClause(eventFilter?: RealtimeEventFilter): Prisma.Sql {
  if (!eventFilter) {
    return Prisma.empty;
  }
  const { type, payloadKey, payloadValue } = eventFilter;
  if (typeof type !== 'string') {
    if (type.length === 0 || payloadKey !== undefined) {
      throw new Error('A multi-type realtime filter takes types only');
    }
    return Prisma.sql`AND e.type IN (${Prisma.join(type)})`;
  }
  if (payloadKey === undefined || payloadValue === undefined) {
    return Prisma.sql`AND e.type = ${type}`;
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(payloadKey)) {
    throw new Error(`Unsupported realtime payload filter key: ${payloadKey}`);
  }
  return Prisma.sql`AND e.type = ${type} AND e.payload->>${Prisma.raw(
    `'${payloadKey}'`,
  )} = ${payloadValue}`;
}

export async function readRowsSince(
  scope: TelemetryRollupScope,
  afterId: number,
  limit: number,
  eventFilter?: RealtimeEventFilter,
): Promise<RealtimeRow[]> {
  const filterClause = buildEventFilterClause(eventFilter);
  return prisma.$queryRaw<RealtimeRow[]>(Prisma.sql`
    SELECT e.id, e.event_id, e.type, e.payload, e.occurred_at
    FROM realtime_events e
    WHERE ${ownerPredicate(scope, 'e')} AND e.id > ${afterId}
    ${filterClause}
    ORDER BY e.id ASC
    LIMIT ${limit}
  `);
}

interface HeadRow {
  head: number | bigint | null;
}

export async function readRealtimeHeadSequence(
  scope: TelemetryRollupScope,
  eventFilter?: RealtimeEventFilter,
): Promise<number> {
  const filterClause = buildEventFilterClause(eventFilter);
  const rows = await prisma.$queryRaw<HeadRow[]>(Prisma.sql`
    SELECT MAX(e.id) AS head
    FROM realtime_events e
    WHERE ${ownerPredicate(scope, 'e')}
    ${filterClause}
  `);
  const head = rows[0]?.head ?? 0;
  return Number(head);
}

function rowToEnvelope(row: RealtimeRow): RealtimeEventEnvelope {
  return {
    type: row.type,
    eventId: row.event_id,
    occurredAt: row.occurred_at.toISOString(),
    sequence: row.id,
    payload: row.payload,
  };
}

export function serializeRealtimeFrame(row: RealtimeRow): string {
  const envelope = rowToEnvelope(row);
  return `id: ${row.id}\nevent: ${envelope.type}\ndata: ${JSON.stringify(
    envelope,
  )}\n\n`;
}

export interface StreamRealtimeOptions {
  scope: TelemetryRollupScope;
  cursor: number | null;
  signal: AbortSignal;
  eventFilter?: RealtimeEventFilter;
  revalidate?: () => Promise<boolean>;
}

export function streamRealtime({
  scope,
  cursor,
  signal,
  eventFilter,
  revalidate,
}: StreamRealtimeOptions): Response {
  const encoder = new TextEncoder();
  const key = scopeKey(scope);
  assertSubscriberCapacity(key);

  let lastSent = cursor ?? 0;
  let closed = false;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let subscriber: RealtimeSubscriber | null = null;
  let unregisterShutdown: (() => void) | null = null;
  let abortCleanup: (() => void) | null = null;
  let readChain: Promise<void> = Promise.resolve();

  const teardown = (): void => {
    closed = true;
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (subscriber) {
      deregisterSubscriber(subscriber);
      subscriber = null;
    }
    if (unregisterShutdown) {
      unregisterShutdown();
      unregisterShutdown = null;
    }
    if (abortCleanup) {
      signal.removeEventListener('abort', abortCleanup);
      abortCleanup = null;
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    async start(controller): Promise<void> {
      const safeEnqueue = (text: string): void => {
        if (closed) {
          return;
        }
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          closed = true;
        }
      };

      const cleanup = (): void => {
        if (closed) {
          return;
        }
        teardown();
        try {
          controller.close();
        } catch {}
      };

      const flushSince = async (): Promise<void> => {
        let pagesRead = 0;
        for (;;) {
          if (closed) {
            return;
          }
          if (pagesRead > 0) {
            const verdict = await stillAuthorized();
            if (verdict === 'refused') {
              cleanup();
              return;
            }
            if (verdict === 'skip') {
              return;
            }
          }
          const rows = await readRowsSince(
            scope,
            lastSent,
            REPLAY_PAGE_SIZE,
            eventFilter,
          );
          pagesRead += 1;
          if (rows.length === 0) {
            return;
          }
          for (const row of rows) {
            if (row.id > lastSent) {
              safeEnqueue(serializeRealtimeFrame(row));
              lastSent = row.id;
            }
          }
          if (rows.length < REPLAY_PAGE_SIZE) {
            return;
          }
        }
      };

      const enqueueFlush = (): Promise<void> => {
        readChain = readChain.then(flushSince).catch((error: unknown) => {
          logger.error('Stream read failed', { error });
          cleanup();
        });
        return readChain;
      };

      if (signal.aborted) {
        cleanup();
        return;
      }
      abortCleanup = cleanup;
      signal.addEventListener('abort', cleanup, { once: true });
      unregisterShutdown = registerRealtimeShutdownHook(cleanup);

      safeEnqueue(`retry: ${RECONNECT_ADVICE_MS}\n: connected\n\n`);
      if (closed) {
        return;
      }

      if (cursor === null) {
        try {
          lastSent = await readRealtimeHeadSequence(scope, eventFilter);
        } catch (error) {
          logger.error('Stream head-seek failed', { error });
          cleanup();
          return;
        }
        if (closed) {
          return;
        }
      }

      let revalidateInFlight = false;
      const stillAuthorized = async (): Promise<'ok' | 'refused' | 'skip'> => {
        if (!revalidate) {
          return 'ok';
        }
        if (revalidateInFlight) {
          return 'skip';
        }
        revalidateInFlight = true;
        try {
          return (await revalidate()) ? 'ok' : 'refused';
        } catch {
          return 'skip';
        } finally {
          revalidateInFlight = false;
        }
      };

      let pendingFlush = false;
      const authorizedFlush = async (): Promise<void> => {
        const verdict = await stillAuthorized();
        if (verdict === 'refused') {
          pendingFlush = false;
          cleanup();
          return;
        }
        if (verdict === 'skip') {
          pendingFlush = true;
          return;
        }
        await enqueueFlush();
        if (pendingFlush && !closed) {
          pendingFlush = false;
          await authorizedFlush();
        }
      };

      await enqueueFlush();
      if (closed) {
        return;
      }

      subscriber = {
        scopeKey: key,
        wake: (): void => {
          void authorizedFlush();
        },
      };
      try {
        await registerSubscriber(subscriber);
      } catch (error) {
        logger.error('Stream subscribe failed', { error });
        cleanup();
        return;
      }

      await authorizedFlush();
      if (closed) {
        return;
      }

      keepaliveTimer = setInterval((): void => {
        safeEnqueue(': keepalive\n\n');
        void authorizedFlush();
      }, KEEPALIVE_INTERVAL_MS);
    },
    cancel(): void {
      teardown();
    },
  });

  return new Response(stream, { headers: SSE_HEADERS });
}
