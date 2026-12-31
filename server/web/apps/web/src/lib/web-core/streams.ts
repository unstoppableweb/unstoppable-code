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
  const params: Prisma.InputJsonValue = JSON.parse(
    JSON.stringify(stream.storedParams ?? stream.params),
  );
  const scope: unknown = Reflect.get(Object(params), 'scope');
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
  const select = { resumeEpoch: true, resumeSequence: true };
  const [advanced] = await prisma.webCoreSubscription.updateManyAndReturn({
    where: {
      ...where,
      resumeEpoch: cursor.daemonEpoch,
      resumeSequence: { lt: BigInt(cursor.sequence) },
    },
    data: { resumeSequence: BigInt(cursor.sequence) },
    select,
  });
  const row =
    advanced ?? (await prisma.webCoreSubscription.findFirst({ where, select }));
  if (!row) return null;
  if (advanced) await wake(connection);
  return {
    daemonEpoch: row.resumeEpoch,
    sequence: Number(row.resumeSequence),
  };
}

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
  ack(sequence: bigint): void;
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

export function pumpWebCoreSubscriptions(input: {
  readonly connection: Connection;
  readonly session: WebCoreSession;
  readonly streamOf: (method: string) => WebCoreStreamSource | undefined;
  readonly write: (text: string) => void;
  readonly signal: AbortSignal;
}): { wake(): void } {
  const runners = new Map<number, Runner>();
  const sentEnds = new Set<number>();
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
      const stored = await prisma.webCoreSubscription.findUnique({
        where: { id: row.id },
      });
      if (stored) sendStoredEnd(stored);
      void wake(input.connection).catch((error: unknown) =>
        log.warn('web core push wake failed', { error }),
      );
    };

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
      const deliver = async (frame: Item): Promise<boolean> => {
        const passed = (): boolean => BigInt(frame.cursor.sequence) <= acked;
        if (!passed()) {
          await untilBelow(row.maxInFlight);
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
        let ending: Extract<WebCoreStreamFrame, { kind: 'end' }> | null = null;
        try {
          for await (const frame of source.frames({
            session: input.session,
            params: row.params,
            from: last,
            signal,
            ...(first !== null && first.cursor.sequence > last.sequence
              ? { first }
              : {}),
          })) {
            if (signal.aborted) return;
            if (frame.kind === 'end') {
              if (frame.outcome === 'completed') await untilBelow(1);
              if (signal.aborted) return;
              ending = frame;
              break;
            }
            if (frame.kind === 'claim') {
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
          if (signal.aborted) return;
          if (ending !== null) return end(ending.outcome, ending.error);
          if (error instanceof WebCoreError) return end('error', error.payload);
          log.warn('web core stream paused', {
            method: row.method,
            subscriptionId: row.externalId,
            error,
          });
        }
        if (ending !== null) return end(ending.outcome, ending.error);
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
        runner?.stop();
        if (!input.signal.aborted) sendStoredEnd(row);
      } else if (runner) runner.ack(row.resumeSequence);
      else if (!input.signal.aborted) runners.set(row.id, run(row));
    }
  };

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
