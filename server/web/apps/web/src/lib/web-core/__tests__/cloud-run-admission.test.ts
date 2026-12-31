jest.mock('@/lib/prisma', () => ({ prisma: {} }));
import { createHash, randomUUID } from 'node:crypto';
import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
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
  cloudRunCheckoutResolver,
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
  type WebCoreAdmissionEntry,
  type WebCoreOperationView,
} from '../run-records';
import { outcome, webCoreTestSession } from './outcome';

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

const CATALOG: readonly CloudModelOption[] = [
  {
    modelId: 'anthropic/claude-opus-5.6',
    label: 'Opus 5.6',
    harness: 'claude',
  },
  {
    modelId: 'anthropic/claude-sonnet-5.6',
    label: 'Sonnet 5.6',
    harness: 'claude',
  },
  {
    modelId: 'anthropic/claude-haiku-5.5',
    label: 'Haiku 5.5',
    harness: 'claude',
  },
  { modelId: 'openai/gpt-6.1-terra', label: 'GPT 6.1 Terra', harness: 'codex' },
];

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
    capabilities?: CloudRunServiceDeps['capabilities'];
    locations?: CloudRunServiceDeps['locations'];
    projectDefinitions?: CloudRunServiceDeps['projectDefinitions'];
    runLocations?: CloudRunServiceDeps['runLocations'];
  } = {},
) {
  const stoppedBrands = new Set<string>();
  const store = memoryStore((queueKey) =>
    isCloudRunDelegatedQueueKey(queueKey)
      ? CLOUD_RUN_DELEGATED_CHILDREN_MAX
      : (options.cap ?? 5),
  );
  const choices = memoryChoices();
  const plans = memoryPlans();
  const policy: {
    settings: CanopyOrgEnforcedSettings[];
  } = { settings: [] };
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
    models: async (_userId, owner) =>
      cloudRunModelCheck(CATALOG, policy.settings, owner),
    modelChoices: choices,
    plans,
    enabled: async () => options.enabled ?? true,
    stopped: async (brandId) => stoppedBrands.has(brandId),
    pressured: async () => false,
    capabilities:
      options.capabilities ??
      (async () => ({ ok: true as const, capabilities: null })),
    capabilityDelivery: true,
    ...(options.locations && { locations: options.locations }),
    ...(options.projectDefinitions && {
      projectDefinitions: options.projectDefinitions,
    }),
    ...(options.runLocations && { runLocations: options.runLocations }),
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
    stoppedBrands,
  };
}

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
      sandbox: { vcpus: 2, memoryBytes: 4 * GIB, source: 'scope_default' },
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
});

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
        expect.objectContaining({
          reason: 'child_pipeline',
          parityId: 'G2',
          stepIndex: 1,
        }),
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

    h.snapshots.clear();
    const replay = await h.service.authorizeReplay(session, {
      operationId: result.operation.record.operationId,
      control: 'rerun',
    });
    expect(replay.start.document).toBe(SHELL_ONLY);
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

    h.sources.shared = row(`${SHELL_ONLY}# edited\n`, ORG_A_OWNER);
    const allowed = await h.service.authorizeReplay(session, {
      operationId,
      control: 'resume',
    });
    expect(allowed.start.document).toBe(SHELL_ONLY);
    expect(allowed.pin).toEqual(operation.definition);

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
    const long = await h.service.rerun(session, {
      operationId,
      idempotencyKey: 'k'.repeat(512),
    });
    expect(
      long.operation.record.receipt.idempotencyKey?.length,
    ).toBeLessThanOrEqual(512);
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
        blockedModelIds: ['anthropic/claude-sonnet-5.6'],
        reviewedModelIds: CATALOG.map((model) => model.modelId),
      },
    ],
  };

  function agents() {
    const h = harness({ shared: row(AGENTS, ORG_A_OWNER) });
    h.policy.settings = [ORG_POLICY];
    return h;
  }

  const definition = {
    definitionId: `shared:canopy-cloud:${SHARED_ID}`,
    owner: `org:${ORG_A}`,
  };

  function choicesOf(
    items: readonly { itemKey: string; alternatives: { modelId: string }[] }[],
  ) {
    return items.map((item) => ({
      itemKey: item.itemKey,
      modelId: item.alternatives[0]?.modelId ?? 'none',
    }));
  }

  function confirmAll(shown: CloudModelPreflightResult) {
    return {
      definitionHash: shown.definitionHash,
      policyFingerprint: shown.policyFingerprint,
      choices: choicesOf(shown.items),
    };
  }

  it('refuses a start until every listed step has a confirmed model, recording and saving nothing', async () => {
    const h = agents();
    const shown = await h.service.preflightModels(session, definition);
    const all = choicesOf(shown.items);
    for (const choices of [
      undefined,
      [],
      all.slice(1),
      all.map((choice, index) =>
        index === 5
          ? { ...choice, modelId: 'anthropic/claude-sonnet-5.6' }
          : choice,
      ),
      all.map((choice, index) =>
        index === 6 ? { ...choice, modelId: 'openai/gpt-6.1-terra' } : choice,
      ),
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

  const FOLDER = `name: Folder
scope: directory
on: dispatch
jobs:
  look:
    steps:
      - uses: builtin/git-workspace-details
`;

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

  function located(source: CloudRunLocationSource) {
    return harness({
      shared: row(FOLDER, ORG_A_OWNER),
      locations: cloudRunLocationResolver(source),
      runLocations: new Set<Kind>(['project', 'cowork', 'worktree']),
    });
  }

  it("refuses a place the run owner doesn't hold, or that can't run yet", async () => {
    const cases: readonly {
      readonly source: CloudRunLocationSource;
      readonly place: { projectId: string; worktreeId?: string };
      readonly kind: string;
      readonly reason?: string;
    }[] = [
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
    const ID = 'project--check.yaml';
    const FILE = '.canopy/pipelines/check.yaml';
    const HEAD = 'c'.repeat(40);

    function projectHarness(
      files: ReadonlyMap<string, string> = new Map([
        [`acme/app@${'a'.repeat(40)}:${FILE}`, FOLDER],
        [`acme/app@${HEAD}:${FILE}`, FOLDER.replace('Folder', 'Worktree')],
      ]),
    ) {
      const reads: string[] = [];
      const h = harness({
        shared: null,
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

  it('starts a delegated child as a run of its own where the run’s person may run it, and nowhere else', async () => {
    const h = located(places());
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
    const { cloudRunExecution } = await import('../cloud-run-projection');
    expect(cloudRunExecution(started.operation, null)).toMatchObject({
      pipelineId: 'child.yaml',
      parentExecutionId: rootId,
    });
    expect(await h.service.startChild(session, first)).toMatchObject({
      replayed: true,
    });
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

describe('local worktree runs (CAN-6869)', () => {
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
});
