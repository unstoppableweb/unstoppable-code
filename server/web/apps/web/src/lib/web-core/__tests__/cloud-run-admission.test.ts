// CAN-6169 (plan CP-18): the cloud run service admits, queues and authorizes
// cloud pipeline runs before any sandbox starts. The records are an
// in-memory store with the run records' semantics; definition reads go
// through the real `core.pipeline.definition.get` owner policy over fake
// sources.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import { readdirSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve, sep } from 'node:path';
import { parsePipelineText } from '@canopy/pipeline-interop';
import type {
  CanopyErrorPayload,
  OperationOwner,
} from '@canopy/protocol/canopy-core';
import type { PipelineSandboxLimits } from '@canopy/pipeline-interop/sandbox-size';
import type { ResourceOwner } from '@canopy/protocol/resource-owner';
import {
  createCloudRunDefinitionGet,
  type CloudRunDefinitionRow,
} from '../cloud-run-definitions';
import {
  CLOUD_RUN_DELEGATED_CHILDREN_MAX,
  CLOUD_RUN_DELEGATED_TREE_MAX,
  CLOUD_RUN_WAITING_REASONS,
  CLOUD_RUNS_STOPPED_CODE,
  CloudRunStartParamsSchema,
  cloudRunDelegatedQueueKey,
  isCloudRunDelegatedQueueKey,
  cloudRunLaunchEvent,
  createCloudRunService,
  type CloudRunChildStartRequest,
  type CloudRunServiceDeps,
  type CloudRunStartParams,
  type CloudRunStartRequest,
  type CloudRunStore,
} from '../cloud-run-service';
import type { CloudRunPlanStore } from '../cloud-run-plans';
import {
  WORKFLOW_SNAPSHOT_DEFINITION_PREFIX,
  withWorkflowSnapshots,
  workflowSnapshotDefinitionId,
} from '../cloud-run-workflow-snapshots';
import { cloudRunChildStartOf } from '../cloud-run-child-start';
import { cloudRunProjectDefinitionRead } from '../cloud-run-project-definitions';
import {
  CLOUD_RUN_WORKTREE_PREPARING_RETRY_MS,
  cloudRunCheckoutCreateKey,
  cloudRunCreateRefusal,
  cloudRunCheckoutResolver,
  cloudRunWorktreePreparing,
  type CloudRunCheckoutSource,
  type CloudRunCheckoutWorktree,
} from '../cloud-run-checkout';
import {
  cloudRunLocationResolver,
  type CloudRunCheckout,
  type CloudRunLocationSource,
} from '../cloud-run-location';
import {
  cloudRunModelCheck,
  type CloudModelChoiceKey,
  type CloudModelChoiceStore,
  type SavedCloudModelChoices,
} from '../cloud-run-models';
import type { CanopyOrgEnforcedSettings } from '@canopy/protocol';
import type {
  CloudModelOption,
  CloudModelPreflightResult,
} from '@canopy/protocol/canopy-core';
import {
  webCorePipelineDataDefinitionIdOf,
  type WebCoreAdmissionEntry,
  type WebCoreOperationView,
} from '../run-records';
import { outcome, webCoreTestSession } from './outcome';
import {
  CLOUD_RUN_START_UNCERTAIN,
  launchCloudPipelineRun,
} from '@canopy/app-state/cloud-pipeline-runs';
import type { CoreCoworkInvoker } from '@canopy/app-state/core-cowork';
import { isUnknownKeyedWriteOutcome } from '@canopy/protocol/canopy-core';
import { GitHubCloudConnectionError } from '@/lib/github/cloud-connection-errors';
import { checkoutRefusal } from '../cloud-run-location-source';
import { WebCoreError } from '../operations';

const CLOUD_RUN_REFUSED_CODE = 'core.pipeline.cloudRunRefused';

const GIB = 1024 * 1024 * 1024;
const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const SHARED_ID = '00000000-0000-4000-8000-0000000000f1';
const DIGEST = `pp:v1:${'A'.repeat(43)}`;

const SHELL_ONLY = `name: Hello
scope: global
on: dispatch
jobs:
  hello:
    steps:
      - run: echo hello
`;

/** An in-memory `CloudRunStore` with the run records' semantics. */
/** `cap` stands in for the account caps the production store reads. */
function memoryStore(cap: (queueKey: string) => number): CloudRunStore & {
  readonly operations: Map<string, WebCoreOperationView>;
} {
  const operations = new Map<string, WebCoreOperationView>();
  const receipts = new Map<string, { id: string; fingerprint: string }>();
  const entries = new Map<string, WebCoreAdmissionEntry>();
  let clock = 0;
  const receiptKey = (caller: string, kind: string, key: string): string =>
    `${caller}\u0000${kind}\u0000${key}`;
  return {
    operations,
    async findByReceipt({ caller, kind, idempotencyKey }) {
      const found = receipts.get(receiptKey(caller, kind, idempotencyKey));
      if (!found) return null;
      const operation = operations.get(found.id);
      return operation ? { operation, fingerprint: found.fingerprint } : null;
    },
    async create(input) {
      const key =
        input.receipt &&
        receiptKey(
          input.receipt.caller,
          input.kind,
          input.receipt.idempotencyKey,
        );
      const recorded = key === undefined ? undefined : receipts.get(key);
      if (recorded) {
        const operation = operations.get(recorded.id);
        if (operation) return { operation, created: false };
      }
      // As the run records do: the caller's id, else a generated one.
      const operationId = input.operationId ?? randomUUID();
      const now = (input.now ?? new Date()).toISOString();
      const view: WebCoreOperationView = {
        record: {
          operationId,
          kind: input.kind,
          status: input.status ?? 'queued',
          revision: 1,
          parentOperationId: input.parentOperationId ?? null,
          rootOperationId:
            (input.parentOperationId === undefined
              ? undefined
              : operations.get(input.parentOperationId)?.record
                  .rootOperationId) ?? operationId,
          authorityId: null,
          executionTargetId: null,
          runtimeDelegationId: null,
          scope: input.scope,
          origin: input.origin,
          owner: input.owner,
          receipt: {
            idempotencyKey: input.receipt?.idempotencyKey ?? null,
            acceptedAt: now,
            outcome: 'pending',
          },
          createdAt: now,
          updatedAt: now,
          completedAt: null,
          progress: null,
          outcome: null,
          error: null,
          cancellation: null,
          restart: null,
        },
        statusReason: null,
        initiatorId: input.initiatorId,
        definition: input.definition ?? null,
        startParams: input.startParams ?? null,
        retainUntil: null,
      };
      operations.set(operationId, view);
      if (key !== undefined && input.receipt)
        receipts.set(key, {
          id: operationId,
          fingerprint: input.receipt.fingerprint,
        });
      return { operation: view, created: true };
    },
    async get(operationId) {
      return operations.get(operationId) ?? null;
    },
    async update(input) {
      const current = operations.get(input.operationId);
      if (!current || current.record.revision !== input.expectedRevision)
        throw new Error('conflict');
      const next: WebCoreOperationView = {
        ...current,
        record: {
          ...current.record,
          status: input.status,
          revision: current.record.revision + 1,
        },
        statusReason:
          input.statusReason === undefined
            ? current.statusReason
            : input.statusReason,
      };
      operations.set(input.operationId, next);
      return next;
    },
    async enqueue(operationId, queueKey) {
      const existing = entries.get(operationId);
      if (existing) return existing;
      clock += 1;
      const entry: WebCoreAdmissionEntry = {
        operationId,
        queueKey,
        state: 'waiting',
        enqueuedAt: new Date(clock).toISOString(),
        admittedAt: null,
        releasedAt: null,
      };
      entries.set(operationId, entry);
      return entry;
    },
    async admitWithin(queueKey) {
      const limit = cap(queueKey);
      const pool = [...entries.values()].filter(
        (entry) => entry.queueKey === queueKey,
      );
      const held = pool.filter((entry) => entry.state === 'admitted').length;
      const admitted = pool
        .filter((entry) => entry.state === 'waiting')
        .sort((a, b) => a.enqueuedAt.localeCompare(b.enqueuedAt))
        .slice(0, Math.max(0, limit - held));
      for (const entry of admitted)
        entries.set(entry.operationId, {
          ...entry,
          state: 'admitted',
          admittedAt: entry.enqueuedAt,
        });
      return admitted.map((entry) => entry.operationId);
    },
    async admission(operationId) {
      return entries.get(operationId) ?? null;
    },
    async release(operationId) {
      const entry = entries.get(operationId);
      if (!entry || entry.state === 'released') return false;
      entries.set(operationId, { ...entry, state: 'released' });
      return true;
    },
    async liveDelegated(rootOperationId) {
      return [...operations.values()].filter(
        (operation) =>
          operation.record.rootOperationId === rootOperationId &&
          !['completed', 'failed', 'cancelled'].includes(
            operation.record.status,
          ) &&
          cloudRunChildStartOf(operation)?.child.placement === 'own_sandbox',
      ).length;
    },
  };
}

function row(
  rawPipeline: string,
  owner: ResourceOwner,
  overrides: Partial<CloudRunDefinitionRow> = {},
): CloudRunDefinitionRow {
  return {
    rawPipeline,
    name: 'Hello',
    description: '',
    icon: '',
    owner,
    readable: true,
    packageDigest: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}

const ORG_A_OWNER: ResourceOwner = {
  type: 'organization',
  id: ORG_A,
  name: 'A',
};

/** The cloud catalog the harness serves (CAN-6174). */
const CATALOG: readonly CloudModelOption[] = [
  {
    modelId: 'anthropic/claude-opus-5.5',
    label: 'Opus 5.5',
    harness: 'claude',
  },
  {
    modelId: 'anthropic/claude-sonnet-5.5',
    label: 'Sonnet 5.5',
    harness: 'claude',
  },
  {
    modelId: 'anthropic/claude-haiku-5.5',
    label: 'Haiku 5.5',
    harness: 'claude',
  },
  { modelId: 'openai/gpt-6.1-terra', label: 'GPT 6.1 Terra', harness: 'codex' },
];

/** Saved model choices in memory, keyed as the Prisma unique key is. */
function memoryChoices(): CloudModelChoiceStore & {
  readonly saved: Map<string, SavedCloudModelChoices>;
} {
  const saved = new Map<string, SavedCloudModelChoices>();
  const keyOf = (key: CloudModelChoiceKey): string =>
    [key.userId, key.owner, key.definitionId, key.scheduleKey].join('\u0000');
  return {
    saved,
    async find(key) {
      return saved.get(keyOf(key)) ?? null;
    },
    async save(key, value) {
      saved.set(keyOf(key), value);
    },
  };
}

/**
 * Cloud plans in memory (CAN-6327): each plan with who may edit it and its
 * revisions, and the plan each run kept, by initiator and run.
 */
function memoryPlans(): CloudRunPlanStore & {
  readonly plans: Map<
    string,
    { editors: Set<string>; revisions: string[]; approved: boolean }
  >;
} {
  const plans = new Map<
    string,
    { editors: Set<string>; revisions: string[]; approved: boolean }
  >();
  const kept = new Map<string, string>();
  const text = (planId: string): string => {
    const revisions = plans.get(planId)?.revisions ?? [];
    return revisions[revisions.length - 1] ?? '';
  };
  return {
    plans,
    async editable(principalId, planId) {
      return plans.get(planId)?.editors.has(principalId)
        ? { planId, content: text(planId) }
        : null;
    },
    async runPlan(initiatorId, executionId) {
      const planId = kept.get(`${initiatorId}\u0000${executionId}`);
      return planId === undefined ? null : { planId, content: text(planId) };
    },
    async createRunPlan(initiatorId, executionId, content) {
      const key = `${initiatorId}\u0000${executionId}`;
      const planId = kept.get(key) ?? `plan-${executionId}`;
      kept.set(key, planId);
      plans.set(planId, {
        editors: new Set([initiatorId]),
        revisions: [content],
        approved: true,
      });
      return planId;
    },
    async revise(principalId, planId, change) {
      const plan = plans.get(planId);
      if (!plan?.editors.has(principalId)) throw new Error('not found');
      if (change.content !== undefined) plan.revisions.push(change.content);
      plan.approved ||= change.approve;
    },
  };
}

function harness(
  options: {
    enabled?: boolean;
    cap?: number;
    shared?: CloudRunDefinitionRow | null;
    sandboxLimits?: (owner: OperationOwner) => PipelineSandboxLimits | null;
    /** How the run's collections and aliases resolve (CAN-6439); none by default. */
    capabilities?: CloudRunServiceDeps['capabilities'];
    capabilityDelivery?: boolean;
    /** Projects and worktrees a run may execute in (CAN-6672). */
    locations?: CloudRunServiceDeps['locations'];
    projectDefinitions?: CloudRunServiceDeps['projectDefinitions'];
    runLocations?: CloudRunServiceDeps['runLocations'];
    /** Resolves a pushed branch to a worktree (CAN-6869). */
    checkouts?: CloudRunServiceDeps['checkouts'];
  } = {},
) {
  // An administrator's per-account caps and stopped brands (CAN-6377).
  const caps = new Map<string, number>();
  const stoppedBrands = new Set<string>();
  const store = memoryStore((queueKey) =>
    // A run's delegated children have a pool of their own (CAN-6868).
    isCloudRunDelegatedQueueKey(queueKey)
      ? CLOUD_RUN_DELEGATED_CHILDREN_MAX
      : (caps.get(queueKey) ?? options.cap ?? 5),
  );
  const choices = memoryChoices();
  const plans = memoryPlans();
  const policy: {
    settings: CanopyOrgEnforcedSettings[];
    reads: number;
    fails: boolean;
  } = { settings: [], reads: 0, fails: false };
  const sources = {
    shared:
      options.shared === undefined
        ? row(SHELL_ONLY, ORG_A_OWNER)
        : options.shared,
    curated: new Map<string, CloudRunDefinitionRow>([
      ['hello', row(SHELL_ONLY, { type: 'system' }, { packageDigest: DIGEST })],
    ]),
    sharedFails: false,
  };
  let reads = 0;
  let pressured = false;
  // A schedule's pinned workflow snapshots (CAN-6914): content hash, the
  // person and the run owners their schedules pinning it run for.
  const snapshots = new Map<
    string,
    {
      document: string;
      userExternalId: string;
      owners: string[];
      pipelineIds: string[];
    }
  >();
  const definitions = withWorkflowSnapshots(
    createCloudRunDefinitionGet({
      async shared() {
        reads += 1;
        if (sources.sharedFails) throw new Error('network');
        return sources.shared;
      },
      async curated(_brand, key) {
        reads += 1;
        return sources.curated.get(key) ?? null;
      },
    }),
    {
      async read({ contentHash, runOwner, userExternalId }) {
        reads += 1;
        const snapshot = snapshots.get(contentHash);
        if (
          snapshot === undefined ||
          snapshot.userExternalId !== userExternalId ||
          !snapshot.owners.includes(runOwner)
        )
          return null;
        return {
          document: snapshot.document,
          name: 'Morning digest',
          sourcePipelineIds: snapshot.pipelineIds,
          createdAt: new Date(Date.UTC(2026, 10, 9)),
          updatedAt: new Date(Date.UTC(2026, 10, 9)),
        };
      },
    },
  );
  const service = createCloudRunService({
    store,
    definitions,
    models: async (_userId, owner) => {
      policy.reads += 1;
      if (policy.fails) throw new Error('core unavailable');
      return cloudRunModelCheck(CATALOG, policy.settings, owner);
    },
    modelChoices: choices,
    plans,
    enabled: async () => options.enabled ?? true,
    stopped: async (brandId) => stoppedBrands.has(brandId),
    pressured: async () => pressured,
    ...(options.sandboxLimits && {
      sandboxLimits: async (owner: OperationOwner) =>
        options.sandboxLimits?.(owner) ?? null,
    }),
    capabilities:
      options.capabilities ??
      (async () => ({ ok: true as const, capabilities: null })),
    // The run supervisor (CP-19) delivers what a start records.
    capabilityDelivery: options.capabilityDelivery ?? true,
    ...(options.locations && { locations: options.locations }),
    ...(options.projectDefinitions && {
      projectDefinitions: options.projectDefinitions,
    }),
    ...(options.runLocations && { runLocations: options.runLocations }),
    ...(options.checkouts && { checkouts: options.checkouts }),
    now: () => new Date(Date.UTC(2026, 10, 10)),
  });
  return {
    store,
    choices,
    plans,
    policy,
    sources,
    service,
    snapshots,
    reads: () => reads,
    caps,
    stoppedBrands,
    setPressured(value: boolean) {
      pressured = value;
    },
  };
}

/** User 1, a member of organization A only. */
const session = {
  ...webCoreTestSession(1),
  user: {
    ...webCoreTestSession(1).user,
    organizationExternalIds: [ORG_A],
    organizationTeamExternalIds: [],
    personalOrganizationExternalId: null,
  },
};

function start(
  overrides: Partial<CloudRunStartRequest> = {},
): CloudRunStartRequest {
  return {
    definitionId: `shared:canopy-cloud:${SHARED_ID}`,
    owner: `org:${ORG_A}`,
    inputs: {},
    origin: { kind: 'client', sourceId: 'test-client' },
    idempotencyKey: randomUUID(),
    ...overrides,
  };
}

function refusal(
  result: Awaited<ReturnType<typeof outcome>>,
): CanopyErrorPayload {
  if (result.ok) throw new Error('expected a refusal');
  return result.error;
}

describe('start', () => {
  it('is unavailable while the flag is off and records nothing', async () => {
    const { service, store } = harness({ enabled: false });
    const error = refusal(await outcome(service.start(session, start())));
    expect(error.kind).toBe('capability_unavailable');
    expect(store.operations.size).toBe(0);
  });

  it('records a core.pipeline.run pinned to its definition and admits it', async () => {
    const { service } = harness();
    const result = await service.start(
      session,
      start({
        definitionId: 'curated:hello',
        owner: 'personal',
        inputs: { a: '1' },
      }),
    );
    expect(result).toMatchObject({ admission: 'admitted', replayed: false });
    expect(result.operation.record).toMatchObject({
      kind: 'core.pipeline.run',
      status: 'queued',
      owner: { kind: 'principal', id: session.principalId },
    });
    expect(result.operation.initiatorId).toBe(session.principalId);
    expect(result.operation.statusReason).toBeNull();
    expect(result.operation.definition).toEqual({
      contentHash: createHash('sha256').update(SHELL_ONLY).digest('hex'),
      packageDigest: DIGEST,
    });
    expect(result.operation.startParams).toEqual({
      version: 1,
      definitionId: 'curated:hello',
      source: 'curated',
      owner: 'personal',
      eventName: 'dispatch',
      inputs: { a: '1' },
      runScope: 'global',
      document: SHELL_ONLY,
      // A global run's default sandbox (CAN-6325).
      sandbox: { vcpus: 2, memoryBytes: 4 * GIB, source: 'scope_default' },
    });
  });

  it('records the sandbox size, raised by the hint and capped by the owner (CAN-6325)', async () => {
    const hinted = SHELL_ONLY.replace(
      'on: dispatch',
      'on: dispatch\nsandbox:\n  vcpus: 8',
    );
    const limitsFor: OperationOwner[] = [];
    const h = harness({
      shared: row(hinted, ORG_A_OWNER),
      sandboxLimits: (owner) => {
        limitsFor.push(owner);
        return { maxVcpus: 4 };
      },
    });
    const capped = await h.service.start(session, start());
    expect(capped.operation.startParams).toMatchObject({
      sandbox: { vcpus: 4, memoryBytes: 8 * GIB, source: 'organization_max' },
    });
    // The limits are the run owner's, the organization it was started for.
    expect(limitsFor).toEqual([capped.operation.record.owner]);

    const open = harness({ shared: row(hinted, ORG_A_OWNER) });
    const raised = await open.service.start(session, start());
    expect(raised.operation.startParams).toMatchObject({
      sandbox: { vcpus: 8, memoryBytes: 16 * GIB, source: 'author_hint' },
    });
    // A rerun keeps the size its source recorded.
    const rerun = await open.service.rerun(session, {
      operationId: raised.operation.record.operationId,
      idempotencyKey: 'rerun-sized',
    });
    expect(rerun.operation.startParams).toMatchObject({
      sandbox: { vcpus: 8, source: 'author_hint' },
    });
  });

  it('answers a resend from its receipt and refuses the key with another request', async () => {
    const h = harness();
    const request = start();
    const first = await h.service.start(session, request);
    const readsAfterFirst = h.reads();
    const again = await h.service.start(session, request);
    expect(again).toMatchObject({ replayed: true, admission: 'admitted' });
    expect(again.operation.record.operationId).toBe(
      first.operation.record.operationId,
    );
    expect(h.reads()).toBe(readsAfterFirst);
    const reused = refusal(
      await outcome(
        h.service.start(session, { ...request, inputs: { b: '2' } }),
      ),
    );
    expect(reused.kind).toBe('invalid_argument');
    expect(h.store.operations.size).toBe(1);
  });

  it('queues a recorded run on resend when the first start died before queueing it', async () => {
    const h = harness();
    const enqueue = h.store.enqueue;
    h.store.enqueue = () => Promise.reject(new Error('connection lost'));
    const request = start();
    await expect(h.service.start(session, request)).rejects.toThrow(
      'connection lost',
    );
    h.store.enqueue = enqueue;
    const resent = await h.service.start(session, request);
    expect(resent).toMatchObject({ replayed: true, admission: 'admitted' });
    expect(h.store.operations.size).toBe(1);
  });

  it('admits a queued run on resend when the first start died before admitting it', async () => {
    const h = harness();
    const admitWithin = h.store.admitWithin;
    h.store.admitWithin = () => Promise.reject(new Error('connection lost'));
    const request = start();
    await expect(h.service.start(session, request)).rejects.toThrow(
      'connection lost',
    );
    h.store.admitWithin = admitWithin;
    const resent = await h.service.start(session, request);
    expect(resent).toMatchObject({ replayed: true, admission: 'admitted' });
    expect(resent.operation.statusReason).toBeNull();
  });

  it('starts an on: workflow definition with the workflow event', async () => {
    const h = harness({
      shared: row(
        SHELL_ONLY.replace('on: dispatch', 'on: workflow'),
        ORG_A_OWNER,
      ),
    });
    const result = await h.service.start(session, start());
    expect(result.operation.startParams).toMatchObject({
      eventName: 'workflow',
    });
    const manual = refusal(
      await outcome(h.service.start(session, start({ eventName: 'dispatch' }))),
    );
    expect(manual).toMatchObject({
      kind: 'failed_precondition',
      code: 'core.pipeline.cloudRunRefused',
    });
  });

  it('refuses an organization the caller does not belong to', async () => {
    const { service, store } = harness();
    const error = refusal(
      await outcome(service.start(session, start({ owner: `org:${ORG_B}` }))),
    );
    expect(error).toMatchObject({
      kind: 'permission_denied',
      code: 'core.pipeline.contextMismatch',
      details: { reason: 'access-removed' },
    });
    expect(store.operations.size).toBe(0);
  });

  it('refuses an organization definition for a Personal run, as desktop does', async () => {
    const { service, store } = harness();
    const error = refusal(
      await outcome(service.start(session, start({ owner: 'personal' }))),
    );
    expect(error).toMatchObject({
      kind: 'permission_denied',
      code: 'core.pipeline.contextMismatch',
      details: { reason: 'context-mismatch' },
    });
    expect(store.operations.size).toBe(0);
  });

  it('refuses sources the web core does not serve', async () => {
    const { service } = harness();
    const error = refusal(
      await outcome(
        service.start(session, start({ definitionId: 'refine-plan' })),
      ),
    );
    expect(error).toMatchObject({
      kind: 'capability_unavailable',
      code: 'core.pipeline.sourceUnavailable',
    });
  });

  // CAN-7470: a stored package that can't be pinned is this refusal, typed,
  // so the shared keyed-write check reads it as definite. Pressed again, the
  // Run dialog's start shows its words every time, never that it couldn't
  // confirm the run started, and nothing is recorded.
  it("refuses a workflow whose package can't be pinned with its own words on every press, recording nothing", async () => {
    const { service, store } = harness({
      shared: row(SHELL_ONLY, ORG_A_OWNER, { packageDigest: 'not-a-digest' }),
    });
    const invoker: CoreCoworkInvoker = {
      request: async (method, params) => {
        if (method !== 'core.pipeline.execution.start')
          throw new Error(`${method} is not expected`);
        const answered = await outcome(
          service.start(
            session,
            start({
              idempotencyKey: String(
                Reflect.get(Object(params._meta), 'idempotencyKey'),
              ),
            }),
          ),
        );
        return answered.ok
          ? { ok: true, value: answered.result }
          : { ok: false, error: answered.error };
      },
      openStream: () => Promise.reject(new Error('no streams')),
    };
    const launch = {
      definitionId: `shared:canopy-cloud:${SHARED_ID}`,
      owner: `org:${ORG_A}`,
      idempotencyKey: randomUUID(),
    };

    for (let press = 0; press < 2; press += 1) {
      const pressed = await launchCloudPipelineRun(invoker, launch);
      expect(pressed).not.toMatchObject({ message: CLOUD_RUN_START_UNCERTAIN });
      expect(pressed).toEqual({
        kind: 'refused',
        message: "This workflow's package can't be pinned.",
        uncertain: false,
      });
    }
    const error = refusal(
      await outcome(
        service.start(
          session,
          start({ idempotencyKey: launch.idempotencyKey }),
        ),
      ),
    );
    expect(error).toMatchObject({
      kind: 'internal',
      code: 'core.pipeline.definitionInvalid',
    });
    expect(isUnknownKeyedWriteOutcome(error)).toBe(false);
    expect(store.operations.size).toBe(0);
  });
});

// CAN-6439: a run's plugin collections and model aliases resolve on the web
// core before the run is recorded; the start records them for every
// incarnation, or is refused as preflight refuses.
describe('plugin collections', () => {
  const COLLECTION_DOCUMENT = `name: Collections
scope: global
on: dispatch
plugin_collections:
  - id: tools
    name: Tools
    defaults:
      - { type: skill, source: { type: builtin, id: app }, skill_name: canopy-config, required: true }
model_aliases:
  - { id: fast, name: Fast, defaults: { base: sonnet, plugin_collection_id: tools } }
jobs:
  j:
    steps:
      - uses: builtin/agent-prompt
        with: { prompt: x, model: fast }
`;
  const RECORDED = {
    collections: {
      tools: {
        digest: null,
        snapshot: {
          selections: {
            collectionIds: [],
            skillRefs: [
              { sourceId: 'builtin:app', skillName: 'canopy-config' },
            ],
            pluginRefs: [],
            mcpServerRefs: [],
          },
          missingOptionalDefaults: [],
          unresolvedRequiredDefaults: [],
        },
      },
    },
    modelAliases: { fast: { base: 'sonnet', plugins: true } },
  };

  it("records the run's resolved collections and aliases in its start, resolved as the starter for the run owner", async () => {
    const callers: unknown[] = [];
    const h = harness({
      shared: row(COLLECTION_DOCUMENT, ORG_A_OWNER),
      capabilities: async (caller, pipeline) => {
        callers.push(caller);
        expect(pipeline.plugin_collections?.[0]?.id).toBe('tools');
        return { ok: true, capabilities: RECORDED };
      },
    });
    const result = await h.service.start(session, start());
    expect(callers).toEqual([
      {
        principalId: session.principalId,
        brandId: session.brandId,
        runOwner: { kind: 'organization', organizationId: ORG_A },
      },
    ]);
    const recorded = CloudRunStartParamsSchema.parse(
      result.operation.startParams,
    );
    expect(recorded.capabilities).toEqual(RECORDED);
  });

  it('refuses a run with collections or aliases while nothing delivers them to its runner', async () => {
    const h = harness({
      shared: row(COLLECTION_DOCUMENT, ORG_A_OWNER),
      capabilities: async () => ({ ok: true, capabilities: RECORDED }),
      capabilityDelivery: false,
    });
    const error = refusal(await outcome(h.service.start(session, start())));
    expect(error).toMatchObject({
      kind: 'failed_precondition',
      code: 'core.pipeline.cloudRunRefused',
      details: {
        refusals: [
          expect.objectContaining({
            reason: 'plugin_collections',
            parityId: 'CP-19',
          }),
          expect.objectContaining({ reason: 'model_alias', parityId: 'CP-19' }),
        ],
      },
    });
    expect(h.store.operations.size).toBe(0);
  });

  it("refuses a run whose collection the cloud can't provide before recording it", async () => {
    const h = harness({
      shared: row(COLLECTION_DOCUMENT, ORG_A_OWNER),
      capabilities: async () => ({
        ok: false,
        refusals: [
          {
            reason: 'plugin_collections',
            parityId: 'R10',
            message: 'frontend-design is installed only on this computer.',
          },
        ],
      }),
    });
    const error = refusal(await outcome(h.service.start(session, start())));
    expect(error).toMatchObject({
      kind: 'failed_precondition',
      code: 'core.pipeline.cloudRunRefused',
      details: {
        refusals: [
          expect.objectContaining({
            reason: 'plugin_collections',
            parityId: 'R10',
          }),
        ],
      },
    });
    expect(h.store.operations.size).toBe(0);
  });

  it('answers a resolution that could not complete as retryable, recording nothing', async () => {
    const h = harness({
      shared: row(COLLECTION_DOCUMENT, ORG_A_OWNER),
      capabilities: async () => {
        throw new Error('catalog unavailable');
      },
    });
    const error = refusal(await outcome(h.service.start(session, start())));
    expect(error).toMatchObject({
      kind: 'unavailable',
      retry: { kind: 'same_request' },
    });
    expect(h.store.operations.size).toBe(0);
  });
});

describe('preflight', () => {
  it('refuses every unportable step with a typed reason before recording the run', async () => {
    const h = harness({
      shared: row(
        `name: Unportable
scope: global
on: dispatch
local_state: [cache.db]
plugin_collections: [{ id: tools, name: Tools, defaults: [] }]
jobs:
  build:
    steps:
      - run: console.log(1)
        shell: tsx
      - uses: builtin/run-pipeline
        target: { scope: directory, path: sub }
      - uses: builtin/git-commit-push
      - uses: \${{ inputs.action }}
      - uses: builtin/condenser
        with: { plugin_collection_id: tools }
      - uses: builtin/send-agent-message
        with: { project_id: p, attachment_paths: /Users/author/a.txt }
      - uses: builtin/create-bot-entry
      - run: Get-Item .
        shell: pwsh
      - run: ls
        working_directory: ../../outside
      - uses: ./actions/local
      - uses: builtin/memory
        with: { operation: get, key: k, db_path: /Users/author/memory.db }
      - uses: builtin/memory-write
        with: { file: ~/notes/journal.jsonl, step_id: s }
      - uses: builtin/memory-read
        with: { file: notes/journal.jsonl }
`,
        ORG_A_OWNER,
      ),
    });
    const error = refusal(await outcome(h.service.start(session, start())));
    expect(error).toMatchObject({
      kind: 'failed_precondition',
      code: 'core.pipeline.cloudRunRefused',
    });
    expect(error.details).toEqual({
      refusals: [
        expect.objectContaining({ reason: 'local_state', parityId: 'R8' }),
        // Step 0, a tsx step, runs with the runner's staged tsx (CAN-6316 G1).
        expect.objectContaining({
          reason: 'child_pipeline',
          parityId: 'G2',
          stepIndex: 1,
        }),
        // A commit runs in a folder or worktree (CAN-6739); a global run
        // has no checkout to commit in.
        expect.objectContaining({
          reason: 'action_scope',
          parityId: 'CP-29',
          stepIndex: 2,
        }),
        expect.objectContaining({
          reason: 'dynamic_action',
          parityId: 'G4',
          stepIndex: 3,
        }),
        expect.objectContaining({
          reason: 'plugin_collections',
          parityId: 'CP-25',
          stepIndex: 4,
        }),
        // A desktop task's files never leave it (R11); a step's own
        // attachments cross as copies since CAN-6857 (G6 lifted).
        expect.objectContaining({
          reason: 'host_paths',
          parityId: 'R11',
          stepIndex: 5,
        }),
        expect.objectContaining({
          reason: 'orchestrator',
          parityId: 'R4',
          stepIndex: 6,
        }),
        expect.objectContaining({
          reason: 'windows_shell',
          parityId: 'R7',
          stepIndex: 7,
        }),
        expect.objectContaining({
          reason: 'desktop_path',
          parityId: 'R5',
          stepIndex: 8,
        }),
        expect.objectContaining({
          reason: 'unresolved_action',
          parityId: 'CP-29',
          stepIndex: 9,
        }),
        // Memory files on the author's computer can't be kept (CAN-6317);
        // one inside the run folder is kept with the pipeline's data.
        expect.objectContaining({
          reason: 'desktop_path',
          parityId: 'R5',
          stepIndex: 10,
          uses: 'builtin/memory',
        }),
        expect.objectContaining({
          reason: 'desktop_path',
          parityId: 'R5',
          stepIndex: 11,
          uses: 'builtin/memory-write',
        }),
      ],
    });
    expect(h.store.operations.size).toBe(0);
  });

  it('admits a folder that climbs back inside the run folder', async () => {
    const h = harness({
      shared: row(
        SHELL_ONLY.replace(
          '      - run: echo hello',
          '      - run: echo hello\n        working_directory: tools/../scripts',
        ),
        ORG_A_OWNER,
      ),
    });
    expect((await h.service.start(session, start())).admission).toBe(
      'admitted',
    );
  });

  it('refuses an expression model and a workflow that is not global', async () => {
    const h = harness({
      shared: row(
        `name: Models
on: dispatch
jobs:
  ask:
    steps:
      - uses: builtin/agent-prompt
        with: { model: '\${{ inputs.model }}', prompt: hi }
`,
        ORG_A_OWNER,
      ),
    });
    const error = refusal(await outcome(h.service.start(session, start())));
    expect(error.details).toEqual({
      refusals: [
        expect.objectContaining({ reason: 'run_scope' }),
        expect.objectContaining({ reason: 'dynamic_model', parityId: 'G4' }),
      ],
    });
  });
});

describe('admission', () => {
  it('queues past the per-account cap and admits the oldest when a slot frees', async () => {
    const h = harness({ cap: 2 });
    const first = await h.service.start(session, start());
    await h.service.start(session, start());
    const third = await h.service.start(session, start());
    const fourth = await h.service.start(session, start());
    expect(third).toMatchObject({ admission: 'waiting' });
    expect(third.operation.statusReason).toBe(CLOUD_RUN_WAITING_REASONS.limit);
    expect(fourth.admission).toBe('waiting');

    // Another account has its own slots.
    const personal = await h.service.start(
      session,
      start({ definitionId: 'curated:hello', owner: 'personal' }),
    );
    expect(personal.admission).toBe('admitted');

    const thirdId = third.operation.record.operationId;
    expect(await h.service.release(first.operation.record.operationId)).toEqual(
      [thirdId],
    );
    expect((await h.store.admission(thirdId))?.state).toBe('admitted');
    expect((await h.store.get(thirdId))?.statusReason).toBeNull();
    expect(
      (await h.store.admission(fourth.operation.record.operationId))?.state,
    ).toBe('waiting');
  });

  it("admits an account's waiting runs once an administrator raises its cap (CAN-6377)", async () => {
    const h = harness({ cap: 1 });
    await h.service.start(session, start());
    const second = await h.service.start(session, start());
    const third = await h.service.start(session, start());
    expect(second.admission).toBe('waiting');
    const queueKey = `organization:${ORG_A}`;
    // Nothing moves until the queue is drained under the new cap.
    h.caps.set(queueKey, 2);
    expect(await h.service.admitWaiting(queueKey)).toEqual([
      second.operation.record.operationId,
    ]);
    expect(
      (await h.store.get(second.operation.record.operationId))?.statusReason,
    ).toBeNull();
    expect(
      (await h.store.admission(third.operation.record.operationId))?.state,
    ).toBe('waiting');
    // A cap of zero holds every new run of the account in the queue.
    h.caps.set(queueKey, 0);
    const held = await h.service.start(session, start());
    expect(held.admission).toBe('waiting');
    expect(await h.service.admitWaiting(queueKey)).toEqual([]);
  });

  it("refuses new runs and replays while the brand's kill switch is on (CAN-6377)", async () => {
    const h = harness();
    const before = await h.service.start(session, start());
    const operationId = before.operation.record.operationId;
    h.stoppedBrands.add(session.brandId);
    expect(refusal(await outcome(h.service.start(session, start())))).toEqual(
      expect.objectContaining({
        kind: 'capability_unavailable',
        code: CLOUD_RUNS_STOPPED_CODE,
      }),
    );
    for (const control of ['resume', 'retry', 'rerun'] as const)
      expect(
        refusal(
          await outcome(
            h.service.authorizeReplay(session, { operationId, control }),
          ),
        ).code,
      ).toBe(CLOUD_RUNS_STOPPED_CODE);
    expect(
      refusal(
        await outcome(
          h.service.rerun(session, { operationId, idempotencyKey: 'stopped' }),
        ),
      ).code,
    ).toBe(CLOUD_RUNS_STOPPED_CODE);
    // The run recorded before keeps its slot; another brand still starts.
    expect((await h.store.admission(operationId))?.state).toBe('admitted');
    expect(
      (await h.service.start({ ...session, brandId: 'unstoppable' }, start()))
        .admission,
    ).toBe('admitted');
    h.stoppedBrands.delete(session.brandId);
    expect((await h.service.start(session, start())).admission).toBe(
      'admitted',
    );
  });

  it('leaves no waiting reason on runs that concurrent starts admitted', async () => {
    const h = harness({ cap: 3 });
    const results = await Promise.all([
      h.service.start(session, start()),
      h.service.start(session, start()),
      h.service.start(session, start()),
    ]);
    for (const result of results) {
      const operationId = result.operation.record.operationId;
      expect((await h.store.admission(operationId))?.state).toBe('admitted');
      expect((await h.store.get(operationId))?.statusReason).toBeNull();
    }
  });

  it('leaves no waiting reason when a resend read its run as waiting just before it was admitted', async () => {
    const h = harness();
    const request = start();
    const first = await h.service.start(session, request);
    const operationId = first.operation.record.operationId;
    // The resend reads the entry as waiting, then the first start admits it.
    const admission = h.store.admission;
    let stale = true;
    h.store.admission = async (id) => {
      const entry = await admission(id);
      if (!stale || entry === null) return entry;
      stale = false;
      return { ...entry, state: 'waiting' };
    };
    const resent = await h.service.start(session, request);
    expect(resent).toMatchObject({ replayed: true, admission: 'admitted' });
    expect((await h.store.get(operationId))?.statusReason).toBeNull();
  });

  it('holds every start in the queue under pressure and admits once it clears', async () => {
    const h = harness();
    h.setPressured(true);
    const held = await h.service.start(session, start());
    expect(held.admission).toBe('waiting');
    expect(held.operation.statusReason).toBe(
      CLOUD_RUN_WAITING_REASONS.pressure,
    );
    const other = await h.service.start(session, start());
    expect(await h.service.release(other.operation.record.operationId)).toEqual(
      [],
    );
    h.setPressured(false);
    const next = await h.service.start(session, start());
    expect(next.admission).toBe('admitted');
    expect(
      (await h.store.admission(held.operation.record.operationId))?.state,
    ).toBe('admitted');
  });
});

describe("a schedule's workflow snapshot (CAN-6914)", () => {
  const hash = createHash('sha256').update(SHELL_ONLY).digest('hex');
  const snapshotId = (
    sourcePipelineId = 'morning-digest',
    contentHash = hash,
  ) =>
    workflowSnapshotDefinitionId({
      userExternalId: session.user.externalId,
      sourcePipelineId,
      contentHash,
    });

  it("starts the person's pinned snapshot for a run owner their schedule runs for", async () => {
    const h = harness();
    h.snapshots.set(hash, {
      document: SHELL_ONLY,
      userExternalId: session.user.externalId,
      owners: [`org:${ORG_A}`],
      pipelineIds: ['morning-digest'],
    });
    const result = await h.service.start(
      session,
      start({ definitionId: snapshotId() }),
    );
    expect(result.admission).toBe('admitted');
    expect(result.operation.definition).toEqual({
      contentHash: hash,
      packageDigest: null,
    });
    expect(result.operation.startParams).toMatchObject({
      definitionId: snapshotId(),
      source: 'user',
      document: SHELL_ONLY,
    });

    // The schedule pinning it was deleted: its run replays what it pinned.
    h.snapshots.clear();
    const replay = await h.service.authorizeReplay(session, {
      operationId: result.operation.record.operationId,
      control: 'rerun',
    });
    expect(replay.start.document).toBe(SHELL_ONLY);
  });

  it("keeps the desktop pipeline's data across the workflow's revisions", () => {
    const revised = createHash('sha256').update('revised').digest('hex');
    const dataOf = (definitionId: string) =>
      webCorePipelineDataDefinitionIdOf({ definitionId, source: 'user' });
    expect(dataOf(snapshotId('morning-digest', revised))).toEqual(
      dataOf(snapshotId()),
    );
    expect(dataOf(snapshotId('evening-digest'))).not.toEqual(
      dataOf(snapshotId()),
    );
    // A delegated child of a snapshot root keeps its own data by its id.
    expect(dataOf('child:summarize')).toEqual({
      source: 'user',
      definitionId: 'child:summarize',
    });
  });

  it('reads as missing for another person, another owner, another pipeline, or a malformed id', async () => {
    const h = harness();
    h.snapshots.set(hash, {
      document: SHELL_ONLY,
      userExternalId: session.user.externalId,
      owners: ['personal'],
      pipelineIds: ['morning-digest'],
    });
    for (const request of [
      start({ definitionId: snapshotId() }),
      start({ definitionId: snapshotId('evening-digest'), owner: 'personal' }),
      start({ definitionId: `${WORKFLOW_SNAPSHOT_DEFINITION_PREFIX}${hash}` }),
    ]) {
      const error = refusal(await outcome(h.service.start(session, request)));
      expect(error.code).toBe('core.pipeline.definitionNotFound');
    }
    const other = {
      ...webCoreTestSession(2),
      user: {
        ...webCoreTestSession(2).user,
        organizationExternalIds: [],
        organizationTeamExternalIds: [],
        personalOrganizationExternalId: null,
      },
    };
    const error = refusal(
      await outcome(
        h.service.start(
          other,
          start({
            definitionId: workflowSnapshotDefinitionId({
              userExternalId: other.user.externalId,
              sourcePipelineId: 'morning-digest',
              contentHash: hash,
            }),
            owner: 'personal',
          }),
        ),
      ),
    );
    expect(error.code).toBe('core.pipeline.definitionNotFound');
    expect(h.store.operations.size).toBe(0);
  });
});

describe('replay', () => {
  it('runs the pinned snapshot and is blocked once the shared owner changes', async () => {
    const h = harness();
    const { operation } = await h.service.start(session, start());
    const operationId = operation.record.operationId;

    // The share was edited since: replay still runs what was pinned.
    h.sources.shared = row(`${SHELL_ONLY}# edited\n`, ORG_A_OWNER);
    const allowed = await h.service.authorizeReplay(session, {
      operationId,
      control: 'resume',
    });
    expect(allowed.start.document).toBe(SHELL_ONLY);
    expect(allowed.pin).toEqual(operation.definition);

    // A lookup that cannot complete leaves the run resumable.
    h.sources.sharedFails = true;
    const transient = refusal(
      await outcome(
        h.service.authorizeReplay(session, { operationId, control: 'retry' }),
      ),
    );
    expect(transient).toMatchObject({
      kind: 'unavailable',
      code: 'core.pipeline.sourceUnavailable',
      retry: { kind: 'same_request' },
    });
    h.sources.sharedFails = false;

    // The share moved to organization B, which the run does not belong to.
    h.sources.shared = row(SHELL_ONLY, {
      type: 'organization',
      id: ORG_B,
      name: 'B',
    });
    for (const control of ['resume', 'retry', 'rerun'] as const) {
      const denied = refusal(
        await outcome(
          h.service.authorizeReplay(session, { operationId, control }),
        ),
      );
      expect(denied).toMatchObject({
        kind: 'permission_denied',
        code: 'core.pipeline.contextMismatch',
        details: { reason: 'context-mismatch' },
      });
    }

    // The share was deleted.
    h.sources.shared = null;
    const removed = refusal(
      await outcome(
        h.service.authorizeReplay(session, { operationId, control: 'resume' }),
      ),
    );
    expect(removed.code).toBe('core.pipeline.definitionNotFound');
  });

  it('reruns the pinned snapshot as a new run, once per key (CAN-6214)', async () => {
    const h = harness();
    const { operation } = await h.service.start(session, start());
    const operationId = operation.record.operationId;
    // The share was edited since: the rerun still runs what was pinned.
    h.sources.shared = row(`${SHELL_ONLY}# edited\n`, ORG_A_OWNER);
    const newOperationId = randomUUID();
    const rerun = await h.service.rerun(session, {
      operationId,
      newOperationId,
      idempotencyKey: 'rerun-1',
    });
    expect(rerun.replayed).toBe(false);
    expect(rerun.operation.record).toMatchObject({
      operationId: newOperationId,
      kind: 'core.pipeline.run',
      owner: operation.record.owner,
    });
    expect(rerun.operation.definition).toEqual(operation.definition);
    expect(rerun.operation.startParams).toMatchObject({
      document: SHELL_ONLY,
      rerunSourceId: operationId,
    });
    expect(rerun.admission).toBe('admitted');
    // A resend answers the same run; the key with another target is refused.
    const again = await h.service.rerun(session, {
      operationId,
      newOperationId,
      idempotencyKey: 'rerun-1',
    });
    expect(again.replayed).toBe(true);
    expect(again.operation.record.operationId).toBe(newOperationId);
    expect(
      refusal(
        await outcome(
          h.service.rerun(session, {
            operationId,
            newOperationId: randomUUID(),
            idempotencyKey: 'rerun-1',
          }),
        ),
      ).kind,
    ).toBe('invalid_argument');
    expect(
      refusal(
        await outcome(
          h.service.rerun(session, {
            operationId,
            newOperationId: 'not-a-uuid',
            idempotencyKey: 'rerun-2',
          }),
        ),
      ).kind,
    ).toBe('invalid_argument');
    // A key as long as a control's request id may be still fits the receipt.
    const long = await h.service.rerun(session, {
      operationId,
      idempotencyKey: 'k'.repeat(512),
    });
    expect(
      long.operation.record.receipt.idempotencyKey?.length,
    ).toBeLessThanOrEqual(512);
    // The replay fence applies: a share that moved away blocks the rerun.
    h.sources.shared = row(SHELL_ONLY, {
      type: 'organization',
      id: ORG_B,
      name: 'B',
    });
    expect(
      refusal(
        await outcome(
          h.service.rerun(session, { operationId, idempotencyKey: 'rerun-3' }),
        ),
      ),
    ).toMatchObject({
      kind: 'permission_denied',
      code: 'core.pipeline.contextMismatch',
    });
  });

  it('records the agent chat that started a run, and a rerun as the person’s (CAN-6339)', async () => {
    const { cloudRunDetail, cloudRunExecution } =
      await import('../cloud-run-projection');
    const chat = {
      projectId: randomUUID(),
      worktreeId: randomUUID(),
      chatId: randomUUID(),
    };
    const initiation = (operation: WebCoreOperationView) =>
      cloudRunDetail(operation, cloudRunExecution(operation, null), null, [])
        .initiation;
    const h = harness();
    const request = start({ agent: chat });
    const { operation } = await h.service.start(session, request);
    expect(operation.startParams).toMatchObject({ agentOrigin: chat });
    expect(initiation(operation)).toMatchObject({
      source: 'app_advisor',
      initiator: { kind: 'agent', chat },
    });
    // Its runner's launch carries no agent yet; the recorded one wins.
    const { runnerDetail } = await import('./cloud-run-fixtures');
    const reported = cloudRunDetail(
      operation,
      cloudRunExecution(operation, null),
      runnerDetail(),
      [],
    );
    expect(reported.initiation).toMatchObject({
      source: 'app_advisor',
      initiator: { kind: 'agent', chat },
    });
    // The agent is part of the request its key records.
    expect(
      refusal(
        await outcome(
          h.service.start(session, {
            ...request,
            agent: { ...chat, chatId: randomUUID() },
          }),
        ),
      ).kind,
    ).toBe('invalid_argument');
    const rerun = await h.service.rerun(session, {
      operationId: operation.record.operationId,
      idempotencyKey: 'rerun-agent',
    });
    expect(rerun.operation.startParams).not.toHaveProperty('agentOrigin');
    expect(initiation(rerun.operation)).toMatchObject({
      source: 'user',
      initiator: { kind: 'user' },
    });
  });

  it('reports the chat a wire caller started a run from, never as its agent origin (CAN-6391)', async () => {
    const { cloudRunDetail, cloudRunExecution } =
      await import('../cloud-run-projection');
    const { runnerDetail } = await import('./cloud-run-fixtures');
    const chat = {
      projectId: 'desktop-project',
      worktreeId: 'desktop-task',
      chatId: 'desktop-chat',
    };
    const h = harness();
    const request = start({ callerChat: chat });
    const { operation } = await h.service.start(session, request);
    expect(operation.startParams).toMatchObject({ callerChat: chat });
    expect(operation.startParams).not.toHaveProperty('agentOrigin');
    // Reported as the run's agent initiator, whatever its runner reports.
    expect(
      cloudRunDetail(
        operation,
        cloudRunExecution(operation, null),
        runnerDetail(),
        [],
      ).initiation,
    ).toMatchObject({
      source: 'app_advisor',
      initiator: { kind: 'agent', chat },
    });
    // Part of the request its key records.
    expect(
      refusal(
        await outcome(
          h.service.start(session, {
            ...request,
            callerChat: { ...chat, chatId: 'another-chat' },
          }),
        ),
      ).kind,
    ).toBe('invalid_argument');
    const rerun = await h.service.rerun(session, {
      operationId: operation.record.operationId,
      idempotencyKey: 'rerun-caller-chat',
    });
    expect(rerun.operation.startParams).not.toHaveProperty('callerChat');
  });

  it('refuses a caller who has left the run owner organization', async () => {
    const h = harness();
    const { operation } = await h.service.start(session, start());
    const departed = {
      ...session,
      user: { ...session.user, organizationExternalIds: [] },
    };
    const denied = refusal(
      await outcome(
        h.service.authorizeReplay(departed, {
          operationId: operation.record.operationId,
          control: 'resume',
        }),
      ),
    );
    expect(denied).toMatchObject({
      kind: 'permission_denied',
      details: { reason: 'access-removed' },
    });
  });
});

// CAN-6174 (plan CP-26): model steps a cloud run can't run as written are
// listed with cloud alternatives, and run only with a model the user
// confirmed, saved per workflow and per schedule until the definition or the
// run owner's model policy changes. Nothing is substituted silently.
describe('model preflight', () => {
  const AGENTS = `name: Agents
scope: global
on: dispatch
jobs:
  work:
    steps:
      - name: Cursor
        uses: builtin/agent-prompt
        with: { prompt: x, model: 'cursor:gpt-5' }
      - uses: builtin/agent-prompt
        with: { prompt: x, model: 'copilot:gpt-5' }
      - uses: builtin/agent-prompt
        with: { prompt: x, model: 'opencode:openai%2Fgpt-5' }
      - uses: builtin/agent-resume
        with: { prompt: x, model: ollama-llama3 }
      - uses: builtin/agent-prompt
        with: { prompt: x, model: gpt-6-astra }
      - uses: builtin/agent-prompt
        with: { prompt: x, model: sonnet }
      - uses: builtin/agent-loop
        with: { prompt: x, model: gpt-6.1-terra }
      - uses: builtin/agent-prompt
        with: { prompt: x }
      - run: echo done
`;

  const ORG_POLICY: CanopyOrgEnforcedSettings = {
    organizationId: ORG_A,
    organizationName: 'A',
    policies: [
      {
        kind: 'model-policy',
        blockedModelIds: ['anthropic/claude-sonnet-5.5'],
        reviewedModelIds: CATALOG.map((model) => model.modelId),
      },
    ],
  };

  function agents(document = AGENTS) {
    const h = harness({ shared: row(document, ORG_A_OWNER) });
    h.policy.settings = [ORG_POLICY];
    return h;
  }

  const definition = {
    definitionId: `shared:canopy-cloud:${SHARED_ID}`,
    owner: `org:${ORG_A}`,
  };

  /** A confirmed choice for every item: its first listed alternative. */
  function choicesOf(
    items: readonly { itemKey: string; alternatives: { modelId: string }[] }[],
  ) {
    return items.map((item) => ({
      itemKey: item.itemKey,
      modelId: item.alternatives[0]?.modelId ?? 'none',
    }));
  }

  /** What a start carries once the user confirmed every item of `shown`. */
  function confirmAll(shown: CloudModelPreflightResult) {
    return {
      definitionHash: shown.definitionHash,
      policyFingerprint: shown.policyFingerprint,
      choices: choicesOf(shown.items),
    };
  }

  it('lists every model step the cloud cannot run, with its reason and alternatives', async () => {
    const h = agents();
    const result = await h.service.preflightModels(session, definition);
    expect(result).toMatchObject({ saved: 'none', scheduleId: null });
    expect(
      result.items.map((item) => [
        item.itemKey,
        item.reason,
        item.parityId,
        item.harness,
      ]),
    ).toEqual([
      ['work#0', 'local_harness', 'R2', 'cursor'],
      ['work#1', 'local_harness', 'R2', 'copilot'],
      ['work#2', 'local_harness', 'R2', 'opencode'],
      ['work#3', 'local_model', 'R3', 'ollama'],
      ['work#4', 'subscription_model', 'R1', undefined],
      ['work#5', 'blocked_model', 'CP-68', 'claude'],
      ['work#6', 'action_harness', 'CP-24', 'codex'],
    ]);
    expect(result.items[0]?.message).toBe(
      'This step uses Cursor, which only runs on your computer.',
    );
    expect(result.items[0]?.stepName).toBe('Cursor');
    const ids = (index: number) =>
      result.items[index]?.alternatives.map((option) => option.modelId);
    // Never the blocked model, and only harnesses the action runs.
    expect(ids(0)).toEqual([
      'anthropic/claude-opus-5.5',
      'anthropic/claude-haiku-5.5',
      'openai/gpt-6.1-terra',
    ]);
    expect(ids(5)).toEqual([
      'anthropic/claude-opus-5.5',
      'anthropic/claude-haiku-5.5',
      'openai/gpt-6.1-terra',
    ]);
    expect(ids(6)).toEqual([
      'anthropic/claude-opus-5.5',
      'anthropic/claude-haiku-5.5',
    ]);
    // Personal runs have no organization policy, so the model is allowed.
    h.sources.curated.set('hello', row(AGENTS, { type: 'system' }));
    const own = await h.service.preflightModels(session, {
      definitionId: 'curated:hello',
      owner: 'personal',
    });
    expect(own.items.map((item) => item.reason)).not.toContain('blocked_model');
    expect(own.items).toHaveLength(result.items.length - 1);
  });

  it('refuses a start until every listed step has a confirmed model, recording and saving nothing', async () => {
    const h = agents();
    const shown = await h.service.preflightModels(session, definition);
    const all = choicesOf(shown.items);
    for (const choices of [
      undefined,
      [],
      all.slice(1),
      // A model the item does not list: the blocked one, and the step's own.
      all.map((choice, index) =>
        index === 5
          ? { ...choice, modelId: 'anthropic/claude-sonnet-5.5' }
          : choice,
      ),
      all.map((choice, index) =>
        index === 6 ? { ...choice, modelId: 'openai/gpt-6.1-terra' } : choice,
      ),
      // Two answers for one step, and an answer for a step with no item.
      [...all, { itemKey: 'work#0', modelId: 'anthropic/claude-haiku-5.5' }],
      [...all, { itemKey: 'work#7', modelId: 'anthropic/claude-haiku-5.5' }],
    ]) {
      const error = refusal(
        await outcome(
          h.service.start(
            session,
            start({
              modelChoices:
                choices === undefined
                  ? undefined
                  : { ...confirmAll(shown), choices },
            }),
          ),
        ),
      );
      expect(error).toMatchObject({
        kind: 'failed_precondition',
        code: 'core.pipeline.cloudModelsUnconfirmed',
        details: { saved: 'none' },
      });
    }
    expect(h.store.operations.size).toBe(0);
    expect(h.choices.saved.size).toBe(0);
  });

  it.each(['agent-loop', 'parallel-agents'])(
    'runs the confirmed models for %s, saves them and reuses them on the next run',
    async (action) => {
      const source = AGENTS.replace('builtin/agent-loop', `builtin/${action}`);
      const h = agents(source);
      const shown = await h.service.preflightModels(session, definition);
      const { items, definitionHash } = shown;
      const modelChoices = confirmAll(shown);
      const first = await h.service.start(session, start({ modelChoices }));
      const params = first.operation.startParams;
      if (
        params === null ||
        typeof params !== 'object' ||
        Array.isArray(params)
      )
        throw new Error('expected start params');
      const document = String(params.document);
      expect(document).not.toBe(source);
      expect(params.definitionContentHash).toBe(definitionHash);
      expect(params.modelChoices).toEqual(
        modelChoices.choices.map((choice, index) => ({
          ...choice,
          from: items[index]?.model,
        })),
      );
      expect(first.operation.definition).toEqual({
        contentHash: createHash('sha256').update(document).digest('hex'),
        packageDigest: null,
      });
      // Exactly the confirmed models replace the listed steps; the rest keep
      // theirs, and the local definition is unchanged.
      const pinned = parsePipelineText(document).jobs.work?.steps ?? [];
      expect(pinned.map((step) => step.with?.model)).toEqual([
        ...modelChoices.choices.map((choice) => choice.modelId),
        undefined,
        undefined,
      ]);
      expect(h.sources.shared?.rawPipeline).toBe(source);

      expect(
        await h.service.preflightModels(session, definition),
      ).toMatchObject({
        saved: 'current',
      });
      const next = await h.service.start(session, start());
      expect(next.operation.startParams).toEqual(params);
    },
  );

  it('refuses choices confirmed for another version and saves only once the run is recorded', async () => {
    const h = agents();
    const shown = await h.service.preflightModels(session, definition);
    // The workflow changed after the user confirmed, with the same steps.
    h.sources.shared = row(`${AGENTS}      - run: echo more\n`, ORG_A_OWNER);
    expect(
      refusal(
        await outcome(
          h.service.start(session, start({ modelChoices: confirmAll(shown) })),
        ),
      ),
    ).toMatchObject({
      code: 'core.pipeline.cloudModelsUnconfirmed',
      details: { saved: 'stale' },
    });
    // Confirmed for this version, but the start is refused for its inputs.
    const current = await h.service.preflightModels(session, definition);
    const inputs = Object.fromEntries(
      Array.from({ length: 80 }, (_, index) => [
        `i${index}`,
        'x'.repeat(60_000),
      ]),
    );
    expect(
      refusal(
        await outcome(
          h.service.start(
            session,
            start({ modelChoices: confirmAll(current), inputs }),
          ),
        ),
      ).kind,
    ).toBe('invalid_argument');
    expect(h.store.operations.size).toBe(0);
    expect(h.choices.saved.size).toBe(0);
  });

  it('asks again once the workflow or the model policy changes', async () => {
    const h = agents();
    const shown = await h.service.preflightModels(session, definition);
    await h.service.start(session, start({ modelChoices: confirmAll(shown) }));

    h.sources.shared = row(`${AGENTS}      - run: echo more\n`, ORG_A_OWNER);
    expect(await h.service.preflightModels(session, definition)).toMatchObject({
      saved: 'stale',
    });
    expect(
      refusal(await outcome(h.service.start(session, start()))),
    ).toMatchObject({
      code: 'core.pipeline.cloudModelsUnconfirmed',
      details: { saved: 'stale' },
    });

    h.sources.shared = row(AGENTS, ORG_A_OWNER);
    expect(await h.service.preflightModels(session, definition)).toMatchObject({
      saved: 'current',
    });
    h.policy.settings = [
      {
        ...ORG_POLICY,
        policies: [
          {
            kind: 'model-policy',
            blockedModelIds: [],
            reviewedModelIds: CATALOG.map((model) => model.modelId),
          },
        ],
      },
    ];
    expect(
      refusal(await outcome(h.service.start(session, start()))),
    ).toMatchObject({
      code: 'core.pipeline.cloudModelsUnconfirmed',
      details: { saved: 'stale' },
    });
    expect(h.store.operations.size).toBe(1);
  });

  it('keeps a schedule’s choices apart from the workflow’s', async () => {
    const h = agents();
    const scheduled = { ...definition, scheduleId: 'automation-1' };
    const shown = await h.service.preflightModels(session, scheduled);
    expect(shown.scheduleId).toBe('automation-1');
    await h.service.start(session, start({ modelChoices: confirmAll(shown) }));
    expect(
      refusal(
        await outcome(
          h.service.start(session, start({ scheduleId: 'automation-1' })),
        ),
      ).code,
    ).toBe('core.pipeline.cloudModelsUnconfirmed');

    // A save is checked against the preflight the user saw.
    const stale = refusal(
      await outcome(
        h.service.saveModelChoices(session, {
          ...scheduled,
          definitionHash: '0'.repeat(64),
          policyFingerprint: shown.policyFingerprint,
          choices: choicesOf(shown.items),
        }),
      ),
    );
    expect(stale).toMatchObject({
      code: 'core.pipeline.cloudModelsUnconfirmed',
      details: { saved: 'stale' },
    });
    const saved = await h.service.saveModelChoices(session, {
      ...scheduled,
      definitionHash: shown.definitionHash,
      policyFingerprint: shown.policyFingerprint,
      choices: choicesOf(shown.items),
    });
    expect(saved.saved).toBe('current');
    const run = await h.service.start(
      session,
      start({ scheduleId: 'automation-1' }),
    );
    expect(run.operation.startParams).toMatchObject({
      scheduleId: 'automation-1',
    });
  });

  it('offers no catalog model when the organization allows only its own gateway', async () => {
    const h = agents();
    h.policy.settings = [
      {
        ...ORG_POLICY,
        policies: [
          {
            kind: 'model-gateway',
            baseUrl: 'https://gateway.example.com',
            models: [],
            enforced: true,
            promptCachePassthrough: true,
          },
        ],
      },
    ];
    const { items } = await h.service.preflightModels(session, definition);
    expect(items.map((item) => item.itemKey)).toContain('work#7');
    expect(items.every((item) => item.alternatives.length === 0)).toBe(true);
    expect(refusal(await outcome(h.service.start(session, start()))).code).toBe(
      'core.pipeline.cloudModelsUnconfirmed',
    );
  });

  it('offers no Codex model to a step whose tools are off, which Codex cannot honor', async () => {
    const h = agents(`name: No tools
scope: global
on: dispatch
jobs:
  work:
    steps:
      - uses: builtin/agent-prompt
        with: { prompt: x, model: 'cursor:gpt-5', permission_preset: none }
      - uses: builtin/agent-prompt
        with: { prompt: x, model: gpt-6.1-terra, permission_preset: none }
`);
    const shown = await h.service.preflightModels(session, definition);
    expect(shown.items.map((item) => item.reason)).toEqual([
      'local_harness',
      'action_harness',
    ]);
    for (const item of shown.items)
      expect(item.alternatives.map((option) => option.harness)).not.toContain(
        'codex',
      );
    // A Codex choice is refused even when sent directly.
    expect(
      refusal(
        await outcome(
          h.service.start(
            session,
            start({
              modelChoices: {
                ...confirmAll(shown),
                choices: shown.items.map((item) => ({
                  itemKey: item.itemKey,
                  modelId: 'openai/gpt-6.1-terra',
                })),
              },
            }),
          ),
        ),
      ).code,
    ).toBe('core.pipeline.cloudModelsUnconfirmed');
  });

  it('runs a workflow whose models all run in the cloud without asking', async () => {
    const h = agents(`name: Fine
scope: global
on: dispatch
jobs:
  work:
    steps:
      - uses: builtin/agent-prompt
        with: { prompt: x, model: '$opus' }
      - uses: builtin/agent-prompt
        with: { prompt: x, model: anthropic/claude-haiku-5.5 }
      - uses: builtin/agent-prompt
        with: { prompt: x, model: opus }
      - uses: builtin/agent-prompt
        with: { prompt: x, model: claude-opus-5-5 }
      - uses: builtin/agent-resume
        with: { prompt: x, model: claude-haiku-5-5 }
`);
    const result = await h.service.start(session, start());
    expect(result.operation.startParams).not.toHaveProperty('modelChoices');
    expect(h.choices.saved.size).toBe(0);
  });

  it('refuses an Ollama dependency outright, in preflight and at start', async () => {
    const h = agents(`name: Local
scope: global
on: dispatch
dependencies:
  - id: ollama
    kind: local_runtime
    runtime: ollama
jobs:
  work:
    steps:
      - run: echo hi
`);
    for (const error of [
      refusal(await outcome(h.service.preflightModels(session, definition))),
      refusal(await outcome(h.service.start(session, start()))),
    ]) {
      expect(error).toMatchObject({
        code: 'core.pipeline.cloudRunRefused',
        details: { refusals: [{ reason: 'local_runtime', parityId: 'R3' }] },
      });
    }
    expect(h.store.operations.size).toBe(0);
  });

  it('refuses, retryably and recording nothing, when the cloud models cannot be read', async () => {
    const h = agents();
    h.policy.fails = true;
    const error = refusal(await outcome(h.service.start(session, start())));
    expect(error).toMatchObject({
      kind: 'unavailable',
      retry: { kind: 'same_request' },
    });
    expect(h.store.operations.size).toBe(0);
    // A workflow with no agent steps doesn't read them at all.
    const shell = harness();
    shell.policy.fails = true;
    await shell.service.start(session, start());
    expect(shell.policy.reads).toBe(0);
  });

  it('serves preflight and save behind the rollout flag', async () => {
    const { WEB_CORE_CLOUD_MODEL_OPERATIONS } =
      await import('../cloud-model-operations');
    const { CORE_PIPELINE_CLOUD_MODEL_QUERY_DEFINITIONS: queries } =
      await import('@canopy/protocol/canopy-core');
    expect(Object.keys(WEB_CORE_CLOUD_MODEL_OPERATIONS).sort()).toEqual([
      'core.pipeline.cloudModels.preflight',
      'core.pipeline.cloudModels.save',
    ]);
    const preflight =
      WEB_CORE_CLOUD_MODEL_OPERATIONS['core.pipeline.cloudModels.preflight'];
    expect(preflight.definition).toBe(
      queries['core.pipeline.cloudModels.preflight'],
    );
    for (const operation of Object.values(WEB_CORE_CLOUD_MODEL_OPERATIONS))
      expect(operation.available).toBeDefined();
  });

  it('starts on its cloud target only, behind the rollout flag (CAN-6187)', async () => {
    const { WEB_CORE_CLOUD_PIPELINE_RUN_OPERATIONS } =
      await import('../cloud-pipeline-runs');
    const { webCoreCloudRunService } = await import('../cloud-run-service');
    const { CLOUD_PIPELINE_RUN_TARGET_ID, CORE_PIPELINE_CLOUD_RUN_OPERATIONS } =
      await import('@canopy/protocol/canopy-core');
    // The manifest offers Run on: Cloud only while every run operation is
    // served, and each one behind the flag.
    expect(Object.keys(WEB_CORE_CLOUD_PIPELINE_RUN_OPERATIONS).sort()).toEqual(
      [...CORE_PIPELINE_CLOUD_RUN_OPERATIONS].sort(),
    );
    const operation =
      WEB_CORE_CLOUD_PIPELINE_RUN_OPERATIONS['core.pipeline.execution.start'];
    expect(operation.available).toBeDefined();
    const shell = harness();
    const recorded = await shell.service.start(session, start());
    const forward = jest
      .spyOn(webCoreCloudRunService, 'start')
      .mockResolvedValue(recorded);
    try {
      const params = (scope: Record<string, string>) => ({
        scope,
        definitionId: `shared:canopy-cloud:${SHARED_ID}`,
        owner: 'personal',
        inputs: { topic: 'release' },
        _meta: { idempotencyKey: 'run-on-cloud-1' },
      });
      // The location is the scope's target: a local or missing target, a
      // worktree without its project, or a scope that names a chat, is
      // refused before the run service is asked.
      const refusedScopes: Record<string, string>[] = [
        {},
        { targetId: 'in_process_worker' },
        { targetId: CLOUD_PIPELINE_RUN_TARGET_ID, worktreeId: 'wt-1' },
        { targetId: CLOUD_PIPELINE_RUN_TARGET_ID, chatId: 'chat-1' },
      ];
      for (const scope of refusedScopes) {
        const refused = await outcome(
          operation.handle({ session, params: params(scope) }),
        );
        expect(refused.ok ? null : refused.error.kind).toMatch(
          /^(capability_unavailable|invalid_argument)$/,
        );
      }
      expect(forward).not.toHaveBeenCalled();
      const answered = await outcome(
        operation.handle({
          session,
          params: params({ targetId: CLOUD_PIPELINE_RUN_TARGET_ID }),
        }),
      );
      expect(answered).toMatchObject({
        ok: true,
        result: {
          operation: { kind: 'core.pipeline.run' },
          admission: recorded.admission,
          replayed: false,
        },
      });
      expect(forward).toHaveBeenCalledWith(session, {
        definitionId: `shared:canopy-cloud:${SHARED_ID}`,
        owner: 'personal',
        inputs: { topic: 'release' },
        origin: { kind: 'client', sourceId: session.principalId },
        idempotencyKey: 'run-on-cloud-1',
      });
      // A project and its worktree travel as the run's place (CAN-6672).
      await operation.handle({
        session,
        params: {
          ...params({
            targetId: CLOUD_PIPELINE_RUN_TARGET_ID,
            workspaceId: 'ws-1',
            worktreeId: 'wt-1',
          }),
          _meta: { idempotencyKey: 'run-on-cloud-2' },
        },
      });
      expect(forward).toHaveBeenLastCalledWith(
        session,
        expect.objectContaining({
          place: { projectId: 'ws-1', worktreeId: 'wt-1' },
          idempotencyKey: 'run-on-cloud-2',
        }),
      );
    } finally {
      forward.mockRestore();
    }
  });

  // CAN-7044: a run-pipeline step's child workflow, when the start check
  // can name it (inline YAML or a bundled workflow), has its model steps
  // listed with the run's, keyed under the step; the person confirms them
  // as any other, the run's start records the children's choices, and a
  // child applies its own when it starts.
  describe('child workflow models (CAN-7044)', () => {
    const INLINE = [
      'name: Inline fixer',
      'scope: global',
      'on: workflow',
      'jobs:',
      '  fix:',
      '    steps:',
      '      - uses: builtin/agent-prompt',
      "        with: { prompt: y, model: '$sol' }",
      '      - id: deeper',
      '        uses: builtin/run-pipeline',
      '        with: { pipeline: code-review-multi-provider.yaml }',
    ].join('\n');
    const PARENT = `name: Parent
scope: global
on: dispatch
jobs:
  work:
    steps:
      - uses: builtin/agent-prompt
        with: { prompt: x, model: 'cursor:gpt-5' }
      - id: review
        uses: builtin/run-pipeline
        with: { pipeline: code-review-multi-provider }
      - uses: builtin/run-pipeline
        with:
          pipeline_yaml: ${JSON.stringify(INLINE)}
      - uses: builtin/run-pipeline
        with: { pipeline: '\${{ inputs.which }}' }
      - uses: builtin/run-pipeline
        with: { pipeline: not-bundled.yaml }
`;

    it('lists the model steps of each child it can name, under the step that starts it', async () => {
      const h = agents(PARENT);
      const shown = await h.service.preflightModels(session, definition);
      const keys = shown.items.map((item) => item.itemKey);
      expect(keys[0]).toBe('work#0');
      const review = shown.items.filter((item) =>
        item.itemKey.startsWith('work#1/'),
      );
      // Its $sol steps and its review tracks' matrix, among others.
      expect(review.map((item) => item.itemKey)).toEqual(
        expect.arrayContaining([
          'work#1/gpt_methodical_reviewer#0',
          'work#1/codex_security_review#0',
          'work#1/custom_review_tracks#matrix.model',
        ]),
      );
      expect(
        review.every(
          (item) =>
            item.workflows?.length === 1 &&
            item.workflows[0] === 'Code Review (Multi-Provider)',
        ),
      ).toBe(true);
      // The inline child's own, and its own bundled child's, nested.
      expect(
        shown.items.find((item) => item.itemKey === 'work#2/fix#0'),
      ).toMatchObject({
        reason: 'subscription_model',
        model: '$sol',
        workflows: ['Inline fixer'],
      });
      expect(
        shown.items.find(
          (item) => item.itemKey === 'work#2/fix#1/codex_security_review#0',
        )?.workflows,
      ).toEqual(['Inline fixer', 'Code Review (Multi-Provider)']);
      // A child named by an expression, or by a file only the run's
      // checkout has, is listed nowhere.
      expect(keys.some((key) => /^work#[34]\//.test(key))).toBe(false);
    });

    it('starts only once every child item is confirmed, and records the children’s choices', async () => {
      const h = agents(PARENT);
      const shown = await h.service.preflightModels(session, definition);
      const all = confirmAll(shown);
      const own = all.choices.filter((choice) => !choice.itemKey.includes('/'));
      for (const choices of [
        own,
        [...all.choices, { itemKey: 'work#1/nothing#0', modelId: 'm' }],
      ])
        expect(
          refusal(
            await outcome(
              h.service.start(
                session,
                start({ modelChoices: { ...all, choices } }),
              ),
            ),
          ),
        ).toMatchObject({ code: 'core.pipeline.cloudModelsUnconfirmed' });
      expect(h.store.operations.size).toBe(0);
      const started = await h.service.start(
        session,
        start({ modelChoices: all }),
      );
      const params = started.operation.startParams;
      if (
        params === null ||
        typeof params !== 'object' ||
        Array.isArray(params)
      )
        throw new Error('expected start params');
      // Every choice, the children's too, for each child as it starts.
      expect(params.modelChoices).toEqual(
        all.choices.map((choice) => ({
          ...choice,
          from: shown.items.find((item) => item.itemKey === choice.itemKey)
            ?.model,
        })),
      );
      // The run's own step is replaced; its children are left as written.
      const pinned = parsePipelineText(String(params.document)).jobs.work
        ?.steps;
      expect(pinned?.[0]?.with?.model).toBe(own[0]?.modelId);
      expect(pinned?.slice(1)).toEqual(
        parsePipelineText(PARENT).jobs.work?.steps.slice(1),
      );
    });

    it('runs a delegated child with the models chosen for it, and refuses one with none', async () => {
      const h = agents(PARENT);
      const shown = await h.service.preflightModels(session, definition);
      const root = await h.service.start(
        session,
        start({ modelChoices: confirmAll(shown) }),
      );
      const rootId = root.operation.record.operationId;
      const inline = parsePipelineText(INLINE);
      const child = (
        modelChoices?: CloudRunChildStartRequest['modelChoices'],
      ): CloudRunChildStartRequest => ({
        root: root.operation,
        parentOperationId: rootId,
        hostOperationId: rootId,
        childExecutionId: randomUUID(),
        pipelineId: 'inline-pipeline',
        document: JSON.stringify(inline),
        inputs: {},
        target: { scope: 'global' },
        kind: 'pipeline',
        ...(modelChoices === undefined ? {} : { modelChoices }),
      });
      expect(
        refusal(await outcome(h.service.startChild(session, child()))),
      ).toMatchObject({
        kind: 'failed_precondition',
        code: 'core.pipeline.cloudModelsUnconfirmed',
        message: expect.stringContaining('no cloud model was chosen'),
      });
      const nested = {
        itemKey: 'fix#1/gpt_methodical_reviewer#0',
        modelId: 'anthropic/claude-haiku-5.5',
      };
      const started = await h.service.startChild(
        session,
        child([
          { itemKey: 'fix#0', modelId: 'anthropic/claude-haiku-5.5' },
          nested,
        ]),
      );
      const params = started.operation.startParams;
      if (
        params === null ||
        typeof params !== 'object' ||
        Array.isArray(params)
      )
        throw new Error('expected start params');
      expect(
        parsePipelineText(String(params.document)).jobs.fix?.steps[0]?.with
          ?.model,
      ).toBe('anthropic/claude-haiku-5.5');
      // Its own child's choices are kept for that child's start.
      expect(params.modelChoices).toEqual([
        {
          itemKey: 'fix#0',
          modelId: 'anthropic/claude-haiku-5.5',
          from: '$sol',
        },
        { ...nested, from: '' },
      ]);
    });

    it('refuses, recording nothing, a workflow that names too many children to check', async () => {
      const many = [
        'name: Many',
        'scope: global',
        'on: dispatch',
        'jobs:',
        '  work:',
        '    steps:',
        ...Array.from({ length: 70 }, () => [
          '      - uses: builtin/run-pipeline',
          "        with: { pipeline: 'code-review-claude.yaml' }",
        ]).flat(),
      ].join('\n');
      const h = agents(many);
      const tooMany = {
        kind: 'failed_precondition',
        code: 'core.pipeline.cloudRunRefused',
        message: expect.stringContaining('too many'),
      };
      await expect(
        h.service.preflightModels(session, definition),
      ).rejects.toMatchObject({ payload: tooMany });
      expect(
        refusal(await outcome(h.service.start(session, start()))),
      ).toMatchObject(tooMany);
      expect(h.store.operations.size).toBe(0);
    });

    it('applies a same-target child’s choices to the definition it resolved', async () => {
      const h = agents(PARENT);
      const document = JSON.stringify(parsePipelineText(INLINE));
      const owner = `org:${ORG_A}`;
      await expect(
        h.service.childModels(session, { owner, document, choices: [] }),
      ).rejects.toMatchObject({
        payload: { code: 'core.pipeline.cloudModelsUnconfirmed' },
      });
      const replaced = await h.service.childModels(session, {
        owner,
        document,
        choices: [
          // A choice for an item it no longer has is left unused.
          { itemKey: 'fix#0', modelId: 'openai/gpt-6.1-terra' },
          { itemKey: 'gone#0', modelId: 'anthropic/claude-haiku-5.5' },
        ],
      });
      expect(
        parsePipelineText(replaced ?? '').jobs.fix?.steps[0]?.with?.model,
      ).toBe('openai/gpt-6.1-terra');
      // A resumed child's stored definition has its models already.
      await expect(
        h.service.childModels(session, {
          owner,
          document: replaced ?? '',
          choices: [{ itemKey: 'fix#0', modelId: 'openai/gpt-6.1-terra' }],
        }),
      ).resolves.toBeNull();
    });
  });

  it('applies replacements only in the cloud run service', () => {
    // The one path that changes a step's model for a cloud run: no other
    // web module may call it, so nothing replaces a model without the
    // confirmation the service checks.
    // Walks the files rather than running git grep, so the suite also runs
    // in an exported source tree that is not a Git checkout.
    const root = resolve(__dirname, '../../..');
    const names =
      // A child workflow's are applied by the same service (CAN-7044).
      /applyCloudModelChoices|applyCloudRunModelChoices|applyChildCloudModelChoices/;
    const callers = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .map((file) => file.split(sep).join('/'))
      .filter(
        (file) =>
          /\.[cm]?[jt]sx?$/.test(file) &&
          !file.includes('__tests__') &&
          !file.includes('__scratch__') &&
          !file.includes('node_modules') &&
          names.test(readFileSync(join(root, file), 'utf8')),
      )
      .sort();
    expect(callers).toEqual(['lib/web-core/cloud-run-service.ts']);
  });
});

describe('plan and task runs (CAN-6327)', () => {
  const PLAN_RUN = `name: Refine
scope: global
on: plan_ready
jobs:
  refine:
    steps:
      - run: cat "\${{ canopy.event.plan_ready.plan_path }}"
`;
  const TASK_RUN = `name: Plan the task
scope: global
on: task_ready
jobs:
  plan:
    steps:
      - run: cat "\${{ canopy.event.task_ready.task_path }}"
`;

  function planHarness() {
    const h = harness();
    h.sources.curated.set('refine', row(PLAN_RUN, { type: 'system' }));
    h.sources.curated.set('task-plan', row(TASK_RUN, { type: 'system' }));
    h.plans.plans.set('plan-1', {
      editors: new Set([session.principalId]),
      revisions: ['# Plan\n\nFirst draft.\n'],
      approved: false,
    });
    return h;
  }

  function pinned(operation: WebCoreOperationView): CloudRunStartParams {
    return CloudRunStartParamsSchema.parse(operation.startParams);
  }

  it('pins a cloud plan the caller may edit, with the plan it revises', async () => {
    const h = planHarness();
    const result = await h.service.start(
      session,
      start({
        definitionId: 'curated:refine',
        owner: 'personal',
        eventName: 'plan_ready',
        plan: { planId: 'plan-1' },
      }),
    );
    expect(result.admission).toBe('admitted');
    const params = pinned(result.operation);
    expect(params).toMatchObject({
      eventName: 'plan_ready',
      event: {
        name: 'plan_ready',
        planText: '# Plan\n\nFirst draft.\n',
        planId: 'plan-1',
      },
    });
    // The portable start carries the text, owner-bound for the plan writes.
    expect(cloudRunLaunchEvent(params)).toEqual({
      event: {
        name: 'plan_ready',
        planText: '# Plan\n\nFirst draft.\n',
        planId: 'plan-1',
      },
      ownerBound: true,
    });
  });

  it('pins a plan’s text, such as a desktop tracked plan’s, and a task', async () => {
    const h = planHarness();
    const fromText = await h.service.start(
      session,
      start({
        definitionId: 'curated:refine',
        owner: 'personal',
        eventName: 'plan_ready',
        plan: { text: '# Desktop plan\n' },
      }),
    );
    expect(pinned(fromText.operation).event).toEqual({
      name: 'plan_ready',
      planText: '# Desktop plan\n',
    });
    const task = await h.service.start(
      session,
      start({
        definitionId: 'curated:task-plan',
        owner: 'personal',
        eventName: 'task_ready',
        task: { text: 'Add a health check.' },
      }),
    );
    const params = pinned(task.operation);
    expect(params.event).toEqual({
      name: 'task_ready',
      taskText: 'Add a health check.',
    });
    expect(cloudRunLaunchEvent(params)).toMatchObject({ ownerBound: true });
    // A dispatch run carries neither.
    const dispatch = await h.service.start(
      session,
      start({ definitionId: 'curated:hello', owner: 'personal' }),
    );
    expect(cloudRunLaunchEvent(pinned(dispatch.operation))).toEqual({});
  });

  it('refuses a plan or task the run does not take, and records nothing', async () => {
    const h = planHarness();
    const cases: [Partial<CloudRunStartRequest>, string, string?][] = [
      [
        { definitionId: 'curated:refine', eventName: 'plan_ready' },
        'invalid_argument',
      ],
      [
        {
          definitionId: 'curated:hello',
          eventName: 'dispatch',
          plan: { text: 'x' },
        },
        'invalid_argument',
      ],
      [
        {
          definitionId: 'curated:task-plan',
          eventName: 'task_ready',
          plan: { text: 'x' },
          task: { text: 'y' },
        },
        'invalid_argument',
      ],
      [
        {
          definitionId: 'curated:hello',
          eventName: 'plan_ready',
          plan: { text: 'x' },
        },
        'failed_precondition',
        'core.pipeline.cloudRunRefused',
      ],
      [
        {
          definitionId: 'curated:refine',
          eventName: 'plan_ready',
          plan: { planId: 'plan-of-someone-else' },
        },
        'not_found',
        'core.pipeline.planNotFound',
      ],
      // A shared plan may be saved empty; a run can't start from nothing.
      [
        {
          definitionId: 'curated:refine',
          eventName: 'plan_ready',
          plan: { planId: 'plan-empty' },
        },
        'failed_precondition',
        'core.pipeline.cloudRunRefused',
      ],
    ];
    h.plans.plans.set('plan-empty', {
      editors: new Set([session.principalId]),
      revisions: [''],
      approved: false,
    });
    for (const [overrides, kind, code] of cases) {
      const error = refusal(
        await outcome(
          h.service.start(session, start({ owner: 'personal', ...overrides })),
        ),
      );
      expect(error.kind).toBe(kind);
      if (code !== undefined) expect(error.code).toBe(code);
    }
    expect(h.store.operations.size).toBe(0);
  });

  it('chains on from an earlier run’s plan, as that plan is now', async () => {
    const h = planHarness();
    const first = await h.service.start(
      session,
      start({
        definitionId: 'curated:task-plan',
        owner: 'personal',
        eventName: 'task_ready',
        task: { text: 'Add a health check.' },
      }),
    );
    const firstId = first.operation.record.operationId;
    // Nothing to chain on from until the run keeps its plan.
    const early = refusal(
      await outcome(
        h.service.start(
          session,
          start({
            definitionId: 'curated:refine',
            owner: 'personal',
            eventName: 'plan_ready',
            plan: { fromExecutionId: firstId },
          }),
        ),
      ),
    );
    expect(early.code).toBe('core.pipeline.planNotFound');
    // The run's owner.plan.create kept it; a later revision moved it on.
    const planId = await h.plans.createRunPlan(
      session.principalId,
      firstId,
      '# Generated plan\n',
    );
    await h.plans.revise(session.principalId, planId, {
      content: '# Generated plan\n\nRevised.\n',
      approve: true,
    });
    const chained = await h.service.start(
      session,
      start({
        definitionId: 'curated:refine',
        owner: 'personal',
        eventName: 'plan_ready',
        plan: { fromExecutionId: firstId },
      }),
    );
    expect(pinned(chained.operation).event).toEqual({
      name: 'plan_ready',
      planText: '# Generated plan\n\nRevised.\n',
      planId,
    });
    // A run chained from that one revises the same plan.
    const again = await h.service.start(
      session,
      start({
        definitionId: 'curated:refine',
        owner: 'personal',
        eventName: 'plan_ready',
        plan: { fromExecutionId: chained.operation.record.operationId },
      }),
    );
    expect(pinned(again.operation).event).toMatchObject({ planId });
    // Someone who can't control the earlier run gets nothing from it.
    const stranger = {
      ...webCoreTestSession(2),
      user: {
        ...webCoreTestSession(2).user,
        organizationExternalIds: [ORG_B],
        organizationTeamExternalIds: [],
        personalOrganizationExternalId: null,
      },
    };
    const refused = refusal(
      await outcome(
        h.service.start(
          stranger,
          start({
            definitionId: 'curated:refine',
            owner: 'personal',
            eventName: 'plan_ready',
            plan: { fromExecutionId: firstId },
          }),
        ),
      ),
    );
    expect(refused.code).toBe('core.pipeline.planNotFound');
  });

  it('refuses a resend that names another plan under the same key', async () => {
    const h = planHarness();
    const request = start({
      definitionId: 'curated:refine',
      owner: 'personal',
      eventName: 'plan_ready',
      plan: { text: '# One\n' },
    });
    await h.service.start(session, request);
    const reused = refusal(
      await outcome(
        h.service.start(session, { ...request, plan: { text: '# Two\n' } }),
      ),
    );
    expect(reused.kind).toBe('invalid_argument');
  });
});

describe('run locations (CAN-6672)', () => {
  const PROJECT = '00000000-0000-4000-8000-0000000000a1';
  const COWORK = '00000000-0000-4000-8000-0000000000a2';
  const PERSONAL_PROJECT = '00000000-0000-4000-8000-0000000000a3';
  const WORKTREE = '00000000-0000-4000-8000-0000000000b1';
  const OTHER_WORKTREE = '00000000-0000-4000-8000-0000000000b2';
  const TEMPLATE = '00000000-0000-4000-8000-0000000000c1';
  const CHECKOUT: CloudRunCheckout = {
    templateProjectId: '00000000-0000-4000-8000-0000000000d1',
    repository: 'acme/app',
    installationId: '42',
    mountPath: 'app',
    baseRef: 'main',
    baseSha: 'a'.repeat(40),
  };

  /** A folder workflow that reads its checkout's Git state. */
  const FOLDER = `name: Folder
scope: directory
on: dispatch
jobs:
  look:
    steps:
      - uses: builtin/git-workspace-details
`;

  /** Organization A's projects and worktrees, as user 1 reaches them. */
  function places(
    overrides: Partial<{
      checkouts: readonly CloudRunCheckout[];
      worktreeReady: boolean;
      templateId: string | null;
      archived: boolean;
    }> = {},
  ): CloudRunLocationSource & { readonly calls: string[] } {
    const calls: string[] = [];
    const projects = new Map([
      [PROJECT, { kind: 'REPOSITORY' as const, org: ORG_A }],
      [COWORK, { kind: 'COWORK' as const, org: ORG_A }],
      [PERSONAL_PROJECT, { kind: 'REPOSITORY' as const, org: null }],
    ]);
    return {
      calls,
      async project(userId, projectId) {
        calls.push(`project:${userId}:${projectId}`);
        const project = projects.get(projectId);
        if (userId !== 1 || project === undefined) return null;
        return {
          externalId: projectId,
          ownerOrganizationId: project.org,
          ownerAllowed: true,
          archived: overrides.archived ?? false,
          executionKind: project.kind,
          templateId:
            project.kind === 'REPOSITORY'
              ? overrides.templateId === undefined
                ? TEMPLATE
                : overrides.templateId
              : null,
        };
      },
      async worktree(userId, worktreeId) {
        calls.push(`worktree:${userId}:${worktreeId}`);
        if (userId !== 1) return null;
        if (worktreeId === WORKTREE)
          return {
            externalId: WORKTREE,
            projectId: PROJECT,
            ready: overrides.worktreeReady ?? true,
          };
        if (worktreeId === OTHER_WORKTREE)
          return {
            externalId: OTHER_WORKTREE,
            projectId: PERSONAL_PROJECT,
            ready: true,
          };
        return null;
      },
      async checkouts(userId, projectId) {
        calls.push(`checkouts:${userId}:${projectId}`);
        return overrides.checkouts ?? [CHECKOUT];
      },
    };
  }

  type Kind = 'project' | 'cowork' | 'worktree';

  function located(
    source: CloudRunLocationSource,
    shared: string = FOLDER,
    runLocations: ReadonlySet<Kind> = new Set<Kind>([
      'project',
      'cowork',
      'worktree',
    ]),
  ) {
    return harness({
      shared: row(shared, ORG_A_OWNER),
      locations: cloudRunLocationResolver(source),
      runLocations,
    });
  }

  it("refuses a place the run supervisor doesn't provision yet, recording nothing", async () => {
    const unread = places();
    for (const [runLocations, place] of [
      [new Set<Kind>(), { projectId: PROJECT }],
      [
        new Set<Kind>(['project']),
        { projectId: PROJECT, worktreeId: WORKTREE },
      ],
    ] as const) {
      const h = located(unread, FOLDER, runLocations);
      const error = refusal(
        await outcome(h.service.start(session, start({ place }))),
      );
      expect(error).toMatchObject({
        kind: 'capability_unavailable',
        code: 'core.pipeline.targetUnavailable',
      });
      expect(h.store.operations.size).toBe(0);
    }
    expect(unread.calls).toEqual([]);
    // A project's kind is known once it is read: a Cowork project while
    // only repository folders are served.
    const h = located(places(), FOLDER, new Set<Kind>(['project']));
    expect(
      refusal(
        await outcome(
          h.service.start(session, start({ place: { projectId: COWORK } })),
        ),
      ),
    ).toMatchObject({
      kind: 'capability_unavailable',
      code: 'core.pipeline.targetUnavailable',
    });
    expect(h.store.operations.size).toBe(0);
  });

  it("pins a repository project's checkouts and runs its folder workflow there", async () => {
    const source = places();
    const h = located(source);
    const result = await h.service.start(
      session,
      start({ place: { projectId: PROJECT } }),
    );
    expect(result.operation.startParams).toMatchObject({
      runScope: 'directory',
      location: {
        kind: 'project',
        projectId: PROJECT,
        templateId: TEMPLATE,
        checkouts: [CHECKOUT],
      },
      // A folder run's default sandbox (CAN-6325).
      sandbox: { vcpus: 4, memoryBytes: 8 * GIB, source: 'scope_default' },
    });
    expect(source.calls).toEqual([
      `project:1:${PROJECT}`,
      `checkouts:1:${PROJECT}`,
    ]);
    // The place is part of the request its key records.
    const request = start({ place: { projectId: PROJECT } });
    await h.service.start(session, request);
    const reused = refusal(
      await outcome(
        h.service.start(session, {
          ...request,
          place: { projectId: PROJECT, worktreeId: WORKTREE },
        }),
      ),
    );
    expect(reused.kind).toBe('invalid_argument');
  });

  it("runs in a worktree beside its chats, and in a Cowork project's own files", async () => {
    const h = located(places());
    const worktree = await h.service.start(
      session,
      start({ place: { projectId: PROJECT, worktreeId: WORKTREE } }),
    );
    // A worktree serves a folder's workflow too.
    expect(worktree.operation.startParams).toMatchObject({
      runScope: 'worktree',
      location: { kind: 'worktree', projectId: PROJECT, worktreeId: WORKTREE },
    });
    const cowork = await h.service.start(
      session,
      start({ place: { projectId: COWORK } }),
    );
    expect(cowork.operation.startParams).toMatchObject({
      runScope: 'directory',
      location: { kind: 'cowork', projectId: COWORK },
    });
    // Every recorded start reads back as its supervisor will read it.
    for (const run of [worktree, cowork])
      expect(
        CloudRunStartParamsSchema.safeParse(run.operation.startParams).success,
      ).toBe(true);
  });

  it("checks the workflow's declared scope and actions against the run's place", async () => {
    // A global workflow doesn't run in a folder, nor a folder's globally.
    const global = located(places(), SHELL_ONLY);
    expect(
      refusal(
        await outcome(
          global.service.start(
            session,
            start({ place: { projectId: PROJECT } }),
          ),
        ),
      ).details,
    ).toEqual({
      refusals: [expect.objectContaining({ reason: 'run_scope' })],
    });
    const folder = located(places());
    expect(
      refusal(await outcome(folder.service.start(session, start()))).details,
    ).toEqual({
      refusals: [
        expect.objectContaining({ reason: 'run_scope' }),
        expect.objectContaining({ reason: 'action_scope', parityId: 'CP-29' }),
      ],
    });
    // The git and GitHub steps run with the run's brokered GitHub
    // credentials in a folder or a worktree (CAN-6739); the App review
    // step is a host step the web core settles.
    for (const uses of [
      'builtin/github-post-review-comment',
      'builtin/github-publish-review',
      'builtin/github-fetch-branch-pr',
      'builtin/git-commit-push',
      'builtin/github-create-pr',
    ]) {
      const review = located(
        places(),
        FOLDER.replace('builtin/git-workspace-details', uses),
      );
      const started = await review.service.start(
        session,
        start({ place: { projectId: PROJECT, worktreeId: WORKTREE } }),
      );
      expect(started.operation.startParams).toMatchObject({
        runScope: 'worktree',
      });
    }
    // A commit or pull request needs a worktree's own branch: their
    // manifests leave out folder runs, and so does preflight.
    const commit = located(
      places(),
      FOLDER.replace(
        'builtin/git-workspace-details',
        'builtin/git-commit-push',
      ),
    );
    expect(
      refusal(
        await outcome(
          commit.service.start(
            session,
            start({ place: { projectId: PROJECT } }),
          ),
        ),
      ).details,
    ).toEqual({
      refusals: [
        expect.objectContaining({ reason: 'action_scope', parityId: 'CP-29' }),
      ],
    });
  });

  it("refuses a place the run owner doesn't hold, or that can't run yet", async () => {
    const cases: readonly {
      readonly source: CloudRunLocationSource;
      readonly place: { projectId: string; worktreeId?: string };
      readonly kind: string;
      readonly reason?: string;
    }[] = [
      // Another owner's project, and one the caller can't reach.
      {
        source: places(),
        place: { projectId: PERSONAL_PROJECT },
        kind: 'invalid_argument',
      },
      {
        source: places(),
        place: { projectId: 'not-a-project' },
        kind: 'not_found',
      },
      // A worktree of another project, and a Cowork project's worktree.
      {
        source: places(),
        place: { projectId: PROJECT, worktreeId: OTHER_WORKTREE },
        kind: 'not_found',
      },
      {
        source: places(),
        place: { projectId: COWORK, worktreeId: WORKTREE },
        kind: 'not_found',
      },
      {
        source: places({ worktreeReady: false }),
        place: { projectId: PROJECT, worktreeId: WORKTREE },
        kind: 'failed_precondition',
        reason: 'worktree_unavailable',
      },
      {
        source: places({ archived: true }),
        place: { projectId: PROJECT },
        kind: 'failed_precondition',
        reason: 'project_archived',
      },
      {
        source: places({ templateId: null }),
        place: { projectId: PROJECT },
        kind: 'failed_precondition',
        reason: 'template_not_ready',
      },
      // A combined project has no root repository to work in.
      {
        source: places({
          checkouts: [
            { ...CHECKOUT, mountPath: 'workspace/repos/app' },
            {
              ...CHECKOUT,
              templateProjectId: '00000000-0000-4000-8000-0000000000d2',
              repository: 'acme/lib',
              mountPath: 'workspace/repos/lib',
            },
          ],
        }),
        place: { projectId: PROJECT },
        kind: 'failed_precondition',
        reason: 'no_root_checkout',
      },
      // One run's GitHub credentials reach one installation (REG-3149).
      {
        source: places({
          checkouts: [
            CHECKOUT,
            {
              ...CHECKOUT,
              templateProjectId: '00000000-0000-4000-8000-0000000000d2',
              repository: 'other/lib',
              installationId: '43',
              mountPath: 'lib',
            },
          ],
        }),
        place: { projectId: PROJECT },
        kind: 'failed_precondition',
        reason: 'installations_span',
      },
    ];
    for (const { source, place, kind, reason } of cases) {
      const h = located(source);
      const error = refusal(
        await outcome(h.service.start(session, start({ place }))),
      );
      expect({ place, error }).toMatchObject({
        place,
        error: {
          kind,
          ...(reason === undefined ? {} : { details: { reason } }),
        },
      });
      expect(h.store.operations.size).toBe(0);
    }
  });

  describe('project workflows', () => {
    // The id names a path inside the project's pipelines folder.
    const ID = 'project--check.yaml';
    const FILE = '.canopy/pipelines/check.yaml';
    const HEAD = 'c'.repeat(40);

    function projectHarness(
      files: ReadonlyMap<string, string> = new Map([
        [`acme/app@${'a'.repeat(40)}:${FILE}`, FOLDER],
        [`acme/app@${HEAD}:${FILE}`, FOLDER.replace('Folder', 'Worktree')],
      ]),
      checkouts?: CloudRunServiceDeps['checkouts'],
    ) {
      const reads: string[] = [];
      const h = harness({
        shared: null,
        ...(checkouts && { checkouts }),
        locations: cloudRunLocationResolver(places()),
        runLocations: new Set<Kind>(['project', 'cowork', 'worktree']),
        projectDefinitions: cloudRunProjectDefinitionRead(
          {
            worktreeHead: async (userId, worktreeId) =>
              userId === 1 && worktreeId === WORKTREE
                ? { repository: 'acme/app', commitSha: HEAD }
                : null,
            file: async (_userId, repository, path, commitSha) => {
              const key = `${repository}@${commitSha}:${path}`;
              reads.push(key);
              const text = files.get(key);
              return text === undefined ? null : new TextEncoder().encode(text);
            },
          },
          ['.canopy', '.unstoppable-code'],
        ),
      });
      return { ...h, reads };
    }

    it('reads a project workflow from the checkout its run starts from, and pins it', async () => {
      const h = projectHarness();
      const folder = await h.service.start(
        session,
        start({
          definitionId: ID,
          place: { projectId: PROJECT },
        }),
      );
      expect(folder.operation.startParams).toMatchObject({
        source: 'project',
        definitionId: ID,
        runScope: 'directory',
        document: FOLDER,
        projectDefinition: {
          repository: 'acme/app',
          commitSha: 'a'.repeat(40),
          path: FILE,
        },
      });
      // A worktree run reads it at the worktree's head.
      const worktree = await h.service.start(
        session,
        start({
          definitionId: ID,
          place: { projectId: PROJECT, worktreeId: WORKTREE },
        }),
      );
      expect(worktree.operation.startParams).toMatchObject({
        runScope: 'worktree',
        projectDefinition: { commitSha: HEAD },
      });
      // A rerun runs the pinned snapshot, reading nothing again.
      const before = h.reads.length;
      const rerun = await h.service.rerun(session, {
        operationId: folder.operation.record.operationId,
        idempotencyKey: 'rerun-project',
      });
      expect(rerun.operation.startParams).toMatchObject({
        source: 'project',
        document: FOLDER,
      });
      expect(h.reads).toHaveLength(before);
    });

    it("reads a local worktree's run at the head it pushed, pins that head, and replays it unresolved (CAN-6869)", async () => {
      const PUSHED = 'd'.repeat(40);
      const CHECKOUT = {
        repository: 'acme/app',
        branch: 'feature/x',
        headSha: PUSHED,
      };
      const resolved: string[] = [];
      let moved = false;
      const h = projectHarness(
        new Map([
          [`acme/app@${HEAD}:${FILE}`, FOLDER],
          [`acme/app@${PUSHED}:${FILE}`, FOLDER.replace('Folder', 'Pushed')],
        ]),
        async (_session, request) => {
          resolved.push(request.idempotencyKey);
          // The branch moving on refuses any new start at the old head.
          if (moved) throw cloudRunWorktreePreparing('feature/x');
          return {
            place: { projectId: PROJECT, worktreeId: WORKTREE },
            head: { branch: 'feature/x', headSha: PUSHED },
          };
        },
      );
      const first = start({
        definitionId: ID,
        checkout: CHECKOUT,
        idempotencyKey: 'local-run',
      });
      const run = await h.service.start(session, first);
      expect(run.operation.startParams).toMatchObject({
        runScope: 'worktree',
        location: {
          kind: 'worktree',
          projectId: PROJECT,
          worktreeId: WORKTREE,
          head: { branch: 'feature/x', headSha: PUSHED },
        },
        document: FOLDER.replace('Folder', 'Pushed'),
        projectDefinition: { commitSha: PUSHED },
      });
      // The worktree's recorded head is never read for it.
      expect(h.reads.every((read) => read.includes(PUSHED))).toBe(true);
      // A resend of a recorded start answers it before resolving anything,
      // however the branch or its worktrees changed since.
      moved = true;
      const replay = await h.service.start(session, first);
      expect(replay.replayed).toBe(true);
      expect(replay.operation.record.operationId).toBe(
        run.operation.record.operationId,
      );
      expect(resolved).toEqual(['local-run']);
      // A rerun runs where the worktree is now: the source run's commits
      // moved it past the head it was pushed at.
      const rerun = await h.service.rerun(session, {
        operationId: run.operation.record.operationId,
        idempotencyKey: 'rerun-local',
      });
      expect(rerun.operation.startParams).toMatchObject({
        runScope: 'worktree',
        location: {
          kind: 'worktree',
          projectId: PROJECT,
          worktreeId: WORKTREE,
        },
      });
      expect(rerun.operation.startParams).not.toMatchObject({
        location: { head: expect.anything() },
      });
      expect(resolved).toEqual(['local-run']);
      // A start names a pushed branch or a place, never both.
      expect(
        refusal(
          await outcome(
            h.service.start(
              session,
              start({
                definitionId: ID,
                checkout: CHECKOUT,
                place: { projectId: PROJECT },
              }),
            ),
          ),
        ),
      ).toMatchObject({ kind: 'invalid_argument' });
      // Without a resolver, or while worktrees aren't served, it's refused.
      expect(
        refusal(
          await outcome(
            projectHarness().service.start(
              session,
              start({ definitionId: ID, checkout: CHECKOUT }),
            ),
          ),
        ),
      ).toMatchObject({
        kind: 'capability_unavailable',
        code: 'core.pipeline.targetUnavailable',
      });
    });

    it('reads the id inside the pipelines folder, never a same-named file elsewhere', async () => {
      const SHA = 'a'.repeat(40);
      const h = projectHarness(
        new Map([
          [`acme/app@${SHA}:check.yaml`, FOLDER],
          [
            `acme/app@${SHA}:.unstoppable-code/pipelines/nested/lint.yml`,
            FOLDER,
          ],
        ]),
      );
      // Only the root file of that name: nothing to run.
      expect(
        refusal(
          await outcome(
            h.service.start(
              session,
              start({ definitionId: ID, place: { projectId: PROJECT } }),
            ),
          ),
        ),
      ).toMatchObject({
        kind: 'not_found',
        code: 'core.pipeline.definitionNotFound',
      });
      expect(h.reads).toEqual([
        `acme/app@${SHA}:.canopy/pipelines/check.yaml`,
        `acme/app@${SHA}:.unstoppable-code/pipelines/check.yaml`,
      ]);
      // The next config folder holds it.
      const started = await h.service.start(
        session,
        start({
          definitionId: 'project--nested/lint.yml',
          place: { projectId: PROJECT },
        }),
      );
      expect(started.operation.startParams).toMatchObject({
        definitionId: 'project--nested/lint.yml',
        projectDefinition: {
          commitSha: SHA,
          path: '.unstoppable-code/pipelines/nested/lint.yml',
        },
      });
    });

    it('refuses a project workflow with no checkout, or that the commit lacks', async () => {
      const h = projectHarness();
      for (const place of [undefined, { projectId: COWORK }]) {
        expect(
          refusal(
            await outcome(
              h.service.start(
                session,
                start({
                  definitionId: ID,
                  ...(place === undefined ? {} : { place }),
                }),
              ),
            ),
          ),
        ).toMatchObject({
          kind: 'failed_precondition',
          details: { reason: 'project_workflow_place' },
        });
      }
      expect(
        refusal(
          await outcome(
            h.service.start(
              session,
              start({
                definitionId: 'project--missing.yaml',
                place: { projectId: PROJECT },
              }),
            ),
          ),
        ),
      ).toMatchObject({
        kind: 'not_found',
        code: 'core.pipeline.definitionNotFound',
      });
      expect(
        refusal(
          await outcome(
            h.service.start(
              session,
              start({
                definitionId: 'project--../secrets.yaml',
                place: { projectId: PROJECT },
              }),
            ),
          ),
        ).kind,
      ).toBe('invalid_argument');
      expect(h.store.operations.size).toBe(0);
    });
  });

  // CAN-6868 part 3b: a child workflow a run hands over starts as a run of
  // its own, as the run's person, in its target's place (checked as a
  // core.pipeline.execution.start's is), admitted at once in the run's own
  // pool.
  it('starts a delegated child as a run of its own where the run’s person may run it, and nowhere else', async () => {
    const h = located(places());
    // An agent's run: its children's host steps answer to the same chat.
    const chat = {
      projectId: randomUUID(),
      worktreeId: randomUUID(),
      chatId: randomUUID(),
    };
    const root = await h.service.start(
      session,
      start({
        place: { projectId: PROJECT, worktreeId: WORKTREE },
        agent: chat,
      }),
    );
    const rootId = root.operation.record.operationId;
    const child = (
      target: CloudRunChildStartRequest['target'],
      childExecutionId: string = randomUUID(),
    ): CloudRunChildStartRequest => ({
      root: root.operation,
      parentOperationId: rootId,
      hostOperationId: rootId,
      childExecutionId,
      pipelineId: 'child.yaml',
      // A worktree serves the folder workflow; the global scope a shell one.
      document: target.scope === 'global' ? SHELL_ONLY : FOLDER,
      inputs: { topic: 'docs' },
      target,
      kind: 'pipeline',
    });
    const first = child({
      scope: 'worktree',
      workspaceId: PROJECT,
      worktreeId: WORKTREE,
    });
    const started = await h.service.startChild(session, first);
    expect(started).toMatchObject({ admission: 'admitted', replayed: false });
    expect(started.operation.record).toMatchObject({
      operationId: first.childExecutionId,
      parentOperationId: rootId,
    });
    expect(started.operation.startParams).toMatchObject({
      runScope: 'worktree',
      location: { kind: 'worktree', projectId: PROJECT, worktreeId: WORKTREE },
      inputs: { topic: 'docs' },
      agentOrigin: chat,
      child: {
        parentExecutionId: rootId,
        rootExecutionId: rootId,
        hostExecutionId: rootId,
        placement: 'own_sandbox',
        kind: 'pipeline',
      },
      pipelineId: 'child.yaml',
      eventName: 'dispatch',
    });
    expect((await h.store.admission(first.childExecutionId))?.queueKey).toBe(
      cloudRunDelegatedQueueKey(rootId),
    );
    // Its run shows under its parent, as its own workflow.
    const { cloudRunExecution } = await import('../cloud-run-projection');
    expect(cloudRunExecution(started.operation, null)).toMatchObject({
      pipelineId: 'child.yaml',
      parentExecutionId: rootId,
    });
    // A resend finds it.
    expect(await h.service.startChild(session, first)).toMatchObject({
      replayed: true,
    });
    // Its replay (a resume) is checked on its root's definition, and it is
    // never rerun on its own.
    await expect(
      h.service.authorizeReplay(session, {
        operationId: first.childExecutionId,
        control: 'resume',
      }),
    ).resolves.toMatchObject({
      start: { child: { placement: 'own_sandbox' } },
    });
    expect(
      refusal(
        await outcome(
          h.service.rerun(session, {
            operationId: first.childExecutionId,
            idempotencyKey: randomUUID(),
          }),
        ),
      ),
    ).toMatchObject({ kind: 'failed_precondition' });
    const recorded = h.store.operations.size;
    // A worktree of a project the run's owner doesn't hold, or a folder of
    // the run, starts nothing.
    for (const target of [
      {
        scope: 'worktree' as const,
        workspaceId: PERSONAL_PROJECT,
        worktreeId: OTHER_WORKTREE,
      },
      { scope: 'directory' as const, path: 'sub' },
    ])
      expect(
        await outcome(h.service.startChild(session, child(target))),
      ).toMatchObject({ ok: false });
    expect(h.store.operations.size).toBe(recorded);
    // At most eight at once: a ninth waits in the run's pool, and is
    // admitted as another child is released, whatever the owner's pool holds.
    for (let at = 1; at < CLOUD_RUN_DELEGATED_CHILDREN_MAX; at += 1)
      expect(
        await h.service.startChild(session, child({ scope: 'global' })),
      ).toMatchObject({ admission: 'admitted' });
    const ninth = child({ scope: 'global' });
    expect(await h.service.startChild(session, ninth)).toMatchObject({
      admission: 'waiting',
    });
    expect(await h.service.release(first.childExecutionId)).toEqual([
      ninth.childExecutionId,
    ]);
    // A delegated run's own delegated children take its pool, not the one
    // it holds a slot of while it waits on them, so a full pool never
    // stalls its runs; one that declares only `workflow` starts from it.
    const delegatedId = ninth.childExecutionId;
    const nested = {
      ...child({ scope: 'global' }),
      parentOperationId: delegatedId,
      hostOperationId: delegatedId,
      document: SHELL_ONLY.replace(
        'on: dispatch',
        'on:\n  workflow:\n    inputs:\n      topic:\n        type: string',
      ),
    };
    const grandchild = await h.service.startChild(session, nested);
    expect(grandchild).toMatchObject({ admission: 'admitted' });
    expect(grandchild.operation.startParams).toMatchObject({
      eventName: 'workflow',
      child: { parentExecutionId: delegatedId, hostExecutionId: delegatedId },
    });
    expect((await h.store.admission(nested.childExecutionId))?.queueKey).toBe(
      cloudRunDelegatedQueueKey(delegatedId),
    );
    // However they nest, a tree holds at most sixteen live delegated runs;
    // one more is refused, never queued, and records nothing.
    while ((await h.store.liveDelegated(rootId)) < CLOUD_RUN_DELEGATED_TREE_MAX)
      await h.service.startChild(session, {
        ...nested,
        childExecutionId: randomUUID(),
      });
    const full = h.store.operations.size;
    expect(
      refusal(
        await outcome(
          h.service.startChild(session, {
            ...nested,
            childExecutionId: randomUUID(),
          }),
        ),
      ),
    ).toMatchObject({ kind: 'resource_exhausted' });
    expect(h.store.operations.size).toBe(full);
  });

  // CAN-6892 part 2b: a read-only job's variant starts as a `job` child,
  // in the place its parent's answer cut from the variant's commit (a run
  // sandbox of its own), never at its target, and names its kept request.
  it('starts a read-only job variant as a job child in the place pinned for it', async () => {
    const h = located(places());
    const root = await h.service.start(
      session,
      start({ place: { projectId: PROJECT, worktreeId: WORKTREE } }),
    );
    const rootId = root.operation.record.operationId;
    const variantId = randomUUID();
    const commit = 'b'.repeat(40);
    const pinned = {
      kind: 'project' as const,
      projectId: PROJECT,
      templateId: TEMPLATE,
      checkouts: [{ ...CHECKOUT, baseRef: 'feature', baseSha: commit }],
    };
    const isolatedJob = {
      prefix: `web-core-runs/${rootId}.1/1/isolated-jobs/${variantId}/`,
      commit,
      request: { sha256: 'c'.repeat(64), byteSize: 10 },
      logicalJobId: 'look',
    };
    const job: CloudRunChildStartRequest = {
      root: root.operation,
      parentOperationId: rootId,
      hostOperationId: rootId,
      childExecutionId: variantId,
      pipelineId: 'review',
      document: FOLDER,
      inputs: {},
      target: { scope: 'global' },
      kind: 'job',
      // It starts on its parent's event, as its parent did.
      isolatedJob: { ...isolatedJob, location: pinned, eventName: 'dispatch' },
    };
    const started = await h.service.startChild(session, job);
    expect(started).toMatchObject({ admission: 'admitted', replayed: false });
    expect(started.operation.startParams).toMatchObject({
      runScope: 'directory',
      location: pinned,
      child: { placement: 'own_sandbox', kind: 'job' },
      eventName: 'dispatch',
      isolatedJob,
    });
    // A resend finds it; the same variant with another request is refused.
    expect(await h.service.startChild(session, job)).toMatchObject({
      replayed: true,
    });
    expect(
      refusal(
        await outcome(
          h.service.startChild(session, {
            ...job,
            isolatedJob: {
              ...isolatedJob,
              request: { sha256: 'd'.repeat(64), byteSize: 10 },
              location: pinned,
              eventName: 'dispatch',
            },
          }),
        ),
      ),
    ).toMatchObject({ kind: 'invalid_argument' });
    // A job child whose first start died before it was queued is queued
    // again from its own record, without its start being rebuilt.
    const unqueued = { ...job, childExecutionId: randomUUID() };
    const enqueue = h.store.enqueue;
    h.store.enqueue = () => Promise.reject(new Error('connection lost'));
    await expect(h.service.startChild(session, unqueued)).rejects.toThrow(
      'connection lost',
    );
    h.store.enqueue = enqueue;
    expect(await h.store.admission(unqueued.childExecutionId)).toBeNull();
    await h.service.readmitChild(unqueued.childExecutionId);
    expect((await h.store.admission(unqueued.childExecutionId))?.state).toBe(
      'admitted',
    );
    // A job child names its variant, and only a job child does.
    const recorded = h.store.operations.size;
    const withoutVariant: CloudRunChildStartRequest = {
      root: root.operation,
      parentOperationId: rootId,
      hostOperationId: rootId,
      childExecutionId: randomUUID(),
      pipelineId: 'review',
      document: FOLDER,
      inputs: {},
      target: { scope: 'global' },
      kind: 'job',
    };
    for (const malformed of [
      withoutVariant,
      {
        ...job,
        childExecutionId: randomUUID(),
        kind: 'pipeline' as const,
      },
    ])
      expect(
        refusal(await outcome(h.service.startChild(session, malformed))),
      ).toMatchObject({ kind: 'invalid_argument' });
    expect(h.store.operations.size).toBe(recorded);
  });
});

// CAN-6868 follow-up 3: a same-target child's own plugin collections and
// model aliases resolve as the run's person under the run's owner, as a
// core.pipeline.execution.start resolves its run's.
describe('a same-target child’s own capabilities (CAN-6868)', () => {
  it('resolves the child’s own as the run’s person, and refuses as a start does', async () => {
    const resolved: string[] = [];
    const h = harness({
      capabilities: async (context, pipeline) => {
        resolved.push(`${pipeline.name ?? ''}:${context.runOwner.kind}`);
        return (pipeline.model_aliases?.length ?? 0) > 0
          ? {
              ok: true as const,
              capabilities: {
                collections: {},
                modelAliases: {
                  fast: { base: 'claude-sonnet', plugins: false },
                },
              },
            }
          : { ok: true as const, capabilities: null };
      },
    });
    const child = SHELL_ONLY.replace(
      'name: Hello',
      'name: Child\nmodel_aliases:\n  - id: fast\n    name: Fast',
    );
    await expect(
      h.service.resolveChildCapabilities(session, {
        owner: `org:${ORG_A}`,
        document: child,
      }),
    ).resolves.toEqual({
      collections: {},
      modelAliases: { fast: { base: 'claude-sonnet', plugins: false } },
    });
    // One that declares none resolves to nothing.
    await expect(
      h.service.resolveChildCapabilities(session, {
        owner: `org:${ORG_A}`,
        document: SHELL_ONLY,
      }),
    ).resolves.toBeNull();
    expect(resolved).toEqual(['Child:organization', 'Hello:organization']);
    // An owner the person isn't a member of, or a definition that doesn't
    // parse, is refused before anything resolves.
    for (const request of [
      { owner: 'org:00000000-0000-4000-8000-0000000000ee', document: child },
      { owner: `org:${ORG_A}`, document: 'not: [a workflow' },
    ])
      expect(
        refusal(
          await outcome(h.service.resolveChildCapabilities(session, request)),
        ),
      ).toMatchObject({ kind: expect.any(String) });
    expect(resolved).toHaveLength(2);
  });
});

describe('local worktree runs (CAN-6869)', () => {
  it('refuses a checkout GitHub access can never read, and retries only a transient one', () => {
    // An account with no GitHub connection, or whose app can't see the
    // repository, is told what to do; asking again changes nothing until
    // it does. A transient GitHub or setup state stays retryable.
    const refusal = (code: GitHubCloudConnectionError['code']) => {
      const mapped = checkoutRefusal(new GitHubCloudConnectionError(code));
      expect(mapped).toBeInstanceOf(WebCoreError);
      return mapped instanceof WebCoreError ? mapped.payload : null;
    };
    expect(refusal('github-cloud-disconnected')).toMatchObject({
      kind: 'failed_precondition',
      code: CLOUD_RUN_REFUSED_CODE,
      message: 'Connect GitHub to run workflows in this project.',
      details: { reason: 'github_disconnected' },
    });
    for (const code of [
      'github-cloud-needs-install',
      'github-cloud-installation-not-visible',
    ] as const)
      expect(refusal(code)).toMatchObject({
        kind: 'failed_precondition',
        code: CLOUD_RUN_REFUSED_CODE,
        details: { reason: 'github_needs_install' },
      });
    expect(refusal('github-cloud-needs-reauth')).toMatchObject({
      kind: 'failed_precondition',
      details: { reason: 'github_reauth' },
    });
    for (const code of [
      'github-cloud-adoption-pending',
      'github-unavailable',
      'github-rate-limited',
    ] as const)
      expect(refusal(code)).toMatchObject({
        kind: 'unavailable',
        retry: { kind: 'same_request' },
      });
  });

  const PUSHED = 'e'.repeat(40);
  const HOME_PROJECT = '00000000-0000-4000-8000-0000000000a7';
  const SECOND_PROJECT = '00000000-0000-4000-8000-0000000000a8';
  const CHECKOUT = {
    repository: 'acme/app',
    branch: 'feature/x',
    headSha: PUSHED,
  };

  function source(
    overrides: Partial<{
      head: string | null;
      projects: readonly string[];
      worktrees: readonly CloudRunCheckoutWorktree[];
      created: Awaited<ReturnType<CloudRunCheckoutSource['create']>>;
    }> = {},
  ): CloudRunCheckoutSource & { readonly calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      async branchHead(userId, repository, branch) {
        calls.push(
          `head:${userId}:${repository.owner}/${repository.name}:${branch}`,
        );
        return overrides.head === undefined ? PUSHED : overrides.head;
      },
      async projects(userId, owner, repository) {
        calls.push(
          `projects:${userId}:${owner}:${repository.owner}/${repository.name}`,
        );
        return overrides.projects ?? [HOME_PROJECT, SECOND_PROJECT];
      },
      async worktrees(userId, projectIds, branch) {
        calls.push(`worktrees:${userId}:${projectIds.join(',')}:${branch}`);
        return overrides.worktrees ?? [];
      },
      async create(actor, projectId, branch, key) {
        calls.push(`create:${actor.principalId}:${projectId}:${branch}:${key}`);
        return overrides.created ?? { state: 'preparing' };
      },
    };
  }

  const request = {
    owner: `org:${ORG_A}`,
    checkout: CHECKOUT,
    idempotencyKey: 'local-run-1',
  };

  it('reuses the most recently active ready worktree on the pushed branch', async () => {
    const at = (iso: string) => new Date(iso);
    const s = source({
      worktrees: [
        {
          projectId: HOME_PROJECT,
          worktreeId: 'wt-old',
          state: 'ready',
          activeAt: at('2026-11-01T00:00:00Z'),
        },
        {
          projectId: SECOND_PROJECT,
          worktreeId: 'wt-new',
          state: 'ready',
          activeAt: at('2026-11-10T00:00:00Z'),
        },
        {
          projectId: HOME_PROJECT,
          worktreeId: 'wt-setup',
          state: 'preparing',
          activeAt: at('2026-11-12T00:00:00Z'),
        },
      ],
    });
    expect(await cloudRunCheckoutResolver(s)(session, request)).toEqual({
      place: { projectId: SECOND_PROJECT, worktreeId: 'wt-new' },
      head: { branch: 'feature/x', headSha: PUSHED },
    });
    // The head is read on GitHub as the caller, for the run owner's projects.
    expect(s.calls).toEqual([
      'head:1:acme/app:feature/x',
      `projects:1:org:${ORG_A}:acme/app`,
      `worktrees:1:${HOME_PROJECT},${SECOND_PROJECT}:feature/x`,
    ]);
    expect(s.calls.some((call) => call.startsWith('create:'))).toBe(false);
  });

  it('creates a worktree on the existing branch once, and answers preparing until it is ready', async () => {
    const s = source();
    const first = refusal(
      await outcome(cloudRunCheckoutResolver(s)(session, request)),
    );
    expect(first).toMatchObject({
      kind: 'unavailable',
      code: 'core.pipeline.worktreePreparing',
      retry: {
        kind: 'same_request',
        delayMs: CLOUD_RUN_WORKTREE_PREPARING_RETRY_MS,
      },
    });
    // In the oldest of the owner's projects, keyed by the caller's start key.
    const key = cloudRunCheckoutCreateKey(session.principalId, 'local-run-1');
    expect(s.calls.at(-1)).toBe(
      `create:${session.principalId}:${HOME_PROJECT}:feature/x:${key}`,
    );
    expect(cloudRunCheckoutCreateKey(session.principalId, 'local-run-1')).toBe(
      key,
    );
    expect(cloudRunCheckoutCreateKey(session.principalId, 'other')).not.toBe(
      key,
    );
    // While it is being set up, nothing more is created.
    const preparing = source({
      worktrees: [
        {
          projectId: HOME_PROJECT,
          worktreeId: 'wt-setup',
          state: 'preparing',
          activeAt: new Date(),
        },
      ],
    });
    expect(
      refusal(
        await outcome(cloudRunCheckoutResolver(preparing)(session, request)),
      ),
    ).toMatchObject({ code: 'core.pipeline.worktreePreparing' });
    expect(preparing.calls.some((call) => call.startsWith('create:'))).toBe(
      false,
    );
  });

  it('reads its own worktree as it stands: ready runs there, a later failure refuses', async () => {
    // Its create was accepted and set up meanwhile: the start runs there.
    const ready = await cloudRunCheckoutResolver(
      source({ created: { state: 'ready', worktreeId: 'wt-made' } }),
    )(session, request);
    expect(ready).toEqual({
      place: { projectId: HOME_PROJECT, worktreeId: 'wt-made' },
      head: { branch: 'feature/x', headSha: PUSHED },
    });
    // Its setup failed after the create was accepted (the receipt still
    // reads running): the worktree's own state refuses, never preparing.
    const s = source({ created: { state: 'failed' } });
    expect(
      refusal(await outcome(cloudRunCheckoutResolver(s)(session, request))),
    ).toMatchObject({
      kind: 'failed_precondition',
      code: 'core.pipeline.cloudRunRefused',
      details: { reason: 'worktree_failed' },
    });
  });

  it('answers a worktree create refusal as the start declares it', async () => {
    // An insufficient-credits create refusal keeps its message and kind
    // under the start's own code, never an undeclared one.
    const refusalOf = cloudRunCreateRefusal({
      kind: 'failed_precondition',
      code: 'core.worktree.invalidState',
      message: 'Add credits to start a cloud worktree.',
      details: { reason: 'insufficient_credits' },
      retry: { kind: 'never' },
    }).payload;
    expect(refusalOf).toMatchObject({
      kind: 'failed_precondition',
      code: 'core.pipeline.cloudRunRefused',
      message: 'Add credits to start a cloud worktree.',
      details: {
        reason: 'worktree_create_refused',
        createCode: 'core.worktree.invalidState',
        create: { reason: 'insufficient_credits' },
      },
    });
    const { CloudPipelineRunStartErrorSchema } =
      await import('@canopy/protocol/canopy-core');
    expect(CloudPipelineRunStartErrorSchema.safeParse(refusalOf).success).toBe(
      true,
    );
    // One the start declares passes unchanged.
    const declared = {
      kind: 'unavailable' as const,
      message: 'Try again.',
      retry: { kind: 'same_request' as const },
    };
    expect(cloudRunCreateRefusal(declared).payload).toEqual(declared);
  });

  it('refuses a head GitHub does not hold, or a repository with no cloud project, creating nothing', async () => {
    for (const [overrides, reason] of [
      [{ head: null }, 'branch_not_pushed'],
      [{ head: 'f'.repeat(40) }, 'head_not_pushed'],
      [{ projects: [] }, 'no_cloud_project'],
    ] as const) {
      const s = source(overrides);
      expect(
        refusal(await outcome(cloudRunCheckoutResolver(s)(session, request))),
      ).toMatchObject({
        kind: 'failed_precondition',
        code: 'core.pipeline.cloudRunRefused',
        details: { reason },
      });
      expect(s.calls.some((call) => call.startsWith('create:'))).toBe(false);
    }
  });

  it('starts at a pushed branch over the wire, never beside a named project', async () => {
    const { WEB_CORE_CLOUD_PIPELINE_RUN_OPERATIONS } =
      await import('../cloud-pipeline-runs');
    const { webCoreCloudRunService } = await import('../cloud-run-service');
    const { CLOUD_PIPELINE_RUN_TARGET_ID } =
      await import('@canopy/protocol/canopy-core');
    const operation =
      WEB_CORE_CLOUD_PIPELINE_RUN_OPERATIONS['core.pipeline.execution.start'];
    const recorded = await harness().service.start(session, start());
    const forward = jest
      .spyOn(webCoreCloudRunService, 'start')
      .mockResolvedValue(recorded);
    try {
      const params = (scope: Record<string, string>, key: string) => ({
        scope,
        checkout: CHECKOUT,
        definitionId: 'project--check.yaml',
        owner: `org:${ORG_A}`,
        _meta: { idempotencyKey: key },
      });
      const both = await outcome(
        operation.handle({
          session,
          params: params(
            {
              targetId: CLOUD_PIPELINE_RUN_TARGET_ID,
              workspaceId: HOME_PROJECT,
            },
            'both',
          ),
        }),
      );
      expect(both.ok ? null : both.error.kind).toBe('invalid_argument');
      expect(forward).not.toHaveBeenCalled();
      // The branch goes to the run service as it is: it resolves after
      // reading the key's receipt, so a resend replays its recorded run.
      await operation.handle({
        session,
        params: params({ targetId: CLOUD_PIPELINE_RUN_TARGET_ID }, 'local-1'),
      });
      expect(forward).toHaveBeenLastCalledWith(
        session,
        expect.objectContaining({
          checkout: CHECKOUT,
          idempotencyKey: 'local-1',
        }),
      );
      expect(forward.mock.lastCall?.[1]).not.toHaveProperty('place');
    } finally {
      forward.mockRestore();
    }
  });
});
