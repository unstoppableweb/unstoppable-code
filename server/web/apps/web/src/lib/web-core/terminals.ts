// ---------------------------------------------------------------------------
// Web core cloud terminals (CAN-4160): `worker.terminal.create`, `.get`,
// `.list`, `.kill` and `.release` over a cloud chat's durable sandbox
// terminals (Core REG-3104); `terminal-attach.ts` serves attach, write and
// resize.
//
// A call names its chat by `scope.chatId`; the chat must be the caller's, and
// its current Core session owns the terminals, so another chat's, worktree's
// or account's terminal is `not_found`. Create, kill and release run under
// the worktree's execution claim, as the terminal mint does; get and list
// are reads. Only a create with `wake: true` and the same-origin wake proof
// wakes the sandbox, after the spend gate, as the terminal mint does
// (CAN-6924); otherwise a sleeping one is `failed_precondition` with
// `details.reason: 'sandbox_sleeping'`. `worker.terminal.keepalive` keeps the
// sandbox up while its terminals are in use, as the REST keepalive does. A shell
// starts with Core's `bash -l` in the session checkout: other shells, cwds,
// kinds, profiles and initial commands are `capability_unavailable`. That
// checkout is the first root of the chat's file catalog (`files.ts`): a
// single-repository worktree's checkout, else the workspace, as Core's
// `canonicalSessionWorkdir` picks it; `cwdRootId` names that root.
// Release is Core's kill: the daemon drops an exited terminal's replay on its
// own, 10 minutes after exit. No rollout flag gates them: the
// `canopy-cloud-durable-terminals` flag is retired (CAN-6924).
//
// A shell a browser session creates is recorded (`WebCoreTerminal`, CAN-6195)
// before create answers, and a create that cannot record it kills it and
// fails: the sign-out lease release (`connections.ts`) ends that session's
// recorded shells through the Core session that started each, also ones no
// page has loaded. A kill or release through the web core forgets the shell.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import {
  WORKER_TERMINAL_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_KEEPALIVE_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_QUERY_DEFINITIONS,
  type CanopyWorkspaceScope,
  type WorkerTerminal,
  type WorkerTerminalCreateParams,
  type WorkerTerminalCreateResult,
  type WorkerTerminalGetParams,
  type WorkerTerminalKeepaliveParams,
  type WorkerTerminalKeepaliveResult,
  type WorkerTerminalKillParams,
  type WorkerTerminalListParams,
  type WorkerTerminalListResult,
  type WorkerTerminalReleaseParams,
  type WorkerTerminalReleaseResult,
} from '@canopy/protocol/canopy-core';
import {
  isCloudSandboxNotAwakeCode,
  wakeAllowedFromDetails,
} from '@canopy/protocol/cloud-session';
import type { Prisma } from '../../../generated/client';
import type { CoreFacade } from '@/lib/agentic-core/core-facade';
import type {
  CloudSessionFailure,
  CloudSessionResult,
} from '@/lib/cloud/cloud-session-sandbox-access';
import type { CoreSessionTerminal } from '@/lib/cloud/core-wire';
import { consumeTerminalMintRateLimit } from '@/lib/cloud/terminal-mint-rate-limit';
import { createConcurrencyGate } from '@/lib/concurrency';
import { loggerFor } from '@/lib/logger';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { readChatFileRoots } from '@/lib/web-core/files';
import { requireWakeProof } from '@/lib/web-core/wake-proof';
import {
  defineWebCoreOperation,
  refuse,
  sandboxSleeping,
  unservedScope,
  wakeUnfunded,
  type WebCoreDomainOperation,
  type WebCoreError,
} from '@/lib/web-core/operations';

const NAMESPACE = 'worker.terminal';
const log = loggerFor('web-core/terminals');

/** The Core calls a terminal operation makes. */
export type WebCoreTerminalCore = Pick<
  CoreFacade,
  | 'createSessionTerminal'
  | 'getSessionTerminal'
  | 'listSessionTerminals'
  | 'killSessionTerminal'
  | 'attachSessionTerminal'
  | 'keepaliveSessionTerminal'
>;

/** The chat's Core session and sandbox key, which every Core call takes. */
export interface WebCoreTerminalTarget {
  readonly accountId: string;
  readonly coreAgentSessionId: string;
  readonly key: string;
  /** The file root a shell starts in; read only by the calls that report it. */
  readonly cwdRootId: () => Promise<string>;
}

export interface WebCoreSandboxTerminals {
  /**
   * Resolves the caller's chat (for mutation when `mutate`, to wake past the
   * spend gate when `wake`, then under the worktree's execution claim) and
   * runs `call` against Core.
   */
  run<T>(
    userId: number,
    chatId: string,
    mode: 'read' | 'mutate' | 'wake',
    call: (
      core: WebCoreTerminalCore,
      target: WebCoreTerminalTarget,
    ) => Promise<T>,
  ): Promise<CloudSessionResult<T>>;
}

export function notFound(): WebCoreError {
  return refuse('not_found', 'The terminal or chat was not found.', {
    code: 'worker.terminal.notFound',
  });
}

function unsupported(option: string): WebCoreError {
  return refuse(
    'capability_unavailable',
    `The cloud sandbox cannot honour ${option}.`,
    { details: { option } },
  );
}

/**
 * A Core failure as the catalog's typed error. `retry` is the retry a
 * transient refusal offers: create is keyed and the daemon dedupes its
 * request id, so it retries with the same key.
 */
export function failed(
  failure: CloudSessionFailure,
  retry: 'same_request' | 'same_idempotency_key' | 'never',
): never {
  const { error } = failure.body;
  const code = typeof error === 'string' ? undefined : error.code;
  const details = typeof error === 'string' ? undefined : error.details;
  // Not awake: a stopping sandbox wakes; an expired or failed one waits for a
  // turn to restart it.
  if (isCloudSandboxNotAwakeCode(code))
    throw sandboxSleeping(
      NAMESPACE,
      code === 'SANDBOX_STOPPING' ||
        (code === 'SANDBOX_NOT_READY' && wakeAllowedFromDetails(details)),
      { cloudCode: code },
    );
  // REST's 402: the spend gate refused a wake.
  if (failure.status === 402)
    throw wakeUnfunded(NAMESPACE, {
      ...(code === undefined ? {} : { code }),
      message: typeof error === 'string' ? error : error.message,
    });
  // REST's 429, typed so the client shows it as rate limited.
  if (failure.status === 429)
    throw refuse('resource_exhausted', 'Too many terminal requests.', {
      details: { reason: 'rate_limited' },
      retry: { kind: retry },
    });
  if (code === 'SANDBOX_TERMINAL_LIMIT')
    throw refuse(
      'resource_exhausted',
      'This chat already has the most running terminals it may have.',
    );
  if (code === 'SANDBOX_TERMINAL_INVALID')
    throw refuse('invalid_argument', 'The terminal request is invalid.');
  if (
    code === 'SANDBOX_TERMINAL_NOT_CONFIGURED' ||
    code === 'SANDBOX_TERMINAL_UNSUPPORTED'
  )
    throw refuse(
      'capability_unavailable',
      'Durable terminals are not available for this sandbox.',
    );
  // 403: the chat's owner left the project's organization (REG-3091).
  if (failure.status === 404 || failure.status === 403) throw notFound();
  if (failure.status === 409)
    throw refuse('failed_precondition', 'The chat sandbox changed.', {
      code: 'worker.terminal.invalidState',
      details: { reason: 'sandbox_changed' },
      retry: { kind: 'after_refresh', resource: NAMESPACE },
    });
  if (failure.status >= 500)
    throw refuse('unavailable', 'The chat sandbox is unavailable.', {
      retry: { kind: retry },
    });
  // Typed, so the dispatcher answers this call instead of failing the POST.
  throw refuse(
    'internal',
    `Unexpected cloud terminal failure (${failure.status}).`,
  );
}

export function scopedChat(
  session: WebCoreSession,
  scope: CanopyWorkspaceScope | undefined,
): string {
  const refused = unservedScope(session, scope, ['chatId'], ['chatId']);
  if (refused !== null) throw refused;
  if (scope?.chatId === undefined)
    throw new Error('unservedScope requires it.');
  return scope.chatId;
}

/** Core's terminal as the catalog describes it, in the chat's scope. */
export function terminalOf(
  chatId: string,
  terminal: CoreSessionTerminal,
  cwdRootId: string,
): WorkerTerminal {
  const { exit } = terminal;
  return {
    terminalId: terminal.terminalId,
    scope: { chatId },
    // shortcut: Core reports only running/exited; an exit by signal reads as
    // killed, the only way a web shell gets one, until Core reports why.
    state:
      terminal.status === 'running'
        ? 'running'
        : exit?.signal != null
          ? 'killed'
          : 'exited',
    cwdRootId,
    cwdRelativePath: '',
    cols: terminal.cols,
    rows: terminal.rows,
    exitCode: exit?.code ?? null,
    signal: exit?.signal ?? null,
    outputOffset: terminal.endOffset,
  };
}

export async function call<T>(
  terminals: WebCoreSandboxTerminals,
  session: WebCoreSession,
  chatId: string,
  mode: 'read' | 'mutate' | 'wake',
  run: (core: WebCoreTerminalCore, target: WebCoreTerminalTarget) => Promise<T>,
  retry: 'same_request' | 'same_idempotency_key' | 'never' = 'same_request',
): Promise<T> {
  const result = await terminals.run(session.user.id, chatId, mode, run);
  if (!result.ok) failed(result, retry);
  return result.value;
}

/** Core's request id for a key: bounded, and per principal. */
function requestId(session: WebCoreSession, idempotencyKey: string): string {
  return createHash('sha256')
    .update(JSON.stringify([session.principalId, idempotencyKey]))
    .digest('hex');
}

async function create(
  terminals: WebCoreSandboxTerminals,
  session: WebCoreSession,
  params: WorkerTerminalCreateParams,
): Promise<WorkerTerminalCreateResult> {
  const chatId = scopedChat(session, params.scope);
  const wake = params.wake === true;
  // Before anything is resolved, as the terminal mint checks it first.
  if (wake) requireWakeProof(session);
  if (params.cwdRelativePath !== '') throw unsupported('cwdRelativePath');
  if (params.shell != null) throw unsupported('shell');
  if (params.args !== undefined) throw unsupported('args');
  if (params.kind !== 'interactive') throw unsupported(`kind ${params.kind}`);
  if (params.profileId != null && params.profileId !== 'default')
    throw unsupported('profileId');
  if (params.initialCommand != null) throw unsupported('initialCommand');
  // Core's own bounds (IsTerminalEnvironment), checked before any call.
  const entries = Object.entries(params.env ?? {});
  const env: Record<string, string> = {};
  if (entries.length > 64)
    throw refuse('invalid_argument', 'At most 64 environment variables.');
  for (const [name, value] of entries) {
    if (
      !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) ||
      typeof value !== 'string' ||
      value.length > 8192
    )
      throw refuse(
        'invalid_argument',
        'Environment names are shell identifiers and values strings of at most 8192 characters.',
        { details: { name } },
      );
    env[name] = value;
  }
  const { _meta } = params;
  // Loaded lazily: the record store brings the persistence layer.
  const { withIdempotency } = await import('@/lib/web-core/idempotency');
  const answered = await withIdempotency(
    session,
    {
      name: 'worker.terminal.create',
      result:
        WORKER_TERMINAL_INSTRUCTION_DEFINITIONS['worker.terminal.create']
          .result,
    },
    _meta.idempotencyKey,
    params,
    async () => {
      if (
        _meta.deadlineAt !== undefined &&
        Date.parse(_meta.deadlineAt) <= Date.now()
      )
        throw refuse(
          'deadline_exceeded',
          'The request deadline passed before the terminal started.',
          { retry: { kind: 'same_idempotency_key' } },
        );
      // A wake spends sandbox resources: the terminal mint's per-user limit,
      // taken only by a call still in time. Inside the replay guard, so a
      // same-key retry replays its terminal; a refusal stores nothing, so the
      // key can try again.
      const limit = wake ? consumeTerminalMintRateLimit(session.user.id) : null;
      if (limit?.limited)
        throw refuse('resource_exhausted', 'Too many terminal requests.', {
          details: {
            reason: 'rate_limited',
            retryAfterSeconds: limit.retryAfterSeconds,
          },
          retry: { kind: 'same_idempotency_key' },
        });
      // By the database's clock, as a sign-out is stamped (`record`), and
      // before session preparation, which can wait on a waking sandbox.
      const startedAt =
        session.auth.kind === 'browser'
          ? await databaseNow((await import('@/lib/prisma')).prisma)
          : null;
      const terminal = await call(
        terminals,
        session,
        chatId,
        wake ? 'wake' : 'mutate',
        async (core, target) => {
          // Core picks the directory: only the root it starts in is served.
          // A waking create may leave it to us, as the chat's place is known
          // only once the session is prepared to wake (CAN-6924).
          const cwdRootId = await target.cwdRootId();
          if (params.cwdRootId !== undefined && params.cwdRootId !== cwdRootId)
            throw notFound();
          const created = await core.createSessionTerminal(
            target.accountId,
            target.coreAgentSessionId,
            {
              requestId: requestId(session, _meta.idempotencyKey),
              cols: params.cols,
              rows: params.rows,
              ...(Object.keys(env).length === 0 ? {} : { env }),
            },
            { key: target.key, wake },
          );
          if (session.auth.kind === 'browser' && startedAt !== null)
            await record(
              session.auth.sessionId,
              session.user.id,
              chatId,
              target.coreAgentSessionId,
              created.terminalId,
              startedAt,
            ).catch(async (error: unknown) => {
              // Fail closed: a shell no row names would outlive a sign-out.
              log.warn('cloud terminal not recorded; killing it', { error });
              await core
                .killSessionTerminal(
                  target.accountId,
                  target.coreAgentSessionId,
                  created.terminalId,
                  { key: target.key },
                )
                .catch((killError: unknown) =>
                  log.error('unrecorded cloud terminal kill failed', {
                    error: killError,
                  }),
                );
              throw refuse('internal', 'The terminal could not be recorded.');
            });
          return terminalOf(chatId, created, cwdRootId);
        },
        'same_idempotency_key',
      );
      return {
        ...terminal,
        profileId: null,
        initialCommand: null,
      };
    },
  );
  // Also for a replay the idempotency layer answers without running: its
  // shell becomes this session's, unless a kill is ending it.
  if (session.auth.kind === 'browser')
    await rebind(session.auth.sessionId, session.user.id, answered.terminalId);
  return answered;
}

async function get(
  terminals: WebCoreSandboxTerminals,
  session: WebCoreSession,
  params: WorkerTerminalGetParams,
): Promise<WorkerTerminal> {
  const chatId = scopedChat(session, params.scope);
  return call(terminals, session, chatId, 'read', async (core, t) =>
    terminalOf(
      chatId,
      await core.getSessionTerminal(
        t.accountId,
        t.coreAgentSessionId,
        params.terminalId,
        { key: t.key },
      ),
      await t.cwdRootId(),
    ),
  );
}

async function list(
  terminals: WebCoreSandboxTerminals,
  session: WebCoreSession,
  params: WorkerTerminalListParams,
): Promise<WorkerTerminalListResult> {
  const chatId = scopedChat(session, params.scope);
  // The cursor is an offset into Core's list, which holds at most 16.
  const offset = params.cursor === undefined ? 0 : Number(params.cursor);
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw refuse('invalid_argument', 'The cursor is not one this core issued.');
  const all = await call(
    terminals,
    session,
    chatId,
    'read',
    async (core, t) => {
      const listed = await core.listSessionTerminals(
        t.accountId,
        t.coreAgentSessionId,
        { key: t.key },
      );
      const cwdRootId = await t.cwdRootId();
      return listed.map((terminal) => terminalOf(chatId, terminal, cwdRootId));
    },
  );
  const items = all.filter(
    (terminal) =>
      params.states === undefined || params.states.includes(terminal.state),
  );
  const end = offset + params.pageSize;
  return {
    items: items.slice(offset, end),
    nextCursor: end < items.length ? String(end) : null,
    // shortcut: Core has no list revision; 0 until it reports one.
    revision: 0,
  };
}

/**
 * How long a kill's claim on a row holds: past Core's session preparation
 * (60 s by default) and the kill, so a claim this old belongs to a kill whose
 * process ended. shortcut: the app clock stamps and judges it; skew between
 * replicas shifts a lapse by seconds against 5 minutes. Move it to the
 * database clock if a claim ever needs to lapse precisely.
 */
const CLAIM_TTL_MS = 5 * 60_000;

/** No kill holds the row, or the one that took it is long gone. */
export function unclaimed(now: Date) {
  return {
    OR: [
      { claimedAt: null },
      { claimedAt: { lt: new Date(now.getTime() - CLAIM_TTL_MS) } },
    ],
  };
}

/**
 * The database's clock as it reads now: clock_timestamp(), not now(), which
 * inside a transaction is its start, before any lock wait.
 */
async function databaseNow(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
): Promise<Date> {
  const [row] = await db.$queryRaw<
    { now: Date }[]
  >`SELECT clock_timestamp() AS "now"`;
  if (row === undefined) throw new Error('The database answered no time.');
  return row.now;
}

/** The advisory lock key space for a browser session's terminal records. */
const SIGN_OUT_LOCK = 6549;

/**
 * Orders a browser session's sign-out release against recording its shells:
 * whichever takes the lock first, the other sees what it wrote. Held to the
 * end of `tx`.
 */
export async function lockSessionTerminals(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  sessionId: number,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SIGN_OUT_LOCK}, ${sessionId})`;
}

/**
 * Marks a browser session signed out, under `lockSessionTerminals`, stamped
 * by the database. It outlives the session row and the connection, so a
 * create that started before it still refuses to record its shell.
 */
export async function markSessionSignedOut(
  tx: Pick<Prisma.TransactionClient, '$queryRaw' | 'webCoreTerminalSignOut'>,
  sessionId: number,
): Promise<void> {
  // Read after the lock, by the clock that stamps a create's start.
  const signedOutAt = await databaseNow(tx);
  // Replaced, not kept: the latest sign-out is the one that fences.
  await tx.webCoreTerminalSignOut.deleteMany({ where: { sessionId } });
  await tx.webCoreTerminalSignOut.create({ data: { sessionId, signedOutAt } });
}

/**
 * Records a shell a browser session started, under its session's lock. A
 * shell whose create started before that session signed out is refused, so
 * the caller kills it: the sign-out release has already read the rows it
 * ends. A replayed create (Core dedupes its request id, so the same key
 * answers the same shell) finds its row already there and leaves it to
 * `rebind`.
 */
async function record(
  sessionId: number,
  userId: number,
  chatId: string,
  coreAgentSessionId: string,
  terminalId: string,
  startedAt: Date,
): Promise<void> {
  // Loaded lazily, as the record store is above.
  const { prisma } = await import('@/lib/prisma');
  await prisma.$transaction(async (tx) => {
    await lockSessionTerminals(tx, sessionId);
    const signedOut = await tx.webCoreTerminalSignOut.findUnique({
      where: { sessionId },
    });
    if (signedOut !== null && signedOut.signedOutAt >= startedAt)
      throw new Error('The session signed out while the terminal started.');
    // INSERT ... ON CONFLICT DO NOTHING: an existing row is never touched here.
    await tx.webCoreTerminal.createMany({
      data: [{ terminalId, chatId, coreAgentSessionId, userId, sessionId }],
      skipDuplicates: true,
    });
  });
}

/**
 * Makes a created shell's row this session's, fresh or replayed, while no
 * kill holds it. Otherwise the shell is ending (or ended and forgotten), and
 * the create is refused rather than answer a shell about to go.
 */
async function rebind(
  sessionId: number,
  userId: number,
  terminalId: string,
): Promise<void> {
  const { prisma } = await import('@/lib/prisma');
  const { count } = await prisma.webCoreTerminal.updateMany({
    where: { terminalId, userId, ...unclaimed(new Date()) },
    data: { sessionId },
  });
  if (count === 0)
    throw refuse('internal', 'The terminal is ending.', {
      retry: { kind: 'never' },
    });
}

/** A recorded shell, as `endRecordedTerminals` kills it. */
export interface RecordedTerminal {
  readonly terminalId: string;
  readonly chatId: string;
  /** The Core session that started it, which Core scopes it to. */
  readonly coreAgentSessionId: string;
  readonly userId: number;
}

/**
 * Kills run 4 at a time: each holds pool connections for its claim and writes,
 * and the minute sweep ends up to 50 (CAN-6096).
 */
const TERMINAL_KILL_CONCURRENCY = 4;

/**
 * Kills recorded shells for the server, each through the Core session that
 * started it (the chat may have moved to another since) under the chat's
 * execution claim, and forgets each one that ended: one Core no longer has,
 * or whose sandbox sleeps (sleep ended it). A row is killed only once its
 * kill takes it: unclaimed, and its session gone, expired or `signedOut`.
 * A create replayed with the same key that claimed it for a live session
 * keeps it. The web core's own not found for a chat purged or missing
 * forgets the row without a kill, and for a chat now another user's (a guest
 * merge moved it) hands the row to that owner for the next kill. Any other
 * refusal (a 403, an archived chat's not found, Core's own) releases it,
 * behind newer rows.
 */
export async function endRecordedTerminals(
  shells: readonly RecordedTerminal[],
  signedOut: number | null = null,
): Promise<void> {
  const gate = createConcurrencyGate(TERMINAL_KILL_CONCURRENCY);
  await Promise.all(
    shells.map(({ terminalId, chatId, coreAgentSessionId, userId }) =>
      gate.run(async () => {
        const claim = await take(terminalId, userId, signedOut);
        if (claim === null) return;
        const result = await SANDBOX_TERMINALS.run(
          userId,
          chatId,
          'mutate',
          (core, t) =>
            core.killSessionTerminal(
              t.accountId,
              coreAgentSessionId,
              terminalId,
              { key: t.key },
            ),
        ).catch((error: unknown) => {
          log.warn('recorded cloud terminal kill failed', {
            terminalId,
            error,
          });
          return null;
        });
        if (result !== null && (result.ok || gone(result))) {
          await forget(terminalId, userId, claim);
          return;
        }
        if (result !== null)
          log.warn('recorded cloud terminal kill refused', {
            terminalId,
            status: result.status,
            body: result.body,
          });
        // The web core's own not found, before Core: is the chat still there?
        const owner =
          result !== null &&
          result.status === 404 &&
          typeof result.body.error === 'string'
            ? await chatOwner(chatId)
            : undefined;
        if (owner === null) await forget(terminalId, userId, claim);
        else await requeue(terminalId, claim, owner);
      }),
    ),
  );
}

/**
 * Ends this user's recorded shells whose session is gone, such as one whose
 * sign-out couldn't read its records (CAN-6195). Runs when the user next
 * opens a connection; a shell that still can't be ended keeps its record.
 */
export async function endOrphanedTerminals(userId: number): Promise<void> {
  // Loaded lazily, as the record store is above.
  const { prisma } = await import('@/lib/prisma');
  const shells = await prisma.webCoreTerminal.findMany({
    where: { userId, sessionId: null },
    select: {
      terminalId: true,
      chatId: true,
      coreAgentSessionId: true,
      userId: true,
    },
    // shortcut: 20 per open, oldest first, so the read stays small; the CAN-6549 sweep takes over the rest.
    orderBy: { createdAt: 'asc' },
    take: 20,
  });
  await endRecordedTerminals(shells);
}

/**
 * Takes a row to kill: unclaimed, and its session gone, expired or
 * `signedOut` (deleting a session sets its rows' to null, so a sign-out
 * judges both). Returns the claim, or null when the row is not one to kill
 * (a create replayed for a live session claimed it) or another kill holds it.
 */
async function take(
  terminalId: string,
  userId: number,
  signedOut: number | null,
): Promise<Date | null> {
  const { prisma } = await import('@/lib/prisma');
  const now = new Date();
  return prisma.webCoreTerminal
    .updateMany({
      where: {
        terminalId,
        userId,
        AND: [unclaimed(now), { OR: endedSessions(now, signedOut) }],
      },
      data: { claimedAt: now },
    })
    .then(
      ({ count }) => (count === 1 ? now : null),
      (error: unknown) => {
        log.warn('recorded cloud terminal not taken', { error });
        return null;
      },
    );
}

/** The rows whose session ended: gone, expired, or the one signing out. */
export function endedSessions(now: Date, signedOut: number | null = null) {
  return [
    { sessionId: null },
    { session: { expiresAt: { lte: now } } },
    ...(signedOut === null ? [] : [{ sessionId: signedOut }]),
  ];
}

/**
 * Deletes an ended shell's row, while `claim` (this kill's) holds it. A
 * failure only logs: the shell ended, and a row left behind is killed again,
 * harmlessly, by a later sweep.
 */
async function forget(
  terminalId: string,
  userId: number,
  claim?: Date,
): Promise<void> {
  const { prisma } = await import('@/lib/prisma');
  await prisma.webCoreTerminal
    .deleteMany({
      where: {
        terminalId,
        userId,
        ...(claim === undefined ? {} : { claimedAt: claim }),
      },
    })
    .catch((error: unknown) => {
      log.warn('ended cloud terminal not forgotten', { error });
    });
}

/**
 * Releases a refused kill's claim, handing the row to `owner` when given (the
 * chat's owner now). The update stamps `updatedAt`, so the row goes behind
 * newer ones and refusals cannot starve the sweep. A failure only logs: the
 * claim lapses after its TTL.
 */
async function requeue(
  terminalId: string,
  claim: Date,
  owner?: number,
): Promise<void> {
  const { prisma } = await import('@/lib/prisma');
  await prisma.webCoreTerminal
    .updateMany({
      where: { terminalId, claimedAt: claim },
      data: {
        claimedAt: null,
        ...(owner === undefined ? {} : { userId: owner }),
      },
    })
    .catch((error: unknown) => {
      log.warn('refused cloud terminal kill not released', { error });
    });
}

/**
 * The user whose account owns the chat, if it still exists unpurged (an
 * archived one does): a guest merge moves a guest's chats to the account it
 * joined and deletes the guest. Null when the chat is gone (purged, missing,
 * or deleted with its user); undefined when the read fails, so the row stays.
 */
async function chatOwner(chatId: string): Promise<number | null | undefined> {
  const { prisma } = await import('@/lib/prisma');
  return prisma.cloudChat
    .findFirst({
      where: {
        externalId: chatId,
        purgedAt: null,
        workspace: { purgedAt: null },
      },
      select: {
        workspace: { select: { account: { select: { userId: true } } } },
      },
    })
    .then(
      (chat) => (chat === null ? null : chat.workspace.account.userId),
      (error: unknown) => {
        log.warn('recorded cloud terminal chat not read', { error });
        return undefined;
      },
    );
}

/**
 * Core no longer has the shell, or the sandbox sleeps. The web core's own
 * refusals before Core (a 403 for a member who left the organization,
 * REG-3091; a 404 for an archived or missing chat) say nothing about the
 * shell; `endRecordedTerminals` reads whether the chat is gone.
 */
function gone(failure: CloudSessionFailure): boolean {
  const { error } = failure.body;
  return (
    typeof error !== 'string' &&
    (error.code === 'SANDBOX_TERMINAL_NOT_FOUND' ||
      isCloudSandboxNotAwakeCode(error.code))
  );
}

/** Core's kill, which a kill and a release both are. */
async function killed(
  terminals: WebCoreSandboxTerminals,
  session: WebCoreSession,
  chatId: string,
  terminalId: string,
): Promise<WorkerTerminal> {
  const ended = await call(
    terminals,
    session,
    chatId,
    'mutate',
    async (core, t) => {
      // Resolved before the kill, so a refusal never follows the effect.
      const cwdRootId = await t.cwdRootId();
      return terminalOf(
        chatId,
        await core.killSessionTerminal(
          t.accountId,
          t.coreAgentSessionId,
          terminalId,
          { key: t.key },
        ),
        cwdRootId,
      );
    },
  );
  if (session.auth.kind === 'browser')
    await forget(terminalId, session.user.id);
  return ended;
}

async function kill(
  terminals: WebCoreSandboxTerminals,
  session: WebCoreSession,
  params: WorkerTerminalKillParams,
): Promise<WorkerTerminal> {
  const chatId = scopedChat(session, params.scope);
  // Core sends SIGHUP, then SIGKILL after its own 2 s grace.
  if (params.signal !== undefined && params.signal !== 'SIGHUP')
    throw unsupported('signal');
  if (params.graceMs !== undefined) throw unsupported('graceMs');
  return killed(terminals, session, chatId, params.terminalId);
}

async function release(
  terminals: WebCoreSandboxTerminals,
  session: WebCoreSession,
  params: WorkerTerminalReleaseParams,
): Promise<WorkerTerminalReleaseResult> {
  const chatId = scopedChat(session, params.scope);
  await killed(terminals, session, chatId, params.terminalId);
  return { released: true };
}

/** The handlers by operation, for tests; the dispatcher uses the map below. */
/** The REST keepalive's call, typed: it never wakes the sandbox. */
async function keepalive(
  terminals: WebCoreSandboxTerminals,
  session: WebCoreSession,
  params: WorkerTerminalKeepaliveParams,
): Promise<WorkerTerminalKeepaliveResult> {
  const chatId = scopedChat(session, params.scope);
  const result = await call(terminals, session, chatId, 'mutate', (core, t) =>
    core.keepaliveSessionTerminal(
      t.accountId,
      t.coreAgentSessionId,
      { idleMs: params.idleMs },
      { key: t.key },
    ),
  );
  return {
    sandboxId: result.sandboxId,
    sandboxKey: result.sandboxKey,
    sandboxStatus: result.sandboxStatus,
    running: result.running,
    honoured: result.honoured,
    extended: result.extended,
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    expiresAt: result.expiresAt,
    sessionCapAt: result.sessionCapAt,
    activityWindowMs: result.activityWindowMs,
  };
}

export const WEB_CORE_TERMINAL_HANDLERS = {
  create,
  get,
  list,
  kill,
  release,
  keepalive,
};

/** The Core-backed calls; exported for its wiring test. */
export const SANDBOX_TERMINALS: WebCoreSandboxTerminals = {
  async run(userId, chatId, mode, run) {
    // Loaded lazily: the chat store brings the persistence layer.
    const [
      access,
      { CloudWorktreeError },
      { CoreApiError, getCoreFacade },
      { assertCloudWorkOwner },
      { WorkOwnerRefusedError },
    ] = await Promise.all([
      import('@/lib/cloud/cloud-session-sandbox-access'),
      import('@/lib/cloud/cloud-worktree-errors'),
      import('@/lib/agentic-core/core-facade'),
      import('@/lib/cloud/cloud-work-owner'),
      import('@/lib/work-owner/verified-work-owner'),
    ]);
    try {
      const chat = await access.currentSessionChat(userId, chatId, mode);
      if (!chat.ok) return chat;
      const owned = access.ownedFileSession(chat.value, mode);
      // The chat's account is the caller's; an organization project also
      // needs the caller to still be a member (REG-3091), whatever Core says.
      try {
        await assertCloudWorkOwner(userId, owned.ownerOrganization);
      } catch (error) {
        if (error instanceof WorkOwnerRefusedError)
          return access.failure(403, error.message);
        throw error;
      }
      const key = access.sessionFileKey(undefined, owned.sandboxBinding);
      if (!key.ok) return access.failure(key.status, key.error);
      if (mode === 'wake') {
        const refused = await access.wakeSpendabilityFailure(userId, owned);
        if (refused !== null) return refused;
      }
      const target = {
        accountId: owned.accountId,
        coreAgentSessionId: owned.coreAgentSessionId,
        key: key.key,
        // shortcut: a single checkout Core has not marked READY starts in the workspace, which its catalog does not list; report the checkout until Core says where a shell started.
        cwdRootId: async (): Promise<string> => {
          const [start] =
            (await readChatFileRoots(userId, owned.worktreeExternalId)) ?? [];
          if (start === undefined) throw notFound();
          return start.fileRootId;
        },
      };
      const core = getCoreFacade();
      const value =
        mode === 'read'
          ? await run(core, target)
          : await access.withSessionExecutionClaim({
              userId,
              chatId,
              session: owned,
              kind: 'terminal',
              run: () => run(core, target),
            });
      return { ok: true, value };
    } catch (error) {
      // The claim's own typed refusals (REG-3022) are not Core errors.
      if (error instanceof CloudWorktreeError)
        return {
          ok: false,
          status: error.status,
          body: { error: { code: error.code, message: error.message } },
        };
      // codedCoreFailure rethrows a Core error without a code, such as a timeout.
      if (error instanceof CoreApiError && error.code === undefined)
        return {
          ok: false,
          status: error.status,
          body: { error: { code: 'CORE_UNAVAILABLE', message: error.message } },
        };
      return access.codedCoreFailure(error);
    }
  },
};

/** Binds a handler to the Core calls; the session is the connection's. */
function bind<Params, Result>(
  handler: (
    terminals: WebCoreSandboxTerminals,
    session: WebCoreSession,
    params: Params,
  ) => Promise<Result>,
) {
  return ({
    session,
    params,
  }: {
    readonly session: WebCoreSession;
    readonly params: Params;
  }): Promise<Result> => handler(SANDBOX_TERMINALS, session, params);
}

const QUERIES = WORKER_TERMINAL_QUERY_DEFINITIONS;
const INSTRUCTIONS = WORKER_TERMINAL_INSTRUCTION_DEFINITIONS;

// No `available`: served wherever the connection is, which canopy-cloud-agents
// already gates; the durable-terminals rollout flag is retired (CAN-6924).
export const WEB_CORE_TERMINAL_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  'worker.terminal.create': defineWebCoreOperation(
    'worker.terminal.create',
    INSTRUCTIONS['worker.terminal.create'],
    bind(create),
  ),
  'worker.terminal.get': defineWebCoreOperation(
    'worker.terminal.get',
    QUERIES['worker.terminal.get'],
    bind(get),
  ),
  'worker.terminal.list': defineWebCoreOperation(
    'worker.terminal.list',
    QUERIES['worker.terminal.list'],
    bind(list),
  ),
  'worker.terminal.kill': defineWebCoreOperation(
    'worker.terminal.kill',
    INSTRUCTIONS['worker.terminal.kill'],
    bind(kill),
  ),
  'worker.terminal.release': defineWebCoreOperation(
    'worker.terminal.release',
    INSTRUCTIONS['worker.terminal.release'],
    bind(release),
  ),
  'worker.terminal.keepalive': defineWebCoreOperation(
    'worker.terminal.keepalive',
    WORKER_TERMINAL_KEEPALIVE_INSTRUCTION_DEFINITIONS[
      'worker.terminal.keepalive'
    ],
    bind(keepalive),
  ),
};
