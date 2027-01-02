jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/cloud/cloud-service', () => ({ ensureAccount: jest.fn() }));
jest.mock('@/lib/uploads/private-object-storage', () => ({
  readPrivateObject: jest.fn(),
}));
import { standIn } from '@/test/stand-in';
import { createHash } from 'node:crypto';
import {
  WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES,
  WorkerPipelineExecutionStartParamsSchema,
  type WorkerPipelineExecutionHandoffExportParams,
} from '@canopy/protocol/canopy-core';
import { CloudRunnerCallError } from '../cloud-runner-binding';
import type {
  CloudRunCarriedAnswers,
  CloudRunResumeRequest,
} from '../cloud-run-supervision-store';
import { createCloudRunSupervisorRunner } from '../cloud-run-supervisor-runner';
import type { CloudRunIncarnationStaging } from '../cloud-run-supervisor-staging';

const RUN = '0b6c5b0e-6a5f-4c39-9a1e-3f4f7a1d2c11';
const REF = { operationId: RUN, incarnation: 2, incarnationId: `${RUN}.2` };
const NOW = new Date('2026-11-12T12:00:00.000Z');
const HANDOFF = Buffer.alloc(WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES * 2 + 17, 7);
const RESUMED = { ok: true, resumed: true };
const TRANSIENT = { ok: false, error: 'transient' };

const sha = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

const runnerError = (kind: 'not_found' | 'failed_precondition', code: string) =>
  new CloudRunnerCallError({
    kind,
    code: `worker.pipeline.${code}`,
    message: code,
    retry: { kind: 'never' },
  });

async function runner(
  options: {
    stored?: Uint8Array | null;
    reasons?: { id: string; kind: string }[];
    asked?: CloudRunResumeRequest;
    carried?: CloudRunCarriedAnswers;
    lostResumes?: number;
    busyImports?: number;
    neverRestores?: boolean;
    startRestoring?: boolean;
    unkeyed?: boolean;
    lostSnapshots?: number;
    digest?: string;
  } = {},
) {
  const { stored = HANDOFF } = options;
  const state = {
    reasons: options.reasons ?? [{ id: 'checkpoint-1', kind: 'host_rollover' }],
    lostResumes: options.lostResumes ?? 0,
    busyImports: options.busyImports ?? 0,
    lostSnapshots: options.lostSnapshots ?? 0,
    keepFails: false,
    restored: Buffer.alloc(0),
  };
  const order: string[] = [];
  const exportsRequested: WorkerPipelineExecutionHandoffExportParams[] = [];
  const audiences: unknown[] = [];
  const starts: unknown[] = [];
  const resumes: { params: Record<string, unknown> }[] = [];
  const saved: { reason: string; bytes: Uint8Array }[] = [];
  const kept = new Map<string, CloudRunIncarnationStaging>();
  const client = {
    closed: false,
    attached: { credentialId: 'cred-2', leaseEpoch: 2 },
    get: async () => ({
      execution: { status: 'paused', statusReasonKinds: [] },
      detail: { statusReasons: state.reasons },
    }),
    start: async (params: unknown) => {
      order.push('start');
      if (options.startRestoring)
        throw runnerError('failed_precondition', 'startFailed');
      starts.push(params);
      return { execution: { status: 'paused' }, params };
    },
    runControl: async (control: { params: Record<string, unknown> }) => {
      order.push('resume');
      resumes.push(control);
      if (state.lostResumes-- > 0) throw new Error('The answer was lost.');
      return { control };
    },
    checkpoint: async () => {
      order.push('checkpoint');
      return { execution: { status: 'paused' } };
    },
    bound: async () => ({ reportLease: async () => undefined }),
    close: () => undefined,
  };
  const port = createCloudRunSupervisorRunner({
    relay: () => ({
      relayUrl: 'wss://relay.example',
      secret: 's'.repeat(40),
      sessionSecret: 't'.repeat(40),
    }),
    now: () => NOW,
    envPrefix: 'CANOPY',
    secrets: standIn({}),
    run: async () =>
      standIn({
        record: {
          operationId: RUN,
          owner: { kind: 'principal', id: 'user:u' },
          status: 'running',
          revision: 1,
        },
        statusReason: null,
        initiatorId: null,
        definition: { contentHash: 'c'.repeat(64), packageDigest: null },
        startParams: {
          version: 1,
          definitionId: 'def-1',
          source: 'shared',
          owner: 'personal',
          eventName: 'dispatch',
          inputs: {},
          runScope: 'global',
          document:
            'name: Nightly\non:\n  dispatch: {}\njobs:\n  one:\n    steps:\n      - run: echo hi\n',
        },
        retainUntil: null,
      }),
    leaseExpiry: async () => null,
    issueCredential: async () => ({
      credentialId: 'cred-2',
      token: 'tok',
      sessionKey: 'k'.repeat(43),
      relayUrl: 'wss://relay.example/v1/runner',
      expiresAt: new Date(NOW.getTime() + 3_600_000).toISOString(),
    }),
    resolveSecrets: async () => ({ env: {}, secrets: [] }),
    stageSecrets: async ({ audience }) => {
      audiences.push(audience);
      return standIn({
        activation: { kind: 'activation' },
        bindings: [
          {
            name: 'API_TOKEN',
            source: { kind: 'integration-token', provider: 'linear' },
          },
        ],
        env: {},
        guard: { rejects: () => false },
        guardValues: [],
      });
    },
    pipelineData: {
      records: {
        get: async () => null,
        record: async () => ({ generation: 1, replaced: null }),
        appendEvents: async () => undefined,
      },
    },
    staging: {
      save: async (ref, staging) => {
        if (options.unkeyed) return false;
        kept.set(ref.incarnationId, staging);
        return true;
      },
      load: async (ref) => kept.get(ref.incarnationId) ?? null,
      keepResume: async (ref, resumeReasonIds) => {
        if (state.keepFails) throw new Error('Database busy.');
        const staging = kept.get(ref.incarnationId);
        if (staging === undefined) return 'unavailable';
        kept.set(ref.incarnationId, { ...staging, resumeReasonIds });
        return 'kept';
      },
      clear: async () => undefined,
    },
    openClient: () => standIn(client),
    ingest: async () => standIn({ outcome: 'closed' }),
    followHostRequests: async () => standIn({ close: () => undefined }),
    handoff: {
      latest: async () =>
        stored && {
          checkpointId: 'cp-1',
          leaseEpoch: 1,
          eventSequence: BigInt(5),
          reason: 'host_rollover',
          objectKey: 'k',
          byteSize: BigInt(stored.byteLength),
          sha256: `sha256:${sha(stored)}`,
        },
      read: async () => stored ?? new Uint8Array(),
      store: async ({ reason, bytes }) => {
        order.push('store');
        saved.push({ reason, bytes });
      },
    },
    delay: async () => undefined,
    resumes: {
      pending: async () => options.asked ?? null,
      carried: async () => options.carried ?? null,
    },
    handoffRunner: () => ({
      exportHandoff: async (params) => {
        order.push('export');
        exportsRequested.push(params);
        const { snapshot } = params;
        if (snapshot !== undefined && state.lostSnapshots-- > 0)
          throw runnerError('not_found', 'handoffSnapshotGone');
        const offset = snapshot?.offset ?? 0;
        const chunk = HANDOFF.subarray(
          offset,
          offset + WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES,
        );
        return {
          archive: {
            sha256: options.digest ?? sha(HANDOFF),
            byteSize: HANDOFF.byteLength,
          },
          offset,
          chunk: Buffer.from(chunk).toString('base64'),
          complete: offset + chunk.byteLength >= HANDOFF.byteLength,
        };
      },
      importHandoff: async ({ offset, chunk, archive }) => {
        if (offset === 0) order.push('import');
        if (state.busyImports-- > 0)
          throw runnerError('failed_precondition', 'handoffBusy');
        expect(offset).toBe(state.restored.byteLength);
        state.restored = Buffer.concat([
          state.restored,
          Buffer.from(chunk, 'base64'),
        ]);
        return {
          received: state.restored.byteLength,
          complete:
            !options.neverRestores && sha(state.restored) === archive.sha256,
        };
      },
    }),
  });
  await port.activation(REF);
  port.attached(REF);
  return {
    port,
    state,
    order,
    audiences,
    starts,
    resumes,
    saved,
    exportsRequested,
  };
}

describe('moving a cloud run to another machine: saving it', () => {
  it.each([
    ['a rolling run, pausing it first', true, 'host_rollover', ['checkpoint']],
    ['a run already paused', false, 'paused', []],
  ])('saves %s', async (_which, rolling, reason, order) => {
    const run = await runner();
    expect(await run.port.save(REF, rolling)).toEqual({ ok: true });
    expect(run.order).toEqual([
      ...order,
      'export',
      'export',
      'export',
      'store',
    ]);
    const requests = run.exportsRequested;
    expect(new Set(requests.map(({ requestId }) => requestId)).size).toBe(3);
    const sha256 = sha(HANDOFF);
    expect(requests.map(({ snapshot }) => snapshot)).toEqual([
      undefined,
      { sha256, offset: WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES },
      { sha256, offset: WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES * 2 },
    ]);
    expect(run.saved.map((each) => each.reason)).toEqual([reason]);
    expect(HANDOFF.equals(run.saved[0]?.bytes ?? Buffer.alloc(0))).toBe(true);
  });

  it('reads the run again from the start when the runner loses its copy midway, once', async () => {
    const once = await runner({ lostSnapshots: 1 });
    expect(await once.port.save(REF, false)).toEqual({ ok: true });
    expect(HANDOFF.equals(once.saved[0]?.bytes ?? Buffer.alloc(0))).toBe(true);
    const twice = await runner({ lostSnapshots: 2 });
    expect(await twice.port.save(REF, false)).toMatchObject({ ok: false });
    expect(twice.saved).toEqual([]);
  });

  it('never keeps a copy that arrived damaged', async () => {
    const run = await runner({ digest: 'f'.repeat(64) });
    expect(await run.port.save(REF, false)).toMatchObject({ ok: false });
    expect(run.saved).toEqual([]);
  });
});

describe('moving a cloud run to another machine: carrying on', () => {
  it.each(['resume', 'start'] as const)(
    'restores the saved run on a %s, and hands over secrets only with the resume',
    async (intent) => {
      const run = await runner();
      expect(await run.port.launch(REF, intent)).toEqual(RESUMED);
      expect(run.order).toEqual(['import', 'start', 'resume']);
      expect(run.state.restored.equals(HANDOFF)).toBe(true);
      expect(run.audiences).toEqual([
        {
          operation: 'worker.pipeline.execution.resume',
          key: `resume:${RUN}:2`,
        },
      ]);
      expect(
        WorkerPipelineExecutionStartParamsSchema.parse(run.starts[0]).secrets,
      ).toBeUndefined();
      expect(run.resumes).toEqual([
        expect.objectContaining({
          operation: 'worker.pipeline.execution.resume',
          params: expect.objectContaining({
            requestId: `resume:${RUN}:2`,
            executionId: RUN,
            initiationSource: 'automation',
            secrets: [expect.objectContaining({ name: 'API_TOKEN' })],
          }),
        }),
      ]);
    },
  );

  it('refuses to resume a run that was never saved', async () => {
    const run = await runner({ stored: null });
    expect(await run.port.launch(REF, 'resume')).toMatchObject({
      ok: false,
      error: 'refused',
    });
    expect(run.order).toEqual([]);
  });

  it('starts nothing when the runner could not restore the whole run', async () => {
    const run = await runner({ neverRestores: true });
    expect(await run.port.launch(REF, 'resume')).toMatchObject({ ok: false });
    expect(run.starts).toEqual([]);
  });

  it('waits out a restore under way, then restores the run itself', async () => {
    const run = await runner({ busyImports: 2 });
    expect(await run.port.launch(REF, 'resume')).toEqual(RESUMED);
    expect(run.order).toEqual([
      'import',
      'import',
      'import',
      'start',
      'resume',
    ]);
    expect(run.state.restored.equals(HANDOFF)).toBe(true);
  });

  it('joins a run an earlier attempt restored, and does not restore it again', async () => {
    const run = await runner({ busyImports: Infinity });
    expect(await run.port.launch(REF, 'resume')).toEqual(RESUMED);
    expect(run.order).toEqual([
      ...Array<string>(15).fill('import'),
      'start',
      'resume',
    ]);
    run.order.length = 0;
    expect(await run.port.launch(REF, 'resume')).toEqual(RESUMED);
    expect(run.order).toEqual(['start', 'resume']);
  });

  it('resumes nothing while the runner still restores the run', async () => {
    const run = await runner({ busyImports: Infinity, startRestoring: true });
    expect(await run.port.launch(REF, 'resume')).toMatchObject(TRANSIENT);
    expect(run.resumes).toEqual([]);
  });

  it('sends the very same resume after a lost answer, whatever the run waits for by then', async () => {
    const pauseResponses = [
      { jobId: 'build', stepId: 'ask', answers: { ok: true } },
    ];
    const run = await runner({
      lostResumes: 1,
      reasons: [
        { id: 'checkpoint-1', kind: 'host_rollover' },
        { id: 'approve-1', kind: 'action_paused' },
        { id: 'approve-2', kind: 'action_paused' },
      ],
      asked: {
        requestId: 'person-resume',
        statusReasonIds: ['approve-1'],
        pauseResponses,
      },
    });
    expect(await run.port.launch(REF, 'resume')).toMatchObject(TRANSIENT);
    run.state.reasons = [{ id: 'approve-2', kind: 'action_paused' }];
    expect(await run.port.launch(REF, 'resume')).toEqual(RESUMED);
    expect(run.order).toEqual(['import', 'start', 'resume', 'start', 'resume']);
    expect(run.resumes[0]).toMatchObject({
      params: {
        initiationSource: 'user',
        statusReasonIds: ['checkpoint-1', 'approve-1'],
        pauseResponses,
      },
    });
    expect(run.resumes[1]).toEqual(run.resumes[0]);
  });

  it('sends no resume until what it resumes is written down', async () => {
    const run = await runner();
    run.state.keepFails = true;
    expect(await run.port.launch(REF, 'resume')).toMatchObject(TRANSIENT);
    expect(run.resumes).toEqual([]);
    run.state.keepFails = false;
    expect(await run.port.launch(REF, 'resume')).toEqual(RESUMED);
    expect(run.resumes).toHaveLength(1);
  });

  it('still resumes where nothing can be written down', async () => {
    const run = await runner({ unkeyed: true });
    expect(await run.port.launch(REF, 'resume')).toEqual(RESUMED);
    expect(run.resumes).toHaveLength(1);
  });
});

describe('what a moved run resumes', () => {
  const ask = { id: 'ask-1', kind: 'input_required' };
  const approve = { id: 'approve-1', kind: 'action_paused' };
  const rollover = { id: 'checkpoint-1', kind: 'host_rollover' };
  const pauseResponses = [
    {
      checkpointId: 'ask-1',
      jobId: 'build',
      stepId: 'ask',
      answers: { ok: true },
    },
  ];

  it.each<
    [string, Parameters<typeof runner>[0], Record<string, unknown> | null]
  >([
    [
      'only the move, not a pause a person must answer',
      {
        reasons: [
          rollover,
          ask,
          approve,
          { id: 'sign-in-1', kind: 'provider_sign_in' },
        ],
      },
      { statusReasonIds: ['checkpoint-1'], initiationSource: 'automation' },
    ],
    [
      'nothing when it only waits for a person',
      { reasons: [ask, approve] },
      null,
    ],
    [
      'with the answers already given to the same checkpoint',
      {
        reasons: [ask],
        carried: { pauseResponses, checkpointId: 'cp-1' },
      },
      {
        initiationSource: 'automation',
        pauseResponses,
      },
    ],
    [
      'nothing with answers given to another checkpoint',
      {
        reasons: [ask],
        carried: { pauseResponses, checkpointId: 'cp-0' },
      },
      null,
    ],
    [
      'every pause when a person asked without naming any',
      { reasons: [approve], asked: { requestId: 'plain-resume' } },
      { initiationSource: 'user' },
    ],
    [
      'as the automation that asked',
      {
        asked: {
          requestId: 'scheduled-resume',
          initiationSource: 'automation',
          persistInitiationSource: true,
        },
      },
      { initiationSource: 'automation', persistInitiationSource: true },
    ],
  ])('is %s', async (_what, options, params) => {
    const run = await runner(options);
    expect(await run.port.launch(REF, 'resume')).toMatchObject({ ok: true });
    expect(run.resumes).toHaveLength(params === null ? 0 : 1);
    const { statusReasonIds, ...rest } = params ?? {};
    expect(run.resumes[0]?.params.statusReasonIds).toEqual(statusReasonIds);
    if (params !== null) expect(run.resumes[0]?.params).toMatchObject(rest);
  });

  it('is started over in the name of whoever asked, when it was never saved', async () => {
    const run = await runner({
      stored: null,
      asked: { requestId: 'restart', initiationSource: 'automation' },
    });
    expect(await run.port.launch(REF, 'start')).toEqual({ ok: true });
    expect(run.starts[0]).toMatchObject({ initiationSource: 'automation' });
  });
});
