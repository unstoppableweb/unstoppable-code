import 'server-only';
import type { CanopyJsonRpcMessage } from '@canopy/protocol/canopy-core';
import { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import {
  WEB_CORE_PUSH_CHANNEL,
  ensureRealtimeListener,
  registerRealtimeShutdownHook,
  setWebCorePushHandler,
} from '@/lib/realtime/pg-listener';
import { SSE_HEADERS } from '@/lib/realtime/sse-core';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { webCoreConnectionOwnerStands } from '@/lib/web-core/connection-owner';
import { WEB_CORE_HANDLERS } from '@/lib/web-core/manifest';
import { pumpWebCoreSubscriptions } from '@/lib/web-core/streams';

const MAX_PUSHES = 32;
const KEEPALIVE_MS = 25_000;
const STREAM_LIFETIME_MS = 240_000;

type Database = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>;

export async function enqueueWebCorePush(
  db: Database,
  connectionId: number,
  message: CanopyJsonRpcMessage,
): Promise<void> {
  const [issued] = await db.$queryRaw<
    { sequence: number; externalId: string }[]
  >(Prisma.sql`
    UPDATE "web_core_connections"
    SET "last_push_sequence" = "last_push_sequence" + 1
    WHERE "id" = ${connectionId}
    RETURNING "last_push_sequence" AS "sequence", "external_id"::text AS "externalId"
  `);
  if (!issued) return;
  await db.$executeRaw(Prisma.sql`
    INSERT INTO "web_core_connection_pushes"
      ("sequence", "message", "connection_id", "updated_at")
    VALUES (${issued.sequence}, ${JSON.stringify(message)}::jsonb, ${connectionId}, now())
  `);
  await db.$executeRaw(Prisma.sql`
    DELETE FROM "web_core_connection_pushes"
    WHERE "connection_id" = ${connectionId}
      AND "sequence" <= ${issued.sequence - MAX_PUSHES}
  `);
  await db.$executeRaw(
    Prisma.sql`SELECT pg_notify(${WEB_CORE_PUSH_CHANNEL}, ${issued.externalId})`,
  );
}

const streams = new Map<string, Set<() => void>>();
setWebCorePushHandler((connectionId) =>
  streams.get(connectionId)?.forEach((flush) => flush()),
);

export async function openWebCorePushStream(
  connection: {
    readonly id: number;
    readonly externalId: string;
    readonly lastSentPushSequence: number;
  },
  lastEventId: number,
  signal: AbortSignal,
  session: WebCoreSession,
): Promise<Response> {
  const acknowledged = Math.min(lastEventId, connection.lastSentPushSequence);
  await prisma.webCoreConnectionPush.deleteMany({
    where: { connectionId: connection.id, sequence: { lte: acknowledged } },
  });
  await ensureRealtimeListener().catch(() => undefined);

  const encoder = new TextEncoder();
  let sent = acknowledged;
  let closed = false;
  let cleanup = (): void => undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (text: string): void => {
        if (!closed) controller.enqueue(encoder.encode(text));
      };
      const close = (): void => {
        if (closed) return;
        closed = true;
        cleanup();
        controller.close();
      };
      const pumping = new AbortController();
      const subscriptions = pumpWebCoreSubscriptions({
        connection,
        session,
        streamOf: (method) => WEB_CORE_HANDLERS[method]?.stream,
        write,
        signal: pumping.signal,
      });
      let flushing = Promise.resolve();
      const flush = (): void => {
        subscriptions.wake();
        flushing = flushing
          .then(async () => {
            if (closed) return;
            if (!(await webCoreConnectionOwnerStands(connection.id)))
              return close();
            const pushes = await prisma.webCoreConnectionPush.findMany({
              where: { connectionId: connection.id, sequence: { gt: sent } },
              orderBy: { sequence: 'asc' },
            });
            for (const push of pushes) {
              write(
                `id: ${push.sequence}\ndata: ${JSON.stringify(push.message)}\n\n`,
              );
              sent = push.sequence;
            }
            if (pushes.length > 0)
              await prisma.webCoreConnection.updateMany({
                where: {
                  id: connection.id,
                  lastSentPushSequence: { lt: sent },
                },
                data: { lastSentPushSequence: sent },
              });
          })
          .catch(close);
      };
      const keepalive = setInterval(() => {
        write(': keepalive\n\n');
        flush();
      }, KEEPALIVE_MS);
      const lifetime = setTimeout(close, STREAM_LIFETIME_MS);
      const local = streams.get(connection.externalId) ?? new Set();
      local.add(flush);
      streams.set(connection.externalId, local);
      const offShutdown = registerRealtimeShutdownHook(close);
      cleanup = (): void => {
        pumping.abort();
        clearInterval(keepalive);
        clearTimeout(lifetime);
        local.delete(flush);
        if (local.size === 0) streams.delete(connection.externalId);
        offShutdown();
        signal.removeEventListener('abort', close);
      };
      signal.addEventListener('abort', close, { once: true });
      if (signal.aborted) return close();
      write(': connected\n\n');
      flush();
    },
    cancel() {
      closed = true;
      cleanup();
    },
  });
  return new Response(body, { headers: SSE_HEADERS });
}
