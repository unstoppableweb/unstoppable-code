// ---------------------------------------------------------------------------
// Real-time SSE core (CAN-387).
//
// `streamRealtime` builds the owner-scoped SSE `ReadableStream` shared by both
// front doors (browser session + desktop Bearer). The flow is:
//
//   on-connect primer (flush response headers + fire the client's `onopen`
//   immediately, independent of replay backlog) →
//   replay drain (durable rows since the cursor, gated, paged) →
//   attach live subscriber (lastSent dedupe, per-subscriber read mutex) →
//   ~25s `: keepalive` comment + cheap catch-up poll (masks any NOTIFY missed
//   during a backplane reconnect) →
//   abort → clear interval, deregister, close.
//
// FIREWALL: every DB read goes through `ownerPredicate(scope, alias)`. The
// NOTIFY only decides *whether to wake*; what the subscriber may *read* is
// always gated here, so a USER-private or wrong-team event can never reach a
// team/org subscriber even if a NOTIFY is mis-keyed.
//
// The cursor (`id`) is global and the table is shared, so replay survives the
// ~300s Cloud-Run forced reconnect landing on either replica with no gap/dupe.
// ---------------------------------------------------------------------------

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
// Reconnect backoff advertised to EventSource via the SSE `retry:` field.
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

/**
 * Resolve the replay cursor: `Last-Event-ID` header first (SSE reconnect), then
 * `?after`, integer-validated.
 *
 * Returns `null` when there is no usable client position — either the value is
 * absent (a first connect) or it is present but malformed. `null` drives a
 * server-side "head-seek": `streamRealtime` starts replay at the current head
 * sequence so a first connect streams only events newer than page-load instead
 * of flooding the whole history. A present, valid non-negative integer is a real
 * reconnect resume / explicit `?after` and is returned as-is. Head-seek is a
 * safer degradation than dumping all history for a garbage cursor.
 *
 * Note this is distinct from an *explicit* `cursor: 0`, which still means full
 * replay when passed directly to `streamRealtime`.
 */
export function parseCursor(request: Request): number | null {
  const fromHeader =
    request.headers.get('Last-Event-ID') ??
    new URL(request.url).searchParams.get('after');

  if (fromHeader === null) {
    return null;
  }

  // Strict all-digits validation. `Number.parseInt` would accept partially
  // numeric values like "5abc" as `5`, silently resuming from an unintended
  // position instead of degrading to a head-seek. Only an unambiguous
  // non-negative integer is treated as a real client position.
  if (!/^\d+$/.test(fromHeader)) {
    return null;
  }

  const parsed = Number.parseInt(fromHeader, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Optional secondary filter restricting a stream to a single event type,
 * optionally bound to one resource by a payload field. The plan streams pass
 * `{ type: 'plan.detail', payloadKey: 'planId', payloadValue }` and the run
 * streams `{ type: 'run.detail', payloadKey: 'runId', payloadValue }` so
 * resource-scoped events sharing the same owner buckets reach only the matching
 * subscriber. Type-scoped streams that are not resource-bound (the personal
 * `credit.pool` stream, the team/org feed streams, and the account-wide
 * shared-with-me inbox stream) pass just `{ type }` so only that event type is
 * ever replayed/emitted, without a payload predicate that would never match.
 *
 * `payloadKey` and `payloadValue` must be supplied together; a key without a
 * value is ignored (it would otherwise match nothing).
 */
export interface RealtimeEventFilter {
  /** One type, or several for a stream that multiplexes them (no payload key). */
  type: RealtimeEventType | readonly RealtimeEventType[];
  /**
   * JSON payload field the stream narrows on (e.g. `planId`, `runId`). Omit for
   * type-only streams.
   */
  payloadKey?: string;
  /** Value `payloadKey` must equal. Omit for type-only streams. */
  payloadValue?: string;
}

/**
 * Build the shared `AND e.type = … [AND e.payload->>'<key>' = …]` clause.
 *
 * Used by BOTH `readRowsSince` and `readRealtimeHeadSequence` on purpose: if the two
 * queries ever disagree, a first-connect head-seek lands at a sequence computed
 * under different predicates than replay, and the stream silently skips or
 * repeats rows. Keep them sharing this one builder.
 *
 * The payload key is interpolated into the SQL text, so it is validated to a
 * conservative identifier charset first; the value always travels as a bound
 * parameter.
 */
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
  // The key is a validated identifier, inlined so the `->>` overload resolves
  // exactly as it did when it was the literal `'planId'`; the value stays a
  // bound parameter.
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
  // `ownerPredicate` stays as defense-in-depth even with the type/payload
  // filter: the owner buckets still gate visibility, and the filter narrows
  // further.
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

/**
 * Current head (max `id`) under the same owner/type/payload gate
 * `readRowsSince` uses (both build the clause with `buildEventFilterClause` —
 * they must never diverge). A first connect (`cursor === null`) seeks here so
 * replay finds no rows with `id > head` and only events published after connect
 * stream in. Coerces a `bigint`/`null` result (empty scope) down to a plain
 * `number`, `0` when the scope has no events yet.
 */
/**
 * The newest durable event id in an owner's buckets (matching the filter), or
 * `0`. A page that lists state and later opens a stream resumes from it, so
 * nothing published in between is missed.
 */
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

/** Build the single `id:`/`event:`/`data:` SSE frame for a durable row. */
export function serializeRealtimeFrame(row: RealtimeRow): string {
  const envelope = rowToEnvelope(row);
  return `id: ${row.id}\nevent: ${envelope.type}\ndata: ${JSON.stringify(
    envelope,
  )}\n\n`;
}

export interface StreamRealtimeOptions {
  scope: TelemetryRollupScope;
  /**
   * Replay start position. A number resumes replay from that `id` (`0` = full
   * replay). `null` is a first connect with no client position: replay is
   * head-seeked to the current head sequence so only events newer than connect
   * stream in (see `parseCursor` / `readRealtimeHeadSequence`).
   */
  cursor: number | null;
  signal: AbortSignal;
  /**
   * Optional type/plan filter. When omitted, the stream behaves exactly as
   * before (all events in the owner buckets). Plan streams pass a filter so a
   * `plan.detail` event reaches only its plan subscriber.
   */
  eventFilter?: RealtimeEventFilter;
  /**
   * Re-check, on each keepalive tick, that the subscriber is STILL allowed to
   * receive this scope. Resolve `false` to close the stream.
   *
   * Authorization for an SSE connection is otherwise evaluated exactly once, at
   * connect. That is fine for membership (revoking it is rare and the client
   * reconnects) but not for a billing capability that can lapse mid-stream: an
   * org that loses `teams` (CAN-2311) would keep receiving its activity feed on
   * every already-open connection until the client happened to disconnect —
   * bounded in practice only by the platform's ~300s idle reconnect, which is a
   * deployment detail and not an authorization boundary. "No grace period" has
   * to mean the open connections too.
   *
   * Injected rather than imported so this module stays transport-only and takes
   * no dependency on billing or teams. Omit it and the stream behaves exactly as
   * before.
   *
   * Contract: resolve `false` ONLY for a definitive refusal. A transient failure
   * (DB blip) must resolve `true` or reject — a rejection is swallowed and the
   * connection is left open, so an outage cannot mass-disconnect every
   * subscriber. The next tick tries again.
   *
   * An attempt that cannot obtain an answer (a rejection, or a previous check
   * still running) withholds that attempt's row delivery instead of assuming
   * authorization. Only an affirmative `true` releases rows.
   *
   * This holds for the WHOLE stream after the replay drain, not just the
   * keepalive: NOTIFY-driven wakes go through the same wrapper. Gating only the
   * tick would have left most of an active feed's traffic ungated.
   */
  revalidate?: () => Promise<boolean>;
}

/**
 * Build the owner-scoped SSE response. The returned `Response` body is a
 * `ReadableStream` that drains replay, attaches a live subscriber, and keeps
 * the connection warm until `signal` aborts or the pod shuts down.
 */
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

  // Resolved to the head sequence in `start()` when `cursor === null`
  // (head-seek); otherwise this is the caller's explicit resume position.
  let lastSent = cursor ?? 0;
  let closed = false;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let subscriber: RealtimeSubscriber | null = null;
  let unregisterShutdown: (() => void) | null = null;
  let abortCleanup: (() => void) | null = null;
  // Per-subscriber read mutex: serialize replay/wake/keepalive reads so they
  // never interleave and double-send or skip a row.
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
        } catch {
          // Already closed by the runtime; nothing to do.
        }
      };

      /**
       * Drain every durable row after `lastSent`, one page at a time.
       *
       * REVALIDATES BETWEEN PAGES, not just before the first one. A single
       * check up front is only sufficient for a bounded read; this loop is
       * unbounded — a resumed stream with a large backlog can emit many pages,
       * and a revocation or `teams` lapse landing mid-drain would otherwise
       * keep delivering every remaining page. The window is as long as the
       * backlog, so it is a disclosure gap rather than the unavoidable
       * single-query race.
       *
       * Page 1 is deliberately exempt: every caller has just established
       * authorization for it (`authorizedFlush` immediately before, or
       * connect-time authorization for the pre-attach replay), so re-checking
       * it would double the cost of the common single-page case for nothing.
       * `stillAuthorized` is memoized upstream by the caller's revalidator TTL,
       * so a long drain re-checks cheaply.
       */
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
              // Withhold the rest of the drain. `lastSent` is untouched, so a
              // later authorized attempt resumes exactly here.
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

      // 0) Prime the connection. Emitting a byte now flushes the response
      // headers and fires the client's `onopen` immediately, instead of
      // stalling behind the first replay row or the ~25s keepalive on a cold
      // stream with no backlog. The `: ` line is an ignored comment; `retry:`
      // advertises the reconnect backoff to EventSource.
      safeEnqueue(`retry: ${RECONNECT_ADVICE_MS}\n: connected\n\n`);
      if (closed) {
        return;
      }

      // 1) Head-seek a first connect (no client cursor) so replay finds no
      // rows past the current head and only post-connect events stream in.
      // A resume (`cursor` is a number) keeps its explicit position.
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

      // Post-connect authorization, and the ONLY path any post-connect row
      // delivery may take.
      //
      // Connect-time authorization is not enough for a capability that can
      // lapse mid-stream, and gating only the keepalive tick is not enough
      // either: a NOTIFY-driven `wake` would still deliver rows in between,
      // which on an active feed is most of the traffic. So both the tick and
      // every wake go through `authorizedFlush` and nothing else calls
      // `enqueueFlush` after the replay drain.
      //
      // THREE outcomes, not two. An in-flight check is `'skip'`, NOT `'ok'`:
      // treating "still checking" as "authorized" would let a slow, hung, or
      // never-resolving revalidation re-authorize the stream on every
      // subsequent attempt, which is the bypass this exists to close (and it
      // applies to membership revocation as much as to a billing lapse). A
      // caller that cannot get an answer withholds delivery rather than
      // guessing in the permissive direction.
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
          // Transient failure: keep the connection and retry on the next
          // attempt. See the contract on `StreamRealtimeOptions.revalidate` —
          // an outage must not disconnect every subscriber at once. `skip`
          // (not `ok`) so this attempt still withholds delivery.
          return 'skip';
        } finally {
          revalidateInFlight = false;
        }
      };

      /**
       * Re-authorize, then flush. Nothing is lost by withholding: `lastSent` is
       * untouched, so a later authorized attempt (the next wake or the next
       * keepalive) delivers the same rows.
       *
       * A `'skip'` RE-ARMS rather than simply dropping the attempt. Withholding
       * is correct for authorization, but the withheld attempt is still a real
       * NOTIFY that said "there may be new rows", and nothing else re-delivers
       * it: the next wake may be far away and the keepalive is up to 25s out.
       * In steady state the TTL memo makes the in-flight window a microtask,
       * but on the tick where `FEED_SCOPE_AUTH_TTL_MS` expires it is a full
       * `resolveFeedScope` (membership query + uncached entitlements + team
       * member ids), and dropping a wake inside that window delays delivery by
       * up to a keepalive interval for no security benefit. So the coalesced
       * attempt is replayed once the in-flight check resolves.
       */
      let pendingFlush = false;
      const authorizedFlush = async (): Promise<void> => {
        const verdict = await stillAuthorized();
        if (verdict === 'refused') {
          // Closing is the whole signal. The client's EventSource reconnects,
          // that reconnect runs the full connect-time authorization, and it
          // gets the same 403/404 any other request would — so the refusal is
          // stated once, by the path that already knows how to state it.
          pendingFlush = false;
          cleanup();
          return;
        }
        if (verdict === 'skip') {
          // Coalesce: one replay covers every wake dropped during this window,
          // since a flush reads everything after `lastSent` regardless of how
          // many NOTIFYs prompted it.
          pendingFlush = true;
          return;
        }
        await enqueueFlush();
        if (pendingFlush && !closed) {
          pendingFlush = false;
          await authorizedFlush();
        }
      };

      // 2) Replay drain before attaching the live subscriber.
      await enqueueFlush();
      if (closed) {
        return;
      }

      // 3) Attach the live subscriber. A wake is a NOTIFY saying "there may be
      // new rows", never a statement that the subscriber may still read them,
      // so it goes through the same authorization wrapper the keepalive uses.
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

      // Catch up once more in case a NOTIFY fired during replay/attach.
      //
      // Through `authorizedFlush`, NOT `enqueueFlush`: the subscriber is
      // already attached, so this is a POST-CONNECT delivery and the invariant
      // above ("the ONLY path any post-connect row delivery may take") has to
      // hold for it too. The window is small — registration to here is a couple
      // of awaits — but a capability lapse or membership revocation landing in
      // it would otherwise release rows with no revalidation at all, which is
      // exactly the bypass the wrapper exists to close. The replay drain at
      // step 2 stays on `enqueueFlush` deliberately: it runs BEFORE attach and
      // is covered by connect-time authorization.
      await authorizedFlush();
      if (closed) {
        return;
      }

      // 4) Keepalive comment + cheap catch-up poll (masks missed NOTIFYs).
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
