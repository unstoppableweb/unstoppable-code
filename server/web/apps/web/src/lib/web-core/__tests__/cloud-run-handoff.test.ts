// CAN-6619 (cloud pipelines CP-19) part 4: a cloud run moves between runner
// incarnations with its handoff (CAN-6376). The web core reads the archive
// from the runner in order, by its snapshot, checks it against the digest
// the runner named and stores it as the run's checkpoint; a dropped snapshot
// is read again once. A new incarnation gets the newest checkpoint back in
// order, then the run's portable start without secrets and a resume that
// carries them, its grant naming that resume.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/cloud/cloud-service', () => ({ ensureAccount: jest.fn() }));
jest.mock('@/lib/uploads/private-object-storage', () => ({
  readPrivateObject: jest.fn(),
}));
import { createHash } from 'node:crypto';
import {
  WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES,
  WorkerPipelineExecutionStartParamsSchema,
  type WorkerPipelineExecutionHandoffExportParams,
  type WorkerPipelineExecutionHandoffImportParams,
} from '@canopy/protocol/canopy-core';
import { CloudRunnerCallError } from '../cloud-runner-binding';
import {
  CloudRunHandoffError,
  exportCloudRunHandoff,
  importCloudRunHandoff,
  type CloudRunHandoffRunner,
} from '../cloud-run-handoff';
import type {
  CloudRunCarriedAnswers,
  CloudRunResumeRequest,
} from '../cloud-run-supervision-store';
import { createCloudRunSupervisorRunner } from '../cloud-run-supervisor-runner';
import type { CloudRunIncarnationStaging } from '../cloud-run-supervisor-staging';

const RUN = '0b6c5b0e-6a5f-4c39-9a1e-3f4f7a1d2c11';
const NOW = new Date('2026-11-12T12:00:00.000Z');

function sha(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** A runner that serves one archive, by snapshot, as CAN-6376 does. */
function exportingRunner(
  archive: Uint8Array,
  options: { dropSnapshotOnce?: boolean } = {},
) {
  const calls: WorkerPipelineExecutionHandoffExportParams[] = [];
  let dropped = options.dropSnapshotOnce !== true;
  const runner: CloudRunHandoffRunner = {
    exportHandoff: async (params) => {
      calls.push(params);
      if (params.snapshot !== undefined && !dropped) {
        dropped = true;
        throw new CloudRunnerCallError({
          kind: 'not_found',
          code: 'worker.pipeline.handoffSnapshotGone',
          message: 'The snapshot is gone.',
          retry: { kind: 'never' },
        });
      }
      const offset = params.snapshot?.offset ?? 0;
      const chunk = archive.subarray(
        offset,
        offset + WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES,
      );
      return {
        archive: { sha256: sha(archive), byteSize: archive.byteLength },
        offset,
        chunk: Buffer.from(chunk).toString('base64'),
        complete: offset + chunk.byteLength >= archive.byteLength,
      };
    },
    importHandoff: async () => ({ received: 0, complete: false }),
  };
  return { runner, calls };
}

function importingRunner() {
  const calls: WorkerPipelineExecutionHandoffImportParams[] = [];
  let received = Buffer.alloc(0);
  const runner: CloudRunHandoffRunner = {
    exportHandoff: async () => ({}),
    importHandoff: async (params) => {
      calls.push(params);
      expect(params.offset).toBe(received.byteLength);
      received = Buffer.concat([received, Buffer.from(params.chunk, 'base64')]);
      return {
        received: received.byteLength,
        complete:
          received.byteLength === params.archive.byteSize &&
          sha(received) === params.archive.sha256,
      };
    },
  };
  return { runner, calls, received: () => received };
}

describe('a cloud run’s handoff between incarnations (CP-19 part 4)', () => {
  const archive = Buffer.alloc(
    WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES * 2 + 17,
    7,
  );

  it('reads the archive in order by its snapshot and checks its digest', async () => {
    const { runner, calls } = exportingRunner(archive);
    const bytes = await exportCloudRunHandoff(runner, {
      executionId: RUN,
      requestKey: 'handoff:r:1',
    });
    expect(Buffer.from(bytes).equals(archive)).toBe(true);
    expect(calls.map((call) => call.snapshot?.offset ?? null)).toEqual([
      null,
      WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES,
      WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES * 2,
    ]);
    // Every call is keyed by its offset, so a resend joins the first.
    expect(new Set(calls.map((call) => call.requestId)).size).toBe(3);
  });

  it('reads a dropped snapshot again from the start, once', async () => {
    const { runner, calls } = exportingRunner(archive, {
      dropSnapshotOnce: true,
    });
    const bytes = await exportCloudRunHandoff(runner, {
      executionId: RUN,
      requestKey: 'k',
    });
    expect(Buffer.from(bytes).equals(archive)).toBe(true);
    expect(calls.filter((call) => call.snapshot === undefined)).toHaveLength(2);
  });

  it('refuses an archive that does not match the digest the runner named', async () => {
    const runner: CloudRunHandoffRunner = {
      exportHandoff: async () => ({
        archive: { sha256: 'f'.repeat(64), byteSize: 3 },
        offset: 0,
        chunk: Buffer.from('abc').toString('base64'),
        complete: true,
      }),
      importHandoff: async () => ({}),
    };
    await expect(
      exportCloudRunHandoff(runner, { executionId: RUN, requestKey: 'k' }),
    ).rejects.toBeInstanceOf(CloudRunHandoffError);
  });

  it('sends the archive back in order and needs the runner to restore it', async () => {
    const { runner, calls, received } = importingRunner();
    await importCloudRunHandoff(runner, {
      executionId: RUN,
      requestKey: 'h',
      bytes: archive,
    });
    expect(calls.map((call) => call.offset)).toEqual([
      0,
      WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES,
      WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES * 2,
    ]);
    expect(received().equals(archive)).toBe(true);
    const refusing: CloudRunHandoffRunner = {
      exportHandoff: async () => ({}),
      importHandoff: async (params) => ({
        received: params.offset,
        complete: false,
      }),
    };
    await expect(
      importCloudRunHandoff(refusing, {
        executionId: RUN,
        requestKey: 'h',
        bytes: Buffer.from('x'),
      }),
    ).rejects.toBeInstanceOf(CloudRunHandoffError);
  });
});

describe('the runner port’s save and resume (CP-19 part 4)', () => {
  const REF = { operationId: RUN, incarnation: 2, incarnationId: `${RUN}.2` };
  const RELAY = {
    relayUrl: 'wss://relay.example',
    secret: 's'.repeat(40),
    sessionSecret: 't'.repeat(40),
  };
  const DOCUMENT =
    'name: Nightly\non:\n  dispatch: {}\njobs:\n  one:\n    steps:\n      - run: echo hi\n';
  const run = {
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
      document: DOCUMENT,
    },
    retainUntil: null,
  };

  function harness(
    stored: Uint8Array | null,
    faults: {
      resume?: number;
      /** The runner refuses the start while it restores. */
      startRestoring?: boolean;
      /** The restored run's pause reasons; a rollover's checkpoint by default. */
      reasons?: Array<{ id: string; kind: string }>;
      /** The staging store has no envelope key, so it keeps nothing. */
      unkeyed?: boolean;
      /** A resume kept for the run while it had no sandbox. */
      asked?: CloudRunResumeRequest;
      /** The answers of a person's resume that landed, and its checkpoint. */
      carried?: CloudRunCarriedAnswers;
      /** Imports the runner answers busy, all when true. */
      importBusy?: boolean | number;
    } = {},
  ) {
    const order: string[] = [];
    let resumeFaults = faults.resume ?? 0;
    let busyImports =
      faults.importBusy === true
        ? Number.POSITIVE_INFINITY
        : faults.importBusy === false
          ? 0
          : (faults.importBusy ?? 0);
    const audiences: unknown[] = [];
    const saved: Array<{ reason: string; bytes: Uint8Array }> = [];
    /** The restored run's pause reasons as the runner reads them now. */
    const reasons = {
      now: faults.reasons ?? [{ id: 'checkpoint-1', kind: 'host_rollover' }],
    };
    const kept = new Map<string, CloudRunIncarnationStaging>();
    const keepFails = { value: false, unkeyed: faults.unkeyed === true };
    const archive = Buffer.from('the run, as the runner packed it');
    const client = {
      closed: false,
      attached: { credentialId: 'cred-2', leaseEpoch: 2 },
      get: jest.fn(async () => ({
        execution: { status: 'paused', statusReasonKinds: [] },
        detail: { statusReasons: reasons.now },
      })),
      start: jest.fn(async (params: unknown) => {
        order.push('start');
        if (faults.startRestoring === true)
          throw new CloudRunnerCallError({
            kind: 'failed_precondition',
            code: 'worker.pipeline.startFailed',
            message: 'The workflow run could not start.',
            retry: { kind: 'never' },
          });
        return { execution: { status: 'paused' }, params };
      }),
      runControl: jest.fn(async (control: unknown) => {
        order.push('resume');
        if (resumeFaults > 0) {
          resumeFaults -= 1;
          throw new Error('The relay dropped the answer.');
        }
        return { control };
      }),
      checkpoint: jest.fn(async () => {
        order.push('checkpoint');
        return { execution: { status: 'paused' } };
      }),
      bound: jest.fn(async () => ({ reportLease: async () => undefined })),
      close: jest.fn(),
    };
    const exporter = exportingRunner(archive);
    const importer = importingRunner();
    const port = createCloudRunSupervisorRunner({
      relay: () => RELAY,
      now: () => NOW,
      envPrefix: 'CANOPY',
      secrets: {} as never,
      run: async () => run as never,
      leaseExpiry: async () => null,
      issueCredential: (async () => ({
        credentialId: 'cred-2',
        token: 'tok',
        sessionKey: 'k'.repeat(43),
        relayUrl: 'wss://relay.example/v1/runner',
        expiresAt: new Date(NOW.getTime() + 3_600_000).toISOString(),
      })) as never,
      stageSecrets: (async (input: { audience: unknown }) => {
        audiences.push(input.audience);
        return {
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
        };
      }) as never,
      // No pipeline has data saved yet.
      pipelineData: {
        records: {
          get: async () => null,
          record: async () => ({ generation: 1, replaced: null }),
          appendEvents: async () => undefined,
        },
      },
      staging: {
        save: async (ref, staging) => {
          // As the store with no envelope key: nothing is kept.
          if (keepFails.unkeyed) return false;
          kept.set(ref.incarnationId, staging);
          return true;
        },
        load: async (ref) => kept.get(ref.incarnationId) ?? null,
        keepResume: async (ref, resumeReasonIds) => {
          if (keepFails.value) throw new Error('Database busy.');
          const staging = kept.get(ref.incarnationId);
          if (staging === undefined) return 'unavailable';
          kept.set(ref.incarnationId, { ...staging, resumeReasonIds });
          return 'kept';
        },
        clear: async (ref) => {
          kept.delete(ref.incarnationId);
        },
      },
      openClient: (() => client) as never,
      ingest: (async () => ({ outcome: 'closed' })) as never,
      followHostRequests: (async () => ({ close: () => undefined })) as never,
      handoff: {
        latest: async () =>
          stored === null
            ? null
            : {
                checkpointId: 'cp-1',
                leaseEpoch: 1,
                eventSequence: BigInt(5),
                reason: 'host_rollover',
                objectKey: 'k',
                byteSize: BigInt(stored.byteLength),
                sha256: `sha256:${sha(stored)}`,
              },
        read: async () => stored ?? new Uint8Array(),
        store: async (input) => {
          order.push('store');
          saved.push({ reason: input.reason, bytes: input.bytes });
        },
      },
      delay: async () => undefined,
      ...(faults.asked === undefined && faults.carried === undefined
        ? {}
        : {
            resumes: {
              pending: async () => faults.asked ?? null,
              carried: async () => faults.carried ?? null,
            },
          }),
      handoffRunner: () => ({
        exportHandoff: async (params) => {
          order.push('export');
          return exporter.runner.exportHandoff(params);
        },
        importHandoff: async (params) => {
          order.push('import');
          if (busyImports > 0) {
            busyImports -= 1;
            throw new CloudRunnerCallError({
              kind: 'failed_precondition',
              code: 'worker.pipeline.handoffBusy',
              message: 'The run is running or being restored.',
              retry: { kind: 'never' },
            });
          }
          return importer.runner.importHandoff(params);
        },
      }),
    });
    return {
      port,
      client,
      order,
      audiences,
      saved,
      archive,
      importer,
      reasons,
      kept,
      keepFails,
    };
  }

  it('checkpoints a rolling run, then exports and stores its handoff', async () => {
    const h = harness(null);
    await h.port.activation(REF);
    h.port.attached(REF);
    expect(await h.port.save(REF, true)).toEqual({ ok: true });
    expect(h.order).toEqual(['checkpoint', 'export', 'store']);
    expect(h.saved).toEqual([
      { reason: 'host_rollover', bytes: expect.anything() },
    ]);
    expect(Buffer.from(h.saved[0]?.bytes ?? []).equals(h.archive)).toBe(true);
    // A paused run is only exported.
    const paused = harness(null);
    await paused.port.activation(REF);
    paused.port.attached(REF);
    await paused.port.save(REF, false);
    expect(paused.order).toEqual(['export', 'store']);
    expect(paused.saved[0]?.reason).toBe('paused');
  });

  it('restores the handoff, sends the start again without secrets and resumes with them', async () => {
    const stored = Buffer.from('a stored handoff');
    const h = harness(stored);
    await h.port.activation(REF);
    // The grant names the resume, not the start.
    expect(h.audiences).toEqual([
      { operation: 'worker.pipeline.execution.resume', key: `resume:${RUN}:2` },
    ]);
    h.port.attached(REF);
    expect(await h.port.launch(REF, 'resume')).toEqual({
      ok: true,
      resumed: true,
    });
    expect(h.order).toEqual(['import', 'start', 'resume']);
    expect(h.importer.received().equals(stored)).toBe(true);
    const start = WorkerPipelineExecutionStartParamsSchema.parse(
      h.client.start.mock.calls[0]?.[0],
    );
    expect(start.secrets).toBeUndefined();
    expect(h.client.runControl.mock.calls[0]?.[0]).toMatchObject({
      operation: 'worker.pipeline.execution.resume',
      params: {
        requestId: `resume:${RUN}:2`,
        executionId: RUN,
        initiationSource: 'automation',
        secrets: [{ name: 'API_TOKEN' }],
      },
    });
  });

  it('resumes again after a lost answer without restoring the handoff twice', async () => {
    const h = harness(Buffer.from('a stored handoff'), { resume: 1 });
    await h.port.activation(REF);
    h.port.attached(REF);
    expect(await h.port.launch(REF, 'resume')).toMatchObject({
      ok: false,
      error: 'transient',
    });
    // The first resume landed though its answer was lost, and the run
    // paused again meanwhile: the retry sends the same resume under its
    // request id, which the runner answers from its receipt.
    h.reasons.now = [
      { id: 'unavailable-2', kind: 'provider_temporarily_unavailable' },
    ];
    expect(await h.port.launch(REF, 'resume')).toEqual({
      ok: true,
      resumed: true,
    });
    expect(h.order).toEqual(['import', 'start', 'resume', 'start', 'resume']);
    const [first, retry] = h.client.runControl.mock.calls.map(
      (call) => call[0],
    );
    expect(retry).toEqual(first);
    expect(first).toMatchObject({
      params: { statusReasonIds: ['checkpoint-1'] },
    });
    expect(h.kept.get(REF.incarnationId)?.resumeReasonIds).toEqual([
      'checkpoint-1',
    ]);
  });

  it('joins a restored run an earlier attempt already started, once the import stays busy', async () => {
    const h = harness(Buffer.from('a stored handoff'), { importBusy: true });
    await h.port.activation(REF);
    h.port.attached(REF);
    expect(await h.port.launch(REF, 'resume')).toEqual({
      ok: true,
      resumed: true,
    });
    expect(h.order.filter((step) => step === 'import')).toHaveLength(15);
    expect(h.order.slice(-2)).toEqual(['start', 'resume']);
    // Done with its restore: a retry sends no import.
    h.order.length = 0;
    expect(await h.port.launch(REF, 'resume')).toEqual({
      ok: true,
      resumed: true,
    });
    expect(h.order).toEqual(['start', 'resume']);
  });

  it('resumes nothing while the runner still restores the run, and tries again later', async () => {
    const h = harness(Buffer.from('a stored handoff'), {
      importBusy: true,
      startRestoring: true,
    });
    await h.port.activation(REF);
    h.port.attached(REF);
    expect(await h.port.launch(REF, 'resume')).toMatchObject({
      ok: false,
      error: 'transient',
    });
    expect(h.client.runControl).not.toHaveBeenCalled();
  });

  it('resumes from a stored handoff when the launch asks for a start', async () => {
    const stored = Buffer.from('a stored handoff');
    const h = harness(stored);
    await h.port.activation(REF);
    h.port.attached(REF);
    expect(await h.port.launch(REF, 'start')).toEqual({
      ok: true,
      resumed: true,
    });
    expect(h.order).toEqual(['import', 'start', 'resume']);
    const start = WorkerPipelineExecutionStartParamsSchema.parse(
      h.client.start.mock.calls[0]?.[0],
    );
    expect(start.secrets).toBeUndefined();
  });

  it('waits for a restore under way, then restores the handoff itself', async () => {
    const stored = Buffer.from('a stored handoff');
    const h = harness(stored, { importBusy: 2 });
    await h.port.activation(REF);
    h.port.attached(REF);
    expect(await h.port.launch(REF, 'resume')).toEqual({
      ok: true,
      resumed: true,
    });
    expect(h.order).toEqual(['import', 'import', 'import', 'start', 'resume']);
    expect(h.importer.received().equals(stored)).toBe(true);
  });

  it('resumes with its selection kept here only when no staging can be kept', async () => {
    const h = harness(Buffer.from('a stored handoff'), { unkeyed: true });
    await h.port.activation(REF);
    h.port.attached(REF);
    expect(await h.port.launch(REF, 'resume')).toEqual({
      ok: true,
      resumed: true,
    });
    expect(h.client.runControl).toHaveBeenCalledTimes(1);
  });

  it('sends no resume whose selection could not be kept', async () => {
    const h = harness(Buffer.from('a stored handoff'));
    await h.port.activation(REF);
    h.port.attached(REF);
    h.keepFails.value = true;
    expect(await h.port.launch(REF, 'resume')).toMatchObject({
      ok: false,
      error: 'transient',
    });
    expect(h.client.runControl).not.toHaveBeenCalled();
    h.keepFails.value = false;
    expect(await h.port.launch(REF, 'resume')).toEqual({
      ok: true,
      resumed: true,
    });
    expect(h.client.runControl).toHaveBeenCalledTimes(1);
  });

  it('leaves a pause a person must answer in place when it resumes the restored run', async () => {
    const h = harness(Buffer.from('a stored handoff'), {
      reasons: [
        { id: 'checkpoint-1', kind: 'host_rollover' },
        { id: 'ask-1', kind: 'input_required' },
        { id: 'approve-1', kind: 'action_paused' },
        { id: 'sign-in-1', kind: 'provider_sign_in' },
      ],
    });
    await h.port.activation(REF);
    h.port.attached(REF);
    expect(await h.port.launch(REF, 'resume')).toEqual({
      ok: true,
      resumed: true,
    });
    expect(h.client.runControl.mock.calls[0]?.[0]).toMatchObject({
      params: { statusReasonIds: ['checkpoint-1'] },
    });
    // Only pauses a person must answer left: nothing is resumed.
    const waiting = harness(Buffer.from('a stored handoff'), {
      reasons: [
        { id: 'ask-1', kind: 'input_required' },
        { id: 'approve-1', kind: 'action_paused' },
      ],
    });
    await waiting.port.activation(REF);
    waiting.port.attached(REF);
    expect(await waiting.port.launch(REF, 'resume')).toMatchObject({
      ok: true,
    });
    expect(waiting.client.runControl).not.toHaveBeenCalled();
  });

  it('resumes a person’s resume with their answers, and sends the same on a replay', async () => {
    const answers = [{ jobId: 'build', stepId: 'ask', answers: { ok: true } }];
    const h = harness(Buffer.from('a stored handoff'), {
      resume: 1,
      reasons: [
        { id: 'checkpoint-1', kind: 'host_rollover' },
        { id: 'approve-1', kind: 'action_paused' },
        { id: 'approve-2', kind: 'action_paused' },
      ],
      asked: {
        requestId: 'person-resume',
        statusReasonIds: ['approve-1'],
        pauseResponses: answers,
      },
    });
    await h.port.activation(REF);
    h.port.attached(REF);
    // The first resume lands but its answer is lost, and the run moves on
    // before the replay: the replay sends the same resume.
    expect(await h.port.launch(REF, 'resume')).toMatchObject({ ok: false });
    h.reasons.now = [{ id: 'approve-2', kind: 'action_paused' }];
    expect(await h.port.launch(REF, 'resume')).toMatchObject({ ok: true });
    const [first, second] = h.client.runControl.mock.calls.map(
      ([control]) => control,
    );
    // The person's answers and selection, and what the rollover paused; the
    // pause they did not select stays.
    expect(first).toMatchObject({
      params: {
        initiationSource: 'user',
        statusReasonIds: ['checkpoint-1', 'approve-1'],
        pauseResponses: answers,
      },
    });
    expect(second).toEqual(first);
  });

  it('answers again what a person answered when a host loss resumes the same checkpoint', async () => {
    // The person answered the input pause the run stored its checkpoint at;
    // the incarnation that took their answers was lost before a newer
    // checkpoint (CAN-6673). The resume from that checkpoint, which no
    // person asked for, finds the pause pending again and answers it.
    const answers = [
      {
        checkpointId: 'ask-1',
        jobId: 'build',
        stepId: 'ask',
        answers: { ok: true },
      },
    ];
    const h = harness(Buffer.from('a stored handoff'), {
      reasons: [{ id: 'reason-ask-1', kind: 'input_required' }],
      carried: { pauseResponses: answers, checkpointId: 'cp-1' },
    });
    await h.port.activation(REF);
    h.port.attached(REF);
    expect(await h.port.launch(REF, 'resume')).toEqual({
      ok: true,
      resumed: true,
    });
    expect(h.client.runControl).toHaveBeenCalledTimes(1);
    expect(h.client.runControl.mock.calls[0]?.[0]).toMatchObject({
      params: { initiationSource: 'automation', pauseResponses: answers },
    });
    // Answers given over an older checkpoint are in the newer one already:
    // none is sent again.
    const newer = harness(Buffer.from('a stored handoff'), {
      reasons: [{ id: 'reason-ask-1', kind: 'input_required' }],
      carried: { pauseResponses: answers, checkpointId: 'cp-0' },
    });
    await newer.port.activation(REF);
    newer.port.attached(REF);
    expect(await newer.port.launch(REF, 'resume')).toMatchObject({ ok: true });
    expect(newer.client.runControl).not.toHaveBeenCalled();
  });

  it('resumes every pause a person’s resume naming none would resume', async () => {
    const h = harness(Buffer.from('a stored handoff'), {
      reasons: [{ id: 'approve-1', kind: 'action_paused' }],
      asked: { requestId: 'plain-resume' },
    });
    await h.port.activation(REF);
    h.port.attached(REF);
    expect(await h.port.launch(REF, 'resume')).toEqual({
      ok: true,
      resumed: true,
    });
    // As for a run with a sandbox: no selection, so the runner resumes
    // every pause it can.
    const control = h.client.runControl.mock.calls[0]?.[0];
    expect(control).toMatchObject({
      params: { requestId: expect.any(String), initiationSource: 'user' },
    });
    expect(JSON.stringify(control)).not.toContain('statusReasonIds');
  });

  it('keeps an automation’s resume attributed to the automation', async () => {
    const h = harness(Buffer.from('a stored handoff'), {
      asked: {
        requestId: 'scheduled-resume',
        initiationSource: 'automation',
        persistInitiationSource: true,
      },
    });
    await h.port.activation(REF);
    h.port.attached(REF);
    expect(await h.port.launch(REF, 'resume')).toMatchObject({ ok: true });
    expect(h.client.runControl.mock.calls[0]?.[0]).toMatchObject({
      params: { initiationSource: 'automation', persistInitiationSource: true },
    });
  });

  it('attributes a run that starts over on a resume to who asked for it', async () => {
    const h = harness(null, {
      asked: { requestId: 'scheduled-restart', initiationSource: 'automation' },
    });
    await h.port.activation(REF);
    h.port.attached(REF);
    expect(await h.port.launch(REF, 'start')).toEqual({ ok: true });
    const start = WorkerPipelineExecutionStartParamsSchema.parse(
      h.client.start.mock.calls[0]?.[0],
    );
    expect(start.initiationSource).toBe('automation');
  });

  it('refuses a resume with no stored handoff', async () => {
    const h = harness(null);
    await h.port.activation(REF);
    h.port.attached(REF);
    expect(await h.port.launch(REF, 'resume')).toMatchObject({
      ok: false,
      error: 'refused',
    });
    expect(h.client.start).not.toHaveBeenCalled();
  });
});
