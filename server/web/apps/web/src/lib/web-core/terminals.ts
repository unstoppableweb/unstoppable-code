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

export type WebCoreTerminalCore = Pick<
  CoreFacade,
  | 'createSessionTerminal'
  | 'getSessionTerminal'
  | 'listSessionTerminals'
  | 'killSessionTerminal'
  | 'attachSessionTerminal'
  | 'keepaliveSessionTerminal'
>;

export interface WebCoreTerminalTarget {
  readonly accountId: string;
  readonly coreAgentSessionId: string;
  readonly key: string;
  readonly cwdRootId: () => Promise<string>;
}

export interface WebCoreSandboxTerminals {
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

export function failed(
  failure: CloudSessionFailure,
  retry: 'same_request' | 'same_idempotency_key' | 'never',
): never {
  const { error } = failure.body;
  const code = typeof error === 'string' ? undefined : error.code;
  const details = typeof error === 'string' ? undefined : error.details;
  if (isCloudSandboxNotAwakeCode(code))
    throw sandboxSleeping(
      NAMESPACE,
      code === 'SANDBOX_STOPPING' ||
        (code === 'SANDBOX_NOT_READY' && wakeAllowedFromDetails(details)),
      { cloudCode: code },
    );
  if (failure.status === 402)
    throw wakeUnfunded(NAMESPACE, {
      ...(code === undefined ? {} : { code }),
      message: typeof error === 'string' ? error : error.message,
    });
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

export function terminalOf(
  chatId: string,
  terminal: CoreSessionTerminal,
  cwdRootId: string,
): WorkerTerminal {
  const { exit } = terminal;
  return {
    terminalId: terminal.terminalId,
    scope: { chatId },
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
  if (wake) requireWakeProof(session);
  if (params.cwdRelativePath !== '') throw unsupported('cwdRelativePath');
  if (params.shell != null) throw unsupported('shell');
  if (params.args !== undefined) throw unsupported('args');
  if (params.kind !== 'interactive') throw unsupported(`kind ${params.kind}`);
  if (params.profileId != null && params.profileId !== 'default')
    throw unsupported('profileId');
  if (params.initialCommand != null) throw unsupported('initialCommand');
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
      const limit = wake ? consumeTerminalMintRateLimit(session.user.id) : null;
      if (limit?.limited)
        throw refuse('resource_exhausted', 'Too many terminal requests.', {
          details: {
            reason: 'rate_limited',
            retryAfterSeconds: limit.retryAfterSeconds,
          },
          retry: { kind: 'same_idempotency_key' },
        });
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
    revision: 0,
  };
}

const CLAIM_TTL_MS = 5 * 60_000;

export function unclaimed(now: Date) {
  return {
    OR: [
      { claimedAt: null },
      { claimedAt: { lt: new Date(now.getTime() - CLAIM_TTL_MS) } },
    ],
  };
}

async function databaseNow(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
): Promise<Date> {
  const [row] = await db.$queryRaw<
    { now: Date }[]
  >`SELECT clock_timestamp() AS "now"`;
  if (row === undefined) throw new Error('The database answered no time.');
  return row.now;
}

const SIGN_OUT_LOCK = 6549;

export async function lockSessionTerminals(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  sessionId: number,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SIGN_OUT_LOCK}, ${sessionId})`;
}

export async function markSessionSignedOut(
  tx: Pick<Prisma.TransactionClient, '$queryRaw' | 'webCoreTerminalSignOut'>,
  sessionId: number,
): Promise<void> {
  const signedOutAt = await databaseNow(tx);
  await tx.webCoreTerminalSignOut.deleteMany({ where: { sessionId } });
  await tx.webCoreTerminalSignOut.create({ data: { sessionId, signedOutAt } });
}

async function record(
  sessionId: number,
  userId: number,
  chatId: string,
  coreAgentSessionId: string,
  terminalId: string,
  startedAt: Date,
): Promise<void> {
  const { prisma } = await import('@/lib/prisma');
  await prisma.$transaction(async (tx) => {
    await lockSessionTerminals(tx, sessionId);
    const signedOut = await tx.webCoreTerminalSignOut.findUnique({
      where: { sessionId },
    });
    if (signedOut !== null && signedOut.signedOutAt >= startedAt)
      throw new Error('The session signed out while the terminal started.');
    await tx.webCoreTerminal.createMany({
      data: [{ terminalId, chatId, coreAgentSessionId, userId, sessionId }],
      skipDuplicates: true,
    });
  });
}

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

export interface RecordedTerminal {
  readonly terminalId: string;
  readonly chatId: string;
  readonly coreAgentSessionId: string;
  readonly userId: number;
}

const TERMINAL_KILL_CONCURRENCY = 4;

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

export async function endOrphanedTerminals(userId: number): Promise<void> {
  const { prisma } = await import('@/lib/prisma');
  const shells = await prisma.webCoreTerminal.findMany({
    where: { userId, sessionId: null },
    select: {
      terminalId: true,
      chatId: true,
      coreAgentSessionId: true,
      userId: true,
    },
    orderBy: { createdAt: 'asc' },
    take: 20,
  });
  await endRecordedTerminals(shells);
}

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

export function endedSessions(now: Date, signedOut: number | null = null) {
  return [
    { sessionId: null },
    { session: { expiresAt: { lte: now } } },
    ...(signedOut === null ? [] : [{ sessionId: signedOut }]),
  ];
}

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

function gone(failure: CloudSessionFailure): boolean {
  const { error } = failure.body;
  return (
    typeof error !== 'string' &&
    (error.code === 'SANDBOX_TERMINAL_NOT_FOUND' ||
      isCloudSandboxNotAwakeCode(error.code))
  );
}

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

export const SANDBOX_TERMINALS: WebCoreSandboxTerminals = {
  async run(userId, chatId, mode, run) {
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
      if (error instanceof CloudWorktreeError)
        return {
          ok: false,
          status: error.status,
          body: { error: { code: error.code, message: error.message } },
        };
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
