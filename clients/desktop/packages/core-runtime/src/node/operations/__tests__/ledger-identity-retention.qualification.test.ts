import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type * as NodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CoreOperationLedgerSettleDispatchResultSchema,
  IN_PROCESS_LEASE_TERMS,
  IN_PROCESS_WORKER_TARGET,
  type OperationRestart,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import type { NamespaceBackupRecord } from '../../../storage/backup-record';
import {
  CORE_HELPER_DAEMON_RUN_KIND,
  CORE_HELPER_RUN_KINDS,
  WORKER_AGENT_HELPER_DAEMON_RUN_KIND,
} from '../../agent/helpers/core-helper-runs';
import { CatalogMutationRuns } from '../../catalog/mutation-runs';
import { createCoreOperationHandlers, OperationService } from '..';
import {
  OPERATION_LEDGER_COMPACTION_BATCH_SIZE,
  OPERATION_LEDGER_COMPACTION_INTERVAL,
  OperationLedger,
  type OperationAcceptRequest,
  type OperationLedgerRetentionResult,
} from '../ledger';
import {
  backupOperationLedger,
  restoreOperationLedgerBackup,
  returnOperationLedger,
} from '../ledger/backup';
import { OperationLedgerRefusedError } from '../ledger/errors';
import type { OperationLedgerDiagnostic } from '../ledger/ledger';

const DAY = 24 * 60 * 60 * 1_000;
const DIGEST = `sha256:${'0'.repeat(64)}`;
const REFERENCE = /^ERR-[0-9A-HJKMNP-TV-Z]{8}$/;
const FAILURE = {
  kind: 'unavailable' as const,
  message: 'The catalog change failed.',
  retry: { kind: 'never' as const },
};
const FAILED = { status: 'failed' as const, error: FAILURE };
const DONE = { status: 'completed' as const, outcome: { title: 'done' } };
const context: CanopyHandlerContext = {
  requestId: 'r',
  caller: {
    principalId: 'p',
    clientInstanceId: 'c',
    authorityId: 'a',
    interfaceKind: 'desktop',
    grants: [],
  },
  metadata: {},
  signal: new AbortController().signal,
};
const keyed = {
  caller: 'local-user',
  idempotencyKey: 'run-1',
  fingerprint: 'params-a',
};
const own = { ...keyed, attemptToken: 'attempt-a' };

let dir: string;
let dbPath: string;
let now: number;
let ledger: OperationLedger;
let retention: OperationLedgerRetentionResult[];
let diagnostics: OperationLedgerDiagnostic[];

const open = (keepSchema = false): OperationLedger =>
  OperationLedger.open(dbPath, {
    clock: () => now,
    retryWindowMs: DAY,
    identityRetentionMs: 3 * DAY,
    keepSchema,
    onIdentityRetention: (result): void => void retention.push(result),
    onDiagnostic: (diagnostic): void => void diagnostics.push(diagnostic),
  });

function edit(path: string, ...statements: string[]): void {
  const db = new DatabaseSync(path);
  try {
    for (const statement of statements) db.exec(statement);
  } finally {
    db.close();
  }
}

function reopenAfter(statements: string[], keepSchema = false): void {
  ledger.close();
  edit(dbPath, ...statements);
  ledger = open(keepSchema);
}

const DROP_REFERENCES = 'ALTER TABLE operations DROP COLUMN error_reference_id';
const DROP_TOKENS = 'ALTER TABLE operations DROP COLUMN attempt_token';

const addedColumns = (): string[] =>
  ledger.connection
    .prepare('PRAGMA table_info(operations)')
    .all()
    .map((row) => String(row.name))
    .filter((name) => /^(attempt_token|error_reference_id)$/.test(name));

const service = (): OperationService =>
  new OperationService({ openLedger: (): OperationLedger => ledger });

function accepted(overrides: Partial<OperationAcceptRequest> = {}): string {
  const result = ledger.accept({
    kind: 'core.helper.run',
    status: 'running',
    origin: { kind: 'client', sourceId: 'desktop-window-1' },
    owner: { kind: 'principal', id: 'local-user' },
    scope: { workspaceId: 'alpha', worktreeId: 'main' },
    ...overrides,
  });
  if (result.status !== 'accepted') throw new Error('Expected a new operation');
  return result.operation.operationId;
}

function dispatch(
  root: string,
  helperRunId: string,
  kind: string,
): { child: string; delegationId: string } {
  ledger.registerTarget(IN_PROCESS_WORKER_TARGET);
  const { targetId, leaseId } = ledger.acquireLease(
    IN_PROCESS_WORKER_TARGET.targetId,
    IN_PROCESS_LEASE_TERMS,
  );
  const delegationId = randomUUID();
  const { result } = ledger.acceptDispatch(
    {
      kind,
      status: 'queued',
      receipt: {
        caller: `core.delegation:${root}`,
        idempotencyKey: helperRunId,
        fingerprint: DIGEST,
      },
      origin: { kind: 'delegation', sourceId: root },
      owner: { kind: 'principal', id: 'local-user' },
      scope: { workspaceId: 'alpha', worktreeId: 'main' },
      parentOperationId: root,
      runtimeDelegationId: delegationId,
    },
    {
      delegationId,
      targetId,
      leaseId,
      operation: {
        name: 'worker.agent.helper.run',
        version: 1,
        idempotency: 'keyed',
      },
      idempotencyKey: helperRunId,
      executorKey: delegationId,
      activation: { delivery: 'inline-parameters', digest: DIGEST },
      secrets: [],
    },
  );
  return { child: result.operation.operationId, delegationId };
}

interface HelperTree {
  root: string;
  child: string;
  delegationId: string;
  helperRunId: string;
}

function helperTree(
  options: {
    keyedRoot?: boolean;
    child?: 'settled' | 'running' | 'unreachable';
    daemon?: boolean;
  } = {},
): HelperTree {
  const root = accepted({
    ...(options.daemon && { kind: CORE_HELPER_DAEMON_RUN_KIND }),
    ...(options.keyedRoot && {
      receipt: { ...keyed, idempotencyKey: randomUUID() },
    }),
  });
  const helperRunId = randomUUID();
  const { child, delegationId } = dispatch(
    root,
    helperRunId,
    options.daemon
      ? WORKER_AGENT_HELPER_DAEMON_RUN_KIND
      : 'worker.agent.helper.run',
  );
  ledger.markDispatched(delegationId);
  if (options.child === 'unreachable') {
    ledger.finish(child, DONE);
    ledger.markDelegation(delegationId, 'unreachable');
  } else if (options.child !== 'running')
    ledger.settleDispatch(delegationId, { ...DONE, resolution: 'reply' });
  ledger.finish(root, DONE);
  return { root, child, delegationId, helperRunId };
}

const exists = (...ids: string[]): boolean[] =>
  ids.map((id) => ledger.get(id) !== null);

function age(days: number): void {
  now += days * DAY;
  ledger.compact();
}

function ageAndPrune(days = 4): void {
  age(days);
  ledger.compact({ pruneIdentities: true });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'operation-ledger-retention-'));
  dbPath = join(dir, 'operations', 'operation-ledger.sqlite');
  now = Date.parse('2026-11-08T10:00:00.000Z');
  retention = [];
  diagnostics = [];
  ledger = open();
});
afterEach(() => {
  ledger.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('old helper runs in the operation ledger', () => {
  it('deletes finished ones from either host, answers them as gone, never runs them again, and still lists the kept ones', async () => {
    const gone = [helperTree(), helperTree({ daemon: true })];
    const kept = [
      helperTree({ keyedRoot: true }),
      helperTree({ daemon: true, keyedRoot: true }),
      helperTree({ daemon: true, child: 'unreachable' }),
    ];
    const resumableFrom = ledger.eventsResumableFrom();
    ageAndPrune();
    expect(retention).toEqual([{ status: 'pruned', operations: 4 }]);
    expect(ledger.eventsResumableFrom()).toBeGreaterThanOrEqual(resumableFrom);
    const events = JSON.stringify(ledger.eventsAfter(0));
    const { queries } = createCoreOperationHandlers(service());
    for (const { root, child, delegationId, helperRunId } of gone) {
      expect(exists(root, child)).toEqual([false, false]);
      expect(ledger.getDelegation(delegationId)).toBeNull();
      expect(events).not.toContain(root);
      expect(events).not.toContain(child);
      await expect(
        queries['core.operation.get']({ operationId: root }, context),
      ).rejects.toBeInstanceOf(CanopyOperationError);
      await expect(
        Promise.resolve().then(() =>
          dispatch(root, helperRunId, 'worker.agent.helper.run'),
        ),
      ).rejects.toMatchObject({ refusal: 'unknown-parent' });
    }
    const page = await queries['core.operation.list'](
      { kinds: [...CORE_HELPER_RUN_KINDS] },
      context,
    );
    expect(page.items.map((item) => item.operationId).sort()).toEqual(
      kept.map((tree) => tree.root).sort(),
    );
    expect(
      ledger.list({ kinds: ['worker.agent.helper.run'], limit: 10 }).items,
    ).toHaveLength(1);
  });

  it.each([
    ['inside the horizon', {}, 2],
    ['whose keyed start a caller could still replay', { keyedRoot: true }, 4],
    ['whose worker was never heard from', { child: 'unreachable' }, 4],
    ['with a child still running', { child: 'running' }, 4],
  ] as const)('keeps a run %s', (_name, options, days) => {
    const tree = helperTree(options);
    ageAndPrune(days);
    expect(exists(tree.root, tree.child)).toEqual([true, true]);
    expect(ledger.getDelegation(tree.delegationId)).not.toBeNull();
  });

  it('counts the horizon from the last child to finish', () => {
    const tree = helperTree({ child: 'running' });
    now += 2 * DAY;
    ledger.settleDispatch(tree.delegationId, { ...DONE, resolution: 'reply' });
    ageAndPrune(2);
    expect(exists(tree.root, tree.child)).toEqual([true, true]);
  });

  it.each([
    ['a hook chat start', 'core.initiatedWork.hookChat', DONE],
    [
      'a cancelled queued hook chat',
      'core.initiatedWork.queuedHookChat',
      { status: 'cancelled' },
    ],
    [
      'a cancelled queued hook pipeline',
      'core.initiatedWork.queuedHookPipeline',
      { status: 'cancelled' },
    ],
  ] as const)('never forgets %s, so it cannot start again', (_n, kind, end) => {
    const receipt = { ...keyed, caller: 'core.initiatedWork.hookQueue' };
    const claim = accepted({ kind, status: 'queued', receipt });
    ledger.finish(claim, end);
    ageAndPrune();
    expect(exists(claim)).toEqual([true]);
    expect(ledger.lookupReceipt(kind, receipt).status).toBe('replay-expired');
  });

  it('deletes one batch per compaction interval while in use, and nothing at open', () => {
    const roots = Array.from(
      { length: OPERATION_LEDGER_COMPACTION_BATCH_SIZE + 1 },
      () => helperTree().root,
    );
    now += 4 * DAY;
    reopenAfter([]);
    ledger.compact();
    ledger.compact();
    expect(exists(...roots)).not.toContain(false);
    for (let i = 0; i < OPERATION_LEDGER_COMPACTION_INTERVAL; i += 1)
      accepted({ kind: 'core.pipeline.run', status: 'queued' });
    expect(exists(...roots).filter(Boolean)).toHaveLength(1);
  });

  it('still deletes when the interval ends inside a dispatch', () => {
    const old = helperTree();
    age(4);
    ledger.compact();
    accepted({ kind: 'core.pipeline.run', status: 'queued' });
    for (let i = 0; i < OPERATION_LEDGER_COMPACTION_INTERVAL; i += 1)
      helperTree();
    expect(exists(old.root, old.child)).toEqual([false, false]);
  });

  it('indexes a ledger that predates retention before deleting from it, without slowing the open', () => {
    const lookup = (): string =>
      JSON.stringify(
        ledger.connection
          .prepare(
            'EXPLAIN QUERY PLAN SELECT operation_id FROM operations WHERE root_operation_id = ?',
          )
          .all('root'),
      );
    expect(lookup()).toContain('operations_by_root');
    const { root } = helperTree();
    reopenAfter([
      'DROP INDEX operations_by_root',
      'DROP INDEX operations_roots_by_kind',
    ]);
    expect(lookup()).not.toContain('operations_by_root');
    ageAndPrune();
    expect(lookup()).toContain('operations_by_root');
    expect(retention.map((result) => result.status)).toEqual(['indexed']);
    expect(exists(root)).toEqual([true]);
    ledger.compact({ pruneIdentities: true });
    expect(exists(root)).toEqual([false]);
  });
});

describe('the support reference of a failed operation', () => {
  const lost = (): OperationRestart => ({
    class: 'lost',
    disposition: 'lost',
    reconciledAt: new Date(now).toISOString(),
  });
  const stored = (operationId: string): Record<string, unknown> | undefined =>
    ledger.connection
      .prepare(
        'SELECT error_json, error_reference_id FROM operations WHERE operation_id = ?',
      )
      .get(operationId);

  it.each([
    [
      'finishes as failed',
      (id: string): unknown =>
        ledger.finish(id, {
          ...FAILED,
          error: { ...FAILURE, referenceId: 'ERR-AAAAAAAA' },
        }),
    ],
    [
      'fails through the operation service',
      (id: string): unknown => service().finishFailed(id, FAILURE),
    ],
    [
      'is lost to a restart',
      (id: string): unknown =>
        ledger.reconcile(id, { ...FAILED, restart: lost() }),
    ],
  ])(
    'is made once, returned to the writer and kept out of what clients read when one %s',
    async (_name, fail) => {
      const operationId = accepted();
      const written = await fail(operationId);
      const reference = ledger.errorReferenceOf(operationId);
      expect(reference).toMatch(REFERENCE);
      expect(reference).not.toBe('ERR-AAAAAAAA');
      expect(written).toMatchObject({
        operation: { status: 'failed' },
        errorReference: reference,
      });
      expect(JSON.parse(String(stored(operationId)?.error_json))).toEqual(
        FAILURE,
      );
      const { queries } = createCoreOperationHandlers(service());
      const visible = JSON.stringify([
        ledger.get(operationId),
        ledger.eventsAfter(0),
        await queries['core.operation.get']({ operationId }, context),
        await queries['core.operation.list']({}, context),
      ]);
      expect(visible).toContain(FAILURE.message);
      expect(visible).not.toContain('ERR-');
    },
  );

  it('stays in the ledger when a worker reports the failure', async () => {
    const tree = helperTree({ child: 'running' });
    const settled = await service().settleDispatch(tree.delegationId, {
      ...FAILED,
      resolution: 'reply',
    });
    expect(settled.change.operation.status).toBe('failed');
    expect(
      CoreOperationLedgerSettleDispatchResultSchema.safeParse(settled).success,
    ).toBe(true);
    expect(ledger.errorReferenceOf(tree.child)).toMatch(REFERENCE);
  });

  it('keeps a valid supplied one, replaces an invalid one, and reads a damaged one as none, without logging either', () => {
    const [kept, refused] = [accepted(), accepted()];
    ledger.finish(kept, FAILED, { errorReference: 'ERR-0123ABCD' });
    expect(ledger.errorReferenceOf(kept)).toBe('ERR-0123ABCD');
    const change = ledger.finish(refused, FAILED, {
      errorReference: 'req-1234',
    });
    expect(change.errorReference).toMatch(REFERENCE);
    expect(ledger.errorReferenceOf(refused)).toBe(change.errorReference);
    ledger.connection
      .prepare(
        'UPDATE operations SET error_reference_id = ? WHERE operation_id = ?',
      )
      .run('garbage-reference', kept);
    expect(ledger.errorReferenceOf(kept)).toBeUndefined();
    expect(ledger.get(kept)?.error).toEqual(FAILURE);
    expect(diagnostics).toEqual([
      { code: 'operation.errorReference.refused', operationId: refused },
      { code: 'operation.errorReference.malformed', operationId: kept },
    ]);
  });

  it('is never rewritten, and neither is the failure', () => {
    const operationId = accepted();
    ledger.finish(operationId, FAILED);
    const before = stored(operationId);
    const again = ledger.finish(operationId, {
      status: 'failed',
      error: { ...FAILURE, message: 'Another failure.' },
    });
    expect(again.event).toBeNull();
    expect(again.errorReference).toBeUndefined();
    for (const rewrite of [
      (): unknown => ledger.finish(operationId, DONE),
      (): unknown =>
        ledger.reconcile(operationId, { ...FAILED, restart: lost() }),
      (): unknown => ledger.transition(operationId, 'running'),
    ])
      expect(rewrite).toThrow(OperationLedgerRefusedError);
    age(4);
    expect(stored(operationId)).toEqual(before);
  });

  it.each([
    ['fails', 'running'],
    ['commits and then throws', 'failed'],
  ])(
    'is the same in the reply, a retry and a retry after restart when the first write of a catalog failure %s',
    async (_name, statusAfterReply) => {
      const operations = service();
      const finishFailed = operations.finishFailed.bind(operations);
      jest
        .spyOn(operations, 'finishFailed')
        .mockImplementationOnce(async (...args) => {
          if (statusAfterReply === 'failed') await finishFailed(...args);
          throw new Error('The ledger is busy.');
        });
      const request = {
        kind: 'core.catalog.source.delete' as const,
        context,
        params: { _meta: { idempotencyKey: randomUUID() } },
        codes: [],
        keyReused: (): CanopyOperationError =>
          new CanopyOperationError({ ...FAILURE, kind: 'invalid_argument' }),
        decode: (): null => null,
        effect: (): Promise<never> =>
          Promise.reject(new CanopyOperationError(FAILURE)),
      };
      const replyFrom = (runs: CatalogMutationRuns): Promise<unknown> =>
        runs.run(request).then(
          () => 'succeeded',
          (error: unknown) =>
            error instanceof CanopyOperationError ? error.payload : error,
        );
      const runs = new CatalogMutationRuns({ operations });
      const reply = await replyFrom(runs);
      const referenceId: unknown = expect.stringMatching(REFERENCE);
      expect(reply).toEqual({ ...FAILURE, referenceId });
      const [operation] = ledger.list({
        kinds: [request.kind],
        limit: 1,
      }).items;
      expect(operation?.status).toBe(statusAfterReply);
      expect(await replyFrom(runs)).toEqual(reply);
      expect(reply).toMatchObject({
        referenceId: ledger.errorReferenceOf(String(operation?.operationId)),
      });
      const restarted = new CatalogMutationRuns({ operations: service() });
      expect(await replyFrom(restarted)).toEqual(reply);
    },
  );
});

describe('an operation ledger across versions, retries and backups', () => {
  const files = {
    isOutsideCheckouts: (): boolean => true,
    syncDirectory: (): Promise<'flushed'> => Promise.resolve('flushed'),
  };
  const backup = (
    name: string,
    flushRequiresWriteHandle?: boolean,
  ): Promise<NamespaceBackupRecord> =>
    backupOperationLedger(ledger, {
      ...files,
      dataRoot: dir,
      backupPath: `backups/operation-ledger/${name}.sqlite`,
      clock: () => now,
      flushRequiresWriteHandle,
    });
  function restore(record: NamespaceBackupRecord): void {
    ledger.close();
    restoreOperationLedgerBackup(record, {
      ...files,
      dataRoot: dir,
      databasePath: dbPath,
    });
    ledger = open();
  }
  const lookup = (receipt: typeof keyed): unknown =>
    ledger.lookupReceipt('core.helper.run', receipt);

  it('calls an unfinished keyed start its own only for the attempt that made it', () => {
    const operationId = accepted({ receipt: own });
    reopenAfter([]);
    expect(lookup(own)).toMatchObject({
      status: 'in-progress',
      ownAttempt: true,
      operation: { operationId },
    });
    for (const receipt of [{ ...own, attemptToken: 'attempt-b' }, keyed])
      expect(lookup(receipt)).toMatchObject({
        status: 'in-progress',
        ownAttempt: false,
      });
  });

  it('upgrades a ledger from before attempts and references in place, once, keeping its rows', () => {
    const running = accepted({ receipt: keyed });
    const before = ledger.get(running);
    reopenAfter([DROP_REFERENCES, DROP_TOKENS]);
    reopenAfter([]);
    expect(addedColumns().sort()).toEqual([
      'attempt_token',
      'error_reference_id',
    ]);
    expect(
      ledger.connection
        .prepare(
          `SELECT value FROM operation_meta WHERE key = 'schema_version'`,
        )
        .get()?.value,
    ).toBe('3');
    expect(ledger.get(running)).toEqual(before);
    expect(lookup(own)).toMatchObject({
      status: 'in-progress',
      ownAttempt: false,
    });
  });

  it('works on an older ledger it may not upgrade yet, and stores references once it may', () => {
    reopenAfter([DROP_REFERENCES], true);
    const early = accepted();
    expect(ledger.finish(early, FAILED).errorReference).toMatch(REFERENCE);
    expect(ledger.errorReferenceOf(early)).toBeUndefined();
    expect(ledger.get(early)?.error).toEqual(FAILURE);
    expect(addedColumns()).toEqual(['attempt_token']);
    ledger.migrateSchema();
    const late = accepted();
    const { errorReference } = ledger.finish(late, FAILED);
    expect(ledger.errorReferenceOf(late)).toBe(errorReference);
  });

  it('restores exactly what a backup held, attempt included', async () => {
    const kept = accepted({ receipt: own });
    const before = ledger.get(kept);
    const record = await backup('current');
    const later = accepted();
    restore(record);
    expect(ledger.get(kept)).toEqual(before);
    expect(exists(later)).toEqual([false]);
    expect(lookup(own)).toMatchObject({ ownAttempt: true });
  });

  it.each([
    ['attempts', DROP_TOKENS],
    ['references', DROP_REFERENCES],
  ])('restores a backup from before %s, rows intact', async (_name, drop) => {
    const running = accepted({ receipt: keyed });
    const failed = accepted();
    ledger.finish(failed, FAILED);
    const before = [ledger.get(running), ledger.get(failed)];
    const record = await backup('older');
    const copy = join(dir, ...record.backupPath.split('/'));
    edit(copy, drop);
    const digest = createHash('sha256')
      .update(readFileSync(copy))
      .digest('hex');
    restore({ ...record, verifiedBy: { algorithm: 'sha256', digest } });
    expect([ledger.get(running), ledger.get(failed)]).toEqual(before);
    expect(lookup(own)).toMatchObject({ ownAttempt: false });
  });

  it('hands an unchanged older ledger back to its previous owner', async () => {
    accepted();
    reopenAfter([DROP_REFERENCES], true);
    const record = await backup('unchanged');
    ledger.close();
    await expect(
      returnOperationLedger(record, {
        ...files,
        owner: 'legacy',
        dataRoot: dir,
        databasePath: dbPath,
      }),
    ).resolves.toBeUndefined();
    ledger = open();
  });

  it('flushes a backup through a writable handle only on hosts that need one, as Windows does', async () => {
    const opened = jest.spyOn(
      jest.requireActual<typeof NodeFs>('node:fs'),
      'openSync',
    );
    const flags = (name: string): unknown[] =>
      opened.mock.calls
        .filter(([path]) => String(path).endsWith(`${name}.sqlite`))
        .map(([, flag]) => flag);
    try {
      await backup('posix');
      await backup('windows', true);
      expect(flags('posix')).not.toContain('r+');
      expect(flags('windows')).toContain('r+');
    } finally {
      opened.mockRestore();
    }
  });
});
