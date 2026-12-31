import type { BigIntStats } from 'node:fs';
import { basename, dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isMainThread, type MessagePort } from 'node:worker_threads';
import { isRefusedPromise } from './callback-result';
import {
  openSqliteStoreConnection,
  type SqliteStoreConnection,
  type SqliteStoreOpenOptions,
} from './connection';
import {
  isOwnershipUncertain,
  isStoreConnectionUnavailable,
} from './connection-state';
import type { SqliteStoreDefinition } from './definition';
import {
  SqliteStoreError,
  ownSqlitePrimaryCode,
  toPortableSqliteStoreError,
} from './errors';
import { exactPathIdentity, foldedPathIdentity } from './path-identity';
import {
  listKeptCopies,
  SQLITE_STORE_RECOVERY_FOLDER_PREFIX,
} from './private-image-copy';
import {
  type CheckedRoot,
  checkStoreRoot,
  resolveExistingCheckedChain,
  type VerifyDarwinDirectoryAcl,
} from './store-root';
import {
  executeSqliteStoreRead,
  executeSqliteStoreWrite,
} from './transactions';
import {
  callTimeout,
  isSqliteStoreWorkerControl,
  isSqliteStoreWorkerData,
  isSqliteStoreWorkerRequest,
  readRequestId,
  remainingCallMs,
  type SqliteStoreDatabaseInfo,
  type SqliteStoreDatabaseRef,
  type SqliteStoreDatabaseRequest,
  type SqliteStoreStats,
  type SqliteStoreWorkerControl,
  type SqliteStoreWorkerData,
  type SqliteStoreWorkerMessage,
} from './worker-contract';

const RECEIPT_PRUNE_BATCH = 500;
const RECEIPT_PRUNE_INTERVAL_MS = 60 * 60_000;

export interface SqliteStoreWorkerPorts {
  readonly now?: () => Date;
  readonly copyMainFile?: SqliteStoreOpenOptions['copyMainFile'];
  readonly verifyDarwinDirectoryAcl?: VerifyDarwinDirectoryAcl;
  readonly verifyDarwinFileAcl?: SqliteStoreOpenOptions['verifyDarwinFileAcl'];
}

interface OpenDatabase {
  readonly ref: SqliteStoreDatabaseRef;
  readonly connection: SqliteStoreConnection;
  idleTimer?: ReturnType<typeof setTimeout>;
  pruneTimer?: ReturnType<typeof setTimeout>;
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
  readonly claim: FileClaim;
}

interface ImageWaiter extends GrantWaiter<() => void> {
  readonly id: number;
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
    // Grant answers and retirement must reach the active call while it awaits.
    if (isSqliteStoreWorkerControl(message)) {
      this.receiveControl(message);
      return;
    }
    const id = readRequestId(message);
    // An id not above the mark is pending or answered, so it gets no reply.
    if (id === undefined || id <= this.mark) return;
    this.mark = id;
    if (this.closed) {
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
        this.closeAll(id);
        return;
      case 'stats':
        void this.reportStats(id);
        return;
      case 'call':
      case 'info': {
        const call = { request: message, retired: false };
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
        call.retired = true;
        this.rejectWaiters(id, callTimeout());
        return;
      }
      case 'image_grant': {
        if (this.imageHolder === id) return;
        const waiter = this.imageWaiter;
        if (waiter?.id !== id || !this.grantIsLive(id)) {
          this.post({ type: 'image_grant_released', id });
          if (waiter?.id === id) waiter.reject(callTimeout());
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
        this.identityWaiters.delete(id);
        if (!this.grantIsLive(id)) {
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
    if (this.imageWaiter?.id === id) this.imageWaiter.reject(error);
  }

  private grantIsLive(id: number): boolean {
    const call = this.active;
    return (
      call?.request.id === id &&
      !this.closed &&
      !call.retired &&
      remainingCallMs(call.request.deadline) > 0
    );
  }

  private requireLive(call: Call): void {
    if (this.closed) throw shutdown();
    if (call.retired || remainingCallMs(call.request.deadline) <= 0)
      throw callTimeout();
  }

  private async takeIdentityGrant(
    call: Call,
    file: string,
    observed: BigIntStats,
  ): Promise<void> {
    this.requireLive(call);
    const { database: ref, id } = call.request;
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
    await this.waitForGrant<void>(call, (waiter): void => {
      const claim = { key: ref.key, path: file, identity };
      this.identityWaiters.set(id, { ...waiter, claim });
      this.post({ type: 'identity_grant_request', id, ...claim });
    });
    this.registrations.set(ref.key, ref);
    this.requireLive(call);
  }

  private async takeImageGrant(call: Call): Promise<() => void> {
    this.requireLive(call);
    const { id } = call.request;
    try {
      return await this.waitForGrant<() => void>(call, (waiter): void => {
        this.imageWaiter = { ...waiter, id };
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
        if (remaining <= 0) reject(callTimeout());
        else expiry = setTimeout(checkExpiry, Math.ceil(remaining));
      };
      checkExpiry();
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

  private refuse(id: number, error: unknown, opened?: true): void {
    this.post({
      type: 'result',
      id,
      ok: false,
      error: toPortableSqliteStoreError(error, 'INTERNAL'),
      ...(opened ? { opened } : {}),
    });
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
        copyFolders: await this.countCopyFolders(),
        checkpointIncomplete: this.checkpointIncomplete,
        activeCalls,
        queuedCalls,
      };
      if (this.closed) throw shutdown();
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
      database = await this.open(call);
      this.requireLive(call);
      this.answer(
        request.id,
        await this.run(database.connection, call),
        true,
        request.type === 'call' && request.kind === 'write',
      );
    } catch (error) {
      failure = error;
      this.refuse(request.id, error, database === undefined ? undefined : true);
    } finally {
      if (database !== undefined) {
        const { connection } = database;
        // A protected handle refuses every read after one failed trust check.
        const retired = connection.readOnly
          ? failure instanceof SqliteStoreError &&
            failure.reason === 'STORE_UNAVAILABLE'
          : isStoreConnectionUnavailable(connection.db);
        if (retired) await this.closeDatabase(database);
      }
      this.active = undefined;
      this.pending.delete(request.id);
    }
  }

  private async run(
    connection: SqliteStoreConnection,
    call: Call,
  ): Promise<unknown> {
    const { request } = call;
    if (request.type === 'info') {
      const { schemaVersion, readOnly } = connection;
      const info: SqliteStoreDatabaseInfo = readOnly
        ? { schemaVersion, readOnly: true, readOnlyReason: 'newer_schema' }
        : { schemaVersion, readOnly: false };
      return info;
    }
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
      return executeSqliteStoreRead(
        connection.db,
        this.definition,
        request.method,
        request.args,
        { now: this.now, readOnly: false },
      );
    }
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

  private async open(call: Call): Promise<OpenDatabase> {
    const { database: ref } = call.request;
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
    if (cached !== undefined) {
      this.touch(cached);
      return cached;
    }

    if (this.databases.size >= this.data.maxOpenDatabases) {
      const oldest = this.databases.values().next().value;
      if (oldest !== undefined) await this.closeDatabase(oldest);
      this.requireLive(call);
    }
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
      now: this.now,
      ...(verifyDarwinFileAcl === undefined ? {} : { verifyDarwinFileAcl }),
      ...(copyMainFile === undefined ? {} : { copyMainFile }),
      folderDatabaseNames: new Set(ref.folderDatabaseNames),
      remainingMs: (): number => remainingCallMs(call.request.deadline),
      requireCallLive: (): void => this.requireLive(call),
      takeImageGrant: (): Promise<() => void> => this.takeImageGrant(call),
      ...(ref.claimFreshFile
        ? { createFor: { root, file: exact, storeId: this.definition.id } }
        : {}),
      takeIdentityGrant: (file, facts): Promise<void> =>
        this.takeIdentityGrant(call, file, facts),
    }).catch((error: unknown): never => {
      // Open kept a protected handle it could not close. Refuse this key.
      if (isOwnershipUncertain(error)) this.quarantined.add(ref.key);
      throw error;
    });
    try {
      // Close can arrive during any awaited part of the connection open.
      this.requireLive(call);
      if (!connection.readOnly) this.checkpoint(connection.db);
    } catch (error) {
      await this.closeConnection(connection, ref.key);
      throw error;
    }
    const database: OpenDatabase = { ref, connection };
    this.touch(database);
    if (!connection.readOnly) this.schedulePrune(database, 0);
    return database;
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
        if (!this.closed && database.idleTimer === timer) {
          await this.closeDatabase(database);
        }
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

  private async closeDatabase(database: OpenDatabase): Promise<void> {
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
    try {
      await connection.close();
    } catch {
      // A failed close leaves ownership uncertain. Refuse this key's opens.
      this.quarantined.add(key);
    }
  }

  private closeAll(id?: number): void {
    if (this.closed) return;
    this.closed = true;
    if (this.active !== undefined)
      this.rejectWaiters(this.active.request.id, shutdown());
    this.enqueue(async (): Promise<void> => {
      for (const database of this.databases.values()) {
        await this.closeDatabase(database);
      }
      if (id !== undefined) {
        if (this.quarantined.size > 0)
          this.refuse(id, new SqliteStoreError('STORE_UNAVAILABLE'));
        else this.post({ type: 'closed', id });
        this.pending.delete(id);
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
    definition === undefined
  ) {
    const failure: SqliteStoreWorkerMessage = {
      type: 'startFailed',
      error: toPortableSqliteStoreError(
        new SqliteStoreError('INVALID_REQUEST'),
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
