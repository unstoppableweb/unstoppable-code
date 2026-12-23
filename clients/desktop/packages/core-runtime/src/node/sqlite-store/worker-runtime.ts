import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { basename, dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isMainThread, type MessagePort } from 'node:worker_threads';
import {
  copyTransportResult,
  isRefusedPromise,
  requireSynchronousResult,
} from './callback-result';
import {
  requireLiveTransaction,
  runInSqliteStoreScope,
} from './callback-scope';
import {
  openSqliteStoreConnection,
  type SqliteStoreConnection,
  type SqliteStoreOpenOptions,
} from './connection';
import {
  isOwnershipUncertain,
  isStoreConnectionUnavailable,
  markStoreConnectionUnavailable,
} from './connection-state';
import type { CoverageOutcomes } from './coverage';
import type {
  SqliteStoreDefinition,
  SqliteStorePreparedCall,
  SqliteStoreWriteMethod,
} from './definition';
import {
  SqliteStoreError,
  ownSqlitePrimaryCode,
  toPortableSqliteStoreError,
  toSqliteStoreError,
  type SqliteStoreErrorReason,
} from './errors';
import { readDurability, writeCommitToken } from './metadata';
import { exactPathIdentity, foldedPathIdentity } from './path-identity';
import {
  listKeptCopies,
  SQLITE_STORE_RECOVERY_FOLDER_PREFIX,
} from './private-image-copy';
import { createStatementCache } from './statement-cache';
import {
  type CheckedRoot,
  checkStoreRoot,
  resolveExistingCheckedChain,
  type VerifyDarwinDirectoryAcl,
} from './store-root';
import { setSynchronous } from './strict-open';
import {
  checkStoreRowId,
  requireIdleStoreWorker,
  runStoreTransaction,
} from './transaction';
import {
  executeSqliteStoreRead,
  executeSqliteStoreWrite,
} from './transactions';
import {
  callTimeout,
  isReopenReply,
  isSqliteStoreReopenAnswer,
  isSqliteStoreWorkerControl,
  isSqliteStoreWorkerData,
  isSqliteStoreWorkerRequest,
  monotonicNow,
  readRequestId,
  remainingCallMs,
  type SqliteStoreBatchedWriteResult,
  type SqliteStoreDatabaseInfo,
  type SqliteStoreDatabaseRef,
  type SqliteStoreDatabaseRequest,
  type SqliteStoreFlushResult,
  type SqliteStoreStats,
  type SqliteStoreWorkerControl,
  type SqliteStoreWorkerData,
  type SqliteStoreWorkerMessage,
} from './worker-contract';

const RECEIPT_PRUNE_BATCH = 500;
const RECEIPT_PRUNE_INTERVAL_MS = 60 * 60_000;
const COVERAGE_CHECKPOINT_SEQUENCES = 128;
const REOPEN_WAIT_MS = 1_000;
const DEFAULT_DURABLE = false;
const DEFAULT_CLOSE_REASON = 'shutdown';
const SAVEPOINT = 'canopy_store_batch_call';

export interface SqliteStoreWorkerPorts {
  readonly now?: () => Date;
  readonly copyMainFile?: SqliteStoreOpenOptions['copyMainFile'];
  readonly verifyDarwinDirectoryAcl?: VerifyDarwinDirectoryAcl;
  readonly verifyDarwinFileAcl?: SqliteStoreOpenOptions['verifyDarwinFileAcl'];
}

interface OpenDatabase {
  readonly ref: SqliteStoreDatabaseRef;
  connection: SqliteStoreConnection;
  readonly batch?: Batch;
  flushTimer?: ReturnType<typeof setTimeout>;
  idleTimer?: ReturnType<typeof setTimeout>;
  pruneTimer?: ReturnType<typeof setTimeout>;
}

type MethodRequest = Extract<SqliteStoreDatabaseRequest, { type: 'call' }>;

interface PendingWrite {
  readonly sequence: number;
  readonly key: string | undefined;
  predecessor: PendingWrite | undefined;
  readonly attempt: () => SqliteStorePreparedCall;
  superseded: boolean;
  failure: SqliteStoreError | undefined;
  result: unknown;
}

interface Batch {
  readonly key: string;
  readonly incarnation: string;
  readonly buffer: Map<number, PendingWrite>;
  token: string;
  awaitingCommit: boolean;
  readonly unsynced: number[];
}

interface Background {
  readonly drain: boolean;
  readonly current: () => boolean;
  readonly deadline?: number;
}

type Owner = Call | Background;
type Failure = readonly [number, SqliteStoreErrorReason];

interface Round {
  readonly committed: number[];
  readonly failed: Failure[];
  readonly superseded: number[];
  exclusion?: PendingWrite;
  split?: ReadonlySet<number>;
}

function detachSplit(batch: Batch, unresolved: ReadonlySet<number>): void {
  for (const pending of batch.buffer.values()) {
    const { predecessor } = pending;
    if (
      predecessor &&
      !unresolved.has(pending.sequence) &&
      unresolved.has(predecessor.sequence)
    ) {
      predecessor.superseded = false;
      pending.predecessor = undefined;
    }
  }
}

function retireRound(batch: Batch, round: Round): number[] {
  const writes = [...round.committed, ...round.superseded];
  for (const sequence of writes) batch.buffer.delete(sequence);
  for (const [sequence] of round.failed) batch.buffer.delete(sequence);
  return writes;
}

function exclude(batch: Batch, pending: PendingWrite): void {
  batch.buffer.delete(pending.sequence);
  if (pending.predecessor) pending.predecessor.superseded = false;
}

function batchSlot(
  batch: Batch,
  key: string | undefined,
  limit: number,
): PendingWrite | undefined {
  let count = 0;
  let latest: PendingWrite | undefined;
  for (const pending of batch.buffer.values()) {
    if (pending.superseded) continue;
    if (key !== undefined && pending.key === key) latest = pending;
    count++;
  }
  if (latest) return latest;
  if (count >= limit)
    throw new SqliteStoreError('STORE_BUSY', undefined, { step: 'buffer' });
  return undefined;
}

function prepareBatch(
  method: SqliteStoreWriteMethod,
  args: unknown,
): Pick<PendingWrite, 'key' | 'attempt'> {
  try {
    const snapshot: unknown = structuredClone(copyTransportResult(args));
    const attempt = (): SqliteStorePreparedCall =>
      method.prepare(structuredClone(snapshot));
    const key = attempt().batchKey;
    if (method.batched ? typeof key !== 'string' : key !== undefined)
      throw new TypeError('Invalid batch key');
    return { key, attempt };
  } catch {
    throw new SqliteStoreError('INVALID_REQUEST', undefined, {
      step: 'arguments',
    });
  }
}

function pageLimit(db: DatabaseSync): number {
  const value = db.prepare('PRAGMA main.max_page_count').get()?.[
    'max_page_count'
  ];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new SqliteStoreError('INTERNAL', undefined, {
      step: 'max_page_count',
    });
  }
  return value;
}

function executePending(
  db: DatabaseSync,
  pending: PendingWrite,
  now: () => Date,
): void {
  pending.failure = undefined;
  pending.result = undefined;
  db.exec(`SAVEPOINT ${SAVEPOINT}`);
  const prior = pageLimit(db);
  try {
    const prepared = pending.attempt();
    const result = runInSqliteStoreScope(db, 'write', ({ sql }) =>
      prepared.run({ sql, now, readOnly: false }),
    );
    requireSynchronousResult(result, 'result_clone');
    pending.result = copyTransportResult(result);
  } catch (error) {
    pending.failure = toSqliteStoreError(error, 'INTERNAL');
    requireLiveTransaction(db, error);
    if (isStoreConnectionUnavailable(db)) throw error;
    db.exec(`ROLLBACK TO ${SAVEPOINT}`);
    db.exec(`RELEASE ${SAVEPOINT}`);
    requireLiveTransaction(db);
    checkStoreRowId(db, 'savepoint');
    db.exec(`PRAGMA main.max_page_count = ${prior}`);
    if (pageLimit(db) !== prior)
      throw new SqliteStoreError('INTERNAL', undefined, {
        step: 'max_page_count',
      });
    return;
  }
  requireLiveTransaction(db);
  db.exec(`RELEASE ${SAVEPOINT}`);
  checkStoreRowId(db, 'savepoint');
}

function syncWal(db: DatabaseSync): void {
  const failure = new SqliteStoreError('STORE_OUTCOME_UNKNOWN', undefined, {
    step: 'checkpoint',
  });
  try {
    const row = db.prepare('PRAGMA main.wal_checkpoint(FULL)').get();
    const log = row?.['log'];
    if (
      row?.['busy'] !== 0 ||
      typeof log !== 'number' ||
      !Number.isSafeInteger(log) ||
      log < 0 ||
      log !== row['checkpointed']
    )
      throw failure;
  } catch {
    throw failure;
  }
}

interface Call {
  readonly request: SqliteStoreDatabaseRequest;
  retired: boolean;
}

interface GrantWaiter<Value> {
  readonly resolve: (value: Value) => void;
  readonly reject: (error: SqliteStoreError) => void;
}

interface FileClaim {
  readonly key: string;
  readonly path: string;
  readonly identity: string;
}

interface IdentityWaiter extends GrantWaiter<void> {
  readonly owner: Call;
  readonly claim: FileClaim;
}

interface ImageWaiter extends GrantWaiter<() => void> {
  readonly owner: Call;
}

function shutdown(): SqliteStoreError {
  return new SqliteStoreError('STORE_SHUT_DOWN');
}

function sharedPath(): SqliteStoreError {
  return new SqliteStoreError('STORE_MISMATCH', undefined, {
    step: 'shared_path',
  });
}

function raiseWorkerError(error: unknown): never {
  if (error instanceof Error) throw error;
  const failure = new Error('SQLite worker failed');
  Object.defineProperty(failure, 'cause', { value: error });
  throw failure;
}

function checkpointFailure(error: unknown): SqliteStoreError {
  const code = ownSqlitePrimaryCode(error);
  if (code === 13) return new SqliteStoreError('STORE_DISK_FULL');
  if (code === 11 || code === 26) return new SqliteStoreError('STORE_DAMAGED');
  return new SqliteStoreError(
    'STORE_UNAVAILABLE',
    undefined,
    code === undefined ? undefined : { sqliteCode: code },
  );
}

/** Each port has one worker session, one serial SQLite queue, and its own file claims. */
class StoreWorker {
  private readonly databases = new Map<string, OpenDatabase>();
  private readonly carried = new Map<string, Batch>();
  private carriedTimer: ReturnType<typeof setTimeout> | undefined;
  private sequence = 0;
  private reopenId = 0;
  private reopen:
    | { readonly id: number; readonly answer: (message: unknown) => void }
    | undefined;
  private readonly registrations = new Map<string, SqliteStoreDatabaseRef>();
  // One owner for ids: an id at or below the mark is pending here or already answered.
  private readonly pending = new Map<number, Call | 'close'>();
  private mark = 0;
  // Claim entries outlive their connection and stay reserved through worker exit.
  private readonly claims = new Map<string, FileClaim>();
  // A retired call's waiter keeps the identity until a late answer can be declined.
  private readonly identityWaiters = new Map<number, IdentityWaiter>();
  private imageWaiter: ImageWaiter | undefined;
  private imageHolder: number | undefined;
  private readonly copyLocations = new Map<
    string,
    { root: CheckedRoot; folder: string; databaseName: string }
  >();
  private active: Call | undefined;
  private chain = Promise.resolve();
  private checkpointIncomplete = 0;
  private closed = false;
  private drainFailed = false;
  private readonly session: Background = {
    drain: false,
    current: (): boolean => true,
  };
  // Keys whose handle failed to close. Ownership is uncertain, so they stay refused.
  private readonly quarantined = new Set<string>();
  private readonly now: () => Date;

  public constructor(
    private readonly port: MessagePort,
    private readonly data: SqliteStoreWorkerData,
    private readonly definition: SqliteStoreDefinition,
    private readonly ports: SqliteStoreWorkerPorts,
  ) {
    this.now = ports.now ?? ((): Date => new Date());
  }

  public start(): void {
    this.port.on('message', (message: unknown): void => this.receive(message));
    this.port.once('close', (): void => this.closeAll());
    this.post({ type: 'ready' });
  }

  private receive(message: unknown): void {
    if (isReopenReply(message)) {
      const waiter = this.reopen;
      if (waiter && waiter.id === readRequestId(message))
        waiter.answer(message);
      return;
    }
    // Grant answers and retirement must reach the active call while it awaits.
    if (isSqliteStoreWorkerControl(message)) {
      this.receiveControl(message);
      return;
    }
    const id = readRequestId(message);
    // An id not above the mark is pending or answered, so it gets no reply.
    if (id === undefined || id <= this.mark) return;
    this.mark = id;
    if (!this.live(this.session)) {
      this.refuse(id, shutdown());
      return;
    }
    if (!isSqliteStoreWorkerRequest(message)) {
      this.refuse(id, new SqliteStoreError('INVALID_REQUEST'));
      return;
    }
    switch (message.type) {
      case 'close':
        this.pending.set(id, 'close');
        if (
          (message.reason ?? DEFAULT_CLOSE_REASON) === 'idle' &&
          this.definition.writeMode.kind === 'batched'
        ) {
          this.enqueue(() => this.closeIdle(id));
        } else this.closeAll(id);
        return;
      case 'stats':
        void this.reportStats(id);
        return;
      case 'call':
      case 'flush':
      case 'info': {
        const call = { request: message, retired: false };
        if (!this.live(call, 'admit')) {
          this.refuse(id, callTimeout());
          return;
        }
        this.pending.set(id, call);
        this.enqueue(() => this.serve(call));
      }
    }
  }

  private receiveControl(message: SqliteStoreWorkerControl): void {
    const { id } = message;
    switch (message.type) {
      case 'retire': {
        const call = this.pending.get(id);
        if (call === undefined || call === 'close') return;
        if (this.live(call, 'queued')) call.retired = true;
        this.rejectWaiters(id, callTimeout());
        return;
      }
      case 'image_grant': {
        if (this.imageHolder === id) return;
        const waiter = this.imageWaiter;
        if (waiter?.owner.request.id !== id || !this.live(waiter.owner)) {
          this.post({ type: 'image_grant_released', id });
          if (waiter?.owner.request.id === id) waiter.reject(callTimeout());
          return;
        }
        this.imageHolder = id;
        waiter.resolve((): void => {
          if (this.imageHolder !== id) return;
          this.imageHolder = undefined;
          this.post({ type: 'image_grant_released', id });
        });
        return;
      }
      case 'identity_grant':
      case 'identity_grant_denied': {
        const waiter = this.identityWaiters.get(id);
        if (waiter === undefined) return;
        const live = this.live(waiter.owner);
        this.identityWaiters.delete(id);
        if (!live) {
          // An ended call keeps its timeout or shutdown result.
          if (message.type === 'identity_grant') {
            this.post({
              type: 'identity_grant_declined',
              id,
              identity: waiter.claim.identity,
            });
          }
          waiter.reject(this.closed ? shutdown() : callTimeout());
        } else if (message.type === 'identity_grant_denied') {
          waiter.reject(
            message.step === 'shared_path'
              ? sharedPath()
              : new SqliteStoreError('INVALID_REQUEST', undefined, {
                  step: message.step,
                }),
          );
        } else {
          this.claims.set(waiter.claim.identity, waiter.claim);
          waiter.resolve();
        }
      }
    }
  }

  private rejectWaiters(id: number, error: SqliteStoreError): void {
    this.identityWaiters.get(id)?.reject(error);
    if (this.imageWaiter?.owner.request.id === id)
      this.imageWaiter.reject(error);
  }

  private live(
    owner: Owner,
    phase: 'admit' | 'queued' | 'active' = 'active',
  ): boolean {
    const deadline =
      'request' in owner ? owner.request.deadline : owner.deadline;
    if (deadline !== undefined && remainingCallMs(deadline) <= 0) return false;
    if ('request' in owner) {
      return (
        !this.closed &&
        !owner.retired &&
        (phase === 'admit'
          ? !this.pending.has(owner.request.id)
          : this.pending.get(owner.request.id) === owner) &&
        (phase !== 'active' || this.active === owner)
      );
    }
    return this.closed === owner.drain && owner.current();
  }

  private requireLive(owner: Owner): void {
    if (!this.live(owner)) throw this.closed ? shutdown() : callTimeout();
  }

  private async takeIdentityGrant(
    call: Owner,
    ref: SqliteStoreDatabaseRef,
    file: string,
    observed: BigIntStats,
  ): Promise<void> {
    this.requireLive(call);
    if (file !== ref.exactIdentity) {
      throw new SqliteStoreError('INVALID_REQUEST', undefined, {
        step: 'path',
      });
    }
    const identity = `${observed.dev}:${observed.ino}`;
    const current = this.claims.get(identity);
    if (current !== undefined) {
      if (current.key !== ref.key || current.path !== file) throw sharedPath();
      return;
    }
    if (!('request' in call))
      throw new SqliteStoreError('INVALID_REQUEST', undefined, {
        step: 'grant_missing',
      });
    const { id } = call.request;
    await this.waitForGrant<void>(call, (waiter): void => {
      const claim = { key: ref.key, path: file, identity };
      this.identityWaiters.set(id, { ...waiter, owner: call, claim });
      this.post({ type: 'identity_grant_request', id, ...claim });
    });
    this.requireLive(call);
    this.registrations.set(ref.key, ref);
  }

  private async takeImageGrant(call: Call): Promise<() => void> {
    this.requireLive(call);
    const { id } = call.request;
    try {
      return await this.waitForGrant<() => void>(call, (waiter): void => {
        this.imageWaiter = { ...waiter, owner: call };
        this.post({ type: 'image_grant_request', id });
      });
    } finally {
      this.imageWaiter = undefined;
    }
  }

  private waitForGrant<Value>(
    call: Call,
    request: (waiter: GrantWaiter<Value>) => void,
  ): Promise<Value> {
    return new Promise<Value>((resolve, reject) => {
      let expiry: ReturnType<typeof setTimeout> | undefined;
      const checkExpiry = (): void => {
        const remaining = remainingCallMs(call.request.deadline);
        if (!this.live(call)) reject(this.closed ? shutdown() : callTimeout());
        else expiry = setTimeout(checkExpiry, Math.ceil(remaining));
      };
      checkExpiry();
      if (!expiry) return;
      request({
        resolve: (value): void => {
          clearTimeout(expiry);
          resolve(value);
        },
        reject: (error): void => {
          clearTimeout(expiry);
          reject(error);
        },
      });
    });
  }

  private enqueue(run: () => Promise<void> | void): void {
    this.chain = this.chain.then(run).catch((error: unknown): void => {
      queueMicrotask((): never => raiseWorkerError(error));
    });
  }

  private post(message: SqliteStoreWorkerMessage): void {
    this.port.postMessage(message);
  }

  private answer(
    id: number,
    value: unknown,
    opened?: true,
    write = false,
  ): void {
    try {
      this.post({
        type: 'result',
        id,
        ok: true,
        value,
        ...(opened ? { opened } : {}),
      });
    } catch {
      // A write can already be committed when its reply fails to post.
      const reason = write ? 'STORE_OUTCOME_UNKNOWN' : 'INTERNAL';
      this.refuse(id, new SqliteStoreError(reason), opened);
    }
  }

  private refuse(
    id: number,
    error: unknown,
    opened?: true,
    batch?: Batch,
  ): void {
    this.post({
      type: 'result',
      id,
      ok: false,
      error: toPortableSqliteStoreError(error, 'INTERNAL'),
      ...(opened ? { opened } : {}),
      ...(batch ? { incarnation: batch.incarnation } : {}),
    });
  }

  private bufferStats(): Partial<SqliteStoreStats> {
    if (this.definition.writeMode.kind !== 'batched') return {};
    let bufferedCalls = 0;
    let buffersAwaitingCommit = 0;
    for (const { batch } of this.databases.values()) {
      if (!batch) continue;
      bufferedCalls += batch.buffer.size;
      if (batch.awaitingCommit && batch.buffer.size) buffersAwaitingCommit++;
    }
    for (const batch of this.carried.values())
      bufferedCalls += batch.buffer.size;
    return {
      bufferedCalls,
      buffersAwaitingCommit,
      carriedBuffers: this.carried.size,
      openDatabases: this.databases.size,
      maxOpenDatabases: this.data.maxOpenDatabases,
    };
  }

  private async countCopyFolders(): Promise<number> {
    let count = 0;
    for (const { root, folder, databaseName } of this.copyLocations.values()) {
      const { complete, chain } = await resolveExistingCheckedChain(
        root,
        this.data.dataRoot,
        folder,
      );
      if (!complete) continue;
      const copies = await listKeptCopies(
        root,
        chain,
        databaseName,
        'stats',
        SQLITE_STORE_RECOVERY_FOLDER_PREFIX,
      );
      count += copies.length;
    }
    return count;
  }

  private async reportStats(id: number): Promise<void> {
    try {
      const activeCalls = this.active === undefined ? 0 : 1;
      // A close id is pending only after close, when stats are refused.
      const queuedCalls = this.pending.size - activeCalls;
      const stats: SqliteStoreStats = {
        ...this.bufferStats(),
        copyFolders: await this.countCopyFolders(),
        checkpointIncomplete: this.checkpointIncomplete,
        activeCalls,
        queuedCalls,
      };
      this.requireLive(this.session);
      this.answer(id, stats);
    } catch (error) {
      this.refuse(id, error);
    }
  }

  private async serve(call: Call): Promise<void> {
    const { request } = call;
    this.active = call;
    let database: OpenDatabase | undefined;
    let failure: unknown;
    try {
      this.requireLive(call);
      this.checkRequest(request);
      database = await this.open(call, request.database);
      this.requireLive(call);
      this.answer(
        request.id,
        await this.run(database, call),
        true,
        request.type === 'call' && request.kind === 'write',
      );
    } catch (error) {
      failure = error;
      this.refuse(
        request.id,
        error,
        database === undefined ? undefined : true,
        database?.batch,
      );
    } finally {
      if (database !== undefined) {
        const { connection } = database;
        // A protected handle refuses every read after one failed trust check.
        const retired = connection.readOnly
          ? failure instanceof SqliteStoreError &&
            failure.reason === 'STORE_UNAVAILABLE'
          : isStoreConnectionUnavailable(connection.db);
        if (retired) await this.fault(database, call);
      }
      this.active = undefined;
      this.pending.delete(request.id);
    }
  }

  private checkRequest(request: SqliteStoreDatabaseRequest): void {
    if (request.type === 'info') return;
    if (this.definition.writeMode.kind === 'full') {
      if (
        request.type === 'flush' ||
        request.sequence !== undefined ||
        request.durable !== undefined
      ) {
        throw new SqliteStoreError('INVALID_REQUEST', undefined, {
          step: 'write_mode',
        });
      }
      return;
    }
    if (request.type !== 'call') return;
    if (request.idempotencyKey !== undefined)
      throw new SqliteStoreError('INVALID_REQUEST', undefined, {
        step: 'idempotency_key',
      });
    if (
      request.kind === 'write' &&
      (request.sequence === undefined || request.sequence <= this.sequence)
    )
      throw new SqliteStoreError('INVALID_REQUEST');
    if (
      !Object.prototype.hasOwnProperty.call(
        this.definition.methods,
        request.method,
      )
    )
      throw new SqliteStoreError('INVALID_REQUEST', undefined, {
        step: 'method',
      });
    if (this.definition.methods[request.method]?.kind !== request.kind)
      throw new SqliteStoreError('INVALID_REQUEST', undefined, {
        step: 'method_kind',
      });
  }

  private async run(database: OpenDatabase, call: Call): Promise<unknown> {
    const { connection, batch } = database;
    const { request } = call;
    if (request.type === 'info') {
      const { schemaVersion, readOnly } = connection;
      const info: SqliteStoreDatabaseInfo = readOnly
        ? { schemaVersion, readOnly: true, readOnlyReason: 'newer_schema' }
        : {
            schemaVersion,
            readOnly: false,
            ...(batch ? { incarnation: batch.incarnation } : {}),
          };
      return info;
    }
    if (request.type === 'flush')
      return this.flush(database, call, request.durable);
    if (connection.readOnly) {
      if (request.kind === 'write') {
        throw new SqliteStoreError('STORE_READ_ONLY', undefined, {
          readOnlyReason: 'newer_schema',
        });
      }
      // The protected read awaits trust checks, so a retire can arrive meanwhile.
      const value = await connection.read(request.method, request.args, () =>
        this.requireLive(call),
      );
      this.requireLive(call);
      return value;
    }
    if (request.kind === 'read') {
      if (batch) {
        const method = this.definition.methods[request.method];
        if (
          method?.kind === 'read' &&
          method.consistency === 'flushed' &&
          batch.buffer.size
        ) {
          let prepared: SqliteStorePreparedCall;
          try {
            prepared = method.prepare(request.args);
          } catch {
            throw new SqliteStoreError('INVALID_REQUEST', undefined, {
              step: 'arguments',
            });
          }
          await this.flush(database, call, false);
          this.requireLive(call);
          if (database.connection.readOnly)
            throw new SqliteStoreError('STORE_UNAVAILABLE');
          const { db } = database.connection;
          requireIdleStoreWorker(db);
          const result = runInSqliteStoreScope(db, 'read', ({ sql }) =>
            prepared.run({ sql, now: this.now, readOnly: false }),
          );
          requireSynchronousResult(result, 'result_clone');
          return copyTransportResult(result);
        }
        this.requireLive(call);
      }
      return executeSqliteStoreRead(
        connection.db,
        this.definition,
        request.method,
        request.args,
        { now: this.now, readOnly: false },
      );
    }
    if (batch) return this.accept(database, batch, call, request);
    return executeSqliteStoreWrite(
      connection.db,
      this.definition,
      request.method,
      request.args,
      {
        now: this.now,
        ...(request.idempotencyKey === undefined
          ? {}
          : { idempotencyKey: request.idempotencyKey }),
      },
    );
  }

  private async accept(
    database: OpenDatabase,
    batch: Batch,
    owner: Call,
    request: MethodRequest,
  ): Promise<SqliteStoreBatchedWriteResult> {
    const mode = this.definition.writeMode;
    const method = this.definition.methods[request.method];
    const { sequence } = request;
    if (
      mode.kind !== 'batched' ||
      method?.kind !== 'write' ||
      method.keyed ||
      sequence === undefined
    )
      throw new SqliteStoreError('INVALID_REQUEST');
    const prepared = prepareBatch(method, request.args);
    this.requireLive(owner);
    if (batch.buffer.size >= 2 * mode.maxPendingCalls) {
      try {
        await this.flush(database, owner, false);
      } catch (error) {
        if (
          error instanceof SqliteStoreError &&
          error.reason === 'STORE_OUTCOME_UNKNOWN'
        ) {
          throw new SqliteStoreError('STORE_BUSY', undefined, {
            step: 'forced_batch',
          });
        }
        throw error;
      }
    }
    if (batch.unsynced.length >= COVERAGE_CHECKPOINT_SEQUENCES) {
      this.settleDebt(database, owner);
      this.requireLive(owner);
      if (batch.unsynced.length)
        throw new SqliteStoreError('STORE_BUSY', undefined, { step: 'buffer' });
    }
    const predecessor = batchSlot(batch, prepared.key, mode.maxPendingCalls);
    const pending: PendingWrite = {
      ...prepared,
      sequence,
      predecessor,
      superseded: false,
      failure: undefined,
      result: undefined,
    };
    this.requireLive(owner);
    if (
      database.connection.readOnly ||
      isStoreConnectionUnavailable(database.connection.db)
    )
      throw new SqliteStoreError('STORE_UNAVAILABLE');
    this.sequence = sequence;
    if (predecessor) predecessor.superseded = true;
    batch.buffer.set(sequence, pending);
    const { incarnation } = batch;
    if (!(request.durable ?? DEFAULT_DURABLE)) {
      this.armFlush(database);
      return { status: 'accepted', incarnation };
    }
    try {
      await this.flush(database, owner, true);
    } catch (error) {
      const mapped = toSqliteStoreError(error, 'INTERNAL');
      if (batch.buffer.get(sequence) === pending) {
        exclude(batch, pending);
        this.report(batch, { failed: [[sequence, mapped.reason]] });
        if (!batch.buffer.size) this.clearFlush(database);
      }
      throw pending.failure ?? mapped;
    }
    if (pending.failure) throw pending.failure;
    return {
      status: 'committed',
      result: pending.result,
      replayed: false,
      incarnation,
    };
  }

  private report(
    batch: Batch,
    outcomes: Partial<Omit<CoverageOutcomes, 'key' | 'incarnation'>>,
  ): void {
    if (this.closed && (outcomes.holes?.length || outcomes.failed?.length))
      this.drainFailed = true;
    this.post({
      type: 'outcomes',
      key: batch.key,
      incarnation: batch.incarnation,
      committed: [],
      superseded: [],
      failed: [],
      holes: [],
      synced: false,
      ...outcomes,
    });
  }

  private abandon(batch: Batch): void {
    const holes = [...batch.unsynced, ...batch.buffer.keys()];
    if (holes.length) this.report(batch, { holes });
    batch.unsynced.length = 0;
    batch.buffer.clear();
  }

  private rejectPending(batch: Batch, pending: PendingWrite): void {
    exclude(batch, pending);
    this.report(batch, {
      failed: [[pending.sequence, pending.failure?.reason ?? 'INTERNAL']],
    });
  }

  private round(db: DatabaseSync, batch: Batch, owner: Owner): Round {
    const result: Round = { committed: [], superseded: [], failed: [] };
    const token = randomUUID();
    let began = false;
    let committing = false;
    let executing: PendingWrite | undefined;
    this.requireLive(owner);
    try {
      runStoreTransaction(db, (captureLimit) => {
        began = true;
        captureLimit();
        const proof = readDurability(createStatementCache(db));
        if (
          !proof.batched ||
          !proof.creationId ||
          proof.token !== batch.token
        ) {
          markStoreConnectionUnavailable(db);
          throw new SqliteStoreError('STORE_MISMATCH', undefined, {
            step: 'incarnation',
          });
        }
        const unresolved = new Set<number>();
        for (const pending of batch.buffer.values()) {
          if (pending.superseded) {
            unresolved.add(pending.sequence);
            continue;
          }
          this.requireLive(owner);
          executing = pending;
          executePending(db, pending, this.now);
          executing = undefined;
          if (!pending.failure) {
            result.committed.push(pending.sequence);
            for (
              let prior = pending.predecessor;
              prior;
              prior = prior.predecessor
            ) {
              unresolved.delete(prior.sequence);
              result.superseded.push(prior.sequence);
            }
            if (isStoreConnectionUnavailable(db)) {
              if (!unresolved.size) break;
              result.split = unresolved;
              return { value: undefined, commit: false };
            }
          } else if (pending.predecessor || isStoreConnectionUnavailable(db)) {
            result.exclusion = pending;
            return { value: undefined, commit: false };
          } else result.failed.push([pending.sequence, pending.failure.reason]);
          this.requireLive(owner);
        }
        this.requireLive(owner);
        writeCommitToken(db, token);
        this.requireLive(owner);
        committing = true;
        return { value: undefined, commit: true };
      });
    } catch (error) {
      if (!began) markStoreConnectionUnavailable(db);
      if (
        !committing &&
        executing?.failure &&
        error instanceof SqliteStoreError &&
        error.details?.['step'] === 'transaction_ended' &&
        db.isOpen &&
        !db.isTransaction
      ) {
        result.exclusion = executing;
        return result;
      }
      if (
        committing &&
        error instanceof SqliteStoreError &&
        error.reason === 'STORE_OUTCOME_UNKNOWN'
      ) {
        this.report(batch, {
          failed: result.failed,
          holes: retireRound(batch, result),
        });
      }
      throw error;
    }
    if (committing) batch.token = token;
    return result;
  }

  private async flush(
    database: OpenDatabase,
    owner: Owner,
    durable: boolean,
    closing = false,
  ): Promise<SqliteStoreFlushResult> {
    this.requireLive(owner);
    const { batch, connection } = database;
    if (connection.readOnly) return { committed: 0, failed: 0, readOnly: true };
    if (!batch || this.databases.get(batch.key) !== database)
      throw new SqliteStoreError('STORE_UNAVAILABLE');
    let { db } = connection;
    requireIdleStoreWorker(db);
    this.clearFlush(database);
    let committed = 0;
    let failed = 0;
    let checkpointPending = false;
    try {
      if (durable) setSynchronous(db, 'FULL');
      while (batch.buffer.size) {
        requireIdleStoreWorker(db);
        const round = this.round(db, batch, owner);
        if (round.split) {
          detachSplit(batch, round.split);
        } else if (round.exclusion) {
          this.rejectPending(batch, round.exclusion);
          failed++;
        } else {
          const writes = retireRound(batch, round);
          if (durable && writes.length > 0) checkpointPending = true;
          for (const sequence of writes) batch.unsynced.push(sequence);
          committed += round.committed.length;
          failed += round.failed.length;
          this.report(batch, round);
        }
        if (isStoreConnectionUnavailable(db)) {
          this.requireLive(owner);
          await this.closeConnection(database.connection, batch.key);
          this.requireLive(owner);
          await this.open(owner, database.ref, database);
          this.requireLive(owner);
          if (database.connection.readOnly)
            throw new SqliteStoreError('STORE_UNAVAILABLE');
          db = database.connection.db;
          if (durable) setSynchronous(db, 'FULL');
        }
      }
      batch.awaitingCommit = false;
      if (durable) {
        checkpointPending = true;
        this.requireLive(owner);
        requireIdleStoreWorker(db);
        syncWal(db);
        checkpointPending = false;
        batch.unsynced.length = 0;
        this.report(batch, { synced: true });
      } else if (
        !closing &&
        batch.unsynced.length >= COVERAGE_CHECKPOINT_SEQUENCES
      ) {
        this.settleDebt(database, owner);
      }
      return { incarnation: batch.incarnation, committed, failed };
    } catch (error) {
      if (checkpointPending)
        throw new SqliteStoreError('STORE_OUTCOME_UNKNOWN', undefined, {
          step: 'checkpoint',
        });
      throw error;
    } finally {
      if (durable && !isStoreConnectionUnavailable(db)) {
        try {
          setSynchronous(db, 'NORMAL');
        } catch {
          markStoreConnectionUnavailable(db);
        }
      }
      if (batch.buffer.size) {
        batch.awaitingCommit = true;
        this.armFlush(database);
      }
    }
  }

  private settleDebt(database: OpenDatabase, owner: Owner): void {
    const { batch, connection } = database;
    if (
      !batch ||
      !batch.unsynced.length ||
      connection.readOnly ||
      !this.live(owner)
    )
      return;
    try {
      requireIdleStoreWorker(connection.db);
      syncWal(connection.db);
    } catch {
      return;
    }
    batch.unsynced.length = 0;
    this.report(batch, { synced: true });
  }

  private clearFlush(database: OpenDatabase): void {
    clearTimeout(database.flushTimer);
    delete database.flushTimer;
  }

  private armFlush(database: OpenDatabase): void {
    const mode = this.definition.writeMode;
    const { batch, connection } = database;
    const owner: Background = {
      drain: false,
      current: () => this.databases.get(database.ref.key) === database,
    };
    if (
      mode.kind !== 'batched' ||
      !batch?.buffer.size ||
      database.flushTimer ||
      !this.live(owner) ||
      connection.readOnly ||
      isStoreConnectionUnavailable(connection.db)
    )
      return;
    const timer = setTimeout((): void => {
      this.enqueue(async (): Promise<void> => {
        if (!this.live(owner) || database.flushTimer !== timer) return;
        await this.attemptFlush(database, owner, false);
      });
    }, mode.flushIntervalMs);
    database.flushTimer = timer;
    timer.unref();
  }

  private async attemptFlush(
    database: OpenDatabase,
    owner: Owner,
    closing: boolean,
  ): Promise<void> {
    try {
      await this.flush(database, owner, false, closing);
    } catch {
      if (this.live(owner)) this.armFlush(database);
    }
    const { connection } = database;
    if (!connection.readOnly && isStoreConnectionUnavailable(connection.db))
      await this.fault(database, owner);
  }

  private async open(
    call: Owner,
    ref: SqliteStoreDatabaseRef,
    replacing?: OpenDatabase,
  ): Promise<OpenDatabase> {
    this.requireLive(call);
    const registration = this.registrations.get(ref.key);
    if (
      registration !== undefined &&
      (registration.path !== ref.path ||
        registration.exactIdentity !== ref.exactIdentity ||
        registration.identity !== ref.identity)
    ) {
      throw new SqliteStoreError('INVALID_REQUEST', undefined, {
        step: 'database',
      });
    }
    if (this.quarantined.has(ref.key)) {
      throw new SqliteStoreError('STORE_UNAVAILABLE');
    }
    if (ref.shared) throw sharedPath();
    const cached = this.databases.get(ref.key);
    if (replacing && (cached !== replacing || !replacing.batch))
      throw new SqliteStoreError('STORE_UNAVAILABLE');
    if (cached !== undefined && !replacing) {
      this.touch(cached);
      return cached;
    }

    const carried = replacing?.batch ?? this.carried.get(ref.key);
    if (!replacing) await this.reserveHandle(call, carried !== undefined);
    this.requireLive(call);
    const { dataRoot, platform } = this.data;
    const folder = dirname(ref.path);
    const root = await checkStoreRoot(
      dataRoot,
      folder,
      platform,
      this.ports.verifyDarwinDirectoryAcl,
    );
    this.requireLive(call);
    const exact = await exactPathIdentity(ref.path);
    this.requireLive(call);
    if (
      ref.exactIdentity !== exact ||
      ref.identity !== foldedPathIdentity(exact)
    ) {
      throw new SqliteStoreError('INVALID_REQUEST', undefined, {
        step: 'path',
      });
    }
    const { verifyDarwinFileAcl, copyMainFile } = this.ports;
    const fileName = basename(ref.path);
    this.copyLocations.set(dirname(exact), {
      root,
      folder,
      databaseName: fileName,
    });
    const connection = await openSqliteStoreConnection({
      platform,
      root,
      dataRoot,
      folder,
      fileName,
      definition: this.definition,
      ...(this.definition.writeMode.kind === 'batched'
        ? { commitToken: true, checkLive: (): void => this.requireLive(call) }
        : {}),
      ...(carried
        ? {
            existingFileOnly: true,
            expectedIncarnation: carried.incarnation,
            expectedToken: carried.token,
          }
        : {}),
      now: this.now,
      ...(verifyDarwinFileAcl === undefined ? {} : { verifyDarwinFileAcl }),
      ...(copyMainFile === undefined ? {} : { copyMainFile }),
      folderDatabaseNames: new Set(ref.folderDatabaseNames),
      ...('request' in call
        ? {
            remainingMs: (): number => remainingCallMs(call.request.deadline),
            requireCallLive: (): void => this.requireLive(call),
            takeImageGrant: (): Promise<() => void> =>
              this.takeImageGrant(call),
          }
        : {}),
      ...(ref.claimFreshFile && !carried
        ? { createFor: { root, file: exact, storeId: this.definition.id } }
        : {}),
      takeIdentityGrant: (file, facts): Promise<void> =>
        this.takeIdentityGrant(call, ref, file, facts),
    }).catch((error: unknown): never => {
      // Open kept a protected handle it could not close. Refuse this key.
      if (isOwnershipUncertain(error)) this.quarantined.add(ref.key);
      if (
        carried &&
        this.live(call) &&
        error instanceof SqliteStoreError &&
        error.reason === 'STORE_MISMATCH' &&
        error.details?.['step'] === 'incarnation'
      ) {
        this.carried.delete(ref.key);
        this.abandon(carried);
      }
      throw error;
    });
    let batch: Batch | undefined;
    try {
      if (carried && connection.readOnly)
        throw new SqliteStoreError('STORE_UNAVAILABLE');
      if (
        this.definition.writeMode.kind === 'batched' &&
        !connection.readOnly
      ) {
        const { token, incarnation, previousToken } = connection;
        if (
          !token ||
          (carried &&
            (carried.incarnation !== incarnation ||
              carried.token !== previousToken))
        ) {
          throw new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
            step: 'incarnation_unconfirmed',
          });
        }
        batch = carried ?? {
          key: ref.key,
          incarnation,
          token,
          buffer: new Map(),
          unsynced: [],
          awaitingCommit: false,
        };
        batch.token = token;
      }
      // Close can arrive during any awaited part of the connection open.
      this.requireLive(call);
      if (!connection.readOnly) {
        this.checkpoint(connection.db);
        if (batch) setSynchronous(connection.db, 'NORMAL');
      }
      this.requireLive(call);
    } catch (error) {
      await this.closeConnection(connection, ref.key);
      throw error;
    }
    if (replacing) {
      replacing.connection = connection;
      return replacing;
    }
    const database: OpenDatabase = {
      ref,
      connection,
      ...(batch ? { batch } : {}),
    };
    if (batch) {
      this.carried.delete(ref.key);
      this.report(batch, {});
    }
    this.touch(database);
    if (batch) this.armFlush(database);
    else if (!connection.readOnly) this.schedulePrune(database, 0);
    return database;
  }

  private async reserveHandle(owner: Owner, carried: boolean): Promise<void> {
    const hasRoom = (): boolean =>
      this.databases.size + this.quarantined.size < this.data.maxOpenDatabases;
    for (const database of [...this.databases.values()]) {
      if (hasRoom()) return;
      if (carried && database.batch?.buffer.size) continue;
      this.requireLive(owner);
      await this.tryClose(database, owner, false);
    }
    this.requireLive(owner);
    if (!hasRoom()) throw new SqliteStoreError('STORE_BUSY');
  }

  private async fault(database: OpenDatabase, owner: Owner): Promise<void> {
    if (this.databases.get(database.ref.key) !== database) return;
    if (this.live(owner)) this.settleDebt(database, owner);
    const { batch } = database;
    if (batch) {
      if (batch.buffer.size && ('request' in owner || !owner.drain))
        this.carried.set(batch.key, batch);
      else this.abandon(batch);
    }
    await this.closeDatabase(database);
    this.armRetry();
  }

  private armRetry(): void {
    const mode = this.definition.writeMode;
    const owner: Background = {
      drain: false,
      current: () => this.carried.size > 0,
    };
    if (mode.kind !== 'batched' || this.carriedTimer || !this.live(owner))
      return;
    const timer = setTimeout((): void => {
      this.enqueue(async (): Promise<void> => {
        if (this.carriedTimer !== timer) return;
        this.carriedTimer = undefined;
        if (!this.live(owner)) return;
        await this.retryCarried(false);
        this.armRetry();
      });
    }, mode.flushIntervalMs);
    this.carriedTimer = timer;
    timer.unref();
  }

  private askReopen(
    batch: Batch,
    owner: Background,
  ): Promise<SqliteStoreDatabaseRef | undefined> {
    this.requireLive(owner);
    const id = ++this.reopenId;
    return new Promise((resolve, reject): void => {
      const answer = (message: unknown): void => {
        if (this.reopen?.id !== id) return;
        const live = this.live(owner);
        this.reopen = undefined;
        clearTimeout(timer);
        if (!live || message === undefined) return resolve(undefined);
        if (
          !isSqliteStoreReopenAnswer(message) ||
          message.id !== id ||
          (message.ok && message.database.key !== batch.key)
        ) {
          reject(
            new SqliteStoreError('INVALID_REQUEST', undefined, {
              step: 'database',
            }),
          );
          return;
        }
        resolve(message.ok ? message.database : undefined);
      };
      const timer = setTimeout(() => answer(undefined), REOPEN_WAIT_MS);
      this.reopen = { id, answer };
      this.post({ type: 'reopen', id, key: batch.key });
    });
  }

  private async retryCarried(drain: boolean): Promise<void> {
    for (const batch of [...this.carried.values()]) {
      const owner: Background = {
        drain,
        current: () => this.carried.get(batch.key) === batch,
        deadline: monotonicNow() + REOPEN_WAIT_MS,
      };
      if (!this.live(owner)) continue;
      try {
        const ref = await this.askReopen(batch, owner);
        if (!ref || !this.live(owner)) continue;
        const database = await this.open(owner, ref);
        if (drain) {
          await this.drainDatabase(database);
        } else {
          const retry: Background = {
            ...owner,
            current: () => this.databases.get(batch.key) === database,
          };
          if (this.live(retry)) await this.attemptFlush(database, retry, false);
        }
      } catch {
        continue;
      }
    }
  }

  private checkpoint(db: DatabaseSync): void {
    try {
      const row = db.prepare('PRAGMA main.wal_checkpoint(TRUNCATE)').get();
      if (
        row?.['busy'] === 0 &&
        row['log'] !== undefined &&
        row['log'] === row['checkpointed']
      ) {
        return;
      }
    } catch (error) {
      const code = ownSqlitePrimaryCode(error);
      if (code !== 5 && code !== 6) throw checkpointFailure(error);
    }
    this.checkpointIncomplete += 1;
  }

  private touch(database: OpenDatabase): void {
    const { key } = database.ref;
    this.databases.delete(key);
    this.databases.set(key, database);
    clearTimeout(database.idleTimer);
    const timer = setTimeout((): void => {
      this.enqueue(async (): Promise<void> => {
        const owner: Background = {
          drain: false,
          current: () =>
            database.idleTimer === timer &&
            this.databases.get(key) === database,
        };
        if (this.live(owner)) await this.tryClose(database, owner, false);
      });
    }, this.data.idleCloseMs);
    database.idleTimer = timer;
    timer.unref();
  }

  private schedulePrune(database: OpenDatabase, delay: number): void {
    database.pruneTimer = setTimeout((): void => {
      this.enqueue((): void => this.prune(database));
    }, delay);
    database.pruneTimer.unref();
  }

  private prune(database: OpenDatabase): void {
    const { connection, ref } = database;
    if (
      this.closed ||
      connection.readOnly ||
      this.databases.get(ref.key) !== database
    ) {
      return;
    }
    const { receiptRetentionMs } = this.data;
    let delay = Math.min(receiptRetentionMs, RECEIPT_PRUNE_INTERVAL_MS);
    try {
      const statement = connection.db.prepare(`
        DELETE FROM main.canopy_store_receipts WHERE idempotency_key IN (
          SELECT idempotency_key FROM main.canopy_store_receipts
          WHERE committed_at < ? ORDER BY committed_at LIMIT ?
        )
      `);
      const cutoff = this.now().getTime() - receiptRetentionMs;
      if (
        statement.run(cutoff, RECEIPT_PRUNE_BATCH).changes >=
        RECEIPT_PRUNE_BATCH
      ) {
        delay = 0;
      }
    } catch {
      // Pruning is best effort. The next interval or open tries again.
    }
    this.schedulePrune(database, delay);
  }

  private async tryClose(
    database: OpenDatabase,
    owner: Owner,
    force: boolean,
  ): Promise<void> {
    if (!this.live(owner)) return;
    if (database.batch) {
      if (database.batch.buffer.size)
        await this.attemptFlush(database, owner, true);
      if (this.databases.get(database.ref.key) !== database) return;
      if (!force && (!this.live(owner) || database.batch.buffer.size)) {
        this.touch(database);
        return;
      }
      this.settleDebt(database, owner);
      if (force) this.abandon(database.batch);
      else if (database.batch.unsynced.length) {
        this.touch(database);
        return;
      }
    }
    await this.closeDatabase(database);
  }

  private async closeIdle(id: number): Promise<void> {
    const owner: Background = {
      drain: false,
      current: () => this.pending.get(id) === 'close',
    };
    await this.retryCarried(false);
    for (const database of [...this.databases.values()])
      await this.tryClose(database, owner, false);
    if (!this.live(owner)) return;
    if (this.databases.size || this.carried.size) {
      this.post({ type: 'closed', id, kept: true, keptFor: 'buffer' });
      this.pending.delete(id);
    } else this.closeAll(id);
  }

  private async closeDatabase(database: OpenDatabase): Promise<void> {
    this.clearFlush(database);
    clearTimeout(database.idleTimer);
    clearTimeout(database.pruneTimer);
    delete database.idleTimer;
    delete database.pruneTimer;
    if (this.databases.get(database.ref.key) === database) {
      this.databases.delete(database.ref.key);
    }
    await this.closeConnection(database.connection, database.ref.key);
  }

  private async closeConnection(
    connection: SqliteStoreConnection,
    key: string,
  ): Promise<void> {
    if (!connection.readOnly && !connection.db.isOpen) return;
    try {
      await connection.close();
    } catch {
      // A failed close leaves ownership uncertain. Refuse this key's opens.
      this.quarantined.add(key);
    }
  }

  private async drainDatabase(database: OpenDatabase): Promise<void> {
    const owner: Background = {
      drain: true,
      current: () => this.databases.get(database.ref.key) === database,
    };
    await this.tryClose(database, owner, true);
  }

  private closeAll(id?: number): void {
    if (!this.live(this.session)) return;
    this.closed = true;
    clearTimeout(this.carriedTimer);
    this.carriedTimer = undefined;
    this.reopen?.answer(undefined);
    if (this.active !== undefined)
      this.rejectWaiters(this.active.request.id, shutdown());
    this.enqueue(async (): Promise<void> => {
      for (const database of [...this.databases.values()])
        await this.drainDatabase(database);
      if (id !== undefined) await this.retryCarried(true);
      for (const batch of this.carried.values()) this.abandon(batch);
      this.carried.clear();
      for (const [closeId, request] of this.pending) {
        if (request !== 'close') continue;
        if (this.drainFailed || this.quarantined.size > 0)
          this.refuse(closeId, new SqliteStoreError('STORE_UNAVAILABLE'));
        else this.post({ type: 'closed', id: closeId });
        this.pending.delete(closeId);
      }
      this.port.close();
    });
  }
}

let rejectionListenerInstalled = false;

function installRefusedRejectionListener(): void {
  if (rejectionListenerInstalled) return;
  rejectionListenerInstalled = true;
  process.on(
    'unhandledRejection',
    (error: unknown, promise: Promise<unknown>): void => {
      if (isRefusedPromise(promise)) return;
      raiseWorkerError(error);
    },
  );
}

export function runSqliteStoreWorker(
  port: MessagePort,
  data: unknown,
  definitions: readonly SqliteStoreDefinition[],
  ports: SqliteStoreWorkerPorts,
): void {
  const definition = isSqliteStoreWorkerData(data)
    ? definitions.find(
        (entry) =>
          entry.id === data.storeId && entry.namespaceId === data.namespaceId,
      )
    : undefined;
  if (
    isMainThread ||
    !isSqliteStoreWorkerData(data) ||
    definition === undefined ||
    definition.writeMode.kind !== (data.writeModeKind ?? 'full')
  ) {
    const mismatch =
      definition !== undefined &&
      isSqliteStoreWorkerData(data) &&
      definition.writeMode.kind !== (data.writeModeKind ?? 'full');
    const failure: SqliteStoreWorkerMessage = {
      type: 'startFailed',
      error: toPortableSqliteStoreError(
        new SqliteStoreError(
          'INVALID_REQUEST',
          undefined,
          mismatch ? { step: 'write_mode' } : undefined,
        ),
        'INVALID_REQUEST',
      ),
    };
    port.postMessage(failure);
    port.close();
    return;
  }
  installRefusedRejectionListener();
  new StoreWorker(port, data, definition, ports).start();
}
