import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CORE_HOOK_RUN_FIRING_REVISION,
  CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS,
  CORE_HOOK_RUN_SCHEMA_REVISIONS,
  CORE_INITIATED_WORK_RUN_KIND,
  CoreHookQueuePipelinePayloadSchema,
  CoreHookRunStartParamsSchema,
  type CoreHookRunStartParams,
} from '@canopy/protocol/canopy-core';
import { OperationService } from '../../operations';
import { OperationLedger } from '../../operations/ledger';
import { InitiatedWorkEngine } from '../engine';
import {
  HookQueue,
  type HookQueueEnqueueRequest,
  type HookQueueHost,
  type HookQueueResumption,
  type HookQueueReconciliation,
  type HookQueueEntryRef,
} from '../hook-queue';
import { HookQueuePayloadStore } from '../hook-queue-store';
import type { CanopyHandlerContext } from '../../../runtime/types';
import { createDaemonHookQueue } from '../daemon-hook-queue';
import { toPortableHookQueuePayload } from '../hook-queue-portable';
import { githubPrStateSnapshotPaths } from '../../github/pr-state-store';
import { worktreeStorageKey } from '../../w5/worktree-storage-keys';
import type * as DaemonHookRunsModule from '../daemon-hook-runs';
import type { DaemonHookRunsService } from '../daemon-hook-runs';

let dir: string;
let now: number;
let operations: OperationService;
let queue: HookQueue;
let payloads: HookQueuePayloadStore;
let request: HookQueueEnqueueRequest;

function host(): jest.Mocked<HookQueueHost> {
  return {
    reserve: jest.fn(),
    release: jest.fn(),
    resume: jest
      .fn<Promise<HookQueueResumption>, Parameters<HookQueueHost['resume']>>()
      .mockResolvedValue({ status: 'queued' }),
    reconcile: jest
      .fn<
        Promise<HookQueueReconciliation>,
        Parameters<HookQueueHost['reconcile']>
      >()
      .mockResolvedValue({ status: 'lost' }),
    cancel: jest
      .fn<Promise<void>, [HookQueueEntryRef]>()
      .mockResolvedValue(undefined),
  };
}
function open(): void {
  operations = new OperationService({
    openLedger: (): OperationLedger =>
      OperationLedger.open(join(dir, 'operations.sqlite'), {
        clock: (): number => now,
        retryWindowMs: 1_000,
      }),
    clock: (): number => now,
  });
  new InitiatedWorkEngine({ operations });
  payloads = new HookQueuePayloadStore({
    directory: (): string => join(dir, 'hook-queue'),
    writeFileAtomically: (path, text): Promise<void> => writeFile(path, text),
    quarantine: (path): Promise<void> => rename(path, `${path}.damaged-${now}`),
  });
  queue = new HookQueue({
    operations,
    payloads,
    cancelPipeline: (operationId, queueId): Promise<boolean> =>
      operations.cancelQueuedPipeline(operationId, queueId),
  });
}
async function enqueue(input = request): Promise<string> {
  const result = await queue.enqueue(input);
  if (result.status !== 'queued') throw new Error('Expected a new entry');
  return result.operationId;
}
async function restart(nextHost = host()): Promise<jest.Mocked<HookQueueHost>> {
  operations.close();
  open();
  queue.registerHost('chat', nextHost);
  await operations.whenReconciled();
  await queue.sweep();
  return nextHost;
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hook-queue-'));
  now = Date.parse('2026-11-05T08:00:00Z');
  open();
  const run = await operations.admit({
    kind: CORE_INITIATED_WORK_RUN_KIND,
    status: 'running',
    origin: {
      kind: 'hook',
      sourceId: 'project:pr:create',
      occurrenceKey: 'occ-1',
    },
    owner: { kind: 'principal', id: 'local' },
    scope: { workspaceId: 'p', worktreeId: 'a' },
  });
  request = {
    kind: 'chat',
    queueId: 'queued-hook-op-1-0',
    runOperationId: run.operation.operationId,
    actionIndex: 0,
    scope: { workspaceId: 'p', worktreeId: 'a', chatId: 'chat-hook-op-1-0' },
    payload: { prompt: 'Private queued prompt' },
  };
});
afterEach(() => {
  operations.close();
  rmSync(dir, { recursive: true, force: true });
});

it('commits a queued entry after its details are saved', async () => {
  const admit = operations.admit.bind(operations);
  jest.spyOn(operations, 'admit').mockImplementation(async (input) => {
    expect(await payloads.read(request.queueId)).toMatchObject({
      status: 'ok',
      entry: { revision: 1 },
    });
    return admit(input);
  });
  const id = await enqueue();
  const operation = await operations.get(id);
  expect(operation).toMatchObject({
    status: 'queued',
    kind: 'core.initiatedWork.queuedHookChat',
    scope: request.scope,
    parentOperationId: null,
    origin: { kind: 'hook', sourceId: 'project:pr:create' },
    owner: { kind: 'principal', id: 'local' },
  });
  expect(operation?.origin.occurrenceKey).toBeUndefined();
  expect(JSON.stringify(operation)).not.toContain('Private queued prompt');
});
it('answers a repeated enqueue with the existing entry and keeps its edited details', async () => {
  const id = await enqueue();
  const saved = await payloads.read(request.queueId);
  if (saved.status !== 'ok') throw new Error('Missing details');
  await queue.saveEdit({
    ...saved.entry,
    revision: 2,
    payload: { prompt: 'Edited' },
  });
  expect(await queue.enqueue(request)).toMatchObject({
    status: 'existing',
    operation: { operationId: id },
  });
  expect(await payloads.read(request.queueId)).toMatchObject({
    status: 'ok',
    entry: { revision: 2, payload: { prompt: 'Edited' } },
  });
});
it('removes the saved details when the ledger refuses the entry', async () => {
  jest
    .spyOn(operations, 'admit')
    .mockRejectedValueOnce(new Error('Ledger refused'));
  await expect(queue.enqueue(request)).rejects.toThrow('Ledger refused');
  expect(await payloads.read(request.queueId)).toEqual({ status: 'missing' });
});
it.each([false, true])(
  'preserves accepted edits during a concurrent retry (conflicting: %s)',
  async (conflicting) => {
    const editsSaved = Promise.withResolvers<void>();
    const lookup = queue.lookup.bind(queue);
    let calls = 0;
    jest.spyOn(queue, 'lookup').mockImplementation(async (...args) => {
      const call = ++calls;
      const result = await lookup(...args);
      if (call === 2) await editsSaved.promise;
      return result;
    });
    const first = queue.enqueue(request);
    const retry = queue.enqueue({
      ...request,
      actionIndex: conflicting ? 1 : 0,
    });
    const accepted = await first;
    expect(accepted.status).toBe('queued');
    const saved = await payloads.read(request.queueId);
    if (saved.status !== 'ok') throw new Error('Missing accepted details');
    await queue.saveEdit({
      ...saved.entry,
      revision: 2,
      payload: { prompt: 'Edited after acceptance' },
    });
    editsSaved.resolve();
    if (conflicting)
      await expect(retry).rejects.toMatchObject({ refusal: 'key-reused' });
    else expect(await retry).toMatchObject({ status: 'existing' });
    expect(await payloads.read(request.queueId)).toMatchObject({
      status: 'ok',
      entry: { revision: 2, payload: { prompt: 'Edited after acceptance' } },
    });
  },
);
it.each(['started', 'invalidated'])(
  'keeps recovery details when the terminal ledger write fails (%s)',
  async (disposition) => {
    const id = await enqueue();
    if (disposition === 'started') await queue.markStarting(id);
    operations.close();
    open();
    const ledger = await operations.ready();
    const finish = ledger.finish.bind(ledger);
    const failingFinish = jest
      .spyOn(ledger, 'finish')
      .mockImplementation((operationId, terminal) => {
        if (operationId === id)
          throw new Error('Simulated terminal write failure');
        return finish(operationId, terminal);
      });
    const nextHost = host();
    nextHost.reconcile.mockResolvedValue({
      status: 'started',
      outcome: { kind: 'chat', chatId: 'chat-hook-op-1-0', result: 'started' },
    });
    nextHost.resume.mockResolvedValue({
      status: 'invalidated',
      message: 'The recorded target is gone.',
    });
    queue.registerHost('chat', nextHost);
    await operations.whenReconciled();
    expect(await operations.get(id)).toMatchObject({ status: 'paused' });
    expect(await payloads.read(request.queueId)).toMatchObject({
      status: 'ok',
    });
    failingFinish.mockRestore();
    await restart(nextHost);
    expect(await operations.get(id)).toMatchObject(
      disposition === 'started'
        ? { status: 'completed', outcome: { result: 'started' } }
        : {
            status: 'failed',
            error: { code: 'core.initiatedWork.hookQueue.invalidated' },
          },
    );
    if (disposition === 'started')
      expect(nextHost.resume.mock.calls).toHaveLength(0);
    await queue.sweep();
    expect(await payloads.read(request.queueId)).toEqual({ status: 'missing' });
  },
);
it('resumes a queued entry after a restart, in accepted order', async () => {
  const ids = [
    await enqueue(),
    await enqueue({
      ...request,
      queueId: 'queued-hook-op-1-1',
      actionIndex: 1,
    }),
    await enqueue({
      ...request,
      queueId: 'queued-hook-op-1-2',
      actionIndex: 2,
      scope: { workspaceId: 'p', worktreeId: 'b' },
    }),
  ];
  const nextHost = host();
  const releases: Promise<void>[] = [];
  nextHost.resume.mockImplementation(async (ref, _saved, released) => {
    expect(nextHost.reserve.mock.calls).toHaveLength(3);
    let releasedAlready = false;
    void released.then(() => {
      releasedAlready = true;
    });
    await Promise.resolve();
    expect(releasedAlready).toBe(false);
    releases.push(
      released.then(async () => {
        expect(await operations.get(ref.operationId)).toMatchObject({
          status: 'queued',
          restart: { disposition: 'resumed' },
        });
      }),
    );
    return { status: 'queued' };
  });
  await restart(nextHost);
  expect(nextHost.reserve.mock.calls.map(([ref]) => ref.operationId)).toEqual(
    ids,
  );
  await Promise.all(releases);
  for (const id of ids) {
    expect((await operations.ready()).statusBeforeRestart(id)).toBe('queued');
    expect(await operations.get(id)).toMatchObject({
      status: 'queued',
      restart: { disposition: 'resumed' },
    });
  }
});
it('ends an entry cancelled before the restart as cancelled and never resumes it', async () => {
  const id = await enqueue();
  queue.registerHost('chat', host());
  await operations.cancel(id, { requestedBy: 'client', reason: 'Stop' });
  const nextHost = await restart();
  expect(nextHost.resume.mock.calls).toHaveLength(0);
  expect(
    await queue.lookup('chat', request.queueId, request.runOperationId, 0),
  ).toMatchObject({ status: 'ended', operation: { status: 'cancelled' } });
});
it('reconciles an entry that may have started instead of resuming it', async () => {
  const id = await enqueue();
  const lost = await enqueue({
    ...request,
    queueId: 'queued-hook-op-1-1',
    actionIndex: 1,
  });
  expect(await queue.markStarting(id)).toBe('started');
  expect(await queue.markStarting(lost)).toBe('started');
  const nextHost = host();
  nextHost.reconcile.mockImplementation(
    (ref): Promise<HookQueueReconciliation> =>
      Promise.resolve(
        ref.operationId === id
          ? {
              status: 'started',
              outcome: {
                kind: 'chat',
                chatId: 'chat-hook-op-1-0',
                result: 'started',
              },
            }
          : { status: 'lost' },
      ),
  );
  await restart(nextHost);
  expect((await operations.get(id))?.error).toBeNull();
  expect(nextHost.resume.mock.calls).toHaveLength(0);
  expect(nextHost.reconcile.mock.calls).toHaveLength(2);
  expect(await operations.get(id)).toMatchObject({
    status: 'completed',
    outcome: { result: 'started' },
  });
  expect(await operations.get(lost)).toMatchObject({
    status: 'failed',
    error: { code: 'core.operation.interrupted' },
  });
  expect(await payloads.list()).toEqual([]);
});
it('ends an entry whose details are damaged or missing as invalidated', async () => {
  const id = await enqueue();
  const missing = await enqueue({
    ...request,
    queueId: 'queued-hook-op-1-1',
    actionIndex: 1,
  });
  await writeFile(join(dir, 'hook-queue', `${request.queueId}.json`), '{');
  await rm(join(dir, 'hook-queue', 'queued-hook-op-1-1.json'));
  const nextHost = await restart();
  for (const op of [id, missing])
    expect(await operations.get(op)).toMatchObject({
      status: 'failed',
      error: { code: 'core.initiatedWork.hookQueue.invalidated' },
    });
  expect(nextHost.release.mock.calls).toHaveLength(2);
  expect(
    (await readdir(join(dir, 'hook-queue'))).some((name) =>
      name.includes('.damaged-'),
    ),
  ).toBe(true);
});
it('leaves a newer saved entry untouched', async () => {
  const id = await enqueue();
  const path = join(dir, 'hook-queue', `${request.queueId}.json`);
  const newer = JSON.stringify({ version: 2, future: 'data' });
  await writeFile(path, newer);
  await restart();
  await queue.sweep();
  expect(await operations.get(id)).toMatchObject({
    status: 'failed',
    error: {
      message:
        'This queued hook work was saved by a newer version of the app, so it was not run.',
    },
  });
  expect(await readFile(path, 'utf8')).toBe(newer);
});
it('invalidates a saved entry whose action index was tampered with', async () => {
  const id = await enqueue();
  const saved = await payloads.read(request.queueId);
  if (saved.status !== 'ok') throw new Error('Missing details');
  await payloads.write({
    ...saved.entry,
    actionIndex: saved.entry.actionIndex + 1,
  });
  const nextHost = await restart();
  expect(await operations.get(id)).toMatchObject({
    status: 'failed',
    error: { code: 'core.initiatedWork.hookQueue.invalidated' },
  });
  expect(nextHost.resume.mock.calls).toHaveLength(0);
  expect(nextHost.reconcile.mock.calls).toHaveLength(0);
  expect(nextHost.release.mock.calls).toHaveLength(1);
});
it('waits for its host before recovering', async () => {
  await enqueue();
  operations.close();
  open();
  let settled = false;
  const reconciled = operations.whenReconciled().then(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(settled).toBe(false);
  queue.registerHost('chat', host());
  await reconciled;
  expect(settled).toBe(true);
});
it('sweeps saved details whose entry is finished or absent', async () => {
  const id = await enqueue();
  const saved = await payloads.read(request.queueId);
  if (saved.status !== 'ok') throw new Error('Missing details');
  await payloads.write({ ...saved.entry, queueId: 'orphan' });
  await enqueue({ ...request, queueId: 'waiting', actionIndex: 1 });
  await operations.finish(id, { status: 'cancelled' });
  await queue.sweep();
  expect(await payloads.list()).toEqual(['waiting']);
});
it('does not sweep replacement details while their admission is pending', async () => {
  await payloads.write({
    version: 1,
    kind: request.kind,
    queueId: request.queueId,
    runOperationId: request.runOperationId,
    actionIndex: request.actionIndex,
    revision: 1,
    savedAt: new Date(now).toISOString(),
    payload: { prompt: 'Orphan' },
  });
  const reading = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  const releaseAdmission = Promise.withResolvers<void>();
  const read = payloads.read.bind(payloads);
  jest.spyOn(payloads, 'read').mockImplementationOnce(async (queueId) => {
    const result = await read(queueId);
    reading.resolve();
    await releaseRead.promise;
    return result;
  });
  jest.spyOn(payloads, 'write').mockImplementation((entry): Promise<void> => {
    writeFileSync(
      join(dir, 'hook-queue', `${entry.queueId}.json`),
      JSON.stringify(entry),
    );
    return Promise.resolve();
  });
  const admit = operations.admit.bind(operations);
  jest.spyOn(operations, 'admit').mockImplementation(async (input) => {
    await releaseAdmission.promise;
    return admit(input);
  });
  const sweeping = queue.sweep();
  await reading.promise;
  const admission = queue.enqueue(request);
  await new Promise<void>((resolve) => setImmediate(resolve));
  releaseRead.resolve();
  await sweeping;
  releaseAdmission.resolve();
  const accepted = await admission;
  expect(accepted.status).toBe('queued');
  expect(await payloads.read(request.queueId)).toMatchObject({
    status: 'ok',
    entry: { payload: request.payload },
  });
});
it('keeps a cancelled identity after its outcome expired', async () => {
  const id = await enqueue();
  queue.registerHost('chat', host());
  await operations.cancel(id, { requestedBy: 'client', reason: 'Stop' });
  now += 1_001;
  (await operations.ready()).compact();
  expect(
    await queue.lookup('chat', request.queueId, request.runOperationId, 0),
  ).toMatchObject({ status: 'ended', operation: { status: 'cancelled' } });
});

describe('core-daemon hook queue (CAN-9909 H2 A)', () => {
  type Item = Record<string, unknown> & { step: string };
  type Daemon = ReturnType<typeof createDaemonHookQueue>;
  let daemon: Daemon;
  let runId: string;
  const checkout = (): string => join(dir, 'checkout');
  const definitions = (): Record<string, Record<string, unknown>> =>
    daemon.module.definitions as never;
  const handlers = (): Record<string, Record<string, unknown>> =>
    daemon.module.handlers as never;
  const context = (
    clientInstanceId = 'owner-1',
    signal = new AbortController().signal,
  ): never =>
    ({
      requestId: 'r',
      caller: { principalId: 'owner', clientInstanceId },
      metadata: {},
      signal,
    }) as never;
  /** Calls one operation through its strict params and result schemas. */
  async function call(
    name: string,
    params: Record<string, unknown>,
    clientInstanceId = 'owner-1',
  ): Promise<Record<string, unknown>> {
    const kind = name in definitions().queries ? 'queries' : 'instructions';
    const definition = (definitions()[kind] as never)[name] as {
      params: { parse(value: unknown): unknown };
      result: { parse(value: unknown): unknown };
    };
    const handler = (handlers()[kind] as never)[name] as (
      params: unknown,
      context: unknown,
    ) => Promise<unknown>;
    return definition.result.parse(
      await handler(definition.params.parse(params), context(clientInstanceId)),
    ) as Record<string, unknown>;
  }
  function attach(
    ownerRun: string,
    clientInstanceId = 'owner-1',
  ): { items: Item[]; detach: () => void } {
    const items: Item[] = [];
    const abort = new AbortController();
    const item = (definitions().streams as never)[
      'core.initiatedWork.queue.hostRequests'
    ] as { item: { parse(value: unknown): unknown } };
    void (
      (handlers().streams as never)[
        'core.initiatedWork.queue.hostRequests'
      ] as (...args: unknown[]) => Promise<unknown>
    )({ ownerRun }, context(clientInstanceId, abort.signal), {
      emit: (value: unknown) => {
        items.push(item.item.parse(value) as Item);
        return { epoch: 'e', sequence: items.length };
      },
      end: jest.fn(),
    });
    return { items, detach: (): void => abort.abort() };
  }
  const settle = async (): Promise<void> => {
    for (let index = 0; index < 20; index++)
      await new Promise((resolve) => setImmediate(resolve));
  };
  /** Recovery waits on the host's answer, so poll for what the host sees. */
  const until = async (
    check: () => boolean | Promise<boolean>,
  ): Promise<void> => {
    for (let index = 0; index < 400 && !(await check()); index++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await check()).toBe(true);
  };
  function boot(): void {
    operations = new OperationService({
      openLedger: (): OperationLedger =>
        OperationLedger.open(join(dir, 'operations.sqlite'), {
          clock: (): number => now,
          retryWindowMs: 1_000,
        }),
      clock: (): number => now,
    });
    new InitiatedWorkEngine({ operations });
    daemon = createDaemonHookQueue({
      dataRoot: dir,
      operations,
      checkoutDir: (): Promise<string> => Promise.resolve(checkout()),
    });
  }
  const pipeline = (cwd: string): Record<string, unknown> => ({
    identity: { operationId: runId, actionIndex: 1 },
    projectId: 'p',
    worktreeId: 'a',
    cwd,
    action: {
      type: 'pipeline',
      source: 'project',
      id: 'ship',
      allowPipelineConcurrency: false,
    },
    pipelineId: 'ship',
    pipelineName: 'Ship',
    executionId: 'exec-1',
    codexSpeed: 'standard',
    triggerSource: {
      kind: 'hook',
      hook_key: 'project:pr:create',
      hook_label: 'PR',
      trigger_name: 'pr:create',
      target: 'project',
      action_index: 1,
      triggered_at: '2026-11-05T08:00:00Z',
    },
    enqueuedAt: '2026-11-05T08:00:00Z',
  });
  const enqueuePipeline = async (path = 'repos/r1'): Promise<string> => {
    const payload = toPortableHookQueuePayload(
      'pipeline',
      pipeline(join(checkout(), ...path.split('/'))),
      checkout(),
    );
    const { admission } = await call('core.initiatedWork.queue.enqueue', {
      kind: 'pipeline',
      queueId: 'queued-pipeline-1',
      runOperationId: runId,
      actionIndex: 1,
      scope: { workspaceId: 'p', worktreeId: 'a', executionId: 'exec-1' },
      payload,
    });
    return (admission as { operationId: string }).operationId;
  };
  beforeEach(async () => {
    operations.close();
    boot();
    runId = (
      await operations.admit({
        kind: CORE_INITIATED_WORK_RUN_KIND,
        status: 'running',
        origin: {
          kind: 'hook',
          sourceId: 'project:pr:create',
          occurrenceKey: 'occ-2',
        },
        owner: { kind: 'principal', id: 'local' },
        scope: { workspaceId: 'p', worktreeId: 'a' },
      })
    ).operation.operationId;
  });

  it('refuses every call until the proven owner attaches its host subscription', async () => {
    await expect(
      call('core.initiatedWork.queue.lookup', {
        kind: 'chat',
        queueId: 'q',
        runOperationId: runId,
        actionIndex: 0,
      }),
    ).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.hookQueue.ownerUnavailable' },
    });
    attach('run-1');
    await expect(
      call(
        'core.initiatedWork.queue.lookup',
        { kind: 'chat', queueId: 'q', runOperationId: runId, actionIndex: 0 },
        'another-client',
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
  });

  it('saves path-free details, binds start and finish to the entry and cleans up', async () => {
    attach('run-1');
    const id = await enqueuePipeline();
    const file = await readFile(
      join(dir, 'initiated-work', 'hook-queue', 'queued-pipeline-1.json'),
      'utf8',
    );
    expect(file).not.toContain(checkout());
    const stored = JSON.parse(file) as { payload: { location: unknown } };
    expect(stored.payload.location).toEqual({
      kind: 'worktree',
      path: 'repos/r1',
    });
    await expect(
      call('core.initiatedWork.queue.markStarting', {
        kind: 'pipeline',
        operationId: id,
        queueId: 'other',
      }),
    ).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.hookQueue.refused' },
    });
    await expect(
      call('core.initiatedWork.queue.markStarting', {
        kind: 'chat',
        operationId: id,
        queueId: 'queued-pipeline-1',
      }),
    ).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.hookQueue.refused' },
    });
    expect(
      await call('core.initiatedWork.queue.markStarting', {
        kind: 'pipeline',
        operationId: id,
        queueId: 'queued-pipeline-1',
      }),
    ).toEqual({ status: 'started' });
    await call('core.initiatedWork.queue.finish', {
      kind: 'pipeline',
      operationId: id,
      queueId: 'queued-pipeline-1',
      result: {
        kind: 'started',
        outcome: { kind: 'pipeline', executionId: 'exec-1', result: 'started' },
      },
    });
    expect(await operations.get(id)).toMatchObject({ status: 'completed' });
    await expect(
      readdir(join(dir, 'initiated-work', 'hook-queue')),
    ).resolves.toEqual([]);
  });

  it('refuses details that name a location outside the worktree', () => {
    expect(
      toPortableHookQueuePayload(
        'pipeline',
        pipeline('/elsewhere/repo'),
        checkout(),
      ),
    ).toBeNull();
    expect(
      CoreHookQueuePipelinePayloadSchema.safeParse({
        ...(
          toPortableHookQueuePayload(
            'pipeline',
            pipeline(checkout()),
            checkout(),
          ) as { pipeline: object }
        ).pipeline,
        location: { kind: 'worktree', path: '../escape' },
      }).success,
    ).toBe(false);
  });

  it('records hook chat claims and refuses a finish for another chat', async () => {
    attach('run-1');
    const request = {
      runOperationId: runId,
      chatId: 'chat-hook-1',
      userMessageId: 'msg-hook-1',
      scope: { workspaceId: 'p', worktreeId: 'a' },
    };
    const { claim } = (await call(
      'core.initiatedWork.chatClaim.claim',
      request,
    )) as {
      claim: { status: string; claimOperationId: string };
    };
    expect(claim.status).toBe('claimed');
    expect(
      await call('core.initiatedWork.chatClaim.lookup', request),
    ).toMatchObject({
      claim: { state: 'pending' },
    });
    await expect(
      call('core.initiatedWork.chatClaim.finish', {
        claimOperationId: claim.claimOperationId,
        chatId: 'chat-other',
        result: { kind: 'accepted', userMessageId: 'msg-hook-1' },
      }),
    ).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.hookQueue.refused' },
    });
    await call('core.initiatedWork.chatClaim.finish', {
      claimOperationId: claim.claimOperationId,
      chatId: 'chat-hook-1',
      result: { kind: 'accepted', userMessageId: 'msg-hook-1' },
    });
    expect(
      await call('core.initiatedWork.chatClaim.lookup', request),
    ).toMatchObject({
      claim: { state: 'accepted' },
    });
  });

  it('recovers after a daemon restart in order, answers once and redelivers an unanswered step', async () => {
    attach('run-1');
    const id = await enqueuePipeline();
    operations.close();
    boot();
    const first = attach('run-1');
    await until(() => first.items.length >= 2);
    expect(first.items.map((item) => item.step)).toEqual(['reserve', 'resume']);
    const resume = first.items[1] as Item & {
      requestId: string;
      generation: number;
      saved: { payload: unknown };
    };
    expect(JSON.stringify(resume.saved.payload)).not.toContain(checkout());
    // The owner reconnects before it answers: the same step comes again.
    first.detach();
    const second = attach('run-1');
    await settle();
    expect(second.items.map((item) => item.step)).toEqual(['resume']);
    expect(second.items[0]).toMatchObject({ requestId: resume.requestId });
    expect(
      await call('core.initiatedWork.queue.resume', {
        requestId: resume.requestId,
        generation: resume.generation,
        answer: { status: 'queued' },
      }),
    ).toEqual({ status: 'stale' });
    await expect(
      call('core.initiatedWork.queue.resume', {
        requestId: resume.requestId,
        generation: (second.items[0] as unknown as { generation: number })
          .generation,
        answer: {
          status: 'started',
          outcome: {
            kind: 'pipeline',
            executionId: 'exec-1',
            result: 'started',
          },
        },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(
      await call('core.initiatedWork.queue.resume', {
        requestId: resume.requestId,
        generation: (second.items[0] as unknown as { generation: number })
          .generation,
        answer: { status: 'queued' },
      }),
    ).toEqual({ status: 'ack' });
    await until(() => second.items.some((item) => item.step === 'released'));
    expect(second.items.map((item) => item.step)).toEqual([
      'resume',
      'released',
    ]);
    expect(await operations.get(id)).toMatchObject({ status: 'queued' });
  });

  it('reconciles a possibly started entry after a restart instead of resuming it', async () => {
    attach('run-1');
    const id = await enqueuePipeline();
    await call('core.initiatedWork.queue.markStarting', {
      kind: 'pipeline',
      operationId: id,
      queueId: 'queued-pipeline-1',
    });
    operations.close();
    boot();
    const owner = attach('run-1');
    await until(() => owner.items.some((item) => item.step === 'reconcile'));
    const reconcile = owner.items.find(
      (item) => item.step === 'reconcile',
    ) as Item & { requestId: string; generation: number };
    expect(owner.items.some((item) => item.step === 'resume')).toBe(false);
    await call('core.initiatedWork.queue.resume', {
      requestId: reconcile.requestId,
      generation: reconcile.generation,
      answer: { status: 'lost' },
    });
    await until(async () => (await operations.get(id))?.status === 'failed');
  });

  it('accepts a legacy absolute path only below the checkout', async () => {
    attach('run-1');
    const id = await enqueuePipeline();
    const path = join(
      dir,
      'initiated-work',
      'hook-queue',
      'queued-pipeline-1.json',
    );
    const saved = JSON.parse(await readFile(path, 'utf8')) as Record<
      string,
      unknown
    >;
    await writeFile(
      path,
      JSON.stringify({
        ...saved,
        payload: pipeline(join(checkout(), 'repos', 'r1')),
      }),
    );
    operations.close();
    boot();
    const owner = attach('run-1');
    await until(() => owner.items.some((item) => item.step === 'resume'));
    const resume = owner.items.find(
      (item) => item.step === 'resume',
    ) as Item & { saved: { payload: { pipeline: unknown } } };
    expect(resume.saved.payload.pipeline).toMatchObject({
      location: { kind: 'worktree', path: 'repos/r1' },
    });
    expect(
      (resume.saved.payload.pipeline as { action: unknown }).action,
    ).not.toHaveProperty('allowPipelineConcurrency');
    // Outside the checkout: invalidated without asking the owner.
    owner.detach();
    await writeFile(
      path,
      JSON.stringify({ ...saved, payload: pipeline('/elsewhere/repo') }),
    );
    operations.close();
    boot();
    const next = attach('run-1');
    await until(async () => (await operations.get(id))?.status === 'failed');
    expect(next.items.some((item) => item.step === 'resume')).toBe(false);
    expect(await operations.get(id)).toMatchObject({
      status: 'failed',
      error: { code: 'core.initiatedWork.hookQueue.invalidated' },
    });
  });

  it('gives a new desktop process the reservation before an unanswered step', async () => {
    attach('run-1');
    const id = await enqueuePipeline();
    operations.close();
    boot();
    const first = attach('run-1');
    await until(() => first.items.length >= 2);
    first.detach();
    const next = attach('run-2', 'owner-2');
    expect(next.items.map((item) => item.step)).toEqual(['reserve', 'resume']);
    expect(next.items[1]).toMatchObject({
      operationId: id,
      requestId: first.items[1]?.requestId,
    });
  });

  it('routes a cancel to the owner, keeps its refusal and cancels queued work with no owner', async () => {
    const owner = attach('run-1');
    const id = await enqueuePipeline();
    const cancelling = operations.cancel(id, {
      reason: 'test',
      requestedBy: 'user',
    });
    await settle();
    const cancel = owner.items.find(
      (item) => item.step === 'cancel',
    ) as Item & { requestId: string; generation: number };
    await call('core.initiatedWork.queue.resume', {
      requestId: cancel.requestId,
      generation: cancel.generation,
      answer: {
        status: 'cancel_refused',
        message: 'This workflow already started.',
      },
    });
    await expect(cancelling).rejects.toThrow('This workflow already started.');
    owner.detach();
    await expect(
      operations.cancel(id, { reason: 'test', requestedBy: 'user' }),
    ).resolves.toMatchObject({
      operation: { status: 'cancelled' },
    });
    const back = attach('run-1');
    await settle();
    expect(back.items.map((item) => item.step)).toContain('cancelled');
  });

  it('refuses an older desktop that still claims the moved kinds', async () => {
    await expect(
      operations.registerOwnerDomains(
        [
          {
            domain: 'core.initiatedWork.hookQueue',
            kinds: ['core.initiatedWork.queuedHookChat'],
            restartClass: 'resumable',
          },
        ],
        { ownerRun: 'old-desktop' },
      ),
    ).rejects.toThrow('claimed by both');
  });
});

/*
 * CAN-9909 H1: `hookRun.start` with an admitted automatic `firing` runs the
 * command hook under the caller's operation, carries the caller's trigger
 * variables, and needs a PR snapshot only when the firing has one. The
 * daemon runner's file and process seams are mocked for this block only.
 */
describe('daemon hookRun.start firing (CAN-9909 H1)', () => {
  interface FakeScriptRequest {
    readonly script: string;
    readonly env: Record<string, string>;
    readonly onChunk: (lines: string[]) => void;
  }

  interface FakeScriptOutcome {
    readonly success: boolean;
    readonly exitCode: number;
    readonly output: string;
    readonly timedOut: boolean;
    readonly durationMs: number;
  }

  const sourceHooks: { current: Record<string, unknown[]> } = { current: {} };
  const spawned: Array<{ script: string; env: Record<string, string> }> = [];

  let createDaemonHookRunsService: typeof DaemonHookRunsModule.createDaemonHookRunsService;

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock(
        '../daemon-hook-sources',
        (): Record<string, unknown> => ({
          ...jest.requireActual<Record<string, unknown>>(
            '../daemon-hook-sources',
          ),
          createDaemonHookSourceHost: (): {
            readLayers: () => Promise<{ layers: Record<string, unknown> }>;
          } => ({
            readLayers: (): Promise<{ layers: Record<string, unknown> }> =>
              Promise.resolve({
                layers: { scope: 'project', sourceHooks: sourceHooks.current },
              }),
          }),
        }),
      );

      jest.doMock(
        '../../w5/record-image-repositories',
        (): Record<string, unknown> => ({
          createW5RecordImageReaders: (): {
            manifest: () => { read: () => Promise<unknown> };
          } => ({
            manifest: (): { read: () => Promise<unknown> } => ({
              read: (): Promise<unknown> => Promise.resolve({}),
            }),
          }),
        }),
      );

      jest.doMock(
        '../../script/execution',
        (): Record<string, unknown> => ({
          ...jest.requireActual<Record<string, unknown>>(
            '../../script/execution',
          ),
          runScriptProcess: (
            _host: unknown,
            _registry: unknown,
            request: FakeScriptRequest,
          ): Promise<FakeScriptOutcome> => {
            spawned.push({ script: request.script, env: request.env });
            request.onChunk(['ran']);
            return Promise.resolve({
              success: true,
              exitCode: 0,
              output: 'ran',
              timedOut: false,
              durationMs: 5,
            });
          },
        }),
      );

      ({ createDaemonHookRunsService } = await import('../daemon-hook-runs'));
    });
  });

  const workspaceId = 'ws-firing';
  const worktreeId = 'wt-firing';
  let dataRoot: string;

  const context = {
    caller: { principalId: 'local-desktop-user', clientInstanceId: 'main' },
    execution: {
      childEnvironment: {
        PATH: '/usr/bin',
        CANOPY_WORKTREE_PRECOMMIT_FAILURE_ERROR: 'lint failed',
      },
    },
  } as unknown as CanopyHandlerContext;

  function service(): DaemonHookRunsService {
    return createDaemonHookRunsService({
      dataRoot,
      canopyJson: {} as never,
      normalizer: {
        normalizeWorkspaceConfig: () => ({
          config: { type: 'single-repo', repos: [] },
        }),
      } as never,
      processHost: {} as never,
      environment: {},
    });
  }

  function worktreeDataDir(): string {
    return join(
      dataRoot,
      'workspaces',
      workspaceId,
      'worktree-data',
      worktreeStorageKey(workspaceId, worktreeId),
    );
  }

  async function seedPrSnapshot(): Promise<void> {
    const { currentSnapshotPath } = githubPrStateSnapshotPaths(
      worktreeDataDir(),
      'project-root',
    );
    await mkdir(join(currentSnapshotPath, '..'), { recursive: true });
    await writeFile(
      currentSnapshotPath,
      JSON.stringify({
        branch: { headRefName: 'feat/h1', baseRefName: 'develop' },
        repository: { owner: 'acme', name: 'app', fullName: 'acme/app' },
        pr: { number: 7, htmlUrl: 'https://github.com/acme/app/pull/7' },
      }),
    );
  }

  async function runMeta(runId: string): Promise<Record<string, unknown>> {
    return JSON.parse(
      await readFile(
        join(worktreeDataDir(), 'hook-invocations', runId, 'meta.json'),
        'utf8',
      ),
    ) as Record<string, unknown>;
  }

  function startParams(
    triggerName: string,
    runId: string,
    firing?: CoreHookRunStartParams['firing'],
  ): CoreHookRunStartParams {
    return CoreHookRunStartParamsSchema.parse({
      runId,
      target: { kind: 'project', workspaceId, worktreeId },
      triggerName,
      timeoutSeconds: 30,
      ...(firing ? { firing } : {}),
      _meta: { idempotencyKey: `key-${runId}` },
    });
  }

  beforeEach(async () => {
    dataRoot = await mkdtemp(join(tmpdir(), 'hook-firing-'));
    spawned.length = 0;
    sourceHooks.current = {
      'pr:create': [{ type: 'command', command: 'echo pr' }],
      'worktree:precommit-failure': [{ type: 'command', command: 'echo fix' }],
    };
  });

  afterEach(async () => {
    await rm(dataRoot, { recursive: true, force: true });
  });

  it('advertises the firing revision on hookRun.start', () => {
    expect(CORE_HOOK_RUN_FIRING_REVISION).toBe(2);
    expect(CORE_HOOK_RUN_SCHEMA_REVISIONS).toEqual({
      'core.initiatedWork.hookRun.start': 2,
    });
    expect(
      CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS['core.initiatedWork.hookRun.start']
        .version,
    ).toBe(1);
  });

  it('G1: runs an automatic PR firing under the caller operation with the PR env', async () => {
    await seedPrSnapshot();
    const result = await service().start(
      startParams('pr:create', 'run-pr', {
        invocation: 'automatic',
        operationId: 'op-accepted-1',
        pullRequest: true,
      }),
      context,
    );
    expect(result.runId).toBe('run-pr');
    expect(result.result.success).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.env.CANOPY_PR_NUMBER).toBe('7');
    expect(spawned[0]?.env.CANOPY_PR_CURRENT_FILE).toContain(
      join('hook-invocations', 'run-pr', 'snapshots', 'current.json'),
    );
    const meta = await runMeta('run-pr');
    expect(meta.invocation).toBe('automatic');
    expect(meta.operationId).toBe('op-accepted-1');
    expect(meta.status).toBe('success');
  });

  it('runs a firing without a PR, carrying the caller variables and no PR env', async () => {
    const result = await service().start(
      startParams('worktree:precommit-failure', 'run-precommit', {
        invocation: 'automatic',
        operationId: 'op-precommit',
        pullRequest: false,
      }),
      context,
    );
    expect(result.result.success).toBe(true);
    expect(spawned[0]?.env.CANOPY_WORKTREE_PRECOMMIT_FAILURE_ERROR).toBe(
      'lint failed',
    );
    expect(spawned[0]?.env.CANOPY_PR_NUMBER).toBeUndefined();
    expect(spawned[0]?.env.CANOPY_PR_CURRENT_FILE).toBeUndefined();
    expect(
      await readdir(
        join(worktreeDataDir(), 'hook-invocations', 'run-precommit'),
      ),
    ).not.toContain('snapshots');
    expect((await runMeta('run-precommit')).operationId).toBe('op-precommit');
  });

  it('still refuses a PR firing without a snapshot before any log or spawn', async () => {
    await expect(
      service().start(
        startParams('pr:create', 'run-nopr', {
          invocation: 'automatic',
          operationId: 'op-nopr',
          pullRequest: true,
        }),
        context,
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.hookRun.noActivePr' },
    });
    expect(spawned).toHaveLength(0);
  });

  it('G4: refuses a mixed hook with hostActionRequired before any log or spawn', async () => {
    sourceHooks.current = {
      'pr:create': [
        { type: 'command', command: 'echo a' },
        { type: 'chat', prompt: 'review' },
      ],
    };
    await seedPrSnapshot();
    await expect(
      service().start(
        startParams('pr:create', 'run-mixed', {
          invocation: 'automatic',
          operationId: 'op-mixed',
          pullRequest: true,
        }),
        context,
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.hookRun.hostActionRequired' },
    });
    expect(spawned).toHaveLength(0);
  });

  it('keeps a manual run manual, with no operation', async () => {
    await seedPrSnapshot();
    await service().start(startParams('pr:create', 'run-manual'), context);
    const meta = await runMeta('run-manual');
    expect(meta.invocation).toBe('manual');
    expect(meta.operationId).toBeUndefined();
  });

  it('rejects an unknown firing invocation at the schema', () => {
    expect(
      CoreHookRunStartParamsSchema.safeParse({
        target: { kind: 'project', workspaceId, worktreeId },
        triggerName: 'pr:create',
        firing: { invocation: 'manual', operationId: 'x', pullRequest: true },
        _meta: { idempotencyKey: 'k' },
      }).success,
    ).toBe(false);
  });
});
