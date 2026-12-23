import { lstat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { STORAGE_OWNERSHIP } from '../../storage/storage-ownership.generated';
import {
  evaluateAdmittedWriter,
  evaluateDaemonStorageWrite,
  type StorageOwnershipRow,
  type StorageWriterPrincipal,
} from '../../storage/writer-authority';
import { copyTransportResult } from './callback-result';
import type { SqliteStoreDefinition } from './definition';
import {
  SqliteStoreError,
  fromPortableSqliteStoreError,
  toSqliteStoreError,
} from './errors';
import { imageGrants } from './image-grant';
import { exactPathIdentity, isLosslessAbsolutePath } from './path-identity';
import { refuseUnsupportedPlatform } from './platform-gate';
import { isIdempotencyKey } from './receipts';
import {
  registeredDatabase,
  registeredFolderDatabaseNames,
  type RegisteredDatabase,
} from './registry';
import {
  callTimeout,
  isSqliteStoreDatabaseInfo,
  isSqliteStoreStats,
  isSqliteStoreWorkerData,
  isSqliteStoreWorkerMessage,
  isSqliteStoreWriteResult,
  monotonicNow,
  remainingCallMs,
  type SqliteStoreDatabaseInfo,
  type SqliteStoreStats,
  type SqliteStoreWorkerData,
  type SqliteStoreWorkerMessage,
  type SqliteStoreWorkerRequest,
  type SqliteStoreWorkerControl,
  type SqliteStoreWriteResult,
} from './worker-contract';

export interface SqliteStoreHostOptions {
  readonly store: SqliteStoreDefinition;
  readonly writer: StorageWriterPrincipal;
  readonly module?: string;
  readonly dataRoot: string;
  readonly platform: PlatformOperatingSystem;
  readonly workerEntry: string;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly startupTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly workerExitWaitMs?: number;
  readonly maxQueuedCalls?: number;
  readonly maxOpenDatabases?: number;
  readonly idleCloseMs?: number;
  /** An idle worker always stops after idleStopMs milliseconds. */
  readonly idleStopMs?: number;
  readonly receiptRetentionMs?: number;
  readonly restartLimit?: number;
  readonly restartWindowMs?: number;
}

export interface SqliteStoreWriteOptions {
  readonly idempotencyKey?: string;
}

export interface SqliteStoreDatabase {
  info(): Promise<SqliteStoreDatabaseInfo>;
  read(method: string, args: unknown): Promise<unknown>;
  write(
    method: string,
    args: unknown,
    options?: SqliteStoreWriteOptions,
  ): Promise<SqliteStoreWriteResult>;
}

export interface SqliteStoreHost {
  readonly storeId: string;
  readonly dataRoot: string;
  database(key: string): SqliteStoreDatabase;
  workersStarted(): number;
  stats(): Promise<SqliteStoreStats>;
  shutdown(): Promise<void>;
  isShutdown(): boolean;
}

type Operation =
  | { readonly type: 'info' }
  | {
      readonly type: 'call';
      readonly kind: 'read' | 'write';
      readonly method: string;
      readonly args: unknown;
      readonly idempotencyKey?: string;
    };

interface Call {
  readonly operation: Operation;
  readonly timeoutMs: number;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: SqliteStoreError) => void;
}

interface Active {
  readonly id: number;
  readonly call: Call;
  readonly deadline: number;
  readonly file: string | undefined;
  timer: ReturnType<typeof setTimeout>;
  grant: 'idle' | 'checking' | 'denied' | 'waitingImage' | 'holdingImage';
}

interface Settings {
  readonly data: SqliteStoreWorkerData;
  readonly workerEntry: string;
  readonly soleWriter: boolean;
  readonly requestTimeoutMs: number;
  readonly startupTimeoutMs: number;
  readonly shutdownTimeoutMs: number;
  readonly workerExitWaitMs: number;
  readonly idleStopMs: number;
  readonly maxQueuedCalls: number;
  readonly maxSessions: number;
  readonly restartLimit: number;
  readonly restartWindowMs: number;
}

function delay(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new RangeError('Invalid SQLite store limit');
  }
  return value;
}

function settingsFor(
  options: SqliteStoreHostOptions,
  soleWriter: boolean,
): Settings {
  const { store, platform, dataRoot, workerEntry } = options;
  refuseUnsupportedPlatform(platform);
  const data: SqliteStoreWorkerData = {
    storeId: store.id,
    namespaceId: store.namespaceId,
    platform,
    dataRoot,
    maxOpenDatabases: 1,
    idleCloseMs: options.idleCloseMs ?? 300_000,
    receiptRetentionMs: options.receiptRetentionMs ?? 30 * 86_400_000,
  };
  if (!isSqliteStoreWorkerData(data) || !isLosslessAbsolutePath(workerEntry))
    throw new SqliteStoreError('INVALID_REQUEST');
  return {
    data,
    workerEntry,
    soleWriter,
    requestTimeoutMs: delay(options.requestTimeoutMs ?? 30_000),
    startupTimeoutMs: delay(options.startupTimeoutMs ?? 15_000),
    shutdownTimeoutMs: delay(options.shutdownTimeoutMs ?? 5_000),
    workerExitWaitMs: delay(options.workerExitWaitMs ?? 2_000),
    idleStopMs: delay(options.idleStopMs ?? 600_000),
    maxQueuedCalls: delay(options.maxQueuedCalls ?? 256),
    maxSessions: delay(options.maxOpenDatabases ?? 8),
    restartLimit: delay(options.restartLimit ?? 3),
    restartWindowMs: delay(options.restartWindowMs ?? 60_000),
  };
}

function unavailable(): SqliteStoreError {
  return new SqliteStoreError('STORE_UNAVAILABLE');
}

function mismatch(): SqliteStoreError {
  return new SqliteStoreError('STORE_MISMATCH');
}

function shutdownError(): SqliteStoreError {
  return new SqliteStoreError('STORE_SHUT_DOWN');
}

function interrupted(active: Active, reason?: 'timeout'): SqliteStoreError {
  const { operation } = active.call;
  const write = operation.type === 'call' && operation.kind === 'write';
  if (reason === 'timeout' && (!write || active.grant === 'waitingImage'))
    return callTimeout();
  return write ? new SqliteStoreError('STORE_OUTCOME_UNKNOWN') : unavailable();
}

async function fileIdentity(
  ref: RegisteredDatabase,
): Promise<string | undefined> {
  if ((await exactPathIdentity(ref.path)) !== ref.exactIdentity)
    throw mismatch();
  const stats = await lstat(ref.exactIdentity, { bigint: true }).catch(
    (error: unknown): undefined => {
      if (
        error &&
        typeof error === 'object' &&
        Reflect.get(error, 'code') === 'ENOENT'
      )
        return undefined;
      throw error;
    },
  );
  if (!stats) return undefined;
  if (!stats.isFile() || stats.nlink !== 1n) throw mismatch();
  return `${stats.dev}:${stats.ino}`;
}

const names = new Map<string, Session>();
const files = new Map<string, Session>();

function checkOwner(
  ref: RegisteredDatabase,
  file: string | undefined,
  session: Session | undefined,
): void {
  const owner = names.get(ref.identity);
  const holder = file === undefined ? undefined : files.get(file);
  if (
    (owner && owner !== session) ||
    (holder && holder !== session) ||
    (session?.identity !== undefined && file !== session.identity)
  )
    throw mismatch();
}

type Result = Extract<SqliteStoreWorkerMessage, { type: 'result' }>;
type Grant = Extract<
  SqliteStoreWorkerMessage,
  { type: 'identity_grant_request' }
>;
type Diagnostics = Pick<
  SqliteStoreStats,
  'checkpointIncomplete' | 'copyFolders'
>;
const emptyDiagnostics: Diagnostics = {
  copyFolders: 0,
  checkpointIncomplete: 0,
};

interface Deferred<Value> {
  readonly promise: Promise<Value>;
  readonly resolve: (value: Value) => void;
  readonly reject: (error: SqliteStoreError) => void;
}

function deferred<Value>(): Deferred<Value> {
  let resolve: (value: Value) => void = () => undefined;
  let reject: (error: SqliteStoreError) => void = () => undefined;
  const promise = new Promise<Value>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
}

const RECOVERY_CLEANUP_MS = 1_000;

class Session {
  public readonly worker: Worker;
  public identity: string | undefined;
  public active: Active | undefined;
  public ready = false;
  public retiring = false;
  private exited = false;
  private acknowledged = false;
  private forced = false;
  private closeId: number | undefined;
  private readonly imageSession = {};
  private unconfirmedImage: number | undefined;
  private nextId = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly exit = deferred<void>();
  private closeWait: Promise<void> | undefined;
  private diagnostics:
    | {
        readonly id: number;
        readonly result: Deferred<Diagnostics>;
        readonly timer: ReturnType<typeof setTimeout>;
      }
    | undefined;

  public constructor(
    private readonly config: Settings,
    private readonly ref: RegisteredDatabase,
    private readonly pump: () => void,
    private readonly refuseStart: (error: SqliteStoreError) => void,
    private readonly onExit: (clean: boolean) => void,
  ) {
    this.worker = new Worker(config.workerEntry, {
      workerData: config.data,
      name: `sqlite-store:${config.data.storeId}`,
    });
    names.set(ref.identity, this);
    this.worker.on('message', (message: unknown): void =>
      this.receive(message),
    );
    this.worker.on('error', (): void => this.fail());
    this.worker.on('messageerror', (): void => this.fail());
    this.worker.once('exit', (code: number): void => this.observedExit(code));
    this.timer = setTimeout((): void => this.fail(), config.startupTimeoutMs);
  }

  public send(call: Call, file: string | undefined): void {
    clearTimeout(this.timer);
    this.worker.ref();
    const id = ++this.nextId;
    const deadline = monotonicNow() + call.timeoutMs;
    const database = {
      ...this.ref,
      shared: false,
      claimFreshFile: file === undefined && this.config.soleWriter,
      folderDatabaseNames: registeredFolderDatabaseNames(this.ref),
    };
    const request: SqliteStoreWorkerRequest = {
      ...call.operation,
      id,
      database,
      deadline,
    };
    const arm = (): ReturnType<typeof setTimeout> =>
      setTimeout(
        (): void => {
          const active = this.active;
          if (active?.id === id && this.live(active)) active.timer = arm();
        },
        Math.ceil(remainingCallMs(deadline)),
      );
    this.active = { call, id, deadline, file, timer: arm(), grant: 'idle' };
    try {
      this.worker.postMessage(request);
    } catch {
      this.clearActive();
      call.reject(new SqliteStoreError('INVALID_REQUEST'));
      this.pump();
    }
  }

  public idle(): void {
    if (!this.ready || this.active || this.retiring) return;
    this.worker.unref();
    clearTimeout(this.timer);
    this.timer = setTimeout((): void => {
      void this.close().catch((): undefined => undefined);
    }, this.config.idleStopMs);
    this.timer.unref();
  }

  public stats(): Promise<Diagnostics> {
    if (!this.ready || this.retiring) return Promise.resolve(emptyDiagnostics);
    if (this.diagnostics) return this.diagnostics.result.promise;
    const result = deferred<Diagnostics>();
    const id = ++this.nextId;
    const timer = setTimeout(
      (): void => this.finishStats(),
      this.config.requestTimeoutMs,
    );
    this.diagnostics = { id, result, timer };
    try {
      this.worker.postMessage({ type: 'stats', id });
    } catch {
      this.finishStats();
    }
    return result.promise;
  }

  private finishStats(value?: Diagnostics): void {
    const pending = this.diagnostics;
    if (!pending) return;
    this.diagnostics = undefined;
    clearTimeout(pending.timer);
    if (value) pending.result.resolve(value);
    else pending.result.reject(unavailable());
  }

  private control(message: SqliteStoreWorkerControl): void {
    try {
      this.worker.postMessage(message);
    } catch {
      this.fail();
    }
  }

  private live(active: Active): boolean {
    if (this.retiring || this.active !== active) return false;
    if (remainingCallMs(active.deadline) > 0) return true;
    this.fail('timeout');
    return false;
  }

  private async grant(active: Active, message: Grant): Promise<void> {
    const { id, identity, key, path } = message;
    if (active.grant !== 'idle') return this.fail();
    if (key !== this.ref.key || path !== this.ref.exactIdentity) {
      active.grant = 'denied';
      this.control({ type: 'identity_grant_denied', id, step: 'grant_path' });
      return;
    }
    active.grant = 'checking';
    try {
      const file = await fileIdentity(this.ref);
      if (!this.live(active)) return;
      if (
        file !== identity ||
        (active.file !== undefined && file !== active.file)
      )
        throw mismatch();
      checkOwner(this.ref, file, this);
      this.identity = file;
      files.set(file, this);
      active.grant = 'idle';
      this.control({ type: 'identity_grant', id });
    } catch {
      active.grant = 'denied';
      if (this.live(active))
        this.control({
          type: 'identity_grant_denied',
          id,
          step: 'shared_path',
        });
    }
  }

  private ownsFile(identity: string): boolean {
    return (
      this.identity === identity &&
      names.get(this.ref.identity) === this &&
      files.get(identity) === this
    );
  }

  private requestImage(active: Active): void {
    const identity = this.identity;
    if (
      !identity ||
      active.file !== identity ||
      active.grant !== 'idle' ||
      !this.ownsFile(identity)
    )
      return this.fail();
    active.grant = 'waitingImage';
    const live = (): boolean => {
      if (!this.live(active)) return false;
      if (active.grant === 'waitingImage' && this.ownsFile(identity))
        return true;
      this.fail();
      return false;
    };
    const grant = (): void => {
      active.grant = 'holdingImage';
      this.unconfirmedImage = active.id;
      this.control({ type: 'image_grant', id: active.id });
    };
    imageGrants.request(this.imageSession, active.id, grant, live);
  }

  private receive(value: unknown): void {
    if (this.exited) return;
    if (!isSqliteStoreWorkerMessage(value)) return this.fail();
    if (
      value.type === 'image_grant_released' &&
      value.id === this.unconfirmedImage
    ) {
      this.unconfirmedImage = undefined;
      if (this.retiring && this.closeId === undefined) this.terminate();
    }
    if (this.retiring) {
      if (value.type === 'closed' && value.id === this.closeId) {
        this.acknowledged = true;
      } else if (value.type === 'result' && value.id === this.closeId) {
        this.terminate();
      }
      return;
    }
    if (!this.ready) {
      if (value.type === 'startFailed') {
        this.retire();
        this.refuseStart(fromPortableSqliteStoreError(value.error));
        this.terminate();
        return;
      }
      if (value.type !== 'ready') return this.fail();
      clearTimeout(this.timer);
      this.ready = true;
      this.pump();
      return;
    }
    if (!('id' in value) || value.id > this.nextId || value.type === 'closed')
      return this.fail();
    if (value.type === 'result' && value.id === this.diagnostics?.id) {
      this.finishStats(
        value.ok && isSqliteStoreStats(value.value) ? value.value : undefined,
      );
      return;
    }
    const active = this.active;
    if (!active || active.id !== value.id || !this.live(active)) return;
    if (value.type === 'identity_grant_request') {
      void this.grant(active, value);
    } else if (value.type === 'image_grant_request') {
      this.requestImage(active);
    } else if (value.type === 'image_grant_released') {
      if (active.grant !== 'holdingImage') return;
      active.grant = 'idle';
      imageGrants.release(this.imageSession, active.id);
    } else if (value.type === 'identity_grant_declined') {
      if (active.grant !== 'idle' || value.identity !== this.identity)
        return this.fail();
      active.grant = 'denied';
    } else if (value.type === 'result') {
      this.deliver(active, value);
    }
  }

  private deliver(active: Active, result: Result): void {
    const { call } = active;
    const { operation } = call;
    if (
      (active.grant !== 'idle' && (active.grant !== 'denied' || result.ok)) ||
      (result.ok &&
        (!result.opened ||
          !this.identity ||
          (operation.type === 'info'
            ? !isSqliteStoreDatabaseInfo(result.value)
            : operation.kind === 'write' &&
              !isSqliteStoreWriteResult(result.value))))
    )
      return this.fail();
    this.clearActive();
    if (result.ok) call.resolve(result.value);
    else call.reject(fromPortableSqliteStoreError(result.error));
    this.pump();
  }

  private clearActive(): void {
    clearTimeout(this.active?.timer);
    this.active = undefined;
  }

  private retire(reason?: 'timeout'): void {
    this.retiring = true;
    imageGrants.retire(this.imageSession);
    clearTimeout(this.timer);
    this.finishStats(emptyDiagnostics);
    const active = this.active;
    if (!active) return;
    this.clearActive();
    active.call.reject(interrupted(active, reason));
    if (!this.exited) this.control({ type: 'retire', id: active.id });
  }

  private fail(reason?: 'timeout'): void {
    if (this.retiring) return;
    this.retire(reason);
    if (reason === 'timeout' && this.unconfirmedImage !== undefined) {
      this.timer = setTimeout(
        (): void => this.terminate(),
        RECOVERY_CLEANUP_MS,
      );
    } else this.terminate();
    this.pump();
  }

  private terminate(): void {
    if (this.exited || this.forced) return;
    clearTimeout(this.timer);
    this.forced = true;
    void this.worker.terminate().catch((): undefined => undefined);
  }

  private observedExit(code: number): void {
    this.exited = true;
    clearTimeout(this.timer);
    if (!this.retiring) this.retire();
    if (this.unconfirmedImage === undefined)
      imageGrants.workerExited(this.imageSession);
    if (this.identity && files.get(this.identity) === this)
      files.delete(this.identity);
    if (names.get(this.ref.identity) === this) names.delete(this.ref.identity);
    this.exit.resolve();
    this.onExit(this.acknowledged && !this.forced && code === 0);
  }

  public close(): Promise<void> {
    this.closeWait ??= this.stop();
    return this.closeWait;
  }

  public async waitForExit(): Promise<void> {
    await bounded(this.exit.promise, this.config.workerExitWaitMs);
  }

  private async stop(): Promise<void> {
    if (this.retiring) return this.waitForExit();
    this.retire();
    if (!this.ready) {
      this.terminate();
      return this.waitForExit();
    }
    this.closeId = ++this.nextId;
    try {
      this.worker.postMessage({ type: 'close', id: this.closeId });
      await bounded(this.exit.promise, this.config.shutdownTimeoutMs);
    } catch {
      this.terminate();
      await this.waitForExit();
      throw unavailable();
    }
    if (!this.acknowledged) throw unavailable();
  }
}

async function bounded<Value>(
  work: Promise<Value>,
  ms: number,
): Promise<Value> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(unavailable()), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

class KeyQueue {
  public session: Session | undefined;
  private readonly calls: Call[] = [];
  private readonly failures: number[] = [];
  private checking = false;
  private stopped = false;

  public constructor(
    private readonly config: Settings,
    public readonly ref: RegisteredDatabase,
    private readonly reserve: () => void,
  ) {}

  public get queued(): number {
    return this.calls.length;
  }

  public requireSpace(): void {
    if (this.stopped) throw shutdownError();
    if (this.queued >= this.config.maxQueuedCalls)
      throw new SqliteStoreError('STORE_BUSY');
  }

  public enqueue(operation: Operation, timeoutMs: number): Promise<unknown> {
    this.requireSpace();
    return new Promise((resolve, reject) => {
      this.calls.push({ operation, timeoutMs, resolve, reject });
      this.pump();
    });
  }

  public async shutdown(): Promise<void> {
    this.stopped = true;
    this.rejectQueued(shutdownError());
    await this.session?.close();
  }

  private rejectQueued(error: SqliteStoreError): void {
    for (const call of this.calls.splice(0)) call.reject(error);
  }

  private pump(): void {
    if (this.stopped || this.checking || this.session?.active) return;
    const call = this.calls[0];
    if (!call) {
      this.session?.idle();
      return;
    }
    if (this.session && !this.session.ready && !this.session.retiring) return;
    this.checking = true;
    void this.dispatch(call)
      .catch((error: unknown): void => {
        if (this.calls[0] !== call) return;
        this.calls.shift();
        const failure = toSqliteStoreError(error, 'STORE_UNAVAILABLE');
        if (failure.reason === 'STORE_MISMATCH')
          void this.session?.close().catch((): undefined => undefined);
        call.reject(failure);
      })
      .finally((): void => {
        this.checking = false;
        this.pump();
      });
  }

  private async dispatch(call: Call): Promise<void> {
    const session = this.session;
    if (session?.retiring) {
      try {
        await session.waitForExit();
      } catch {
        this.rejectQueued(unavailable());
      }
      return;
    }
    const file = await bounded(
      fileIdentity(this.ref),
      this.config.requestTimeoutMs,
    );
    if (this.stopped || session !== this.session || session?.retiring) return;
    checkOwner(this.ref, file, session);
    if (file === undefined && !this.config.soleWriter)
      throw new SqliteStoreError('STORE_WRITE_REFUSED');
    if (!session) {
      this.start();
      return;
    }
    this.calls.shift();
    session.send(call, file);
  }

  private start(): void {
    const cutoff = monotonicNow() - this.config.restartWindowMs;
    while (this.failures.length && (this.failures[0] ?? Infinity) <= cutoff)
      this.failures.shift();
    if (this.failures.length >= this.config.restartLimit) {
      this.rejectQueued(unavailable());
      return;
    }
    this.reserve();
    try {
      let refused = false;
      const session = new Session(
        this.config,
        this.ref,
        (): void => this.pump(),
        (error): void => {
          refused = true;
          this.rejectQueued(error);
        },
        (clean): void => {
          if (this.session !== session) return;
          if (!clean && !refused) this.failures.push(monotonicNow());
          this.session = undefined;
          this.pump();
        },
      );
      this.session = session;
    } catch (error) {
      this.failures.push(monotonicNow());
      throw error;
    }
  }
}

export function createSqliteStoreHost(
  options: SqliteStoreHostOptions,
): SqliteStoreHost {
  const { store, writer, ownership = STORAGE_OWNERSHIP } = options;
  const allowed = evaluateAdmittedWriter(
    store.namespaceId,
    writer,
    options.module,
    ownership,
    options.platform,
  ).allowed;
  const row: StorageOwnershipRow | undefined = ownership.find(
    (candidate) => candidate.id === store.namespaceId,
  );
  const soleWriter =
    allowed &&
    row !== undefined &&
    row.currentWriters.every((principal) => principal === writer) &&
    !row.transitionalWriters?.some((principal) => principal !== writer) &&
    (writer === 'daemon' ||
      !evaluateDaemonStorageWrite(
        store.namespaceId,
        ownership,
        options.platform,
      ).allowed);
  const config = settingsFor(options, soleWriter);
  const methods = new Map(Object.entries(store.methods));
  const queues = new Map<string, KeyQueue>();
  let starts = 0;
  let shutdown: Promise<void> | undefined;

  function reserve(): void {
    let live = 0;
    for (const queue of queues.values()) if (queue.session) live++;
    if (live >= config.maxSessions) throw new SqliteStoreError('STORE_BUSY');
    starts++;
  }

  function request(
    key: string,
    kind: 'info' | 'read' | 'write',
    method?: string,
    args?: unknown,
    writeOptions?: SqliteStoreWriteOptions,
  ): Promise<unknown> {
    const ref = registeredDatabase(host, key);
    if (!allowed) throw new SqliteStoreError('STORE_WRITE_REFUSED');
    let queue = queues.get(key);
    if (!queue) {
      queue = new KeyQueue(config, ref, reserve);
      queues.set(key, queue);
    }
    queue.requireSpace();
    if (kind === 'info')
      return queue.enqueue({ type: 'info' }, config.requestTimeoutMs);
    const entry = method === undefined ? undefined : methods.get(method);
    if (method === undefined || entry?.kind !== kind)
      throw new SqliteStoreError('INVALID_REQUEST');
    try {
      const idempotencyKey = writeOptions?.idempotencyKey;
      if (
        (entry.kind === 'write' &&
          entry.keyed !== (idempotencyKey !== undefined)) ||
        (idempotencyKey !== undefined && !isIdempotencyKey(idempotencyKey))
      ) {
        throw new SqliteStoreError('INVALID_REQUEST', undefined, {
          step: 'idempotency_key',
        });
      }
      const snapshot = copyTransportResult(args);
      if (shutdown) throw shutdownError();
      return queue.enqueue(
        {
          type: 'call',
          kind,
          method,
          args: snapshot,
          ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        },
        entry.timeoutMs ?? config.requestTimeoutMs,
      );
    } catch (error) {
      if (shutdown) throw shutdownError();
      throw toSqliteStoreError(error, 'INVALID_REQUEST');
    }
  }

  function database(key: string): SqliteStoreDatabase {
    return {
      async info(): Promise<SqliteStoreDatabaseInfo> {
        const value = await request(key, 'info');
        if (!isSqliteStoreDatabaseInfo(value)) throw unavailable();
        return value;
      },
      async read(method, args): Promise<unknown> {
        return request(key, 'read', method, args);
      },
      async write(method, args, writeOptions): Promise<SqliteStoreWriteResult> {
        const value = await request(key, 'write', method, args, writeOptions);
        if (!isSqliteStoreWriteResult(value))
          throw new SqliteStoreError('STORE_OUTCOME_UNKNOWN');
        return value;
      },
    };
  }

  async function stats(): Promise<SqliteStoreStats> {
    if (shutdown) throw shutdownError();
    let activeCalls = 0;
    let queuedCalls = 0;
    const samples: Promise<Diagnostics>[] = [];
    const folders = new Map<string, number>();
    for (const queue of queues.values()) {
      queuedCalls += queue.queued;
      const session = queue.session;
      if (!session) continue;
      if (session.active) activeCalls++;
      samples.push(
        session.stats().then((sample): Diagnostics => {
          const folder = dirname(queue.ref.exactIdentity);
          folders.set(
            folder,
            Math.max(folders.get(folder) ?? 0, sample.copyFolders),
          );
          return sample;
        }),
      );
    }
    const reports = await Promise.all(samples);
    const checkpointIncomplete = reports.reduce(
      (sum, report) => sum + report.checkpointIncomplete,
      0,
    );
    let copyFolders = 0;
    for (const count of folders.values()) copyFolders += count;
    return { activeCalls, queuedCalls, checkpointIncomplete, copyFolders };
  }

  async function stop(): Promise<void> {
    const results = await Promise.allSettled(
      Array.from(queues.values(), (queue) => queue.shutdown()),
    );
    if (results.some((result) => result.status === 'rejected'))
      throw unavailable();
  }

  const host: SqliteStoreHost = Object.freeze({
    storeId: config.data.storeId,
    dataRoot: config.data.dataRoot,
    database,
    stats,
    workersStarted: (): number => starts,
    isShutdown: (): boolean => shutdown !== undefined,
    shutdown: (): Promise<void> => (shutdown ??= stop()),
  });
  return host;
}
