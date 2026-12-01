// ---------------------------------------------------------------------------
// Web core protocol connections (CAN-4155, doc 03 HTTP adapter).
//
// One connection is a row bound to the browser session that opened it; each
// JSON-RPC request is POSTed to it and answered in the response body. This
// serves `core.runtime.initialize` and `core.client.lease.*` with the catalog
// semantics and the ADR 13a HTTP row: the lease is the liveness signal,
// renewal is clamped to 15-120 s (30 s default from the client) and the TTL is
// three renewals. The store is Postgres, so every pod sees the same leases;
// each call locks its connection row, so calls on one connection apply in
// order. No previousLeaseId grace applies over HTTP, but an acquire key
// replayed on another of the session's connections moves its live lease there.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import { after } from 'next/server';
import {
  CANOPY_JSON_RPC_PROTOCOL_ERROR_CODES,
  CORE_CLIENT_LEASE_EVICTED,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CoreRuntimeInitializeParamsSchema,
  CoreRuntimeManifestGetParamsSchema,
  encodeCanopyError,
  parseCanopyJsonRpcMessage,
  type CanopyErrorPayload,
  type CanopyJsonRpcId,
  type CanopyJsonRpcMessage,
  type CanopyJsonRpcRequest,
  type CoreClientLease,
  type CoreRuntimeInitializeResult,
} from '@canopy/protocol/canopy-core';
import { Prisma } from '../../../generated/client';
import {
  loadCurrentAccountUser,
  type CurrentAccountUser,
} from '@/lib/account/auth-gate-service';
import { getBearerToken, hashApiKey } from '@/lib/api-keys';
import {
  bearerAuthThrottledResponse,
  checkBearerAuthFailureLimit,
  createSharedBearerLookup,
  recordBearerAuthFailure,
  recordBearerAuthSuccess,
  recordBearerAuthRefusal,
} from '@/lib/auth/bearer-auth-failure-limit';
import { desktopKeyStands } from '@/lib/web-core/connection-owner';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRequest } from '@/lib/brand';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import {
  getCurrentBrowserSessionRowId,
  getCurrentSessionUser,
  jsonError,
} from '@/lib/session-user';
import { bindVerifiedSessionUser } from '@/lib/session-user-scope';
import {
  WebCoreIdentityUnavailableError,
  webCoreIdentity,
  webCorePrincipalId,
} from '@/lib/web-core/identity';
import {
  isWebCoreOperation,
  WEB_CORE_HANDLERS,
  webCoreGrants,
  webCoreRetryAfterTransient,
  webCoreManifestOperations,
  webCoreUnavailableOperations,
} from '@/lib/web-core/manifest';
import {
  WebCoreError,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';
import { webCoreCauseLogField } from '@/lib/web-core/log-cause';
import { enqueueWebCorePush } from '@/lib/web-core/pushes';
import { openWebCoreSubscription } from '@/lib/web-core/streams';
import {
  endOrphanedTerminals,
  endRecordedTerminals,
  lockSessionTerminals,
  markSessionSignedOut,
  type RecordedTerminal,
} from '@/lib/web-core/terminals';
import { CHAT_CONVERSATION_CHANGED } from '@/lib/web-core/events';
import { logWithheldReviewPublish } from '@/lib/web-core/pull-request-reviews';

const log = loggerFor('web-core');

const PROTOCOL_VERSIONS = [1];
const INITIALIZE = 'core.runtime.initialize';
const ACQUIRE = 'core.client.lease.acquire';
const RENEW = 'core.client.lease.renew';
const RELEASE = 'core.client.lease.release';
const MANIFEST = 'core.runtime.manifest.get';
/** The connection's own instructions, which the gate serves itself. */
const INSTRUCTIONS: ReadonlySet<string> = new Set([
  INITIALIZE,
  ACQUIRE,
  RENEW,
  RELEASE,
  MANIFEST,
]);
const MIN_RENEW_MS = 15_000;
const MAX_RENEW_MS = 120_000;
const TTL_RENEWALS = 3;
/**
 * How long a connection outlives its lease: time to initialize and acquire on
 * a new connection, to re-acquire after release or eviction, and to receive
 * the eviction push.
 */
// shortcut: acquire keys live until the session ends; prune fenced keys in the
// sweep if sessions start outliving their keys' usefulness by much.
const UNLEASED_TTL_MS = 90_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * What a connection belongs to: a browser session row, or the desktop key it
 * was opened with (CAN-5989). Ending either ends the connection.
 */
export type WebCoreAuth =
  | WebCoreConnectionAuth
  /**
   * A cloud chat's agent actions acting as the chat's owner (CAN-6339):
   * trusted in-process calls only (`in-process.ts`), never a connection.
   */
  | {
      readonly kind: 'agent-chat';
      readonly chatId: string;
      /**
       * The agent tool call this session serves, when it may start a
       * delegate (CAN-6301): the chat's running turn and the call's
       * agent-actions idempotency key. Only `core.managedDelegation.spawn`
       * reads it; it never comes from params.
       */
      readonly delegationCall?: {
        readonly parentTurnId: string;
        readonly callKey: string;
      };
    }
  /**
   * The hosted MCP server acting for an agent connection's owner
   * (CAN-6340): trusted in-process calls only, never a connection.
   */
  | { readonly kind: 'agent-connection'; readonly agentConnectionId: number }
  /**
   * A cloud run's host steps acting as the run's person (CAN-6857), such as
   * a send-agent-message step writing to their cloud project: trusted
   * in-process calls only, never a connection.
   */
  | { readonly kind: 'cloud-run'; readonly executionId: string }
  /**
   * A cloud worktree's hook starting its workflow as the project's person
   * (CAN-6882): trusted in-process calls only, never a connection.
   */
  | { readonly kind: 'cloud-hook'; readonly firingId: string }
  /**
   * A cloud workflow schedule starting its workflow as the schedule's person
   * (CAN-6914): trusted in-process calls only, never a connection.
   */
  | { readonly kind: 'cloud-schedule'; readonly firingId: string };

/** What a connection can belong to. */
type WebCoreConnectionAuth =
  | { readonly kind: 'browser'; readonly sessionId: number }
  | {
      readonly kind: 'desktop-key';
      readonly userApiKeyId: number;
      /**
       * The web core connection the request came over; absent only while
       * the desktop opens one. Reports the desktop sends count only while
       * this connection is live (CAN-6659).
       */
      readonly connectionRowId?: number;
    };

/** The authenticated caller a connection belongs to. */
export interface WebCoreSession {
  readonly auth: WebCoreAuth;
  readonly brandId: string;
  /** `user:<externalId>`; the only source of the session's grants. */
  readonly principalId: string;
  /**
   * The caller and its request, for the domain services handlers call.
   * Server-side only: never serialized into a reply, manifest or push.
   */
  readonly user: CurrentAccountUser;
  readonly request: Request;
}

/**
 * The largest JSON-RPC message the connection route reads: a 10 MiB
 * attachment upload in base64 (CAN-5988) with room for its envelope.
 */
export const WEB_CORE_MESSAGE_MAX_BYTES = 16 * 1024 * 1024;

/** The prefix of the token a desktop-key connection's requests carry. */
export const WEB_CORE_CONNECTION_TOKEN_PREFIX = 'cwc_';
const DESKTOP_KEY_PREFIX = 'csk_';

/**
 * The caller and brand of a web core request, or the refusal to send.
 *
 * - A browser sends its cookie session; the bearer header is ignored. Guests
 *   are refused (v1 gap: guest cloud chats stay on the REST path).
 * - A desktop opens a connection (`connectionId` undefined) with its desktop
 *   key as `Bearer csk_…`, checked as the auth-link exchange checks it, and
 *   only an `OAUTH_DESKTOP` key qualifies. Every later request carries the
 *   connection token the open returned, valid only for that connection, its
 *   brand and its lifetime; the key behind it is checked again each time.
 */
export function resolveWebCoreSession(
  request: Request,
  connectionId?: string,
): Promise<WebCoreSession | Response> {
  // The cloud route gate and the handler resolve the same request once.
  let resolved = resolvedByRequest.get(request);
  if (resolved === undefined) {
    resolved = resolveUncached(request, connectionId);
    resolvedByRequest.set(request, resolved);
    void resolved.catch(() => resolvedByRequest.delete(request));
  }
  return resolved;
}

const resolvedByRequest = new WeakMap<
  Request,
  Promise<WebCoreSession | Response>
>();

/** The cloud route gate's caller for a web core connection route. */
export async function webCoreSurfaceUser(
  request: Request,
  connectionId?: string,
): Promise<CurrentAccountUser | Response> {
  const session = await resolveWebCoreSession(request, connectionId);
  return session instanceof Response ? session : session.user;
}

async function resolveUncached(
  request: Request,
  connectionId: string | undefined,
): Promise<WebCoreSession | Response> {
  const bearer = getBearerToken(request);
  if (bearer?.startsWith(WEB_CORE_CONNECTION_TOKEN_PREFIX))
    return resolveConnectionToken(request, bearer, connectionId);
  if (bearer?.startsWith(DESKTOP_KEY_PREFIX))
    return connectionId === undefined
      ? resolveDesktopKey(request)
      : jsonError(401, 'Unauthorized');
  const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
  if (!auth.ok) return auth.response;
  const principalId = webCorePrincipalId(auth.user);
  if (principalId === null) return jsonError(403, 'Forbidden');
  const sessionId = await getCurrentBrowserSessionRowId(request, auth.user.id);
  if (sessionId === null) return jsonError(401, 'Unauthorized');
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response) return brand;
  return {
    auth: { kind: 'browser', sessionId },
    brandId: brand.id,
    principalId,
    user: auth.user,
    request,
  };
}

async function desktopSession(
  request: Request,
  userApiKeyId: number,
  userId: number,
  connectionRowId?: number,
): Promise<WebCoreSession | Response> {
  const user = await loadCurrentAccountUser(userId);
  if (user === null || user.status !== 'ACTIVE')
    return jsonError(403, 'Forbidden');
  const principalId = webCorePrincipalId(user);
  if (principalId === null) return jsonError(403, 'Forbidden');
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response) return brand;
  // Handlers and catalog loaders that resolve the session user from the
  // request get this caller, not a cookie lookup that finds none.
  bindVerifiedSessionUser(request, user);
  return {
    auth:
      connectionRowId === undefined
        ? { kind: 'desktop-key', userApiKeyId }
        : { kind: 'desktop-key', userApiKeyId, connectionRowId },
    brandId: brand.id,
    principalId,
    user,
    request,
  };
}

async function resolveDesktopKey(
  request: Request,
): Promise<WebCoreSession | Response> {
  const api = await getCurrentCanopyApiUser(request);
  if (!api.ok) return jsonError(api.status, api.error);
  if (api.user.apiKeySource !== 'OAUTH_DESKTOP' || api.user.isServiceAccount)
    return jsonError(403, 'Forbidden');
  return desktopSession(request, api.user.apiKeyId, api.user.id);
}

/** The connection the token names, expired or not (CAN-8220). */
function loadConnectionByToken(
  connectionId: string,
  tokenHash: string,
  brandId: string,
) {
  return prisma.webCoreConnection.findFirst({
    where: { externalId: connectionId, tokenHash, brandId },
    select: {
      id: true,
      expiresAt: true,
      userApiKey: {
        select: {
          id: true,
          userId: true,
          source: true,
          scope: true,
          expiresAt: true,
        },
      },
    },
  });
}

/** One connection lookup per failed-bearer attempt, connection and brand. */
const connectionTokenLookup =
  createSharedBearerLookup<Awaited<ReturnType<typeof loadConnectionByToken>>>();

/**
 * A connection token is held to the failed bearer authentication limit
 * (CAN-8220) before its lookup: a token that names no connection counts as a
 * failure. One whose connection expired, or whose desktop key no longer
 * stands, proves the token was real: it keeps its 401, so the desktop opens a
 * new connection, and counts against that token only. A connection the sweep
 * already deleted can't be told from an unknown one and counts as unknown.
 */
async function resolveConnectionToken(
  request: Request,
  token: string,
  connectionId: string | undefined,
): Promise<WebCoreSession | Response> {
  if (connectionId === undefined || !UUID.test(connectionId))
    return jsonError(401, 'Unauthorized');
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response) return brand;
  const gate = checkBearerAuthFailureLimit(request, token);
  if (gate.limited) return bearerAuthThrottledResponse(gate.retryAfterSeconds);
  const now = new Date();
  const row = await connectionTokenLookup(
    gate.attempt,
    `${connectionId}:${brand.id}`,
    () => loadConnectionByToken(connectionId, hashApiKey(token), brand.id),
  );
  const key = row?.userApiKey ?? null;
  if (row === null || key === null) {
    recordBearerAuthFailure(gate.attempt);
    return jsonError(401, 'Unauthorized');
  }
  if (row.expiresAt <= now || !desktopKeyStands(key, now)) {
    recordBearerAuthRefusal(gate.attempt);
    return jsonError(401, 'Unauthorized');
  }
  recordBearerAuthSuccess(gate.attempt);
  return desktopSession(request, key.id, key.userId, row?.id);
}

/** What this caller's connections belong to; an in-process caller has none. */
function connectionAuth(session: WebCoreSession): WebCoreConnectionAuth {
  if (
    session.auth.kind === 'agent-chat' ||
    session.auth.kind === 'agent-connection' ||
    session.auth.kind === 'cloud-run' ||
    session.auth.kind === 'cloud-hook' ||
    session.auth.kind === 'cloud-schedule'
  )
    throw fail(
      'failed_precondition',
      'An in-process caller opens no connection.',
    );
  return session.auth;
}

/** The owner columns of a connection or acquire row for this caller. */
function ownerOf(
  session: WebCoreSession,
): { sessionId: number } | { userApiKeyId: number } {
  const auth = connectionAuth(session);
  return auth.kind === 'browser'
    ? { sessionId: auth.sessionId }
    : { userApiKeyId: auth.userApiKeyId };
}

function ownerSql(session: WebCoreSession): Prisma.Sql {
  const auth = connectionAuth(session);
  return auth.kind === 'browser'
    ? Prisma.sql`"session_id" = ${auth.sessionId}`
    : Prisma.sql`"user_api_key_id" = ${auth.userApiKeyId}`;
}

function fail(
  kind: CanopyErrorPayload['kind'],
  message: string,
  code?: CanopyErrorPayload['code'],
): WebCoreError {
  return new WebCoreError({
    kind,
    message,
    ...(code ? { code } : {}),
    retry:
      kind === 'conflict'
        ? { kind: 'after_refresh', resource: 'core.client.lease' }
        : { kind: 'never' },
  });
}

/**
 * Opens a connection for this caller. A desktop-key connection also gets its
 * token, returned here once and stored only as a hash.
 */
export async function openWebCoreConnection(
  session: WebCoreSession,
): Promise<{ connectionId: string; connectionToken?: string }> {
  const token =
    session.auth.kind === 'desktop-key'
      ? `${WEB_CORE_CONNECTION_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
      : null;
  const { externalId } = await prisma.webCoreConnection.create({
    data: {
      ...ownerOf(session),
      brandId: session.brandId,
      expiresAt: new Date(Date.now() + UNLEASED_TTL_MS),
      ...(token === null ? {} : { tokenHash: hashApiKey(token) }),
    },
    select: { externalId: true },
  });
  return token === null
    ? { connectionId: externalId }
    : { connectionId: externalId, connectionToken: token };
}

/**
 * Marks a session signed out and reads its recorded shells. A failure (a
 * database outage) must not fail the release: it is logged, the records
 * stay, and the user's next connection ends them, as it does a create in
 * flight that the lost mark no longer fences.
 */
function sessionTerminals(
  sessionId: number,
): Promise<readonly RecordedTerminal[]> {
  return prisma
    .$transaction(async (tx) => {
      // Under the session's lock, marked before the read: a create still in
      // flight either recorded its shell already, and is read here, or finds
      // the mark and kills its shell (CAN-6549).
      await lockSessionTerminals(tx, sessionId);
      await markSessionSignedOut(tx, sessionId);
      return tx.webCoreTerminal.findMany({
        where: { sessionId },
        select: {
          terminalId: true,
          chatId: true,
          coreAgentSessionId: true,
          userId: true,
        },
      });
    })
    .catch((error: unknown) => {
      log.error('sign-out terminal read failed', { sessionId, error });
      return [];
    });
}

/**
 * After a browser opens a connection, ends the user's shells whose session
 * is gone: a sign-out that couldn't end them left them for this (CAN-6195).
 */
export function endOrphanedTerminalsLater(session: WebCoreSession): void {
  if (session.auth.kind !== 'browser') return;
  const userId = session.user.id;
  after(() =>
    endOrphanedTerminals(userId).catch((error: unknown) =>
      log.warn('orphaned terminal kill failed', { userId, error }),
    ),
  );
}

/** Ends a connection and its leases; false when it is not this session's. */
export async function closeWebCoreConnection(
  session: WebCoreSession,
  connectionId: string,
): Promise<boolean> {
  if (!UUID.test(connectionId)) return false;
  const { count } = await prisma.webCoreConnection.deleteMany({
    where: {
      externalId: connectionId,
      ...ownerOf(session),
      brandId: session.brandId,
    },
  });
  return count > 0;
}

/** This session's live connection, or null; for the push stream. */
export function findWebCoreConnection(
  session: WebCoreSession,
  connectionId: string,
): Promise<{
  id: number;
  externalId: string;
  lastSentPushSequence: number;
} | null> {
  if (!UUID.test(connectionId)) return Promise.resolve(null);
  return prisma.webCoreConnection.findFirst({
    where: {
      externalId: connectionId,
      ...ownerOf(session),
      brandId: session.brandId,
      expiresAt: { gt: new Date() },
    },
    select: { id: true, externalId: true, lastSentPushSequence: true },
  });
}

/**
 * Ends a lapsed lease (ADR 13a: over POST plus SSE the lease TTL is the only
 * observable delivery failure, so it is the only eviction trigger), keeps its
 * connection for a re-acquire, and pushes the eviction to it. The caller
 * holds the connection's row lock.
 */
export async function evictWebCoreLease(
  tx: Prisma.TransactionClient,
  lease: {
    readonly id: number;
    readonly externalId: string;
    readonly connectionId: number;
  },
  now: Date,
): Promise<void> {
  await tx.webCoreClientLease.update({
    where: { id: lease.id },
    data: { endedAt: now, endReason: 'EVICTED' },
  });
  await tx.webCoreConnection.update({
    where: { id: lease.connectionId },
    data: { expiresAt: new Date(now.getTime() + UNLEASED_TTL_MS) },
  });
  // Its streams end with it, each with the cancelled end frame the pump's
  // end() stores (cursor at its resume position), so a push stream opened
  // later still sends it. jsonb_build_object keeps the sequence a number.
  await tx.$executeRaw`
    UPDATE web_core_subscriptions
    SET ended_at = ${now},
        updated_at = ${now},
        end_frame = jsonb_build_object(
          'subscriptionId', external_id::text,
          'cursor', jsonb_build_object(
            'daemonEpoch', resume_epoch,
            'sequence', resume_sequence
          ),
          'outcome', 'cancelled',
          'error', NULL
        )
    WHERE connection_id = ${lease.connectionId} AND ended_at IS NULL`;
  await enqueueWebCorePush(tx, lease.connectionId, {
    jsonrpc: '2.0',
    method: CORE_CLIENT_LEASE_EVICTED,
    params: {
      leaseId: lease.externalId,
      reason: 'expired',
      releasedRegistrationCount: 0,
    },
  });
}

type LeaseRow = Prisma.WebCoreClientLeaseGetPayload<object>;

function view(lease: LeaseRow): CoreClientLease {
  return {
    leaseId: lease.externalId,
    clientInstanceId: lease.clientInstanceId,
    expiresAt: lease.expiresAt.toISOString(),
    renewAfterMs: lease.renewAfterMs,
    revision: lease.revision,
  };
}

/**
 * Serves one POSTed message on a connection. Returns the JSON-RPC reply, null
 * when the message needs none, or `not_found` when the connection is not this
 * session's or has lapsed.
 */
export async function serveWebCoreMessage(
  session: WebCoreSession,
  connectionId: string,
  body: unknown,
): Promise<CanopyJsonRpcMessage | null | 'not_found'> {
  if (!UUID.test(connectionId)) return 'not_found';
  const parsed = parseCanopyJsonRpcMessage(body);
  if (!parsed.success)
    return {
      jsonrpc: '2.0',
      id: null,
      error: {
        code: CANOPY_JSON_RPC_PROTOCOL_ERROR_CODES.invalidRequest,
        message: parsed.error.message,
      },
    };
  const message = parsed.message;
  // Reverse RPC and client notifications are not served yet.
  if (!('method' in message) || !('id' in message)) return null;
  const { id, method, params } = message;
  const timing = admissionTiming(method);
  // A call to an operation with a standing refusal runs no availability
  // predicate, its own or any other's: the gate answers it below.
  // Evaluated before the lock, so no predicate holds it.
  const unavailable =
    standingRefusal(method) === undefined
      ? await webCoreUnavailableOperations(session)
      : new Set([method]);
  timing.mark('flags');
  // Read before the transaction, which holds a pooled connection: a sign-out
  // ends the shells its session started (CAN-6195).
  const signedOut =
    method === RELEASE &&
    params?.reason === 'sign_out' &&
    session.auth.kind === 'browser'
      ? await sessionTerminals(session.auth.sessionId)
      : [];
  const served = await afterEarlierGates(
    connectionId,
    () => {
      timing.mark('queued');
      return serve(
        session,
        connectionId,
        id,
        method,
        params,
        unavailable,
        signedOut,
        timing,
      );
    },
    timing,
  )
    .catch((error: unknown) => {
      // A slow failure (a pool or transaction timeout) is logged too.
      timing.mark('gate');
      timing.report();
      if (!lostRace(error)) throw error;
      // The transaction rolled back whole, so the same call is safe again.
      return errorReply(id, lostRacePayload(method));
    })
    .finally(() => timing.mark('gate'));
  if (served === 'not_found' || !('dispatch' in served)) {
    timing.report();
    return served;
  }
  // The gate committed: the handler runs without the connection lock.
  const { definition, handle } = served.dispatch;
  try {
    const result = await handle({
      session,
      params: definition.idempotency === 'keyed' ? params : withoutMeta(params),
      connection: {
        ...served.connection,
        subscribe: (stream) =>
          openWebCoreSubscription(served.connection, stream),
      },
    });
    return { jsonrpc: '2.0', id, result };
  } catch (error) {
    if (error instanceof WebCoreError) {
      // A refusal that stands for a caught failure (a database, KMS or Core
      // error) carries it as its cause: logged here, once, as the wire
      // payload never shows it, cut to fields safe to log (no message). A
      // refusal with no cause is the answer.
      if (error.cause !== undefined)
        log.warn('web core handler refused', {
          method,
          requestId: id,
          kind: error.payload.kind,
          code: error.payload.code,
          error: webCoreCauseLogField(error.cause),
        });
      return errorReply(id, error.payload);
    }
    // Anything else is this host's fault: logged, never shown to the caller.
    log.error('web core handler failed', { method, requestId: id, error });
    return errorReply(id, {
      kind: 'internal',
      message: 'The operation failed.',
      retry: webCoreRetryAfterTransient(method),
    });
  } finally {
    timing.mark('handler');
    timing.report();
  }
}

/** Admission at or past this is logged with its timings (CAN-6737). */
export const ADMISSION_LOG_MS = 100;

/** A handler at or past this is logged with its timings (CAN-6737). */
export const HANDLER_LOG_MS = 1_000;

type AdmissionStage = 'flags' | 'queued' | 'lock' | 'gate' | 'handler';

/**
 * One call's admission timings on its connection (CAN-6737): the flags read,
 * the wait for the connection's earlier gates, the row lock, the gate's
 * transaction and the handler. Logged once when admission took
 * ADMISSION_LOG_MS or more or the handler HANDLER_LOG_MS or more, with the
 * method's name, the gates queued ahead, and nothing that identifies the
 * connection, chat or person.
 */
interface AdmissionTiming {
  mark(stage: AdmissionStage): void;
  /** Gates queued ahead of this one on its connection when it arrived. */
  ahead: number;
  report(): void;
}

function admissionTiming(method: string): AdmissionTiming {
  const started = performance.now();
  const at = new Map<AdmissionStage, number>();
  let reported = false;
  const since = (from: number, stage: AdmissionStage): number | undefined => {
    const end = at.get(stage);
    return end === undefined ? undefined : Math.round(end - from);
  };
  return {
    ahead: 0,
    mark(stage) {
      if (!at.has(stage)) at.set(stage, performance.now());
    },
    report() {
      if (reported) return;
      reported = true;
      const gateEnd = at.get('gate');
      if (gateEnd === undefined) return;
      const handlerEnd = at.get('handler');
      if (
        gateEnd - started < ADMISSION_LOG_MS &&
        (handlerEnd === undefined || handlerEnd - gateEnd < HANDLER_LOG_MS)
      )
        return;
      const flags = at.get('flags') ?? started;
      const queued = at.get('queued') ?? flags;
      const locked = at.get('lock') ?? queued;
      log.info('web core admission', {
        // A method the manifest names, never a string the caller made up.
        method:
          isWebCoreOperation(method) || INSTRUCTIONS.has(method)
            ? method
            : 'unknown',
        ahead: this.ahead,
        flagsMs: Math.round(flags - started),
        queuedMs: Math.round(queued - flags),
        lockMs: Math.round(locked - queued),
        gateMs: Math.round(gateEnd - queued),
        admissionMs: Math.round(gateEnd - started),
        handlerMs: since(gateEnd, 'handler'),
      });
    },
  };
}

/** Each connection's last queued gate transaction in this process. */
const gateTails = new Map<string, Promise<void>>();

/** Prisma's default interactive transaction timeout; a gate past it has hung. */
const GATE_BOUND_MS = 5_000;

/**
 * Runs a connection's gate once its earlier gates here have ended. They queue
 * on its row lock anyway, but each would hold a pooled connection while it
 * waits, so one page's burst of calls could drain the pool (P2028).
 */
function afterEarlierGates<T>(
  connectionId: string,
  gate: () => Promise<T>,
  timing?: AdmissionTiming,
): Promise<T> {
  const waiting = (gateDepths.get(connectionId) ?? 0) + 1;
  gateDepths.set(connectionId, waiting);
  if (timing) timing.ahead = waiting - 1;
  const previous = gateTails.get(connectionId) ?? Promise.resolve();
  const run = previous.then(gate);
  // Prisma's transaction timeout never settles a callback whose query hangs,
  // so the next gate stops waiting for this one after GATE_BOUND_MS.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = previous.then(
    () =>
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, GATE_BOUND_MS);
      }),
  );
  const tail = Promise.race([
    run.then(
      () => undefined,
      () => undefined,
    ),
    bound,
  ]).finally(() => clearTimeout(timer));
  gateTails.set(connectionId, tail);
  void tail.then(() => {
    if (gateTails.get(connectionId) === tail) gateTails.delete(connectionId);
    // Left once the queue moves past it: ended, or bounded if it hung.
    leaveGate(connectionId);
  });
  return run;
}

/** Each connection's gates queued or running in this process (CAN-6737). */
const gateDepths = new Map<string, number>();

function leaveGate(connectionId: string): void {
  const left = (gateDepths.get(connectionId) ?? 1) - 1;
  if (left <= 0) gateDepths.delete(connectionId);
  else gateDepths.set(connectionId, left);
}

/** Nothing was applied, so the client may send the same call again. */
function lostRacePayload(method: string): CanopyErrorPayload {
  return {
    kind: 'unavailable',
    message: 'A concurrent call on this session was applied first.',
    retry: webCoreRetryAfterTransient(method),
  };
}

const RACE_SQLSTATES = new Set(['40001', '40P01']);

/**
 * Postgres refused the transaction, not the call: two connections inserted
 * one acquire key (unique violation), or a serialization failure or deadlock.
 * The pg adapter reports a raw-query deadlock as P2010 carrying the
 * SQLSTATE, and a serialization failure as a bare `DriverAdapterError`.
 */
export function lostRace(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError)
    return (
      ['P2002', 'P2034'].includes(error.code) ||
      lostRace(error.meta?.driverAdapterError)
    );
  const cause: unknown =
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'name') === 'DriverAdapterError'
      ? Reflect.get(error, 'cause')
      : null;
  if (typeof cause !== 'object' || cause === null) return false;
  const code: unknown = Reflect.get(cause, 'code');
  return (
    Reflect.get(cause, 'kind') === 'TransactionWriteConflict' ||
    (typeof code === 'string' && RACE_SQLSTATES.has(code))
  );
}

// The daemon's refusal, code-free: lease codes are outside the leased
// operations' error schemas.
const LEASE_REQUIRED: CanopyErrorPayload = {
  kind: 'not_found',
  message: 'This operation requires a live client lease on this connection.',
  retry: { kind: 'never' },
};

/**
 * The standing refusal of the served operation `method`, if it has one. The
 * gate answers it without evaluating any availability predicate.
 */
function standingRefusal(method: string): CanopyErrorPayload | undefined {
  return Object.hasOwn(WEB_CORE_HANDLERS, method)
    ? WEB_CORE_HANDLERS[method]?.refusal
    : undefined;
}

/** A gated domain call, to run once the gate's transaction commits. */
interface Dispatch {
  readonly dispatch: WebCoreDomainOperation;
  readonly connection: { readonly id: number; readonly externalId: string };
}

function serve(
  session: WebCoreSession,
  connectionId: string,
  id: CanopyJsonRpcId,
  method: CanopyJsonRpcRequest['method'],
  params: CanopyJsonRpcRequest['params'],
  unavailable: ReadonlySet<string>,
  signedOut: readonly RecordedTerminal[],
  timing?: AdmissionTiming,
): Promise<CanopyJsonRpcMessage | Dispatch | 'not_found'> {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: number }[]>(Prisma.sql`
      SELECT "id" FROM "web_core_connections"
      WHERE "external_id" = ${connectionId}::uuid
        AND ${ownerSql(session)}
        AND "brand_id" = ${session.brandId}
      FOR UPDATE
    `);
    timing?.mark('lock');
    const connection = await tx.webCoreConnection.findUnique({
      where: { id: locked[0]?.id ?? -1 },
    });
    if (!connection) return 'not_found';
    const now = new Date();
    if (connection.expiresAt <= now) {
      await tx.webCoreConnection.delete({ where: { id: connection.id } });
      return 'not_found';
    }
    try {
      const deadlineAt = params._meta?.deadlineAt;
      // Checked under every lock it waits on, so a late request never
      // mutates a lease.
      const checkDeadline = (at: Date): void => {
        if (deadlineAt !== undefined && Date.parse(deadlineAt) <= at.getTime())
          throw new WebCoreError({
            kind: 'deadline_exceeded',
            message: 'The request deadline passed before it was applied.',
            retry: webCoreRetryAfterTransient(method),
          });
      };
      checkDeadline(now);
      const lapsed = await tx.webCoreClientLease.findFirst({
        where: {
          connectionId: connection.id,
          endedAt: null,
          expiresAt: { lte: now },
        },
      });
      if (lapsed) await evictWebCoreLease(tx, lapsed, now);
      const grants = webCoreGrants(session.principalId, session.auth);
      if (method === INITIALIZE) {
        if (connection.protocolVersion !== null)
          throw fail(
            'failed_precondition',
            'The connection is already initialized.',
          );
        const result = initialize(params, session, grants, unavailable);
        await tx.webCoreConnection.update({
          where: { id: connection.id },
          data: { protocolVersion: result.selectedProtocolVersion },
        });
        return { jsonrpc: '2.0', id, result };
      }
      if (!isWebCoreOperation(method))
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: CANOPY_JSON_RPC_PROTOCOL_ERROR_CODES.methodNotFound,
            message: `Unknown method ${method}.`,
          },
        };
      if (connection.protocolVersion === null)
        throw fail(
          'failed_precondition',
          'Call core.runtime.initialize first.',
        );
      // Denied, or unavailable, before any handler runs.
      const operation = webCoreManifestOperations(
        grants,
        unavailable,
        true,
      ).find(({ name }) => name === method);
      if (!operation?.requiredGrants.every((grant) => grants.has(grant))) {
        log.warn('Call refused: permission_denied', {
          method,
          principalId: session.principalId,
        });
        throw fail('permission_denied', `Not allowed to call ${method}.`);
      }
      const standing = standingRefusal(method);
      if (standing !== undefined) throw new WebCoreError(standing);
      if (!operation.available) {
        log.warn('Call refused: capability_unavailable', {
          method,
          principalId: session.principalId,
        });
        throw new WebCoreError({
          kind: 'capability_unavailable',
          message: `${method} is unavailable.`,
          retry: { kind: 'after_refresh', resource: MANIFEST },
        });
      }
      if (Object.hasOwn(WEB_CORE_HANDLERS, method)) {
        const dispatch = WEB_CORE_HANDLERS[method];
        // Lapsed leases were evicted above, so any unended one is live.
        // shortcut: checked at admission only; fence the running handler
        // (as the daemon's fenceLeasedCall does) once a leased handler can
        // outlive its lease.
        if (
          dispatch.requiresLease === true &&
          !(await tx.webCoreClientLease.findFirst({
            where: { connectionId: connection.id, endedAt: null },
            select: { id: true },
          }))
        )
          throw new WebCoreError(LEASE_REQUIRED);
        return {
          dispatch,
          connection: { id: connection.id, externalId: connection.externalId },
        };
      }
      if (method === MANIFEST) {
        const input = CoreRuntimeManifestGetParamsSchema.safeParse(
          withoutMeta(params),
        );
        if (!input.success)
          throw fail('invalid_argument', `Invalid ${MANIFEST} params.`);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            runtime: runtimeDescriptor(session.brandId),
            operations: webCoreManifestOperations(
              grants,
              unavailable,
              input.data.includeUnavailable ?? false,
            ),
            generatedAt: now.toISOString(),
          },
        };
      }
      const live = await tx.webCoreClientLease.findFirst({
        where: { connectionId: connection.id, endedAt: null },
      });
      // The connection outlives its lease, so an eviction can reach it.
      const extend = (leaseExpiresAt: Date): Promise<unknown> =>
        tx.webCoreConnection.update({
          where: { id: connection.id },
          data: {
            expiresAt: new Date(leaseExpiresAt.getTime() + UNLEASED_TTL_MS),
          },
        });
      const definition = CORE_TRANSPORT_INSTRUCTION_DEFINITIONS;
      if (method === ACQUIRE) {
        const input = definition[ACQUIRE].params.safeParse(params);
        if (!input.success)
          throw fail('invalid_argument', `Invalid ${ACQUIRE} params.`);
        const { _meta, ...args } = input.data;
        if (args.interfaceKind !== 'http')
          throw fail(
            'invalid_argument',
            'This binding serves the http interface kind only.',
          );
        const acquireFingerprint = createHash('sha256')
          .update(JSON.stringify(args))
          .digest('hex');
        const scope = {
          brandId: session.brandId,
          clientInstanceId: args.clientInstanceId,
          idempotencyKey: _meta.idempotencyKey,
        };
        const auth = connectionAuth(session);
        const replay = await tx.webCoreLeaseAcquire.findUnique({
          where:
            auth.kind === 'browser'
              ? { scope: { ...scope, sessionId: auth.sessionId } }
              : {
                  keyScope: {
                    ...scope,
                    userApiKeyId: auth.userApiKeyId,
                  },
                },
        });
        if (replay) {
          if (replay.acquireFingerprint !== acquireFingerprint)
            throw fail(
              'invalid_argument',
              'The idempotency key was used with different arguments.',
            );
          const ended = (lease: LeaseRow | null, at: Date): boolean =>
            !lease || lease.endedAt !== null || lease.expiresAt <= at;
          const fenced = (): WebCoreError =>
            fail(
              'not_found',
              'The lease this acquire bound has ended.',
              'core.client.lease.notFound',
            );
          const bound =
            replay.leaseId === null
              ? null
              : await tx.webCoreClientLease.findUnique({
                  where: { id: replay.leaseId },
                });
          // An ended lease never comes back, so it needs no lock.
          if (!bound || ended(bound, now)) throw fenced();
          if (live && bound.id !== live.id)
            throw fail(
              'failed_precondition',
              'This connection already holds another client lease.',
              'core.client.lease.invalidState',
            );
          if (bound.connectionId === connection.id)
            return { jsonrpc: '2.0', id, result: view(bound) };
          // Lock its holder too, so the holder's calls apply in order. Only a
          // connection with no lease locks another, and only to reach a live
          // lease's holder, which never locks another: no lock cycle forms.
          await tx.$queryRaw(Prisma.sql`
            SELECT "id" FROM "web_core_connections"
            WHERE "id" = ${bound.connectionId}
            FOR UPDATE
          `);
          // The wait may have outlasted the lease or the request deadline:
          // judge both by the clock now.
          const lockedAt = new Date();
          checkDeadline(lockedAt);
          const lease = await tx.webCoreClientLease.findUnique({
            where: { id: bound.id },
          });
          if (!lease || ended(lease, lockedAt)) throw fenced();
          // It moved again while this waited; its new holder is not locked
          // here, so the client replays and this locks that one.
          if (lease.connectionId !== bound.connectionId)
            throw new WebCoreError(lostRacePayload(method));
          // A replay from a replacement connection moves the lease here, as
          // the daemon rebinds it, instead of creating a second one.
          const expiresAt = new Date(
            lockedAt.getTime() + lease.renewAfterMs * TTL_RENEWALS,
          );
          const moved = await tx.webCoreClientLease.update({
            where: { id: lease.id },
            data: { connectionId: connection.id, expiresAt },
          });
          await extend(expiresAt);
          return { jsonrpc: '2.0', id, result: view(moved) };
        }
        const remember = (leaseId: number): Promise<unknown> =>
          tx.webCoreLeaseAcquire.create({
            data: {
              ...scope,
              ...ownerOf(session),
              leaseId,
              acquireFingerprint,
            },
          });
        if (live) {
          if (live.clientInstanceId !== args.clientInstanceId)
            throw fail(
              'failed_precondition',
              'This connection already holds another client lease.',
              'core.client.lease.invalidState',
            );
          await remember(live.id);
          return { jsonrpc: '2.0', id, result: view(live) };
        }
        const renewAfterMs = Math.min(
          MAX_RENEW_MS,
          Math.max(MIN_RENEW_MS, args.renewalIntervalMs),
        );
        const expiresAt = new Date(now.getTime() + renewAfterMs * TTL_RENEWALS);
        const lease = await tx.webCoreClientLease.create({
          data: {
            connectionId: connection.id,
            clientInstanceId: args.clientInstanceId,
            label: args.label,
            interactive: args.interactive,
            foreground: args.foreground,
            renewAfterMs,
            expiresAt,
          },
        });
        await remember(lease.id);
        await extend(expiresAt);
        return { jsonrpc: '2.0', id, result: view(lease) };
      }
      const body = withoutMeta(params);
      if (method === RENEW) {
        const input = definition[RENEW].params.safeParse(body);
        if (!input.success)
          throw fail('invalid_argument', `Invalid ${RENEW} params.`);
        if (!live)
          throw fail(
            'not_found',
            'This connection holds no client lease.',
            'core.client.lease.notFound',
          );
        if (live.revision !== input.data.expectedRevision)
          throw fail(
            'conflict',
            'The lease revision changed.',
            'core.client.lease.revisionConflict',
          );
        const expiresAt = new Date(
          now.getTime() + live.renewAfterMs * TTL_RENEWALS,
        );
        const lease = await tx.webCoreClientLease.update({
          where: { id: live.id },
          data: {
            interactive: input.data.interactive,
            foreground: input.data.foreground,
            revision: live.revision + 1,
            expiresAt,
          },
        });
        await extend(expiresAt);
        return { jsonrpc: '2.0', id, result: view(lease) };
      }
      const released = definition[RELEASE].params.safeParse(body);
      if (!released.success)
        throw fail('invalid_argument', `Invalid ${RELEASE} params.`);
      // Signing out ends every cloud terminal this session started (CAN-6195),
      // read before the transaction and killed after the reply. Their kills
      // judge the session by id: its row may be gone by then.
      if (
        released.data.reason === 'sign_out' &&
        session.auth.kind === 'browser' &&
        signedOut.length > 0
      ) {
        const { sessionId } = session.auth;
        after(() => endRecordedTerminals(signedOut, sessionId));
      }
      if (live) {
        await tx.webCoreClientLease.update({
          where: { id: live.id },
          data: { endedAt: now, endReason: 'RELEASED' },
        });
        // Released: the connection lapses UNLEASED_TTL_MS from now.
        await extend(now);
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          released: live !== null,
          releasedRegistrationCount: 0,
          failedRequestIds: [],
        },
      };
    } catch (error) {
      if (error instanceof WebCoreError) return errorReply(id, error.payload);
      throw error;
    }
  });
}

/** Only keyed operations carry request metadata in their params schemas. */
function withoutMeta(params: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(params).filter(([key]) => key !== '_meta'),
  );
}

function errorReply(
  id: CanopyJsonRpcId,
  payload: CanopyErrorPayload,
): CanopyJsonRpcMessage {
  return { jsonrpc: '2.0', id, error: encodeCanopyError(payload) };
}

function runtimeDescriptor(
  brandId: string,
): CoreRuntimeInitializeResult['runtime'] {
  let identity: ReturnType<typeof webCoreIdentity>;
  try {
    identity = webCoreIdentity(brandId);
  } catch (error) {
    if (!(error instanceof WebCoreIdentityUnavailableError)) throw error;
    throw new WebCoreError({
      kind: 'unavailable',
      message: 'The web core identity is not configured.',
      retry: { kind: 'never' },
    });
  }
  return { ...identity, protocolVersions: PROTOCOL_VERSIONS, state: 'ready' };
}

function initialize(
  params: Record<string, unknown>,
  session: WebCoreSession,
  grants: ReadonlySet<string>,
  unavailable: ReadonlySet<string>,
): CoreRuntimeInitializeResult {
  const input = CoreRuntimeInitializeParamsSchema.safeParse(
    withoutMeta(params),
  );
  if (!input.success)
    throw fail('invalid_argument', 'Invalid core.runtime.initialize.');
  void logWithheldReviewPublish(
    session,
    input.data.client.name,
    grants,
    unavailable,
  ).catch(() => undefined);
  const offered = input.data.client.protocolVersions;
  const common = offered.filter((version) =>
    PROTOCOL_VERSIONS.includes(version),
  );
  if (common.length === 0)
    throw new WebCoreError({
      kind: 'failed_precondition',
      message:
        'Protocol version mismatch: restart the daemon or update this client.',
      code: 'core.runtime.invalidState',
      details: {
        supportedProtocolVersions: PROTOCOL_VERSIONS,
        action: 'restart_or_update',
      },
      retry: { kind: 'never' },
    });
  const reached = webCoreManifestOperations(grants, unavailable, false);
  const streams = reached
    .filter(({ kind }) => kind === 'stream')
    .map(({ name }) => name);
  return {
    runtime: runtimeDescriptor(session.brandId),
    selectedProtocolVersion: Math.max(...common),
    capabilities: {
      operations: reached
        .filter(({ kind }) => kind !== 'stream')
        .map(({ name }) => name),
      // The events its items carry (CAN-5466 registers the name).
      events: streams.includes('core.events.subscribe')
        ? [CHAT_CONVERSATION_CHANGED]
        : [],
      streams,
      // What the client may ask for above version 1, as the manifest says.
      schemaRevisions: Object.fromEntries(
        reached.flatMap(({ name, schemaRevision }) =>
          typeof schemaRevision === 'number' ? [[name, schemaRevision]] : [],
        ),
      ),
    },
    limits: {},
    // A desktop-key connection learns whose it is, so its client can check
    // the account it holds before it serves anything (CAN-5989).
    authentication:
      session.auth.kind === 'desktop-key'
        ? {
            required: true,
            methods: [{ kind: 'desktop-key' }],
            principal: {
              userId: session.user.externalId,
              brandId: session.brandId,
            },
          }
        : { required: true, methods: [] },
  };
}
