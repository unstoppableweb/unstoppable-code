import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  rename as fsRename,
  unlink,
} from 'node:fs/promises';
import { join } from 'node:path';
import {
  CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_FULL_CODE as FULL_CODE,
  CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_INSTRUCTION_DEFINITIONS as IDEFS,
  CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_MAX_SESSIONS as MAX_SES,
  CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_QUERY_DEFINITIONS as QDEFS,
  type CoreExternalProjectImportAction,
  type CoreExternalProjectImportResult,
  type CoreWorkspaceExternalProjectImportedSession as Ses,
  type CoreWorkspaceExternalProjectLedgerAction as Action,
  type CoreWorkspaceExternalProjectLedgerEntry as Entry,
  type CoreWorkspaceExternalProjectLedgerMutateResult as MutRes,
  type CoreWorkspaceExternalProjectLedgerReadCursor as Cursor,
  type CoreWorkspaceExternalProjectLedgerReadResult as ReadRes,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  CanopyOperationError,
  canopyCancelledError,
  canopyDeadlineExceededError,
} from '../../runtime/errors';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '../../storage';
import {
  renameReplacing,
  type RenameReplacingOptions,
} from '../rename-replacing';
import { isErrnoException } from '../type-guards';

export const EXTERNAL_PROJECT_IMPORTS_FILE_NAME =
  'external-project-imports.json';
const LOCK_DIR = '.external-project-imports-locks';
const LOCK_FILE = 'external-project-imports.json.lock';
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_ID = 4_096; // Legacy T3 thread ids have no upstream length cap.
const MAX_IMP = 5_000;
const BAD = new Set(['__proto__', 'constructor', 'prototype']);

/** chatWorktreeAt orders destination writes so a replay never rolls back. */
type DiskEntry = Entry & { rootPath?: string; chatWorktreeAt?: string };
type DiskLedger = {
  imports: Record<string, DiskEntry>;
  lastScanAt: string | null;
  inviteShownAt: string | null;
};
type Call = { readonly signal?: AbortSignal; readonly deadlineAtMs?: number };
type Page = {
  readonly cursor?: Cursor;
  readonly maxImports?: number;
  readonly maxSessions?: number;
};
export interface ExternalProjectLedgerStoreOptions {
  readonly dataRoot: string;
  readonly platform: string | null;
  readonly lock?: {
    ensurePrivateLockDirectory(d: string): Promise<void>;
    withOwnerLockFile<T>(
      p: string,
      op: () => Promise<T>,
      o: { maxWaitMs: number; timeoutMessage: string },
    ): Promise<T>;
    flushDirectory?(d: string): Promise<unknown>;
  };
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly rename?: RenameReplacingOptions['rename'];
  readonly sleep?: RenameReplacingOptions['sleep'];
  readonly now?: () => string;
  readonly maxBytes?: number; // Test seam; defaults to 32 MiB.
}
interface ImportGuard {
  readonly provisional?: boolean;
  readonly missingWorkspaceId?: string;
  readonly workspaceId?: string;
}
export interface ExternalProjectLedgerStore {
  recordedWorkspaceId(
    candidateId: string,
    call: Call,
  ): Promise<string | undefined>;
  read(page?: Page, call?: Call): Promise<ReadRes>;
  mutate(action: Action, call?: Call, guard?: ImportGuard): Promise<MutRes>;
}

class CorruptError extends Error {}
class OutcomeUnknownError extends Error {}
class StaleCursorError extends Error {}
function need(
  ok: boolean,
  msg = 'Malformed external project ledger.',
): asserts ok {
  if (!ok) throw new CorruptError(msg);
}
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const own = <T>(m: Record<string, T>, k: string): T | undefined =>
  Object.prototype.hasOwnProperty.call(m, k) ? m[k] : undefined;
const badKeys = (o: Record<string, unknown>): boolean =>
  Object.getOwnPropertyNames(o).some((k) => BAD.has(k));
const isId = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= MAX_ID;
const isIso = (v: unknown): v is string =>
  typeof v === 'string' &&
  v.length > 0 &&
  v.length <= 64 &&
  Number.isFinite(Date.parse(v));
const isProv = (v: unknown): v is Entry['providers'][number] =>
  v === 'claude' || v === 'codex' || v === 't3code' || v === 'opencode';
const isBack = (v: unknown): v is NonNullable<Ses['backingProvider']> =>
  v === 'claude' || v === 'codex' || v === 'opencode';
const active = (c?: Call): void => {
  if (c?.signal?.aborted) throw canopyCancelledError();
  if (c?.deadlineAtMs !== undefined && Date.now() >= c.deadlineAtMs)
    throw canopyDeadlineExceededError();
};

function parseDisk(text: string): DiskLedger {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new CorruptError('Malformed JSON.');
  }
  need(
    isObj(raw) &&
      raw.version === 1 &&
      isObj(raw.imports) &&
      !badKeys(raw.imports),
  );
  const optIso = (v: unknown): string | null => {
    if (v == null) return null;
    need(isIso(v));
    return v;
  };
  const imports: Record<string, DiskEntry> = {};
  for (const [cid, e] of Object.entries(raw.imports)) {
    need(
      isId(cid) &&
        !BAD.has(cid) &&
        isObj(e) &&
        isId(e.workspaceId) &&
        isIso(e.importedAt) &&
        Array.isArray(e.providers),
    );
    need(
      e.chatWorktreeId === undefined || typeof e.chatWorktreeId === 'string',
    );
    need(
      e.sessions === undefined || (isObj(e.sessions) && !badKeys(e.sessions)),
    );
    const sessions: Record<string, Ses> = {};
    for (const [sid, s] of Object.entries(
      isObj(e.sessions) ? e.sessions : {},
    )) {
      need(
        isId(sid) &&
          !BAD.has(sid) &&
          isObj(s) &&
          isId(s.chatId) &&
          isId(s.worktreeId) &&
          isIso(s.importedAt),
      );
      const ses: Ses = {
        chatId: s.chatId,
        worktreeId: s.worktreeId,
        importedAt: s.importedAt,
      };
      if (isBack(s.backingProvider)) ses.backingProvider = s.backingProvider;
      if (typeof s.archived === 'boolean') ses.archived = s.archived;
      if (Array.isArray(s.aliasIds)) {
        const a = Array.from(new Set(s.aliasIds.filter(isId))).slice(0, 64);
        if (a.length > 0) ses.aliasIds = a;
      }
      sessions[sid] = ses;
    }
    const ent: DiskEntry = {
      workspaceId: e.workspaceId,
      providers: Array.from(new Set(e.providers.filter(isProv))).slice(0, 16),
      importedAt: e.importedAt,
      sessions,
    };
    if (typeof e.rootPath === 'string') ent.rootPath = e.rootPath;
    if (isId(e.chatWorktreeId)) ent.chatWorktreeId = e.chatWorktreeId;
    if (isIso(e.chatWorktreeAt)) ent.chatWorktreeAt = e.chatWorktreeAt;
    imports[cid] = ent;
  }
  return {
    imports,
    lastScanAt: optIso(raw.lastScanAt),
    inviteShownAt: optIso(raw.inviteShownAt),
  };
}

function projectPage(d: DiskLedger, gen: string, o?: Page): ReadRes {
  if (o?.cursor && o.cursor.generation !== gen)
    throw new StaleCursorError('Ledger changed since the cursor was issued.');
  const mi = Math.min(MAX_IMP, o?.maxImports ?? MAX_IMP);
  const ms = Math.min(MAX_SES, o?.maxSessions ?? MAX_SES);
  const ents = Object.entries(d.imports);
  const imports: Record<string, Entry> = {};
  let i = o?.cursor?.importOffset ?? 0;
  let s = o?.cursor?.sessionOffset ?? 0;
  let nextCursor: Cursor | null = null;
  for (let ic = 0, sc = 0; i < ents.length; i++, s = 0) {
    if (ic >= mi) {
      nextCursor = { generation: gen, importOffset: i, sessionOffset: s };
      break;
    }
    const pair = ents[i];
    if (!pair) break;
    const [k, e] = pair;
    const se = Object.entries(e.sessions);
    const rem = ms - sc;
    if (se.length - s > rem && ic > 0 && rem === 0) {
      nextCursor = { generation: gen, importOffset: i, sessionOffset: s };
      break;
    }
    const n = Math.max(0, Math.min(se.length - s, rem));
    imports[k] = {
      workspaceId: e.workspaceId,
      providers: e.providers,
      importedAt: e.importedAt,
      ...(e.chatWorktreeId ? { chatWorktreeId: e.chatWorktreeId } : {}),
      sessions: Object.fromEntries(se.slice(s, s + n)),
    };
    ic++;
    sc += n;
    if (s + n < se.length) {
      nextCursor = { generation: gen, importOffset: i, sessionOffset: s + n };
      break;
    }
  }
  return {
    ledger: {
      imports,
      lastScanAt: d.lastScanAt,
      inviteShownAt: d.inviteShownAt,
    },
    nextCursor,
  };
}

const older = (a: string, b: string): boolean => Date.parse(a) < Date.parse(b);
/**
 * A write a ledger limit refuses (the project count, an entry's chat count,
 * the file size): a daemon answer, never retried. Its
 * code tells it apart from the daemon's own backpressure, which is also
 * `resource_exhausted` but retryable.
 */
const full = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'resource_exhausted',
    code: FULL_CODE,
    message: 'The import record is full.',
    retry: { kind: 'never' },
  });

function applyAction(
  ledger: DiskLedger,
  a: Action,
  now: () => string,
): boolean {
  if (a.kind === 'recordImport') {
    const ex = own(ledger.imports, a.candidateId);
    if (!ex && Object.keys(ledger.imports).length >= MAX_IMP) throw full();
    const ent: DiskEntry = {
      workspaceId: a.workspaceId,
      providers: Array.from(
        new Set([...(ex?.providers ?? []), ...a.providers]),
      ).slice(0, 16),
      importedAt: ex?.importedAt ?? a.importedAt ?? now(),
      sessions: ex?.sessions ?? {},
    };
    ent.rootPath = ex?.rootPath ?? ''; // Pre-cutover readers need a string.
    if (ex?.chatWorktreeId) ent.chatWorktreeId = ex.chatWorktreeId;
    if (ex?.chatWorktreeAt) ent.chatWorktreeAt = ex.chatWorktreeAt;
    ledger.imports[a.candidateId] = ent;
    return true;
  }
  if (a.kind === 'markScan') {
    const at = a.at ?? now();
    if (ledger.lastScanAt && older(at, ledger.lastScanAt)) return false;
    ledger.lastScanAt = at;
    return true;
  }
  if (a.kind === 'acknowledgeInvite') {
    if (ledger.inviteShownAt !== null) return false;
    ledger.inviteShownAt = a.at ?? now();
    return true;
  }
  const e = own(ledger.imports, a.candidateId);
  if (!e && a.kind === 'removeImport') return false;
  // Chats recorded on a missing entry would be lost, so fail rather than drop.
  if (!e)
    throw new CanopyOperationError({
      kind: 'not_found',
      message: 'No import record for this project.',
      retry: { kind: 'never' },
    });
  if (a.kind === 'removeImport') {
    if (Object.keys(e.sessions).length > 0) return false;
    delete ledger.imports[a.candidateId];
    return true;
  }
  if (a.kind === 'recordChatDestination') {
    const prev = e.chatWorktreeAt;
    if (prev && (older(a.at, prev) || a.at === prev)) return false;
    e.chatWorktreeId = a.worktreeId;
    e.chatWorktreeAt = a.at;
    return true;
  }
  if (a.sessions.length === 0) return false;
  const importedAt = a.importedAt ?? now();
  for (const { sessionId, ...rec } of a.sessions) {
    if (
      !own(e.sessions, sessionId) &&
      Object.keys(e.sessions).length >= MAX_SES
    )
      throw full();
    e.sessions[sessionId] = { ...rec, importedAt };
  }
  return true;
}

type Loaded = { ledger: DiskLedger; gen: string };

async function readLedgerFile(file: string, max: number): Promise<Loaded> {
  let h;
  try {
    h = await open(
      file,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch (e) {
    if (isErrnoException(e) && e.code === 'ENOENT')
      return {
        ledger: { imports: {}, lastScanAt: null, inviteShownAt: null },
        gen: 'empty',
      };
    if (isErrnoException(e) && e.code === 'ELOOP')
      throw new CorruptError('Ledger is a symbolic link.');
    throw e;
  }
  try {
    const st = await h.stat();
    need(
      st.isFile() && st.size <= max,
      'Ledger is not a bounded regular file.',
    );
    const buf = Buffer.alloc(st.size + 1); // +1 detects growth on this fd.
    let n = 0;
    for (let got = 1; got > 0 && n < buf.length; n += got)
      ({ bytesRead: got } = await h.read(buf, n, buf.length - n, n));
    need(n <= st.size, 'Ledger changed while reading.');
    const raw = buf.subarray(0, n);
    const ledger = parseDisk(raw.toString('utf8'));
    return { ledger, gen: createHash('sha256').update(raw).digest('hex') };
  } finally {
    await h.close();
  }
}

export function createExternalProjectLedgerStore(
  opts: ExternalProjectLedgerStoreOptions,
): ExternalProjectLedgerStore {
  const rows = opts.ownership ?? STORAGE_OWNERSHIP;
  const file = join(opts.dataRoot, EXTERNAL_PROJECT_IMPORTS_FILE_NAME);
  const lockDir = join(opts.dataRoot, LOCK_DIR);
  const now = opts.now ?? ((): string => new Date().toISOString());
  const maxBytes = opts.maxBytes ?? MAX_BYTES;
  let queue: Promise<unknown> = Promise.resolve();
  let pendingFlush = true; // Unknown after a restart.
  const serial = async <T>(
    c: Call | undefined,
    fn: () => Promise<T>,
  ): Promise<T> => {
    active(c);
    const step = (): Promise<T> => {
      active(c);
      return fn();
    };
    const next = queue.then(step, step);
    queue = next.catch(() => undefined);
    return next;
  };
  const flushDir = async (): Promise<void> => {
    try {
      await opts.lock?.flushDirectory?.(opts.dataRoot);
      pendingFlush = false;
    } catch (e) {
      pendingFlush = true;
      throw Object.assign(new OutcomeUnknownError('Directory flush failed.'), {
        cause: e,
      });
    }
  };
  const encode = (ledger: DiskLedger): Buffer => {
    const doc = { version: 1, updatedAt: now(), ...ledger };
    const body = Buffer.from(JSON.stringify(doc, null, 2), 'utf8');
    if (body.length > maxBytes) throw full();
    return body;
  };
  const persist = async (ledger: DiskLedger, c?: Call): Promise<void> => {
    assertStorageWriteAllowed('external_project_imports', 'daemon', rows);
    active(c);
    try {
      need(
        (await lstat(file, { bigint: true })).isFile(),
        'Ledger is not a file.',
      );
    } catch (e) {
      if (!isErrnoException(e) || e.code !== 'ENOENT') throw e;
    }
    const body = encode(ledger);
    await mkdir(opts.dataRoot, { recursive: true });
    const temp = join(
      opts.dataRoot,
      `.${EXTERNAL_PROJECT_IMPORTS_FILE_NAME}.${randomUUID()}.tmp`,
    );
    const baseRename = opts.rename ?? fsRename;
    try {
      const h = await open(temp, 'wx', 0o600);
      try {
        await h.writeFile(body);
        await h.sync();
      } finally {
        await h.close();
      }
      // Checked last right before the replacement starts: a Windows rename
      // retry after a refused attempt runs to an answer, so the store never
      // reports a deadline that hides whether the file was replaced.
      active(c);
      await renameReplacing(temp, file, {
        platform: opts.platform,
        rename: baseRename,
        ...(opts.sleep ? { sleep: opts.sleep } : {}),
      });
    } catch (e) {
      await unlink(temp).catch(() => undefined);
      throw e;
    }
    pendingFlush = true;
    await flushDir();
  };
  const runMut = async (
    a: Action,
    c?: Call,
    guard?: ImportGuard,
  ): Promise<MutRes> => {
    active(c);
    const { ledger } = await readLedgerFile(file, maxBytes);
    // Check under the owner lock. Only an empty record for the exact
    // project missing at registration can become a new provisional entry.
    if (guard && 'candidateId' in a) {
      const current = own(ledger.imports, a.candidateId);
      if (guard.workspaceId && current?.workspaceId !== guard.workspaceId)
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          message: 'The import destination changed.',
          retry: { kind: 'never' },
        });
      if (
        guard.provisional &&
        current &&
        (a.kind !== 'recordImport' ||
          current.workspaceId !== guard.missingWorkspaceId ||
          current.workspaceId === a.workspaceId ||
          current.chatWorktreeId ||
          Object.keys(current.sessions).length > 0)
      )
        return {
          changed: false,
          lastScanAt: ledger.lastScanAt,
          inviteShownAt: ledger.inviteShownAt,
        };
    }
    const changed = applyAction(ledger, a, now);
    if (a.kind === 'recordSessionImports' && a.dryRun) {
      if (changed) encode(ledger);
      // The visible file may be an unconfirmed replacement: a batch is
      // approved only against one whose directory flush completed.
      if (pendingFlush) await flushDir();
      return {
        changed: false,
        lastScanAt: ledger.lastScanAt,
        inviteShownAt: ledger.inviteShownAt,
      };
    }
    if (changed) await persist(ledger, c);
    else if (pendingFlush) await flushDir();
    return {
      changed,
      lastScanAt: ledger.lastScanAt,
      inviteShownAt: ledger.inviteShownAt,
    };
  };
  return {
    recordedWorkspaceId: (candidateId, c) =>
      serial(c, async () => {
        const { ledger } = await readLedgerFile(file, maxBytes);
        return own(ledger.imports, candidateId)?.workspaceId;
      }),
    read: (p, c) =>
      serial(c, async () => {
        const { ledger, gen } = await readLedgerFile(file, maxBytes);
        return projectPage(ledger, gen, p);
      }),
    mutate: (a, c, guard) =>
      serial(c, async () => {
        if (!opts.lock) return runMut(a, c, guard);
        const maxWaitMs =
          c?.deadlineAtMs !== undefined
            ? Math.max(1, Math.min(10_000, c.deadlineAtMs - Date.now()))
            : 10_000;
        await mkdir(opts.dataRoot, { recursive: true });
        await opts.lock.ensurePrivateLockDirectory(lockDir);
        let committed: MutRes | undefined;
        try {
          return await opts.lock.withOwnerLockFile(
            join(lockDir, LOCK_FILE),
            async () => {
              const result = await runMut(a, c, guard);
              committed = result;
              return result;
            },
            { maxWaitMs, timeoutMessage: 'Timed out waiting for ledger lock.' },
          );
        } catch (err) {
          // A lock-release error after replacement and directory flush must
          // not hide a committed mutation as an ordinary unavailable failure.
          if (committed !== undefined) return committed;
          throw err;
        }
      }),
  };
}

/**
 * One selected candidate. The desktop supplies scan facts, applies the
 * requested W5 registration and projects chats with its host-only ports.
 * Each answer is a continuation or a terminal item result. No suspended
 * transaction or transcript is held across calls.
 */
async function importProject(
  store: ExternalProjectLedgerStore,
  action: CoreExternalProjectImportAction,
  call: Call,
): Promise<CoreExternalProjectImportResult> {
  const { candidateId } = action;
  switch (action.kind) {
    case 'select': {
      if (action.status === 'unavailable') return { kind: 'unavailable' };
      if (!action.directory) return { kind: 'missing' };
      const reuseWorkspaceId = await store.recordedWorkspaceId(
        candidateId,
        call,
      );
      return {
        kind: 'register',
        registration:
          action.source === 'git'
            ? 'repository-without-manifest'
            : 'external-cowork',
        alreadyPresent: action.status !== 'available',
        ...(reuseWorkspaceId && { reuseWorkspaceId }),
        ...(action.trackedWorkspaceId && {
          trackedWorkspaceId: action.trackedWorkspaceId,
        }),
      };
    }
    case 'recordImport': {
      // A tracked project must not disappear from discovery just because
      // the user attempted a chat import. Keep a new or reassigned
      // receipt provisional until a chat or its destination lands.
      const provisional =
        action.alreadyPresent &&
        action.importChats &&
        action.workspaceType !== 'multi-repo';
      let claimed = false;
      if (!action.alreadyPresent || provisional) {
        const { changed } = await store.mutate(
          {
            kind: 'recordImport',
            candidateId,
            workspaceId: action.workspaceId,
            providers: action.providers,
          },
          call,
          { provisional, missingWorkspaceId: action.missingWorkspaceId },
        );
        claimed = changed;
      }
      return action.importChats
        ? { kind: 'chats', provisional: provisional && claimed }
        : {
            kind: 'done',
            status: action.alreadyPresent ? 'skipped' : 'imported',
            retryable: false,
          };
    }
    case 'recordSessionImports':
      await store.mutate(
        {
          kind: 'recordSessionImports',
          candidateId,
          sessions: action.sessions,
        },
        call,
        { workspaceId: action.workspaceId },
      );
      return {
        kind: 'done',
        status: 'imported',
        retryable: action.retryableSkips,
      };
    case 'finish':
      // Uncertain saves must retry against the very same destination.
      if (action.provisional && !action.unresolved && !action.keptDestination)
        await store.mutate({ kind: 'removeImport', candidateId }, call, {
          workspaceId: action.workspaceId,
        });
      return {
        kind: 'done',
        status: action.alreadyPresent
          ? action.failed
            ? 'failed'
            : 'skipped'
          : 'imported',
        retryable: action.failed || action.retryableSkips,
      };
  }
}

export const CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_OPERATIONS: readonly string[] =
  [...Object.keys(QDEFS), ...Object.keys(IDEFS)];

export function createCoreExternalProjectLedgerModule(
  store: ExternalProjectLedgerStore,
): RuntimeModule {
  const run = <T>(
    ctx: {
      readonly caller: Parameters<typeof isDesktopPeerCaller>[0];
      readonly signal: AbortSignal;
      readonly metadata?: { readonly deadlineAt?: string };
    },
    isRead: boolean,
    fn: (c: Call) => Promise<T>,
  ): Promise<T> => {
    if (!isDesktopPeerCaller(ctx.caller))
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Desktop peer required.',
        retry: { kind: 'never' },
      });
    const ms = ctx.metadata?.deadlineAt
      ? Date.parse(ctx.metadata.deadlineAt)
      : NaN;
    const call: Call = {
      signal: ctx.signal,
      ...(Number.isFinite(ms) ? { deadlineAtMs: ms } : {}),
    };
    active(call);
    return fn(call).catch((err: unknown) => {
      if (err instanceof CanopyOperationError) throw err;
      const known =
        err instanceof CorruptError
          ? 'corrupt'
          : err instanceof OutcomeUnknownError
            ? 'outcomeUnknown'
            : err instanceof StaleCursorError
              ? 'staleCursor'
              : null;
      const isKnown = known !== null && err instanceof Error;
      const k = known ?? 'unavailable';
      const retry: { kind: 'same_request' } | { kind: 'never' } =
        !isKnown && isRead ? { kind: 'same_request' } : { kind: 'never' };
      throw new CanopyOperationError(
        {
          kind: 'unavailable',
          code: `core.workspace.externalProjectLedger.${k}`,
          message: isKnown
            ? err.message
            : 'External project ledger unavailable.',
          retry,
        },
        err,
      );
    });
  };
  return defineRuntimeModule({
    name: 'core.workspace.externalProjectLedger',
    plane: 'core',
    definitions: { queries: QDEFS, instructions: IDEFS, streams: {} },
    handlers: {
      queries: {
        'core.workspace.externalProjectLedger.read': (p, ctx) =>
          run(ctx, true, (c) => store.read(p, c)),
      },
      instructions: {
        'core.workspace.externalProjectLedger.import': (p, ctx) =>
          run(ctx, false, (c) => importProject(store, p.action, c)),
        'core.workspace.externalProjectLedger.mutate': (p, ctx) =>
          run(ctx, false, (c) => store.mutate(p.action, c)),
      },
      streams: {},
    },
  });
}
