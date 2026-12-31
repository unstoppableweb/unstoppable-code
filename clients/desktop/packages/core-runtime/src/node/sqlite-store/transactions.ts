import type { DatabaseSync } from 'node:sqlite';
import {
  copyTransportResult,
  requireSynchronousResult,
} from './callback-result';
import {
  requireLiveTransaction,
  runInSqliteStoreScope,
} from './callback-scope';
import type {
  SqliteStoreDefinition,
  SqliteStoreMethod,
  SqliteStorePreparedCall,
} from './definition';
import { SqliteStoreError, toSqliteStoreError } from './errors';
import {
  encodeReceiptResult,
  isIdempotencyKey,
  readReceipt,
  replayReceipt,
  writeReceipt,
} from './receipts';
import { createStatementCache } from './statement-cache';
import { requireIdleStoreWorker, runStoreTransaction } from './transaction';

export { applySqliteStoreMigration } from './migrations';

function requireMethod<Kind extends SqliteStoreMethod['kind']>(
  definition: SqliteStoreDefinition,
  methodName: string,
  kind: Kind,
): Extract<SqliteStoreMethod, { kind: Kind }> {
  function matches(
    method: SqliteStoreMethod,
  ): method is Extract<SqliteStoreMethod, { kind: Kind }> {
    return method.kind === kind;
  }
  if (!Object.prototype.hasOwnProperty.call(definition.methods, methodName)) {
    throw new SqliteStoreError('INVALID_REQUEST', undefined, {
      step: 'method',
    });
  }
  const method = definition.methods[methodName];
  if (method === undefined || !matches(method)) {
    throw new SqliteStoreError('INVALID_REQUEST', undefined, {
      step: 'method_kind',
    });
  }
  return method;
}

function prepareCall(
  method: SqliteStoreMethod,
  args: unknown,
): SqliteStorePreparedCall {
  try {
    return method.prepare(args);
  } catch {
    throw new SqliteStoreError('INVALID_REQUEST', undefined, {
      step: 'arguments',
    });
  }
}

function requireRequestDigest(
  call: SqliteStorePreparedCall,
  methodName: string,
): string {
  try {
    const digest = call.requestDigest?.(methodName);
    if (typeof digest === 'string') return digest;
  } catch {
    throw new SqliteStoreError('INVALID_REQUEST', undefined, {
      step: 'arguments',
    });
  }
  throw new SqliteStoreError('INVALID_REQUEST', undefined, {
    step: 'arguments',
  });
}

export function executeSqliteStoreRead(
  db: DatabaseSync,
  definition: SqliteStoreDefinition,
  methodName: string,
  args: unknown,
  options: {
    readonly now: () => Date;
    readonly readOnly: boolean;
    readonly newerSchema?: boolean;
  },
): unknown {
  requireIdleStoreWorker(db);
  const method = requireMethod(definition, methodName, 'read');
  const call = prepareCall(method, args);
  try {
    const result = runInSqliteStoreScope(
      db,
      'read',
      ({ sql }) =>
        call.run({ sql, now: options.now, readOnly: options.readOnly }),
      options.newerSchema,
    );
    requireSynchronousResult(result, 'result_clone');
    return copyTransportResult(result);
  } catch (error) {
    throw toSqliteStoreError(error, 'INTERNAL');
  }
}

interface SqliteStoreCommittedWrite {
  readonly status: 'committed';
  readonly result: unknown;
  readonly replayed: boolean;
}

export function executeSqliteStoreWrite(
  db: DatabaseSync,
  definition: SqliteStoreDefinition,
  methodName: string,
  args: unknown,
  options: { readonly now: () => Date; readonly idempotencyKey?: string },
): SqliteStoreCommittedWrite {
  requireIdleStoreWorker(db);
  const method = requireMethod(definition, methodName, 'write');
  const key = options.idempotencyKey;
  if (
    method.keyed !== (key !== undefined) ||
    (key !== undefined && !isIdempotencyKey(key))
  ) {
    throw new SqliteStoreError('INVALID_REQUEST', undefined, {
      step: 'idempotency_key',
    });
  }
  const call = prepareCall(method, args);
  const keyed =
    key === undefined
      ? undefined
      : { key, digest: requireRequestDigest(call, methodName) };
  return runStoreTransaction<SqliteStoreCommittedWrite>(db, (captureLimit) => {
    const sql = createStatementCache(db);
    if (keyed !== undefined) {
      const receipt = readReceipt(sql, keyed.key);
      if (receipt !== undefined) {
        const result = replayReceipt(receipt, methodName, keyed.digest);
        return {
          value: { status: 'committed', result, replayed: true },
          commit: false,
        };
      }
    }
    // A full write keeps the new page limit on commit and restores the prior limit on rollback.
    captureLimit();
    const result = runInSqliteStoreScope(db, 'write', (scoped) =>
      call.run({ sql: scoped.sql, now: options.now, readOnly: false }),
    );
    requireSynchronousResult(
      result,
      keyed === undefined ? 'result_clone' : 'receipt_result',
    );
    if (keyed === undefined) {
      return {
        value: {
          status: 'committed',
          result: copyTransportResult(result),
          replayed: false,
        },
        commit: true,
      };
    }
    const checked = encodeReceiptResult(result);
    requireLiveTransaction(db);
    writeReceipt(
      sql,
      keyed.key,
      { method: methodName, digest: keyed.digest, resultJson: checked.json },
      options.now().getTime(),
    );
    return {
      value: { status: 'committed', result: checked.result, replayed: false },
      commit: true,
    };
  });
}
