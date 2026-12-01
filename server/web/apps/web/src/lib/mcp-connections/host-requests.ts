// Reach-back (CAN-6176): requests cloud chats send to an MCP server on their
// owner's own desktop. The proxy records each request here and waits; the
// owning desktop receives it through `core.integration.mcpHostRequests` and
// answers it through `core.integration.mcpHostRequest.respond`. A request is
// delivered at most once: a tool call is not idempotent, so one the desktop
// may have received without answering is withdrawn, never sent again.

import 'server-only';
import {
  MCP_HOST_REQUEST_HEADERS,
  MCP_HOST_RESPONSE_HEADERS,
  McpHostRequestsParamsSchema,
  McpHostServingCauseSchema,
  type McpHostServingCause,
  type McpHostServingServer,
  type McpHostRequest,
  type McpHostRequestRespondParams,
  type McpHostRequestRespondResult,
  type McpHostRequestWithdrawal,
} from '@canopy/protocol/canopy-core';
import type { Prisma } from '../../../generated/client';
import type { RemoteControlMcpServedByDesktop } from '@canopy/protocol/remote-control/shell';
import { loggerFor } from '@/lib/logger';
import { desktopServerKey } from './desktop-server-key';
import { prisma } from '@/lib/prisma';
import {
  MCP_HOST_REQUEST_CHANNEL,
  ensureRealtimeListener,
  setMcpHostRequestHandler,
} from '@/lib/realtime/pg-listener';

const log = loggerFor('mcp-connections');

/** The stream method a desktop holds open while it serves its servers. */
export const MCP_HOST_REQUESTS_METHOD = 'core.integration.mcpHostRequests';
/** How long the proxy waits for the desktop's answer (D23). */
export const MCP_HOST_REQUEST_DEADLINE_MS = 300_000;

const DESKTOP_UPSTREAM = /^desktop:([^/]+)\/([^/]+)\/([^/]+)$/;

/** The opaque upstream of a DESKTOP row; never fetched. */
export function desktopUpstreamUrl(
  hostKeyExternalId: string,
  serverId: string,
  configId: string,
): string {
  return `desktop:${hostKeyExternalId}/${encodeURIComponent(serverId)}/${encodeURIComponent(configId)}`;
}

function desktopServerOf(
  upstreamUrl: string,
): { serverId: string; configId: string } | null {
  const match = DESKTOP_UPSTREAM.exec(upstreamUrl);
  if (!match) return null;
  try {
    return {
      serverId: decodeURIComponent(match[2]),
      configId: decodeURIComponent(match[3]),
    };
  } catch {
    return null;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function pickHeaders<Name extends string>(
  value: unknown,
  names: readonly Name[],
): Partial<Record<Name, string>> {
  const picked: Partial<Record<Name, string>> = {};
  if (!isRecord(value)) return picked;
  for (const name of names) {
    const header = value[name];
    if (typeof header === 'string') picked[name] = header;
  }
  return picked;
}

/**
 * Whether the desktop behind `hostApiKeyId` serves its servers now: a web
 * core connection it opened, unexpired, with a live client lease and an open
 * `core.integration.mcpHostRequests` subscription (D22).
 */
export async function desktopHostOnline(
  hostApiKeyId: number,
  now: Date,
): Promise<boolean> {
  const live = await prisma.webCoreConnection.findFirst({
    where: {
      userApiKeyId: hostApiKeyId,
      expiresAt: { gt: now },
      leases: { some: { endedAt: null, expiresAt: { gt: now } } },
      subscriptions: {
        some: { method: MCP_HOST_REQUESTS_METHOD, endedAt: null },
      },
    },
    select: { id: true },
  });
  return live !== null;
}

/**
 * The desktop's current web core connection: the newest one that is
 * unexpired, holds a live lease and has its request stream open. A report
 * from any other connection is older than this host session (CAN-6659).
 * `reportsServing`: the stream was opened with `servingReports`, so this
 * desktop reports its servers' serving state and is held to it.
 */
async function currentHostConnection(
  hostApiKeyId: number,
  now: Date,
  client: Pick<Prisma.TransactionClient, 'webCoreConnection'> = prisma,
): Promise<{ id: number; reportsServing: boolean } | null> {
  const live = await client.webCoreConnection.findFirst({
    where: {
      userApiKeyId: hostApiKeyId,
      expiresAt: { gt: now },
      leases: { some: { endedAt: null, expiresAt: { gt: now } } },
      subscriptions: {
        some: { method: MCP_HOST_REQUESTS_METHOD, endedAt: null },
      },
    },
    orderBy: { id: 'desc' },
    select: {
      id: true,
      subscriptions: {
        where: { method: MCP_HOST_REQUESTS_METHOD, endedAt: null },
        select: { params: true },
      },
    },
  });
  if (live === null) return null;
  return {
    id: live.id,
    reportsServing: live.subscriptions.some(
      (subscription) =>
        McpHostRequestsParamsSchema.safeParse(subscription.params).data
          ?.servingReports === true,
    ),
  };
}

/**
 * A desktop's own words could still carry what it should have redacted; one
 * that looks like a URL, a credential or an environment value is dropped.
 */
const UNSAFE_SERVING_MESSAGE =
  /[a-z][a-z0-9+.-]*:\/\/|\b(?:bearer|basic|authorization|cookie|token|secret|password|api[_-]?key)\b|[A-Z][A-Z0-9_]{2,}=|[\u0000-\u001f\u007f]/i;

function safeServingMessage(message: string | undefined): string | null {
  if (message === undefined) return null;
  const trimmed = message.trim();
  if (trimmed.length === 0 || UNSAFE_SERVING_MESSAGE.test(trimmed)) return null;
  return trimmed.slice(0, 300);
}

const servingKey = (serverId: string, configId: string): string =>
  JSON.stringify([serverId, configId]);

/**
 * Records whether the desktop behind `hostApiKeyId` can serve each server
 * now, as reported over its connection `connectionRowId`. Every server must
 * be one of this key's own DESKTOP connections; otherwise nothing is written
 * and the report is refused whole (`not_owned`).
 *
 * Only the desktop's current connection reports: one a newer connection has
 * superseded writes nothing (`servers: 0`), and no write replaces a report
 * from a newer connection, so a late report can never read as fresh.
 */
export async function reportDesktopServing(input: {
  readonly hostApiKeyId: number;
  readonly connectionRowId: number;
  readonly servers: readonly McpHostServingServer[];
  readonly now: Date;
}): Promise<
  { readonly reportedAt: Date; readonly servers: number } | 'not_owned'
> {
  const { hostApiKeyId, connectionRowId, servers, now } = input;
  return prisma.$transaction(async (tx) => {
    const hostKey = await tx.userApiKey.findUnique({
      where: { id: hostApiKeyId },
      select: { externalId: true },
    });
    if (hostKey === null) return 'not_owned';
    const rowKey = (server: McpHostServingServer): string =>
      desktopServerKey(hostKey.externalId, server.serverId);
    const owned =
      servers.length === 0
        ? []
        : await tx.mcpConnection.findMany({
            where: {
              kind: 'DESKTOP',
              hostApiKeyId,
              OR: servers.map((server) => ({
                serverKey: rowKey(server),
                configId: server.configId,
              })),
            },
            select: { id: true, serverKey: true, configId: true },
          });
    const idOf = new Map(
      owned.map((row) => [servingKey(row.serverKey, row.configId), row.id]),
    );
    const updates: { id: number; server: McpHostServingServer }[] = [];
    for (const server of servers) {
      const id = idOf.get(servingKey(rowKey(server), server.configId));
      if (id === undefined) return 'not_owned';
      updates.push({ id, server });
    }
    const current = await currentHostConnection(hostApiKeyId, now, tx);
    if (current?.id !== connectionRowId) return { reportedAt: now, servers: 0 };
    let written = 0;
    for (const { id, server } of updates) {
      const ready = server.state === 'ready';
      // Scoped to the key again, so no row of another desktop is written,
      // and never over a newer connection's report: a connection that
      // became current after the check above has the higher id. The
      // watermark outlives that connection, so its end can't reopen this.
      const result = await tx.mcpConnection.updateMany({
        where: {
          id,
          kind: 'DESKTOP',
          hostApiKeyId,
          OR: [
            { servingReportWatermark: null },
            { servingReportWatermark: { lte: connectionRowId } },
          ],
        },
        data: {
          servingState: server.state,
          servingCause: ready ? null : (server.cause ?? 'unknown'),
          servingMessage: ready ? null : safeServingMessage(server.message),
          servingReportedAt: now,
          servingConnectionId: connectionRowId,
          servingReportWatermark: connectionRowId,
        },
      });
      written += result.count;
    }
    return { reportedAt: now, servers: written };
  });
}

/** Which desktop serves a DESKTOP connection, and whether it can now. */
export interface DesktopServing {
  readonly hostId: string;
  readonly label: string;
  readonly serving: 'ready' | 'unreachable' | 'unknown';
  readonly cause?: McpHostServingCause;
  readonly message?: string;
  /** Whether a cloud chat can use the server now. */
  readonly available: boolean;
}

/**
 * Each of `userId`'s DESKTOP connections, by external id, with the desktop
 * serving it. Only a report over that desktop's current connection counts.
 * A desktop that opened its stream with `servingReports` fails closed: no
 * report, or one from an earlier connection, reads `unknown` and isn't
 * available. A desktop that predates reports keeps the earlier rule:
 * available while its stream is open. With no live stream, nothing is.
 */
export async function desktopServingByConnection(
  userId: number,
  now: Date = new Date(),
): Promise<ReadonlyMap<string, DesktopServing>> {
  const rows = await prisma.mcpConnection.findMany({
    where: { userId, kind: 'DESKTOP', hostApiKeyId: { not: null } },
    select: {
      externalId: true,
      hostApiKeyId: true,
      hostApiKey: { select: { externalId: true, name: true } },
      servingState: true,
      servingCause: true,
      servingMessage: true,
      servingConnectionId: true,
    },
  });
  const current = new Map<
    number,
    Awaited<ReturnType<typeof currentHostConnection>>
  >();
  const serving = new Map<string, DesktopServing>();
  for (const row of rows) {
    if (row.hostApiKeyId === null || row.hostApiKey === null) continue;
    let live = current.get(row.hostApiKeyId);
    if (live === undefined) {
      live = await currentHostConnection(row.hostApiKeyId, now);
      current.set(row.hostApiKeyId, live);
    }
    const desktop = {
      hostId: row.hostApiKey.externalId,
      label: row.hostApiKey.name,
    };
    const fresh = live !== null && row.servingConnectionId === live.id;
    if (!fresh || row.servingState === null) {
      serving.set(row.externalId, {
        ...desktop,
        serving: 'unknown',
        available: live !== null && !live.reportsServing,
      });
    } else if (row.servingState === 'ready') {
      serving.set(row.externalId, {
        ...desktop,
        serving: 'ready',
        available: true,
      });
    } else {
      serving.set(row.externalId, {
        ...desktop,
        serving: 'unreachable',
        cause:
          McpHostServingCauseSchema.safeParse(row.servingCause).data ??
          'unknown',
        ...(row.servingMessage === null ? {} : { message: row.servingMessage }),
        available: false,
      });
    }
  }
  return serving;
}

/**
 * What the catalog lists for a DESKTOP connection: which desktop serves it,
 * apart from its connection state, and `desktop_only` (unavailable in a
 * cloud chat) unless `desktopServingByConnection` found it available. A
 * connection it didn't list reads unavailable.
 */
export function desktopCatalogState(serving: DesktopServing | undefined): {
  readonly connectionState?: 'desktop_only';
  readonly servedBy?: RemoteControlMcpServedByDesktop;
} {
  if (serving === undefined) return { connectionState: 'desktop_only' };
  const servedBy: RemoteControlMcpServedByDesktop = {
    kind: 'desktop',
    hostId: serving.hostId,
    label: serving.label,
    serving: serving.serving,
    ...(serving.cause === undefined ? {} : { cause: serving.cause }),
    ...(serving.message === undefined ? {} : { message: serving.message }),
  };
  return serving.available
    ? { servedBy }
    : { connectionState: 'desktop_only', servedBy };
}

/** Wakes the desktop's request streams, on any pod. */
async function wakeDesktop(hostApiKeyId: number): Promise<void> {
  await prisma.$executeRaw`SELECT pg_notify(${MCP_HOST_REQUEST_CHANNEL}, ${String(hostApiKeyId)})`;
}

/** A missed notification (a listener reconnect) costs at most this long. */
const POLL_MS = 5_000;
const watchers = new Map<number, Set<() => void>>();
let listening = false;

function listen(): void {
  if (listening) return;
  listening = true;
  setMcpHostRequestHandler((payload) => {
    watchers.get(Number(payload))?.forEach((wake) => wake());
  });
  ensureRealtimeListener().catch((error: unknown) => {
    // Polls only, until the next watcher tries again.
    listening = false;
    log.warn('reach-back request listener unavailable', { error });
  });
}

/** How many streams wait on `hostApiKeyId`'s requests; for leak checks. */
export function desktopHostWatcherCount(hostApiKeyId: number): number {
  return watchers.get(hostApiKeyId)?.size ?? 0;
}

interface DesktopHostWatcher {
  next(signal: AbortSignal): Promise<void>;
  close(): void;
}

/** Wakes `next` once the desktop has a new request, or after a poll interval. */
function watchDesktopHost(hostApiKeyId: number): DesktopHostWatcher {
  listen();
  const set = watchers.get(hostApiKeyId) ?? new Set();
  watchers.set(hostApiKeyId, set);
  let pending = false;
  let resolve: (() => void) | null = null;
  const wake = (): void => {
    pending = true;
    resolve?.();
  };
  set.add(wake);
  return {
    async next(signal) {
      if (!pending && !signal.aborted)
        await new Promise<void>((done) => {
          const timer = setTimeout(finish, POLL_MS);
          function finish(): void {
            clearTimeout(timer);
            signal.removeEventListener('abort', finish);
            resolve = null;
            done();
          }
          resolve = finish;
          signal.addEventListener('abort', finish, { once: true });
        });
      pending = false;
    },
    close() {
      set.delete(wake);
      if (set.size === 0) watchers.delete(hostApiKeyId);
    },
  };
}

export interface DesktopHostConnection {
  readonly id: number;
  readonly hostApiKeyId: number;
}

/** The cloud chat a request came from, as the desktop shows it. */
export interface DesktopHostChat {
  readonly id: string;
  readonly title: string;
}

/** A title as a request keeps it: one line, at most 120 characters. */
function requestChatTitle(title: string): string {
  const line = title.replace(/\s+/g, ' ').trim();
  return line.length <= 120 ? line : `${line.slice(0, 119)}…`;
}

/** The desktop's lock: its requests and withdrawals commit in sequence order. */
function lockDesktop(
  tx: Prisma.TransactionClient,
  hostApiKeyId: number,
): Promise<number> {
  return tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`mcp-host-requests:${String(hostApiKeyId)}`}, 0))`;
}

/** Records one request for the desktop and wakes it; answers the request id. */
export async function enqueueDesktopHostRequest(
  connection: DesktopHostConnection,
  request: {
    readonly method: 'POST' | 'GET' | 'DELETE';
    readonly headers: Headers;
    readonly body: Uint8Array;
    readonly chat: DesktopHostChat;
  },
  now: Date = new Date(),
): Promise<{ readonly requestId: string; readonly deadlineAt: Date }> {
  const headers: Partial<Record<string, string>> = {};
  for (const name of MCP_HOST_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  const deadlineAt = new Date(now.getTime() + MCP_HOST_REQUEST_DEADLINE_MS);
  // Under the desktop's lock, its requests commit in id order: a stream that
  // read past one id never misses an earlier one committed after it.
  const row = await prisma.$transaction(async (tx) => {
    await lockDesktop(tx, connection.hostApiKeyId);
    return tx.mcpHostRequest.create({
      data: {
        connectionId: connection.id,
        hostApiKeyId: connection.hostApiKeyId,
        chatExternalId: request.chat.id,
        chatTitle: requestChatTitle(request.chat.title),
        method: request.method,
        headers,
        bodyBase64: Buffer.from(request.body).toString('base64'),
        deadlineAt,
      },
      select: { externalId: true },
    });
  });
  await wakeDesktop(connection.hostApiKeyId);
  return { requestId: row.externalId, deadlineAt };
}

/**
 * Takes a request back unless it settled first; true when this withdrew it.
 * One already delivered draws a new place in the desktop's stream, under the
 * desktop's lock, so open and reopened streams send its withdrawal: the
 * desktop stops asking about or running it.
 */
export async function withdrawDesktopHostRequest(
  requestId: string,
  reason: McpHostRequestWithdrawal['reason'],
): Promise<boolean> {
  const host = await prisma.mcpHostRequest.findUnique({
    where: { externalId: requestId },
    select: { hostApiKeyId: true },
  });
  if (host === null) return false;
  const sequenced = await prisma.$transaction(async (tx) => {
    await lockDesktop(tx, host.hostApiKeyId);
    const row = await tx.mcpHostRequest.findUnique({
      where: { externalId: requestId },
      select: { status: true },
    });
    if (
      row === null ||
      (row.status !== 'PENDING' && row.status !== 'DELIVERED')
    )
      return null;
    const sequence =
      row.status === 'DELIVERED'
        ? Number(
            (
              await tx.$queryRaw<
                { value: bigint }[]
              >`SELECT nextval(pg_get_serial_sequence('mcp_host_requests', 'id')) AS value`
            )[0].value,
          )
        : null;
    const { count } = await tx.mcpHostRequest.updateMany({
      where: { externalId: requestId, status: row.status },
      data: {
        status: 'WITHDRAWN',
        withdrawnReason: reason,
        withdrawalSequence: sequence,
      },
    });
    return count === 1 ? { sequence } : null;
  });
  if (sequenced === null) return false;
  if (sequenced.sequence !== null) await wakeDesktop(host.hostApiKeyId);
  return true;
}

/** A withdrawal the stream sends itself, at the request's own place. */
async function withdrawInStream(
  id: number,
  reason: McpHostRequestWithdrawal['reason'],
): Promise<void> {
  await prisma.mcpHostRequest.updateMany({
    where: { id, status: { in: ['PENDING', 'DELIVERED'] } },
    data: { status: 'WITHDRAWN', withdrawnReason: reason },
  });
}

function withdrawalReason(
  value: string | null,
): McpHostRequestWithdrawal['reason'] {
  return value === 'deadline' ||
    value === 'caller_gone' ||
    value === 'redelivery_refused'
    ? value
    : 'caller_gone';
}

export type DesktopHostOutcome =
  | {
      readonly kind: 'answered';
      readonly status: number;
      readonly headers: Partial<
        Record<(typeof MCP_HOST_RESPONSE_HEADERS)[number], string>
      >;
      readonly body: Buffer;
    }
  | { readonly kind: 'withdrawn'; readonly reason: string }
  | { readonly kind: 'timeout' };

const POLL_START_MS = 100;
const POLL_MAX_MS = 1_000;

/**
 * Waits for the desktop to settle a request, until its deadline or `signal`.
 * Past the deadline, or when the caller goes, the request is withdrawn so a
 * late answer can't apply.
 */
export async function awaitDesktopHostAnswer(
  requestId: string,
  deadlineAt: Date,
  signal: AbortSignal,
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => number = () => Date.now(),
): Promise<DesktopHostOutcome> {
  let wait = POLL_START_MS;
  for (;;) {
    const row = await prisma.mcpHostRequest.findUnique({
      where: { externalId: requestId },
      select: {
        status: true,
        withdrawnReason: true,
        responseStatus: true,
        responseHeaders: true,
        responseBodyBase64: true,
      },
    });
    if (row === null) return { kind: 'withdrawn', reason: 'caller_gone' };
    if (row.status === 'ANSWERED' && row.responseStatus !== null)
      return {
        kind: 'answered',
        status: row.responseStatus,
        headers: pickHeaders(row.responseHeaders, MCP_HOST_RESPONSE_HEADERS),
        body: Buffer.from(row.responseBodyBase64 ?? '', 'base64'),
      };
    if (row.status === 'WITHDRAWN')
      return { kind: 'withdrawn', reason: row.withdrawnReason ?? 'deadline' };
    if (signal.aborted) {
      if (await withdrawDesktopHostRequest(requestId, 'caller_gone'))
        return { kind: 'withdrawn', reason: 'caller_gone' };
      continue;
    }
    const left = deadlineAt.getTime() - now();
    if (left <= 0) {
      if (await withdrawDesktopHostRequest(requestId, 'deadline'))
        return { kind: 'timeout' };
      continue;
    }
    await sleep(Math.min(wait, left));
    wait = Math.min(wait * 2, POLL_MAX_MS);
  }
}

/** One frame of a desktop's stream, in sequence order. */
export type DesktopHostFrame =
  | {
      readonly kind: 'request';
      readonly sequence: number;
      readonly occurredAt: Date;
      readonly item: McpHostRequest;
      /** Marks it delivered right before it is sent; false when it can't be. */
      readonly claim: () => Promise<boolean>;
      /**
       * After a lost claim: the withdrawal to send instead. A request still
       * pending past its deadline is withdrawn for it; one another stream of
       * this desktop delivered first is refused here as on a reopen, so it
       * runs at most once and every stream tells the desktop.
       */
      readonly lost: () => Promise<McpHostRequestWithdrawal>;
    }
  | {
      readonly kind: 'withdrawal';
      readonly sequence: number;
      readonly occurredAt: Date;
      readonly item: McpHostRequestWithdrawal;
    };

const PAGE = 32;

/**
 * The frames for `hostApiKeyId` after `afterSequence`: its open requests,
 * and the withdrawals of requests it was sent. A request already delivered
 * (to a stream that dropped before its answer) or past its deadline is
 * withdrawn here and yields its withdrawal instead.
 */
export async function desktopHostFrames(
  hostApiKeyId: number,
  afterSequence: number,
  now: Date,
): Promise<DesktopHostFrame[]> {
  // One snapshot for both pages: the desktop's lock commits its sequence in
  // order, so a sequence seen in either page means every lower one is seen
  // in both, and a cursor past it skips nothing.
  const [withdrawn, rows] = await prisma.$transaction(
    [
      prisma.mcpHostRequest.findMany({
        where: {
          hostApiKeyId,
          withdrawalSequence: { gt: afterSequence },
          // Past its deadline the desktop drops a request itself, so its
          // withdrawal is moot: a new subscription replays only the live
          // ones, never the key's whole history.
          deadlineAt: { gt: now },
        },
        orderBy: { withdrawalSequence: 'asc' },
        take: PAGE,
        select: {
          externalId: true,
          withdrawnReason: true,
          withdrawalSequence: true,
          updatedAt: true,
        },
      }),
      prisma.mcpHostRequest.findMany({
        where: {
          hostApiKeyId,
          id: { gt: afterSequence },
          status: { in: ['PENDING', 'DELIVERED'] },
        },
        orderBy: { id: 'asc' },
        take: PAGE,
        select: {
          id: true,
          externalId: true,
          status: true,
          method: true,
          headers: true,
          bodyBase64: true,
          deadlineAt: true,
          createdAt: true,
          chatExternalId: true,
          chatTitle: true,
          connection: {
            select: { externalId: true, upstreamUrl: true, kind: true },
          },
        },
      }),
    ],
    { isolationLevel: 'RepeatableRead' },
  );
  // Merged in order and cut where either page ends. A row past the cut is
  // left untouched for the next page: withdrawing it here would drop its
  // frame for good.
  const cut = Math.min(
    withdrawn.length === PAGE
      ? (withdrawn.at(-1)?.withdrawalSequence ?? Infinity)
      : Infinity,
    rows.length === PAGE ? (rows.at(-1)?.id ?? Infinity) : Infinity,
  );
  const frames: DesktopHostFrame[] = withdrawn.flatMap((row) =>
    row.withdrawalSequence === null
      ? []
      : [
          {
            kind: 'withdrawal' as const,
            sequence: row.withdrawalSequence,
            occurredAt: row.updatedAt,
            item: {
              requestId: row.externalId,
              withdrawn: true as const,
              reason: withdrawalReason(row.withdrawnReason),
            },
          },
        ],
  );
  for (const row of rows) {
    if (row.id > cut) break;
    const server = desktopServerOf(row.connection.upstreamUrl);
    const reason: McpHostRequestWithdrawal['reason'] | null =
      row.status === 'DELIVERED'
        ? 'redelivery_refused'
        : row.deadlineAt <= now
          ? 'deadline'
          : row.connection.kind !== 'DESKTOP' || server === null
            ? 'caller_gone'
            : null;
    if (reason !== null) {
      await withdrawInStream(row.id, reason);
      frames.push({
        kind: 'withdrawal',
        sequence: row.id,
        occurredAt: row.createdAt,
        item: { requestId: row.externalId, withdrawn: true, reason },
      });
      continue;
    }
    if (server === null) continue;
    const method =
      row.method === 'GET' || row.method === 'DELETE' ? row.method : 'POST';
    frames.push({
      kind: 'request',
      sequence: row.id,
      occurredAt: row.createdAt,
      item: {
        requestId: row.externalId,
        connectionId: row.connection.externalId,
        serverId: server.serverId,
        configId: server.configId,
        method,
        headers: pickHeaders(row.headers, MCP_HOST_REQUEST_HEADERS),
        bodyBase64: row.bodyBase64,
        deadlineAt: row.deadlineAt.toISOString(),
        chat: { id: row.chatExternalId, title: row.chatTitle },
      },
      lost: async () => {
        await prisma.mcpHostRequest.updateMany({
          where: {
            id: row.id,
            status: 'PENDING',
            deadlineAt: { lte: new Date() },
          },
          data: { status: 'WITHDRAWN', withdrawnReason: 'deadline' },
        });
        const settled = await prisma.mcpHostRequest.findUnique({
          where: { externalId: row.externalId },
          select: { status: true, withdrawnReason: true },
        });
        if (settled?.status === 'DELIVERED')
          await withdrawDesktopHostRequest(
            row.externalId,
            'redelivery_refused',
          );
        return {
          requestId: row.externalId,
          withdrawn: true,
          reason:
            settled?.status === 'WITHDRAWN'
              ? withdrawalReason(settled.withdrawnReason)
              : 'redelivery_refused',
        };
      },
      claim: async () => {
        const at = new Date();
        const { count } = await prisma.mcpHostRequest.updateMany({
          where: {
            id: row.id,
            status: 'PENDING',
            deadlineAt: { gt: at },
          },
          data: { status: 'DELIVERED', deliveredAt: at },
        });
        return count === 1;
      },
    });
  }
  return frames
    .filter((frame) => frame.sequence <= cut)
    .sort((a, b) => a.sequence - b.sequence);
}

/**
 * One item `desktopHostStream` yields. `ready` runs right before the item is
 * sent, after any wait for room, and claims a request then: until it does,
 * and when the claim is lost, `item` is the request's withdrawal, so a
 * request is sent at most once and never after it was settled.
 */
export interface DesktopHostStreamItem {
  readonly sequence: number;
  readonly occurredAt: Date;
  readonly itemId: string;
  readonly item: McpHostRequest | McpHostRequestWithdrawal;
  readonly ready?: () => Promise<void>;
}

function streamItem(frame: DesktopHostFrame): DesktopHostStreamItem {
  const base = {
    sequence: frame.sequence,
    occurredAt: frame.occurredAt,
    itemId: `${frame.kind}:${frame.item.requestId}`,
  };
  if (frame.kind === 'withdrawal') return { ...base, item: frame.item };
  let item: McpHostRequest | McpHostRequestWithdrawal = {
    requestId: frame.item.requestId,
    withdrawn: true,
    reason: 'caller_gone',
  };
  return {
    ...base,
    get item() {
      return item;
    },
    ready: async () => {
      item = (await frame.claim()) ? frame.item : await frame.lost();
    },
  };
}

/**
 * A desktop's stream after `afterSequence`, until `signal` or `enabled`
 * answers false: it waits for the proxy's next request or withdrawal rather
 * than ending. Returns `disabled` when reach-back was turned off.
 */
export async function* desktopHostStream(
  hostApiKeyId: number,
  afterSequence: number,
  signal: AbortSignal,
  enabled: () => Promise<boolean> = () => Promise.resolve(true),
): AsyncGenerator<DesktopHostStreamItem, 'disabled' | 'closed'> {
  // Registered before the first read, so no request in between is missed.
  const watch = watchDesktopHost(hostApiKeyId);
  try {
    let last = afterSequence;
    while (!signal.aborted) {
      if (!(await enabled())) return 'disabled';
      const page = await desktopHostFrames(hostApiKeyId, last, new Date());
      if (page.length === 0) {
        await watch.next(signal);
        continue;
      }
      for (const frame of page) {
        last = frame.sequence;
        yield streamItem(frame);
      }
    }
    return 'closed';
  } finally {
    watch.close();
  }
}

/**
 * Settles a request delivered to this desktop with its answer. The first
 * answer wins; a later one, or one after a withdrawal, is `already_settled`.
 * Null when no request of this desktop has the id.
 */
export async function respondToDesktopHostRequest(
  hostApiKeyId: number,
  params: McpHostRequestRespondParams,
  now: Date = new Date(),
): Promise<McpHostRequestRespondResult | null> {
  const { count } = await prisma.mcpHostRequest.updateMany({
    where: {
      externalId: params.requestId,
      hostApiKeyId,
      status: 'DELIVERED',
      deadlineAt: { gt: now },
    },
    data: {
      status: 'ANSWERED',
      answeredAt: now,
      responseStatus: params.status,
      responseHeaders: pickHeaders(params.headers, MCP_HOST_RESPONSE_HEADERS),
      responseBodyBase64: params.bodyBase64,
    },
  });
  if (count === 1)
    return {
      requestId: params.requestId,
      outcome: 'applied',
      settledAt: now.toISOString(),
    };
  const row = await prisma.mcpHostRequest.findFirst({
    where: { externalId: params.requestId, hostApiKeyId },
    select: { answeredAt: true, updatedAt: true },
  });
  if (row === null) return null;
  return {
    requestId: params.requestId,
    outcome: 'already_settled',
    settledAt: (row.answeredAt ?? row.updatedAt).toISOString(),
  };
}

/**
 * Whether a proxy caller may reach `connectionUserId`'s desktop (D27). A
 * cloud turn's proxy key is minted for its chat's workspace owner, not the
 * turn's author, so the proxy cannot tell who wrote a turn. Until it can
 * (CAN-6275), it fails closed: only a cloud chat session key, bound to one
 * cloud chat that only its owner can write in, qualifies. That is a chat in
 * a personal workspace (no organization owner) of the connection's user that
 * is not shared: a shared chat's recipient with PROMPT writes turns in the
 * owner's session (cloud-chat-access.ts), so any share refuses.
 */
export async function desktopReachAllowed(
  caller: { readonly apiKeyId: number; readonly apiKeySource: string },
  connectionUserId: number,
): Promise<DesktopHostChat | null> {
  if (caller.apiKeySource !== 'COWORK_SESSION') return null;
  const key = await prisma.userApiKey.findUnique({
    where: { id: caller.apiKeyId },
    select: { coreSessionId: true },
  });
  if (!key?.coreSessionId) return null;
  const chats = await prisma.cloudChat.findMany({
    where: { coreAgentSessionId: key.coreSessionId },
    select: {
      externalId: true,
      title: true,
      sharedContainer: { select: { id: true } },
      workspace: {
        select: {
          ownerOrganizationId: true,
          account: { select: { userId: true } },
        },
      },
    },
    take: 2,
  });
  if (chats.length !== 1) return null;
  const { workspace, sharedContainer, externalId, title } = chats[0];
  return sharedContainer === null &&
    workspace.ownerOrganizationId === null &&
    workspace.account.userId === connectionUserId
    ? { id: externalId, title: title ?? '' }
    : null;
}
