import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type * as NodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  IN_PROCESS_LEASE_TERMS,
  IN_PROCESS_WORKER_TARGET,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import { createCoreOperationHandlers, OperationService } from '..';
import {
  OPERATION_LEDGER_COMPACTION_BATCH_SIZE,
  OPERATION_LEDGER_COMPACTION_INTERVAL,
  OPERATION_LEDGER_SCHEMA_VERSION,
  OperationLedger,
  type OperationAcceptRequest,
  type OperationLedgerRetentionResult,
} from '../ledger';
import {
  backupOperationLedger,
  restoreOperationLedgerBackup,
  returnOperationLedger,
} from '../ledger/backup';
import { DatabaseSync } from 'node:sqlite';
import {
  CoreOperationLedgerSettleDispatchResultSchema,
  OperationFailureSchema,
  type OperationRestart,
} from '@canopy/protocol/canopy-core';
import { CatalogMutationRuns } from '../../catalog/mutation-runs';
import {
  CORE_HELPER_DAEMON_RUN_KIND,
  CORE_HELPER_RUN_KINDS,
  WORKER_AGENT_HELPER_DAEMON_RUN_KIND,
} from '../../agent/helpers/core-helper-runs';
import type { OperationLedgerDiagnostic } from '../ledger/ledger';
import { OperationLedgerRefusedError } from '../ledger/errors';
import type { NamespaceBackupRecord } from '../../../storage/backup-record';

const DAY = 24 * 60 * 60 * 1_000;
const RETRY_WINDOW = DAY;
const RETENTION = 3 * DAY;
const DIGEST = `sha256:${'0'.repeat(64)}`;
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

let dir: string;
let now: number;
let ledger: OperationLedger;
let retention: OperationLedgerRetentionResult[];

function base(
  overrides: Partial<OperationAcceptRequest> = {},
): OperationAcceptRequest {
  return {
    kind: 'core.helper.run',
    status: 'running',
    origin: { kind: 'client', sourceId: 'desktop-window-1' },
    owner: { kind: 'principal', id: 'local-user' },
    scope: { workspaceId: 'alpha', worktreeId: 'main' },
    ...overrides,
  };
}

function accepted(request: OperationAcceptRequest): string {
  const result = ledger.accept(request);
  if (result.status !== 'accepted') throw new Error('Expected a new operation');
  return result.operation.operationId;
}

interface HelperTree {
  root: string;
  child: string;
  delegationId: string;
  helperRunId: string;
}

/**
 * A helper run as `core-helper-runs.ts` and `local-worker.ts` record it:
 * Electron main's, or core-daemon's under its own kinds (CAN-9907).
 */
function helperTree(
  options: {
    keyedRoot?: boolean;
    settleChild?: boolean;
    leaveDelegationUnsettled?: boolean;
    daemon?: boolean;
  } = {},
): HelperTree {
  const daemon = options.daemon === true;
  ledger.registerTarget(IN_PROCESS_WORKER_TARGET);
  const lease = ledger.acquireLease(
    IN_PROCESS_WORKER_TARGET.targetId,
    IN_PROCESS_LEASE_TERMS,
  );
  const root = accepted(
    base({
      ...(daemon ? { kind: CORE_HELPER_DAEMON_RUN_KIND } : {}),
      ...(options.keyedRoot === true
        ? {
            receipt: {
              caller: 'local-user',
              idempotencyKey: randomUUID(),
              fingerprint: 'params',
            },
          }
        : {}),
    }),
  );
  const delegationId = randomUUID();
  const helperRunId = randomUUID();
  const { result } = ledger.acceptDispatch(
    {
      kind: daemon
        ? WORKER_AGENT_HELPER_DAEMON_RUN_KIND
        : 'worker.agent.helper.run',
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
      targetId: lease.targetId,
      leaseId: lease.leaseId,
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
  ledger.markDispatched(delegationId);
  if (options.leaveDelegationUnsettled === true) {
    ledger.finish(result.operation.operationId, {
      status: 'completed',
      outcome: { title: 'done' },
    });
    ledger.markDelegation(delegationId, 'unreachable');
  } else if (options.settleChild !== false) {
    ledger.settleDispatch(delegationId, {
      status: 'completed',
      outcome: { title: 'done' },
      resolution: 'reply',
    });
  }
  ledger.finish(root, { status: 'completed', outcome: { title: 'done' } });
  return {
    root,
    child: result.operation.operationId,
    delegationId,
    helperRunId,
  };
}

function exists(operationId: string): boolean {
  return ledger.get(operationId) !== null;
}

/** Past the horizon, outcomes expired, then one retention batch. */
function ageAndPrune(days = 4): void {
  now += days * DAY;
  ledger.compact();
  ledger.compact({ pruneIdentities: true });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'operation-ledger-retention-'));
  now = Date.parse('2026-11-08T10:00:00.000Z');
  retention = [];
  ledger = OperationLedger.open(
    join(dir, 'operations', 'operation-ledger.sqlite'),
    {
      clock: () => now,
      retryWindowMs: RETRY_WINDOW,
      identityRetentionMs: RETENTION,
      onIdentityRetention: (result): void => {
        retention.push(result);
      },
    },
  );
});
afterEach(() => {
  ledger.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('operation ledger identity retention (CAN-5721)', () => {
  it('deletes a settled unkeyed helper-run tree past the horizon, with its dispatch and events', () => {
    const tree = helperTree();
    const floor = ledger.eventsResumableFrom();
    ageAndPrune();
    expect(exists(tree.root)).toBe(false);
    expect(exists(tree.child)).toBe(false);
    expect(ledger.getDelegation(tree.delegationId)).toBeNull();
    expect(
      ledger
        .eventsAfter(0)
        .filter(
          (event) =>
            event.operation.operationId === tree.root ||
            event.operation.operationId === tree.child,
        ),
    ).toEqual([]);
    expect(ledger.eventsResumableFrom()).toBeGreaterThanOrEqual(floor);
    expect(retention).toEqual([{ status: 'pruned', operations: 2 }]);
  });

  it('answers core.operation.get not found and leaves a deleted tree out of core.operation.list', async () => {
    const tree = helperTree();
    const kept = helperTree({ keyedRoot: true });
    ageAndPrune();
    const service = new OperationService({
      openLedger: (): OperationLedger => ledger,
    });
    const handlers = createCoreOperationHandlers(service);
    await expect(
      handlers.queries['core.operation.get'](
        { operationId: tree.root },
        context,
      ),
    ).rejects.toBeInstanceOf(CanopyOperationError);
    const page = await handlers.queries['core.operation.list'](
      { kinds: ['core.helper.run'] },
      context,
    );
    expect(page.items.map((item) => item.operationId)).toEqual([kept.root]);
  });

  // CAN-9907: core-daemon records its helper runs under kinds of its own,
  // beside Electron main's on one ledger; retention treats both the same.
  it("deletes settled unkeyed helper-run trees of both Electron main's and core-daemon's kinds", () => {
    const main = helperTree();
    const daemon = helperTree({ daemon: true });
    expect(ledger.get(daemon.root)?.kind).toBe(CORE_HELPER_DAEMON_RUN_KIND);
    expect(ledger.get(daemon.child)?.kind).toBe(
      WORKER_AGENT_HELPER_DAEMON_RUN_KIND,
    );
    ageAndPrune();
    for (const tree of [main, daemon]) {
      expect(exists(tree.root)).toBe(false);
      expect(exists(tree.child)).toBe(false);
      expect(ledger.getDelegation(tree.delegationId)).toBeNull();
    }
    expect(retention).toEqual([{ status: 'pruned', operations: 4 }]);
  });

  it("keeps a keyed or unsettled core-daemon helper run, and lists both kinds' kept roots", async () => {
    const keyedMain = helperTree({ keyedRoot: true });
    const keyedDaemon = helperTree({ daemon: true, keyedRoot: true });
    const unsettledDaemon = helperTree({
      daemon: true,
      leaveDelegationUnsettled: true,
    });
    ageAndPrune();
    expect(exists(keyedDaemon.root)).toBe(true);
    expect(exists(unsettledDaemon.root)).toBe(true);
    const handlers = createCoreOperationHandlers(
      new OperationService({ openLedger: (): OperationLedger => ledger }),
    );
    const page = await handlers.queries['core.operation.list'](
      { kinds: [...CORE_HELPER_RUN_KINDS] },
      context,
    );
    expect(page.items.map((item) => item.operationId).sort()).toEqual(
      [keyedMain.root, keyedDaemon.root, unsettledDaemon.root].sort(),
    );
  });

  it('uses an index for tree lookups, built off the open path on ledgers that predate it and never replaced by a scan', () => {
    const plan = (): string =>
      ledger.connection
        .prepare(
          `EXPLAIN QUERY PLAN
            SELECT operation_id FROM operations WHERE root_operation_id = ?`,
        )
        .all('root')
        .map((row) => String(row.detail))
        .join('\n');
    const retentionIndexes = (): string[] =>
      ledger.connection
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'index'
            AND name IN ('operations_by_root', 'operations_roots_by_kind')
            ORDER BY name`,
        )
        .all()
        .map((row) => String(row.name));
    expect(plan()).toContain('operations_by_root');
    expect(retentionIndexes()).toHaveLength(2);
    const tree = helperTree();
    ledger.connection.exec('DROP INDEX operations_by_root');
    ledger.connection.exec('DROP INDEX operations_roots_by_kind');
    ledger.close();
    ledger = OperationLedger.open(
      join(dir, 'operations', 'operation-ledger.sqlite'),
      {
        clock: () => now,
        retryWindowMs: RETRY_WINDOW,
        identityRetentionMs: RETENTION,
        onIdentityRetention: (result): void => {
          retention.push(result);
        },
      },
    );
    expect(plan()).not.toContain('operations_by_root');
    expect(retentionIndexes()).toEqual([]);
    ageAndPrune();
    expect(plan()).toContain('operations_by_root');
    expect(retentionIndexes()).toEqual([
      'operations_by_root',
      'operations_roots_by_kind',
    ]);
    expect(exists(tree.root)).toBe(true);
    expect(retention.map((result) => result.status)).toEqual(['indexed']);
    ledger.compact({ pruneIdentities: true });
    expect(exists(tree.root)).toBe(false);
  });

  it('never deletes in the compaction that runs at open', () => {
    const tree = helperTree();
    now += 4 * DAY;
    ledger.compact();
    ledger.compact();
    expect(exists(tree.root)).toBe(true);
    expect(exists(tree.child)).toBe(true);
    expect(retention).toEqual([]);
  });

  it('deletes through the compaction every write batch triggers, at most one batch at a time', () => {
    const trees = Array.from(
      { length: OPERATION_LEDGER_COMPACTION_BATCH_SIZE + 1 },
      () => helperTree(),
    );
    now += 4 * DAY;
    ledger.compact();
    ledger.compact();
    for (let i = 0; i < OPERATION_LEDGER_COMPACTION_INTERVAL; i += 1)
      accepted(base({ kind: 'core.pipeline.run', status: 'queued' }));
    expect(trees.filter((tree) => exists(tree.root))).toHaveLength(1);
    expect(retention).toContainEqual({
      status: 'pruned',
      operations: 2 * OPERATION_LEDGER_COMPACTION_BATCH_SIZE,
    });
  });

  it('runs a batch whose write count lands inside a dispatch transaction once it commits', () => {
    const old = helperTree();
    now += 4 * DAY;
    ledger.compact();
    ledger.compact();
    accepted(base({ kind: 'core.pipeline.run', status: 'queued' }));
    for (let i = 0; i < OPERATION_LEDGER_COMPACTION_INTERVAL; i += 1)
      helperTree();
    expect(exists(old.root)).toBe(false);
    expect(exists(old.child)).toBe(false);
  });

  it('keeps a tree inside the horizon', () => {
    const tree = helperTree();
    ageAndPrune(2);
    expect(exists(tree.root)).toBe(true);
    expect(exists(tree.child)).toBe(true);
  });

  it('keeps a keyed root, whose receipt a caller could still replay', () => {
    const tree = helperTree({ keyedRoot: true });
    ageAndPrune();
    expect(exists(tree.root)).toBe(true);
    expect(exists(tree.child)).toBe(true);
  });

  it('keeps hook-chat start claims, which must never be re-created', () => {
    const receipt = {
      caller: 'core.initiatedWork.hookChat',
      idempotencyKey: 'hook-chat-claim-1',
      fingerprint: 'claim',
    };
    const claim = accepted(
      base({ kind: 'core.initiatedWork.hookChat', receipt }),
    );
    ledger.finish(claim, { status: 'completed', outcome: { chatId: 'c1' } });
    ageAndPrune();
    expect(exists(claim)).toBe(true);
    expect(
      ledger.lookupReceipt('core.initiatedWork.hookChat', receipt).status,
    ).toBe('replay-expired');
  });

  it('keeps cancelled queued hook entries, which must never come back', () => {
    for (const kind of [
      'core.initiatedWork.queuedHookChat',
      'core.initiatedWork.queuedHookPipeline',
    ]) {
      const receipt = {
        caller: 'core.initiatedWork.hookQueue',
        idempotencyKey: `${kind}-entry-1`,
        fingerprint: 'entry',
      };
      const entry = accepted(base({ kind, status: 'queued', receipt }));
      ledger.finish(entry, { status: 'cancelled' });
      ageAndPrune();
      expect(exists(entry)).toBe(true);
      expect(ledger.lookupReceipt(kind, receipt).status).toBe('replay-expired');
    }
  });

  it('keeps a tree whose dispatch is unsettled', () => {
    const tree = helperTree({ leaveDelegationUnsettled: true });
    ageAndPrune();
    expect(exists(tree.root)).toBe(true);
    expect(ledger.getDelegation(tree.delegationId)?.state).toBe('unreachable');
  });

  it('keeps a tree with one non-terminal row', () => {
    const tree = helperTree({ settleChild: false });
    ageAndPrune();
    expect(exists(tree.root)).toBe(true);
    expect(ledger.get(tree.child)?.status).toBe('running');
  });

  it('keeps a tree with one row finished inside the horizon', () => {
    const tree = helperTree({ settleChild: false });
    now += 2 * DAY;
    ledger.settleDispatch(tree.delegationId, {
      status: 'completed',
      outcome: { title: 'late' },
      resolution: 'reply',
    });
    ageAndPrune(2);
    expect(exists(tree.root)).toBe(true);
    expect(exists(tree.child)).toBe(true);
  });

  it('never replays a deleted helper run into a second side effect', () => {
    const tree = helperTree();
    ageAndPrune();
    const lease = ledger.acquireLease(
      IN_PROCESS_WORKER_TARGET.targetId,
      IN_PROCESS_LEASE_TERMS,
    );
    const delegationId = randomUUID();
    let refused: unknown = null;
    try {
      ledger.acceptDispatch(
        {
          kind: 'worker.agent.helper.run',
          status: 'queued',
          receipt: {
            caller: `core.delegation:${tree.root}`,
            idempotencyKey: tree.helperRunId,
            fingerprint: DIGEST,
          },
          origin: { kind: 'delegation', sourceId: tree.root },
          owner: { kind: 'principal', id: 'local-user' },
          scope: { workspaceId: 'alpha', worktreeId: 'main' },
          parentOperationId: tree.root,
          runtimeDelegationId: delegationId,
        },
        {
          delegationId,
          targetId: lease.targetId,
          leaseId: lease.leaseId,
          operation: {
            name: 'worker.agent.helper.run',
            version: 1,
            idempotency: 'keyed',
          },
          idempotencyKey: tree.helperRunId,
          executorKey: delegationId,
          activation: { delivery: 'inline-parameters', digest: DIGEST },
          secrets: [],
        },
      );
    } catch (error) {
      refused = error;
    }
    expect(refused).toMatchObject({ refusal: 'unknown-parent' });
    expect(ledger.getDelegation(delegationId)).toBeNull();
    expect(
      ledger.list({ kinds: ['worker.agent.helper.run'], limit: 10 }).items,
    ).toEqual([]);
  });
});

describe('failure references beside the operation record (CAN-8606)', () => {
  const REFERENCE = /^ERR-[0-9A-HJKMNP-TV-Z]{8}$/;
  const FAILURE = {
    kind: 'unavailable' as const,
    message: 'The catalog change failed.',
    retry: { kind: 'never' as const },
  };
  /** The failure shape builds before CAN-8606 read from `error_json`. */
  const PriorFailureSchema = OperationFailureSchema;

  const lost = (): OperationRestart => ({
    class: 'lost',
    disposition: 'lost',
    reconciledAt: new Date(now).toISOString(),
  });

  let diagnostics: OperationLedgerDiagnostic[];
  let opened: OperationLedger[];

  beforeEach(() => {
    diagnostics = [];
    opened = [];
  });
  afterEach(() => {
    for (const each of opened) each.close();
  });

  function file(name: string): string {
    return join(dir, 'references', `${name}.sqlite`);
  }

  function open(name: string, keepSchema = false): OperationLedger {
    const each = OperationLedger.open(file(name), {
      clock: () => now,
      keepSchema,
      onDiagnostic: (diagnostic): void => {
        diagnostics.push(diagnostic);
      },
    });
    opened.push(each);
    return each;
  }

  function closeAll(): void {
    for (const each of opened.splice(0)) each.close();
  }

  function stored(
    on: OperationLedger,
    operationId: string,
  ): { error_json: unknown; error_reference_id: unknown } | undefined {
    const row = on.connection
      .prepare(
        'SELECT error_json, error_reference_id FROM operations WHERE operation_id = ?',
      )
      .get(operationId);
    return row
      ? {
          error_json: row.error_json,
          error_reference_id: row.error_reference_id,
        }
      : undefined;
  }

  function columns(name: string): number {
    const db = new DatabaseSync(file(name));
    try {
      return db
        .prepare('PRAGMA table_info(operations)')
        .all()
        .filter((column) => column.name === 'error_reference_id').length;
    } finally {
      db.close();
    }
  }

  function dropReferenceColumn(name: string): void {
    const db = new DatabaseSync(file(name));
    try {
      db.exec('ALTER TABLE operations DROP COLUMN error_reference_id');
    } finally {
      db.close();
    }
  }

  function admitted(on: OperationLedger): string {
    const result = on.accept(base());
    if (result.status !== 'accepted')
      throw new Error('Expected a new operation');
    return result.operation.operationId;
  }

  it('stores one new reference beside a failure, never from the payload, and keeps it out of records, results and events', async () => {
    const operationId = accepted(base());
    const supplied = 'ERR-AAAAAAAA';
    const change = ledger.finish(operationId, {
      status: 'failed',
      error: { ...FAILURE, referenceId: supplied },
    });
    const reference = change.errorReference;
    expect(reference).toMatch(REFERENCE);
    expect(reference).not.toBe(supplied);
    const row = stored(ledger, operationId);
    expect(row?.error_reference_id).toBe(reference);
    const errorJson = JSON.parse(String(row?.error_json)) as unknown;
    expect(errorJson).toEqual(FAILURE);
    expect(PriorFailureSchema.safeParse(errorJson).success).toBe(true);
    expect(ledger.errorReferenceOf(operationId)).toBe(reference);
    const service = new OperationService({
      openLedger: (): OperationLedger => ledger,
    });
    const handlers = createCoreOperationHandlers(service);
    const visible = JSON.stringify([
      change.operation,
      ledger.get(operationId),
      ledger.eventsAfter(0),
      await handlers.queries['core.operation.get']({ operationId }, context),
      await handlers.queries['core.operation.list']({}, context),
    ]);
    expect(visible).not.toContain(String(reference));
    expect(visible).not.toContain(supplied);
  });

  it('stores a supplied reference, and sets an invalid one aside for a new one without naming it', () => {
    const on = open('supplied');
    const kept = admitted(on);
    expect(
      on.finish(
        kept,
        { status: 'failed', error: FAILURE },
        { errorReference: 'ERR-0123ABCD' },
      ).errorReference,
    ).toBe('ERR-0123ABCD');
    expect(on.errorReferenceOf(kept)).toBe('ERR-0123ABCD');
    const refused = admitted(on);
    const change = on.finish(
      refused,
      { status: 'failed', error: FAILURE },
      { errorReference: 'req-1234' },
    );
    expect(change.errorReference).toMatch(REFERENCE);
    expect(on.errorReferenceOf(refused)).toBe(change.errorReference);
    expect(diagnostics).toEqual([
      { code: 'operation.errorReference.refused', operationId: refused },
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain('req-1234');
  });

  it('never rewrites a recorded failure or its reference: a refinish, reconcile, transition and outcome expiry leave both', () => {
    const operationId = accepted(base());
    const { errorReference } = ledger.finish(operationId, {
      status: 'failed',
      error: FAILURE,
    });
    const before = stored(ledger, operationId);
    const again = ledger.finish(operationId, {
      status: 'failed',
      error: { ...FAILURE, message: 'Another failure.' },
    });
    expect(again.event).toBeNull();
    expect(again.errorReference).toBeUndefined();
    expect(() =>
      ledger.finish(operationId, { status: 'completed', outcome: {} }),
    ).toThrow(OperationLedgerRefusedError);
    expect(() =>
      ledger.reconcile(operationId, {
        status: 'failed',
        restart: lost(),
        error: FAILURE,
      }),
    ).toThrow(OperationLedgerRefusedError);
    expect(() => ledger.transition(operationId, 'running')).toThrow(
      OperationLedgerRefusedError,
    );
    now += 4 * DAY;
    ledger.compact();
    expect(stored(ledger, operationId)).toEqual(before);
    expect(ledger.errorReferenceOf(operationId)).toBe(errorReference);
  });

  it('gives a failure a restart records its own reference', () => {
    const operationId = accepted(base());
    const change = ledger.reconcile(operationId, {
      status: 'failed',
      restart: lost(),
      error: FAILURE,
    });
    expect(change.errorReference).toMatch(REFERENCE);
    expect(ledger.errorReferenceOf(operationId)).toBe(change.errorReference);
  });

  it('adds the column to a new ledger and once to a schema-3 file without it, and writes around it until a kept schema migrates', () => {
    open('fresh');
    closeAll();
    expect(columns('fresh')).toBe(1);
    dropReferenceColumn('fresh');
    expect(columns('fresh')).toBe(0);
    open('fresh');
    closeAll();
    open('fresh');
    closeAll();
    expect(columns('fresh')).toBe(1);

    dropReferenceColumn('fresh');
    const kept = open('fresh', true);
    const early = admitted(kept);
    const change = kept.finish(early, { status: 'failed', error: FAILURE });
    expect(change.errorReference).toMatch(REFERENCE);
    expect(kept.errorReferenceOf(early)).toBeUndefined();
    expect(kept.get(early)?.error).toEqual(FAILURE);
    kept.migrateSchema();
    const late = admitted(kept);
    const { errorReference } = kept.finish(late, {
      status: 'failed',
      error: FAILURE,
    });
    expect(kept.errorReferenceOf(late)).toBe(errorReference);
    closeAll();
    expect(columns('fresh')).toBe(1);
  });

  it('reads a malformed stored reference as none, reported once by operation id and code only', () => {
    const on = open('malformed');
    const operationId = admitted(on);
    on.finish(operationId, { status: 'failed', error: FAILURE });
    on.connection
      .prepare(
        'UPDATE operations SET error_reference_id = ? WHERE operation_id = ?',
      )
      .run('garbage-reference', operationId);
    expect(on.errorReferenceOf(operationId)).toBeUndefined();
    expect(on.get(operationId)?.error).toEqual(FAILURE);
    expect(diagnostics).toEqual([
      { code: 'operation.errorReference.malformed', operationId },
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain('garbage-reference');
  });

  it('stores the same row for a failure through finish and through finishFailed, which also returns the reference', async () => {
    const service = new OperationService({
      openLedger: (): OperationLedger => ledger,
    });
    const viaFinish = accepted(base());
    const viaFinishFailed = accepted(base());
    await service.finish(viaFinish, { status: 'failed', error: FAILURE });
    const failed = await service.finishFailed(viaFinishFailed, FAILURE);
    const row = (operationId: string): unknown =>
      ledger.connection
        .prepare(
          `SELECT status, error_json, outcome_json, revision,
                  error_reference_id IS NOT NULL AS referenced
             FROM operations WHERE operation_id = ?`,
        )
        .get(operationId);
    expect(row(viaFinishFailed)).toEqual(row(viaFinish));
    expect(failed.errorReference).toBe(
      ledger.errorReferenceOf(viaFinishFailed),
    );
    expect(failed.operation).toEqual(ledger.get(viaFinishFailed));
  });

  it('keeps one reference when the first ledger write of a catalog failure fails: the reply, the deferred write and the replay carry it', async () => {
    const service = new OperationService({
      openLedger: (): OperationLedger => ledger,
    });
    const runs = new CatalogMutationRuns({ operations: service });
    jest
      .spyOn(service, 'finishFailed')
      .mockRejectedValueOnce(new Error('The ledger is busy.'));
    const request = {
      kind: 'core.catalog.source.delete' as const,
      context,
      params: { _meta: { idempotencyKey: randomUUID() } },
      codes: [],
      keyReused: (): CanopyOperationError =>
        new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'This key was used for another request.',
          retry: { kind: 'never' },
        }),
      decode: (): null => null,
      effect: (): Promise<never> =>
        Promise.reject(new CanopyOperationError(FAILURE)),
    };
    const reply = await runs.run(request).catch((error: unknown) => error);
    expect(reply).toBeInstanceOf(CanopyOperationError);
    const reference = (reply as CanopyOperationError).payload.referenceId;
    expect(reference).toMatch(REFERENCE);
    const operationId = ledger.list({ kinds: [request.kind], limit: 1 })
      .items[0]?.operationId;
    expect(ledger.get(String(operationId))?.status).toBe('running');
    await expect(runs.run(request)).rejects.toMatchObject({
      payload: { referenceId: reference },
    });
    expect(ledger.errorReferenceOf(String(operationId))).toBe(reference);
    const restarted = new CatalogMutationRuns({
      operations: new OperationService({
        openLedger: (): OperationLedger => ledger,
      }),
    });
    await expect(restarted.run(request)).rejects.toMatchObject({
      payload: { ...FAILURE, referenceId: reference },
    });
  });

  it('keeps one reference when a catalog failure write commits and then throws: the reply, the stored row and the replays carry it', async () => {
    const service = new OperationService({
      openLedger: (): OperationLedger => ledger,
    });
    const runs = new CatalogMutationRuns({ operations: service });
    const finishFailed = service.finishFailed.bind(service);
    jest
      .spyOn(service, 'finishFailed')
      .mockImplementationOnce(async (...args) => {
        await finishFailed(...args);
        throw new Error('Compaction failed after the write.');
      });
    const request = {
      kind: 'core.catalog.source.delete' as const,
      context,
      params: { _meta: { idempotencyKey: randomUUID() } },
      codes: [],
      keyReused: (): CanopyOperationError =>
        new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'This key was used for another request.',
          retry: { kind: 'never' },
        }),
      decode: (): null => null,
      effect: (): Promise<never> =>
        Promise.reject(new CanopyOperationError(FAILURE)),
    };
    const reply = await runs.run(request).catch((error: unknown) => error);
    expect(reply).toBeInstanceOf(CanopyOperationError);
    const reference = (reply as CanopyOperationError).payload.referenceId;
    expect(reference).toMatch(REFERENCE);
    const operationId = String(
      ledger.list({ kinds: [request.kind], limit: 1 }).items[0]?.operationId,
    );
    expect(ledger.get(operationId)?.status).toBe('failed');
    expect(ledger.errorReferenceOf(operationId)).toBe(reference);
    await expect(runs.run(request)).rejects.toMatchObject({
      payload: { referenceId: reference },
    });
    const restarted = new CatalogMutationRuns({
      operations: new OperationService({
        openLedger: (): OperationLedger => ledger,
      }),
    });
    await expect(restarted.run(request)).rejects.toMatchObject({
      payload: { ...FAILURE, referenceId: reference },
    });
  });

  it('restores a schema-3 backup made before the reference column, rows intact', async () => {
    const before = open('before');
    const operationId = admitted(before);
    before.finish(operationId, { status: 'failed', error: FAILURE });
    closeAll();
    dropReferenceColumn('before');
    const kept = open('before', true);
    const backedUp = kept.get(operationId);
    const record = await backupOperationLedger(kept, {
      dataRoot: dir,
      backupPath: 'backups/operation-ledger/before.sqlite',
      isOutsideCheckouts: () => true,
      syncDirectory: () => Promise.resolve('flushed' as const),
    });
    closeAll();
    open('live');
    closeAll();
    restoreOperationLedgerBackup(record, {
      dataRoot: dir,
      databasePath: file('live'),
      isOutsideCheckouts: () => true,
    });
    const live = open('live');
    expect(backedUp?.status).toBe('failed');
    expect(live.get(operationId)).toEqual(backedUp);
    expect(live.errorReferenceOf(operationId)).toBeUndefined();
  });

  it('returns an unchanged schema-3 ledger without the reference column to its backup', async () => {
    const before = open('unchanged');
    admitted(before);
    closeAll();
    dropReferenceColumn('unchanged');
    const kept = open('unchanged', true);
    const record = await backupOperationLedger(kept, {
      dataRoot: dir,
      backupPath: 'backups/operation-ledger/unchanged.sqlite',
      isOutsideCheckouts: () => true,
      syncDirectory: () => Promise.resolve('flushed' as const),
    });
    closeAll();
    expect(columns('unchanged')).toBe(0);
    await expect(
      returnOperationLedger(record, {
        owner: 'legacy',
        dataRoot: dir,
        databasePath: file('unchanged'),
        isOutsideCheckouts: () => true,
        syncDirectory: () => Promise.resolve('flushed' as const),
      }),
    ).resolves.toBeUndefined();
  });

  it("settles a delegated failure with a result the settlement's strict schema accepts, the reference kept by the ledger", async () => {
    const tree = helperTree({ settleChild: false });
    const service = new OperationService({
      openLedger: (): OperationLedger => ledger,
    });
    const settled = await service.settleDispatch(tree.delegationId, {
      status: 'failed',
      error: FAILURE,
      resolution: 'reply',
    });
    expect(settled.change.operation.status).toBe('failed');
    expect(
      CoreOperationLedgerSettleDispatchResultSchema.safeParse(settled).success,
    ).toBe(true);
    expect(ledger.errorReferenceOf(tree.child)).toMatch(REFERENCE);
  });
});

// Restored from ba690578057^1 ledger.qualification.test.ts for CAN-9488.
describe('Operation ledger qualification: keyed admission attempts (CAN-8006)', () => {
  function request(
    overrides: Partial<OperationAcceptRequest> = {},
  ): OperationAcceptRequest {
    return {
      kind: 'core.pipeline.run',
      origin: { kind: 'client', sourceId: 'desktop-window-1' },
      owner: { kind: 'principal', id: 'local-user' },
      scope: { workspaceId: 'alpha', worktreeId: 'main' },
      ...overrides,
    };
  }
  const keyed = {
    caller: 'local-user',
    idempotencyKey: 'run-1',
    fingerprint: 'params-a',
  };
  let dbPath: string;
  function open(): OperationLedger {
    return OperationLedger.open(dbPath, { clock: () => now });
  }
  beforeEach(() => {
    dbPath = join(dir, 'operations', 'operation-ledger.sqlite');
    ledger.close();
    ledger = open();
  });

  type TokenedReceipt = NonNullable<OperationAcceptRequest['receipt']> & {
    attemptToken: string;
  };
  const own: TokenedReceipt = { ...keyed, attemptToken: 'attempt-a' };
  const other: TokenedReceipt = { ...keyed, attemptToken: 'attempt-b' };
  const outside = (): boolean => true;
  const backup = (backupPath: string): Promise<NamespaceBackupRecord> =>
    backupOperationLedger(ledger, {
      dataRoot: dir,
      backupPath,
      isOutsideCheckouts: outside,
      clock: () => now,
      syncDirectory: (): Promise<'flushed'> => Promise.resolve('flushed'),
    });
  const restore = (record: NamespaceBackupRecord): void => {
    restoreOperationLedgerBackup(record, {
      dataRoot: dir,
      databasePath: dbPath,
      isOutsideCheckouts: outside,
    });
  };
  const columns = (db: DatabaseSync): string[] =>
    db
      .prepare('PRAGMA table_info(operations)')
      .all()
      .map((row) => String(row.name));
  const storedToken = (operationId: string): unknown => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db
        .prepare('SELECT attempt_token FROM operations WHERE operation_id = ?')
        .get(operationId)?.attempt_token;
    } finally {
      db.close();
    }
  };
  const dropTokenColumn = (path: string): void => {
    const db = new DatabaseSync(path);
    try {
      db.exec('ALTER TABLE operations DROP COLUMN attempt_token');
    } finally {
      db.close();
    }
  };

  it('keeps the token of the attempt that made the row in an additive column, at schema 3', () => {
    const { operation } = ledger.accept(request({ receipt: own }));
    ledger.close();
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(columns(db)).toContain('attempt_token');
      expect(
        db
          .prepare(
            `SELECT value FROM operation_meta WHERE key = 'schema_version'`,
          )
          .get()?.value,
      ).toBe('3');
    } finally {
      db.close();
    }
    expect(OPERATION_LEDGER_SCHEMA_VERSION).toBe(3);
    expect(storedToken(operation.operationId)).toBe('attempt-a');
    ledger = open();
  });

  it('flushes the backup copy through a read-write handle only when the host needs one (Windows, CAN-9905)', async () => {
    const fs = jest.requireActual<typeof NodeFs>('node:fs');
    const opened = jest.spyOn(fs, 'openSync');
    const flags = (copy: string): unknown[] =>
      opened.mock.calls
        .filter(([path]) => String(path).endsWith(copy))
        .map(([, flag]) => flag);
    try {
      ledger.accept(request({ receipt: own }));
      await backup('backups/operation-ledger/read-only.sqlite');
      // The flush, and the digest's read, open the copy read-only.
      expect(flags('read-only.sqlite')).toContain('r');
      expect(flags('read-only.sqlite')).not.toContain('r+');
      const record = await backupOperationLedger(ledger, {
        dataRoot: dir,
        backupPath: 'backups/operation-ledger/write-handle.sqlite',
        isOutsideCheckouts: outside,
        clock: () => now,
        syncDirectory: (): Promise<'flushed'> => Promise.resolve('flushed'),
        flushRequiresWriteHandle: true,
      });
      // Only the flush takes the read-write handle.
      expect(
        flags('write-handle.sqlite').filter((flag) => flag === 'r+'),
      ).toHaveLength(1);
      expect(record.backupPath).toBe(
        'backups/operation-ledger/write-handle.sqlite',
      );
    } finally {
      opened.mockRestore();
    }
  });

  it('reports an unfinished keyed row as its own attempt only to the token that made it', () => {
    const { operation } = ledger.accept(request({ receipt: own }));
    expect(ledger.lookupReceipt('core.pipeline.run', own)).toMatchObject({
      status: 'in-progress',
      ownAttempt: true,
      operation: { operationId: operation.operationId },
    });
    expect(ledger.lookupReceipt('core.pipeline.run', other)).toMatchObject({
      status: 'in-progress',
      ownAttempt: false,
    });
    expect(ledger.lookupReceipt('core.pipeline.run', keyed)).toMatchObject({
      status: 'in-progress',
      ownAttempt: false,
    });
  });

  it('opens a ledger an older build wrote without the column, and never takes its rows for an own attempt', () => {
    const { operation } = ledger.accept(request({ receipt: keyed }));
    ledger.close();
    dropTokenColumn(dbPath);
    ledger = open();
    expect(ledger.get(operation.operationId)).toEqual(operation);
    expect(ledger.lookupReceipt('core.pipeline.run', own)).toMatchObject({
      status: 'in-progress',
      ownAttempt: false,
    });
    ledger.close();
    expect(storedToken(operation.operationId)).toBeNull();
    ledger = open();
  });

  it('backs up and restores the attempt token with its admission', async () => {
    const kept = ledger.accept(request({ receipt: own })).operation;
    const record = await backup('backups/operation-ledger-token-1.sqlite');
    const later = ledger.accept(request()).operation;
    ledger.close();
    restore(record);
    ledger = open();
    expect(ledger.get(kept.operationId)).toEqual(kept);
    expect(ledger.get(later.operationId)).toBeNull();
    ledger.close();
    expect(storedToken(kept.operationId)).toBe('attempt-a');
    ledger = open();
  });

  it('restores a backup an older build took without the column into a ledger that has it', async () => {
    const kept = ledger.accept(request({ receipt: keyed })).operation;
    const record = await backup('backups/operation-ledger-token-2.sqlite');
    ledger.close();
    const copy = join(dir, ...record.backupPath.split('/'));
    dropTokenColumn(copy);
    const digest = createHash('sha256')
      .update(readFileSync(copy))
      .digest('hex');
    restore({ ...record, verifiedBy: { algorithm: 'sha256', digest } });
    ledger = open();
    expect(ledger.get(kept.operationId)).toEqual(kept);
    ledger.close();
    expect(storedToken(kept.operationId)).toBeNull();
    ledger = open();
  });
});
