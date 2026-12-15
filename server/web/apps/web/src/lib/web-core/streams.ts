// ---------------------------------------------------------------------------
// Web core streams (CAN-4157, doc 03 POST plus SSE binding).
//
// A stream opens on a POST, which records a subscription row: a pointer into
// the stream's own replay (its resume cursor), never its replayed items, plus
// at most one item the stream opens with, sent first until acknowledged. The
// connection's push stream pumps every open subscription, writing
// `<method>.item` and `<method>.end` notifications straight into the SSE
// response without an `id:` line, so they never move the push Last-Event-ID.
// Items go out as soon as they exist, so they can outrun the open reply on
// the POST leg; the client holds them until that reply registers the
// subscription.
// A reopened push stream resumes each subscription after its last
// acknowledged cursor, so items lost with a dropped stream are sent again;
// generic streams have no client-side ordering check. The pump sends at most
// `maxInFlight` items past the acknowledged cursor; an acknowledgement wakes
// it through the connection's push channel. Subscriptions end with an end
// frame, on lease eviction, with their connection, or when the client
// unsubscribes (`core.events.unsubscribe`), which deletes the row. The row keeps its end
// frame, which every push stream of the connection sends once, on its next
// sync (a pump's end wakes the connection), so a reopened or replacement
// stream sends it again (the client drops an end for a subscription it no
// longer holds) until the row is deleted or the client subscribes to the same
// scope again.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CanopyStreamCursorSchema,
  type CanopyErrorPayload,
  type CanopyStreamCursor,
} from '@canopy/protocol/canopy-core';
import { Prisma } from '../../../generated/client';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { WEB_CORE_PUSH_CHANNEL } from '@/lib/realtime/pg-listener';
import { isUuid } from '@/lib/uuid';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  WebCoreError,
  type WebCoreStreamFrame,
  type WebCoreStreamSource,
  type WebCoreStreamStart,
} from '@/lib/web-core/operations';

const log = loggerFor('web-core');

const RESUME_MS = 1_000;
const MAX_RESUME_MS = 30_000;

interface Connection {
  readonly id: number;
  readonly externalId: string;
}

/** Wakes the pod holding the connection's push stream. */
function wake(connection: Connection): Promise<number> {
  return prisma.$executeRaw(
    Prisma.sql`SELECT pg_notify(${WEB_CORE_PUSH_CHANNEL}, ${connection.externalId})`,
  );
}

export async function openWebCoreSubscription(
  connection: Connection,
  stream: WebCoreStreamStart & {
    readonly method: string;
    readonly params: unknown;
  },
): Promise<string> {
  // Stored as the JSON the params already are (or the source's own stored
  // params).
  const params: Prisma.InputJsonValue = JSON.parse(
    JSON.stringify(stream.storedParams ?? stream.params),
  );
  const scope: unknown = Reflect.get(Object(params), 'scope');
  // A re-subscription supersedes the scope's ended subscriptions: their end
  // frames are no longer sent again.
  if (scope !== undefined)
    await prisma.webCoreSubscription.deleteMany({
      where: {
        connectionId: connection.id,
        method: stream.method,
        endedAt: { not: null },
        params: { path: ['scope'], equals: JSON.parse(JSON.stringify(scope)) },
      },
    });
  const { externalId } = await prisma.webCoreSubscription.create({
    data: {
      connectionId: connection.id,
      method: stream.method,
      params,
      resumeEpoch: stream.from.daemonEpoch,
      resumeSequence: BigInt(stream.from.sequence),
      maxInFlight: stream.maxInFlight,
      ...(stream.first === undefined
        ? {}
        : { firstItem: JSON.parse(JSON.stringify(stream.first)) }),
    },
    select: { externalId: true },
  });
  await wake(connection);
  return externalId;
}

/**
 * Records `cursor` as acknowledged on one of the connection's open
 * subscriptions, never moving it backwards, and answers the cursor it now
 * holds; null when the connection has no such open subscription.
 */
export async function ackWebCoreSubscription(
  connection: Connection,
  subscriptionId: string,
  cursor: CanopyStreamCursor,
): Promise<CanopyStreamCursor | null> {
  if (!isUuid(subscriptionId)) return null;
  const where = {
    externalId: subscriptionId,
    connectionId: connection.id,
    endedAt: null,
  };
  // One conditional write, so concurrent acks keep the highest.
  const { count } = await prisma.webCoreSubscription.updateMany({
    where: {
      ...where,
      resumeEpoch: cursor.daemonEpoch,
      resumeSequence: { lt: BigInt(cursor.sequence) },
    },
    data: { resumeSequence: BigInt(cursor.sequence) },
  });
  const row = await prisma.webCoreSubscription.findFirst({
    where,
    select: { resumeEpoch: true, resumeSequence: true },
  });
  if (!row) return null;
  if (count > 0) await wake(connection);
  return {
    daemonEpoch: row.resumeEpoch,
    sequence: Number(row.resumeSequence),
  };
}

/**
 * Deletes one of the connection's subscriptions, open or ended (CAN-5970):
 * its pump stops on the wake without an end frame, and the items it had not
 * sent are never sent. False when the connection has no such subscription.
 */
export async function unsubscribeWebCoreSubscription(
  connection: Connection,
  subscriptionId: string,
): Promise<boolean> {
  if (!isUuid(subscriptionId)) return false;
  const { count } = await prisma.webCoreSubscription.deleteMany({
    where: { externalId: subscriptionId, connectionId: connection.id },
  });
  if (count > 0) await wake(connection);
  return count > 0;
}

type Row = Prisma.WebCoreSubscriptionGetPayload<object>;
type Item = Extract<WebCoreStreamFrame, { readonly kind: 'item' }>;

/** A row's stored opening item, or null when it has none. */
function storedItem(value: Prisma.JsonValue): Item | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return null;
  const cursor = CanopyStreamCursorSchema.safeParse(value.cursor);
  const { itemId, occurredAt, item } = value;
  return cursor.success &&
    typeof itemId === 'string' &&
    typeof occurredAt === 'string'
    ? { kind: 'item', cursor: cursor.data, itemId, occurredAt, item }
    : null;
}

interface Runner {
  /** A newer acknowledged sequence, which frees room for more items. */
  ack(sequence: bigint): void;
  /**
   * Stops it without a frame: its connection is gone, or its row ended
   * elsewhere and the stored end frame is sent instead.
   */
  stop(): void;
}

const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });

/**
 * Pumps the connection's open subscriptions into one push stream until
 * `signal` aborts. `wake` re-reads them: it starts new ones, applies
 * acknowledgements, and ends the ones ended elsewhere.
 */
export function pumpWebCoreSubscriptions(input: {
  readonly connection: Connection;
  readonly session: WebCoreSession;
  /** The served stream of a method, such as `core.events.subscribe`. */
  readonly streamOf: (method: string) => WebCoreStreamSource | undefined;
  readonly write: (text: string) => void;
  readonly signal: AbortSignal;
}): { wake(): void } {
  const runners = new Map<number, Runner>();
  /** Subscriptions whose end frame this push stream has sent. */
  const sentEnds = new Set<number>();
  /** A stream notification (`<method>.item` / `<method>.end`). */
  const send = (message: {
    readonly jsonrpc: '2.0';
    readonly method: string;
    readonly params: Readonly<Record<string, unknown>>;
  }): void => input.write(`data: ${JSON.stringify(message)}\n\n`);

  const run = (row: Row): Runner => {
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    input.signal.addEventListener('abort', abort, { once: true });
    const { signal } = controller;
    let acked = row.resumeSequence;
    const sent: bigint[] = [];
    let room: (() => void) | null = null;
    let ended = false;
    let last: CanopyStreamCursor = {
      daemonEpoch: row.resumeEpoch,
      sequence: Number(row.resumeSequence),
    };

    const end = async (
      outcome: Extract<WebCoreStreamFrame, { kind: 'end' }>['outcome'],
      error: CanopyErrorPayload | null,
    ): Promise<void> => {
      if (ended || input.signal.aborted) return;
      ended = true;
      controller.abort();
      const params = {
        subscriptionId: row.externalId,
        cursor: last,
        outcome,
        error,
      };
      // Recorded before it is sent, so a dropped push stream sends it again;
      // together, so a row never ends without the frame to send.
      await prisma.$transaction([
        prisma.webCoreSubscription.updateMany({
          where: { id: row.id, endedAt: null },
          data: { endedAt: new Date() },
        }),
        prisma.webCoreSubscription.updateMany({
          where: { id: row.id, endFrame: { equals: Prisma.DbNull } },
          data: { endFrame: JSON.parse(JSON.stringify(params)) },
        }),
      ]);
      // What is stored wins: another pump may have ended it first. Sent once
      // per push stream, so not again when a sync already sent it.
      const stored = await prisma.webCoreSubscription.findUnique({
        where: { id: row.id },
      });
      if (stored) sendStoredEnd(stored);
      // Another push stream of the connection (a replacement) sends it too.
      void wake(input.connection).catch((error: unknown) =>
        log.warn('web core push wake failed', { error }),
      );
    };

    /** Resolves once fewer than `limit` items await an ack, or on abort. */
    const untilBelow = async (limit: number): Promise<void> => {
      while (sent.length >= limit && !signal.aborted)
        await new Promise<void>((resolve) => {
          const done = (): void => {
            signal.removeEventListener('abort', done);
            resolve();
          };
          room = done;
          signal.addEventListener('abort', done, { once: true });
        });
    };

    const pump = async (): Promise<void> => {
      const source = input.streamOf(row.method);
      if (!source || !Number.isSafeInteger(last.sequence)) {
        await end('error', {
          kind: 'internal',
          message: 'The stream can no longer be served.',
          retry: { kind: 'never' },
        });
        return;
      }
      let delayMs = RESUME_MS;
      /** Sends one item once there is room; false when the pump stopped. */
      const deliver = async (frame: Item): Promise<boolean> => {
        // An ack passed it (before or while it waited for room), so the
        // client holds it: only move past.
        const passed = (): boolean => BigInt(frame.cursor.sequence) <= acked;
        if (!passed()) {
          await untilBelow(row.maxInFlight);
          // The source's last word, after any wait: it may refuse (typed).
          if (!signal.aborted && !passed()) await frame.ready?.();
          if (signal.aborted) return false;
        }
        last = frame.cursor;
        if (passed()) return true;
        sent.push(BigInt(frame.cursor.sequence));
        delayMs = RESUME_MS;
        send({
          jsonrpc: '2.0',
          method: `${row.method}.item`,
          params: {
            subscriptionId: row.externalId,
            cursor: frame.cursor,
            itemId: frame.itemId,
            occurredAt: frame.occurredAt,
            item: frame.item,
          },
        });
        return true;
      };
      const first = storedItem(row.firstItem);
      while (!signal.aborted) {
        // Ended after the try, so a failed end write reaches pump's error log
        // instead of the source-pause handling below.
        let ending: Extract<WebCoreStreamFrame, { kind: 'end' }> | null = null;
        try {
          for await (const frame of source.frames({
            session: input.session,
            params: row.params,
            from: last,
            signal,
            // The opening item, until an acknowledgement reaches it.
            ...(first !== null && first.cursor.sequence > last.sequence
              ? { first }
              : {}),
          })) {
            if (signal.aborted) return;
            if (frame.kind === 'end') {
              // A completed stream ends once the client holds every item it
              // was sent; a push stream dropped first resumes and sends them.
              if (frame.outcome === 'completed') await untilBelow(1);
              if (signal.aborted) return;
              ending = frame;
              break;
            }
            if (frame.kind === 'claim') {
              // Room first, so what the source claims is current when sent.
              await untilBelow(row.maxInFlight);
              if (signal.aborted) return;
              const claimed = await frame.claim(row.id);
              if (claimed === null) return;
              if (claimed !== 'skip' && !(await deliver(claimed))) return;
              continue;
            }
            if (!(await deliver(frame))) return;
          }
        } catch (error) {
          // A typed refusal ends the stream; anything else may be transient.
          if (signal.aborted) return;
          // The source's own cleanup failed after its end frame arrived: that
          // frame's outcome stands.
          if (ending !== null) return end(ending.outcome, ending.error);
          if (error instanceof WebCoreError) return end('error', error.payload);
          log.warn('web core stream paused', {
            method: row.method,
            subscriptionId: row.externalId,
            error,
          });
        }
        if (ending !== null) return end(ending.outcome, ending.error);
        // The source paused (its upstream closed or is unavailable): resume
        // after the last item sent, backing off while nothing arrives.
        await pause(delayMs, signal);
        delayMs = Math.min(delayMs * 2, MAX_RESUME_MS);
      }
    };

    void pump()
      .catch((error: unknown) =>
        log.error('web core stream end failed', {
          subscriptionId: row.externalId,
          error,
        }),
      )
      .finally(() => {
        input.signal.removeEventListener('abort', abort);
        runners.delete(row.id);
      });

    return {
      ack(sequence) {
        if (sequence <= acked) return;
        acked = sequence;
        while (sent.length > 0 && (sent[0] ?? acked) <= acked) sent.shift();
        room?.();
        room = null;
      },
      stop() {
        ended = true;
        controller.abort();
      },
    };
  };

  /**
   * A stored end frame this push stream has not sent: another pump (a
   * dropped or concurrent push stream, or a lease eviction) ended the row.
   */
  const sendStoredEnd = (row: Row): void => {
    const { endFrame } = row;
    if (
      sentEnds.has(row.id) ||
      typeof endFrame !== 'object' ||
      endFrame === null ||
      Array.isArray(endFrame)
    )
      return;
    sentEnds.add(row.id);
    send({ jsonrpc: '2.0', method: `${row.method}.end`, params: endFrame });
  };

  const sync = async (): Promise<void> => {
    if (input.signal.aborted) return;
    const rows = await prisma.webCoreSubscription.findMany({
      where: {
        connectionId: input.connection.id,
        OR: [
          { endedAt: null },
          { id: { in: [...runners.keys()] } },
          { endFrame: { not: Prisma.DbNull } },
        ],
      },
      orderBy: { id: 'asc' },
    });
    for (const [id, runner] of runners)
      if (!rows.some((row) => row.id === id)) runner.stop();
    for (const row of rows) {
      const runner = runners.get(row.id);
      if (row.endedAt !== null) {
        // Every end stores its frame (a pump's end or a lease eviction): it
        // wins over anything a local runner would send for the row.
        runner?.stop();
        if (!input.signal.aborted) sendStoredEnd(row);
      } else if (runner) runner.ack(row.resumeSequence);
      else if (!input.signal.aborted) runners.set(row.id, run(row));
    }
  };

  // Chained, so concurrent wakes never start one subscription twice.
  let syncing = Promise.resolve();
  return {
    wake() {
      syncing = syncing
        .then(sync)
        .catch((error: unknown) =>
          log.warn('web core subscriptions unreadable', { error }),
        );
    },
  };
}
