import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { Duplex, PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanopyFramedConnection } from '@canopy/core-transport';
import {
  CORE_HOOK_QUEUE_HOOK_ENVIRONMENT_REVISION,
  CORE_HOOK_QUEUE_STREAM_DEFINITIONS,
  CORE_HOOK_RUN_FIRING_REVISION,
  CORE_HOOK_RUN_GATE_OUTCOME_REVISION,
  CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS,
  CORE_HOOK_RUN_MANUAL_FIRING_REVISION,
  CORE_HOOK_RUN_SCHEMA_REVISIONS,
  CORE_INITIATED_WORK_DAEMON_HOOK_RUN_KIND,
  CORE_INITIATED_WORK_HOOK_CHAT_KIND,
  CORE_INITIATED_WORK_RUN_KIND,
  CORE_INITIATED_WORK_WATCHER_GRANTS,
  CoreHookQueuePipelinePayloadSchema,
  CoreHookQueueHostAnswerSchema,
  CoreHookQueueHostRequestSchema,
  CoreHookQueueHostRequestsParamsSchema,
  type CoreHookQueueHostAnswer,
  CoreHookRunStartParamsSchema,
  type CoreHookRunHistoryResult,
  type CoreHookRunResult,
  type CoreHookRunStartParams,
  type CoreHookRunStartResult,
  WATCHER_STORE_ERROR_CODES,
  WATCHER_STORE_GRANT,
  WATCHER_STORE_MAX_FILE_BYTES,
  WORKER_PIPELINE_OWNER_RESULT_KIND,
  WORKER_PIPELINE_OWNER_SCOPES,
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  WorkerPipelineOwnerRequestSchema,
  WorkerPipelineOwnerResultSchema,
  parseInitiatedWorkRunRecord,
  workerPipelineOwnerRequestRevision,
  type CanopyCallerDescriptor,
  type CanopyJsonValue,
  type OperationRecord,
  type WatcherStoreAdmissionRequest,
  type WatcherStoreBotFence,
  type WatcherStoreRowChanges,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  createCanopyDispatcher,
  createRuntimeProfileGraph,
  DESKTOP_DISPATCH_TAG_PRINCIPAL,
} from '../../../index';
import {
  AutomationScheduler,
  type AutomationSchedulerHost,
} from '../../automation/scheduler';
import { AutomationStore } from '../../automation/store';
import {
  BOTS_EFFECTIVE_GATE_RELATIVE_PATH,
  createLabsChoicesBotsGate,
} from '../../bots/labs-gate';
import { serveCanopyDaemonControlPlane } from '../../daemon/control-plane';
import {
  createWatcherStoreModule,
  dueLocalWatcherIds,
  MAX_HELD_CHAT_TARGETS,
  type WatcherBotFenceCheckResult,
  type WatcherControlHost,
  type WatcherSchedulerTickAnswer,
  WATCHER_CANONICAL_FILE_NAME,
  WATCHER_LEGACY_FILE_NAME,
  WatcherScheduler,
  WatcherStore,
} from '../watcher-store';
import { toWatcherRowChanges } from '../watcher-row-changes';
import * as hosting from '../../agent/hosting';
import { OperationService } from '../../operations';
import { OperationLedger } from '../../operations/ledger';
import {
  InitiatedWorkEngine,
  type InitiatedWorkExecution,
  type InitiatedWorkResumption,
} from '../engine';
import { HookFiring, type HookFiringHost } from '../hook-firing';
import {
  createDaemonHookStarts,
  type DaemonHookStarts,
  type DaemonHookStartsPorts,
} from '../daemon-hook-starts';
import {
  HookQueue,
  isQueuedHookPipelineWaiting,
  type HookQueueEnqueueRequest,
  type HookQueueHost,
  type HookQueueResumption,
  type HookQueueReconciliation,
  type HookQueueEntryRef,
} from '../hook-queue';
import { planHookAction } from '../hook-action-plan';
import { HookQueuePayloadStore } from '../hook-queue-store';
import {
  COMMAND_CHECK_LEASE_MS,
  type CommandWatcherHost,
  type CommandWatcherResult,
} from '../unattended-command-watchers';
import type { CanopyHandlerContext } from '../../../runtime/types';
import {
  createDaemonHookQueue,
  type DaemonHookPipelineRunner,
  type DaemonHookPipelineStart,
} from '../daemon-hook-queue';
import { toPortableHookQueuePayload } from '../hook-queue-portable';
import { githubPrStateSnapshotPaths } from '../../github/pr-state-store';
import { worktreeStorageKey } from '../../w5/worktree-storage-keys';
import type * as DaemonHookRunsModule from '../daemon-hook-runs';
import type {
  DaemonHookEnvironment,
  DaemonHookOwnedRun,
  DaemonHookRunsService,
} from '../daemon-hook-runs';
import type {
  DaemonHookActionRequest,
  DaemonHookHostActions,
  DaemonHookManualRun,
} from '../daemon-hook-queue';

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
function holdRetries(): {
  live: () => number;
  fire: () => void;
  restore: () => void;
} {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const retries = new Map<unknown, () => void>();
  const set = jest
    .spyOn(globalThis, 'setTimeout')
    .mockImplementation((run: () => void, ms?: number): NodeJS.Timeout => {
      if (ms === undefined || ms < 1_000) return realSetTimeout(run, ms);
      const held = realSetTimeout(() => undefined, 0);
      retries.set(held, run);
      return held;
    });
  const clear = jest
    .spyOn(globalThis, 'clearTimeout')
    .mockImplementation((timer) => {
      retries.delete(timer);
      realClearTimeout(timer);
    });
  return {
    live: () => retries.size,
    fire: (): void => {
      const due = Array.from(retries.values());
      retries.clear();
      for (const run of due) run();
    },
    restore: (): void => {
      set.mockRestore();
      clear.mockRestore();
    },
  };
}
async function eventually(check: () => Promise<boolean>): Promise<void> {
  for (let turn = 0; turn < 400 && !(await check()); turn++)
    await new Promise((resolve) => setImmediate(resolve));
  expect(await check()).toBe(true);
}
it.each(['resume', 'cancel', 'close'])(
  'round 4 keeps one envelope retry through owner replacement and %s',
  async (outcome) => {
    const id = await enqueue();
    operations.close();
    open();
    const waiting = host();
    const retries = holdRetries();
    const healthy = payloads.read.bind(payloads);
    const read = jest
      .spyOn(payloads, 'read')
      .mockRejectedValue(
        Object.assign(new Error('Read failed'), { code: 'EIO' }),
      );
    try {
      queue.registerHost('chat', waiting);
      await operations.whenReconciled();
      expect(retries.live()).toBe(1);
      await operations.runAsOwner('desktop-A');
      await operations.runAsOwner('desktop-B');
      await operations.whenReconciled();
      expect(retries.live()).toBe(1);
      expect((await operations.get(id))?.status).toBe('paused');
      expect(waiting.release.mock.calls).toHaveLength(0);
      read.mockImplementation(healthy);
      const reads = read.mock.calls.length;
      if (outcome === 'cancel') {
        await operations.cancel(id, { reason: 'Stop', requestedBy: 'user' });
        expect(retries.live()).toBe(0);
        expect((await operations.get(id))?.status).toBe('cancelled');
        await eventually(async () => (await payloads.list()).length === 0);
      }
      if (outcome === 'close') operations.close();
      retries.fire();
      if (outcome === 'resume') {
        await eventually(
          async () => (await operations.get(id))?.status === 'queued',
        );
        expect(waiting.resume.mock.calls).toHaveLength(1);
        await waiting.resume.mock.calls[0][2];
        await queue.sweep();
        expect(await payloads.read(request.queueId)).toMatchObject({
          status: 'ok',
          entry: { payload: request.payload },
        });
        return;
      }
      await new Promise((resolve) => setImmediate(resolve));
      expect(read).toHaveBeenCalledTimes(reads);
      expect(waiting.resume.mock.calls).toHaveLength(0);
    } finally {
      retries.restore();
      operations.close();
    }
  },
);

it('round 4 retires an in-flight envelope read when the service closes', async () => {
  await enqueue();
  operations.close();
  open();
  const waiting = host();
  const saved = await payloads.read(request.queueId);
  const read = Promise.withResolvers<typeof saved>();
  const entered = Promise.withResolvers<void>();
  jest.spyOn(payloads, 'read').mockImplementationOnce(() => {
    entered.resolve();
    return read.promise;
  });
  queue.registerHost('chat', waiting);
  const done = operations.whenReconciled();
  await entered.promise;
  operations.close();
  read.resolve(saved);
  await done;
  expect(waiting.resume.mock.calls).toHaveLength(0);
  expect(waiting.release.mock.calls).toHaveLength(0);
});

it('round 4 releases a blocked envelope for repair without losing the prompt', async () => {
  const id = await enqueue();
  operations.close();
  const path = join(dir, 'hook-queue', request.queueId + '.json');
  await rename(path, path + '.backup');
  await mkdir(path);
  open();
  const waiting = host();
  const retries = holdRetries();
  try {
    queue.registerHost('chat', waiting);
    await operations.whenReconciled();
    expect(retries.live()).toBe(0);
    expect(waiting.release.mock.calls).toHaveLength(1);
    expect(waiting.resume.mock.calls).toHaveLength(0);
    expect((await operations.get(id))?.status).toBe('paused');
    await rm(path, { recursive: true });
    await rename(path + '.backup', path);
    await operations.recoverAgain(id);
    await operations.whenReconciled();
    expect(waiting.resume.mock.calls[0][1].payload).toEqual(request.payload);
    expect((await operations.get(id))?.status).toBe('queued');
  } finally {
    retries.restore();
    operations.close();
  }
});

it.each(['saved envelope', 'statusBeforeRestart', 'lookupReceipt'] as const)(
  'keeps the prompt and resumes once when one %s read fails during a restart',
  async (failed) => {
    const id = await enqueue();
    operations.close();
    open();
    const waiting = host();
    const retries = holdRetries();
    if (failed === 'saved envelope')
      jest
        .spyOn(payloads, 'read')
        .mockRejectedValueOnce(
          Object.assign(new Error('Read failed'), { code: 'EIO' }),
        );
    else
      jest
        .spyOn(operations, failed)
        .mockRejectedValueOnce(new Error('Ledger unavailable'));
    try {
      queue.registerHost('chat', waiting);
      await operations.whenReconciled();
      expect(retries.live()).toBe(1);
      expect((await operations.get(id))?.status).toBe('paused');
      await queue.sweep();
      expect(waiting.resume.mock.calls).toHaveLength(0);
      expect(waiting.release.mock.calls).toHaveLength(0);
      retries.fire();
      await eventually(
        async () => (await operations.get(id))?.status === 'queued',
      );
      expect(retries.live()).toBe(0);
      expect(waiting.resume.mock.calls).toHaveLength(1);
      expect(waiting.resume.mock.calls[0][1].payload).toEqual(request.payload);
      expect(waiting.release.mock.calls).toHaveLength(0);
      expect(await payloads.read(request.queueId)).toMatchObject({
        status: 'ok',
        entry: { payload: request.payload },
      });
    } finally {
      retries.restore();
    }
  },
);

it('ends a definite receipt mismatch once the ledger answers again', async () => {
  const id = await enqueue();
  const saved = await payloads.read(request.queueId);
  if (saved.status !== 'ok') throw new Error('Missing details');
  await payloads.write({ ...saved.entry, actionIndex: 1 });
  operations.close();
  open();
  const waiting = host();
  const retries = holdRetries();
  jest
    .spyOn(operations, 'lookupReceipt')
    .mockRejectedValueOnce(new Error('Ledger unavailable'));
  try {
    queue.registerHost('chat', waiting);
    await operations.whenReconciled();
    expect((await operations.get(id))?.status).toBe('paused');
    retries.fire();
    await eventually(
      async () => (await operations.get(id))?.status === 'failed',
    );
    expect(await operations.get(id)).toMatchObject({
      error: { code: 'core.initiatedWork.hookQueue.invalidated' },
    });
    expect(waiting.resume.mock.calls).toHaveLength(0);
  } finally {
    retries.restore();
  }
});

it('cancels work waiting on the ledger and does not hold up the entry behind it', async () => {
  const id = await enqueue();
  const nextId = await enqueue({
    ...request,
    queueId: 'queued-hook-op-1-1',
    actionIndex: 1,
  });
  operations.close();
  open();
  const waiting = host();
  const retries = holdRetries();
  const healthy = operations.statusBeforeRestart.bind(operations);
  const ledger = jest
    .spyOn(operations, 'statusBeforeRestart')
    .mockImplementation((key) =>
      key === id
        ? Promise.reject(new Error('Ledger unavailable'))
        : healthy(key),
    );
  try {
    queue.registerHost('chat', waiting);
    await operations.whenReconciled();
    expect((await operations.get(nextId))?.status).toBe('queued');
    expect((await operations.get(id))?.status).toBe('paused');
    expect(retries.live()).toBe(1);
    await operations.cancel(id, { reason: 'Stop', requestedBy: 'user' });
    expect(retries.live()).toBe(0);
    ledger.mockRestore();
    await operations.whenReconciled();
    expect((await operations.get(id))?.status).toBe('cancelled');
    expect(waiting.resume.mock.calls.map(([ref]) => ref.operationId)).toEqual([
      nextId,
    ]);
  } finally {
    ledger.mockRestore();
    retries.restore();
  }
});

it('round 2 lists and cancels an interrupted queued workflow through the operation domain', async () => {
  const entry = {
    ...request,
    kind: 'pipeline' as const,
    scope: { workspaceId: 'p', worktreeId: 'a', executionId: 'run' },
  };
  const id = await enqueue(entry);
  operations.close();
  open();
  const waiting = host();
  const resume = Promise.withResolvers<HookQueueResumption>();
  waiting.resume.mockReturnValue(resume.promise);
  queue.registerHost('pipeline', waiting);
  await operations.ready();
  try {
    expect((await operations.get(id))?.status).toBe('paused');
    expect(await isQueuedHookPipelineWaiting(operations, entry)).toBe(true);
    await expect(queue.cancelQueuedPipeline(id, entry.queueId)).resolves.toBe(
      true,
    );
    expect(waiting.cancel.mock.calls).toHaveLength(1);
    expect((await operations.get(id))?.status).toBe('cancelled');
    expect(await isQueuedHookPipelineWaiting(operations, entry)).toBe(false);
  } finally {
    resume.resolve({ status: 'invalidated', message: 'Cancelled' });
    await operations.whenReconciled();
  }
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
it('CAN-9907: a transient payload read failure keeps a paused prompt and retries without another restart', async () => {
  const id = await enqueue();
  await queue.markStarting(id);
  operations.close();
  open();
  const next = host();
  next.reconcile.mockResolvedValue({ status: 'not_started' });
  const resumed = Promise.withResolvers<void>();
  next.resume.mockImplementation(
    (_ref, _saved, released): Promise<HookQueueResumption> => {
      void released.then(() => resumed.resolve());
      return Promise.resolve({ status: 'queued' });
    },
  );
  const read = jest
    .spyOn(payloads, 'read')
    .mockRejectedValueOnce(
      Object.assign(new Error('Read failed'), { code: 'EIO' }),
    );
  queue.registerHost('chat', next);
  await operations.whenReconciled();
  expect(read.mock.calls[0]?.[0]).toBe(request.queueId);
  expect(await operations.get(id)).toMatchObject({
    status: 'paused',
    error: null,
    restart: { disposition: 'awaiting-resume' },
  });
  expect(next.release.mock.calls).toHaveLength(0);
  expect(next.resume.mock.calls).toHaveLength(0);
  await queue.sweep();
  expect(await payloads.read(request.queueId)).toMatchObject({
    status: 'ok',
    entry: { payload: request.payload },
  });
  await resumed.promise;
  expect(next.reconcile.mock.calls).toHaveLength(1);
  expect(next.resume.mock.calls).toHaveLength(1);
  expect(await operations.get(id)).toMatchObject({ status: 'queued' });
  expect(await payloads.list()).toEqual([request.queueId]);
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
it.each(['after', 'before'])(
  'round 2 cancels an interrupted queued workflow through the operation domain when its check ends %s the cancel',
  async (order) => {
    const entry = {
      ...request,
      kind: 'pipeline' as const,
      scope: { workspaceId: 'p', worktreeId: 'a', executionId: 'run' },
    };
    const id = await enqueue(entry);
    operations.close();
    open();
    const waiting = host();
    const resume = Promise.withResolvers<HookQueueResumption>();
    waiting.resume.mockReturnValue(resume.promise);
    const endCheck = async (): Promise<void> => {
      resume.resolve({ status: 'invalidated', message: 'Cancelled' });
      await operations.whenReconciled();
    };
    if (order === 'before') waiting.cancel.mockImplementation(endCheck);
    queue.registerHost('pipeline', waiting);
    await operations.ready();
    expect((await operations.get(id))?.status).toBe('paused');
    await expect(queue.cancelQueuedPipeline(id, entry.queueId)).resolves.toBe(
      true,
    );
    expect(waiting.cancel.mock.calls).toHaveLength(1);
    await endCheck();
    expect((await operations.get(id))?.status).toBe('cancelled');
  },
);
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
  let checkoutFailures = 0;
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
    revision?: 2 | 3 | 4,
    accepts: () => boolean = () => true,
    chatRecovery: boolean | 'uniqueSource' | 'definitionSource' = daemon.module
      .schemaRevisions?.['core.initiatedWork.queue.enqueue'] === 4
      ? 'definitionSource'
      : 'uniqueSource',
    hookStarts = false,
    hookVariables: boolean | 'all' = false,
  ): {
    items: Item[];
    detach: () => void;
    step: (name: string) => Promise<Item>;
  } {
    const items: Item[] = [];
    const watchers = new Set<(received: Item) => void>();
    const abort = new AbortController();
    const item = (definitions().streams as never)[
      'core.initiatedWork.queue.hostRequests'
    ] as { item: { parse(value: unknown): unknown } };
    void (
      (handlers().streams as never)[
        'core.initiatedWork.queue.hostRequests'
      ] as (...args: unknown[]) => Promise<unknown>
    )(
      {
        ownerRun,
        ...(revision && { revision }),
        ...(chatRecovery && { chatRecovery }),
        ...(hookStarts && { hookStarts }),
        ...(hookVariables && { hookVariables }),
      },
      context(clientInstanceId, abort.signal),
      {
        emit: (value: unknown) => {
          if (!accepts()) return null;
          const received = item.item.parse(value) as Item;
          items.push(received);
          for (const watch of Array.from(watchers)) watch(received);
          return { epoch: 'e', sequence: items.length };
        },
        end: jest.fn(),
      },
    );
    return {
      items,
      detach: (): void => abort.abort(),
      step: (name) =>
        new Promise((resolve) => {
          const found = items.find((received) => received.step === name);
          if (found) return resolve(found);
          const watch = (received: Item): void => {
            if (received.step !== name) return;
            watchers.delete(watch);
            resolve(received);
          };
          watchers.add(watch);
        }),
    };
  }
  const settle = async (): Promise<void> => {
    for (let index = 0; index < 20; index++)
      await new Promise((resolve) => setImmediate(resolve));
  };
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
      checkoutDir: (): Promise<string> =>
        checkoutFailures-- > 0
          ? Promise.reject(new Error('Checkout unavailable'))
          : Promise.resolve(checkout()),
      hookVariablesWaitMs: 200,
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
    checkoutFailures = 0;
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

  it('keeps a legacy absolute path waiting while its checkout lookup fails', async () => {
    attach('run-1');
    const id = await enqueuePipeline();
    const path = join(
      dir,
      'initiated-work',
      'hook-queue',
      'queued-pipeline-1.json',
    );
    const saved = JSON.parse(await readFile(path, 'utf8')) as object;
    const legacy = JSON.stringify({
      ...saved,
      payload: pipeline(join(checkout(), 'repos', 'r1')),
    });
    await writeFile(path, legacy);
    operations.close();
    boot();
    checkoutFailures = 1;
    const retries = holdRetries();
    try {
      const owner = attach('run-1');
      await until(
        async () =>
          retries.live() > 0 || (await operations.get(id))?.status === 'failed',
      );
      expect(owner.items.some((item) => item.step === 'resume')).toBe(false);
      retries.fire();
      await until(
        async () =>
          owner.items.some((item) => item.step === 'resume') ||
          (await operations.get(id))?.status === 'failed',
      );
      expect((await operations.get(id))?.status).toBe('paused');
      expect(
        owner.items.filter((item) => item.step === 'resume'),
      ).toMatchObject([
        {
          saved: {
            payload: { pipeline: { location: { path: 'repos/r1' } } },
          },
        },
      ]);
      expect(await readFile(path, 'utf8')).toBe(legacy);
    } finally {
      retries.restore();
    }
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

  it.each([
    ['owner registered first, old request answered first', true],
    ['host attached first, new request answered first', false],
  ] as const)(
    'CAN-9905: a desktop that takes the ledger while a resume is open is asked once and keeps the entry (%s)',
    async (_name, ownerFirst) => {
      attach('run-1');
      const id = await enqueuePipeline();
      operations.close();
      boot();
      await operations.runAsOwner('run-1');
      const first = attach('run-1');
      await until(() => first.items.some((item) => item.step === 'resume'));
      first.detach();
      if (ownerFirst) await operations.runAsOwner('run-2');
      const next = attach('run-2', 'owner-2');
      if (!ownerFirst) {
        await settle();
        await operations.runAsOwner('run-2');
      }
      await settle();
      const resumes = next.items.filter(
        (item) => item.step === 'resume',
      ) as (Item & { requestId: string; generation: number })[];
      if (!ownerFirst) resumes.reverse();
      for (const [index, resume] of resumes.entries())
        await call(
          'core.initiatedWork.queue.resume',
          {
            requestId: resume.requestId,
            generation: resume.generation,
            answer:
              index === 0
                ? { status: 'queued' }
                : {
                    status: 'invalidated',
                    message: 'This queued hook chat was cancelled.',
                  },
          },
          'owner-2',
        );
      await until(async () => (await operations.get(id))?.status === 'queued');
      expect(await operations.get(id)).toMatchObject({ status: 'queued' });
      expect(resumes).toHaveLength(1);
      expect(next.items.filter((item) => item.step === 'resume')).toHaveLength(
        1,
      );
      expect(next.items.filter((item) => item.step === 'reserve')).toHaveLength(
        1,
      );
      await expect(
        readdir(join(dir, 'initiated-work', 'hook-queue')),
      ).resolves.toEqual(['queued-pipeline-1.json']);
      expect(
        await call(
          'core.initiatedWork.queue.markStarting',
          { kind: 'pipeline', operationId: id, queueId: 'queued-pipeline-1' },
          'owner-2',
        ),
      ).toEqual({ status: 'started' });
    },
  );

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

  describe('CAN-10760: with no desktop app attached', () => {
    type Asked = Item & { requestId: string; generation: number };
    type Kind = 'chat' | 'pipeline';
    const pipelineStarted = {
      kind: 'pipeline',
      executionId: 'exec-1',
      result: 'started',
    };
    const chatIdOf = (): string => `chat-hook-${runId}-0`;
    const messageIdOf = (): string => `msg-hook-${runId}-0`;
    const queueIdOf = (kind: Kind): string =>
      kind === 'chat' ? `queued-hook-${runId}-0` : 'queued-pipeline-1';
    const chatClaim = (): Record<string, unknown> => ({
      runOperationId: runId,
      chatId: chatIdOf(),
      userMessageId: messageIdOf(),
      scope: { workspaceId: 'p', worktreeId: 'a' },
    });
    const chatPayload = (): Record<string, unknown> => ({
      portable: 1,
      identity: { operationId: runId, actionIndex: 0 },
      ids: {
        chatId: chatIdOf(),
        userMessageId: messageIdOf(),
        queueId: queueIdOf('chat'),
        hookInfoMessageId: `${messageIdOf()}-info`,
        unavailablePluginsMessageId: `${messageIdOf()}-unavailable`,
      },
      projectId: 'p',
      worktreeId: 'a',
      prompt: 'Review it',
      triggerName: 'pr:create',
      triggeredAt: 1,
      model: 'a-model',
      providerType: 'claude',
      executionHarness: 'claude',
      modelConfig: {
        thinkingLevel: 'high',
        speed: 'standard',
        fastMode: false,
      },
      thinkingLevel: 'high',
      planMode: false,
      missingPluginDisplays: [],
      chatId: chatIdOf(),
      userMessageId: messageIdOf(),
    });
    async function enqueueKind(kind: Kind): Promise<string> {
      if (kind === 'pipeline') return enqueuePipeline();
      const { admission } = await call('core.initiatedWork.queue.enqueue', {
        kind,
        queueId: queueIdOf(kind),
        runOperationId: runId,
        actionIndex: 0,
        scope: { workspaceId: 'p', worktreeId: 'a' },
        payload: { kind, chat: chatPayload() },
      });
      return (admission as { operationId: string }).operationId;
    }
    const markStarting = (kind: Kind, operationId: string): Promise<unknown> =>
      call('core.initiatedWork.queue.markStarting', {
        kind,
        operationId,
        queueId: queueIdOf(kind),
      });
    async function restartAlone(): Promise<void> {
      operations.close();
      boot();
      await operations.whenReconciled();
    }
    const reply = (
      item: Item,
      answer: Record<string, unknown>,
      clientInstanceId = 'owner-1',
    ): Promise<unknown> => {
      const { requestId, generation } = item as Asked;
      return call(
        'core.initiatedWork.queue.resume',
        { requestId, generation, answer },
        clientInstanceId,
      );
    };
    const reaches = async (
      id: string,
      check: (operation: OperationRecord) => boolean,
    ): Promise<void> => {
      let stop = (): void => {};
      const reached = new Promise<void>((resolve) => {
        stop = operations.subscribe(({ operation }) => {
          if (operation.operationId === id && check(operation)) resolve();
        });
      });
      const current = await operations.get(id);
      if (!current || !check(current)) await reached;
      stop();
    };
    const steps = (owner: { items: Item[] }): string[] =>
      owner.items.map((item) => item.step);
    const cancel = (id: string): Promise<unknown> =>
      operations.cancel(id, { reason: 'test', requestedBy: 'user' });

    it('round 4 advertises guarded Force and accepts the old desktop mark', async () => {
      attach('run-1');
      const id = await enqueueKind('chat');
      const expired = (): Promise<unknown> =>
        call('core.initiatedWork.queue.markStarting', {
          kind: 'chat',
          operationId: id,
          queueId: queueIdOf('chat'),
          forceRequestId: 'expired',
        });
      await expect(expired()).resolves.toEqual({ status: 'forceExpired' });
      expect((await operations.get(id))?.status).toBe('queued');
      await expect(markStarting('chat', id)).resolves.toEqual({
        status: 'started',
      });
      await expect(expired()).rejects.toMatchObject({
        payload: { code: 'core.initiatedWork.hookQueue.refused' },
      });
      expect(daemon.module.schemaRevisions).toMatchObject({
        'core.initiatedWork.queue.markStarting': 2,
      });
    });

    it.each(['chat', 'pipeline'] as const)(
      'keeps a queued %s waiting instead of asking nobody, and resumes it once for the app that attaches',
      async (kind) => {
        attach('run-1');
        const id = await enqueueKind(kind);
        await restartAlone();
        expect(await operations.get(id)).toMatchObject({
          status: 'paused',
          error: null,
          restart: { disposition: 'awaiting-resume' },
        });
        const owner = attach('run-1');
        const resume = await owner.step('resume');
        expect(await reply(resume, { status: 'queued' })).toEqual({
          status: 'ack',
        });
        await owner.step('released');
        expect(steps(owner)).toEqual(['reserve', 'resume', 'released']);
        expect(await operations.get(id)).toMatchObject({ status: 'queued' });
      },
    );

    it('keeps a workflow that may have started undecided, and only reconciles it once the app attaches', async () => {
      attach('run-1');
      const id = await enqueueKind('pipeline');
      await markStarting('pipeline', id);
      await restartAlone();
      expect(await operations.get(id)).toMatchObject({
        status: 'paused',
        error: null,
      });
      const owner = attach('run-1');
      const reconcile = await owner.step('reconcile');
      await reply(reconcile, { status: 'started', outcome: pipelineStarted });
      await reaches(id, ({ status }) => status === 'completed');
      expect(steps(owner)).not.toContain('resume');
    });

    async function restartDaemonOnly(): Promise<void> {
      operations.close();
      boot();
      await operations.runAsOwner('main-2');
      await operations.whenReconciled();
    }

    const askedOrQuiet = (
      owner: ReturnType<typeof attach>,
      name: string,
    ): Promise<unknown> =>
      Promise.race([
        owner.step(name),
        new Promise((resolve) => setTimeout(resolve, 2_000)),
      ]);

    async function pausedForSameDesktop(): Promise<string> {
      await operations.runAsOwner('main-1');
      attach('run-1');
      const id = await enqueueKind('pipeline');
      operations.close();
      boot();
      await operations.runAsOwner('main-2');
      return id;
    }

    it.each([
      ['the desktop rechecks it', 'queued'],
      ['the daemon retries its saved details', 'running'],
    ] as const)(
      'L0-R10-1 asks about a paused workflow once when the daemon restarts alone while %s, and leaves a %s chat alone',
      async (during, ordinary) => {
        const read = jest.spyOn(HookQueuePayloadStore.prototype, 'read');
        const retried = during.startsWith('the daemon');
        if (retried) read.mockRejectedValue(new Error('EIO'));
        const id = await pausedForSameDesktop();
        const before = attach('run-2');
        if (retried) {
          await until(() =>
            read.mock.calls.some(([, signal]) => signal !== undefined),
          );
          await settle();
          expect(steps(before)).toEqual(['reserve']);
        } else await before.step('resume');
        const chat = await enqueueKind('chat');
        if (ordinary === 'running') await markStarting('chat', chat);
        const untouched = await operations.get(chat);
        expect(untouched?.status).toBe(ordinary);
        read.mockRestore();
        await restartDaemonOnly();
        expect(await operations.get(id)).toMatchObject({
          status: 'paused',
          restart: { disposition: 'awaiting-resume' },
        });
        const owner = attach('run-2');
        await askedOrQuiet(owner, 'resume');
        expect(steps(owner)).toEqual(['reserve', 'resume']);
        await reply(await owner.step('resume'), { status: 'queued' });
        await owner.step('released');
        expect(steps(owner)).toEqual(['reserve', 'resume', 'released']);
        expect((await operations.get(id))?.status).toBe('queued');
        owner.detach();
        const back = attach('run-2');
        await settle();
        expect(steps(back)).toEqual([]);
        expect(await operations.get(chat)).toEqual(untouched);
      },
    );

    it('L0-R2-56 finishes a workflow cancel that the daemon recorded before it restarted alone', async () => {
      const id = await pausedForSameDesktop();
      const before = attach('run-2');
      await before.step('resume');
      const unanswered = cancel(id).catch(() => undefined);
      await before.step('cancel');
      before.detach();
      await unanswered;
      expect(await operations.get(id)).toMatchObject({
        status: 'paused',
        cancellation: { requestedBy: 'user' },
      });
      await restartDaemonOnly();
      const owner = attach('run-2');
      await askedOrQuiet(owner, 'cancel');
      expect(steps(owner)).toContain('cancel');
      await reply(await owner.step('cancel'), { status: 'cancelled' });
      await until(
        async () => (await operations.get(id))?.status === 'cancelled',
      );
      expect(steps(owner)).not.toContain('released');
      await until(
        async () =>
          (await readdir(join(dir, 'initiated-work', 'hook-queue'))).length ===
          0,
      );
    });

    async function restartWithMainOwnedChats(): Promise<void> {
      const hostingRequired = jest
        .spyOn(hosting, 'isAgentDaemonHostingRequired')
        .mockReturnValue(false);
      try {
        await restartAlone();
      } finally {
        hostingRequired.mockRestore();
      }
    }

    it.each([
      ['pending', null],
      ['accepted', { kind: 'accepted' }],
      ['not accepted', { kind: 'not_accepted', reason: 'removed' }],
      ['failed', { kind: 'failed', message: 'No.' }],
      ['expired', { kind: 'accepted' }],
    ] as const)(
      'counts any claim as started when main owns chats (claim: %s)',
      async (state, result) => {
        attach('run-1');
        const id = await enqueueKind('chat');
        await markStarting('chat', id);
        const { claim } = (await call(
          'core.initiatedWork.chatClaim.claim',
          chatClaim(),
        )) as { claim: { claimOperationId: string } };
        if (result)
          await call('core.initiatedWork.chatClaim.finish', {
            claimOperationId: claim.claimOperationId,
            chatId: chatIdOf(),
            result:
              result.kind === 'failed'
                ? result
                : { ...result, userMessageId: messageIdOf() },
          });
        if (state === 'expired') now += 5_000;
        await restartWithMainOwnedChats();
        expect(await operations.get(id)).toMatchObject({
          status: 'completed',
          outcome: { kind: 'chat', chatId: chatIdOf(), result: 'started' },
        });
        const owner = attach('run-1');
        await settle();
        expect(steps(owner)).toEqual(['reserve', 'release']);
      },
    );

    it('resumes a main-owned chat with no start claim once the app attaches, without asking it to reconcile', async () => {
      attach('run-1');
      const id = await enqueueKind('chat');
      await markStarting('chat', id);
      await restartWithMainOwnedChats();
      expect(await operations.get(id)).toMatchObject({ status: 'paused' });
      const owner = attach('run-1');
      await reply(await owner.step('resume'), { status: 'queued' });
      await owner.step('released');
      expect(steps(owner)).toEqual(['reserve', 'resume', 'released']);
    });

    it('settles a main-owned chat that may have started once a failed claim lookup works again', async () => {
      attach('run-1');
      const id = await enqueueKind('chat');
      await markStarting('chat', id);
      await call('core.initiatedWork.chatClaim.claim', chatClaim());
      operations.close();
      const hostingRequired = jest
        .spyOn(hosting, 'isAgentDaemonHostingRequired')
        .mockReturnValue(false);
      try {
        boot();
      } finally {
        hostingRequired.mockRestore();
      }
      const healthy = operations.lookupReceipt.bind(operations);
      let failures = 1;
      const ledger = jest
        .spyOn(operations, 'lookupReceipt')
        .mockImplementation((kind, receipt) =>
          kind === CORE_INITIATED_WORK_HOOK_CHAT_KIND && failures-- > 0
            ? Promise.reject(new Error('Ledger unavailable'))
            : healthy(kind, receipt),
        );
      const retries = holdRetries();
      try {
        await operations.whenReconciled();
        expect((await operations.get(id))?.status).toBe('paused');
        expect(retries.live()).toBe(1);
        retries.fire();
        await reaches(id, ({ status }) => status === 'completed');
      } finally {
        ledger.mockRestore();
        retries.restore();
      }
    });

    it.each(['details that name another chat', 'a claim with other details'])(
      'never starts a main-owned chat again whose start cannot be told: %s',
      async (reason) => {
        attach('run-1');
        const id = await enqueueKind('chat');
        await markStarting('chat', id);
        if (reason === 'a claim with other details')
          await call('core.initiatedWork.chatClaim.claim', {
            ...chatClaim(),
            userMessageId: 'msg-hook-other',
          });
        else {
          const path = join(
            dir,
            'initiated-work',
            'hook-queue',
            `${queueIdOf('chat')}.json`,
          );
          const saved = JSON.parse(await readFile(path, 'utf8')) as {
            payload: object;
          };
          await writeFile(
            path,
            JSON.stringify({
              ...saved,
              payload: { ...saved.payload, chatId: 'chat-hook-other' },
            }),
          );
        }
        await restartWithMainOwnedChats();
        expect(await operations.get(id)).toMatchObject({
          status: 'failed',
          error: { code: 'core.operation.interrupted' },
        });
      },
    );

    it.each(['pending resume', 'revision 2', 'revision 3'] as const)(
      'CAN-9907 source check: an owner without chat recovery cannot invalidate a resume (%s)',
      async (handoff) => {
        await operations.runAsOwner('run-1');
        const first = attach('run-1');
        const id = await enqueueKind('chat');
        const queueId = queueIdOf('chat');
        await markStarting('chat', id);
        await call('core.initiatedWork.chatClaim.claim', chatClaim());
        first.detach();
        await operations.runAsOwner('run-2');
        await operations.whenReconciled();
        const capable = attach('run-2');
        await reply(await capable.step('reconcile'), { status: 'not_started' });
        const resume = await capable.step('resume');
        capable.detach();
        await operations.whenReconciled();
        await operations.runAsOwner('run-3');
        await operations.whenReconciled();
        const older = attach(
          'run-3',
          'owner-1',
          undefined,
          () => true,
          handoff === 'revision 3' ? 'uniqueSource' : handoff === 'revision 2',
        );
        expect(steps(older)).not.toContain('reserve');
        const attempt = await Promise.race([
          older.step('resume'),
          operations.recoverAgain(id).then(() => operations.whenReconciled()),
        ]);
        if (attempt)
          await reply(attempt, {
            status: 'invalidated',
            message: 'Read failed',
          });
        expect(steps(older)).not.toContain('resume');
        expect(steps(older)).not.toContain('reserve');
        expect((await operations.get(id))?.status).toBe('paused');
        const file = join(
          dir,
          'initiated-work',
          'hook-queue',
          queueId + '.json',
        );
        expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
          payload: { prompt: 'Review it' },
        });
        older.detach();
        await operations.runAsOwner('run-4');
        await operations.whenReconciled();
        const current = attach('run-4');
        const replay = await current.step('resume');
        expect(steps(current)).toEqual(['reserve', 'resume']);
        expect(replay.requestId).toBe(resume.requestId);
        await reply(replay, {
          status: 'invalidated',
          message: 'Hook removed',
        });
        await reaches(id, ({ status }) => status === 'failed');
        await until(() =>
          readFile(file).then(
            () => false,
            () => true,
          ),
        );
        await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
      },
    );

    it('CAN-9907 recovery guard: already started needs a readable acceptance before finish', async () => {
      attach('run-1');
      const id = await enqueueKind('chat');
      await markStarting('chat', id);
      const ids = { chatId: chatIdOf(), userMessageId: messageIdOf() };
      const claim = await daemon.claims.claim({
        runOperationId: runId,
        ...ids,
        scope: { workspaceId: 'p', worktreeId: 'a' },
      });
      const finish = (): Promise<unknown> =>
        call('core.initiatedWork.queue.finish', {
          kind: 'chat',
          queueId: queueIdOf('chat'),
          operationId: id,
          result: {
            kind: 'started',
            outcome: {
              kind: 'chat',
              chatId: chatIdOf(),
              result: 'already_started',
            },
          },
        });
      await expect(finish()).rejects.toMatchObject({
        payload: { code: 'core.initiatedWork.hookQueue.refused' },
      });
      expect((await operations.get(id))?.status).toBe('running');
      await daemon.claims.recordAccepted(claim.claimOperationId, ids);
      jest
        .spyOn(daemon.claims, 'lookup')
        .mockRejectedValueOnce(new Error('Read failed'));
      await expect(finish()).rejects.toThrow('Read failed');
      expect((await operations.get(id))?.status).toBe('running');
      await finish();
      expect((await operations.get(id))?.status).toBe('completed');
    });

    it('CAN-9907 recovery guard: a failed legacy lookup cannot spend the prompt as lost', async () => {
      attach('run-1');
      const id = await enqueueKind('chat');
      await markStarting('chat', id);
      await call('core.initiatedWork.chatClaim.claim', chatClaim());
      await restartAlone();
      const owner = attach('run-2');
      const reconcile = await owner.step('reconcile');
      jest
        .spyOn(daemon.claims, 'lookup')
        .mockRejectedValueOnce(new Error('Read failed'));
      await expect(
        call('core.initiatedWork.chatClaim.lookup', chatClaim()),
      ).rejects.toThrow('Read failed');
      await reply(reconcile, { status: 'lost' });
      await operations.whenReconciled();
      expect((await operations.get(id))?.status).toBe('paused');
      await daemon.queue.sweep();
      expect(await readdir(join(dir, 'initiated-work', 'hook-queue'))).toEqual([
        queueIdOf('chat') + '.json',
      ]);
      await until(
        () =>
          owner.items.filter((item) => item.step === 'reconcile').length === 2,
      );
      const again = owner.items.at(-1);
      if (!again) throw new Error('Missing retry');
      await reply(again, { status: 'not_started' });
      await reply(await owner.step('resume'), { status: 'queued' });
      await owner.step('released');
      expect((await operations.get(id))?.status).toBe('queued');
    });

    it.each(['accepted', 'finish pending', 'lookup unavailable'] as const)(
      'CAN-9907 mixed builds: the daemon verifies acceptance before spending a started answer (%s)',
      async (state) => {
        attach('run-1');
        const id = await enqueueKind('chat');
        await markStarting('chat', id);
        await restartAlone();
        const owner = attach('run-2');
        const reconcile = await owner.step('reconcile');
        const { claim } = await call(
          'core.initiatedWork.chatClaim.claim',
          chatClaim(),
        );
        if (
          !claim ||
          typeof claim !== 'object' ||
          !('claimOperationId' in claim)
        )
          throw new Error('Missing start claim');
        const finish = (): Promise<unknown> =>
          call('core.initiatedWork.chatClaim.finish', {
            claimOperationId: claim.claimOperationId,
            chatId: chatIdOf(),
            result: { kind: 'accepted', userMessageId: messageIdOf() },
          });
        if (state !== 'finish pending') await finish();
        const lookup = jest.spyOn(daemon.claims, 'lookup');
        if (state === 'lookup unavailable')
          lookup.mockRejectedValueOnce(new Error('Read failed'));
        const outcome = { kind: 'chat', chatId: chatIdOf(), result: 'started' };
        await reply(reconcile, { status: 'started', outcome });
        await operations.whenReconciled();
        if (state !== 'accepted') {
          expect((await operations.get(id))?.status).toBe('paused');
          expect(steps(owner)).toEqual(['reserve', 'reconcile']);
          await daemon.queue.sweep();
          const path = join(
            dir,
            'initiated-work',
            'hook-queue',
            `${queueIdOf('chat')}.json`,
          );
          expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({
            payload: { prompt: 'Review it' },
          });
          if (state === 'finish pending') await finish();
          await reaches(id, ({ status }) => status === 'completed');
        }
        expect(lookup).toHaveBeenCalledTimes(state === 'accepted' ? 1 : 2);
        expect(await operations.get(id)).toMatchObject({
          status: 'completed',
          outcome,
        });
        expect(steps(owner)).toEqual(['reserve', 'reconcile', 'release']);
      },
    );

    it('keeps a daemon-owned chat paused across a restart and an unanswered reconcile until the desktop can resume it', async () => {
      attach('run-1');
      const id = await enqueueKind('chat');
      await markStarting('chat', id);
      await call('core.initiatedWork.chatClaim.claim', chatClaim());
      await restartAlone();
      expect(await operations.get(id)).toMatchObject({
        status: 'paused',
        error: null,
        restart: { disposition: 'awaiting-resume' },
      });
      const first = attach('run-2');
      const asked = await first.step('reconcile');
      first.detach();
      await operations.whenReconciled();
      expect(await operations.get(id)).toMatchObject({
        status: 'paused',
        error: null,
      });
      const back = attach('run-2');
      const again = await back.step('reconcile');
      expect(again.requestId).toBe(asked.requestId);
      await reply(again, { status: 'not_started' });
      await reply(await back.step('resume'), { status: 'queued' });
      await back.step('released');
      expect(steps(back)).toEqual(['reconcile', 'resume', 'released']);
      expect(await operations.get(id)).toMatchObject({ status: 'queued' });
    });

    it.each([
      ['chat', 'resume'],
      ['pipeline', 'resume'],
      ['pipeline', 'reconcile'],
    ] as const)(
      'ends the wait when the app leaves a %s %s unanswered, and settles the same request once it is back',
      async (kind, step) => {
        attach('run-1');
        const id = await enqueueKind(kind);
        if (step === 'reconcile') await markStarting(kind, id);
        operations.close();
        boot();
        const first = attach('run-1');
        const asked = (await first.step(step)) as Asked;
        first.detach();
        await operations.whenReconciled();
        expect(await operations.get(id)).toMatchObject({
          status: 'paused',
          error: null,
        });
        const back = attach('run-1');
        const again = (await back.step(step)) as Asked;
        expect(again.requestId).toBe(asked.requestId);
        await reply(
          again,
          step === 'resume'
            ? { status: 'queued' }
            : { status: 'started', outcome: pipelineStarted },
        );
        const settled = step === 'resume' ? 'queued' : 'completed';
        await reaches(id, ({ status }) => status === settled);
        await settle();
        expect(steps(back)).toEqual([
          step,
          step === 'resume' ? 'released' : 'release',
        ]);
      },
    );

    it('asks a new desktop process again when the one before it answered and left before the answer was used', async () => {
      attach('run-1');
      const id = await enqueueKind('pipeline');
      operations.close();
      boot();
      const first = attach('run-1');
      await first.step('resume');
      first.detach();
      await operations.whenReconciled();
      const back = attach('run-1');
      const answered = (await back.step('resume')) as Asked;
      await reply(answered, { status: 'queued' });
      back.detach();
      const next = attach('run-2', 'owner-2');
      const asked = (await next.step('resume')) as Asked;
      expect(asked.requestId).not.toBe(answered.requestId);
      await reply(asked, { status: 'queued' }, 'owner-2');
      await reaches(id, ({ status }) => status === 'queued');
    });

    it.each([
      ['cancelled', { status: 'cancelled' }],
      ['refused', { status: 'cancel_refused', message: 'It started.' }],
    ] as const)(
      'leaves a cancel the app never answered unknown, and records it as %s once the app says so',
      async (outcome, answer) => {
        const owner = attach('run-1');
        const id = await enqueueKind('pipeline');
        await markStarting('pipeline', id);
        const unknown = {
          name: 'OperationOwnerCancelUnavailableError',
        };
        const cancelling = expect(cancel(id)).rejects.toMatchObject(unknown);
        const asked = (await owner.step('cancel')) as Asked;
        owner.detach();
        await cancelling;
        await expect(cancel(id)).rejects.toMatchObject(unknown);
        expect(await operations.get(id)).toMatchObject({
          status: 'running',
          cancellation: { requestedBy: 'user' },
        });
        const back = attach('run-1');
        const again = (await back.step('cancel')) as Asked;
        expect(again.requestId).toBe(asked.requestId);
        await reply(again, answer);
        await reaches(id, ({ status, cancellation }) =>
          outcome === 'cancelled'
            ? status === 'cancelled'
            : status === 'running' && cancellation === null,
        );
        expect(steps(back).filter((step) => step === 'cancel')).toHaveLength(1);
      },
    );

    it('refuses to cancel work it cannot reach, and leaves it waiting', async () => {
      attach('run-1');
      const id = await enqueueKind('pipeline');
      await restartAlone();
      await expect(cancel(id)).rejects.toThrow(
        'Nothing running here can cancel this queued hook work yet.',
      );
      expect(await operations.get(id)).toMatchObject({
        status: 'paused',
        cancellation: null,
      });
    });

    it('tells the caller of a chat cancel that the app left', async () => {
      const owner = attach('run-1');
      await enqueueKind('chat');
      const cancelling = expect(
        call('core.initiatedWork.queue.chat.cancel', {
          queueId: queueIdOf('chat'),
        }),
      ).rejects.toMatchObject({
        payload: { code: 'core.initiatedWork.hookQueue.ownerUnavailable' },
      });
      await owner.step('cancel');
      owner.detach();
      await cancelling;
    });

    it('round 9 releases a replayed reservation once when cancellation wins before another resume', async () => {
      attach('run-1');
      const id = await enqueueKind('pipeline');
      await restartAlone();
      const first = attach('run-1');
      await reply(await first.step('resume'), { status: 'queued' });
      await first.step('released');
      first.detach();
      const next = attach('run-2');
      expect(steps(next)).toEqual(['reserve']);
      const cancelling = cancel(id);
      await reply(await next.step('cancel'), { status: 'cancelled' });
      await cancelling;
      expect(steps(next)).toEqual([
        'reserve',
        'cancel',
        'cancelled',
        'release',
      ]);
      next.detach();
      expect(steps(attach('run-3'))).toEqual([]);
    });

    it('round 9 releases an unanswered chat reserve once at terminal and treats a late queued resume as stale', async () => {
      attach('run-1');
      const id = await enqueueKind('chat');
      await restartAlone();
      const owner = attach('run-1');
      const resume = await owner.step('resume');
      await operations.finish(id, { status: 'cancelled' });
      await settle();
      const ended = ['reserve', 'resume', 'cancelled', 'release'];
      expect(steps(owner)).toEqual(ended);
      await expect(reply(resume, { status: 'queued' })).resolves.toEqual({
        status: 'stale',
      });
      await operations.whenReconciled();
      await settle();
      expect(steps(owner)).toEqual(ended);
      owner.detach();
      expect(steps(attach('run-2'))).toEqual([]);
    });

    it('round 9 releases an unanswered reserve at terminal and acknowledges a late queued resume once', async () => {
      attach('run-1');
      const id = await enqueueKind('pipeline');
      await restartAlone();
      const owner = attach('run-1');
      const resume = await owner.step('resume');
      await operations.finish(id, { status: 'cancelled' });
      expect(steps(owner)).toEqual([
        'reserve',
        'resume',
        'cancelled',
        'release',
      ]);
      await expect(reply(resume, { status: 'queued' })).resolves.toEqual({
        status: 'ack',
      });
      await operations.whenReconciled();
      expect(steps(owner)).toEqual([
        'reserve',
        'resume',
        'cancelled',
        'release',
        'released',
      ]);
      owner.detach();
      expect(steps(attach('run-2'))).toEqual([]);
    });

    it('releases work that ended while the app was away, and never asks about it', async () => {
      attach('run-1');
      const id = await enqueueKind('pipeline');
      await restartAlone();
      await operations.finish(id, { status: 'cancelled' });
      const owner = attach('run-1');
      await settle();
      expect(steps(owner)).toEqual(['reserve', 'cancelled', 'release']);
    });

    it('releases an app that resumed work which ended while it was away', async () => {
      attach('run-1');
      const id = await enqueueKind('pipeline');
      operations.close();
      boot();
      const first = attach('run-1');
      await first.step('resume');
      first.detach();
      await operations.whenReconciled();
      await operations.finish(id, { status: 'cancelled' });
      const back = attach('run-1');
      await reply(await back.step('resume'), { status: 'queued' });
      await back.step('released');
      expect(await operations.get(id)).toMatchObject({ status: 'cancelled' });
    });
  });

  const hookAction = {
    kind: 'chat' as const,
    runOperationId: 'op-run',
    actionIndex: 1,
    runId: 'run-1',
    hookKey: 'project:pr:create',
    scope: { workspaceId: 'p', worktreeId: 'a' },
  };

  it('H1, H2b, H3a, CAN-9910: advertises its hostRequests revision and 5 of resume', () => {
    expect(daemon.module.schemaRevisions).toEqual({
      'core.initiatedWork.queue.enqueue': 4,
      'core.initiatedWork.queue.hostRequests':
        CORE_HOOK_QUEUE_HOOK_ENVIRONMENT_REVISION,
      'core.initiatedWork.queue.resume': 5,
      'core.initiatedWork.queue.markStarting': 2,
    });
    expect(
      CORE_HOOK_QUEUE_STREAM_DEFINITIONS[
        'core.initiatedWork.queue.hostRequests'
      ].version,
    ).toBe(9);
    expect(Object.keys(definitions().streams)).toEqual([
      'core.initiatedWork.queue.hostRequests',
    ]);
  });

  it('CAN-9912: tells only an app that serves hook starts about a run, and again when it comes back', () => {
    const run = {
      runOperationId: 'op-run',
      runId: 'run-1',
      hookKey: 'project:pr:create',
      triggerName: 'pr:create',
      target: 'project' as const,
      scope: { workspaceId: 'p', worktreeId: 'a' },
    };
    const heard = ({ items }: { items: Item[] }): Item[] =>
      items.filter(({ step }) => step === 'hookRunStarted');
    const { hookStarts } = daemon;
    const onAttached = jest.fn();
    hookStarts.onAttached(onAttached);
    const older = attach('run-1', 'owner-1', 4);
    expect([hookStarts.attached(), hookStarts.servesHookStarts()]).toEqual([
      true,
      false,
    ]);
    const ended = hookStarts.runStarted(run);
    expect(heard(older)).toEqual([]);
    const current = attach('run-2', 'owner-1', 4, () => true, true, true);
    expect(hookStarts.servesHookStarts()).toBe(true);
    expect(heard(current)).toEqual([{ step: 'hookRunStarted', ...run }]);
    ended();
    const back = attach('run-2', 'owner-1', 4, () => true, true, true);
    expect(heard(back)).toEqual([]);
    expect(onAttached).toHaveBeenCalledTimes(3);
    back.detach();
    expect([hookStarts.attached(), hookStarts.servesHookStarts()]).toEqual([
      false,
      false,
    ]);
  });

  it("asks an attached app for a hook's shell variables, and answers without them only when no app can give them", async () => {
    const scope = { workspaceId: 'p', worktreeId: 'a' };
    const { signal } = new AbortController();
    const ask = (): ReturnType<Daemon['hookVariables']> =>
      daemon.hookVariables(scope, signal);
    const app = (all: true | 'all' = true): ReturnType<typeof attach> =>
      attach('run-1', 'owner-1', 4, () => true, true, true, all);
    const unanswered = { payload: { kind: 'unavailable' } };
    const answer = async (
      { step }: ReturnType<typeof attach>,
      value: Record<string, unknown>,
    ): Promise<unknown> => {
      const { requestId, generation } = await step('hookVariables');
      return call('core.initiatedWork.queue.resume', {
        requestId,
        generation,
        answer: value,
      });
    };

    await expect(ask()).resolves.toBeUndefined();
    const older = attach('run-1', 'owner-1', 4, () => true, true, true);
    await expect(ask()).resolves.toBeUndefined();
    expect(older.items).toEqual([]);
    older.detach();

    const opening = ask();
    const current = app();
    const variables = { SSH_AUTH_SOCK: '/run/agent' };
    await expect(
      answer(current, { status: 'hookVariables', variables }),
    ).resolves.toEqual({ status: 'ack' });
    await expect(opening).resolves.toEqual({
      all: false,
      variables,
      leftOut: [],
    });

    const whole = app('all');
    const everything = {
      ...Object.fromEntries(
        Array.from({ length: 1_000 }, (_, index) => [`FOO_${index}`, 'x']),
      ),
      'ProgramFiles(x86)': 'C:\\Programs',
      LONG: 'x'.repeat(100_000),
    };
    const asked = ask();
    await expect(
      answer(whole, {
        status: 'hookVariables',
        variables: everything,
        leftOut: ['LONGER'],
      }),
    ).resolves.toEqual({ status: 'ack' });
    await expect(asked).resolves.toEqual({
      all: true,
      variables: everything,
      leftOut: ['LONGER'],
    });

    const failing = app();
    const failed = expect(ask()).rejects.toMatchObject(unanswered);
    await answer(failing, { status: 'invalidated', message: 'No shell.' });
    await failed;
    await expect(ask()).rejects.toMatchObject(unanswered);
    const left = expect(ask()).rejects.toMatchObject(unanswered);
    failing.detach();
    await left;
    await expect(ask()).resolves.toBeUndefined();
  });

  it('H1: asks only a revision-2 owner to launch a hook action and settles on its finished answer', async () => {
    const signal = new AbortController().signal;
    expect(daemon.hostActions.available()).toBe(false);
    await expect(
      daemon.hostActions.ask(hookAction, signal),
    ).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.hookQueue.ownerUnavailable' },
    });
    const older = attach('run-1');
    expect(daemon.hostActions.available()).toBe(false);
    await expect(
      daemon.hostActions.ask(hookAction, signal),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(older.items).toHaveLength(0);

    const current = attach('run-1', 'owner-1', 2);
    expect(daemon.hostActions.available()).toBe(true);
    const asked = daemon.hostActions.ask(hookAction, signal);
    await settle();
    const item = current.items[0] as Item & {
      requestId: string;
      generation: number;
    };
    expect(item).toMatchObject({ step: 'hookAction', ...hookAction });
    await expect(
      call('core.initiatedWork.queue.resume', {
        requestId: item.requestId,
        generation: item.generation,
        answer: { status: 'queued' },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    const finished = {
      status: 'finished',
      result: { success: true, exitCode: 0, timedOut: false, durationMs: 2 },
      lines: ['Started workflow "Ship".'],
    };
    await expect(
      call('core.initiatedWork.queue.resume', {
        requestId: item.requestId,
        generation: item.generation,
        answer: finished,
      }),
    ).resolves.toEqual({ status: 'ack' });
    await expect(asked).resolves.toEqual(finished);
  });

  it('H1: fails a pending hook action typed when its owner leaves or is replaced, and never redelivers it', async () => {
    const signal = new AbortController().signal;
    const first = attach('run-1', 'owner-1', 2);
    const dropped = daemon.hostActions.ask(hookAction, signal);
    first.detach();
    await expect(dropped).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.initiatedWork.hookQueue.ownerUnavailable',
      },
    });
    attach('run-1', 'owner-1', 2);
    const replaced = daemon.hostActions.ask(hookAction, signal);
    const next = attach('run-2', 'owner-2', 2);
    await expect(replaced).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.hookQueue.ownerUnavailable' },
    });
    await settle();
    expect(next.items.filter((item) => item.step === 'hookAction')).toEqual([]);
    const stop = new AbortController();
    const stopped = daemon.hostActions.ask(hookAction, stop.signal);
    await settle();
    const late = next.items.at(-1) as Item & {
      requestId: string;
      generation: number;
    };
    stop.abort();
    await expect(stopped).rejects.toThrow('Hook run cancelled.');
    await expect(
      call(
        'core.initiatedWork.queue.resume',
        {
          requestId: late.requestId,
          generation: late.generation,
          answer: { status: 'invalidated', message: 'late' },
        },
        'owner-2',
      ),
    ).resolves.toEqual({ status: 'stale' });
  });

  const terminalAction = { ...hookAction, kind: 'terminal' as const };
  type Asked = Item & { requestId: string; generation: number };
  const answer = (
    item: Asked,
    value: Record<string, unknown>,
    clientInstanceId = 'owner-1',
  ): Promise<Record<string, unknown>> =>
    call(
      'core.initiatedWork.queue.resume',
      {
        requestId: item.requestId,
        generation: item.generation,
        answer: value,
      },
      clientInstanceId,
    );
  const exited = {
    status: 'finished',
    result: {
      success: true,
      exitCode: 0,
      timedOut: false,
      durationMs: 5,
      output: 'a\r\nb\n',
    },
    lines: [],
  };

  it('H2 never sends a terminal hookAction below owner revision 3', async () => {
    const signal = new AbortController().signal;
    const terminalFrames = (items: Item[]): Item[] =>
      items.filter(
        (item) => item.step === 'hookAction' && item.kind === 'terminal',
      );
    expect(daemon.module.schemaRevisions).toEqual({
      'core.initiatedWork.queue.enqueue': 4,
      'core.initiatedWork.queue.hostRequests':
        CORE_HOOK_QUEUE_HOOK_ENVIRONMENT_REVISION,
      'core.initiatedWork.queue.resume': 5,
      'core.initiatedWork.queue.markStarting': 2,
    });
    expect(daemon.hostActions.available('terminal')).toBe(false);
    await expect(
      daemon.hostActions.ask(terminalAction, signal),
    ).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.hookQueue.ownerUnavailable' },
    });
    for (const revision of [undefined, 2] as const) {
      const older = attach('run-1', 'owner-1', revision);
      expect(daemon.hostActions.available('terminal')).toBe(false);
      await expect(
        daemon.hostActions.ask(terminalAction, signal),
      ).rejects.toMatchObject({
        payload: { code: 'core.initiatedWork.hookQueue.ownerUnavailable' },
      });
      await settle();
      expect(terminalFrames(older.items)).toEqual([]);
      older.detach();
    }
    const chatOwner = attach('run-1', 'owner-1', 2);
    expect(daemon.hostActions.available()).toBe(true);
    const chat = daemon.hostActions.ask(hookAction, signal);
    await settle();
    const chatAsk = chatOwner.items.at(-1) as Asked;
    expect(chatAsk).toMatchObject({ step: 'hookAction', kind: 'chat' });
    expect(chatAsk).not.toHaveProperty('cancel');
    for (const misfit of [
      { status: 'terminalOutput', sequence: 0, lines: ['x'] },
      { ...exited },
    ])
      await expect(answer(chatAsk, misfit)).rejects.toMatchObject({
        payload: { kind: 'invalid_argument' },
      });
    const plain = {
      ...exited,
      result: { success: true, exitCode: 0, timedOut: false, durationMs: 5 },
    };
    await expect(answer(chatAsk, plain)).resolves.toEqual({ status: 'ack' });
    await expect(chat).resolves.toEqual(plain);
    chatOwner.detach();

    const capable = attach('run-1', 'owner-1', 3);
    expect(daemon.hostActions.available('terminal')).toBe(true);
    const terminal = daemon.hostActions.ask(terminalAction, signal);
    await settle();
    expect(terminalFrames(capable.items)).toEqual([
      expect.objectContaining({ ...terminalAction, step: 'hookAction' }),
    ]);
    const asked = capable.items[0] as Asked;
    await expect(
      answer({ ...asked, generation: asked.generation - 1 }, exited),
    ).resolves.toEqual({ status: 'stale' });
    await expect(answer(asked, exited)).resolves.toEqual({ status: 'ack' });
    await expect(terminal).resolves.toEqual(exited);

    for (const revision of [1, 6, 2.5])
      expect(
        CoreHookQueueHostRequestsParamsSchema.safeParse({
          ownerRun: 'run-1',
          revision,
        }).success,
      ).toBe(false);
    const wire = { ...asked };
    for (const forged of [
      { kind: 'shell' },
      { command: 'rm -rf /' },
      { cwd: '/etc' },
      { path: '../x' },
      { cancel: false },
      { action: { type: 'shell', command: 'x' } },
    ])
      expect(
        CoreHookQueueHostRequestSchema.safeParse({ ...wire, ...forged })
          .success,
      ).toBe(false);
    const big = 'x'.repeat(262_145);
    for (const oversized of [
      { status: 'terminalOutput', sequence: 0, lines: Array(501).fill('') },
      { status: 'terminalOutput', sequence: 0, lines: [big, big] },
      { status: 'terminalOutput', sequence: -1, lines: ['x'] },
      { ...exited, result: { ...exited.result, output: big } },
    ])
      expect(CoreHookQueueHostAnswerSchema.safeParse(oversized).success).toBe(
        false,
      );
  });

  it('H2a: logs terminal output in order, acks a repeat once, refuses a gap and settles after the last write', async () => {
    const owner = attach('run-1', 'owner-1', 3);
    const logged: string[][] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const asked = daemon.hostActions.ask(
      terminalAction,
      new AbortController().signal,
      async (lines) => {
        if (logged.length === 1) await held;
        logged.push([...lines]);
      },
    );
    await settle();
    const item = owner.items[0] as Asked;
    const output = (
      sequence: number,
      lines: string[],
    ): Promise<Record<string, unknown>> =>
      answer(item, { status: 'terminalOutput', sequence, lines });
    await expect(output(0, ['one', ''])).resolves.toEqual({ status: 'ack' });
    await expect(output(0, ['one', ''])).resolves.toEqual({ status: 'ack' });
    expect(logged).toEqual([['one', '']]);
    await expect(output(2, ['gap'])).rejects.toMatchObject({
      payload: { kind: 'invalid_argument' },
    });
    const second = output(1, ['two']);
    const finished = answer(item, exited);
    let settled = false;
    void asked.then(() => {
      settled = true;
    });
    await settle();
    expect(settled).toBe(false);
    release();
    await expect(second).resolves.toEqual({ status: 'ack' });
    await expect(finished).resolves.toEqual({ status: 'ack' });
    await expect(asked).resolves.toEqual(exited);
    expect(logged).toEqual([['one', ''], ['two']]);
    await expect(output(2, ['late'])).resolves.toEqual({ status: 'stale' });
    const chat = daemon.hostActions.ask(
      hookAction,
      new AbortController().signal,
    );
    await settle();
    await expect(
      answer(owner.items.at(-1) as Asked, {
        status: 'terminalOutput',
        sequence: 0,
        lines: ['x'],
      }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    owner.detach();
    await expect(chat).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.hookQueue.ownerUnavailable' },
    });
  });

  it('H2a: a stop sends its owner one matching cancel and waits for the terminal to exit', async () => {
    const owner = attach('run-1', 'owner-1', 3);
    const stop = new AbortController();
    const asked = daemon.hostActions.ask(terminalAction, stop.signal);
    await settle();
    const item = owner.items[0] as Asked;
    stop.abort();
    stop.abort();
    await settle();
    expect(owner.items).toEqual([item, { ...item, cancel: true }]);
    let settled = false;
    void asked.then(() => {
      settled = true;
    });
    await settle();
    expect(settled).toBe(false);
    const closed = {
      status: 'finished',
      result: {
        success: false,
        exitCode: null,
        timedOut: false,
        durationMs: 9,
      },
      lines: [],
    };
    await expect(answer(item, closed)).resolves.toEqual({ status: 'ack' });
    await expect(asked).resolves.toEqual(closed);
    const early = new AbortController();
    early.abort();
    await expect(
      daemon.hostActions.ask(terminalAction, early.signal),
    ).rejects.toThrow('Hook run cancelled.');
    expect(owner.items).toHaveLength(2);
  });

  it('H2a: a terminal fails typed when its owner leaves, is replaced or cannot take its cancel, and is never asked again', async () => {
    const typed = {
      payload: {
        kind: 'unavailable',
        code: 'core.initiatedWork.hookQueue.ownerUnavailable',
      },
    };
    const first = attach('run-1', 'owner-1', 3);
    const dropped = daemon.hostActions.ask(
      terminalAction,
      new AbortController().signal,
    );
    first.detach();
    await expect(dropped).rejects.toMatchObject(typed);

    attach('run-1', 'owner-1', 3);
    const replaced = daemon.hostActions.ask(
      terminalAction,
      new AbortController().signal,
    );
    const next = attach('run-2', 'owner-2', 3);
    await expect(replaced).rejects.toMatchObject(typed);
    await settle();
    expect(next.items.filter((item) => item.step === 'hookAction')).toEqual([]);
    next.detach();

    let open = true;
    const busy = attach('run-2', 'owner-2', 3, () => open);
    const stop = new AbortController();
    const unsent = daemon.hostActions.ask(terminalAction, stop.signal);
    await settle();
    const item = busy.items[0] as Asked;
    open = false;
    stop.abort();
    await expect(unsent).rejects.toMatchObject(typed);
    open = true;
    await expect(answer(item, exited, 'owner-2')).resolves.toEqual({
      status: 'stale',
    });
    open = false;
    await expect(
      daemon.hostActions.ask(terminalAction, new AbortController().signal),
    ).rejects.toMatchObject(typed);
    open = true;
    const later = attach('run-3', 'owner-3', 3);
    await settle();
    expect(later.items.filter((entry) => entry.step === 'hookAction')).toEqual(
      [],
    );
  });

  it('H2a: a takeover stops the old owner terminal, and a lost or failed write never settles it as finished', async () => {
    const typed = {
      payload: { code: 'core.initiatedWork.hookQueue.ownerUnavailable' },
    };
    const old = attach('run-1', 'owner-1', 3);
    const taken = daemon.hostActions.ask(
      terminalAction,
      new AbortController().signal,
    );
    await settle();
    const first = old.items[0] as Asked;
    const current = attach('run-2', 'owner-2', 3);
    await expect(taken).rejects.toMatchObject(typed);
    expect(old.items).toEqual([first, { ...first, cancel: true }]);

    let fail: (error: Error) => void = () => undefined;
    const failing = daemon.hostActions.ask(
      terminalAction,
      new AbortController().signal,
      () =>
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        }),
    );
    await settle();
    const item = current.items.at(-1) as Asked;
    const output = { status: 'terminalOutput', sequence: 0, lines: ['x'] };
    const sent = answer(item, output, 'owner-2');
    const repeat = answer(item, output, 'owner-2');
    let early = false;
    void repeat.then(() => {
      early = true;
    });
    await settle();
    expect(early).toBe(false);
    fail(new Error('disk full'));
    await expect(failing).rejects.toThrow('disk full');
    await expect(sent).resolves.toEqual({ status: 'stale' });
    await expect(repeat).resolves.toEqual({ status: 'stale' });
    await expect(answer(item, exited, 'owner-2')).resolves.toEqual({
      status: 'stale',
    });

    let land: () => void = () => undefined;
    const draining = daemon.hostActions.ask(
      terminalAction,
      new AbortController().signal,
      () =>
        new Promise<void>((resolve) => {
          land = resolve;
        }),
    );
    await settle();
    const last = current.items.at(-1) as Asked;
    const pendingWrite = answer(last, output, 'owner-2');
    await settle();
    const finishing = answer(last, exited, 'owner-2');
    await settle();
    current.detach();
    land();
    await expect(draining).rejects.toMatchObject(typed);
    await expect(pendingWrite).resolves.toEqual({ status: 'stale' });
    await expect(finishing).resolves.toEqual({ status: 'stale' });
  });

  it('H3a: sends the planned action only to an owner opened at revision 4', async () => {
    const planned = {
      ...hookAction,
      definitionSource: 'repo-canopy' as const,
      action: { type: 'chat' as const, prompt: 'review', model: 'm' },
    };
    const older = attach('run-1', 'owner-1', 3);
    void daemon.hostActions
      .ask(planned, new AbortController().signal)
      .catch(() => undefined);
    await settle();
    expect(older.items[0]).toMatchObject({ step: 'hookAction', ...hookAction });
    expect(older.items[0]).not.toHaveProperty('action');
    expect(older.items[0]).not.toHaveProperty('definitionSource');
    const current = attach('run-1', 'owner-1', 4);
    void daemon.hostActions
      .ask(planned, new AbortController().signal)
      .catch(() => undefined);
    await settle();
    expect(current.items[current.items.length - 1]).toMatchObject({
      step: 'hookAction',
      ...planned,
    });
  });

  it('H3a: a terminal batch whose run-log write fails stops the terminal and fails the ask', async () => {
    const owner = attach('run-1', 'owner-1', 3);
    const asked = daemon.hostActions.ask(
      terminalAction,
      new AbortController().signal,
      () => Promise.reject(new Error('disk full')),
    );
    const failed = expect(asked).rejects.toThrow('disk full');
    await settle();
    const item = owner.items[0] as Asked;
    await expect(
      answer(item, { status: 'terminalOutput', sequence: 0, lines: ['x'] }),
    ).resolves.toEqual({ status: 'stale' });
    await failed;
    expect(owner.items).toEqual([item, { ...item, cancel: true }]);
  });

  describe('CAN-10760: the daemon runs queued workflows with no desktop app', () => {
    const FILE = 'queued-pipeline-1.json';
    let gone: boolean;
    let busy: boolean;
    let idle: () => void;
    let states: Set<string>;
    let starts: string[];
    let begin: (executionId: string) => Promise<DaemonHookPipelineStart>;
    let stopServing: (() => void) | undefined;
    const runner: DaemonHookPipelineRunner = {
      appGone: () => Promise.resolve(gone),
      busy: () => busy,
      onIdle: (listener) => {
        idle = listener;
        return (): void => undefined;
      },
      hasState: (executionId) => Promise.resolve(states.has(executionId)),
      start: ({ pipeline: { executionId } }) => {
        starts.push(executionId);
        return begin(executionId);
      },
    };
    const serve = (over: Partial<DaemonHookPipelineRunner> = {}): void => {
      stopServing = daemon.servePipelines({ ...runner, ...over });
    };
    const restart = async (
      over?: Partial<DaemonHookPipelineRunner>,
    ): Promise<void> => {
      stopServing?.();
      operations.close();
      boot();
      await operations.whenReconciled();
      serve(over);
    };
    const saved = (): Promise<string[]> =>
      readdir(join(dir, 'initiated-work', 'hook-queue'));
    const statusOf = async (id: string): Promise<string | undefined> =>
      (await operations.get(id))?.status;
    const completed = (id: string): Promise<void> =>
      until(async () => (await statusOf(id)) === 'completed');
    const markStarting = (id: string, client?: string): Promise<unknown> =>
      call(
        'core.initiatedWork.queue.markStarting',
        { kind: 'pipeline', operationId: id, queueId: 'queued-pipeline-1' },
        client,
      );

    beforeEach(() => {
      gone = true;
      busy = false;
      idle = (): void => undefined;
      states = new Set();
      starts = [];
      begin = (executionId): Promise<DaemonHookPipelineStart> => {
        states.add(executionId);
        return Promise.resolve({ status: 'started' });
      };
    });
    afterEach(() => {
      stopServing?.();
      stopServing = undefined;
    });

    it('starts a run queued before a daemon restart once and removes its saved details', async () => {
      attach('run-1');
      const id = await enqueuePipeline();
      await restart();
      await completed(id);
      expect(await operations.get(id)).toMatchObject({
        outcome: { kind: 'pipeline', executionId: 'exec-1', result: 'started' },
      });
      expect(starts).toEqual(['exec-1']);
      await until(async () => (await saved()).length === 0);
    });

    it.each(['while the daemon keeps running', 'before a daemon restart'])(
      'adopts a run its app left queued %s',
      async (when) => {
        await operations.runAsOwner('run-1');
        const owner = attach('run-1');
        const id = await enqueuePipeline();
        if (when === 'before a daemon restart') {
          await restart();
        } else {
          serve();
          await settle();
          expect(starts).toEqual([]);
          owner.detach();
        }
        await completed(id);
        expect(starts).toEqual(['exec-1']);
      },
    );

    it('leaves a run queued while its app process is still alive', async () => {
      gone = false;
      const owner = attach('run-1');
      const id = await enqueuePipeline();
      serve();
      owner.detach();
      await settle();
      expect(await statusOf(id)).toBe('queued');
      expect(starts).toEqual([]);
      attach('run-1');
      expect(await markStarting(id)).toEqual({ status: 'started' });
    });

    it.each<[string, () => Partial<DaemonHookPipelineRunner>, string]>([
      [
        'the daemon refuses it for now',
        (): Partial<DaemonHookPipelineRunner> => ({
          start: (): Promise<DaemonHookPipelineStart> =>
            Promise.resolve({ status: 'waiting', reason: 'Later.' }),
        }),
        'Later.',
      ],
      [
        'the start fails',
        (): Partial<DaemonHookPipelineRunner> => ({
          start: (): Promise<DaemonHookPipelineStart> =>
            Promise.reject(new Error('spawn failed')),
        }),
        "Couldn't start this workflow. Trying again.",
      ],
      [
        'the start fails and nothing can tell whether it began',
        (): Partial<DaemonHookPipelineRunner> => {
          let reads = 0;
          return {
            start: (): Promise<DaemonHookPipelineStart> =>
              Promise.reject(new Error('spawn failed')),
            hasState: (): Promise<boolean> =>
              reads++ % 2 === 0
                ? Promise.resolve(false)
                : Promise.reject(new Error('EIO')),
          };
        },
        "Couldn't start this workflow. Trying again.",
      ],
      [
        'the run state cannot be read',
        (): Partial<DaemonHookPipelineRunner> => ({
          hasState: (): Promise<boolean> => Promise.reject(new Error('EIO')),
        }),
        "Couldn't read whether this workflow already started. Trying again.",
      ],
      [
        'another workflow run is active',
        (): Partial<DaemonHookPipelineRunner> => ({
          busy: (): boolean => true,
        }),
        'Waiting for active workflow runs to finish.',
      ],
    ])(
      'keeps the run and its saved details with a reason when %s, then starts it',
      async (_name, over, reason) => {
        attach('run-1');
        const id = await enqueuePipeline();
        let blocked = true;
        const held = { ...runner, ...over() };
        const using = (): DaemonHookPipelineRunner => (blocked ? held : runner);
        await restart({
          start: (work, signal) => using().start(work, signal),
          hasState: (executionId) => using().hasState(executionId),
          busy: () => using().busy(),
        });
        await until(
          () => daemon.pipelineWaitReason('queued-pipeline-1') === reason,
        );
        expect(await operations.get(id)).toMatchObject({
          status: 'paused',
          error: null,
        });
        expect(await saved()).toEqual([FILE]);
        blocked = false;
        idle();
        await completed(id);
        expect(starts).toEqual(['exec-1']);
        expect(daemon.pipelineWaitReason('queued-pipeline-1')).toBeUndefined();
      },
    );

    it('says a run waits for the desktop app while an app process is alive but not connected', async () => {
      gone = false;
      attach('run-1');
      const id = await enqueuePipeline();
      await restart();
      await until(
        () =>
          daemon.pipelineWaitReason('queued-pipeline-1') ===
          'Waiting for the desktop app to start this workflow.',
      );
      expect(await statusOf(id)).toBe('paused');
      expect(starts).toEqual([]);
    });

    it('leaves the next run to an app that opens while the daemon starts the first', async () => {
      begin = (executionId): Promise<DaemonHookPipelineStart> => {
        gone = false;
        states.add(executionId);
        return Promise.resolve({ status: 'started' });
      };
      const owner = attach('run-1');
      const first = await enqueuePipeline();
      owner.detach();
      const second = await enqueueOther();
      let foundApp = false;
      serve({
        appGone: () => {
          if (!gone) foundApp = true;
          return Promise.resolve(gone);
        },
      });
      await completed(first);
      await until(() => foundApp);
      await settle();
      expect(await statusOf(second)).toBe('queued');
      expect(starts).toEqual(['exec-1']);
    });

    it('gives the next run to an app that attached during a start only once that run ends', async () => {
      let started = (): void => undefined;
      begin = (executionId): Promise<DaemonHookPipelineStart> =>
        new Promise((resolve) => {
          started = (): void => {
            states.add(executionId);
            busy = true;
            resolve({ status: 'started' });
          };
        });
      const owner = attach('run-1');
      const first = await enqueuePipeline();
      owner.detach();
      const second = await enqueueOther();
      await restart();
      await until(() => starts.length === 1);
      const next = attach('run-2', 'owner-2');
      await settle();
      started();
      await completed(first);
      await settle();
      expect(next.items.map((item) => item.step)).not.toContain('resume');
      busy = false;
      idle();
      expect(await next.step('resume')).toMatchObject({ operationId: second });
      expect(starts).toEqual(['exec-1']);
    });

    it('gives the next run to an app that attached just after a start only once that run ends', async () => {
      begin = (executionId): Promise<DaemonHookPipelineStart> => {
        states.add(executionId);
        busy = true;
        return Promise.resolve({ status: 'started' });
      };
      const owner = attach('run-1');
      const first = await enqueuePipeline();
      owner.detach();
      const second = await enqueueOther();
      await restart();
      await completed(first);
      const next = attach('run-2', 'owner-2');
      await settle();
      expect(next.items.map((item) => item.step)).not.toContain('resume');
      busy = false;
      idle();
      expect(await next.step('resume')).toMatchObject({ operationId: second });
      expect(starts).toEqual(['exec-1']);
    });

    it('lists the next run for an app that attached during a run, and lets it cancel that next run', async () => {
      const waiting = 'Waiting for active workflow runs to finish.';
      begin = (executionId): Promise<DaemonHookPipelineStart> => {
        states.add(executionId);
        busy = true;
        return Promise.resolve({ status: 'started' });
      };
      const owner = attach('run-1');
      const first = await enqueuePipeline();
      owner.detach();
      const second = await enqueueOther();
      await restart();
      await completed(first);
      await until(
        () => daemon.pipelineWaitReason('queued-pipeline-2') === waiting,
      );
      const next = attach('run-2', 'owner-2');
      await settle();
      expect(await statusOf(second)).toBe('paused');
      expect(daemon.pipelineWaitReason('queued-pipeline-2')).toBe(waiting);
      expect(next.items).toContainEqual(
        expect.objectContaining({ step: 'reserve', operationId: second }),
      );
      const cancelled = operations.cancelQueuedPipeline(
        second,
        'queued-pipeline-2',
      );
      const asked = await Promise.race([next.step('cancel'), cancelled]);
      expect(asked).toMatchObject({ step: 'cancel', operationId: second });
      const { requestId, generation } = asked as Item & {
        requestId: string;
        generation: number;
      };
      await call(
        'core.initiatedWork.queue.resume',
        { requestId, generation, answer: { status: 'cancelled' } },
        'owner-2',
      );
      expect(await cancelled).toBe(true);
      expect(await statusOf(second)).toBe('cancelled');
      await until(async () => (await saved()).length === 0);
      await until(
        () => daemon.pipelineWaitReason('queued-pipeline-2') === undefined,
      );
      busy = false;
      idle();
      await settle();
      expect(next.items.map((item) => item.step)).not.toContain('resume');
      expect(starts).toEqual(['exec-1']);
    });

    it('never gives an attached app a run whose state cannot be read, and gives it the next one', async () => {
      gone = false;
      const owner = attach('run-1');
      const id = await enqueuePipeline();
      owner.detach();
      const second = await enqueueOther();
      states.add('exec-1');
      let unread = true;
      await restart({
        hasState: (executionId) =>
          unread && executionId === 'exec-1'
            ? Promise.reject(new Error('EIO'))
            : runner.hasState(executionId),
      });
      const next = attach('run-2', 'owner-2');
      const steps = (): string[] =>
        next.items
          .filter((item) => item.operationId === id)
          .map((item) => item.step);
      expect(await next.step('resume')).toMatchObject({ operationId: second });
      await until(() => steps().at(-1) === 'release');
      expect(await statusOf(id)).toBe('paused');
      unread = false;
      await completed(id);
      expect(steps()).not.toContain('resume');
      expect(starts).toEqual([]);
    });

    it('forgets why a cancelled run waited when its state was still being read', async () => {
      begin = (executionId): Promise<DaemonHookPipelineStart> => {
        states.add(executionId);
        busy = true;
        return Promise.resolve({ status: 'started' });
      };
      const owner = attach('run-1');
      const first = await enqueuePipeline();
      owner.detach();
      const second = await enqueueOther();
      let answerRead: () => void = () => undefined;
      const read = new Promise<void>((resolve) => {
        answerRead = resolve;
      });
      let holding = false;
      let reading = 0;
      await restart({
        hasState: async (executionId) => {
          if (executionId === 'exec-2' && holding) {
            reading++;
            await read;
          }
          return runner.hasState(executionId);
        },
      });
      await completed(first);
      await until(
        () =>
          daemon.pipelineWaitReason('queued-pipeline-2') ===
          'Waiting for active workflow runs to finish.',
      );
      holding = true;
      const next = attach('run-2', 'owner-2');
      await until(() => reading > 0);
      const cancelled = operations.cancelQueuedPipeline(
        second,
        'queued-pipeline-2',
      );
      const { requestId, generation } = await next.step('cancel');
      await call(
        'core.initiatedWork.queue.resume',
        { requestId, generation, answer: { status: 'cancelled' } },
        'owner-2',
      );
      expect(await cancelled).toBe(true);
      answerRead();
      await settle();
      await until(
        () => daemon.pipelineWaitReason('queued-pipeline-2') === undefined,
      );
      expect(await statusOf(second)).toBe('cancelled');
      expect(starts).toEqual(['exec-1']);
    });

    it('stops listing a run it released because its state cannot be read', async () => {
      const unread =
        "Couldn't read whether this workflow already started. Trying again.";
      begin = (executionId): Promise<DaemonHookPipelineStart> => {
        states.add(executionId);
        busy = true;
        return Promise.resolve({ status: 'started' });
      };
      const owner = attach('run-1');
      const first = await enqueuePipeline();
      owner.detach();
      const second = await enqueueOther();
      await restart({
        hasState: (executionId) =>
          executionId === 'exec-1'
            ? runner.hasState(executionId)
            : Promise.reject(new Error('EIO')),
      });
      await completed(first);
      await until(
        () => daemon.pipelineWaitReason('queued-pipeline-2') === unread,
      );
      const next = attach('run-2', 'owner-2');
      await until(() =>
        next.items.some(
          (item) => item.step === 'release' && item.operationId === second,
        ),
      );
      expect(daemon.pipelineWaitReason('queued-pipeline-2')).toBeUndefined();
      expect(await statusOf(second)).toBe('paused');
      expect(starts).toEqual(['exec-1']);
    });

    it('reserves a run again before giving it to the app once its state can be read', async () => {
      gone = false;
      attach('run-1');
      const id = await enqueuePipeline();
      let unread = true;
      await restart({
        hasState: (executionId) =>
          unread
            ? Promise.reject(new Error('EIO'))
            : runner.hasState(executionId),
      });
      const next = attach('run-2', 'owner-2');
      await next.step('release');
      unread = false;
      expect(await next.step('resume')).toMatchObject({ operationId: id });
      expect(next.items.map((item) => item.step).slice(-3)).toEqual([
        'release',
        'reserve',
        'resume',
      ]);
      expect(starts).toEqual([]);
    });

    it('keeps the reservation of a run the app was already asked about when its state cannot be read', async () => {
      attach('run-1');
      const id = await enqueuePipeline();
      operations.close();
      boot();
      await operations.whenReconciled();
      const holder = attach('run-1');
      await holder.step('resume');
      let unread = true;
      let reads = 0;
      serve({
        hasState: (executionId) => {
          reads++;
          return unread
            ? Promise.reject(new Error('EIO'))
            : runner.hasState(executionId);
        },
      });
      holder.detach();
      await until(
        () =>
          daemon.pipelineWaitReason('queued-pipeline-1') ===
          "Couldn't read whether this workflow already started. Trying again.",
      );
      const before = reads;
      const next = attach('run-2', 'owner-2');
      const resume = (await next.step('resume')) as Item & {
        requestId: string;
        generation: number;
      };
      await until(() => reads > before);
      await settle();
      expect(next.items.map((item) => item.step)).not.toContain('release');
      await call(
        'core.initiatedWork.queue.resume',
        {
          requestId: resume.requestId,
          generation: resume.generation,
          answer: { status: 'queued' },
        },
        'owner-2',
      );
      unread = false;
      await next.step('released');
      expect(await markStarting(id, 'owner-2')).toEqual({ status: 'started' });
      expect(starts).toEqual([]);
    });

    it('ends a run whose hook is gone for good and removes its saved details', async () => {
      begin = (): Promise<DaemonHookPipelineStart> =>
        Promise.resolve({ status: 'invalidated', message: 'Hook removed.' });
      attach('run-1');
      const id = await enqueuePipeline();
      await restart();
      await until(async () => (await statusOf(id)) === 'failed');
      expect(await operations.get(id)).toMatchObject({
        error: {
          code: 'core.initiatedWork.hookQueue.invalidated',
          message: 'Hook removed.',
        },
      });
      await until(async () => (await saved()).length === 0);
    });

    it('never offers a run to an app that attaches while the daemon starts it', async () => {
      let started = (): void => undefined;
      begin = (executionId): Promise<DaemonHookPipelineStart> =>
        new Promise((resolve) => {
          started = (): void => {
            states.add(executionId);
            resolve({ status: 'started' });
          };
        });
      attach('run-1');
      const id = await enqueuePipeline();
      await restart();
      await until(() => starts.length === 1);
      await operations.runAsOwner('run-2');
      const next = attach('run-2', 'owner-2');
      await settle();
      await expect(
        operations.cancel(id, { reason: 'test', requestedBy: 'user' }),
      ).rejects.toThrow('This workflow already started; stop the run itself.');
      started();
      await completed(id);
      await settle();
      expect(next.items.map((item) => item.step)).not.toContain('resume');
      expect(next.items.map((item) => item.step).pop()).toBe('release');
      expect(starts).toEqual(['exec-1']);
    });

    it('stops listing a run as waiting once the daemon starts it, also for an app that attaches then', async () => {
      begin = (): Promise<DaemonHookPipelineStart> =>
        Promise.resolve({ status: 'waiting', reason: 'Later.' });
      attach('run-1');
      const id = await enqueuePipeline();
      await restart();
      await until(
        () => daemon.pipelineWaitReason('queued-pipeline-1') === 'Later.',
      );
      let started = (): void => undefined;
      begin = (executionId): Promise<DaemonHookPipelineStart> =>
        new Promise((resolve) => {
          started = (): void => {
            states.add(executionId);
            resolve({ status: 'started' });
          };
        });
      const before = starts.length;
      idle();
      await until(() => starts.length > before);
      attach('run-2', 'owner-2');
      expect(daemon.pipelineWaitReason('queued-pipeline-1')).toBeUndefined();
      started();
      await completed(id);
    });

    it('hands a run the daemon could not start to the app that attached meanwhile', async () => {
      let refuse = (): void => undefined;
      begin = (): Promise<DaemonHookPipelineStart> =>
        new Promise((resolve) => {
          refuse = (): void => resolve({ status: 'waiting', reason: 'Later.' });
        });
      attach('run-1');
      const id = await enqueuePipeline();
      await restart();
      await until(() => starts.length === 1);
      const next = attach('run-2', 'owner-2');
      refuse();
      const resume = (await next.step('resume')) as Item & {
        requestId: string;
        generation: number;
      };
      await call(
        'core.initiatedWork.queue.resume',
        {
          requestId: resume.requestId,
          generation: resume.generation,
          answer: { status: 'queued' },
        },
        'owner-2',
      );
      await next.step('released');
      expect(await markStarting(id, 'owner-2')).toEqual({ status: 'started' });
      expect(starts).toEqual(['exec-1']);
    });

    it('starts a run once when the app holding its question quits and a later app answers it', async () => {
      attach('run-1');
      const id = await enqueuePipeline();
      operations.close();
      boot();
      await operations.whenReconciled();
      const holder = attach('run-1');
      await holder.step('resume');
      serve();
      holder.detach();
      await completed(id);
      const next = attach('run-2', 'owner-2');
      const resume = (await next.step('resume')) as Item & {
        requestId: string;
        generation: number;
      };
      await call(
        'core.initiatedWork.queue.resume',
        {
          requestId: resume.requestId,
          generation: resume.generation,
          answer: { status: 'queued' },
        },
        'owner-2',
      );
      expect(await markStarting(id, 'owner-2')).toEqual({ status: 'ended' });
      expect(starts).toEqual(['exec-1']);
    });

    it('records a run that began just before the daemon died instead of starting it again', async () => {
      begin = (executionId): Promise<DaemonHookPipelineStart> => {
        states.add(executionId);
        return new Promise(() => undefined);
      };
      attach('run-1');
      const id = await enqueuePipeline();
      await restart();
      await until(() => starts.length === 1);
      await restart();
      await completed(id);
      expect(starts).toEqual(['exec-1']);
    });

    it.each([
      ['has run state', true, []],
      ['has none, so nothing ran', false, ['exec-1']],
    ] as const)(
      'settles a run its app was starting when both ended and it %s',
      async (_name, began, expected) => {
        attach('run-1');
        const id = await enqueuePipeline();
        await markStarting(id);
        if (began) states.add('exec-1');
        await restart();
        await completed(id);
        expect(starts).toEqual(expected);
      },
    );

    it('cancels a waiting run for good and refuses to cancel one that is starting', async () => {
      busy = true;
      attach('run-1');
      const id = await enqueuePipeline();
      await restart();
      await until(
        () => daemon.pipelineWaitReason('queued-pipeline-1') !== undefined,
      );
      await operations.cancel(id, { reason: 'test', requestedBy: 'user' });
      expect(await statusOf(id)).toBe('cancelled');
      await until(async () => (await saved()).length === 0);
      busy = false;
      idle();
      await settle();
      expect(starts).toEqual([]);

      let started = (): void => undefined;
      begin = (): Promise<DaemonHookPipelineStart> =>
        new Promise((resolve) => {
          started = (): void => resolve({ status: 'started' });
        });
      const other = await enqueueOther();
      await until(() => starts.length === 1);
      await expect(
        operations.cancel(other, { reason: 'test', requestedBy: 'user' }),
      ).rejects.toThrow('This workflow already started; stop the run itself.');
      started();
      await completed(other);
    });

    async function enqueueOther(): Promise<string> {
      const payload = toPortableHookQueuePayload(
        'pipeline',
        { ...pipeline(checkout()), executionId: 'exec-2' },
        checkout(),
      );
      const owner = attach('run-other', 'owner-other');
      const { admission } = await call(
        'core.initiatedWork.queue.enqueue',
        {
          kind: 'pipeline',
          queueId: 'queued-pipeline-2',
          runOperationId: runId,
          actionIndex: 1,
          scope: { workspaceId: 'p', worktreeId: 'a', executionId: 'exec-2' },
          payload,
        },
        'owner-other',
      );
      owner.detach();
      return (admission as { operationId: string }).operationId;
    }
  });

  describe('CAN-9913 H2b: terminal owner loss', () => {
    it('H2b: an owner that leaves fails its terminal only after the write under way lands', async () => {
      const owner = attach('run-1', 'owner-1', 3);
      let land: () => void = () => undefined;
      const order: string[] = [];
      const asked = daemon.hostActions.ask(
        terminalAction,
        new AbortController().signal,
        () =>
          new Promise<void>((resolve) => {
            land = (): void => {
              order.push('written');
              resolve();
            };
          }),
      );
      asked.catch(() => order.push('failed'));
      await settle();
      const item = owner.items[0] as Asked;
      const write = answer(item, {
        status: 'terminalOutput',
        sequence: 0,
        lines: ['last'],
      });
      await settle();
      owner.detach();
      await settle();
      expect(order).toEqual([]);
      land();
      await expect(asked).rejects.toMatchObject({
        payload: { code: 'core.initiatedWork.hookQueue.ownerUnavailable' },
      });
      expect(order).toEqual(['written', 'failed']);
      await expect(write).resolves.toEqual({ status: 'stale' });
    });
  });

  it('H1b: records a manual run operation a hook chat can be claimed under, and ends it', async () => {
    attach('run-1');
    const openRun = daemon.hostActions.openRun;
    if (!openRun) throw new Error('The daemon records no manual runs.');
    const run = await openRun({
      origin: { kind: 'hook', sourceId: 'project:pr:create' },
      owner: { kind: 'system', id: 'local-desktop' },
      scope: { workspaceId: 'p', worktreeId: 'a' },
    });
    expect(await operations.get(run.operationId)).toMatchObject({
      kind: CORE_INITIATED_WORK_RUN_KIND,
      status: 'running',
      owner: { kind: 'system', id: 'local-desktop' },
    });
    await expect(
      call('core.initiatedWork.chatClaim.claim', {
        runOperationId: run.operationId,
        chatId: 'chat-1',
        userMessageId: 'msg-1',
        scope: { workspaceId: 'p', worktreeId: 'a' },
      }),
    ).resolves.toMatchObject({ claim: { status: 'claimed' } });
    const record = {
      disposition: 'ran' as const,
      gates: [],
      artifacts: [{ kind: 'runLog' as const, id: 'run-1' }],
      result: { status: 'succeeded' as const, exitCode: 0, durationMs: 4 },
    };
    await run.finish(record);
    expect(await operations.get(run.operationId)).toMatchObject({
      status: 'completed',
      outcome: record,
    });
    const stopped = await openRun({
      origin: { kind: 'hook', sourceId: 'project:pr:create' },
      owner: { kind: 'system', id: 'local-desktop' },
      scope: { workspaceId: 'p', worktreeId: 'a' },
    });
    await stopped.finish(null);
    expect(await operations.get(stopped.operationId)).toMatchObject({
      status: 'cancelled',
    });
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

describe('daemon hookRun.start firing (CAN-9909 H1)', () => {
  interface FakeScriptRequest {
    readonly script: string;
    readonly env: Record<string, string>;
    readonly signal?: AbortSignal;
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
  const localHooks: { current?: Record<string, unknown[]> } = {};
  const spawned: Array<{ script: string; env: Record<string, string> }> = [];
  const outcomes: Array<Partial<FakeScriptOutcome>> = [];
  const endings: Array<Promise<void>> = [];

  let createDaemonHookRunsService: typeof DaemonHookRunsModule.createDaemonHookRunsService;

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../daemon-hook-sources', (): Record<string, unknown> => ({
        ...jest.requireActual<Record<string, unknown>>(
          '../daemon-hook-sources',
        ),
        createDaemonHookSourceHost: (): {
          readLayers: () => Promise<Record<string, unknown>>;
        } => ({
          readLayers: (): Promise<Record<string, unknown>> =>
            Promise.resolve({
              layers: {
                scope: 'project',
                sourceHooks: sourceHooks.current,
                localHooks: localHooks.current,
              },
              bindLocalHooks: () =>
                Promise.resolve({ hooks: localHooks.current }),
            }),
        }),
      }));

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

      jest.doMock('../../script/execution', (): Record<string, unknown> => ({
        ...jest.requireActual<Record<string, unknown>>(
          '../../script/execution',
        ),
        runScriptProcess: async (
          _host: unknown,
          _registry: unknown,
          request: FakeScriptRequest,
        ): Promise<FakeScriptOutcome> => {
          spawned.push({ script: request.script, env: request.env });
          request.onChunk(['ran']);
          const outcome = {
            success: true,
            exitCode: 0,
            output: 'ran',
            timedOut: false,
            durationMs: 5,
            ...outcomes.shift(),
          };
          const ending = endings.shift();
          if (ending)
            await Promise.race([
              ending,
              new Promise((resolve) =>
                request.signal?.addEventListener('abort', resolve),
              ),
            ]);
          return outcome;
        },
      }));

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

  const services: DaemonHookRunsService[] = [];
  function service(hostActions?: DaemonHookHostActions): DaemonHookRunsService {
    const built = createDaemonHookRunsService({
      ...(hostActions && { hostActions }),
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
    services.push(built);
    return built;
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
    outcomes.length = 0;
    endings.length = 0;
    localHooks.current = undefined;
    sourceHooks.current = {
      'pr:create': [{ type: 'command', command: 'echo pr' }],
      'worktree:precommit-failure': [{ type: 'command', command: 'echo fix' }],
    };
  });

  afterEach(async () => {
    const root = dataRoot;
    const drained = await Promise.allSettled(
      services
        .splice(0)
        .map((built) => built.list({ workspaceId, worktreeId })),
    );
    await rm(root, { recursive: true, force: true });
    const failed = drained.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  });

  it('advertises the firing revision on hookRun.start', () => {
    expect(CORE_HOOK_RUN_FIRING_REVISION).toBe(2);
    expect(CORE_HOOK_RUN_MANUAL_FIRING_REVISION).toBe(3);
    expect(CORE_HOOK_RUN_GATE_OUTCOME_REVISION).toBe(4);
    expect(CORE_HOOK_RUN_SCHEMA_REVISIONS).toEqual({
      'core.initiatedWork.hookRun.start': 4,
    });
    expect(
      CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS['core.initiatedWork.hookRun.start']
        .version,
    ).toBe(3);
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

  function owner(
    answers: Array<CoreHookQueueHostAnswer | Error> = [],
    available = true,
  ): DaemonHookHostActions & { asked: DaemonHookActionRequest[] } {
    const asked: DaemonHookActionRequest[] = [];
    return {
      asked,
      available: () => available,
      ask: (request) => {
        asked.push(request);
        const answer = answers.shift() ?? {
          status: 'finished',
          result: {
            success: true,
            exitCode: 0,
            timedOut: false,
            durationMs: 3,
          },
          lines: [`launched ${request.kind}`],
        };
        return answer instanceof Error
          ? Promise.reject(answer)
          : Promise.resolve(answer);
      },
    };
  }
  const firing = (operationId: string): CoreHookRunStartParams['firing'] => ({
    invocation: 'automatic',
    operationId,
    pullRequest: true,
  });
  async function runLog(runId: string): Promise<string> {
    return readFile(
      join(worktreeDataDir(), 'hook-invocations', runId, 'output.log'),
      'utf8',
    ).catch(() => '');
  }

  it('G4: runs a mixed firing, asking the owner to launch its chat after the command', async () => {
    sourceHooks.current = {
      'pr:create': [
        { type: 'command', command: 'echo a' },
        { type: 'chat', prompt: 'review' },
      ],
    };
    await seedPrSnapshot();
    const host = owner();
    const result = await service(host).start(
      startParams('pr:create', 'run-mixed', firing('op-mixed')),
      context,
    );
    expect(result.result).toMatchObject({ success: true, exitCode: 0 });
    expect(spawned.map(({ script }) => script)).toEqual(['echo a']);
    expect(host.asked).toEqual([
      {
        kind: 'chat',
        definitionSource: 'repo-canopy',
        runOperationId: 'op-mixed',
        actionIndex: 1,
        runId: 'run-mixed',
        hookKey: 'project:pr:create',
        scope: { workspaceId, worktreeId },
        action: { type: 'chat', prompt: 'review' },
      },
    ]);
    const meta = await runMeta('run-mixed');
    expect(meta).toMatchObject({ operationId: 'op-mixed', status: 'success' });
  });

  it('H3a: plans the action main resolves, local overlays applied', async () => {
    const SELECTIONS = { collectionIds: ['c'], skillRefs: [], pluginRefs: [] };
    sourceHooks.current = {
      'pr:create': [
        { type: 'command', command: 'echo a' },
        { type: 'chat', prompt: 'review' },
      ],
    };
    localHooks.current = {
      'pr:create': [
        {
          type: 'chat',
          prompt: 'review',
          pluginSelections: SELECTIONS,
          localPluginSelectionOverlay: true,
          localPluginSelectionOverlayKey: 'chat:review',
        },
        {
          type: 'chat',
          prompt: 'review',
          executionContext: 'personal',
          localExecutionContextOverlay: true,
        },
      ],
    };
    await seedPrSnapshot();
    const host = owner();
    const result = await service(host).start(
      startParams('pr:create', 'run-overlay', firing('op-overlay')),
      context,
    );
    expect(result.result).toMatchObject({ success: true, exitCode: 0 });
    expect(spawned.map(({ script }) => script)).toEqual(['echo a']);
    expect(
      host.asked.map(({ actionIndex, action }) => [actionIndex, action]),
    ).toEqual([
      [
        1,
        {
          type: 'chat',
          prompt: 'review',
          pluginSelections: SELECTIONS,
          executionContext: 'personal',
        },
      ],
    ]);
  });

  it('H3a: a chat too large to carry whole keeps its gate and goes with its digest', async () => {
    const big = {
      type: 'chat',
      prompt: 'x'.repeat(40_000),
      'if-command': 'true',
    };
    sourceHooks.current = { 'pr:create': [big] };
    await seedPrSnapshot();
    const host = owner();
    const result = await service(host).start(
      startParams('pr:create', 'run-big', firing('op-big')),
      context,
    );
    expect(result.result).toMatchObject({ success: true });
    expect(spawned.map(({ script }) => script)).toEqual(['true']);
    expect(host.asked).toHaveLength(1);
    expect(host.asked[0]?.action).toEqual({
      type: 'chat',
      'if-command': 'true',
    });
    expect(host.asked[0]?.actionDigest).toBe(planHookAction(big).actionDigest);
    expect(host.asked[0]?.actionDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('H3a: an if-command too large for the wire still gates the chat (fails closed)', async () => {
    const gate = `exit 2 # ${'x'.repeat(40_000)}`;
    const big = { type: 'chat', prompt: 'review', 'if-command': gate };
    expect(planHookAction(big).action).not.toHaveProperty('if-command');
    sourceHooks.current = { 'pr:create': [big] };
    await seedPrSnapshot();
    outcomes.push({ success: false, exitCode: 2, output: '' });
    const host = owner();
    const stopped = await service(host).start(
      startParams('pr:create', 'run-big-stop', firing('op-big-stop')),
      context,
    );
    expect(spawned.map(({ script }) => script)).toEqual([gate]);
    expect(host.asked).toHaveLength(0);
    expect(stopped.result).toMatchObject({ stopped: true, exitCode: 2 });
    outcomes.push({ success: false, exitCode: 1, output: '' });
    const failed = await service(host).start(
      startParams('pr:create', 'run-big-fail', firing('op-big-fail')),
      context,
    );
    expect(host.asked).toHaveLength(0);
    expect(failed.result).toMatchObject({ success: false, exitCode: 1 });
  });

  it('G4b: launches a workflow action through the owner and logs its lines', async () => {
    sourceHooks.current = {
      'pr:create': [{ type: 'pipeline', source: 'project', id: 'ship' }],
    };
    await seedPrSnapshot();
    const host = owner([
      {
        status: 'finished',
        result: { success: true, exitCode: 0, timedOut: false, durationMs: 4 },
        lines: ['Started workflow "Ship".'],
      },
    ]);
    const result = await service(host).start(
      startParams('pr:create', 'run-pipe', firing('op-pipe')),
      context,
    );
    expect(result.result.success).toBe(true);
    expect(spawned).toHaveLength(0);
    expect(host.asked.map(({ kind }) => kind)).toEqual(['pipeline']);
    const log = await runLog('run-pipe');
    expect(log).toContain('Workflow action (project/ship)');
    expect(log).toContain('Started workflow "Ship".');
  });

  it('G4c: runs the chat if-command gate on the daemon; exit 2 stops the hook before any ask', async () => {
    sourceHooks.current = {
      'pr:create': [
        { type: 'chat', prompt: 'review', 'if-command': 'exit 2' },
        { type: 'command', command: 'echo never' },
      ],
    };
    await seedPrSnapshot();
    outcomes.push({ success: false, exitCode: 2, output: '' });
    const host = owner();
    const result = await service(host).start(
      startParams('pr:create', 'run-gate', firing('op-gate')),
      context,
    );
    expect(spawned.map(({ script }) => script)).toEqual(['exit 2']);
    expect(host.asked).toHaveLength(0);
    expect(result.result).toMatchObject({
      success: false,
      stopped: true,
      exitCode: 2,
    });
    expect(await runMeta('run-gate')).toMatchObject({
      stoppedBy: 'commandGate',
    });
  });

  it('H3a: returns the command gate that ended an automatic run only when asked for it', async () => {
    await seedPrSnapshot();
    const gated = (gate: string): void => {
      sourceHooks.current = {
        'pr:create': [
          { type: 'command', command: 'echo a' },
          { type: 'chat', prompt: 'review', 'if-command': gate },
        ],
      };
    };
    const start = (
      runId: string,
      gateOutcome?: true,
    ): Promise<CoreHookRunStartResult> =>
      service(owner()).start(
        CoreHookRunStartParamsSchema.parse({
          ...startParams('pr:create', runId, firing(`op-${runId}`)),
          ...(gateOutcome && { gateOutcome }),
        }),
        context,
      );
    gated('exit 2');
    outcomes.push({}, { success: false, exitCode: 2, output: 'no review' });
    expect(await start('run-g1', true)).toMatchObject({
      gate: { actionIndex: 1, decision: 'skipped', message: 'no review' },
    });
    outcomes.push({}, { success: false, exitCode: 2, output: '' });
    expect(await start('run-g2')).not.toHaveProperty('gate');
    gated('exit 1');
    outcomes.push({}, { success: false, exitCode: 1, output: '' });
    expect((await start('run-g3', true)).gate).toEqual({
      actionIndex: 1,
      decision: 'failed',
      message: 'Chat if-command failed with exit code 1.',
    });
    gated('true');
    expect(await start('run-g4', true)).not.toHaveProperty('gate');
  });

  it('G4d: an owner that leaves mid-run fails the action typed and starts nothing after it', async () => {
    sourceHooks.current = {
      'pr:create': [
        { type: 'chat', prompt: 'review' },
        { type: 'command', command: 'echo after' },
      ],
    };
    await seedPrSnapshot();
    const { CanopyOperationError } = await import('../../../runtime/errors');
    const left = new CanopyOperationError({
      kind: 'unavailable',
      code: 'core.initiatedWork.hookQueue.ownerUnavailable',
      message: 'The desktop is not attached to the hook queue.',
      retry: { kind: 'same_request', delayMs: 1_000 },
    });
    const result = await service(owner([left])).start(
      startParams('pr:create', 'run-left', firing('op-left')),
      context,
    );
    expect(result.result).toMatchObject({
      success: false,
      stopped: false,
      output: 'The desktop is not attached to the hook queue.',
    });
    expect(spawned).toHaveLength(0);
    expect(await runMeta('run-left')).toMatchObject({ status: 'failed' });
  });

  it('G4e: an invalidated answer fails the action with its message', async () => {
    sourceHooks.current = { 'pr:create': [{ type: 'chat', prompt: 'review' }] };
    await seedPrSnapshot();
    const result = await service(
      owner([{ status: 'invalidated', message: 'Not running here.' }]),
    ).start(startParams('pr:create', 'run-inv', firing('op-inv')), context);
    expect(result.result).toMatchObject({
      success: false,
      output: 'Not running here.',
    });
  });

  it('G4f: keeps refusing hostActionRequired before any log or spawn without a launching owner, for a manual run, and for an interactive terminal (R5)', async () => {
    await seedPrSnapshot();
    const cases: Array<{
      hooks: unknown[];
      host?: DaemonHookHostActions;
      firing?: CoreHookRunStartParams['firing'];
    }> = [
      {
        hooks: [{ type: 'chat', prompt: 'review' }],
        host: owner([], false),
        firing: firing('op-r5'),
      },
      { hooks: [{ type: 'chat', prompt: 'review' }], firing: firing('op-r5') },
      {
        hooks: [{ type: 'pipeline', source: 'project', id: 'ship' }],
        host: owner(),
      },
      {
        hooks: [
          { type: 'command', command: 'echo a' },
          { type: 'command', command: 'vim', interactive: true },
        ],
        host: { ...owner(), available: (kind) => kind !== 'terminal' },
        firing: firing('op-tty'),
      },
    ];
    for (const [index, entry] of cases.entries()) {
      sourceHooks.current = { 'pr:create': entry.hooks };
      await expect(
        service(entry.host).start(
          startParams('pr:create', `run-r5-${index}`, entry.firing),
          context,
        ),
      ).rejects.toMatchObject({
        payload: { code: 'core.initiatedWork.hookRun.hostActionRequired' },
      });
      expect(await runLog(`run-r5-${index}`)).toBe('');
    }
    expect(spawned).toHaveLength(0);
  });

  function manualOwner(
    answers: Array<CoreHookQueueHostAnswer | Error> = [],
  ): DaemonHookHostActions & {
    asked: DaemonHookActionRequest[];
    opened: unknown[];
    finished: unknown[];
  } {
    const opened: unknown[] = [];
    const finished: unknown[] = [];
    return {
      ...owner(answers),
      opened,
      finished,
      openRun: (run): Promise<DaemonHookManualRun> => {
        opened.push(run);
        return Promise.resolve({
          operationId: 'op-manual',
          finish: (record) => {
            finished.push(record);
            return Promise.resolve();
          },
        });
      },
    };
  }
  const manualFiring = (
    projectOwner:
      | { kind: 'personal' }
      | { kind: 'organization'; organizationId: string } = {
      kind: 'personal',
    },
  ): CoreHookRunStartParams['firing'] => ({
    invocation: 'manual',
    projectOwner,
  });

  it('H1b: a manual chat run records its run operation and asks the owner to launch the chat under it', async () => {
    sourceHooks.current = {
      'pr:create': [
        { type: 'command', command: 'echo a' },
        { type: 'chat', prompt: 'review' },
      ],
    };
    await seedPrSnapshot();
    const host = manualOwner();
    const result = await service(host).start(
      startParams('pr:create', 'run-mchat', manualFiring()),
      context,
    );
    expect(result.result).toMatchObject({ success: true, exitCode: 0 });
    expect(spawned.map(({ script }) => script)).toEqual(['echo a']);
    expect(host.opened).toEqual([
      {
        origin: {
          kind: 'hook',
          sourceId: 'project:pr:create',
          context: {
            triggerName: 'pr:create',
            target: 'project',
            invocation: 'manual',
            pause: 'bypass',
            projectOwner: { kind: 'personal' },
          },
        },
        owner: { kind: 'system', id: 'local-desktop' },
        scope: { workspaceId, worktreeId },
      },
    ]);
    expect(host.asked).toEqual([
      {
        kind: 'chat',
        definitionSource: 'repo-canopy',
        runOperationId: 'op-manual',
        actionIndex: 1,
        runId: 'run-mchat',
        hookKey: 'project:pr:create',
        scope: { workspaceId, worktreeId },
        action: { type: 'chat', prompt: 'review' },
      },
    ]);
    expect(await runMeta('run-mchat')).toMatchObject({
      invocation: 'manual',
      operationId: 'op-manual',
      status: 'success',
    });
    expect(host.finished).toEqual([
      {
        disposition: 'ran',
        gates: [],
        artifacts: [{ kind: 'runLog', id: 'run-mchat' }],
        result: { status: 'succeeded', exitCode: 0, durationMs: 3 },
      },
    ]);
  });

  it('H3a: a manual run records its command gates on its run operation', async () => {
    sourceHooks.current = {
      'pr:create': [
        { type: 'chat', prompt: 'review', 'if-command': 'true' },
        { type: 'chat', prompt: 'again', 'if-command': 'exit 2' },
      ],
    };
    await seedPrSnapshot();
    outcomes.push({}, { success: false, exitCode: 2, output: '' });
    const host = manualOwner();
    await service(host).start(
      startParams('pr:create', 'run-mgate', manualFiring()),
      context,
    );
    const decidedAt: unknown = expect.any(String);
    expect(host.finished).toEqual([
      expect.objectContaining({
        disposition: 'skipped',
        gates: [
          {
            gate: 'commandGate',
            decision: 'passed',
            actionIndex: 0,
            decidedAt,
          },
          {
            gate: 'commandGate',
            decision: 'skipped',
            actionIndex: 1,
            decidedAt,
            message:
              'Chat if-command exited with code 2 and intentionally stopped the hook.',
          },
        ],
      }),
    ]);
  });

  it('H1b: a manual workflow run asks the owner under an organization-owned run operation', async () => {
    sourceHooks.current = {
      'pr:create': [{ type: 'pipeline', source: 'project', id: 'ship' }],
    };
    await seedPrSnapshot();
    const host = manualOwner();
    const result = await service(host).start(
      startParams(
        'pr:create',
        'run-mpipe',
        manualFiring({ kind: 'organization', organizationId: 'org-1' }),
      ),
      context,
    );
    expect(result.result.success).toBe(true);
    expect(spawned).toHaveLength(0);
    expect(host.opened).toMatchObject([
      { owner: { kind: 'organization', id: 'org-1' } },
    ]);
    expect(host.asked).toMatchObject([
      { kind: 'pipeline', runOperationId: 'op-manual', actionIndex: 0 },
    ]);
  });

  it('H1b: an owner that leaves mid-run fails a manual run typed, runs nothing in its place and ends its operation failed', async () => {
    sourceHooks.current = {
      'pr:create': [
        { type: 'chat', prompt: 'review' },
        { type: 'command', command: 'echo after' },
      ],
    };
    await seedPrSnapshot();
    const { CanopyOperationError } = await import('../../../runtime/errors');
    const host = manualOwner([
      new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.initiatedWork.hookQueue.ownerUnavailable',
        message: 'The desktop is not attached to the hook queue.',
        retry: { kind: 'same_request', delayMs: 1_000 },
      }),
    ]);
    const result = await service(host).start(
      startParams('pr:create', 'run-mleft', manualFiring()),
      context,
    );
    expect(result.result).toMatchObject({
      success: false,
      stopped: false,
      output: 'The desktop is not attached to the hook queue.',
    });
    expect(spawned).toHaveLength(0);
    expect(await runMeta('run-mleft')).toMatchObject({ status: 'failed' });
    expect(host.finished).toMatchObject([
      { disposition: 'ran', result: { status: 'failed', exitCode: 1 } },
    ]);
  });

  it('H1b: keeps refusing a manual chat hostActionRequired, with no operation, where the daemon cannot record or launch it (R5), and keeps command-only manual runs operation-free', async () => {
    await seedPrSnapshot();
    const chat = [{ type: 'chat', prompt: 'review' }];
    const noOpenRun = owner();
    const away = { ...manualOwner(), available: (): boolean => false };
    const tty = {
      ...manualOwner(),
      available: (kind?: string): boolean => kind !== 'terminal',
    };
    for (const [index, [hooks, host]] of (
      [
        [chat, noOpenRun],
        [chat, away],
        [[{ type: 'command', command: 'vim', interactive: true }], tty],
      ] as const
    ).entries()) {
      sourceHooks.current = { 'pr:create': [...hooks] };
      await expect(
        service(host).start(
          startParams('pr:create', `run-mr5-${index}`, manualFiring()),
          context,
        ),
      ).rejects.toMatchObject({
        payload: { code: 'core.initiatedWork.hookRun.hostActionRequired' },
      });
    }
    expect(spawned).toHaveLength(0);
    expect([...away.opened, ...tty.opened]).toEqual([]);

    sourceHooks.current = {
      'pr:create': [{ type: 'command', command: 'echo c' }],
    };
    const commands = manualOwner();
    await service(commands).start(
      startParams('pr:create', 'run-mcmd', manualFiring()),
      context,
    );
    expect(commands.opened).toEqual([]);
    expect(await runMeta('run-mcmd')).toMatchObject({ invocation: 'manual' });
    expect((await runMeta('run-mcmd')).operationId).toBeUndefined();
  });

  it('H1b: the manual firing schema needs the saved owner and takes no operation', () => {
    const parse = (firing: unknown): boolean =>
      CoreHookRunStartParamsSchema.safeParse({
        target: { kind: 'project', workspaceId, worktreeId },
        triggerName: 'pr:create',
        firing,
        _meta: { idempotencyKey: 'k' },
      }).success;
    expect(parse(manualFiring())).toBe(true);
    expect(parse({ invocation: 'manual' })).toBe(false);
    expect(
      parse({
        invocation: 'manual',
        projectOwner: { kind: 'personal' },
        operationId: 'x',
      }),
    ).toBe(false);
  });

  describe('CAN-9913 H2b: interactive terminal actions run on the owner', () => {
    interface TerminalAsk {
      readonly request: DaemonHookActionRequest;
      readonly signal: AbortSignal;
      readonly output: (lines: string[]) => Promise<void>;
      readonly finish: (answer: CoreHookQueueHostAnswer | Error) => void;
    }
    function terminalOwner<T extends ReturnType<typeof owner>>(
      base: T,
    ): T & { terminals: TerminalAsk[] } {
      const terminals: TerminalAsk[] = [];
      return {
        ...base,
        terminals,
        ask: (request, signal, onOutput) => {
          if (request.kind !== 'terminal') return base.ask(request, signal);
          base.asked.push(request);
          return new Promise((resolve, reject) => {
            terminals.push({
              request,
              signal,
              output: (lines) => onOutput?.(lines) ?? Promise.resolve(),
              finish: (answer) =>
                answer instanceof Error ? reject(answer) : resolve(answer),
            });
          });
        },
      };
    }
    const exit = (
      exitCode: number | null,
      success = exitCode === 0,
    ): CoreHookQueueHostAnswer => ({
      status: 'finished',
      result: {
        success,
        exitCode,
        timedOut: false,
        durationMs: 7,
        output: 'raw',
      },
      lines: [],
    });
    const waitFor = async (check: () => boolean): Promise<void> => {
      for (let index = 0; index < 400 && !check(); index++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(check()).toBe(true);
    };
    const tty = { type: 'command', command: 'vim', interactive: true };

    it('H2b: plain -> terminal -> workflow asks the owner once for the terminal, logs its lines in order and completes after exit, manual and automatic', async () => {
      await seedPrSnapshot();
      for (const manual of [false, true]) {
        sourceHooks.current = {
          'pr:create': [
            { type: 'command', command: 'echo a' },
            tty,
            { type: 'pipeline', source: 'project', id: 'ship' },
          ],
        };
        spawned.length = 0;
        const manualHost = manual ? manualOwner() : undefined;
        const host = terminalOwner(manualHost ?? owner());
        const runId = manual ? 'run-tty-m' : 'run-tty-a';
        const runs = service(host);
        const events: string[] = [];
        await runs.subscribeEvents({ workspaceId, worktreeId }, {
          emit: (event: { kind: string }) => {
            events.push(event.kind);
            return { epoch: 'e', sequence: events.length };
          },
          end: () => undefined,
        } as never);
        let done = false;
        const started = runs.start(
          startParams(
            'pr:create',
            runId,
            manual ? manualFiring() : firing('op-tty'),
          ),
          context,
        );
        void started.then(() => {
          done = true;
        });
        await waitFor(() => host.terminals.length === 1);
        const [terminal] = host.terminals;
        expect(terminal.request).toEqual({
          kind: 'terminal',
          runOperationId: manual ? 'op-manual' : 'op-tty',
          actionIndex: 1,
          runId,
          hookKey: 'project:pr:create',
          scope: { workspaceId, worktreeId },
          action: tty,
        });
        expect(spawned.map(({ script }) => script)).toEqual(['echo a']);
        await terminal.output(['first', '']);
        await terminal.output(['ünï 😀']);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(done).toBe(false);
        terminal.finish(exit(0));
        const result = await started;
        expect(result.result).toMatchObject({ success: true, exitCode: 0 });
        expect(host.asked.map(({ kind }) => kind)).toEqual([
          'terminal',
          'pipeline',
        ]);
        expect(spawned).toHaveLength(1);
        const log = await runLog(runId);
        const at = (text: string): number => log.indexOf(text);
        expect(at('$ [2/3] vim')).toBeGreaterThan(at('echo a'));
        expect(at('first')).toBeGreaterThan(at('$ [2/3] vim'));
        expect(at('ünï 😀')).toBeGreaterThan(at('first'));
        expect(at('[3/3]')).toBeGreaterThan(at('ünï 😀'));
        expect(await runMeta(runId)).toMatchObject({ status: 'success' });
        expect(events.filter((kind) => kind === 'complete')).toHaveLength(1);
        if (manualHost)
          expect(manualHost.finished).toEqual([
            {
              disposition: 'ran',
              gates: [],
              artifacts: [{ kind: 'runLog', id: runId }],
              result: { status: 'succeeded', exitCode: 0, durationMs: 3 },
            },
          ]);
      }
    });

    it('H2b: maps a terminal exit 0, a failing exit (2 too), a closed terminal and a failed launch, and stops later actions unless it succeeded', async () => {
      await seedPrSnapshot();
      const cases: Array<[CoreHookQueueHostAnswer, Record<string, unknown>]> = [
        [exit(0), { success: true, exitCode: 0, output: 'raw' }],
        [
          exit(2),
          { success: false, stopped: false, exitCode: 2, output: 'raw' },
        ],
        [exit(null), { success: false, stopped: true, exitCode: null }],
        [
          { status: 'invalidated', message: 'The hook terminal failed.' },
          {
            success: false,
            stopped: false,
            exitCode: 1,
            output: 'The hook terminal failed.',
          },
        ],
      ];
      for (const [index, [answer, expected]] of cases.entries()) {
        sourceHooks.current = {
          'pr:create': [tty, { type: 'command', command: 'echo after' }],
        };
        spawned.length = 0;
        const host = terminalOwner(owner());
        const started = service(host).start(
          startParams('pr:create', `run-out-${index}`, firing(`op-${index}`)),
          context,
        );
        await waitFor(() => host.terminals.length === 1);
        host.terminals[0].finish(answer);
        const { result } = await started;
        if (index === 0) {
          expect(result).toMatchObject({ success: true, output: 'ran' });
          expect(spawned.map(({ script }) => script)).toEqual(['echo after']);
          continue;
        }
        expect(result).toMatchObject(expected);
        expect(spawned).toEqual([]);
        const meta = await runMeta(`run-out-${index}`);
        expect(meta.stoppedBy).toBeUndefined();
        expect(meta.status).toBe(index === 2 ? 'cancelled' : 'failed');
      }
    });

    it('H2b: a daemon Stop reaches the terminal and wins over a success it races with', async () => {
      await seedPrSnapshot();
      sourceHooks.current = {
        'pr:create': [tty, { type: 'command', command: 'echo after' }],
      };
      const host = terminalOwner(owner());
      const runs = service(host);
      const started = runs.start(
        startParams('pr:create', 'run-stop', firing('op-stop')),
        context,
      );
      await waitFor(() => host.terminals.length === 1);
      const [terminal] = host.terminals;
      expect(terminal.signal.aborted).toBe(false);
      const stopping = runs.stop(
        {
          workspaceId,
          worktreeId,
          hookKey: 'project:pr:create',
          _meta: { idempotencyKey: 'stop-tty' },
        },
        context,
      );
      await waitFor(() => terminal.signal.aborted);
      terminal.finish(exit(0));
      await stopping;
      const { result } = await started;
      expect(result).toMatchObject({ success: false, stopped: true });
      expect(spawned).toEqual([]);
      expect(await runMeta('run-stop')).toMatchObject({ status: 'cancelled' });

      const racing = service(host);
      const again = racing.start(
        startParams('pr:create', 'run-stop-2', firing('op-stop-2')),
        context,
      );
      await waitFor(() => host.terminals.length === 2);
      const stopped = racing.stop(
        {
          workspaceId,
          worktreeId,
          hookKey: 'project:pr:create',
          _meta: { idempotencyKey: 'stop-tty-2' },
        },
        context,
      );
      await waitFor(() => host.terminals[1].signal.aborted);
      host.terminals[1].finish({
        status: 'invalidated',
        message: 'Hook run cancelled.',
      });
      await stopped;
      expect((await again).result).toMatchObject({
        success: false,
        stopped: true,
        exitCode: null,
      });
      expect(await runMeta('run-stop-2')).toMatchObject({
        status: 'cancelled',
      });
    });

    it('H2b: an owner lost mid-terminal fails the run typed after its lines, and nothing runs after it', async () => {
      await seedPrSnapshot();
      sourceHooks.current = {
        'pr:create': [tty, { type: 'command', command: 'echo after' }],
      };
      const { CanopyOperationError } = await import('../../../runtime/errors');
      const host = terminalOwner(owner());
      const started = service(host).start(
        startParams('pr:create', 'run-lost', firing('op-lost')),
        context,
      );
      await waitFor(() => host.terminals.length === 1);
      await host.terminals[0].output(['partial']);
      host.terminals[0].finish(
        new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.initiatedWork.hookQueue.ownerUnavailable',
          message: 'The desktop is not attached to the hook queue.',
          retry: { kind: 'same_request', delayMs: 1_000 },
        }),
      );
      const { result } = await started;
      expect(result).toMatchObject({
        success: false,
        stopped: false,
        exitCode: 1,
        output: 'The desktop is not attached to the hook queue.',
      });
      expect(spawned).toEqual([]);
      const log = await runLog('run-lost');
      expect(log.indexOf('The desktop is not attached')).toBeGreaterThan(
        log.indexOf('partial'),
      );
      expect(await runMeta('run-lost')).toMatchObject({ status: 'failed' });
    });

    it('H3a: a terminal batch that cannot be written to the run log fails its ask', async () => {
      await seedPrSnapshot();
      sourceHooks.current = { 'pr:create': [tty] };
      const host = terminalOwner(owner());
      const started = service(host).start(
        startParams('pr:create', 'run-unwritable', firing('op-unwritable')),
        context,
      );
      await waitFor(() => host.terminals.length === 1);
      expect(host.asked[0]?.action).toEqual(tty);
      const logPath = join(
        worktreeDataDir(),
        'hook-invocations',
        'run-unwritable',
        'output.log',
      );
      await rm(logPath, { force: true });
      await mkdir(logPath);
      await expect(host.terminals[0].output(['lost'])).rejects.toThrow();
      host.terminals[0].finish(exit(0));
      await started;
    });
  });

  describe('CAN-9912: a hook core-daemon starts, waiting for its turn', () => {
    let operations: OperationService;
    let runs: DaemonHookRunsService;
    let starts: DaemonHookStarts;
    let held: boolean;
    let ports: DaemonHookStartsPorts;

    const boot = (): void => {
      operations = new OperationService({
        openLedger: (): OperationLedger =>
          OperationLedger.open(join(dataRoot, 'ledger.sqlite')),
      });
      runs = service();
      starts = createDaemonHookStarts({
        operations,
        runs,
        app: {
          attached: (): boolean => false,
          servesHookStarts: (): boolean => false,
          onAttached: (): (() => void) => (): void => undefined,
          runStarted: (): (() => void) => (): void => undefined,
        },
        ports,
        onError: (): void => undefined,
        retry: { initialMs: 5, maxMs: 10, totalMs: 300 },
      });
    };
    const settle = (): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, 60));
    const accept = async (triggerName = 'pr:create'): Promise<string> => {
      const [taken] = await starts.firing.acceptOccurrence({
        workspaceId,
        worktreeId,
        head: { source: 'github.pr', subject: triggerName, value: 'h1' },
        firings: [
          {
            hook: {
              hookKey: `project:${triggerName}`,
              triggerName,
              target: 'project',
            },
            occurrenceKey: `github:acme/app#7:${triggerName}:1`,
            pullRequest: { repository: 'acme/app', number: 7 },
          },
        ],
      });
      if (taken.status === 'duplicate') return taken.operation.operationId;
      if (taken.status === 'keyReused') throw new Error('reused');
      return taken.operationId;
    };
    const ran = (): string[] =>
      spawned.map(({ script }) => script).filter((s) => s !== 'echo fix');
    const behindAnotherHook = async (): Promise<() => Promise<void>> => {
      let end = (): void => undefined;
      endings.push(
        new Promise<void>((resolve) => {
          end = resolve;
        }),
      );
      const ahead = runs.start(
        startParams('worktree:precommit-failure', 'run-ahead', {
          invocation: 'automatic',
          operationId: 'op-ahead',
          pullRequest: false,
        }),
        context,
      );
      while (spawned.length === 0) await settle();
      return async (): Promise<void> => {
        end();
        await ahead;
      };
    };

    beforeEach(async () => {
      await seedPrSnapshot();
      sourceHooks.current = {
        ...sourceHooks.current,
        'pr:merged': [{ type: 'command', command: 'echo merged' }],
      };
      held = false;
      ports = {
        localAuthorityId: 'local',
        appGone: (): Promise<boolean> => Promise.resolve(true),
        held: (): Promise<boolean> => Promise.resolve(held),
        pausedHookKeys: (): Promise<Set<string>> => Promise.resolve(new Set()),
        projectOwner: (): ReturnType<DaemonHookStartsPorts['projectOwner']> =>
          Promise.resolve({ kind: 'personal' }),
        actions: (): ReturnType<DaemonHookStartsPorts['actions']> =>
          Promise.resolve([{ type: 'command', needsApp: false }]),
        settlePullRequest: (): Promise<void> => Promise.resolve(),
        trackedPullRequest: (): ReturnType<
          DaemonHookStartsPorts['trackedPullRequest']
        > => Promise.resolve({ repository: 'acme/app', number: 7 }),
        childEnvironment: (): Promise<DaemonHookEnvironment> =>
          Promise.resolve({ childEnvironment: {} }),
        timeoutSeconds: (): Promise<number> => Promise.resolve(60),
      };
      boot();
    });
    afterEach(async () => {
      await starts.shutdown();
      await runs.shutdown();
      operations.close();
    });

    it('runs with the environment of the moment its turn comes', async () => {
      let token = 'old';
      ports = {
        ...ports,
        childEnvironment: (): Promise<DaemonHookEnvironment> =>
          Promise.resolve({ childEnvironment: { TOKEN: token } }),
      };
      boot();
      const free = await behindAnotherHook();
      const id = await accept();
      await settle();
      token = 'new';
      await free();
      await expect(operations.waitForTerminal(id)).resolves.toMatchObject({
        status: 'completed',
      });
      expect(spawned.map(({ env }) => env.TOKEN)).toEqual([undefined, 'new']);
    });

    it('runs nothing when access was lost while it waited', async () => {
      let access = true;
      ports = {
        ...ports,
        childEnvironment: jest.fn(() =>
          access
            ? Promise.resolve({ childEnvironment: {} })
            : Promise.reject(
                new CanopyOperationError({
                  kind: 'permission_denied',
                  message: 'Project access could not be confirmed.',
                  retry: { kind: 'never' },
                }),
              ),
        ),
      };
      boot();
      const free = await behindAnotherHook();
      const id = await accept();
      await settle();
      access = false;
      await free();
      const { status, outcome } = await operations.waitForTerminal(id);
      const record = parseInitiatedWorkRunRecord(outcome);
      expect([status, record?.disposition]).toEqual(['completed', 'skipped']);
      expect(record?.gates.at(-1)).toMatchObject({
        gate: 'owner',
        decision: 'skipped',
        message: 'Project access could not be confirmed.',
      });
      expect(ran()).toEqual([]);
      expect(ports.childEnvironment).toHaveBeenCalledTimes(1);
    });

    it('waits for a Split PR that starts while the pull request is read', async () => {
      const trackedPullRequest = jest.fn(
        (): ReturnType<DaemonHookStartsPorts['trackedPullRequest']> => {
          held ||= trackedPullRequest.mock.calls.length === 2;
          return Promise.resolve({ repository: 'acme/app', number: 7 });
        },
      );
      ports = { ...ports, trackedPullRequest };
      boot();
      const id = await accept();
      while (!held) await settle();
      await settle();
      expect(ran()).toEqual([]);
      held = false;
      await expect(operations.waitForTerminal(id)).resolves.toMatchObject({
        status: 'completed',
        outcome: { disposition: 'ran' },
      });
      expect(ran()).toEqual(['echo pr']);
    });

    it('does not refuse the next hook when that Split PR starts', async () => {
      let asked = false;
      let answer = (): void => undefined;
      const trackedPullRequest = jest.fn(
        async ({
          triggerName,
        }: {
          triggerName: string;
        }): ReturnType<DaemonHookStartsPorts['trackedPullRequest']> => {
          if (triggerName === 'pr:merged' && !asked) {
            asked = true;
            await new Promise<void>((resolve) => {
              answer = resolve;
            });
          }
          return { repository: 'acme/app', number: 7 };
        },
      );
      ports = { ...ports, trackedPullRequest };
      boot();
      const free = await behindAnotherHook();
      const first = await accept();
      const second = await accept('pr:merged');
      await settle();
      held = true;
      await free();
      await settle();
      answer();
      await settle();
      expect(ran()).toEqual([]);
      held = false;
      for (const id of [first, second])
        await expect(operations.waitForTerminal(id)).resolves.toMatchObject({
          status: 'completed',
          outcome: { disposition: 'ran' },
        });
      expect(ran()).toEqual(['echo pr', 'echo merged']);
    });

    it.each(['childEnvironment', 'timeoutSeconds'] as const)(
      'runs after a brief failure of its %s read',
      async (name) => {
        const read = jest
          .fn()
          .mockRejectedValueOnce(new Error('EIO'))
          .mockResolvedValue(name === 'timeoutSeconds' ? 60 : {});
        ports = { ...ports, [name]: read };
        boot();
        await expect(
          operations.waitForTerminal(await accept()),
        ).resolves.toMatchObject({
          status: 'completed',
          outcome: { disposition: 'ran' },
        });
        expect(ran()).toEqual(['echo pr']);
      },
    );

    it('gives up on an environment that stays unreadable, and runs nothing', async () => {
      const childEnvironment = jest.fn(() => Promise.reject(new Error('EIO')));
      ports = { ...ports, childEnvironment };
      boot();
      await expect(
        operations.waitForTerminal(await accept()),
      ).resolves.toMatchObject({ status: 'failed' });
      expect(childEnvironment.mock.calls.length).toBeGreaterThan(3);
      expect(ran()).toEqual([]);
    });

    it('stays paused when a person pauses it during those retries', async () => {
      const paused = new Set<string>();
      ports = {
        ...ports,
        pausedHookKeys: (): Promise<Set<string>> => Promise.resolve(paused),
        childEnvironment: (): Promise<DaemonHookEnvironment> => {
          if (paused.size > 0) return Promise.resolve({ childEnvironment: {} });
          paused.add('project:pr:create');
          return Promise.reject(new Error('EIO'));
        },
      };
      boot();
      await expect(
        operations.waitForTerminal(await accept()),
      ).resolves.toMatchObject({ outcome: { disposition: 'skipped' } });
      expect(ran()).toEqual([]);
    });

    const waitBehindHold = async (): Promise<string> => {
      const trackedPullRequest = jest.fn(
        (): ReturnType<DaemonHookStartsPorts['trackedPullRequest']> => {
          held ||= trackedPullRequest.mock.calls.length === 2;
          return Promise.resolve({ repository: 'acme/app', number: 7 });
        },
      );
      ports = { ...ports, trackedPullRequest };
      boot();
      const id = await accept();
      while (!held) await settle();
      await settle();
      return id;
    };
    const waitBehindHook = async (): Promise<string> => {
      await behindAnotherHook();
      const id = await accept();
      await settle();
      return id;
    };
    const stopDaemon = async (): Promise<void> => {
      await starts.shutdown();
      await runs.shutdown();
      operations.close();
    };
    const crash = (): Promise<void> => {
      operations.close();
      return Promise.resolve();
    };
    const restart = async (): Promise<void> => {
      held = false;
      boot();
      await starts.recover();
    };

    it.each([
      ['another hook', 'stops', waitBehindHook, stopDaemon],
      ['another hook', 'crashes', waitBehindHook, crash],
      ['a Split PR', 'stops', waitBehindHold, stopDaemon],
      ['a Split PR', 'crashes', waitBehindHold, crash],
    ])(
      'runs once after a restart when it waited for %s and core-daemon %s',
      async (_what, _how, wait, end) => {
        const id = await wait();
        await expect(operations.get(id)).resolves.toMatchObject({
          status: 'queued',
        });
        await end();
        await restart();
        await expect(operations.waitForTerminal(id)).resolves.toMatchObject({
          status: 'completed',
          outcome: { disposition: 'ran' },
        });
        expect(await accept()).toBe(id);
        await stopDaemon();
        await restart();
        await settle();
        expect(ran()).toEqual(['echo pr']);
      },
    );

    it.each([
      ['stops', stopDaemon, 'cancelled'],
      ['crashes', crash, 'failed'],
    ])(
      'never runs again when a command had started and core-daemon %s',
      async (_how, end, status) => {
        endings.push(new Promise(() => undefined));
        const id = await accept();
        while (ran().length === 0) await settle();
        await expect(operations.get(id)).resolves.toMatchObject({
          status: 'running',
        });
        const crashed = runs;
        await end();
        await restart();
        await expect(operations.waitForTerminal(id)).resolves.toMatchObject({
          status,
        });
        await settle();
        expect(ran()).toEqual(['echo pr']);
        await crashed.shutdown();
      },
    );

    it('stays stopped after a restart when a person stopped it', async () => {
      const id = await waitBehindHook();
      await starts.cancel({
        workspaceId,
        worktreeId,
        hookKey: 'project:pr:create',
        _meta: { idempotencyKey: 'stop' },
      });
      await stopDaemon();
      await restart();
      await expect(operations.waitForTerminal(id)).resolves.toMatchObject({
        status: 'cancelled',
      });
      await settle();
      expect(ran()).toEqual([]);
    });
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

describe('schedules due after the app quits (CAN-10760)', () => {
  const signal = new AbortController().signal;
  const createdAt = '2026-12-25T08:00:00.000Z';
  const dueAt = '2026-12-25T09:00:00.000Z';
  const checkedAt = Date.parse('2026-12-25T09:05:00.000Z');
  const hourly = { kind: 'cron', expression: '0 * * * *', timezone: 'local' };
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'canopy-schedules-no-app-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const saved = (
    id: string,
    fields: Record<string, CanopyJsonValue>,
  ): { [key: string]: CanopyJsonValue; id: string } => ({
    version: 1,
    id,
    name: id,
    enabled: true,
    action: { type: 'worktree_pipeline', pipelineId: 'report' },
    nextRunAt: dueAt,
    createdAt,
    updatedAt: createdAt,
    failureCount: 0,
    ...fields,
  });

  const awayThenBack = async (
    activities: readonly CanopyJsonValue[],
  ): Promise<{
    away: Awaited<ReturnType<AutomationStore['get']>>['state'];
    askedOnReturn: readonly string[];
  }> => {
    await writeFile(
      join(root, 'automations.json'),
      JSON.stringify({ version: 1, activities, recentRuns: [] }),
    );
    const store = new AutomationStore(
      root,
      () => Promise.resolve('flushed'),
      false,
    );
    let presence: ReturnType<AutomationSchedulerHost['presence']> = 'detached';
    let presenceChanged = (): void => undefined;
    let passEnded = (): void => undefined;
    const nextPass = (): Promise<void> =>
      new Promise((resolve) => {
        passEnded = resolve;
      });
    const askedOnReturn: string[] = [];
    const scheduler = new AutomationScheduler(
      store,
      {
        presence: (): typeof presence => presence,
        onPresenceChange: (listener): (() => void) => {
          presenceChanged = listener;
          return (): void => undefined;
        },
        execute: ({
          activityIds,
        }): ReturnType<AutomationSchedulerHost['execute']> => {
          askedOnReturn.push(...activityIds);
          return Promise.resolve({ status: 'done', unconfirmed: [] });
        },
      },
      {
        now: (): number => checkedAt,
        graceMs: 0,
        setTimer: (): (() => void) => {
          passEnded();
          return (): void => undefined;
        },
        unattended: {
          runDue: (): Promise<'unowned'> => Promise.resolve('unowned'),
          settle: (): Promise<void> => Promise.resolve(),
        },
      },
    );
    try {
      const awayPass = nextPass();
      scheduler.start();
      await awayPass;
      const { state: away } = await store.get(signal);
      presence = 'attached';
      const backPass = nextPass();
      presenceChanged();
      await backPass;
      return { away, askedOnReturn };
    } finally {
      scheduler.stop();
    }
  };

  it('keeps a one-time schedule on for the app and still records a skipped hourly one', async () => {
    const once = saved('once', {
      schedule: { kind: 'one_time', runAt: dueAt, timezone: 'local' },
    });
    const { away, askedOnReturn } = await awayThenBack([
      once,
      saved('hourly', { schedule: hourly }),
    ]);
    expect(away?.activities[0]).toEqual(once);
    expect(away?.recentRuns).toMatchObject([
      {
        activityId: 'hourly',
        scheduledFor: dueAt,
        status: 'skipped',
        skipReason: 'host_unavailable',
      },
    ]);
    expect(askedOnReturn).toEqual(['once']);
  });

  it('keeps a run that waits for a usage limit to reset', async () => {
    const waiting = saved('waiting', {
      schedule: hourly,
      usageLimitWait: {
        provider: 'claude',
        scheduledFor: dueAt,
        since: dueAt,
      },
    });
    const { away, askedOnReturn } = await awayThenBack([waiting]);
    expect(away?.activities).toEqual([waiting]);
    expect(away?.recentRuns).toEqual([]);
    expect(askedOnReturn).toEqual(['waiting']);
  });
});

describe('command watchers with no app connected (CAN-10760)', () => {
  type Row = { [key: string]: CanopyJsonValue };
  type Prepare = CommandWatcherHost['prepare'];
  type AppSends = 'every watcher' | 'only what changed';
  interface AppRead {
    readonly revision: string | null;
    readonly rows: Row[];
  }
  interface AwayDaemon {
    readonly prepare: jest.Mock<ReturnType<Prepare>, Parameters<Prepare>>;
    connect(): void;
    appReads(): Promise<AppRead>;
    appWrites(from: AppRead, rows: Row[], sends?: AppSends): Promise<unknown>;
  }
  const signal = new AbortController().signal;
  const armedAt = '2026-12-25T08:00:00.000Z';
  const awayMs = 120_000;
  const appPeer: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    authorityId: 'desktop',
    clientInstanceId: 'electron-main:watcher-store',
    interfaceKind: 'desktop',
    dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
    grants: [WATCHER_STORE_GRANT],
  };
  let root: string;
  let at: number;
  let timers: Set<{ readonly run: () => void; readonly due: number }>;
  let stops: (() => Promise<void>)[];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'canopy-command-watchers-'));
    at = Date.parse('2026-12-25T09:00:00.000Z');
    timers = new Set();
    stops = [];
  });

  afterEach(async () => {
    for (const stop of stops) await stop();
    await rm(root, { recursive: true, force: true });
  });

  const exited = (exitCode: number, text = ''): CommandWatcherResult => ({
    exitCode,
    signal: null,
    output: {
      kind: 'inline',
      text,
      byteSize: text.length,
      lineCount: text === '' ? 0 : 1,
      complete: true,
    },
  });

  const watcher = (id: string, state: Row = {}, fields: Row = {}): Row => ({
    version: 1,
    id,
    trigger: 'command_watch_resolved',
    status: 'active',
    label: id,
    target: {
      kind: 'command_watch',
      command: 'test -f done',
      cwd: '/work/task-1',
      intervalSeconds: 60,
      maxAttempts: 3,
    },
    destination: {
      projectId: 'project-1',
      worktreeId: 'task-1',
      chatId: 'chat-1',
    },
    createdAt: armedAt,
    updatedAt: armedAt,
    dedupeKey: id,
    runtimeState: {
      kind: 'local_watcher',
      attempts: 0,
      nextAttemptAt: armedAt,
      ...state,
    },
    ...fields,
  });

  const save = (rows: readonly Row[]): Promise<void> =>
    writeFile(
      join(root, WATCHER_LEGACY_FILE_NAME),
      JSON.stringify({ version: 1, updatedAt: armedAt, watchers: rows }),
    );

  const savedRows = async (): Promise<Row[]> => {
    const file = JSON.parse(
      await readFile(join(root, WATCHER_LEGACY_FILE_NAME), 'utf8'),
    ) as { watchers: Row[] };
    return file.watchers;
  };

  const advance = (ms: number): void => {
    at += ms;
    for (const timer of [...timers])
      if (timer.due <= at) {
        timers.delete(timer);
        timer.run();
      }
  };

  const until = async (
    check: () => boolean | Promise<boolean>,
  ): Promise<void> => {
    for (let tries = 0; tries < 400; tries += 1) {
      advance(0);
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('The expected state was not reached.');
  };

  const quiet = async (): Promise<void> => {
    for (let tries = 0; tries < 20; tries += 1) {
      advance(0);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  const open = async (
    run: (stop: AbortSignal) => Promise<CommandWatcherResult | null>,
    options: {
      readonly prepare?: Prepare;
      readonly rename?: (from: string, to: string) => Promise<void>;
    } = {},
  ): Promise<AwayDaemon> => {
    let presence: 'attached' | 'detached' = 'detached';
    let changed = (): void => undefined;
    const prepare = jest.fn<ReturnType<Prepare>, Parameters<Prepare>>(
      options.prepare ?? ((): ReturnType<Prepare> => Promise.resolve(run)),
    );
    const { module } = createWatcherStoreModule({
      dataRoot: root,
      platform: 'linux',
      flushDirectory: () => Promise.resolve(),
      now: () => new Date(at),
      ...(options.rename && { rename: options.rename }),
      commandWatchers: {
        host: { prepare, close: () => Promise.resolve() },
        presence: {
          presence: () => presence,
          onPresenceChange: (listener): (() => void) => {
            changed = listener;
            return (): void => undefined;
          },
        },
        options: {
          now: () => at,
          setTimer: (callback, ms): (() => void) => {
            const timer = { run: callback, due: at + ms };
            timers.add(timer);
            return (): void => void timers.delete(timer);
          },
        },
      },
    });
    const app = createCanopyDispatcher({
      profile: 'core+worker',
      definitions: module.definitions,
      handlers: module.handlers,
    });
    const service = module.services?.[0];
    await service?.start?.(signal);
    const stop = async (): Promise<void> => {
      await service?.stop?.[3]?.(signal);
    };
    stops.push(stop);
    return {
      prepare,
      connect: (): void => {
        presence = 'attached';
        changed();
      },
      appReads: async (): Promise<AppRead> => {
        const { legacy } = (await app.query(
          'core.initiatedWork.watcher.store.read',
          { scope: 'legacy' },
          { caller: appPeer },
        )) as { legacy?: { revision: string | null; raw: string | null } };
        const file = JSON.parse(legacy?.raw ?? 'null') as { watchers: Row[] };
        return { revision: legacy?.revision ?? null, rows: file.watchers };
      },
      appWrites: (from, rows, sends = 'every watcher') =>
        app.instruction(
          'core.initiatedWork.watcher.store.commit',
          {
            expectedLegacyRevision: from.revision,
            ...(sends === 'every watcher'
              ? { legacy: { version: 1, updatedAt: armedAt, watchers: rows } }
              : {
                  legacyRowChanges: {
                    updatedAt: armedAt,
                    rows: toWatcherRowChanges(rows, from.rows),
                  },
                }),
          },
          { caller: appPeer },
        ),
    };
  };

  const heldRun = (): {
    run: jest.Mock<Promise<CommandWatcherResult | null>, [AbortSignal]>;
    readonly finish: (result: CommandWatcherResult) => void;
  } => {
    let finish: (result: CommandWatcherResult) => void = () => undefined;
    const run = jest.fn<Promise<CommandWatcherResult | null>, [AbortSignal]>(
      (stop) =>
        new Promise((resolve) => {
          finish = resolve;
          stop.addEventListener('abort', () => resolve(null), { once: true });
        }),
    );
    return {
      run,
      finish: (result: CommandWatcherResult): void => finish(result),
    };
  };

  const finding = {
    status: 'firing',
    runtimeState: {
      attempts: 1,
      running: false,
      pendingDelivery: {
        attempts: 0,
        event: {
          outcome: 'success',
          reason: 'exit_zero',
          attempts: 1,
          exitCode: 0,
          output: { text: 'ready' },
        },
      },
    },
  };

  it('runs a due check once after the app is gone and saves its result for the app', async () => {
    await save([watcher('build')]);
    const run = jest.fn(() => Promise.resolve(exited(0, 'ready')));
    const daemon = await open(run);
    advance(awayMs - 1);
    await quiet();
    expect(daemon.prepare).not.toHaveBeenCalled();
    advance(1);
    await until(async () => (await savedRows())[0]?.status === 'firing');
    expect(await savedRows()).toMatchObject([finding]);
    expect(daemon.prepare.mock.calls[0]?.[0]).toEqual({
      watcherId: 'build',
      projectId: 'project-1',
      worktreeId: 'task-1',
      command: 'test -f done',
      cwd: '/work/task-1',
      armedAt,
    });
    advance(24 * 60 * 60_000);
    await quiet();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each<AppSends>(['every watcher', 'only what changed'])(
    'keeps a running check and its result when the app connects in the middle and saves %s',
    async (sends) => {
      await save([watcher('build')]);
      const { run, finish } = heldRun();
      const daemon = await open(run);
      advance(awayMs);
      await until(() => run.mock.calls.length === 1);
      daemon.connect();
      const during = await daemon.appReads();
      expect(
        dueLocalWatcherIds(
          JSON.stringify({ version: 1, watchers: during.rows }),
          at + COMMAND_CHECK_LEASE_MS - 1,
        ),
      ).toEqual([]);
      finish(exited(0, 'ready'));
      await until(async () => (await savedRows())[0]?.status === 'firing');
      await daemon.appWrites(during, [...during.rows, watcher('added')], sends);
      expect(await savedRows()).toMatchObject([finding, { id: 'added' }]);
      const after = await daemon.appReads();
      await daemon.appWrites(after, during.rows, sends);
      expect(await savedRows()).toMatchObject([finding]);
      expect(run).toHaveBeenCalledTimes(1);
      const last = await daemon.appReads();
      await daemon.appWrites(last, [], sends);
      expect(await savedRows()).toEqual([]);
      await expect(
        daemon.appWrites(last, [watcher('late')], sends),
      ).rejects.toMatchObject({
        payload: { code: WATCHER_STORE_ERROR_CODES.revisionChanged },
      });
    },
  );

  it('starts nothing while an app is reading the watchers', async () => {
    await save([watcher('build')]);
    const run = jest.fn(() => Promise.resolve(exited(0)));
    const daemon = await open(run);
    advance(awayMs - 1);
    await daemon.appReads();
    advance(awayMs - 1);
    await quiet();
    expect(run).not.toHaveBeenCalled();
    advance(1);
    await until(() => run.mock.calls.length === 1);
  });

  it('tries again after the interval and reports the last try', async () => {
    await save([watcher('build', { attempts: 1 })]);
    const run = jest.fn(() => Promise.resolve(exited(1)));
    await open(run);
    advance(awayMs);
    await until(async () => {
      const [row] = await savedRows();
      return JSON.stringify(row).includes('"running":false');
    });
    expect(await savedRows()).toMatchObject([
      {
        status: 'active',
        runtimeState: {
          attempts: 2,
          nextAttemptAt: new Date(at + 60_000).toISOString(),
        },
      },
    ]);
    advance(60_000);
    await until(async () => (await savedRows())[0]?.status === 'firing');
    expect(await savedRows()).toMatchObject([
      {
        runtimeState: {
          pendingDelivery: {
            event: { outcome: 'failure', reason: 'max_attempts', attempts: 3 },
          },
        },
      },
    ]);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('counts a try that a crash cut off and never repeats it', async () => {
    const cutOff = { running: true, nextAttemptAt: armedAt };
    await save([
      watcher('more', { ...cutOff, attempts: 1 }),
      watcher('last', { ...cutOff, attempts: 3 }),
    ]);
    const run = jest.fn(() => Promise.resolve(exited(0)));
    const daemon = await open(run);
    advance(awayMs);
    await until(async () =>
      (await savedRows()).every((row) => row.status === 'firing'),
    );
    expect(await savedRows()).toMatchObject([
      {
        id: 'more',
        runtimeState: { pendingDelivery: { event: { attempts: 2 } } },
      },
      {
        id: 'last',
        runtimeState: {
          pendingDelivery: { event: { reason: 'interrupted', attempts: 3 } },
        },
      },
    ]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(
      daemon.prepare.mock.calls.map(([check]) => check.interruptedAttempt),
    ).toEqual([1, 3]);
  });

  it('leaves every watcher it may not run as the app saved it', async () => {
    const place = { projectId: 'project-1', worktreeId: 'task-1' };
    const chat = { ...place, chatId: 'chat-1' };
    const rows = [
      watcher('refused'),
      watcher(
        'bot',
        {},
        { destination: { ...chat, projectId: `bot--${'0'.repeat(26)}` } },
      ),
      watcher('bot-turn', {}, { botModeOrigins: ['app_advisor'] }),
      watcher('delegate', {}, { destination: { ...chat, delegationId: 'd' } }),
      watcher('shared', {}, { executionContext: 'organization:acme' }),
      watcher(
        'elsewhere',
        {},
        {
          executionScope: {
            ...place,
            worktreeId: 'task-2',
            createdAt: armedAt,
          },
        },
      ),
      watcher('stopping', {
        cancellationPending: { previousStatus: 'active' },
      }),
    ];
    await save(rows);
    const run = jest.fn(() => Promise.resolve(exited(0)));
    const daemon = await open(run, { prepare: () => Promise.resolve(null) });
    advance(awayMs);
    await until(() => daemon.prepare.mock.calls.length > 0);
    await quiet();
    expect(await savedRows()).toEqual(rows);
    expect(
      new Set(daemon.prepare.mock.calls.map(([check]) => check.watcherId)),
    ).toEqual(new Set(['refused']));
    expect(run).not.toHaveBeenCalled();
  });

  it('stops a check when its watcher is deleted', async () => {
    await save([watcher('build')]);
    const { run } = heldRun();
    const daemon = await open(run);
    advance(awayMs);
    await until(() => run.mock.calls.length === 1);
    daemon.connect();
    await daemon.appWrites(await daemon.appReads(), []);
    await until(() => run.mock.calls[0]?.[0].aborted === true);
    expect(await savedRows()).toEqual([]);
  });

  it('keeps trying to save a result the disk refused', async () => {
    await save([watcher('build')]);
    let renames = 0;
    const run = jest.fn(() => Promise.resolve(exited(0, 'ready')));
    await open(run, {
      rename: (from, to) => {
        renames += 1;
        return renames === 2
          ? Promise.reject(new Error('disk full'))
          : rename(from, to);
      },
    });
    advance(awayMs);
    await until(() =>
      [...timers].some((timer) => renames === 2 && timer.due === at + 1_000),
    );
    expect(await savedRows()).toMatchObject([
      { status: 'active', runtimeState: { attempts: 1, running: true } },
    ]);
    advance(1_000);
    await until(async () => (await savedRows())[0]?.status === 'firing');
    expect(await savedRows()).toMatchObject([finding]);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('WatcherStore (CAN-9910 advwatch S2)', () => {
  let root: string;
  const signal = new AbortController().signal;
  const flushDirectory = (): Promise<void> => Promise.resolve();

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'canopy-watcher-store-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('commits paired + promoted writes atomically and survives restart', async () => {
    const store = new WatcherStore({
      dataRoot: root,
      platform: 'linux',
      flushDirectory,
    });
    const initial = await store.read('both', signal);
    expect(initial).toEqual({
      legacy: { revision: null, raw: null },
      canonical: { revision: null, rows: [] },
    });

    const committed = await store.commit(
      {
        expectedCanonicalRevision: null,
        expectedLegacyRevision: null,
        canonicalRows: [
          { id: 'c1', chatWatcherBatch: { state: 'staged', batchId: 'b1' } },
        ],
        legacy: {
          version: 1,
          updatedAt: '2026-12-18T16:00:00.000Z',
          watchers: [{ id: 'l1', chatWatcherBatchId: 'b1' }],
        },
        promotedCanonicalRows: [{ id: 'c1' }],
      },
      signal,
    );
    expect(committed.legacyRevision).toMatch(/^[a-f0-9]{64}$/);
    expect(committed.canonicalRevision).toMatch(/^[a-f0-9]{64}$/);
    expect(committed.legacyRaw).toContain('"l1"');

    const restarted = new WatcherStore({
      dataRoot: root,
      platform: 'linux',
      flushDirectory,
    });
    const afterRestart = await restarted.read('both', signal);
    expect(afterRestart.legacy?.revision).toBe(committed.legacyRevision);
    expect(afterRestart.canonical?.revision).toBe(committed.canonicalRevision);
    expect(afterRestart.canonical?.rows).toEqual([{ id: 'c1' }]);
    expect(JSON.parse(afterRestart.legacy?.raw ?? '{}')).toMatchObject({
      version: 1,
      watchers: [{ id: 'l1', chatWatcherBatchId: 'b1' }],
    });
  });

  it('sends only the files that changed since the revisions the caller holds (CAN-11204)', async () => {
    const store = new WatcherStore({
      dataRoot: root,
      platform: 'linux',
      flushDirectory,
    });
    const first = await store.commit(
      {
        expectedCanonicalRevision: null,
        expectedLegacyRevision: null,
        canonicalRows: [{ id: 'c1' }],
        legacy: {
          version: 1,
          updatedAt: '2026-12-18T16:00:00.000Z',
          watchers: [{ id: 'l1' }],
        },
      },
      signal,
    );
    const known = {
      legacy: first.legacyRevision ?? undefined,
      canonical: first.canonicalRevision ?? undefined,
    };
    expect(await store.read('both', signal, known)).toEqual({
      unchanged: ['legacy', 'canonical'],
    });
    const second = await store.commit(
      {
        expectedCanonicalRevision: first.canonicalRevision,
        expectedLegacyRevision: first.legacyRevision,
        canonicalRows: [{ id: 'c2' }],
      },
      signal,
    );
    expect(await store.read('both', signal, known)).toEqual({
      canonical: { revision: second.canonicalRevision, rows: [{ id: 'c2' }] },
      unchanged: ['legacy'],
    });
  });

  it('rejects stale revisions, and changes to rows it does not have, without modifying disk', async () => {
    const store = new WatcherStore({
      dataRoot: root,
      platform: 'linux',
      flushDirectory,
    });
    const first = await store.commit(
      {
        expectedCanonicalRevision: null,
        expectedLegacyRevision: null,
        canonicalRows: [{ id: 'c1' }],
        legacy: {
          version: 1,
          updatedAt: '2026-12-18T16:00:00.000Z',
          watchers: [{ id: 'l1' }],
        },
      },
      signal,
    );
    const legacyBefore = await readFile(
      join(root, WATCHER_LEGACY_FILE_NAME),
      'utf8',
    );
    await expect(
      store.commit(
        {
          expectedCanonicalRevision: first.canonicalRevision,
          expectedLegacyRevision: null,
          canonicalRows: [{ id: 'c2' }],
          legacy: {
            version: 1,
            updatedAt: '2026-12-18T16:01:00.000Z',
            watchers: [{ id: 'l2' }],
          },
        },
        signal,
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'conflict',
        code: WATCHER_STORE_ERROR_CODES.revisionChanged,
      },
    });
    expect(await readFile(join(root, WATCHER_LEGACY_FILE_NAME), 'utf8')).toBe(
      legacyBefore,
    );
    await expect(
      store.commit(
        {
          expectedLegacyRevision: first.legacyRevision,
          legacyRowChanges: {
            updatedAt: '2026-12-18T16:02:00.000Z',
            rows: [{ keepFrom: 0, count: 2 }],
          },
        },
        signal,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(await readFile(join(root, WATCHER_LEGACY_FILE_NAME), 'utf8')).toBe(
      legacyBefore,
    );
  });

  it.each(
    (['canonical', 'legacy'] as const).flatMap((file) =>
      Object.entries<WatcherStoreRowChanges>({
        'one row twice': [
          { keepFrom: 0, count: 1 },
          { row: { id: 'new' } },
          { keepFrom: 0, count: 1 },
        ],
        'ranges that overlap': [
          { keepFrom: 1, count: 2 },
          { keepFrom: 0, count: 2 },
        ],
        'a range inside another': [
          { keepFrom: 0, count: 3 },
          { keepFrom: 1, count: 1 },
        ],
      }).map(([kept, rows]) => ({ file, kept, rows })),
    ),
  )(
    'refuses a save that keeps $kept of the $file file, and writes neither file',
    async ({ file, rows }) => {
      const store = new WatcherStore({
        dataRoot: root,
        platform: 'linux',
        flushDirectory,
      });
      const updatedAt = '2026-12-18T16:00:00.000Z';
      const watchers = [{ id: 'one' }, { id: 'two' }, { id: 'three' }];
      const first = await store.commit(
        {
          expectedCanonicalRevision: null,
          expectedLegacyRevision: null,
          canonicalRows: watchers,
          legacy: { version: 1, updatedAt, watchers },
        },
        signal,
      );
      const before = await store.read('both', signal);
      const reordered: WatcherStoreRowChanges = [
        { keepFrom: 2, count: 1 },
        { keepFrom: 0, count: 2 },
      ];
      const save = (
        changes: WatcherStoreRowChanges,
      ): ReturnType<WatcherStore['commit']> =>
        store.commit(
          {
            expectedCanonicalRevision: first.canonicalRevision,
            expectedLegacyRevision: first.legacyRevision,
            canonicalRowChanges: file === 'canonical' ? changes : reordered,
            legacyRowChanges: {
              updatedAt,
              rows: file === 'legacy' ? changes : reordered,
            },
          },
          signal,
        );
      await expect(save(rows)).rejects.toMatchObject({
        payload: { kind: 'invalid_argument' },
      });
      expect(await store.read('both', signal)).toEqual(before);
      await save(reordered);
      expect((await store.read('canonical', signal)).canonical?.rows).toEqual([
        { id: 'three' },
        { id: 'one' },
        { id: 'two' },
      ]);
    },
  );

  it('enforces Q2 Bot fences right before rename, preserving bytes and cleaning up temp files', async () => {
    let botRevision = 3;
    const withBotFenceLock = async <T>(
      fences: readonly WatcherStoreBotFence[],
      runUnderFence: (check: WatcherBotFenceCheckResult) => Promise<T>,
    ): Promise<T> => {
      const failed = fences.filter(
        (fence) =>
          fence.botId !== 'bot--alpha' ||
          (fence.primary !== undefined &&
            (fence.primary.chatId !== 'chat-primary' ||
              fence.primary.revision !== botRevision)),
      );
      return runUnderFence(
        failed.length > 0 ? { status: 'mismatch', failed } : { status: 'ok' },
      );
    };
    const store = new WatcherStore({
      dataRoot: root,
      platform: 'linux',
      flushDirectory,
      withBotFenceLock,
      confirmAdmission: (): Promise<{ outcome: 'admitted' }> =>
        Promise.resolve({ outcome: 'admitted' }),
    });

    const ok = await store.commit(
      {
        expectedCanonicalRevision: null,
        expectedLegacyRevision: null,
        canonicalRows: [{ id: 'w-bot' }],
        legacy: {
          version: 1,
          updatedAt: '2026-12-18T16:00:00.000Z',
          watchers: [{ id: 'w-legacy' }],
        },
        canonicalBotFences: [
          {
            rowId: 'w-bot',
            botId: 'bot--alpha',
            primary: { chatId: 'chat-primary', revision: 3 },
          },
        ],
        admissionToken: 'tok-q2-1',
      },
      signal,
    );
    const canonicalBefore = await readFile(
      join(root, WATCHER_CANONICAL_FILE_NAME),
      'utf8',
    );
    const legacyBefore = await readFile(
      join(root, WATCHER_LEGACY_FILE_NAME),
      'utf8',
    );

    botRevision = 4;
    let caught: unknown;
    try {
      await store.commit(
        {
          expectedCanonicalRevision: ok.canonicalRevision,
          expectedLegacyRevision: ok.legacyRevision,
          canonicalRows: [{ id: 'w-bot', mutated: true }],
          legacy: {
            version: 1,
            updatedAt: '2026-12-18T16:02:00.000Z',
            watchers: [{ id: 'w-legacy', mutated: true }],
          },
          canonicalBotFences: [
            {
              rowId: 'w-bot',
              botId: 'bot--alpha',
              primary: { chatId: 'chat-primary', revision: 3 },
            },
          ],
          admissionToken: 'tok-q2-2',
        },
        signal,
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CanopyOperationError);
    expect((caught as CanopyOperationError).payload).toMatchObject({
      kind: 'conflict',
      code: WATCHER_STORE_ERROR_CODES.botFenceMismatch,
      details: {
        stage: 'canonical',
        canonicalPublished: false,
        legacyPublished: false,
        botIds: ['bot--alpha'],
        rowIds: ['w-bot'],
      },
    });
    expect(
      await readFile(join(root, WATCHER_CANONICAL_FILE_NAME), 'utf8'),
    ).toBe(canonicalBefore);
    expect(await readFile(join(root, WATCHER_LEGACY_FILE_NAME), 'utf8')).toBe(
      legacyBefore,
    );
    expect((await readdir(root)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('rejects oversized commits before rename and bounds reads at WATCHER_STORE_MAX_FILE_BYTES', async () => {
    const store = new WatcherStore({
      dataRoot: root,
      platform: 'linux',
      flushDirectory,
    });
    const baseline = await store.commit(
      {
        expectedCanonicalRevision: null,
        expectedLegacyRevision: null,
        canonicalRows: [{ id: 'c-ok' }],
        legacy: {
          version: 1,
          updatedAt: '2026-12-18T16:00:00.000Z',
          watchers: [{ id: 'w-ok' }],
        },
      },
      signal,
    );
    const legacyBefore = await readFile(
      join(root, WATCHER_LEGACY_FILE_NAME),
      'utf8',
    );
    const canonicalBefore = await readFile(
      join(root, WATCHER_CANONICAL_FILE_NAME),
      'utf8',
    );
    const big = 'x'.repeat(9 * 1024 * 1024);
    await expect(
      store.commit(
        {
          expectedCanonicalRevision: baseline.canonicalRevision,
          expectedLegacyRevision: baseline.legacyRevision,
          canonicalRows: [{ id: 'c-new' }],
          legacy: {
            version: 1,
            updatedAt: '2026-12-18T16:01:00.000Z',
            watchers: [
              { id: 'w-1', payload: big },
              { id: 'w-2', payload: big },
            ],
          },
        },
        signal,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });

    expect(await readFile(join(root, WATCHER_LEGACY_FILE_NAME), 'utf8')).toBe(
      legacyBefore,
    );
    expect(
      await readFile(join(root, WATCHER_CANONICAL_FILE_NAME), 'utf8'),
    ).toBe(canonicalBefore);
    expect((await store.read('both', signal)).legacy?.revision).toBe(
      baseline.legacyRevision,
    );

    await writeFile(
      join(root, WATCHER_LEGACY_FILE_NAME),
      'a'.repeat(WATCHER_STORE_MAX_FILE_BYTES + 16),
    );
    await expect(store.read('legacy', signal)).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: WATCHER_STORE_ERROR_CODES.unreadable,
      },
    });
  });

  it('distinguishes unreadable Bot registry (admissionUnavailable) from verified mismatch', async () => {
    const store = new WatcherStore({
      dataRoot: root,
      platform: 'linux',
      flushDirectory,
      withBotFenceLock: <T>(
        _fences: readonly WatcherStoreBotFence[],
        runUnderFence: (check: WatcherBotFenceCheckResult) => Promise<T>,
      ): Promise<T> =>
        runUnderFence({
          status: 'unavailable',
          message: 'Bot registry is unreadable.',
        }),
      confirmAdmission: (): Promise<{ outcome: 'admitted' }> =>
        Promise.resolve({ outcome: 'admitted' }),
    });
    await expect(
      store.commit(
        {
          expectedCanonicalRevision: null,
          canonicalRows: [{ id: 'w-custom' }],
          canonicalBotFences: [{ rowId: 'w-custom', botId: 'bot--alpha' }],
          admissionToken: 'tok-unavail',
        },
        signal,
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: WATCHER_STORE_ERROR_CODES.admissionUnavailable,
      },
    });
    expect(await store.read('canonical', signal)).toEqual({
      canonical: { revision: null, rows: [] },
    });
  });

  it('re-checks Bot fences and AbortSignal on every Windows rename retry attempt', async () => {
    let revision = 1;
    let renameCalls = 0;
    const store = new WatcherStore({
      dataRoot: root,
      platform: 'win32',
      flushDirectory,
      sleep: (): Promise<void> => {
        revision = 2;
        return Promise.resolve();
      },
      rename: async (from: string, to: string): Promise<void> => {
        renameCalls += 1;
        if (renameCalls === 1) {
          throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        }
        await rename(from, to);
      },
      withBotFenceLock: <T>(
        fences: readonly WatcherStoreBotFence[],
        runUnderFence: (check: WatcherBotFenceCheckResult) => Promise<T>,
      ): Promise<T> =>
        runUnderFence(
          fences.every((f) => f.primary?.revision === revision)
            ? { status: 'ok' }
            : { status: 'mismatch', failed: fences },
        ),
      confirmAdmission: (): Promise<{ outcome: 'admitted' }> =>
        Promise.resolve({ outcome: 'admitted' }),
    });

    await expect(
      store.commit(
        {
          expectedCanonicalRevision: null,
          canonicalRows: [{ id: 'w-win-fence' }],
          canonicalBotFences: [
            {
              rowId: 'w-win-fence',
              botId: 'bot--alpha',
              primary: { chatId: 'chat-p', revision: 1 },
            },
          ],
          admissionToken: 'tok-win-retry',
        },
        signal,
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'conflict',
        code: WATCHER_STORE_ERROR_CODES.botFenceMismatch,
      },
    });
    expect(renameCalls).toBe(1);
    expect(await store.read('canonical', signal)).toEqual({
      canonical: { revision: null, rows: [] },
    });

    const abortController = new AbortController();
    let abortRenameCalls = 0;
    const abortStore = new WatcherStore({
      dataRoot: root,
      platform: 'win32',
      flushDirectory,
      sleep: (): Promise<void> => {
        abortController.abort(new DOMException('Aborted', 'AbortError'));
        return Promise.resolve();
      },
      rename: async (from: string, to: string): Promise<void> => {
        abortRenameCalls += 1;
        if (abortRenameCalls === 1) {
          throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        }
        await rename(from, to);
      },
    });
    await expect(
      abortStore.commit(
        {
          expectedCanonicalRevision: null,
          canonicalRows: [{ id: 'w-win-abort' }],
        },
        abortController.signal,
      ),
    ).rejects.toThrow(/Aborted/);
    expect(abortRenameCalls).toBe(1);
  });

  it('stops before legacy rename when aborted after canonical rename, and preserves committed outcome if stage-3 finalization fails', async () => {
    const abortController = new AbortController();
    let renames = 0;
    const abortBetweenStages = new WatcherStore({
      dataRoot: root,
      platform: 'linux',
      flushDirectory,
      rename: async (from: string, to: string): Promise<void> => {
        renames += 1;
        await rename(from, to);
        if (renames === 1) {
          abortController.abort(new DOMException('Aborted', 'AbortError'));
        }
      },
    });
    await expect(
      abortBetweenStages.commit(
        {
          expectedCanonicalRevision: null,
          expectedLegacyRevision: null,
          canonicalRows: [{ id: 'c-stage1' }],
          legacy: {
            version: 1,
            updatedAt: '2026-12-18T16:00:00.000Z',
            watchers: [{ id: 'l-stage2' }],
          },
        },
        abortController.signal,
      ),
    ).rejects.toThrow(/Aborted/);
    expect(renames).toBe(1);
    expect((await abortBetweenStages.read('legacy', signal)).legacy).toEqual({
      revision: null,
      raw: null,
    });

    let stageRename = 0;
    const stage3FailStore = new WatcherStore({
      dataRoot: root,
      platform: 'linux',
      flushDirectory,
      rename: async (from: string, to: string): Promise<void> => {
        stageRename += 1;
        if (stageRename === 3) {
          throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        }
        await rename(from, to);
      },
    });
    const current = await stage3FailStore.read('both', signal);
    const committed = await stage3FailStore.commit(
      {
        expectedCanonicalRevision: current.canonical?.revision ?? null,
        expectedLegacyRevision: current.legacy?.revision ?? null,
        canonicalRows: [
          {
            id: 'c-staged',
            chatWatcherBatch: { state: 'staged', batchId: 'b-1' },
          },
        ],
        legacy: {
          version: 1,
          updatedAt: '2026-12-18T16:05:00.000Z',
          watchers: [{ id: 'l-committed', chatWatcherBatchId: 'b-1' }],
        },
        promotedCanonicalRows: [{ id: 'c-staged' }],
      },
      signal,
    );
    expect(stageRename).toBe(3);
    expect(committed.legacyRevision).toMatch(/^[a-f0-9]{64}$/);
    expect(committed.legacyRaw).toContain('l-committed');

    const latest = await stage3FailStore.read('both', signal);
    await expect(
      stage3FailStore.commit(
        {
          expectedCanonicalRevision: latest.canonical?.revision ?? null,
          expectedLegacyRevision: latest.legacy?.revision ?? null,
          canonicalRows: [{ id: 'c-admitted' }],
          legacy: {
            version: 1,
            updatedAt: '2026-12-18T16:06:00.000Z',
            watchers: [{ id: 'l-admitted' }],
          },
          promotedCanonicalRows: [{ id: 'c-forged' }],
        },
        signal,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(stageRename).toBe(3);

    const nowIso = new Date().toISOString();
    const expiredIso = new Date(
      Date.now() - 8 * 24 * 60 * 60 * 1000,
    ).toISOString();
    const unreleasedReceipt = {
      kind: 'chat_delivery_authority',
      watcher: { id: 'w-rec-1', chatDeliveryId: 'del-1' },
    };
    const freshReleasedReceipt = {
      kind: 'chat_delivery_authority',
      watcher: { id: 'w-rec-2', chatDeliveryId: 'del-2' },
      released: true,
      releasedAt: nowIso,
    };
    const malformedReleasedReceipt = {
      kind: 'chat_delivery_authority',
      watcher: { id: 'w-rec-3', chatDeliveryId: 'del-3' },
      released: true,
      releasedAt: 'not-a-timestamp',
    };
    const expiredReleasedReceipt = {
      kind: 'chat_delivery_authority',
      watcher: { id: 'w-rec-4', chatDeliveryId: 'del-4' },
      released: true,
      releasedAt: expiredIso,
    };
    for (const retainedReceipt of [
      unreleasedReceipt,
      freshReleasedReceipt,
      malformedReleasedReceipt,
    ]) {
      await expect(
        stage3FailStore.commit(
          {
            expectedCanonicalRevision: latest.canonical?.revision ?? null,
            expectedLegacyRevision: latest.legacy?.revision ?? null,
            canonicalRows: [retainedReceipt, { id: 'c-keep' }],
            legacy: {
              version: 1,
              updatedAt: nowIso,
              watchers: [{ id: 'l-keep' }],
            },
            promotedCanonicalRows: [{ id: 'c-keep' }],
          },
          signal,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    }
    expect(stageRename).toBe(3);

    const receiptStore = new WatcherStore({
      dataRoot: root,
      platform: 'linux',
      flushDirectory,
    });
    const beforeReceiptPromote = await receiptStore.read('both', signal);
    await receiptStore.commit(
      {
        expectedCanonicalRevision:
          beforeReceiptPromote.canonical?.revision ?? null,
        expectedLegacyRevision: beforeReceiptPromote.legacy?.revision ?? null,
        canonicalRows: [
          expiredReleasedReceipt,
          unreleasedReceipt,
          freshReleasedReceipt,
          {
            id: 'c-staged-rec',
            chatWatcherBatch: { state: 'staged', batchId: 'b-rec' },
          },
        ],
        legacy: {
          version: 1,
          updatedAt: nowIso,
          watchers: [{ id: 'l-rec', chatWatcherBatchId: 'b-rec' }],
        },
        promotedCanonicalRows: [
          { ...unreleasedReceipt, released: true, releasedAt: nowIso },
          freshReleasedReceipt,
          { id: 'c-staged-rec' },
        ],
      },
      signal,
    );
    const afterReceiptPromote = await receiptStore.read('canonical', signal);
    expect(afterReceiptPromote.canonical?.rows).toEqual([
      { ...unreleasedReceipt, released: true, releasedAt: nowIso },
      freshReleasedReceipt,
      { id: 'c-staged-rec' },
    ]);

    let confirmCalls = 0;
    let guardedRenames = 0;
    const stage3Guarded = new WatcherStore({
      dataRoot: root,
      platform: 'linux',
      flushDirectory,
      withBotFenceLock: <T>(
        _fences: readonly WatcherStoreBotFence[],
        runUnderFence: (check: WatcherBotFenceCheckResult) => Promise<T>,
      ): Promise<T> => runUnderFence({ status: 'ok' }),
      confirmAdmission: (): Promise<
        | { readonly outcome: 'admitted' }
        | { readonly outcome: 'refused'; readonly rowIds: readonly string[] }
      > => {
        confirmCalls += 1;
        return Promise.resolve(
          confirmCalls <= 2
            ? { outcome: 'admitted' }
            : { outcome: 'refused', rowIds: ['c-stage3-guard'] },
        );
      },
      rename: async (from: string, to: string): Promise<void> => {
        guardedRenames += 1;
        await rename(from, to);
      },
    });
    const beforeGuarded = await stage3Guarded.read('both', signal);
    const guardedCommitted = await stage3Guarded.commit(
      {
        expectedCanonicalRevision: beforeGuarded.canonical?.revision ?? null,
        expectedLegacyRevision: beforeGuarded.legacy?.revision ?? null,
        canonicalRows: [
          {
            id: 'c-stage3-guard',
            chatWatcherBatch: { state: 'staged', batchId: 'b-guard' },
          },
        ],
        legacy: {
          version: 1,
          updatedAt: '2026-12-18T16:07:00.000Z',
          watchers: [{ id: 'l-stage3-guard', chatWatcherBatchId: 'b-guard' }],
        },
        promotedCanonicalRows: [{ id: 'c-stage3-guard' }],
        canonicalBotFences: [{ rowId: 'c-stage3-guard', botId: 'bot--alpha' }],
        legacyBotFences: [{ rowId: 'l-stage3-guard', botId: 'bot--alpha' }],
        admissionToken: 'tok-stage3',
      },
      signal,
    );
    expect(confirmCalls).toBe(3);
    expect(guardedRenames).toBe(2);
    expect(guardedCommitted.legacyRaw).toContain('l-stage3-guard');
  });

  it('confirms live desktop admission over admissionRequests stream before rename', async () => {
    const { module } = createWatcherStoreModule({
      dataRoot: root,
      platform: 'linux',
      flushDirectory,
      withBotFenceLock: (_fences, runUnderFence) =>
        runUnderFence({ status: 'ok' }),
    });
    const dispatcher = createCanopyDispatcher({
      profile: 'core+worker',
      definitions: module.definitions,
      handlers: module.handlers,
    });
    const desktopPeer: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      authorityId: 'desktop',
      clientInstanceId: 'electron-main:watcher-store',
      interfaceKind: 'desktop',
      dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
      grants: [WATCHER_STORE_GRANT],
    };

    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.store.commit',
        {
          expectedCanonicalRevision: null,
          canonicalRows: [{ id: 'w-no-stream' }],
          canonicalBotFences: [{ rowId: 'w-no-stream', botId: 'bot--alpha' }],
          admissionToken: 'tok-no-stream',
        },
        { caller: desktopPeer },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: WATCHER_STORE_ERROR_CODES.admissionUnavailable,
      },
    });

    let nextOutcome: 'refused' | 'admitted' = 'refused';
    const streamAbort = new AbortController();
    const opened = await dispatcher.openStream(
      'core.initiatedWork.watcher.store.admissionRequests',
      { cursor: null },
      {
        caller: desktopPeer,
        signal: streamAbort.signal,
        onFrame: (frame) => {
          if (frame.kind !== 'item') return;
          const req = frame.item as WatcherStoreAdmissionRequest;
          void dispatcher.instruction(
            'core.initiatedWork.watcher.store.admission.respond',
            nextOutcome === 'refused'
              ? {
                  requestId: req.requestId,
                  outcome: 'refused',
                  rowIds: ['w-live'],
                }
              : {
                  requestId: req.requestId,
                  outcome: 'admitted',
                },
            { caller: desktopPeer },
          );
        },
      },
    );

    try {
      await expect(
        dispatcher.instruction(
          'core.initiatedWork.watcher.store.commit',
          {
            expectedCanonicalRevision: null,
            canonicalRows: [{ id: 'w-live' }],
            canonicalBotFences: [{ rowId: 'w-live', botId: 'bot--alpha' }],
            admissionToken: 'tok-live-1',
          },
          { caller: desktopPeer },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'conflict',
          code: WATCHER_STORE_ERROR_CODES.botFenceMismatch,
          details: { rowIds: ['w-live'] },
        },
      });
      expect(
        await dispatcher.query(
          'core.initiatedWork.watcher.store.read',
          { scope: 'canonical' },
          { caller: desktopPeer },
        ),
      ).toEqual({ canonical: { revision: null, rows: [] } });

      nextOutcome = 'admitted';
      const ok = await dispatcher.instruction(
        'core.initiatedWork.watcher.store.commit',
        {
          expectedCanonicalRevision: null,
          canonicalRows: [{ id: 'w-live' }],
          canonicalBotFences: [{ rowId: 'w-live', botId: 'bot--alpha' }],
          admissionToken: 'tok-live-2',
        },
        { caller: desktopPeer },
      );
      expect((ok as { canonicalRevision: string }).canonicalRevision).toMatch(
        /^[a-f0-9]{64}$/,
      );
    } finally {
      streamAbort.abort();
      opened.close();
    }
  });

  it('fails closed on unsupported legacy envelopes while keeping canonical-only reads and commits independent (CAN-4492)', async () => {
    const store = new WatcherStore({
      dataRoot: root,
      platform: 'linux',
      flushDirectory,
    });
    const unsupportedLegacy = '{"version":2,"watchers":[]}\n';
    await writeFile(join(root, WATCHER_LEGACY_FILE_NAME), unsupportedLegacy);

    await expect(store.read('both', signal)).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: WATCHER_STORE_ERROR_CODES.unreadable,
      },
    });
    await expect(store.read('legacy', signal)).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: WATCHER_STORE_ERROR_CODES.unreadable,
      },
    });

    const canonicalOnly = await store.read('canonical', signal);
    expect(canonicalOnly).toEqual({ canonical: { revision: null, rows: [] } });
    const saved = await store.commit(
      {
        expectedCanonicalRevision: null,
        canonicalRows: [{ kind: 'chat_delivery_authority', id: 'r1' }],
      },
      signal,
    );
    expect(saved.canonicalRevision).toMatch(/^[a-f0-9]{64}$/);
    expect(await readFile(join(root, WATCHER_LEGACY_FILE_NAME), 'utf8')).toBe(
      unsupportedLegacy,
    );
  });

  it('rejects symlinks and retries transient Windows rename sharing violations', async () => {
    let attempts = 0;
    const winStore = new WatcherStore({
      dataRoot: root,
      platform: 'win32',
      flushDirectory,
      sleep: (): Promise<void> => Promise.resolve(),
      rename: async (from: string, to: string): Promise<void> => {
        attempts += 1;
        if (attempts === 1) {
          const error = Object.assign(new Error('busy'), { code: 'EBUSY' });
          throw error;
        }
        await rename(from, to);
      },
    });
    const res = await winStore.commit(
      {
        expectedCanonicalRevision: null,
        canonicalRows: [{ id: 'win-1' }],
      },
      signal,
    );
    expect(attempts).toBe(2);
    expect(res.canonicalRevision).toMatch(/^[a-f0-9]{64}$/);

    const target = join(root, 'elsewhere.json');
    await writeFile(target, '{"version":1,"watchers":[]}\n');
    await symlink(target, join(root, WATCHER_LEGACY_FILE_NAME));
    await expect(winStore.read('legacy', signal)).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: WATCHER_STORE_ERROR_CODES.unreadable,
      },
    });
    await rm(join(root, WATCHER_LEGACY_FILE_NAME));

    await link(target, join(root, WATCHER_LEGACY_FILE_NAME));
    await expect(winStore.read('legacy', signal)).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: WATCHER_STORE_ERROR_CODES.unreadable,
      },
    });
  });

  it('attaches desktop-peer tag on daemon control-plane streams, settles per-subscriber detach immediately, distinguishes unreadable Labs gate, and enforces pre-enqueue bounds', async () => {
    const gate = createLabsChoicesBotsGate(root);
    expect(await gate.refreshState?.()).toBe('unavailable');
    const gatePath = join(root, ...BOTS_EFFECTIVE_GATE_RELATIVE_PATH);
    await mkdir(join(root, BOTS_EFFECTIVE_GATE_RELATIVE_PATH[0]), {
      recursive: true,
    });
    const replaceGate = async (contents: string): Promise<void> => {
      const next = `${gatePath}.next`;
      await writeFile(next, contents);
      await rename(next, gatePath);
    };
    await replaceGate('{bad json');
    expect(await gate.refreshState?.()).toBe('unavailable');
    await replaceGate(JSON.stringify({ version: 2, enabled: false }));
    expect(await gate.refreshState?.()).toBe('unavailable');
    await replaceGate(JSON.stringify({ version: 1, enabled: false }));
    expect(await gate.refreshState?.()).toBe('disabled');
    await replaceGate(JSON.stringify({ version: 1, enabled: true }));
    expect(await gate.refreshState?.()).toBe('enabled');

    const { module } = createWatcherStoreModule({
      dataRoot: root,
      platform: 'linux',
      flushDirectory,
      withBotFenceLock: (_fences, runUnderFence) =>
        runUnderFence({ status: 'ok' }),
    });
    const runtime = createRuntimeProfileGraph({
      profile: 'core+worker',
      identity: {
        runtimeId: 'rt-test',
        hostId: 'host-test',
        authorityId: 'desktop',
      },
      phaseDeadlineMs: 1_000,
      principalFor: () => 'interface',
      modules: [module],
    });
    const dispatcher = runtime.dispatcher;
    const operations = runtime.operations;
    const acceptedStreams: Array<{
      readonly signal: AbortSignal;
      read: () => Promise<Uint8Array | null>;
      write: (chunk: Uint8Array) => Promise<void>;
      close: () => Promise<void>;
    }> = [];
    let listenerClosed = false;
    let wakeAccept: (() => void) | null = null;
    const notifyAccept = (): void => {
      const wake = wakeAccept;
      wakeAccept = null;
      wake?.();
    };
    let allowDesktopTag = true;
    const plane = serveCanopyDaemonControlPlane({
      binding: {
        listener: {
          address: { kind: 'unix-socket', path: join(root, 'cp.sock') },
          connections: async function* () {
            while (!listenerClosed) {
              if (acceptedStreams.length === 0) {
                await new Promise<void>((resolve) => {
                  wakeAccept = resolve;
                });
                continue;
              }
              const next = acceptedStreams.shift();
              if (next) yield next;
            }
          },
          close: (): Promise<void> => {
            listenerClosed = true;
            notifyAccept();
            return Promise.resolve();
          },
        },
        auth: { secret: 'test-secret', dataRootHash: '0'.repeat(64) },
      },
      dispatcher,
      operations,
      callerFor: () => ({
        principalId: 'local-desktop-user',
        authorityId: 'desktop',
        clientInstanceId: 'electron-main:watcher-store',
        interfaceKind: 'desktop',
        grants: [
          'core.runtime.read',
          'core.client.manage',
          WATCHER_STORE_GRANT,
        ],
      }),
      dispatchTagPrincipalFor: () =>
        allowDesktopTag ? DESKTOP_DISPATCH_TAG_PRINCIPAL : undefined,
      buildVersion: 'test',
      onIdle: () => undefined,
    });

    type RpcMethod = `core.${string}.${string}` | `worker.${string}.${string}`;
    const connectClient = async (): Promise<{
      conn: Awaited<ReturnType<typeof createCanopyFramedConnection>>;
      rpc: (
        method: RpcMethod,
        params: Record<string, unknown>,
      ) => Promise<unknown>;
      onNotify: (
        fn: (method: string, params: Record<string, unknown>) => void,
      ) => void;
    }> => {
      const c2s = new PassThrough();
      const s2c = new PassThrough();
      const streamAbort = new AbortController();
      const c2sIter = c2s[Symbol.asyncIterator]();
      acceptedStreams.push({
        signal: streamAbort.signal,
        read: async (): Promise<Uint8Array | null> => {
          const item = await c2sIter.next();
          return item.done ? null : new Uint8Array(item.value as Buffer);
        },
        write: (chunk: Uint8Array): Promise<void> =>
          new Promise<void>((resolve, reject) => {
            s2c.write(Buffer.from(chunk), (err) =>
              err ? reject(err) : resolve(),
            );
          }),
        close: (): Promise<void> => {
          streamAbort.abort();
          c2s.end();
          s2c.end();
          return Promise.resolve();
        },
      });
      notifyAccept();
      const clientDuplex = new Duplex({
        read(): void {
          const chunk = s2c.read() as Buffer | null;
          if (chunk !== null) this.push(chunk);
        },
        write(chunk: Buffer, _enc, cb): void {
          c2s.write(chunk, cb);
        },
        final(cb): void {
          c2s.end(cb);
        },
      });
      s2c.on('readable', () => {
        let chunk = s2c.read() as Buffer | null;
        while (chunk !== null) {
          clientDuplex.push(chunk);
          chunk = s2c.read() as Buffer | null;
        }
      });
      s2c.on('end', () => {
        clientDuplex.push(null);
      });
      const conn = await createCanopyFramedConnection(clientDuplex, {
        role: 'client',
        auth: { secret: 'test-secret', dataRootHash: '0'.repeat(64) },
      });
      let nextId = 1;
      const inflight = new Map<
        number,
        { resolve: (v: unknown) => void; reject: (e: unknown) => void }
      >();
      const listeners: Array<
        (method: string, params: Record<string, unknown>) => void
      > = [];
      void (async (): Promise<void> => {
        try {
          while (!conn.signal.aborted) {
            const msg = await conn.receive();
            if ('id' in msg && typeof msg.id === 'number') {
              const entry = inflight.get(msg.id);
              if (!entry) continue;
              inflight.delete(msg.id);
              if ('error' in msg) entry.reject(msg.error);
              else if ('result' in msg) entry.resolve(msg.result);
            } else if ('method' in msg && typeof msg.method === 'string') {
              const params =
                typeof msg.params === 'object' && msg.params !== null
                  ? (msg.params as Record<string, unknown>)
                  : {};
              for (const fn of listeners) fn(msg.method, params);
            }
          }
        } catch {}
      })();
      const rpc = (
        method: RpcMethod,
        params: Record<string, unknown>,
      ): Promise<unknown> => {
        const id = nextId++;
        return new Promise((resolve, reject) => {
          inflight.set(id, { resolve, reject });
          void conn
            .send({ jsonrpc: '2.0', id, method, params })
            .catch((err: unknown) => {
              inflight.delete(id);
              reject(err instanceof Error ? err : new Error(String(err)));
            });
        });
      };
      await rpc('core.runtime.initialize', {
        client: {
          name: 'test-desktop',
          version: '1.0.0',
          protocolVersions: [1],
          capabilities: [],
        },
      });
      await rpc('core.client.lease.acquire', {
        clientInstanceId: `electron-main:watcher-store-${Math.random().toString(36).slice(2)}`,
        interfaceKind: 'desktop',
        label: 'Watcher Store Test',
        interactive: false,
        foreground: false,
        renewalIntervalMs: 30_000,
        _meta: {
          idempotencyKey: `lease-${Math.random().toString(36).slice(2)}`,
        },
      });
      return {
        conn,
        rpc,
        onNotify: (fn) => {
          listeners.push(fn);
        },
      };
    };

    try {
      const desktop = await connectClient();
      desktop.onNotify((method, params) => {
        if (
          method !== 'core.initiatedWork.watcher.store.admissionRequests.item'
        )
          return;
        const item = params.item as WatcherStoreAdmissionRequest;
        void desktop.rpc('core.initiatedWork.watcher.store.admission.respond', {
          requestId: item.requestId,
          outcome: 'admitted',
        });
      });
      await desktop.rpc('core.initiatedWork.watcher.store.admissionRequests', {
        cursor: null,
      });
      const commitRes = (await desktop.rpc(
        'core.initiatedWork.watcher.store.commit',
        {
          expectedCanonicalRevision: null,
          canonicalRows: [{ id: 'w-cp-stream' }],
          canonicalBotFences: [{ rowId: 'w-cp-stream', botId: 'bot--alpha' }],
          admissionToken: 'tok-cp-1',
        },
      )) as { canonicalRevision: string };
      expect(commitRes.canonicalRevision).toMatch(/^[a-f0-9]{64}$/);
      desktop.conn.close();

      allowDesktopTag = false;
      const untrusted = await connectClient();
      const untrustedEnd = new Promise<Record<string, unknown>>((resolve) => {
        untrusted.onNotify((method, params) => {
          if (
            method === 'core.initiatedWork.watcher.store.admissionRequests.end'
          ) {
            resolve(params);
          }
        });
      });
      await untrusted.rpc(
        'core.initiatedWork.watcher.store.admissionRequests',
        {
          cursor: null,
        },
      );
      await expect(untrustedEnd).resolves.toMatchObject({
        outcome: 'error',
        error: { kind: 'permission_denied' },
      });
      untrusted.conn.close();
    } finally {
      listenerClosed = true;
      notifyAccept();
      await plane.close();
    }

    const desktopPeer: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      authorityId: 'desktop',
      clientInstanceId: 'electron-main:watcher-store',
      interfaceKind: 'desktop',
      dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
      grants: [WATCHER_STORE_GRANT],
    };
    const sub1Abort = new AbortController();
    const sub2Abort = new AbortController();
    const sub1 = await dispatcher.openStream(
      'core.initiatedWork.watcher.store.admissionRequests',
      { cursor: null },
      {
        caller: desktopPeer,
        signal: sub1Abort.signal,
        onFrame: () => undefined,
      },
    );
    let requestArrived = (): void => undefined;
    const arrivedPromise = new Promise<void>((resolve) => {
      requestArrived = resolve;
    });
    const sub2 = await dispatcher.openStream(
      'core.initiatedWork.watcher.store.admissionRequests',
      { cursor: null },
      {
        caller: desktopPeer,
        signal: sub2Abort.signal,
        onFrame: (frame) => {
          if (frame.kind === 'item') requestArrived();
        },
      },
    );
    try {
      const startedAt = Date.now();
      const readNow = (await dispatcher.query(
        'core.initiatedWork.watcher.store.read',
        { scope: 'canonical' },
        { caller: desktopPeer },
      )) as { canonical: { revision: string | null } };
      const pendingCommit = dispatcher.instruction(
        'core.initiatedWork.watcher.store.commit',
        {
          expectedCanonicalRevision: readNow.canonical.revision,
          canonicalRows: [{ id: 'w-detach-fast' }],
          admissionToken: 'tok-detach-fast',
        },
        { caller: desktopPeer },
      );
      await arrivedPromise;
      sub2Abort.abort();
      sub2.close();
      await expect(pendingCommit).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: WATCHER_STORE_ERROR_CODES.admissionUnavailable,
        },
      });
      expect(Date.now() - startedAt).toBeLessThan(2_000);
    } finally {
      sub1Abort.abort();
      sub1.close();
      sub2Abort.abort();
      sub2.close();
    }

    let unblockHead = (): void => undefined;
    let markHeadEntered = (): void => undefined;
    const headEntered = new Promise<void>((resolve) => {
      markHeadEntered = resolve;
    });
    const blockedStore = new WatcherStore({
      dataRoot: root,
      platform: 'linux',
      flushDirectory,
      confirmAdmission: (): Promise<{ readonly outcome: 'admitted' }> =>
        new Promise((resolve) => {
          unblockHead = (): void => resolve({ outcome: 'admitted' });
          markHeadEntered();
        }),
    });
    const currentHead = await blockedStore.read('canonical', signal);
    const headCommit = blockedStore.commit(
      {
        expectedCanonicalRevision: currentHead.canonical?.revision ?? null,
        canonicalRows: [{ id: 'w-head-blocked' }],
        admissionToken: 'tok-head-blocked',
      },
      signal,
    );
    await headEntered;
    const oversizedRow = 'x'.repeat(WATCHER_STORE_MAX_FILE_BYTES + 128);
    await expect(
      blockedStore.commit(
        {
          expectedCanonicalRevision: null,
          canonicalRows: [{ id: 'w-too-big', blob: oversizedRow }],
        },
        signal,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    unblockHead();
    await headCommit;
  });

  it('restricts core.initiatedWork.watcher.store.* to the launching desktop peer with WATCHER_STORE_GRANT', async () => {
    const { module } = createWatcherStoreModule({
      dataRoot: root,
      platform: 'linux',
      flushDirectory,
    });
    const dispatcher = createCanopyDispatcher({
      profile: 'core+worker',
      definitions: module.definitions,
      handlers: module.handlers,
    });
    const desktopPeer: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      authorityId: 'desktop',
      clientInstanceId: 'electron-main:watcher-store',
      interfaceKind: 'desktop',
      dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
      grants: [WATCHER_STORE_GRANT],
    };
    const otherPeer: CanopyCallerDescriptor = {
      ...desktopPeer,
      dispatchTagPrincipal: 'remote-peer',
    };
    const ungranted: CanopyCallerDescriptor = {
      ...desktopPeer,
      grants: [],
    };

    expect(
      await dispatcher.query(
        'core.initiatedWork.watcher.store.read',
        { scope: 'both' },
        { caller: desktopPeer },
      ),
    ).toEqual({
      legacy: { revision: null, raw: null },
      canonical: { revision: null, rows: [] },
    });
    await expect(
      dispatcher.query(
        'core.initiatedWork.watcher.store.read',
        { scope: 'both' },
        { caller: otherPeer },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    await expect(
      dispatcher.query(
        'core.initiatedWork.watcher.store.read',
        { scope: 'both' },
        { caller: ungranted },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
  });
  it('validates WatcherScheduler and tick contract (CAN-9910 S3a-1)', async () => {
    const T0 = '2026-12-19T01:00:00Z';
    const NOW = Date.parse(T0);
    const k = 'owner.watcher.scheduler.tick' as const;
    const [rk, L] = ['watcher.scheduler.tick', 'local_watcher'] as const;
    const noop = (): void => undefined;
    const row = (id: string, at: string, st = 'active'): CanopyJsonValue => ({
      id,
      status: st,
      runtimeState: { kind: L, nextAttemptAt: at },
    });
    const wait = async (p: () => boolean): Promise<void> => {
      for (let i = 0; i < 60 && !p(); i += 1)
        await new Promise((r) => setTimeout(r, 5));
      expect(p()).toBe(true);
    };
    expect(WORKER_PIPELINE_OWNER_SCOPES).toContain('core:watchers');
    expect(WORKER_PIPELINE_OWNER_SERVED_REVISIONS[k]).toBe(1);
    expect(workerPipelineOwnerRequestRevision({ action: k })).toBe(1);
    expect(WORKER_PIPELINE_OWNER_RESULT_KIND[k]).toBe(rk);
    const req = { action: k, watcherIds: ['w1'], revision: 'a'.repeat(64) };
    expect(WorkerPipelineOwnerRequestSchema.parse(req)).toEqual(req);
    const okRes = { kind: rk, status: 'done', nextCheckInMs: 500 };
    expect(WorkerPipelineOwnerResultSchema.parse(okRes)).toEqual(okRes);
    expect(dueLocalWatcherIds(null, NOW)).toEqual([]);
    expect(dueLocalWatcherIds('{', NOW)).toEqual([]);
    const cRs = { kind: L, nextAttemptAt: T0, cancellationPending: {} };
    const ws = [
      row('d2', T0),
      row('d1', '2026-12-19T00:59:00Z', 'firing'),
      row('fut', '2026-12-19T01:05:00Z'),
      row('fin', T0, 'fired'),
      { id: 'c', status: 'active', runtimeState: cRs },
      { kind: 'admission_pending_watcher', watcher: row('w', T0) },
    ];
    const leg = JSON.stringify({ version: 1, updatedAt: T0, watchers: ws });
    expect(dueLocalWatcherIds(leg, NOW)).toEqual(['d1', 'd2']);
    let pres: 'attached' | 'detached' = 'detached';
    let [emit, rel, to] = [noop, noop, noop];
    let sig: AbortSignal | undefined;
    const ts: [() => void, number][] = [];
    const calls: string[][] = [];
    const warns: string[] = [];
    let next: WatcherSchedulerTickAnswer | 'hold' | 'err' | 'hang' = 'hold';
    const base = { dataRoot: root, platform: 'linux', flushDirectory };
    const { module, store, scheduler } = createWatcherStoreModule({
      ...base,
      scheduler: {
        host: {
          presence: () => pres,
          onPresenceChange: (f) => ((emit = f), noop),
          tick: (r, s) => {
            calls.push([...r.watcherIds]);
            sig = s;
            if (next === 'err') return Promise.reject(new Error('boom'));
            if (next === 'hang') return new Promise(noop);
            if (next !== 'hold') return Promise.resolve(next);
            const done = { status: 'done' as const };
            return new Promise((ok) => void (rel = (): void => ok(done)));
          },
        },
        options: {
          now: () => NOW,
          tickTimeoutMs: 999,
          backoffMinMs: 100,
          backoffMaxMs: 300,
          warn: (m) => void warns.push(m),
          setTimer: (r, ms) => (ms === 999 ? (to = r) : ts.push([r, ms]), noop),
        },
      },
    });
    const svc = module.services?.[0];
    expect(svc?.name).toBe('core.initiatedWork.watcherScheduler');
    expect(scheduler).toBeInstanceOf(WatcherScheduler);
    await svc?.start?.(signal);
    let lRev: string | null = null;
    const put = async (w: CanopyJsonValue): Promise<void> => {
      const legacy = { version: 1 as const, updatedAt: T0, watchers: [w] };
      const c = { expectedLegacyRevision: lRev, legacy };
      lRev = (await store.commit(c, signal)).legacyRevision;
    };
    const setPres = (p: 'attached' | 'detached'): void => ((pres = p), emit());
    const fire = async (a?: typeof next, f = ts.at(-1)?.[0]): Promise<void> => {
      if (a !== undefined) next = a;
      const n = ts.length;
      f?.();
      await wait(() => ts.length > n);
    };
    await put(row('w1', '2026-12-19T00:59:00Z'));
    expect(calls).toHaveLength(0);
    setPres('attached');
    await wait(() => calls.length === 1);
    expect(calls[0]).toEqual(['w1']);
    for (let i = 0; i < 2; i += 1) scheduler?.kick();
    await fire({ status: 'done', nextCheckInMs: 500 }, rel);
    await fire({ status: 'busy' });
    await fire({ status: 'not_ready' });
    await fire('err');
    await fire({ status: 'done', nextCheckInMs: 250 });
    expect(ts.map(([, ms]) => ms)).toEqual([500, 100, 200, 300, 250]);
    await put(row('w2', '2026-12-19T01:00:05Z'));
    await wait(() => ts.at(-1)?.[1] === 5_000);
    next = 'hang';
    await put(row('w3', T0));
    await wait(() => calls.length === 7);
    const s1 = sig;
    setPres('detached');
    setPres('attached');
    await wait(() => calls.length === 8);
    const s2 = sig;
    await fire(undefined, to);
    ts.at(-1)?.[0]();
    await wait(() => calls.length === 9);
    await svc?.stop?.[3]?.(signal);
    scheduler?.kick();
    expect(s1?.aborted && s2?.aborted && sig?.aborted).toBe(true);
    expect([ts.at(-1)?.[1], warns.length, ts.length]).toEqual([100, 2, 7]);
  });

  it('enforces peer grants, keyed idempotency, bounded holds, and delivery ack deduplication for watcher control and agent ops (CAN-9910)', async () => {
    let detachListener: (() => void) | undefined;
    const listWatchers = jest.fn(() =>
      Promise.resolve({
        accepted: true,
        report: '{"catalog":[]}',
      }),
    );
    const createWatchers = jest.fn(() =>
      Promise.resolve({
        accepted: true,
        report: '{"ok":true}',
      }),
    );
    const deleteWatchers = jest.fn(() =>
      Promise.resolve({
        accepted: true,
        report: '{"results":[]}',
      }),
    );
    const setFiringHold = jest.fn((): Promise<void> => Promise.resolve());
    const releaseFiringHold = jest.fn((): Promise<void> => Promise.resolve());
    const acknowledgeDelivery = jest.fn(() =>
      Promise.resolve({ acknowledged: true }),
    );
    const controlHost: WatcherControlHost = {
      listWatchers,
      createWatchers,
      deleteWatchers,
      setFiringHold,
      releaseFiringHold,
      acknowledgeDelivery,
      onOwnerDetach: (fn) => {
        detachListener = fn;
        return () => {
          detachListener = undefined;
        };
      },
    };
    const { module } = createWatcherStoreModule({
      dataRoot: root,
      platform: 'linux',
      flushDirectory,
      controlHost,
    });
    const dispatcher = createCanopyDispatcher({
      profile: 'core+worker',
      definitions: module.definitions,
      handlers: module.handlers,
    });
    const peer: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      authorityId: 'desktop',
      clientInstanceId: 'electron-main:watcher-control',
      interfaceKind: 'desktop',
      dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
      grants: [
        WATCHER_STORE_GRANT,
        CORE_INITIATED_WORK_WATCHER_GRANTS.read,
        CORE_INITIATED_WORK_WATCHER_GRANTS.write,
      ],
    };
    const recipient = {
      workspaceId: 'ws-1',
      worktreeId: 'wt-1',
      chatId: 'c-1',
    };

    await expect(
      dispatcher.query(
        'core.initiatedWork.watcher.list',
        { recipient, search: {} },
        { caller: { ...peer, grants: ['core.initiatedWork.read'] } },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    await expect(
      dispatcher.query(
        'core.initiatedWork.watcher.list',
        { recipient, search: {} },
        { caller: { ...peer, dispatchTagPrincipal: 'other-peer' } },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.firingHold.set',
        {
          scope: 'worktree',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
        },
        { caller: { ...peer, dispatchTagPrincipal: 'other-peer' } },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });

    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.create',
        {
          recipient,
          request: { kind: 'wakeup', delaySeconds: 60 },
          _meta: { idempotencyKey: 'k-missing-creator' },
        },
        { caller: peer, metadata: { idempotencyKey: 'k-missing-creator' } },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(createWatchers).not.toHaveBeenCalled();

    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.delete',
        {
          recipient,
          watcherIds: ['w-1'],
          _meta: { idempotencyKey: 'k-param' },
        },
        { caller: peer, metadata: { idempotencyKey: 'k-meta' } },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });

    createWatchers.mockRejectedValueOnce(
      new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.initiatedWork.watcher.unavailable',
        message: 'detached',
        retry: { kind: 'never' },
      }),
    );
    const createParams = {
      recipient,
      request: { kind: 'wakeup' as const, delaySeconds: 120 },
      createdBy: 'tool-1',
      chatTurn: true,
      _meta: { idempotencyKey: 'k-create-1' },
    };
    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.create',
        createParams,
        { caller: peer, metadata: { idempotencyKey: 'k-create-1' } },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.initiatedWork.watcher.unavailable',
      },
    });
    const first = await dispatcher.instruction(
      'core.initiatedWork.watcher.create',
      createParams,
      { caller: peer, metadata: { idempotencyKey: 'k-create-1' } },
    );
    const replayed = await dispatcher.instruction(
      'core.initiatedWork.watcher.create',
      createParams,
      { caller: peer, metadata: { idempotencyKey: 'k-create-1' } },
    );
    expect(first).toEqual({ accepted: true, report: '{"ok":true}' });
    expect(replayed).toEqual(first);
    expect(createWatchers).toHaveBeenCalledTimes(2);
    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.create',
        {
          ...createParams,
          request: { kind: 'wakeup', delaySeconds: 180 },
        },
        { caller: peer, metadata: { idempotencyKey: 'k-create-1' } },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });

    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.firingHold.set',
        {
          scope: 'worktree',
          projectId: '../bad',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
        },
        { caller: peer },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.delivery.acknowledge',
        {
          watcherId: '../bad',
          deliveryId: 'del-1',
          ok: true,
        },
        { caller: peer },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });

    expect(
      await dispatcher.instruction(
        'core.initiatedWork.watcher.delivery.acknowledge',
        {
          watcherId: 'watcher-1',
          deliveryId: 'del-1',
          stage: 'received',
          ok: true,
        },
        { caller: peer },
      ),
    ).toEqual({ ok: true, acknowledged: true });

    createWatchers.mockRejectedValueOnce(
      new CanopyOperationError({
        kind: 'cancelled',
        message: 'Cancelled before dispatch.',
        retry: { kind: 'never' },
      }),
    );
    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.create',
        {
          recipient,
          request: { kind: 'wakeup', delaySeconds: 120 },
          createdBy: 'tool-call-cancel',
          chatTurn: true,
          _meta: { idempotencyKey: 'k-create-cancel' },
        },
        { caller: peer, metadata: { idempotencyKey: 'k-create-cancel' } },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
    createWatchers.mockResolvedValueOnce({
      accepted: true,
      report: '{"ok":"retried"}',
    });
    expect(
      await dispatcher.instruction(
        'core.initiatedWork.watcher.create',
        {
          recipient,
          request: { kind: 'wakeup', delaySeconds: 120 },
          createdBy: 'tool-call-cancel',
          chatTurn: true,
          _meta: { idempotencyKey: 'k-create-cancel' },
        },
        { caller: peer, metadata: { idempotencyKey: 'k-create-cancel' } },
      ),
    ).toEqual({ accepted: true, report: '{"ok":"retried"}' });

    const callsBeforeUnknown = createWatchers.mock.calls.length;
    createWatchers.mockRejectedValueOnce(
      new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.runtime.outcomeUnknown',
        message: 'Outcome unknown after dispatch.',
        retry: { kind: 'never' },
      }),
    );
    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.create',
        {
          recipient,
          request: { kind: 'wakeup', delaySeconds: 180 },
          createdBy: 'tool-call-unknown',
          chatTurn: true,
          _meta: { idempotencyKey: 'k-create-unknown' },
        },
        { caller: peer, metadata: { idempotencyKey: 'k-create-unknown' } },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', code: 'core.runtime.outcomeUnknown' },
    });
    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.create',
        {
          recipient,
          request: { kind: 'wakeup', delaySeconds: 180 },
          createdBy: 'tool-call-unknown',
          chatTurn: true,
          _meta: { idempotencyKey: 'k-create-unknown' },
        },
        { caller: peer, metadata: { idempotencyKey: 'k-create-unknown' } },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', code: 'core.runtime.outcomeUnknown' },
    });
    expect(createWatchers).toHaveBeenCalledTimes(callsBeforeUnknown + 1);

    const createCallsBeforeMetaRetry = createWatchers.mock.calls.length;
    const createMetaParams = {
      recipient,
      request: { kind: 'wakeup' as const, delaySeconds: 60 },
      createdBy: 'tool-meta-retry',
      chatTurn: true,
      _meta: {
        idempotencyKey: 'k-meta-retry-1',
        traceparent: '00-11111111111111111111111111111111-1111111111111111-01',
      },
    };
    const firstMetaCreate = await dispatcher.instruction(
      'core.initiatedWork.watcher.create',
      createMetaParams,
      { caller: peer, metadata: { idempotencyKey: 'k-meta-retry-1' } },
    );
    const secondMetaCreate = await dispatcher.instruction(
      'core.initiatedWork.watcher.create',
      {
        ...createMetaParams,
        _meta: {
          idempotencyKey: 'k-meta-retry-1',
          traceparent:
            '00-22222222222222222222222222222222-2222222222222222-01',
        },
      },
      { caller: peer, metadata: { idempotencyKey: 'k-meta-retry-1' } },
    );
    expect(secondMetaCreate).toEqual(firstMetaCreate);
    expect(createWatchers.mock.calls.length).toBe(
      createCallsBeforeMetaRetry + 1,
    );

    createWatchers.mockRejectedValueOnce(
      new CanopyOperationError({
        kind: 'resource_exhausted',
        message: 'owner queue full',
        retry: { kind: 'never' },
      }),
    );
    const scopeFullParams = {
      recipient,
      request: { kind: 'wakeup' as const, delaySeconds: 60 },
      createdBy: 'tool-scope-full',
      chatTurn: true,
      _meta: { idempotencyKey: 'k-scope-full-1' },
    };
    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.create',
        scopeFullParams,
        { caller: peer, metadata: { idempotencyKey: 'k-scope-full-1' } },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'resource_exhausted' } });
    expect(
      await dispatcher.instruction(
        'core.initiatedWork.watcher.create',
        scopeFullParams,
        { caller: peer, metadata: { idempotencyKey: 'k-scope-full-1' } },
      ),
    ).toEqual({ accepted: true, report: '{"ok":true}' });

    acknowledgeDelivery
      .mockResolvedValueOnce({ acknowledged: true })
      .mockResolvedValueOnce({ acknowledged: true })
      .mockResolvedValueOnce({ acknowledged: true })
      .mockResolvedValueOnce({ acknowledged: false });
    expect(
      await dispatcher.instruction(
        'core.initiatedWork.watcher.delivery.acknowledge',
        {
          watcherId: 'watcher-1',
          deliveryId: 'del-1',
          stage: 'completed',
          ok: false,
          error: 'renderer busy',
        },
        { caller: peer },
      ),
    ).toEqual({ ok: true, acknowledged: true });
    expect(
      await dispatcher.instruction(
        'core.initiatedWork.watcher.delivery.acknowledge',
        {
          watcherId: 'watcher-1',
          deliveryId: 'del-1',
          stage: 'received',
          ok: true,
        },
        { caller: peer },
      ),
    ).toEqual({ ok: true, acknowledged: true });
    expect(
      await dispatcher.instruction(
        'core.initiatedWork.watcher.delivery.acknowledge',
        {
          watcherId: 'watcher-1',
          deliveryId: 'del-1',
          stage: 'completed',
          ok: true,
        },
        { caller: peer },
      ),
    ).toEqual({ ok: true, acknowledged: true });
    expect(
      await dispatcher.instruction(
        'core.initiatedWork.watcher.delivery.acknowledge',
        {
          watcherId: 'watcher-1',
          deliveryId: 'del-1',
          stage: 'completed',
          ok: true,
        },
        { caller: peer },
      ),
    ).toEqual({ ok: true, acknowledged: false });
    expect(acknowledgeDelivery).toHaveBeenCalledTimes(5);

    for (let i = 0; i < MAX_HELD_CHAT_TARGETS - 1; i += 1) {
      await dispatcher.instruction(
        'core.initiatedWork.watcher.firingHold.set',
        {
          scope: 'worktree',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: `chat-${i}`,
        },
        { caller: peer },
      );
    }
    let resolveSlot512!: () => void;
    setFiringHold.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSlot512 = resolve;
        }),
    );
    const pending512 = dispatcher.instruction(
      'core.initiatedWork.watcher.firingHold.set',
      {
        scope: 'worktree',
        projectId: 'proj-1',
        worktreeId: 'wt-1',
        chatId: 'chat-511',
      },
      { caller: peer },
    );
    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.firingHold.set',
        {
          scope: 'worktree',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-512-concurrent-overflow',
        },
        { caller: peer },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'resource_exhausted' } });
    resolveSlot512();
    expect(await pending512).toEqual({ ok: true });

    setFiringHold.mockRejectedValueOnce(
      new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.initiatedWork.watcher.unavailable',
        message: 'transient error',
        retry: { kind: 'never' },
      }),
    );
    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.firingHold.set',
        {
          scope: 'worktree',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-0',
        },
        { caller: peer },
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.watcher.unavailable' },
    });
    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.firingHold.set',
        {
          scope: 'worktree',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-overflow',
        },
        { caller: peer },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'resource_exhausted' } });

    releaseFiringHold.mockRejectedValueOnce(
      new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.initiatedWork.watcher.unavailable',
        message: 'owner unavailable',
        retry: { kind: 'never' },
      }),
    );
    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.firingHold.release',
        {
          scope: 'worktree',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-0',
        },
        { caller: peer },
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.watcher.unavailable' },
    });
    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.firingHold.set',
        {
          scope: 'worktree',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-overflow-after-failed-release',
        },
        { caller: peer },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'resource_exhausted' } });

    releaseFiringHold.mockRejectedValueOnce(
      new CanopyOperationError({
        kind: 'resource_exhausted',
        message: 'owner scope full',
        retry: { kind: 'never' },
      }),
    );
    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.firingHold.release',
        {
          scope: 'worktree',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-0',
        },
        { caller: peer },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'resource_exhausted' } });
    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.firingHold.set',
        {
          scope: 'worktree',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-overflow-after-resource-exhausted-release',
        },
        { caller: peer },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'resource_exhausted' } });

    releaseFiringHold.mockRejectedValueOnce(
      new CanopyOperationError({
        kind: 'internal',
        message: 'owner release handler failed',
        retry: { kind: 'never' },
      }),
    );
    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.firingHold.release',
        {
          scope: 'worktree',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-0',
        },
        { caller: peer },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'internal' } });
    expect(
      await dispatcher.instruction(
        'core.initiatedWork.watcher.firingHold.set',
        {
          scope: 'worktree',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-0',
        },
        { caller: peer },
      ),
    ).toEqual({ ok: true });

    expect(
      await dispatcher.instruction(
        'core.initiatedWork.watcher.firingHold.release',
        {
          scope: 'worktree',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-0',
        },
        { caller: peer },
      ),
    ).toEqual({ ok: true });
    expect(
      await dispatcher.instruction(
        'core.initiatedWork.watcher.firingHold.set',
        {
          scope: 'worktree',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-replacement-slot',
        },
        { caller: peer },
      ),
    ).toEqual({ ok: true });
    let resolveOldRelease!: () => void;
    releaseFiringHold.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveOldRelease = resolve;
        }),
    );
    const oldRelease = dispatcher.instruction(
      'core.initiatedWork.watcher.firingHold.release',
      {
        scope: 'worktree',
        projectId: 'proj-1',
        worktreeId: 'wt-1',
        chatId: 'chat-replacement-slot',
      },
      { caller: peer },
    );
    expect(
      await dispatcher.instruction(
        'core.initiatedWork.watcher.firingHold.set',
        {
          scope: 'worktree',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-replacement-slot',
        },
        { caller: peer },
      ),
    ).toEqual({ ok: true });
    resolveOldRelease();
    expect(await oldRelease).toEqual({ ok: true });
    await expect(
      dispatcher.instruction(
        'core.initiatedWork.watcher.firingHold.set',
        {
          scope: 'worktree',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-513-must-fail',
        },
        { caller: peer },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'resource_exhausted' } });
    detachListener?.();
    expect(
      await dispatcher.instruction(
        'core.initiatedWork.watcher.firingHold.release',
        {
          scope: 'worktree',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-replacement-slot',
        },
        { caller: peer },
      ),
    ).toEqual({ ok: true });
    expect(releaseFiringHold).toHaveBeenCalledTimes(6);

    const noOwner = createWatcherStoreModule({
      dataRoot: root,
      platform: 'linux',
      flushDirectory,
    });
    const noOwnerDispatcher = createCanopyDispatcher({
      profile: 'core+worker',
      definitions: noOwner.module.definitions,
      handlers: noOwner.module.handlers,
    });
    await expect(
      noOwnerDispatcher.query(
        'core.initiatedWork.watcher.list',
        { recipient, search: {} },
        { caller: peer },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.initiatedWork.watcher.unavailable',
      },
    });
  });
});

describe('CAN-9912: core-daemon and the app share the hook run ledger', () => {
  const host: HookFiringHost = {
    pausedHookKeys: (): Promise<Set<string>> =>
      Promise.resolve(new Set<string>()),
    assertNotSplitLocked: (): void => undefined,
    assertStartAllowed: (): void => undefined,
    projectOwner: (): ReturnType<HookFiringHost['projectOwner']> =>
      Promise.resolve({ kind: 'personal' }),
    localAuthorityId: 'local',
  };

  const occurrence = {
    workspaceId: 'p',
    worktreeId: 'w',
    head: { source: 'github.pr', subject: 's', value: 'h1' },
    firings: [
      {
        hook: {
          hookKey: 'project:pr:create',
          triggerName: 'pr:create',
          target: 'project' as const,
        },
        occurrenceKey: 'github:acme/app#7:pr:create:2026-12-28T00:00:00.000Z',
        pullRequest: { repository: 'acme/app', number: 7 },
      },
    ],
  };

  let dir: string;
  let operations: OperationService;
  const open = (): OperationService =>
    new OperationService({
      openLedger: (): OperationLedger =>
        OperationLedger.open(join(dir, 'ledger.sqlite')),
    });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'daemon-hook-owner-'));
    operations = open();
  });
  afterEach(() => {
    operations.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('shares one ledger with the app, which keeps its own runs', async () => {
    new InitiatedWorkEngine({ operations, daemonOwned: true });
    await expect(
      operations.registerOwnerDomains(
        [
          {
            domain: 'core.initiatedWork',
            kinds: [CORE_INITIATED_WORK_RUN_KIND],
            restartClass: 'resumable',
          },
        ],
        { ownerRun: 'app-1' },
      ),
    ).resolves.toMatchObject({ resumed: false });
  });

  it.each([
    ['the app', 'core-daemon', false],
    ['core-daemon', 'the app', true],
  ])(
    'takes an occurrence %s already took only once',
    async (_first, _second, daemonFirst) => {
      const daemon = new HookFiring({
        engine: new InitiatedWorkEngine({ operations, daemonOwned: true }),
        host,
      });
      const app = new HookFiring({
        engine: new InitiatedWorkEngine({ operations }),
        host,
      });
      const [first, second] = daemonFirst ? [daemon, app] : [app, daemon];
      const [taken] = await first.acceptOccurrence(occurrence);
      const [again] = await second.acceptOccurrence(occurrence);
      expect(taken).toMatchObject({ status: 'accepted' });
      expect(again).toMatchObject({
        status: 'duplicate',
        operation: {
          operationId: taken.status === 'accepted' ? taken.operationId : '',
        },
      });
    },
  );

  it('keeps a live run when a new app takes over the ledger', async () => {
    const engine = new InitiatedWorkEngine({
      operations,
      daemonOwned: true,
      recoverableOrigins: ['hook'],
    });
    const resume = jest.fn();
    engine.registerResumer('hook', {
      targetKey: (): string => 't',
      resume,
      reconcile: jest.fn(),
    });
    let finish = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const execute = jest.fn(
      async (): Promise<InitiatedWorkExecution<number>> => {
        await gate;
        return {
          value: 1,
          result: { status: 'succeeded' as const, exitCode: 0, durationMs: 1 },
        };
      },
    );
    const run = engine.submit({
      origin: { kind: 'hook', sourceId: 'project:pr:create' },
      owner: { kind: 'system', id: 'local' },
      scope: { workspaceId: 'p', worktreeId: 'w' },
      targetKey: 't',
      gates: [],
      execute,
    });
    while (execute.mock.calls.length === 0)
      await new Promise((resolve) => setTimeout(resolve, 5));
    await operations.registerOwnerDomains([], { ownerRun: 'app-2' });
    await operations.whenReconciled();
    const [live] = engine.liveRuns();
    expect(await operations.get(live.operationId ?? '')).toMatchObject({
      kind: CORE_INITIATED_WORK_DAEMON_HOOK_RUN_KIND,
      status: 'running',
    });
    finish();
    await expect(run).resolves.toMatchObject({ disposition: 'ran' });
    expect(resume).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('resumes a run that was still waiting when core-daemon stopped, once', async () => {
    const before = new HookFiring({
      engine: new InitiatedWorkEngine({ operations, daemonOwned: true }),
      host,
    });
    const [taken] = await before.acceptOccurrence(occurrence);
    operations.close();
    operations = open();
    const engine = new InitiatedWorkEngine({
      operations,
      daemonOwned: true,
      recoverableOrigins: ['hook'],
    });
    const execute = jest.fn((): Promise<InitiatedWorkExecution<number>> =>
      Promise.resolve({
        value: 1,
        result: { status: 'succeeded' as const, exitCode: 0, durationMs: 1 },
      }),
    );
    engine.registerResumer('hook', {
      targetKey: (): string => 't',
      resume: (): Promise<InitiatedWorkResumption<number>> =>
        Promise.resolve({
          status: 'resume' as const,
          request: { gates: [], execute },
        }),
      reconcile: jest.fn(),
    });
    await operations.ready();
    const id = taken.status === 'accepted' ? taken.operationId : '';
    await expect(engine.waitForRun(id)).resolves.toMatchObject({
      status: 'completed',
    });
    await operations.registerOwnerDomains([], { ownerRun: 'app-3' });
    await operations.whenReconciled();
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe('CAN-9912: hooks core-daemon starts itself', () => {
  const DONE: CoreHookRunResult = {
    success: true,
    stopped: false,
    exitCode: 0,
    output: '',
    timedOut: false,
    durationMs: 3,
  };
  const occurrence = (
    id = '1',
    triggerName = 'pr:create',
  ): Parameters<DaemonHookStarts['firing']['acceptOccurrence']>[0] => ({
    workspaceId: 'p',
    worktreeId: 'w',
    head: { source: 'github.pr', subject: 's', value: id },
    firings: [
      {
        hook: {
          hookKey: `project:${triggerName}`,
          triggerName,
          target: 'project',
        },
        occurrenceKey: `github:acme/app#7:${triggerName}:${id}`,
        pullRequest: { repository: 'acme/app', number: 7 },
      },
    ],
  });

  let dir: string;
  let operations: OperationService;
  let starts: DaemonHookStarts;
  let ran: string[];
  let history: unknown[];
  let body: (owned: DaemonHookOwnedRun) => Promise<CoreHookRunResult>;
  let paused: Set<string> | null | Error;
  let held: boolean;
  let app: { attached: boolean; serves: boolean; listeners: Set<() => void> };
  let ports: DaemonHookStartsPorts;
  let announced: string[];

  const boot = (): void => {
    operations = new OperationService({
      openLedger: (): OperationLedger =>
        OperationLedger.open(join(dir, 'ledger.sqlite')),
    });
    starts = createDaemonHookStarts({
      operations,
      app: {
        attached: (): boolean => app.attached,
        servesHookStarts: (): boolean => app.attached && app.serves,
        onAttached: (listener): (() => void) => {
          app.listeners.add(listener);
          return (): void => void app.listeners.delete(listener);
        },
        runStarted: (run): (() => void) => {
          announced.push(run.runOperationId);
          return (): void => undefined;
        },
      },
      runs: {
        history: (): Promise<CoreHookRunHistoryResult> =>
          Promise.resolve({ runs: history as never }),
        startOwned: async (
          params: CoreHookRunStartParams,
          owned: DaemonHookOwnedRun,
        ): Promise<CoreHookRunStartResult> => {
          const admission = await owned.admit();
          if ('refused' in admission)
            return {
              runId: null,
              result: {
                ...DONE,
                success: false,
                stopped: true,
                output: admission.refused,
              },
            };
          owned.onStarted();
          ran.push(params.triggerName);
          return { runId: params.runId ?? null, result: await body(owned) };
        },
      },
      ports,
      onError: (): void => undefined,
      retry: { initialMs: 5, maxMs: 10, totalMs: 500 },
    });
  };
  const accept = async (id?: string, trigger?: string): Promise<string> => {
    const [taken] = await starts.firing.acceptOccurrence(
      occurrence(id, trigger),
    );
    if (taken.status === 'duplicate') return taken.operation.operationId;
    if (taken.status === 'keyReused') throw new Error('reused');
    return taken.operationId;
  };
  const finished = (id: string): Promise<OperationRecord> =>
    operations.waitForTerminal(id);
  const settle = (): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, 60));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'daemon-hook-starts-'));
    ran = [];
    history = [];
    announced = [];
    paused = new Set();
    held = false;
    app = { attached: false, serves: true, listeners: new Set() };
    body = (): Promise<CoreHookRunResult> => Promise.resolve(DONE);
    ports = {
      localAuthorityId: 'local',
      appGone: (): Promise<boolean> => Promise.resolve(true),
      held: (): Promise<boolean> => Promise.resolve(held),
      pausedHookKeys: (): Promise<Set<string> | null> =>
        paused instanceof Error
          ? Promise.reject(paused)
          : Promise.resolve(paused),
      projectOwner: (): ReturnType<DaemonHookStartsPorts['projectOwner']> =>
        Promise.resolve({ kind: 'personal' }),
      actions: (): ReturnType<DaemonHookStartsPorts['actions']> =>
        Promise.resolve([{ type: 'command', needsApp: false }]),
      settlePullRequest: (): Promise<void> => Promise.resolve(),
      trackedPullRequest: (): ReturnType<
        DaemonHookStartsPorts['trackedPullRequest']
      > => Promise.resolve({ repository: 'Acme/App', number: 7 }),
      childEnvironment: (): Promise<DaemonHookEnvironment> =>
        Promise.resolve({ childEnvironment: {} }),
      timeoutSeconds: (): Promise<number> => Promise.resolve(60),
    };
    boot();
  });
  afterEach(async () => {
    await starts.shutdown();
    operations.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('runs an accepted hook once and records it', async () => {
    const id = await accept();
    await expect(finished(id)).resolves.toMatchObject({
      status: 'completed',
      outcome: { disposition: 'ran', artifacts: [{ kind: 'runLog' }] },
    });
    expect(await accept()).toBe(id);
    await settle();
    expect(ran).toEqual(['pr:create']);
    expect(announced).toEqual([id]);
  });

  it('reads the pause list again right before the run', async () => {
    let release = (): void => undefined;
    body = (): Promise<CoreHookRunResult> =>
      new Promise((resolve) => {
        release = (): void => resolve(DONE);
      });
    const first = await accept('1', 'pr:create');
    while (ran.length === 0) await settle();
    const second = await accept('2', 'pr:merged');
    await settle();
    paused = new Set(['project:pr:merged']);
    release();
    await finished(first);
    await expect(finished(second)).resolves.toMatchObject({
      outcome: { disposition: 'skipped' },
    });
    expect(ran).toEqual(['pr:create']);
  });

  it('does not run a hook when the pause list cannot be read at run time', async () => {
    let release = (): void => undefined;
    body = (): Promise<CoreHookRunResult> =>
      new Promise((resolve) => {
        release = (): void => resolve(DONE);
      });
    const first = await accept('1', 'pr:create');
    while (ran.length === 0) await settle();
    const second = await accept('2', 'pr:merged');
    await settle();
    paused = new Error('EACCES');
    release();
    await finished(first);
    const { outcome } = await finished(second);
    expect(JSON.stringify(outcome)).toContain('could not be read');
    expect(ran).toEqual(['pr:create']);
  });

  it('waits while the worktree is locked, then runs', async () => {
    held = true;
    const id = await accept();
    await settle();
    expect(ran).toEqual([]);
    held = false;
    await expect(finished(id)).resolves.toMatchObject({ status: 'completed' });
    expect(ran).toEqual(['pr:create']);
  });

  it.each([
    ['an attached app that cannot serve them', true, false, true],
    ['an app that runs but has not attached', false, true, false],
  ])('leaves hooks to %s', async (_name, attached, serves, gone) => {
    app.attached = attached;
    app.serves = serves;
    ports = {
      ...ports,
      appGone: (): Promise<boolean> => Promise.resolve(gone),
    };
    await starts.shutdown();
    operations.close();
    boot();
    await expect(accept()).rejects.toThrow('The desktop app starts the hooks');
    expect(await operations.sourceHead('github.pr', 's')).toBeNull();
    expect((await operations.list({ limit: 10 })).items).toEqual([]);
  });

  it('refuses when an older app attaches while the hook is being accepted', async () => {
    ports = {
      ...ports,
      projectOwner: (): ReturnType<DaemonHookStartsPorts['projectOwner']> => {
        app.attached = true;
        app.serves = false;
        return Promise.resolve({ kind: 'personal' });
      },
    };
    await starts.shutdown();
    operations.close();
    boot();
    await expect(accept()).rejects.toThrow('The desktop app starts the hooks');
    expect((await operations.list({ limit: 10 })).items).toEqual([]);
  });

  it('holds a chat hook until an app that can launch it attaches', async () => {
    ports = {
      ...ports,
      actions: (): ReturnType<DaemonHookStartsPorts['actions']> =>
        Promise.resolve([{ type: 'chat', needsApp: true }]),
    };
    await starts.shutdown();
    operations.close();
    boot();
    const id = await accept();
    await settle();
    expect(ran).toEqual([]);
    app.attached = true;
    for (const listener of app.listeners) listener();
    await expect(finished(id)).resolves.toMatchObject({ status: 'completed' });
    expect(ran).toEqual(['pr:create']);
  });

  it('runs a waiting hook after a restart, once', async () => {
    held = true;
    const id = await accept();
    await settle();
    await starts.shutdown();
    operations.close();
    held = false;
    boot();
    await starts.recover();
    await expect(finished(id)).resolves.toMatchObject({ status: 'completed' });
    expect(await accept()).toBe(id);
    await settle();
    expect(ran).toEqual(['pr:create']);
  });

  it('does not run a hook again that was running when the service died', async () => {
    body = (): Promise<CoreHookRunResult> => new Promise(() => undefined);
    const id = await accept();
    while (ran.length === 0) await settle();
    operations.close();
    history = [{ runId: 'r', status: 'running' }];
    boot();
    await starts.recover();
    await expect(finished(id)).resolves.toMatchObject({ status: 'failed' });
    expect(ran).toEqual(['pr:create']);
  });

  it('keeps running when a new app connects', async () => {
    let release = (): void => undefined;
    body = (): Promise<CoreHookRunResult> =>
      new Promise((resolve) => {
        release = (): void => resolve(DONE);
      });
    const id = await accept();
    while (ran.length === 0) await settle();
    await operations.registerOwnerDomains([], { ownerRun: 'app-2' });
    await operations.whenReconciled();
    expect(await operations.get(id)).toMatchObject({ status: 'running' });
    release();
    await expect(finished(id)).resolves.toMatchObject({ status: 'completed' });
    expect(ran).toEqual(['pr:create']);
  });

  it('stops a waiting and a running hook of the worktree', async () => {
    body = (owned): Promise<CoreHookRunResult> =>
      new Promise((resolve) => {
        owned.signal.addEventListener('abort', () =>
          resolve({ ...DONE, success: false, stopped: true }),
        );
      });
    const first = await accept('1', 'pr:create');
    while (ran.length === 0) await settle();
    const second = await accept('2', 'pr:merged');
    expect(starts.hasRuns('p', 'w')).toBe(true);
    await starts.cancel({
      workspaceId: 'p',
      worktreeId: 'w',
      _meta: { idempotencyKey: 'k' },
    });
    await expect(finished(first)).resolves.toMatchObject({
      status: 'cancelled',
    });
    await expect(finished(second)).resolves.toMatchObject({
      status: 'cancelled',
    });
    await settle();
    expect(ran).toEqual(['pr:create']);
    expect(starts.hasRuns('p', 'w')).toBe(false);
  });

  it('does not run a hook for another pull request than the one it fired for', async () => {
    ports = {
      ...ports,
      trackedPullRequest: (): ReturnType<
        DaemonHookStartsPorts['trackedPullRequest']
      > => Promise.resolve({ repository: 'acme/app', number: 8 }),
    };
    await starts.shutdown();
    operations.close();
    boot();
    await expect(finished(await accept())).resolves.toMatchObject({
      status: 'failed',
    });
    expect(ran).toEqual([]);
  });
});
