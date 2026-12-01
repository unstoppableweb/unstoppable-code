// ADR 23 (CAN-6214, plan CP-21): a cloud run's delegation and placement
// records, written by the web core's run records as the run supervisor
// (CP-19) will write them, pass the field-for-field equality check against
// desktop's records of the same start (`DESKTOP_PIPELINE_START_PLACEMENT`,
// kept equal to desktop's ledger by core-runtime's
// pipeline-start-placement golden). The run records run unchanged over a
// small in-memory stand-in for the Prisma calls they make.
import { randomUUID } from 'node:crypto';
import {
  DESKTOP_PIPELINE_START_PLACEMENT,
  delegationPlacementDifferences,
  type DelegationPlacementRecords,
} from '@canopy/protocol/canopy-core';
import { Prisma } from '../../../../generated/client';

type Row = Record<string, unknown> & { id: number };

/** The tables and Prisma calls the run records use to place a run. */
class MemoryDatabase {
  private readonly tables = new Map<string, Row[]>();
  private nextId = 1;
  private clock = Date.parse('2026-11-11T09:00:00.000Z');

  constructor() {
    for (const model of [
      'webCoreOperation',
      'webCoreExecutionTarget',
      'webCoreDelegation',
      'webCoreDelegationLease',
      'webCoreExecutionArtifact',
      'webCoreExecutionCheckpoint',
    ])
      this.tables.set(model, []);
  }

  tick(): Date {
    this.clock += 1000;
    return new Date(this.clock);
  }

  private rows(model: string): Row[] {
    const rows = this.tables.get(model);
    if (!rows) throw new Error(`Unexpected model ${model}.`);
    return rows;
  }

  /** Stored as the database returns it: JSON nulls as null. */
  private stored(value: unknown): unknown {
    return value === Prisma.JsonNull || value === Prisma.DbNull ? null : value;
  }

  private matches(row: Row, where: Record<string, unknown>): boolean {
    return Object.entries(where).every(([key, condition]) => {
      if (key === 'delegationId_leaseEpoch' && typeof condition === 'object')
        return (
          condition !== null &&
          row.delegationId === Reflect.get(condition, 'delegationId') &&
          row.leaseEpoch === Reflect.get(condition, 'leaseEpoch')
        );
      if (
        typeof condition === 'object' &&
        condition !== null &&
        !(condition instanceof Date)
      ) {
        const notIn: unknown = Reflect.get(condition, 'notIn');
        if (Array.isArray(notIn)) return !notIn.includes(row[key]);
        const inside: unknown = Reflect.get(condition, 'in');
        if (Array.isArray(inside)) return inside.includes(row[key]);
      }
      return row[key] === condition;
    });
  }

  private include(model: string, row: Row, include: unknown): Row {
    if (typeof include !== 'object' || include === null) return { ...row };
    const out: Row = { ...row };
    const external = (table: string, id: unknown) =>
      this.rows(table).find((candidate) => candidate.id === id);
    if (model === 'webCoreOperation' && 'parent' in include) {
      const parent = external('webCoreOperation', row.parentId);
      out.parent = parent ? { externalId: parent.externalId } : null;
    }
    if (model === 'webCoreDelegation') {
      out.parentOperation = {
        externalId: external('webCoreOperation', row.parentOperationId)
          ?.externalId,
      };
      out.childOperation = {
        externalId: external('webCoreOperation', row.childOperationId)
          ?.externalId,
      };
      out.executionTarget = {
        targetId: external('webCoreExecutionTarget', row.executionTargetId)
          ?.targetId,
      };
      out.leases = this.rows('webCoreDelegationLease')
        .filter((lease) => lease.delegationId === row.id)
        .map((lease) => ({
          externalId: lease.externalId,
          leaseEpoch: lease.leaseEpoch,
        }));
    }
    if (model === 'webCoreDelegationLease')
      out.executionTarget = {
        targetId: external('webCoreExecutionTarget', row.executionTargetId)
          ?.targetId,
      };
    return out;
  }

  private apply(row: Row, data: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(data)) {
      const increment =
        typeof value === 'object' && value !== null
          ? Reflect.get(value, 'increment')
          : undefined;
      row[key] =
        typeof increment === 'number'
          ? Number(row[key]) + increment
          : this.stored(value);
    }
  }

  private model(model: string) {
    return {
      findUnique: async (query: {
        where: Record<string, unknown>;
        include?: unknown;
      }) => {
        const row = this.rows(model).find((candidate) =>
          this.matches(candidate, query.where),
        );
        return row ? this.include(model, row, query.include) : null;
      },
      findUniqueOrThrow: async (query: {
        where: Record<string, unknown>;
        include?: unknown;
      }) => {
        const row = this.rows(model).find((candidate) =>
          this.matches(candidate, query.where),
        );
        if (!row) throw new Error(`No ${model} row.`);
        return this.include(model, row, query.include);
      },
      create: async (query: {
        data: Record<string, unknown>;
        include?: unknown;
      }) => {
        // The columns' database defaults.
        const row: Row = {
          id: this.nextId++,
          revision: 1,
          parentId: null,
          authorityId: null,
          executionTargetId: null,
          runtimeDelegationId: null,
          initiatorId: null,
          caller: null,
          idempotencyKey: null,
          fingerprint: null,
          definitionContentHash: null,
          definitionPackageDigest: null,
          startParams: null,
          lastEventSequence: BigInt(0),
          outcomeExpired: false,
          retainUntil: null,
          completedAt: null,
          externalId: randomUUID(),
          state: 'PREPARED',
          resolution: null,
          dispatchedAt: null,
          settledAt: null,
          lastRenewedAt: null,
          lastRenewedBy: null,
          releasedAt: null,
          releaseReason: null,
          coreSandboxId: null,
          coreProcessId: null,
          runnerDigest: null,
          progress: null,
          outcome: null,
          error: null,
          cancellation: null,
          restart: null,
          statusReason: null,
        };
        this.apply(row, query.data);
        this.rows(model).push(row);
        return this.include(model, row, query.include);
      },
      upsert: async (query: {
        where: Record<string, unknown>;
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        const found = this.rows(model).find((candidate) =>
          this.matches(candidate, query.where),
        );
        if (found) {
          this.apply(found, query.update);
          return { ...found };
        }
        const row: Row = { id: this.nextId++ };
        this.apply(row, query.create);
        this.rows(model).push(row);
        return { ...row };
      },
      updateMany: async (query: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        const rows = this.rows(model).filter((candidate) =>
          this.matches(candidate, query.where),
        );
        for (const row of rows) this.apply(row, query.data);
        return { count: rows.length };
      },
    };
  }

  /** The row locks and notifications the run records take, by their SQL. */
  private async raw(query: {
    readonly sql?: string;
    readonly values?: unknown[];
  }) {
    const sql = query.sql ?? '';
    if (sql.includes('"web_core_delegations"')) {
      const externalId = query.values?.[0];
      return this.rows('webCoreDelegation')
        .filter((row) => row.externalId === externalId)
        .map((row) => ({
          id: row.id,
          lease_epoch: row.leaseEpoch,
          parent_operation_id: row.parentOperationId,
          state: row.state,
        }));
    }
    return [];
  }

  client(): Record<string, unknown> {
    const client: Record<string, unknown> = {
      webCoreOperation: this.model('webCoreOperation'),
      webCoreExecutionTarget: this.model('webCoreExecutionTarget'),
      webCoreDelegation: this.model('webCoreDelegation'),
      webCoreDelegationLease: this.model('webCoreDelegationLease'),
      webCoreExecutionArtifact: this.model('webCoreExecutionArtifact'),
      webCoreExecutionCheckpoint: this.model('webCoreExecutionCheckpoint'),
      $queryRaw: (query: { sql?: string; values?: unknown[] }) =>
        this.raw(query),
      $executeRaw: async () => 0,
      $transaction: (write: (tx: unknown) => Promise<unknown>) => write(client),
    };
    return client;
  }
}

const mockDatabase = new MemoryDatabase();
jest.mock('@/lib/prisma', () => ({
  get prisma() {
    return mockDatabase.client();
  },
}));

import {
  WEB_CORE_CLOUD_RUNNER_TARGET,
  cloudRunStartChild,
  cloudRunStartDispatch,
} from '../cloud-run-placement';
import {
  WEB_CORE_PIPELINE_RUN_KIND,
  createWebCoreOperation,
  getWebCoreDelegation,
  getWebCoreOperation,
  prepareWebCoreDelegation,
  recordWebCoreDelegationState,
  registerWebCoreExecutionTarget,
  updateWebCoreOperation,
} from '../run-records';

describe('a cloud run’s delegation and placement records (ADR 23)', () => {
  it('equal desktop’s records of the same start, field for field', async () => {
    const target = await registerWebCoreExecutionTarget(
      WEB_CORE_CLOUD_RUNNER_TARGET,
      mockDatabase.tick(),
    );
    const owner = { kind: 'principal', id: 'user:u-1' } as const;
    const { operation: run } = await createWebCoreOperation({
      kind: WEB_CORE_PIPELINE_RUN_KIND,
      status: 'running',
      scope: {},
      owner,
      origin: { kind: 'client', sourceId: 'user:u-1' },
      initiatorId: 'user:u-1',
      definition: { contentHash: 'c'.repeat(64), packageDigest: null },
      startParams: {},
      now: mockDatabase.tick(),
    });
    // A cloud run's execution id is its operation id.
    const executionId = run.record.operationId;
    const { operation: child } = await createWebCoreOperation(
      cloudRunStartChild({
        operationId: run.record.operationId,
        owner,
        executionId,
        params: { executionId },
        now: mockDatabase.tick(),
      }),
    );
    const delegationId = randomUUID();
    const prepared = await prepareWebCoreDelegation(
      cloudRunStartDispatch({
        runOperationId: run.record.operationId,
        childOperationId: child.record.operationId,
        executionId,
        params: { executionId },
        runEpoch: 'web-core-pod-1',
        delegationId,
        now: mockDatabase.tick(),
      }),
    );
    const fence = {
      delegationId,
      leaseEpoch: prepared.lease.record.leaseEpoch ?? 1,
    };
    // Sent, and answered, as desktop's local worker records its dispatch.
    await recordWebCoreDelegationState(
      fence,
      { state: 'dispatched', resolution: null },
      mockDatabase.tick(),
    );
    const started = await getWebCoreOperation(child.record.operationId);
    if (!started) throw new Error('No child operation.');
    await updateWebCoreOperation({
      operationId: child.record.operationId,
      expectedRevision: started.record.revision,
      status: 'completed',
      outcome: { execution: { executionId } },
      now: mockDatabase.tick(),
    });
    await recordWebCoreDelegationState(
      fence,
      { state: 'completed', resolution: 'reply' },
      mockDatabase.tick(),
    );
    const placed = await getWebCoreDelegation(delegationId);
    const settled = await getWebCoreOperation(child.record.operationId);
    if (!placed || !settled) throw new Error('No records.');
    const cloud: DelegationPlacementRecords = {
      target,
      delegation: placed.delegation,
      lease: placed.lease.record,
      child: settled.record,
    };
    expect(
      delegationPlacementDifferences(DESKTOP_PIPELINE_START_PLACEMENT, cloud),
    ).toEqual([]);
    // The placement is the cloud runner's own.
    expect(cloud.target).toMatchObject(WEB_CORE_CLOUD_RUNNER_TARGET);
    expect(cloud.lease).toMatchObject({
      binding: 'http',
      signal: 'renewal',
      leaseEpoch: 1,
    });
    expect(cloud.delegation.activation.delivery).toBe('bootstrap-injection');
  });
});
