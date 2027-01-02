import { standIn } from '../../../platform/testing';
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
import { duplexPair } from 'node:stream';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createCanopyFramedConnection } from '@canopy/core-transport';
import {
  CORE_HOOK_QUEUE_GRANTS,
  CORE_HOOK_QUEUE_STREAM_DEFINITIONS,
  CORE_HOOK_RUN_FIRING_REVISION,
  CORE_HOOK_RUN_GATE_OUTCOME_REVISION,
  CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS,
  CORE_HOOK_RUN_MANUAL_FIRING_REVISION,
  CORE_HOOK_RUN_SCHEMA_REVISIONS,
  CORE_INITIATED_WORK_RUN_KIND,
  CORE_INITIATED_WORK_WATCHER_GRANTS,
  CORE_INITIATED_WORK_HOOK_CHAT_KIND,
  CoreChatClaimClaimResultSchema,
  CoreHookQueueEnqueueResultSchema,
  CoreHookQueueHostRequestSchema,
  type CoreHookQueueHostAnswer,
  type CoreHookQueueHostRequest,
  CoreHookRunStartParamsSchema,
  type CoreHookRunStartParams,
  type CoreHookRunStartResult,
  WATCHER_STORE_GRANT,
  WATCHER_STORE_MAX_FILE_BYTES,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CanopyJsonValue,
  type OperationRecord,
  type WatcherStoreBotFence,
  WatcherStoreAdmissionRequestSchema,
  WatcherStoreReadResultSchema,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  createCanopyDispatcher,
  createRuntimeProfileGraph,
  DESKTOP_DISPATCH_TAG_PRINCIPAL,
  type CanopyDispatcher,
} from '../../../index';
import type { CanopyHandlerContext } from '../../../runtime/types';
import * as hosting from '../../agent/hosting';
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
import { githubPrStateSnapshotPaths } from '../../github/pr-state-store';
import { OperationService } from '../../operations';
import { OperationLedger } from '../../operations/ledger';
import { worktreeStorageKey } from '../../w5/worktree-storage-keys';
import {
  createDaemonHookQueue,
  type DaemonHookActionRequest,
  type DaemonHookHostActions,
  type DaemonHookPipelineRunner,
  type DaemonHookPipelineStart,
  type DaemonHookQueue,
} from '../daemon-hook-queue';
import type * as DaemonHookRunsModule from '../daemon-hook-runs';
import type {
  DaemonHookEnvironment,
  DaemonHookRunsService,
} from '../daemon-hook-runs';
import {
  createDaemonHookStarts,
  type DaemonHookStarts,
  type DaemonHookStartsPorts,
} from '../daemon-hook-starts';
import { InitiatedWorkEngine } from '../engine';
import { planHookAction } from '../hook-action-plan';
import { HookFiring } from '../hook-firing';
import { toPortableHookQueuePayload } from '../hook-queue-portable';
import { HookQueuePayloadStore } from '../hook-queue-store';
import {
  COMMAND_CHECK_LEASE_MS,
  type CommandWatcherHost,
  type CommandWatcherOutcome,
  type CommandWatcherResult,
} from '../unattended-command-watchers';
import { toWatcherRowChanges } from '../watcher-row-changes';
import {
  createWatcherStoreModule,
  dueLocalWatcherIds,
  MAX_HELD_CHAT_TARGETS,
  type WatcherControlHost,
  type WatcherSchedulerTickAnswer,
  type ConfirmWatcherAdmission,
  type WatcherStoreOptions,
  WATCHER_LEGACY_FILE_NAME,
  WatcherStore,
} from '../watcher-store';

const signal = new AbortController().signal;
const ownerAway = {
  payload: {
    kind: 'unavailable',
    code: 'core.initiatedWork.hookQueue.ownerUnavailable',
  },
};
const refused = (work: Promise<unknown>, expected: object): Promise<void> =>
  expect(work).rejects.toMatchObject(expected);
const containing = (text: string): unknown => expect.stringContaining(text);
const queued = { status: 'queued' };
const queueRefusal = {
  payload: {
    kind: 'failed_precondition',
    code: 'core.initiatedWork.hookQueue.refused',
  },
};
const stale = { status: 'stale' };
const ack = { status: 'ack' };
const denied = { payload: { kind: 'permission_denied' } };
const invalid = { payload: { kind: 'invalid_argument' } };
const desktop: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  authorityId: 'desktop',
  clientInstanceId: 'run-1',
  interfaceKind: 'desktop',
  dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
  grants: [
    CORE_HOOK_QUEUE_GRANTS.owner,
    WATCHER_STORE_GRANT,
    CORE_INITIATED_WORK_WATCHER_GRANTS.read,
    CORE_INITIATED_WORK_WATCHER_GRANTS.write,
  ],
};
let dir: string;

const settle = async (): Promise<void> => {
  for (let index = 0; index < 20; index++)
    await new Promise((resolve) => setImmediate(resolve));
};
const until = async (
  check: () => boolean | Promise<boolean>,
): Promise<void> => {
  for (let index = 0; index < 800 && !(await check()); index++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(await check()).toBe(true);
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hooks-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe('hook queue', () => {
  type Kind = 'chat' | 'pipeline';
  type Step = CoreHookQueueHostRequest['step'];
  type Asked = Extract<CoreHookQueueHostRequest, { requestId: string }>;
  interface Desktop {
    readonly items: CoreHookQueueHostRequest[];
    readonly steps: () => Step[];
    readonly asked: (step: Step, index?: number) => Promise<Asked>;
    readonly reply: (item: Asked, answer: object) => Promise<unknown>;
    readonly leave: () => void;
    busy: boolean;
  }
  let now: number;
  let operations: OperationService;
  let daemon: DaemonHookQueue;
  let dispatcher: CanopyDispatcher;
  let busy: () => boolean;
  let runId: string;
  let checkoutReads: (() => Promise<string>)[];

  const checkout = (): string => join(dir, 'checkout');
  const files = (): string => join(dir, 'initiated-work', 'hook-queue');
  const saved = (queueId: string): string => join(files(), `${queueId}.json`);
  const call = (
    name: string,
    params: unknown,
    clientInstanceId = 'run-1',
  ): Promise<unknown> => {
    const options = { caller: { ...desktop, clientInstanceId } };
    return name.endsWith('.lookup')
      ? dispatcher.query(`core.initiatedWork.${name}`, params, options)
      : dispatcher.instruction(`core.initiatedWork.${name}`, params, options);
  };

  function boot(): void {
    operations = new OperationService({
      openLedger: (): OperationLedger =>
        OperationLedger.open(join(dir, 'operations.sqlite'), {
          clock: () => now,
          retryWindowMs: 1_000,
        }),
      clock: (): number => now,
    });
    new InitiatedWorkEngine({ operations });
    daemon = createDaemonHookQueue({
      dataRoot: dir,
      operations,
      checkoutDir: () =>
        checkoutReads.shift()?.() ?? Promise.resolve(checkout()),
      hookVariablesWaitMs: 200,
    });
    const { definitions, handlers } = daemon.module;
    const requests = 'core.initiatedWork.queue.hostRequests';
    const open = handlers.streams[requests];
    dispatcher = createCanopyDispatcher({
      profile: 'core+worker',
      definitions,
      handlers: {
        ...handlers,
        streams: {
          [requests]: (params, context, sink) =>
            open(params, context, {
              ...sink,
              emit: (item) => (busy() ? null : sink.emit(item)),
            }),
        },
      },
    });
  }
  async function restart(prepare = (): void => undefined): Promise<void> {
    operations.close();
    boot();
    prepare();
    await operations.whenReconciled();
  }
  const hurryRetries = (): void => {
    const real = globalThis.setTimeout;
    jest
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((run: () => void, ms = 0): NodeJS.Timeout =>
        real(run, ms < 1_000 ? ms : 5),
      );
  };
  async function attach(
    ownerRun = 'run-1',
    revision?: number,
    chatRecovery: unknown = 'definitionSource',
    serves: object = {},
  ): Promise<Desktop> {
    const items: CoreHookQueueHostRequest[] = [];
    const abort = new AbortController();
    const me: Desktop = {
      items,
      busy: false,
      steps: () => items.map((item) => item.step),
      asked: async (step, index = 0) => {
        const found = (): Asked[] =>
          items.flatMap((item) =>
            item.step === step && 'requestId' in item ? [item] : [],
          );
        await until(() => found().length > index);
        return found()[index];
      },
      reply: ({ requestId, generation }, answer) =>
        call('queue.resume', { requestId, generation, answer }, ownerRun),
      leave: () => abort.abort(),
    };
    busy = (): boolean => me.busy;
    await dispatcher.openStream(
      'core.initiatedWork.queue.hostRequests',
      {
        ownerRun,
        ...(revision && { revision }),
        ...(chatRecovery !== null && { chatRecovery }),
        ...serves,
      },
      {
        caller: { ...desktop, clientInstanceId: ownerRun },
        signal: abort.signal,
        onFrame: (frame) => {
          if (frame.kind === 'item')
            items.push(CoreHookQueueHostRequestSchema.parse(frame.item));
        },
      },
    );
    return me;
  }

  const queueIdOf = (kind: Kind, index = 0): string =>
    kind === 'chat' ? `queued-hook-${runId}-${index}` : `workflow-${index}`;
  const chat = (index = 0, prompt = 'Private prompt'): object => {
    const chatId = `chat-hook-${runId}-${index}`;
    const userMessageId = `msg-hook-${runId}-${index}`;
    return {
      portable: 1,
      identity: { operationId: runId, actionIndex: index },
      ids: {
        chatId,
        userMessageId,
        queueId: queueIdOf('chat', index),
        hookInfoMessageId: `${userMessageId}-info`,
        unavailablePluginsMessageId: `${userMessageId}-unavailable`,
      },
      projectId: 'p',
      worktreeId: 'a',
      prompt,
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
      chatId,
      userMessageId,
    };
  };
  const workflow = (cwd: string, index = 0): object => ({
    identity: { operationId: runId, actionIndex: index },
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
    executionId: `exec-${index + 1}`,
    codexSpeed: 'standard',
    triggerSource: {
      kind: 'hook',
      hook_key: 'project:pr:create',
      hook_label: 'PR',
      trigger_name: 'pr:create',
      target: 'project',
      action_index: index,
      triggered_at: '2026-11-05T08:00:00Z',
    },
    enqueuedAt: '2026-11-05T08:00:00Z',
  });
  const request = (kind: Kind, index = 0, queueId?: string): object => ({
    kind,
    queueId: queueId ?? queueIdOf(kind, index),
    runOperationId: runId,
    actionIndex: index,
    scope: { workspaceId: 'p', worktreeId: 'a' },
    payload:
      kind === 'chat'
        ? { kind, chat: chat(index) }
        : toPortableHookQueuePayload(
            kind,
            workflow(join(checkout(), 'repos', 'r1'), index),
            checkout(),
          ),
  });
  const enqueue = async (
    kind: Kind,
    index = 0,
    ownerRun?: string,
  ): Promise<string> => {
    const { admission } = CoreHookQueueEnqueueResultSchema.parse(
      await call('queue.enqueue', request(kind, index), ownerRun),
    );
    if (admission.status !== 'queued') throw new Error('Expected new work');
    return admission.operationId;
  };
  const starting = (
    kind: Kind,
    operationId: string,
    ownerRun?: string,
  ): Promise<unknown> =>
    call(
      'queue.markStarting',
      { kind, operationId, queueId: queueIdOf(kind) },
      ownerRun,
    );
  const cancel = (id: string): Promise<unknown> =>
    operations.cancel(id, { reason: 'test', requestedBy: 'user' });
  const reaches = (
    id: string,
    status: OperationRecord['status'],
  ): Promise<void> =>
    until(async () => (await operations.get(id))?.status === status);
  const origin = {
    kind: 'hook' as const,
    sourceId: 'project:pr:create',
    context: { triggerName: 'pr:create' },
  };
  const ran = {
    status: 'started',
    outcome: { kind: 'pipeline', executionId: 'exec-1', result: 'started' },
  };
  const invalidated = {
    status: 'failed',
    error: { code: 'core.initiatedWork.hookQueue.invalidated' },
  };

  beforeEach(async () => {
    now = Date.parse('2026-11-05T08:00:00Z');
    busy = (): false => false;
    checkoutReads = [];
    boot();
    const { operation } = await operations.admit({
      kind: CORE_INITIATED_WORK_RUN_KIND,
      status: 'running',
      origin,
      owner: { kind: 'principal', id: 'local' },
      scope: { workspaceId: 'p', worktreeId: 'a' },
    });
    runId = operation.operationId;
  });
  afterEach(() => {
    jest.restoreAllMocks();
    operations.close();
  });

  it('answers only the attached desktop', async () => {
    expect(daemon.module.schemaRevisions).toEqual({
      'core.initiatedWork.queue.enqueue': 4,
      'core.initiatedWork.queue.hostRequests': 8,
      'core.initiatedWork.queue.resume': 5,
      'core.initiatedWork.queue.markStarting': 2,
    });
    expect(
      CORE_HOOK_QUEUE_STREAM_DEFINITIONS[
        'core.initiatedWork.queue.hostRequests'
      ].version,
    ).toBe(9);
    await refused(enqueue('chat'), ownerAway);
    await attach();
    await refused(
      call('queue.enqueue', request('chat'), 'another-client'),
      ownerAway,
    );
    await refused(
      dispatcher.instruction(
        'core.initiatedWork.queue.enqueue',
        request('chat'),
        { caller: { ...desktop, grants: [] } },
      ),
      denied,
    );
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

  it('keeps queued work private and inside its worktree, starts it once and leaves nothing behind', async () => {
    await attach();
    const chatId = await enqueue('chat');
    expect(JSON.stringify(await operations.get(chatId))).not.toContain(
      'Private prompt',
    );
    const force = {
      kind: 'chat',
      operationId: chatId,
      queueId: queueIdOf('chat'),
      forceRequestId: 'expired',
    };
    expect(await call('queue.markStarting', force)).toEqual({
      status: 'forceExpired',
    });
    expect(await operations.get(chatId)).toMatchObject(queued);
    expect(await starting('chat', chatId)).toEqual({ status: 'started' });
    await refused(call('queue.markStarting', force), queueRefusal);
    const id = await enqueue('pipeline');
    expect(await operations.get(id)).toMatchObject({
      status: 'queued',
      scope: { workspaceId: 'p', worktreeId: 'a' },
      origin,
      owner: { kind: 'principal', id: 'local' },
    });
    const file = await readFile(saved('workflow-0'), 'utf8');
    expect(file).not.toContain(checkout());
    expect(JSON.parse(file)).toMatchObject({
      payload: { location: { kind: 'worktree', path: 'repos/r1' } },
    });
    for (const wrong of [
      { kind: 'pipeline', queueId: 'other' },
      { kind: 'chat', queueId: 'workflow-0' },
    ])
      await refused(
        call('queue.markStarting', { operationId: id, ...wrong }),
        queueRefusal,
      );
    expect(await starting('pipeline', id)).toEqual({ status: 'started' });
    await call('queue.finish', {
      kind: 'pipeline',
      operationId: id,
      queueId: 'workflow-0',
      result: { kind: 'started', outcome: ran.outcome },
    });
    expect(await operations.get(id)).toMatchObject({ status: 'completed' });
    expect(await call('queue.enqueue', request('pipeline'))).toMatchObject({
      admission: { status: 'existing', operation: { status: 'completed' } },
    });
    expect(await readdir(files())).toEqual([`${queueIdOf('chat')}.json`]);
    expect(
      toPortableHookQueuePayload(
        'pipeline',
        workflow('/elsewhere/repo'),
        checkout(),
      ),
    ).toBeNull();
    const escaping: unknown = JSON.parse(
      JSON.stringify(request('pipeline', 1)).replace('repos/r1', '../escape'),
    );
    await refused(call('queue.enqueue', escaping), invalid);
  });

  it('keeps an accepted edit when the same work is queued again', async () => {
    await attach();
    const queueId = queueIdOf('chat');
    const both = await Promise.allSettled([
      call('queue.enqueue', request('chat')),
      call('queue.enqueue', request('chat', 1, queueId)),
    ]);
    expect(both).toMatchObject([
      { status: 'fulfilled', value: { admission: { status: 'queued' } } },
      { status: 'rejected' },
    ]);
    const edit = (revision: number, prompt: string): Promise<unknown> =>
      call('queue.edit', {
        queueId,
        runOperationId: runId,
        actionIndex: 0,
        revision,
        payload: chat(0, prompt),
      });
    await edit(3, 'Edited');
    await refused(edit(2, 'Older'), queueRefusal);
    expect(await call('queue.enqueue', request('chat'))).toMatchObject({
      admission: { status: 'existing' },
    });
    await restart();
    expect(await (await attach()).asked('resume')).toMatchObject({
      saved: { revision: 3, payload: { chat: { prompt: 'Edited' } } },
    });
  });

  it('queues nothing when the details or the entry cannot be saved', async () => {
    await attach();
    const full = new CanopyOperationError({
      kind: 'resource_exhausted',
      message: 'Disk full.',
      retry: { kind: 'never' },
    });
    jest.spyOn(operations, 'admit').mockRejectedValueOnce(full);
    await refused(enqueue('chat'), { payload: { kind: 'resource_exhausted' } });
    expect(await readdir(files())).toEqual([]);
    await rm(files(), { recursive: true });
    await writeFile(files(), '');
    await refused(enqueue('chat'), { payload: { kind: 'internal' } });
    expect(
      await call('queue.lookup', {
        kind: 'chat',
        queueId: queueIdOf('chat'),
        runOperationId: runId,
        actionIndex: 0,
      }),
    ).toEqual({ lookup: { status: 'none' } });
  });

  it('holds waiting work until a desktop attaches, then resumes each piece once, in order', async () => {
    await attach();
    const ids = [
      await enqueue('chat', 0),
      await enqueue('pipeline', 1),
      await enqueue('chat', 2),
    ];
    await restart();
    for (const id of ids)
      expect(await operations.get(id)).toMatchObject({
        status: 'paused',
        error: null,
        restart: { disposition: 'awaiting-resume' },
      });
    const first = await attach();
    const before = [
      await first.asked('resume'),
      await first.asked('resume', 1),
      await first.asked('resume', 2),
    ];
    expect(JSON.stringify(first.items)).not.toContain(checkout());
    first.leave();
    const next = await attach('run-2');
    for (const index of [0, 1, 2]) {
      const item = await next.asked('resume', index);
      expect(before.map(({ requestId }) => requestId)).toContain(
        item.requestId,
      );
      await refused(next.reply(item, ran), invalid);
      expect(await next.reply({ ...item, generation: 1 }, queued)).toEqual(
        stale,
      );
      expect(await next.reply(item, queued)).toEqual(ack);
    }
    for (const id of ids) {
      await reaches(id, 'queued');
      expect((await operations.ready()).statusBeforeRestart(id)).toBe('queued');
      expect(await operations.get(id)).toMatchObject({
        status: 'queued',
        restart: { disposition: 'resumed' },
      });
    }
    await until(() => next.items.length === 9);
    expect(next.steps()).toEqual([
      ...Array<string>(3).fill('reserve'),
      ...Array<string>(3).fill('resume'),
      ...Array<string>(3).fill('released'),
    ]);
    expect(
      next.items
        .slice(0, 3)
        .flatMap((item) =>
          'operationId' in item && item.kind === 'chat'
            ? [item.operationId]
            : [],
        ),
    ).toEqual([ids[0], ids[2]]);
  });

  it.each([
    ['started', ran, 'completed', ['reserve', 'reconcile', 'release']],
    ['lost', { status: 'lost' }, 'failed', ['reserve', 'reconcile', 'release']],
    [
      'never started',
      { status: 'not_started' },
      'queued',
      ['reserve', 'reconcile', 'resume', 'released'],
    ],
  ] as const)(
    'asks about a workflow that may have started before running it again: %s',
    async (_case, answer, status, steps) => {
      await attach();
      const id = await enqueue('pipeline');
      await starting('pipeline', id);
      await restart();
      expect(await operations.get(id)).toMatchObject({ status: 'paused' });
      const owner = await attach();
      await owner.reply(await owner.asked('reconcile'), answer);
      if (status === 'queued')
        await owner.reply(await owner.asked('resume'), { status });
      await reaches(id, status);
      await until(() => owner.items.length === steps.length);
      expect(owner.steps()).toEqual(steps);
    },
  );

  it.each([
    ['claimed', 'completed'],
    ['claimed, answered and since expired', 'completed'],
    ['claimed, though unreadable for a moment', 'completed'],
    ['claimed with other details', 'failed'],
    ['saved under another chat', 'failed'],
    ['never claimed', 'queued'],
  ] as const)(
    'starts a chat again only when it never started, while the desktop runs chats: %s',
    async (state, status) => {
      await attach();
      const id = await enqueue('chat');
      await starting('chat', id);
      const chatId = `chat-hook-${runId}-0`;
      const userMessageId = `msg-hook-${runId}-0`;
      if (state.startsWith('claimed')) {
        const other = state === 'claimed with other details';
        const claimChat = async (): Promise<
          ReturnType<typeof CoreChatClaimClaimResultSchema.parse>['claim']
        > =>
          CoreChatClaimClaimResultSchema.parse(
            await call('chatClaim.claim', {
              runOperationId: runId,
              chatId,
              userMessageId: other ? 'msg-other' : userMessageId,
              scope: { workspaceId: 'p', worktreeId: 'a' },
            }),
          ).claim;
        const claim = await claimChat();
        expect(claim.status).toBe('claimed');
        if (state.endsWith('expired')) {
          const finish = (named: string): Promise<unknown> =>
            call('chatClaim.finish', {
              claimOperationId: claim.claimOperationId,
              chatId: named,
              result: { kind: 'accepted', userMessageId },
            });
          await refused(finish('chat-other'), {
            payload: { code: 'core.initiatedWork.hookQueue.refused' },
          });
          await finish(chatId);
          expect(await claimChat()).toMatchObject({
            status: 'already_claimed',
            state: 'accepted',
          });
          now += 5_000;
        }
      } else if (state.startsWith('saved')) {
        const path = saved(queueIdOf('chat'));
        const text = await readFile(path, 'utf8');
        await writeFile(
          path,
          text.replaceAll(`"chatId":"${chatId}"`, '"chatId":"chat-other"'),
        );
      }
      jest
        .spyOn(hosting, 'isAgentDaemonHostingRequired')
        .mockReturnValueOnce(false);
      await restart(() => {
        if (!state.includes('unreadable')) return;
        hurryRetries();
        const lookup = operations.lookupReceipt.bind(operations);
        let failed = false;
        jest
          .spyOn(operations, 'lookupReceipt')
          .mockImplementation((kind, receipt) => {
            if (failed || kind !== CORE_INITIATED_WORK_HOOK_CHAT_KIND)
              return lookup(kind, receipt);
            failed = true;
            return Promise.reject(new Error('Read failed'));
          });
      });
      const owner = await attach();
      if (status === 'queued')
        await owner.reply(await owner.asked('resume'), { status });
      await reaches(id, status);
      await settle();
      expect(owner.steps()).toEqual(
        status === 'queued'
          ? ['reserve', 'resume', 'released']
          : ['reserve', 'release'],
      );
    },
  );

  const claimed = async (
    ownerRun = 'run-1',
  ): Promise<() => Promise<unknown>> => {
    const chatId = `chat-hook-${runId}-0`;
    const userMessageId = `msg-hook-${runId}-0`;
    const { claim } = CoreChatClaimClaimResultSchema.parse(
      await call(
        'chatClaim.claim',
        {
          runOperationId: runId,
          chatId,
          userMessageId,
          scope: { workspaceId: 'p', worktreeId: 'a' },
        },
        ownerRun,
      ),
    );
    const result = { kind: 'accepted', userMessageId };
    const { claimOperationId } = claim;
    return () =>
      call('chatClaim.finish', { claimOperationId, chatId, result }, ownerRun);
  };
  const chatOutcome = (result: string): object => ({
    kind: 'chat',
    chatId: `chat-hook-${runId}-0`,
    result,
  });

  it.each([
    ['started', 'saved', 'completed'],
    ['started', 'saved late', 'completed'],
    ['started', 'unreadable once', 'completed'],
    ['lost', 'unreadable once', 'queued'],
    ['lost', 'unfinished', 'queued'],
    ['not_started', 'unfinished', 'queued'],
  ] as const)(
    'keeps a chat that may have started until its fate is certain: the desktop says %s and the record is %s',
    async (says, record, status) => {
      await attach();
      const id = await enqueue('chat');
      await starting('chat', id);
      await restart();
      const first = await attach('run-2');
      const asked = await first.asked('reconcile');
      first.leave();
      await operations.whenReconciled();
      expect(await operations.get(id)).toMatchObject({
        status: 'paused',
        error: null,
      });
      const owner = await attach('run-2');
      const again = await owner.asked('reconcile');
      expect(again.requestId).toBe(asked.requestId);
      const accept = await claimed('run-2');
      if (says === 'started' && record !== 'saved late') await accept();
      if (record === 'unreadable once')
        jest
          .spyOn(daemon.claims, 'lookup')
          .mockRejectedValueOnce(new Error('Read failed'));
      await owner.reply(again, {
        status: says,
        ...(says === 'started' && { outcome: chatOutcome('started') }),
      });
      if (record !== 'saved' && says !== 'not_started') {
        await operations.whenReconciled();
        expect(await operations.get(id)).toMatchObject({ status: 'paused' });
        await daemon.queue.sweep();
        expect(await readFile(saved(queueIdOf('chat')), 'utf8')).toContain(
          'Private prompt',
        );
        if (record === 'saved late') await accept();
      }
      if (says === 'lost')
        await owner.reply(await owner.asked('reconcile', 1), {
          status: 'not_started',
        });
      if (status === 'queued')
        await owner.reply(await owner.asked('resume'), queued);
      await reaches(id, status);
      await until(() => /^released?$/.test(owner.steps().at(-1) ?? ''));
      expect(owner.steps()).toEqual([
        'reconcile',
        ...(says === 'lost' ? ['reconcile'] : []),
        ...(status === 'queued' ? ['resume', 'released'] : ['release']),
      ]);
    },
  );

  it('ends a queued chat as already started only once that start is confirmed', async () => {
    await attach();
    const id = await enqueue('chat');
    await starting('chat', id);
    const accept = await claimed();
    const finish = (): Promise<unknown> =>
      call('queue.finish', {
        kind: 'chat',
        operationId: id,
        queueId: queueIdOf('chat'),
        result: { kind: 'started', outcome: chatOutcome('already_started') },
      });
    await refused(finish(), {
      payload: { code: 'core.initiatedWork.hookQueue.refused' },
    });
    await accept();
    jest
      .spyOn(daemon.claims, 'lookup')
      .mockRejectedValueOnce(new Error('Read failed'));
    await refused(finish(), { payload: { kind: 'internal' } });
    expect(await operations.get(id)).toMatchObject({ status: 'running' });
    await finish();
    expect(await operations.get(id)).toMatchObject({ status: 'completed' });
  });

  it.each([[null], [true], ['uniqueSource']])(
    'never hands a waiting chat to a desktop too old to check it (%s)',
    async (recovery) => {
      await attach();
      const id = await enqueue('chat');
      await restart();
      const capable = await attach('run-2');
      const asked = await capable.asked('resume');
      capable.leave();
      await operations.whenReconciled();
      const older = await attach('run-3', undefined, recovery);
      await operations.recoverAgain(id);
      await settle();
      expect(older.items).toEqual([]);
      expect(await operations.get(id)).toMatchObject({ status: 'paused' });
      expect(await readFile(saved(queueIdOf('chat')), 'utf8')).toContain(
        'Private prompt',
      );
      older.leave();
      const current = await attach('run-4');
      const replay = await current.asked('resume');
      expect(replay.requestId).toBe(asked.requestId);
      expect(current.steps()).toEqual(['reserve', 'resume']);
      await current.reply(replay, {
        status: 'invalidated',
        message: 'Hook removed',
      });
      await reaches(id, 'failed');
      await until(async () => (await readdir(files())).length === 0);
    },
  );

  it.each(['details', 'state', 'receipt', 'worktree'] as const)(
    'retries work whose %s could not be read for a moment, without another restart',
    async (unread) => {
      const failure = Object.assign(new Error('Read failed'), { code: 'EIO' });
      let failures = 0;
      const fail = (): Promise<never> => {
        failures += 1;
        return Promise.reject(failure);
      };
      await attach();
      const id = await enqueue('pipeline');
      if (unread === 'worktree') {
        const path = saved('workflow-0');
        const text = await readFile(path, 'utf8');
        const payload = workflow(join(checkout(), 'repos', 'r1'));
        await writeFile(path, JSON.stringify({ ...JSON.parse(text), payload }));
      }
      const before = await readFile(saved('workflow-0'), 'utf8');
      await restart();
      hurryRetries();
      if (unread === 'details')
        jest
          .spyOn(HookQueuePayloadStore.prototype, 'read')
          .mockImplementationOnce(fail);
      else if (unread === 'worktree') checkoutReads = [fail];
      else
        jest
          .spyOn(
            operations,
            unread === 'state' ? 'statusBeforeRestart' : 'lookupReceipt',
          )
          .mockImplementationOnce(fail);
      const owner = await attach();
      const resume = await owner.asked('resume');
      expect(failures).toBe(1);
      expect(await operations.get(id)).toMatchObject({
        status: 'paused',
        error: null,
      });
      await daemon.queue.sweep();
      await owner.reply(resume, queued);
      await reaches(id, 'queued');
      expect(owner.steps()).toEqual(['reserve', 'resume', 'released']);
      expect(await readFile(saved('workflow-0'), 'utf8')).toBe(before);
    },
  );

  it('cancels work that cannot be read, which holds up nothing behind it and never comes back', async () => {
    await attach();
    const id = await enqueue('pipeline');
    await enqueue('pipeline', 1);
    await restart();
    const read = operations.statusBeforeRestart.bind(operations);
    const unread = jest
      .spyOn(operations, 'statusBeforeRestart')
      .mockImplementation((key) =>
        key === id ? Promise.reject(new Error('Read failed')) : read(key),
      );
    const owner = await attach();
    expect(await owner.asked('resume')).toMatchObject({
      queueId: 'workflow-1',
    });
    const cancelling = cancel(id);
    await owner.reply(await owner.asked('cancel'), { status: 'cancelled' });
    await cancelling;
    unread.mockRestore();
    expect(await operations.get(id)).toMatchObject({ status: 'cancelled' });
    await until(async () => (await readdir(files())).length === 1);
    await restart();
    const back = await attach();
    expect(await back.asked('resume')).toMatchObject({ queueId: 'workflow-1' });
    expect(back.steps()).toEqual(['reserve', 'resume']);
  });

  it('keeps work whose saved file is blocked, and runs it once the file is repaired', async () => {
    await attach();
    const id = await enqueue('chat');
    const path = saved(queueIdOf('chat'));
    await rename(path, `${path}.backup`);
    await mkdir(path);
    await restart();
    const owner = await attach();
    await until(() => owner.steps().includes('release'));
    expect(await operations.get(id)).toMatchObject({ status: 'paused' });
    await rm(path, { recursive: true });
    await rename(`${path}.backup`, path);
    await restart();
    const back = await attach();
    const resume = await back.asked('resume');
    expect(resume).toMatchObject({
      saved: { payload: { chat: { prompt: 'Private prompt' } } },
    });
    await back.reply(resume, queued);
    await reaches(id, 'queued');
  });

  it.each([
    ['its records first', true],
    ['its requests first', false],
  ])(
    'asks a relaunched desktop once about work it was already asked about, when it opens %s',
    async (_name, recordsFirst) => {
      await attach();
      const id = await enqueue('pipeline');
      await restart();
      await operations.runAsOwner('run-1');
      const first = await attach();
      await first.asked('resume');
      first.leave();
      if (recordsFirst) await operations.runAsOwner('run-2');
      const next = await attach('run-2');
      if (!recordsFirst) {
        await settle();
        await operations.runAsOwner('run-2');
      }
      await settle();
      const resume = await next.asked('resume');
      expect(next.steps()).toEqual(['reserve', 'resume']);
      await next.reply(resume, queued);
      await reaches(id, 'queued');
      expect(await readdir(files())).toEqual(['workflow-0.json']);
      expect(
        await call(
          'queue.markStarting',
          { kind: 'pipeline', operationId: id, queueId: 'workflow-0' },
          'run-2',
        ),
      ).toEqual({ status: 'started' });
    },
  );

  describe('when only the background service restarts', () => {
    const restartAlone = async (): Promise<void> => {
      operations.close();
      boot();
      await operations.runAsOwner('main-2');
      await operations.whenReconciled();
    };
    async function askedBefore(): Promise<[string, Desktop]> {
      await operations.runAsOwner('main-1');
      await attach();
      const id = await enqueue('pipeline');
      operations.close();
      boot();
      await operations.runAsOwner('main-2');
      const owner = await attach('run-2');
      await owner.asked('resume');
      return [id, owner];
    }

    it.each(['queued', 'running'])(
      'asks the same desktop once about a waiting workflow, and leaves its %s chat alone',
      async (status) => {
        const [id] = await askedBefore();
        const chatId = await enqueue('chat', 0, 'run-2');
        if (status === 'running') await starting('chat', chatId, 'run-2');
        const before = await operations.get(chatId);
        expect(before).toMatchObject({ status });
        await restartAlone();
        const owner = await attach('run-2');
        await owner.reply(await owner.asked('resume'), queued);
        await until(() => owner.items.length === 3);
        expect(owner.steps()).toEqual(['reserve', 'resume', 'released']);
        expect(await operations.get(id)).toMatchObject(queued);
        owner.leave();
        const back = await attach('run-2');
        await settle();
        expect(back.items).toEqual([]);
        expect(await operations.get(chatId)).toEqual(before);
      },
    );

    it('finishes a cancel of a waiting workflow that the desktop had not answered', async () => {
      const [id, before] = await askedBefore();
      const unanswered = refused(cancel(id), {
        name: 'OperationOwnerCancelUnavailableError',
      });
      await before.asked('cancel');
      before.leave();
      await unanswered;
      expect(await operations.get(id)).toMatchObject({
        status: 'paused',
        cancellation: { requestedBy: 'user' },
      });
      await restartAlone();
      const owner = await attach('run-2');
      await owner.reply(await owner.asked('cancel'), { status: 'cancelled' });
      await reaches(id, 'cancelled');
      expect(owner.steps()).not.toContain('released');
      await until(async () => (await readdir(files())).length === 0);
    });
  });

  it.each<[string, (path: string) => Promise<unknown>, boolean]>([
    ['are damaged', (path): Promise<void> => writeFile(path, '{'), false],
    ['are missing', (path): Promise<void> => rm(path), false],
    [
      'come from a newer version',
      (path): Promise<void> => writeFile(path, '{"version":2,"future":"data"}'),
      true,
    ],
    [
      'name another action',
      async (path): Promise<void> =>
        writeFile(
          path,
          (await readFile(path, 'utf8')).replace(
            /"actionIndex":0(,"revision")/,
            '"actionIndex":1$1',
          ),
        ),
      false,
    ],
    [
      'name a folder outside the worktree',
      async (path): Promise<void> =>
        writeFile(
          path,
          JSON.stringify({
            ...JSON.parse(await readFile(path, 'utf8')),
            payload: workflow('/elsewhere/repo'),
          }),
        ),
      false,
    ],
  ])('never runs work whose saved details %s', async (_case, spoil, kept) => {
    await attach();
    const id = await enqueue('pipeline');
    await spoil(saved('workflow-0'));
    const spoiled = kept
      ? await readFile(saved('workflow-0'), 'utf8')
      : undefined;
    await restart();
    const owner = await attach();
    await settle();
    expect(await operations.get(id)).toMatchObject(invalidated);
    expect(owner.steps()).toEqual(['reserve', 'release']);
    if (kept) expect(await readFile(saved('workflow-0'), 'utf8')).toBe(spoiled);
  });

  it('still runs work an older version saved with a full path', async () => {
    await attach();
    await enqueue('pipeline');
    const path = saved('workflow-0');
    await writeFile(
      path,
      JSON.stringify({
        ...JSON.parse(await readFile(path, 'utf8')),
        payload: workflow(join(checkout(), 'repos', 'r1')),
      }),
    );
    await restart();
    const resume = await (await attach()).asked('resume');
    expect(resume).toMatchObject({
      saved: {
        payload: { pipeline: { location: { path: 'repos/r1' } } },
      },
    });
    expect(JSON.stringify(resume)).not.toContain('allowPipelineConcurrency');
  });

  it('keeps the details until the end of the work is recorded, and clears leftovers', async () => {
    await attach();
    const id = await enqueue('pipeline');
    await enqueue('chat');
    const text = await readFile(saved(queueIdOf('chat')), 'utf8');
    await writeFile(
      saved('orphan'),
      text.replaceAll(queueIdOf('chat'), 'orphan'),
    );
    await restart();
    const ledger = await operations.ready();
    const finish = ledger.finish.bind(ledger);
    jest.spyOn(ledger, 'finish').mockImplementation((operationId, terminal) => {
      if (operationId === id) throw new Error('disk full');
      return finish(operationId, terminal);
    });
    const gone = { status: 'invalidated', message: 'The target is gone.' };
    const owner = await attach();
    const askedFor = async (from: Desktop): Promise<Asked> => {
      const items = [await from.asked('resume'), await from.asked('resume', 1)];
      return items[
        items.findIndex((i) => 'queueId' in i && i.queueId === 'workflow-0')
      ];
    };
    await owner.reply(await askedFor(owner), gone);
    await until(async () => !(await readdir(files())).includes('orphan.json'));
    expect((await readdir(files())).sort()).toEqual(
      [`${queueIdOf('chat')}.json`, 'workflow-0.json'].sort(),
    );
    expect(await operations.get(id)).toMatchObject({ status: 'paused' });
    await restart();
    const back = await attach();
    await back.reply(await askedFor(back), gone);
    await reaches(id, 'failed');
    await until(async () => (await readdir(files())).length === 1);
  });

  it('keeps the details of work queued while leftovers are cleared', async () => {
    await attach();
    await enqueue('chat');
    const path = saved(queueIdOf('chat', 1));
    const text = await readFile(saved(queueIdOf('chat')), 'utf8');
    await writeFile(
      path,
      text.replaceAll('-0"', '-1"').replaceAll('Index":0', 'Index":1'),
    );
    await restart();
    const clearing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const lookup = operations.lookupReceipt.bind(operations);
    jest
      .spyOn(operations, 'lookupReceipt')
      .mockImplementation(async (...args) => {
        const found = await lookup(...args);
        if (JSON.stringify(args).includes(queueIdOf('chat', 1))) {
          clearing.resolve();
          await release.promise;
        }
        return found;
      });
    await attach();
    await clearing.promise;
    const queueing = enqueue('chat', 1);
    await settle();
    release.resolve();
    await queueing;
    await settle();
    expect(await readFile(path, 'utf8')).toContain('Private prompt');
  });

  it('asks a new desktop again when the last one left before its answer was used', async () => {
    await attach();
    const id = await enqueue('pipeline');
    await restart();
    const first = await attach();
    await first.asked('resume');
    first.leave();
    await operations.whenReconciled();
    const back = await attach();
    const answered = await back.asked('resume');
    await back.reply(answered, queued);
    back.leave();
    const next = await attach('run-2');
    const again = await next.asked('resume');
    expect(again.requestId).not.toBe(answered.requestId);
    await next.reply(again, queued);
    await reaches(id, 'queued');
  });

  it('lets the desktop refuse a cancel, cancels waiting work itself, and never brings it back', async () => {
    const owner = await attach();
    const id = await enqueue('pipeline');
    const cancelling = expect(cancel(id)).rejects.toThrow('Already started.');
    await owner.reply(await owner.asked('cancel'), {
      status: 'cancel_refused',
      message: 'Already started.',
    });
    await cancelling;
    owner.leave();
    await cancel(id);
    expect((await attach()).steps()).toEqual(['cancelled']);
    now += 5_000;
    (await operations.ready()).compact();
    await restart();
    const back = await attach();
    expect(await call('queue.enqueue', request('pipeline'))).toMatchObject({
      admission: { status: 'existing', operation: { status: 'cancelled' } },
    });
    await settle();
    expect(back.steps()).toEqual([]);
  });

  it.each([
    ['cancelled', { status: 'cancelled' }],
    ['running', { status: 'cancel_refused', message: 'It started.' }],
  ] as const)(
    'does not claim a cancel the desktop never answered, and records %s once it does',
    async (status, answer) => {
      const owner = await attach();
      const id = await enqueue('pipeline');
      await starting('pipeline', id);
      const unknown = { name: 'OperationOwnerCancelUnavailableError' };
      const cancelling = expect(cancel(id)).rejects.toMatchObject(unknown);
      const asked = await owner.asked('cancel');
      owner.leave();
      await cancelling;
      await refused(cancel(id), unknown);
      expect(await operations.get(id)).toMatchObject({
        status: 'running',
        cancellation: { requestedBy: 'user' },
      });
      const back = await attach();
      const again = await back.asked('cancel');
      expect(again.requestId).toBe(asked.requestId);
      await back.reply(again, answer);
      await until(async () => {
        const current = await operations.get(id);
        return (
          current?.status === status &&
          !(status === 'running' && current.cancellation)
        );
      });
    },
  );

  it('says so when a cancel cannot reach the desktop', async () => {
    await attach();
    const id = await enqueue('chat');
    await restart();
    await expect(cancel(id)).rejects.toThrow('Nothing running here can cancel');
    expect(await operations.get(id)).toMatchObject({
      status: 'paused',
      cancellation: null,
    });
    const owner = await attach();
    await owner.reply(await owner.asked('resume'), queued);
    await reaches(id, 'queued');
    const queueId = queueIdOf('chat');
    const cancelling = refused(
      call('queue.chat.cancel', { queueId }),
      ownerAway,
    );
    await owner.asked('cancel');
    owner.leave();
    await cancelling;
  });

  it.each([
    ['chat', stale, []],
    ['pipeline', ack, ['released']],
  ] as const)(
    'frees what the desktop held for a %s once when it ends before the desktop answers',
    async (kind, answer, after) => {
      await attach();
      const id = await enqueue(kind);
      await restart();
      const owner = await attach();
      const resume = await owner.asked('resume');
      await operations.finish(id, { status: 'cancelled' });
      const ended = ['reserve', 'resume', 'cancelled', 'release'];
      await until(() => owner.items.length === ended.length);
      expect(await owner.reply(resume, queued)).toEqual(answer);
      await operations.whenReconciled();
      await settle();
      expect(owner.steps()).toEqual([...ended, ...after]);
      owner.leave();
      expect((await attach('run-2')).items).toEqual([]);
    },
  );

  it('releases a desktop from work that ended while it was away', async () => {
    await attach();
    const unasked = await enqueue('pipeline', 0);
    const asked = await enqueue('pipeline', 1);
    await restart();
    const first = await attach();
    await first.asked('resume', 1);
    first.leave();
    await settle();
    await operations.finish(asked, { status: 'cancelled' });
    const back = await attach();
    for (const item of [
      await back.asked('resume'),
      await back.asked('resume', 1),
    ])
      await back.reply(item, queued);
    await until(
      () => back.steps().filter((step) => step === 'released').length === 2,
    );
    expect(await operations.get(asked)).toMatchObject({ status: 'cancelled' });
    await reaches(unasked, 'queued');
    await restart();
    await operations.finish(unasked, { status: 'cancelled' });
    const last = await attach();
    await settle();
    expect(last.steps()).toEqual(['reserve', 'cancelled', 'release']);
  });

  describe('asks the desktop to launch a hook action', () => {
    const action = (
      kind: DaemonHookActionRequest['kind'],
    ): DaemonHookActionRequest => ({
      kind,
      runOperationId: 'op-run',
      actionIndex: 1,
      runId: 'log-1',
      hookKey: 'project:pr:create',
      scope: { workspaceId: 'p', worktreeId: 'a' },
    });
    const finished = (output?: string): object => ({
      status: 'finished',
      result: {
        success: true,
        exitCode: 0,
        timedOut: false,
        durationMs: 5,
        ...(output !== undefined && { output }),
      },
      lines: [],
    });
    const lines = (sequence: number, ...text: string[]): object => ({
      status: 'terminalOutput',
      sequence,
      lines: text,
    });
    const ask = (
      kind: DaemonHookActionRequest['kind'],
      onOutput?: Parameters<DaemonHookHostActions['ask']>[2],
      stop = signal,
    ): Promise<CoreHookQueueHostAnswer> =>
      daemon.hostActions.ask(action(kind), stop, onOutput);

    it('only when that desktop version can', async () => {
      for (const [kind, revision, served] of [
        ['chat', undefined, false],
        ['chat', 2, true],
        ['terminal', 2, false],
        ['terminal', 3, true],
      ] as const) {
        const owner = await attach('run-1', revision);
        expect(daemon.hostActions.available(kind)).toBe(served);
        const asked = ask(kind);
        if (!served) {
          await refused(asked, ownerAway);
          expect(owner.items).toEqual([]);
          continue;
        }
        const answer = finished(kind === 'terminal' ? 'raw' : undefined);
        const item = await owner.asked('hookAction');
        expect(item).toMatchObject(action(kind));
        if (kind === 'chat')
          for (const wrong of [
            { status: 'queued' },
            lines(0, 'x'),
            finished('raw'),
          ])
            await refused(owner.reply(item, wrong), invalid);
        expect(await owner.reply({ ...item, generation: 1 }, answer)).toEqual(
          stale,
        );
        expect(await owner.reply(item, answer)).toEqual(ack);
        expect(await asked).toEqual(answer);
      }
      const planned = {
        ...action('chat'),
        definitionSource: 'repo-canopy' as const,
        action: { type: 'chat' as const, prompt: 'review' },
      };
      for (const [revision, recovery, sent] of [
        [3, 'definitionSource', [false, false]],
        [4, 'uniqueSource', [true, false]],
        [4, 'definitionSource', [true, true]],
      ] as const) {
        const owner = await attach('run-1', revision, recovery);
        const pending = daemon.hostActions.ask(planned, signal);
        const item = await owner.asked('hookAction');
        expect(['action' in item, 'definitionSource' in item]).toEqual(sent);
        const answer = finished();
        expect(await owner.reply(item, answer)).toEqual(ack);
        expect(await pending).toEqual(answer);
      }
    });

    it.each(['chat', 'terminal'] as const)(
      'and fails a %s, never asking twice, when the desktop leaves, is replaced or cannot be told',
      async (kind) => {
        const first = await attach('run-1', 3);
        const dropped = expect(ask(kind)).rejects.toMatchObject(ownerAway);
        first.leave();
        await dropped;
        const old = await attach('run-1', 3);
        const replaced = expect(ask(kind)).rejects.toMatchObject(ownerAway);
        const next = await attach('run-2', 3);
        await replaced;
        const item = await old.asked('hookAction');
        expect(old.items).toEqual(
          kind === 'terminal' ? [item, { ...item, cancel: true }] : [item],
        );
        await settle();
        expect(next.items).toEqual([]);
        next.busy = true;
        await refused(ask(kind), ownerAway);
      },
    );

    it('and stops it when the run is stopped', async () => {
      const owner = await attach('run-1', 3);
      const stop = new AbortController();
      const chatStopped = expect(
        ask('chat', undefined, stop.signal),
      ).rejects.toThrow('Hook run cancelled.');
      const terminal = ask('terminal', undefined, stop.signal);
      const item = await owner.asked('hookAction', 1);
      stop.abort();
      await chatStopped;
      expect(
        await owner.reply(await owner.asked('hookAction'), finished()),
      ).toEqual(stale);
      expect(owner.items.slice(1)).toEqual([item, { ...item, cancel: true }]);
      const closed = {
        ...finished(),
        result: {
          success: false,
          exitCode: null,
          timedOut: false,
          durationMs: 9,
        },
      };
      await owner.reply(item, closed);
      expect(await terminal).toEqual(closed);
      await expect(ask('terminal', undefined, stop.signal)).rejects.toThrow(
        'Hook run cancelled.',
      );
      expect(owner.items).toHaveLength(3);

      const later = new AbortController();
      const unsent = expect(
        ask('terminal', undefined, later.signal),
      ).rejects.toMatchObject(ownerAway);
      const last = await owner.asked('hookAction', 3);
      owner.busy = true;
      later.abort();
      await unsent;
      expect(await owner.reply(last, finished('raw'))).toEqual(stale);
    });

    it('and logs terminal output once, in order, before the end of the terminal', async () => {
      const owner = await attach('run-1', 3);
      const log: string[] = [];
      let land = (): void => undefined;
      const write = (text: readonly string[]): Promise<void> =>
        new Promise((resolve) => {
          land = (): void => {
            log.push(...text);
            resolve();
          };
        });
      const asked = ask('terminal', write).finally(() => log.push('ended'));
      const item = await owner.asked('hookAction');
      const sent = [
        owner.reply(item, lines(0, 'one', '')),
        owner.reply(item, lines(0, 'one', '')),
      ];
      await settle();
      land();
      expect(await Promise.all(sent)).toEqual([ack, ack]);
      await refused(owner.reply(item, lines(2, 'gap')), invalid);
      const rest = [
        owner.reply(item, lines(1, 'two')),
        owner.reply(item, finished('raw')),
      ];
      await settle();
      expect(log).toEqual(['one', '']);
      land();
      await Promise.all([...rest, asked]);
      expect(log).toEqual(['one', '', 'two', 'ended']);
      expect(await owner.reply(item, lines(2, 'late'))).toEqual(stale);

      const lost = expect(
        ask('terminal', write).finally(() => log.push('lost')),
      ).rejects.toMatchObject(ownerAway);
      const second = await owner.asked('hookAction', 1);
      const last = owner.reply(second, lines(0, 'last'));
      await settle();
      owner.leave();
      await settle();
      expect(log).toHaveLength(4);
      land();
      await Promise.all([lost, expect(last).resolves.toEqual(stale)]);
      expect(log.slice(4)).toEqual(['last', 'lost']);
    });

    it('and stops a terminal whose output cannot be logged', async () => {
      const owner = await attach('run-1', 3);
      const failed = expect(
        ask('terminal', () => Promise.reject(new Error('disk full'))),
      ).rejects.toThrow('disk full');
      const item = await owner.asked('hookAction');
      expect(await owner.reply(item, lines(0, 'x'))).toEqual(stale);
      await failed;
      expect(owner.items).toEqual([item, { ...item, cancel: true }]);
      expect(await owner.reply(item, finished('raw'))).toEqual(stale);
    });

    it('without passing on anything outside the agreed shape and size', async () => {
      const owner = await attach('run-1', 3);
      const pending = ask('terminal');
      const item = await owner.asked('hookAction');
      for (const forged of [
        { kind: 'shell' },
        { command: 'rm -rf /' },
        { cwd: '/etc' },
        { path: '../x' },
        { action: { type: 'shell', command: 'x' } },
      ])
        expect(
          CoreHookQueueHostRequestSchema.safeParse({ ...item, ...forged })
            .success,
        ).toBe(false);
      const big = 'x'.repeat(262_145);
      for (const oversized of [
        lines(0, ...Array<string>(501).fill('')),
        lines(0, big, big),
        lines(-1, 'x'),
        finished(big),
      ])
        await refused(owner.reply(item, oversized), invalid);
      const answer = finished('raw');
      expect(await owner.reply(item, answer)).toEqual(ack);
      expect(await pending).toEqual(answer);
    });
  });

  it('tells only a desktop that shows hook starts about a run, also when it opens later', async () => {
    const run = {
      runOperationId: 'op-run',
      runId: 'log-1',
      hookKey: 'project:pr:create',
      triggerName: 'pr:create',
      target: 'project' as const,
      scope: { workspaceId: 'p', worktreeId: 'a' },
    };
    const { hookStarts } = daemon;
    const older = await attach('run-1', 4);
    expect([hookStarts.attached(), hookStarts.servesHookStarts()]).toEqual([
      true,
      false,
    ]);
    const ended = hookStarts.runStarted(run);
    const shows = { hookStarts: true };
    const current = await attach('run-2', 4, 'definitionSource', shows);
    expect(hookStarts.servesHookStarts()).toBe(true);
    expect(current.items).toEqual([{ step: 'hookRunStarted', ...run }]);
    ended();
    const back = await attach('run-2', 4, 'definitionSource', shows);
    expect([...older.items, ...back.items]).toEqual([]);
    back.leave();
    await until(() => !hookStarts.attached());
    expect(hookStarts.servesHookStarts()).toBe(false);
  });

  it('runs a hook with the shell variables of the desktop, and without them only when no desktop can give them', async () => {
    const ask = (): ReturnType<DaemonHookQueue['hookVariables']> =>
      daemon.hookVariables({ workspaceId: 'p', worktreeId: 'a' }, signal);
    const open = (hookVariables?: true | 'all'): Promise<Desktop> =>
      attach('run-1', 4, 'definitionSource', {
        hookStarts: true,
        ...(hookVariables && { hookVariables }),
      });
    const unanswered = { payload: { kind: 'unavailable' } };
    const answered = async (
      owner: Desktop,
      answer: object,
    ): Promise<unknown> => {
      const asked = ask();
      expect(
        await owner.reply(await owner.asked('hookVariables'), answer),
      ).toEqual(ack);
      return asked;
    };

    expect(await ask()).toBeUndefined();
    const older = await open();
    expect(await ask()).toBeUndefined();
    expect(older.items).toEqual([]);
    older.leave();
    await until(() => !daemon.hookStarts.attached());

    const variables = { SSH_AUTH_SOCK: '/run/agent' };
    const early = ask();
    const opening = await open(true);
    await opening.reply(await opening.asked('hookVariables'), {
      status: 'hookVariables',
      variables,
    });
    expect(await early).toEqual({ all: false, variables, leftOut: [] });

    const everything = {
      ...Object.fromEntries(
        Array.from({ length: 1_000 }, (_, index): [string, string] => [
          `FOO_${index}`,
          'x',
        ]),
      ),
      'ProgramFiles(x86)': 'C:\\Programs',
      LONG: 'x'.repeat(100_000),
    };
    expect(
      await answered(await open('all'), {
        status: 'hookVariables',
        variables: everything,
        leftOut: ['LONGER'],
      }),
    ).toEqual({ all: true, variables: everything, leftOut: ['LONGER'] });

    const failing = await open(true);
    await refused(
      answered(failing, { status: 'invalidated', message: 'No shell.' }),
      unanswered,
    );
    await refused(ask(), unanswered);
    const left = refused(ask(), unanswered);
    failing.leave();
    await left;
    expect(await ask()).toBeUndefined();
  });

  describe('starts queued workflows itself while no desktop is open', () => {
    const activeRuns = 'Waiting for active workflow runs to finish.';
    const unreadState =
      "Couldn't read whether this workflow already started. Trying again.";
    const startFailed = "Couldn't start this workflow. Trying again.";
    let gone: boolean;
    let active: boolean;
    let idle: () => void;
    let placeFree: () => void;
    let begun: Set<string>;
    let starts: string[];
    let begin: (executionId: string) => Promise<DaemonHookPipelineStart>;
    let stopServing: () => void;
    const started = (executionId: string): Promise<DaemonHookPipelineStart> => {
      begun.add(executionId);
      return Promise.resolve({ status: 'started' });
    };
    const unread = (): Promise<never> => Promise.reject(new Error('EIO'));
    const runner: DaemonHookPipelineRunner = {
      appGone: () => Promise.resolve(gone),
      busy: () => active,
      onIdle: (listener) => {
        idle = listener;
        return (): void => undefined;
      },
      onPlaceFree: (listener) => {
        placeFree = listener;
        return (): void => undefined;
      },
      hasState: (executionId) => Promise.resolve(begun.has(executionId)),
      start: ({ pipeline: { executionId } }) => {
        starts.push(executionId);
        return begin(executionId);
      },
    };
    const serve = (over: Partial<DaemonHookPipelineRunner> = {}): void => {
      stopServing = daemon.servePipelines({ ...runner, ...over });
    };
    const reopen = async (
      over?: Partial<DaemonHookPipelineRunner>,
    ): Promise<void> => {
      stopServing();
      await restart();
      serve(over);
    };
    const held = (): (() => Promise<void>) => {
      const pending =
        Promise.withResolvers<
          (id: string) => Promise<DaemonHookPipelineStart>
        >();
      begin = async (executionId): Promise<DaemonHookPipelineStart> =>
        (await pending.promise)(executionId);
      return async () => {
        pending.resolve(started);
        await pending.promise;
      };
    };
    const reason = (index = 0): string | undefined =>
      daemon.pipelineWaitReason(queueIdOf('pipeline', index));
    const about = (owner: Desktop, id: string): Step[] =>
      owner.items.flatMap((item) =>
        'operationId' in item && item.operationId === id ? [item.step] : [],
      );

    beforeEach(() => {
      gone = true;
      active = false;
      idle = (): void => undefined;
      placeFree = (): void => undefined;
      begun = new Set();
      starts = [];
      begin = started;
      stopServing = (): void => undefined;
    });
    afterEach(() => stopServing());

    it.each<[string, string[], (owner: Desktop, id: string) => Promise<void>]>([
      ['the service restarted', ['exec-1'], (): Promise<void> => reopen()],
      [
        'its desktop quit',
        ['exec-1'],
        async (owner): Promise<void> => {
          await operations.runAsOwner('run-1');
          serve();
          await settle();
          expect(starts).toEqual([]);
          owner.leave();
        },
      ],
      [
        'its desktop quit and the service restarted',
        ['exec-1'],
        async (): Promise<void> => {
          await operations.runAsOwner('run-1');
          await reopen();
        },
      ],
      [
        'the service died just after the start',
        ['exec-1'],
        async (): Promise<void> => {
          begin = (executionId): Promise<never> => {
            begun.add(executionId);
            return new Promise(() => undefined);
          };
          await reopen();
          await until(() => starts.length === 1);
          await reopen();
        },
      ],
      [
        'its desktop quit while it started it, and it had begun',
        [],
        async (_owner, id): Promise<void> => {
          await starting('pipeline', id);
          begun.add('exec-1');
          await reopen();
        },
      ],
      [
        'its desktop quit while it started it, and nothing had begun',
        ['exec-1'],
        async (_owner, id): Promise<void> => {
          await starting('pipeline', id);
          await reopen();
        },
      ],
    ])('once, when %s', async (_case, expected, happens) => {
      const owner = await attach();
      const id = await enqueue('pipeline');
      await happens(owner, id);
      await reaches(id, 'completed');
      expect(await operations.get(id)).toMatchObject({ outcome: ran.outcome });
      await until(async () => (await readdir(files())).length === 0);
      await reopen();
      await settle();
      expect(starts).toEqual(expected);
    });

    it.each<[string, string, () => Partial<DaemonHookPipelineRunner>]>([
      [
        'the service refuses it for now',
        'Later.',
        (): Partial<DaemonHookPipelineRunner> => ({
          start: () => Promise.resolve({ status: 'waiting', reason: 'Later.' }),
        }),
      ],
      [
        'the start fails',
        startFailed,
        (): Partial<DaemonHookPipelineRunner> => ({ start: unread }),
      ],
      [
        'the start fails and nothing tells whether it began',
        startFailed,
        (): Partial<DaemonHookPipelineRunner> => {
          let reads = 0;
          return {
            start: unread,
            hasState: () =>
              reads++ % 2 === 0 ? Promise.resolve(false) : unread(),
          };
        },
      ],
      [
        'its state cannot be read',
        unreadState,
        (): Partial<DaemonHookPipelineRunner> => ({ hasState: unread }),
      ],
      [
        'another workflow runs',
        activeRuns,
        (): Partial<DaemonHookPipelineRunner> => ({ busy: () => true }),
      ],
      [
        'a desktop runs that has not connected',
        'Waiting for the desktop app to start this workflow.',
        (): Partial<DaemonHookPipelineRunner> => ({
          appGone: () => Promise.resolve(false),
        }),
      ],
    ])(
      'but says why one waits when %s, then starts it',
      async (_case, expected, over) => {
        await attach();
        const id = await enqueue('pipeline');
        let blocking = true;
        const blocked = { ...runner, ...over() };
        const current = (): DaemonHookPipelineRunner =>
          blocking ? blocked : runner;
        await reopen({
          appGone: () => current().appGone(),
          busy: () => current().busy(),
          hasState: (executionId) => current().hasState(executionId),
          start: (work, stop) => current().start(work, stop),
        });
        await until(() => reason() === expected);
        expect(await operations.get(id)).toMatchObject({
          status: 'paused',
          error: null,
        });
        expect(await readdir(files())).toEqual(['workflow-0.json']);
        expect(starts).toEqual([]);
        blocking = false;
        idle();
        await reaches(id, 'completed');
        expect(starts).toEqual(['exec-1']);
        expect(reason()).toBeUndefined();
      },
    );

    it('and tries one that waits for a place at once when a place is free (CAN-11445)', async () => {
      const full = 'Waiting for other workflows to finish.';
      begin = (): Promise<DaemonHookPipelineStart> =>
        Promise.resolve({ status: 'waiting', reason: full });
      await attach();
      const id = await enqueue('pipeline');
      await reopen();
      await until(() => reason() === full);
      expect(await operations.get(id)).toMatchObject({
        status: 'paused',
        error: null,
      });
      const tries = starts.length;
      begin = started;
      const freedAt = performance.now();
      placeFree();
      await until(() => starts.length > tries);
      expect(performance.now() - freedAt).toBeLessThan(1_000);
      await reaches(id, 'completed');
      expect(starts).toHaveLength(tries + 1);
    });

    it('but leaves them to a desktop that still runs, or that opens during a start', async () => {
      gone = false;
      const owner = await attach();
      const first = await enqueue('pipeline');
      const second = await enqueue('pipeline', 1);
      let checks = 0;
      serve({
        appGone: () => {
          checks += 1;
          return Promise.resolve(gone);
        },
      });
      owner.leave();
      await until(() => checks > 0);
      await settle();
      expect(await operations.get(first)).toMatchObject(queued);
      expect(starts).toEqual([]);
      begin = (executionId): Promise<DaemonHookPipelineStart> => {
        gone = false;
        checks = 0;
        return started(executionId);
      };
      gone = true;
      idle();
      await reaches(first, 'completed');
      await until(() => checks > 0);
      await settle();
      expect(await operations.get(second)).toMatchObject(queued);
      expect(starts).toEqual(['exec-1']);
      await attach();
      expect(
        await call('queue.markStarting', {
          kind: 'pipeline',
          operationId: second,
          queueId: 'workflow-1',
        }),
      ).toEqual({ status: 'started' });
    });

    it('and gives a desktop that opens meanwhile only the next one, after that run ends', async () => {
      const finish = held();
      await attach();
      const first = await enqueue('pipeline');
      const second = await enqueue('pipeline', 1);
      await reopen();
      await until(() => starts.length === 1);
      const next = await attach('run-2');
      await expect(cancel(first)).rejects.toThrow(
        'This workflow already started; stop the run itself.',
      );
      expect(reason()).toBeUndefined();
      active = true;
      await finish();
      await reaches(first, 'completed');
      await settle();
      expect(next.steps()).not.toContain('resume');
      active = false;
      idle();
      expect(await next.asked('resume')).toMatchObject({ operationId: second });
      expect(about(next, first).at(-1)).toBe('release');
      expect(starts).toEqual(['exec-1']);
    });

    it.each([true, false])(
      'and lets a person cancel the next one while a run is active (desktop open: %s)',
      async (open) => {
        begin = (executionId): Promise<DaemonHookPipelineStart> => {
          active = true;
          return started(executionId);
        };
        await attach();
        const first = await enqueue('pipeline');
        const second = await enqueue('pipeline', 1);
        await reopen();
        await reaches(first, 'completed');
        await until(() => reason(1) === activeRuns);
        const next = open ? await attach('run-2') : undefined;
        await settle();
        expect(reason(1)).toBe(activeRuns);
        const cancelling = operations.cancelQueuedPipeline(
          second,
          'workflow-1',
        );
        if (next) {
          expect(about(next, second)).toContain('reserve');
          await next.reply(await next.asked('cancel'), { status: 'cancelled' });
        }
        expect(await cancelling).toBe(true);
        expect(await operations.get(second)).toMatchObject({
          status: 'cancelled',
        });
        await until(async () => (await readdir(files())).length === 0);
        expect(reason(1)).toBeUndefined();
        active = false;
        idle();
        await settle();
        expect(next?.steps() ?? []).not.toContain('resume');
        expect(starts).toEqual(['exec-1']);
      },
    );

    it('and hands one it could not start to the desktop that opened meanwhile', async () => {
      const refusal = Promise.withResolvers<DaemonHookPipelineStart>();
      begin = (): Promise<DaemonHookPipelineStart> => refusal.promise;
      await attach();
      const id = await enqueue('pipeline');
      await reopen();
      await until(() => starts.length === 1);
      const next = await attach('run-2');
      refusal.resolve({ status: 'waiting', reason: 'Later.' });
      await next.reply(await next.asked('resume'), queued);
      await reaches(id, 'queued');
      expect(await starting('pipeline', id, 'run-2')).toEqual({
        status: 'started',
      });
      expect(starts).toEqual(['exec-1']);
    });

    it('once, when the desktop it asked quits and a later one answers', async () => {
      await attach();
      const id = await enqueue('pipeline');
      await restart();
      const asked = await attach();
      await asked.asked('resume');
      serve();
      asked.leave();
      await reaches(id, 'completed');
      const next = await attach('run-2');
      await next.reply(await next.asked('resume'), queued);
      expect(await starting('pipeline', id, 'run-2')).toEqual({
        status: 'ended',
      });
      expect(starts).toEqual(['exec-1']);
    });

    it.each([true, false])(
      'and never gives a desktop one whose state cannot be read, only the next one (it had begun: %s)',
      async (had) => {
        gone = false;
        await attach();
        const id = await enqueue('pipeline');
        const second = await enqueue('pipeline', 1);
        if (had) begun.add('exec-1');
        let readable = false;
        await reopen({
          hasState: (executionId) =>
            readable || executionId !== 'exec-1'
              ? runner.hasState(executionId)
              : unread(),
        });
        const next = await attach('run-2');
        expect(await next.asked('resume')).toMatchObject({
          operationId: second,
        });
        await until(() => about(next, id).at(-1) === 'release');
        expect(reason()).toBeUndefined();
        expect(await operations.get(id)).toMatchObject({ status: 'paused' });
        expect(about(next, id)).not.toContain('resume');
        readable = true;
        if (had) await reaches(id, 'completed');
        else {
          await next.asked('resume', 1);
          expect(about(next, id).slice(-3)).toEqual([
            'release',
            'reserve',
            'resume',
          ]);
        }
        expect(about(next, id).includes('resume')).toBe(!had);
        expect(starts).toEqual([]);
      },
    );

    it('and ends one whose hook is gone, saying so', async () => {
      const message = 'Hook removed.';
      begin = (): Promise<DaemonHookPipelineStart> =>
        Promise.resolve({ status: 'invalidated', message });
      await attach();
      const id = await enqueue('pipeline');
      await reopen();
      await reaches(id, 'failed');
      expect(await operations.get(id)).toMatchObject({
        error: { ...invalidated.error, message },
      });
      await until(async () => (await readdir(files())).length === 0);
    });
  });

  it('records a manual run that a hook chat can start under', async () => {
    await attach();
    const open = daemon.hostActions.openRun;
    if (!open) throw new Error('The daemon records no manual runs.');
    const details = {
      origin: { kind: 'hook' as const, sourceId: 'project:pr:create' },
      owner: { kind: 'system' as const, id: 'local-desktop' },
      scope: { workspaceId: 'p', worktreeId: 'a' },
    };
    const run = await open(details);
    expect(await operations.get(run.operationId)).toMatchObject({
      ...details,
      status: 'running',
    });
    expect(
      await call('chatClaim.claim', {
        runOperationId: run.operationId,
        chatId: 'chat-1',
        userMessageId: 'msg-1',
        scope: details.scope,
      }),
    ).toMatchObject({ claim: { status: 'claimed' } });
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
    const stopped = await open(details);
    await stopped.finish(null);
    expect(await operations.get(stopped.operationId)).toMatchObject({
      status: 'cancelled',
    });
  });
});

describe('hook run', () => {
  type Hooks = Record<string, unknown[]>;
  type Firing = CoreHookRunStartParams['firing'];
  type Ask = DaemonHookHostActions['ask'];
  interface Outcome {
    success: boolean;
    exitCode: number;
    output: string;
  }
  const workspaceId = 'ws-firing';
  const worktreeId = 'wt-firing';
  const scope = { workspaceId, worktreeId };
  const hooks: { source: Hooks; local?: Hooks } = { source: {} };
  const spawned: { script: string; env: Record<string, string> }[] = [];
  const outcomes: Partial<Outcome>[] = [];
  const endings: Promise<void>[] = [];
  const services: DaemonHookRunsService[] = [];
  let createService: typeof DaemonHookRunsModule.createDaemonHookRunsService;

  const command = { type: 'command', command: 'echo a' };
  const review = { type: 'chat', prompt: 'review' };
  const workflow = { type: 'pipeline', source: 'project', id: 'ship' };
  const terminal = { type: 'command', command: 'vim', interactive: true };
  const automatic: Firing = {
    invocation: 'automatic',
    operationId: 'op-auto',
    pullRequest: true,
  };
  const manual: Firing = {
    invocation: 'manual',
    projectOwner: { kind: 'personal' },
  };
  const context = standIn<CanopyHandlerContext>({
    caller: { principalId: 'local-desktop-user', clientInstanceId: 'main' },
    execution: {
      childEnvironment: {
        PATH: '/usr/bin',
        CANOPY_WORKTREE_PRECOMMIT_FAILURE_ERROR: 'lint failed',
      },
    },
  });

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../daemon-hook-sources', () => ({
        ...jest.requireActual<object>('../daemon-hook-sources'),
        createDaemonHookSourceHost: (): object => ({
          readLayers: () =>
            Promise.resolve({
              layers: {
                scope: 'project',
                sourceHooks: hooks.source,
                localHooks: hooks.local,
              },
              bindLocalHooks: () => Promise.resolve({ hooks: hooks.local }),
            }),
        }),
      }));
      jest.doMock('../../w5/record-image-repositories', () => ({
        createW5RecordImageReaders: (): object => ({
          manifest: () => ({ read: () => Promise.resolve({}) }),
        }),
      }));
      jest.doMock('../../script/execution', () => ({
        ...jest.requireActual<object>('../../script/execution'),
        runScriptProcess: async (
          _host: unknown,
          _registry: unknown,
          request: (typeof spawned)[number] & {
            signal?: AbortSignal;
            onChunk: (lines: string[]) => void;
          },
        ): Promise<object> => {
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
          await Promise.race([
            endings.shift(),
            new Promise((resolve) => {
              request.signal?.addEventListener('abort', resolve);
            }),
          ]);
          return outcome;
        },
      }));
      ({ createDaemonHookRunsService: createService } =
        await import('../daemon-hook-runs'));
    });
  });

  const dataDir = (): string =>
    join(
      dir,
      'workspaces',
      workspaceId,
      'worktree-data',
      worktreeStorageKey(workspaceId, worktreeId),
    );
  const invocation = (runId: string, name: string): string =>
    join(dataDir(), 'hook-invocations', runId, name);
  const meta = async (runId: string): Promise<unknown> =>
    JSON.parse(await readFile(invocation(runId, 'meta.json'), 'utf8'));
  const log = (runId: string): Promise<string> =>
    readFile(invocation(runId, 'output.log'), 'utf8');
  const snapshot = (): string =>
    githubPrStateSnapshotPaths(dataDir(), 'project-root').currentSnapshotPath;
  const scripts = (): string[] => spawned.map(({ script }) => script);

  const finished = (
    exitCode: number | null,
    lines: string[] = [],
  ): CoreHookQueueHostAnswer => ({
    status: 'finished',
    result: {
      success: exitCode === 0,
      exitCode,
      timedOut: false,
      durationMs: 3,
      output: 'raw',
    },
    lines,
  });
  const left = new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.initiatedWork.hookQueue.ownerUnavailable',
    message: 'The desktop is not attached to the hook queue.',
    retry: { kind: 'never' },
  });
  interface FakeHost extends DaemonHookHostActions {
    readonly asked: DaemonHookActionRequest[];
    readonly opened: unknown[];
    readonly ended: unknown[];
  }
  const launched: Ask = ({ kind }) =>
    Promise.resolve(finished(0, [`launched ${kind}`]));
  function host(answer = launched): FakeHost {
    const asked: DaemonHookActionRequest[] = [];
    const opened: unknown[] = [];
    const ended: unknown[] = [];
    return {
      asked,
      opened,
      ended,
      available: () => true,
      ask: (...args) => {
        asked.push(args[0]);
        return answer(...args);
      },
      openRun: (run) => {
        opened.push(run);
        return Promise.resolve({
          operationId: 'op-manual',
          finish: (record) => {
            ended.push(record);
            return Promise.resolve();
          },
        });
      },
    };
  }
  function service(hostActions?: DaemonHookHostActions): DaemonHookRunsService {
    const built = createService({
      ...(hostActions && { hostActions }),
      dataRoot: dir,
      canopyJson: standIn({}),
      normalizer: standIn({
        normalizeWorkspaceConfig: (): object => ({
          config: { type: 'single-repo', repos: [] },
        }),
      }),
      processHost: standIn({}),
      environment: {},
    });
    services.push(built);
    return built;
  }
  const params = (
    runId: string,
    firing?: Firing,
    extra: object = {},
  ): CoreHookRunStartParams =>
    CoreHookRunStartParamsSchema.parse({
      runId,
      target: { kind: 'project', ...scope },
      triggerName: 'pr:create',
      timeoutSeconds: 30,
      ...(firing && { firing }),
      _meta: { idempotencyKey: `key-${runId}` },
      ...extra,
    });
  function start(
    actions: unknown[],
    firing?: Firing,
    hostActions?: DaemonHookHostActions,
    extra?: object,
  ): Promise<CoreHookRunStartResult> {
    hooks.source = { ...hooks.source, 'pr:create': actions };
    return service(hostActions).start(params('run', firing, extra), context);
  }

  beforeEach(async () => {
    spawned.length = 0;
    outcomes.length = 0;
    endings.length = 0;
    hooks.source = {};
    hooks.local = undefined;
    await mkdir(dirname(snapshot()), { recursive: true });
    await writeFile(
      snapshot(),
      JSON.stringify({
        branch: { headRefName: 'feat/h1', baseRefName: 'develop' },
        repository: { owner: 'acme', name: 'app', fullName: 'acme/app' },
        pr: { number: 7, htmlUrl: 'https://github.com/acme/app/pull/7' },
      }),
    );
  });
  afterEach(async () => {
    for (const built of services.splice(0)) await built.list(scope);
  });

  it('gives a command the pull request it fired for, and refuses without one', async () => {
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
    const { result } = await start([command], automatic);
    expect(result.success).toBe(true);
    expect(spawned[0]?.env).toMatchObject({
      CANOPY_PR_NUMBER: '7',
      CANOPY_PR_CURRENT_FILE: containing(
        join('hook-invocations', 'run', 'snapshots', 'current.json'),
      ),
    });
    expect(await meta('run')).toMatchObject({
      invocation: 'automatic',
      operationId: 'op-auto',
      status: 'success',
    });
    await rm(snapshot());
    await refused(
      start([command], automatic, undefined, { runId: 'refused' }),
      {
        payload: { code: 'core.initiatedWork.hookRun.noActivePr' },
      },
    );
    expect(spawned).toHaveLength(1);
  });

  it('gives a command that has no pull request what set it off', async () => {
    const triggerName = 'worktree:precommit-failure';
    hooks.source = { [triggerName]: [command] };
    await start(
      [],
      { invocation: 'automatic', operationId: 'op', pullRequest: false },
      undefined,
      { triggerName },
    );
    expect(spawned[0]?.env).toMatchObject({
      CANOPY_WORKTREE_PRECOMMIT_FAILURE_ERROR: 'lint failed',
    });
    expect(spawned[0]?.env).not.toHaveProperty('CANOPY_PR_NUMBER');
    expect(await readdir(dirname(invocation('run', 'x')))).not.toContain(
      'snapshots',
    );
  });

  it.each<[string, Firing, string, unknown]>([
    ['automatic', automatic, 'op-auto', undefined],
    [
      'manual personal',
      manual,
      'op-manual',
      { kind: 'system', id: 'local-desktop' },
    ],
    [
      'manual organization',
      {
        invocation: 'manual',
        projectOwner: { kind: 'organization', organizationId: 'org-1' },
      },
      'op-manual',
      { kind: 'organization', id: 'org-1' },
    ],
  ])(
    'runs each action of an %s run in turn, waiting for its terminal',
    async (_case, firing, runOperationId, owner) => {
      const exit = Promise.withResolvers<void>();
      let waiting = false;
      const desktopHost = host(async ({ kind }, _signal, onOutput) => {
        if (kind === 'terminal') {
          await onOutput?.(['first', '']);
          await onOutput?.(['ünï 😀']);
          waiting = true;
          await exit.promise;
        }
        return finished(0, [`launched ${kind}`]);
      });
      hooks.source = {
        'pr:create': [command, terminal, workflow, review],
      };
      const runs = service(desktopHost);
      const events: string[] = [];
      const unsubscribe = await runs.subscribeEvents(
        scope,
        standIn({
          emit: (event: { kind: string }) => {
            events.push(event.kind);
            return { epoch: 'e', sequence: events.length };
          },
          end: () => undefined,
        }),
      );
      try {
        const started = runs.start(params('run', firing), context);
        try {
          await until(() => waiting);
          expect(await log('run')).toContain('ünï 😀');
          expect(desktopHost.asked).toHaveLength(1);
        } finally {
          exit.resolve();
        }
        expect((await started).result).toMatchObject({
          success: true,
          exitCode: 0,
        });
      } finally {
        unsubscribe();
        await runs.shutdown();
      }
      expect(scripts()).toEqual(['echo a']);
      expect(desktopHost.asked).toEqual(
        [
          ['terminal', terminal],
          ['pipeline', workflow],
          ['chat', review],
        ].map(([kind, action], index) => ({
          kind,
          action,
          ...(kind === 'chat' && { definitionSource: 'repo-canopy' }),
          runOperationId,
          actionIndex: index + 1,
          runId: 'run',
          hookKey: 'project:pr:create',
          scope,
        })),
      );
      const text = await log('run');
      const places = [
        'echo a',
        'vim',
        'first',
        'ünï 😀',
        'Workflow action (project/ship)',
        'launched pipeline',
        'launched chat',
      ].map((part) => text.indexOf(part));
      expect(places).not.toContain(-1);
      expect(places).toEqual([...places].sort((a, b) => a - b));
      expect(events.filter((kind) => kind === 'complete')).toHaveLength(1);
      expect(await meta('run')).toMatchObject({
        operationId: runOperationId,
        status: 'success',
      });
      if (!owner) return expect(desktopHost.opened).toEqual([]);
      expect(desktopHost.opened).toMatchObject([
        {
          origin: { kind: 'hook', sourceId: 'project:pr:create' },
          owner,
          scope,
        },
      ]);
      expect(desktopHost.ended).toMatchObject([
        {
          disposition: 'ran',
          artifacts: [{ kind: 'runLog', id: 'run' }],
          result: { status: 'succeeded', exitCode: 0 },
        },
      ]);
    },
  );

  it('uses the plugins and account chosen on this computer', async () => {
    const pluginSelections = {
      collectionIds: ['c'],
      skillRefs: [],
      pluginRefs: [],
    };
    hooks.local = {
      'pr:create': [
        {
          ...review,
          pluginSelections,
          localPluginSelectionOverlay: true,
          localPluginSelectionOverlayKey: 'chat:review',
        },
        {
          ...review,
          executionContext: 'personal',
          localExecutionContextOverlay: true,
        },
      ],
    };
    const desktopHost = host();
    await start([command, review], automatic, desktopHost);
    expect(desktopHost.asked).toMatchObject([
      {
        actionIndex: 1,
        action: { ...review, pluginSelections, executionContext: 'personal' },
      },
    ]);
  });

  const bigGate = `exit 2 # ${'x'.repeat(40_000)}`;
  it.each([
    ['passes', 'true', 0, true, undefined],
    [
      'says to skip',
      'exit 2',
      2,
      false,
      {
        decision: 'skipped',
        message:
          'Chat if-command exited with code 2 and intentionally stopped the hook.',
      },
    ],
    [
      'fails',
      'exit 1',
      1,
      false,
      {
        decision: 'failed',
        message: 'Chat if-command failed with exit code 1.',
      },
    ],
    ['is too long to send', bigGate, 2, false, { decision: 'skipped' }],
  ] as const)(
    'runs a chat only when its if-command allows it: %s',
    async (_case, gate, exitCode, success, stop) => {
      const actions = [
        command,
        { ...review, 'if-command': gate },
        { type: 'command', command: 'echo after' },
      ];
      const gated = { success, exitCode, output: '' };
      const desktopHost = host();
      outcomes.push({}, gated);
      const run = await start(actions, automatic, desktopHost, {
        gateOutcome: true,
      });
      expect(run.gate).toEqual(
        stop && expect.objectContaining({ ...stop, actionIndex: 1 }),
      );
      expect(run.result).toMatchObject({
        success,
        exitCode,
        stopped: exitCode === 2,
      });
      expect(desktopHost.asked).toHaveLength(success ? 1 : 0);
      expect(scripts()).toEqual([
        'echo a',
        gate,
        ...(success ? ['echo after'] : []),
      ]);
      if (exitCode === 2)
        expect(await meta('run')).toMatchObject({ stoppedBy: 'commandGate' });

      outcomes.push({}, gated);
      const again = await start(actions, manual, desktopHost, {
        runId: 'again',
      });
      expect(again).not.toHaveProperty('gate');
      expect(desktopHost.ended).toMatchObject([
        {
          disposition: exitCode === 2 ? 'skipped' : 'ran',
          gates: [
            {
              gate: 'commandGate',
              actionIndex: 1,
              ...(stop ?? { decision: 'passed' }),
            },
          ],
        },
      ]);
    },
  );

  it('names a chat too large to send by its digest', async () => {
    const big = { ...review, prompt: 'x'.repeat(40_000), 'if-command': 'true' };
    const desktopHost = host();
    await start([big], automatic, desktopHost);
    expect(scripts()).toEqual(['true']);
    const { actionDigest } = planHookAction(big);
    expect(actionDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(desktopHost.asked).toMatchObject([{ actionDigest }]);
    expect(desktopHost.asked[0]?.action).toEqual({
      type: 'chat',
      'if-command': 'true',
    });
  });

  it.each<[string, CoreHookQueueHostAnswer | Error, object, string]>([
    [
      'the desktop left',
      left,
      { stopped: false, exitCode: 1, output: left.message },
      'failed',
    ],
    [
      'the desktop could not run it',
      { status: 'invalidated', message: 'Not running here.' },
      { stopped: false, exitCode: 1, output: 'Not running here.' },
      'failed',
    ],
    [
      'it failed',
      finished(2),
      { stopped: false, exitCode: 2, output: 'raw' },
      'failed',
    ],
    [
      'its terminal was closed',
      finished(null),
      { stopped: true, exitCode: null },
      'cancelled',
    ],
  ])(
    'runs nothing after an action when %s',
    async (_case, answer, expected, status) => {
      const desktopHost = host(async (_request, _signal, onOutput) => {
        await onOutput?.(['partial']);
        if (answer instanceof Error) throw answer;
        return answer;
      });
      const { result } = await start(
        [terminal, { type: 'command', command: 'echo after' }],
        manual,
        desktopHost,
      );
      expect(result).toMatchObject({ success: false, ...expected });
      expect(spawned).toEqual([]);
      expect(await log('run')).toContain('partial');
      expect(await meta('run')).toMatchObject({ status });
      expect(await meta('run')).not.toHaveProperty('stoppedBy');
      expect(desktopHost.ended).toHaveLength(1);
      expect(JSON.stringify(desktopHost.ended)).not.toContain('succeeded');
    },
  );

  it('refuses before running anything when a needed desktop is not there', async () => {
    const away = { ...host(), available: (): boolean => false };
    const noTerminal = {
      ...host(),
      available: (kind?: string): boolean => kind !== 'terminal',
    };
    const cannotRecord = { ...host(), openRun: undefined };
    const cases: [object, Firing, DaemonHookHostActions?][] = [
      [review, automatic],
      [review, automatic, away],
      [review, manual, away],
      [review, manual, cannotRecord],
      [workflow, undefined, host()],
      [terminal, automatic, noTerminal],
      [terminal, manual, noTerminal],
    ];
    for (const [action, firing, desktopHost] of cases)
      await refused(start([command, action], firing, desktopHost), {
        payload: { code: 'core.initiatedWork.hookRun.hostActionRequired' },
      });
    await refused(log('run'), { code: 'ENOENT' });
    expect([...spawned, ...away.opened, ...noTerminal.opened]).toEqual([]);
  });

  it('runs commands by hand without recording an operation', async () => {
    const desktopHost = host();
    for (const [runId, firing] of [
      ['new', manual],
      ['old', undefined],
    ] as const) {
      await start([command], firing, desktopHost, { runId });
      expect(await meta(runId)).toMatchObject({ invocation: 'manual' });
      expect(await meta(runId)).not.toHaveProperty('operationId');
    }
    expect(desktopHost.opened).toEqual([]);
  });

  it('stops a terminal, even one that finishes at the same moment', async () => {
    const aborted: boolean[] = [];
    const desktopHost = host(
      (_request, stop) =>
        new Promise((resolve) => {
          aborted.push(stop.aborted);
          stop.addEventListener('abort', () => resolve(finished(0)));
        }),
    );
    hooks.source = {
      'pr:create': [terminal, { type: 'command', command: 'echo after' }],
    };
    const runs = service(desktopHost);
    const started = runs.start(params('run', automatic), context);
    try {
      await until(() => aborted.length === 1);
      expect(aborted).toEqual([false]);
      await runs.stop(
        {
          ...scope,
          hookKey: 'project:pr:create',
          _meta: { idempotencyKey: 'stop' },
        },
        context,
      );
      expect((await started).result).toMatchObject({
        success: false,
        stopped: true,
      });
    } finally {
      await runs.shutdown();
    }
    expect(spawned).toEqual([]);
    expect(await meta('run')).toMatchObject({ status: 'cancelled' });
  });

  it('tells the desktop when terminal output cannot be logged', async () => {
    let written: PromiseSettledResult<void> | undefined;
    const desktopHost = host(
      async (_request, _signal, onOutput): Promise<CoreHookQueueHostAnswer> => {
        await rm(invocation('run', 'output.log'), { force: true });
        await mkdir(invocation('run', 'output.log'));
        if (!onOutput) throw new Error('Expected a terminal output sink');
        [written] = await Promise.allSettled([onOutput(['lost'])]);
        return finished(0);
      },
    );
    await start([terminal], automatic, desktopHost);
    const message: unknown = expect.stringMatching(/./);
    expect(written).toMatchObject({ status: 'rejected', reason: { message } });
  });

  describe('started by the background service itself', () => {
    type Ports = {
      -readonly [
        Port in keyof DaemonHookStartsPorts
      ]: DaemonHookStartsPorts[Port];
    };
    const fixHook = 'pr:merged';
    const environment = (
      childEnvironment: Record<string, string> = {},
    ): Promise<DaemonHookEnvironment> => Promise.resolve({ childEnvironment });
    const readable = <T>(value: T): (() => Promise<T>) => {
      return () => Promise.resolve(value);
    };
    const unreadable = (): Promise<never> => Promise.reject(new Error('EIO'));
    let operations: OperationService;
    let runs: DaemonHookRunsService;
    let starts: DaemonHookStarts;
    let ports: Ports;
    let heldReads: number;
    let held: boolean;
    let app: { attached: boolean; serves: boolean; tell: Set<() => void> };
    let announced: string[];

    function boot(): void {
      operations = new OperationService({
        openLedger: (): OperationLedger =>
          OperationLedger.open(join(dir, 'ledger.sqlite')),
      });
      runs = service();
      starts = createDaemonHookStarts({
        operations,
        runs,
        app: {
          attached: () => app.attached,
          servesHookStarts: () => app.attached && app.serves,
          onAttached: (listener) => {
            app.tell.add(listener);
            return (): void => void app.tell.delete(listener);
          },
          runStarted: ({ runOperationId }) => {
            announced.push(runOperationId);
            return (): void => undefined;
          },
        },
        ports: {
          localAuthorityId: 'local',
          appGone: () => ports.appGone(),
          held: (...args) => ports.held(...args),
          pausedHookKeys: (...args) => ports.pausedHookKeys(...args),
          projectOwner: (...args) => ports.projectOwner(...args),
          actions: (...args) => ports.actions(...args),
          settlePullRequest: (...args) => ports.settlePullRequest(...args),
          trackedPullRequest: (...args) => ports.trackedPullRequest(...args),
          childEnvironment: (...args) => ports.childEnvironment(...args),
          timeoutSeconds: () => ports.timeoutSeconds(),
        },
        onError: () => undefined,
        retry: { initialMs: 5, maxMs: 10, totalMs: 300 },
      });
    }
    const occurrence = (
      triggerName = 'pr:create',
    ): Parameters<DaemonHookStarts['firing']['acceptOccurrence']>[0] => ({
      ...scope,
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
    const fire = async (triggerName?: string): Promise<string> => {
      const [taken] = await starts.firing.acceptOccurrence(
        occurrence(triggerName),
      );
      if (taken.status === 'accepted') return taken.operationId;
      if (taken.status === 'duplicate') return taken.operation.operationId;
      throw new Error('The occurrence was used for another hook.');
    };
    const ended = (id: string): Promise<OperationRecord> =>
      operations.waitForTerminal(id);
    const stopService = async (): Promise<void> => {
      await starts.shutdown();
      await runs.shutdown();
      operations.close();
    };
    const crash = (): Promise<void> => {
      operations.close();
      return Promise.resolve();
    };
    const comeBack = async (): Promise<void> => {
      held = false;
      endings.length = 0;
      boot();
      await starts.recover();
    };
    async function behindAnother(): Promise<[string, () => void]> {
      const first = Promise.withResolvers<void>();
      endings.push(first.promise);
      await fire();
      await until(() => spawned.length === 1);
      const { actions } = ports;
      let prepared = false;
      ports.actions = (...args): ReturnType<Ports['actions']> => {
        prepared = true;
        return actions(...args);
      };
      const id = await fire(fixHook);
      await until(() => prepared);
      await settle();
      return [id, first.resolve];
    }
    async function behindSplit(): Promise<[string, () => void]> {
      let reads = 0;
      const { trackedPullRequest } = ports;
      ports.trackedPullRequest = (
        ...args
      ): ReturnType<Ports['trackedPullRequest']> => {
        held ||= ++reads === 2;
        return trackedPullRequest(...args);
      };
      const id = await fire(fixHook);
      await until(() => held);
      heldReads = 0;
      await until(() => heldReads > 2);
      return [
        id,
        (): void => {
          held = false;
        },
      ];
    }

    beforeEach(() => {
      hooks.source = {
        'pr:create': [{ type: 'command', command: 'echo created' }],
        [fixHook]: [{ type: 'command', command: 'echo merged' }],
      };
      held = false;
      heldReads = 0;
      announced = [];
      app = { attached: false, serves: true, tell: new Set() };
      ports = {
        localAuthorityId: 'local',
        appGone: readable(true),
        held: (): Promise<boolean> => {
          heldReads += 1;
          return Promise.resolve(held);
        },
        pausedHookKeys: readable(new Set<string>()),
        projectOwner: readable({ kind: 'personal' }),
        actions: readable([{ type: 'command', needsApp: false }]),
        settlePullRequest: (): Promise<void> => Promise.resolve(),
        trackedPullRequest: readable({ repository: 'Acme/App', number: 7 }),
        childEnvironment:
          (): Promise<DaemonHookRunsModule.DaemonHookEnvironment> =>
            environment(),
        timeoutSeconds: readable(60),
      };
      boot();
    });
    afterEach(async () => {
      await starts.shutdown();
      await runs.shutdown();
      operations.close();
    });

    it('runs once, however often it fires, and is on record', async () => {
      const id = await fire();
      expect(await ended(id)).toMatchObject({
        status: 'completed',
        outcome: { disposition: 'ran', artifacts: [{ kind: 'runLog' }] },
      });
      expect(await fire()).toBe(id);
      await stopService();
      await comeBack();
      expect(await fire()).toBe(id);
      await settle();
      expect(scripts()).toEqual(['echo created']);
      expect(announced).toEqual([id]);
    });

    it.each([true, false])(
      'runs once when the desktop app and the service both see what sets it off (app first: %s)',
      async (appFirst) => {
        const appFiring = new HookFiring({
          engine: new InitiatedWorkEngine({ operations }),
          host: {
            pausedHookKeys: readable(new Set<string>()),
            assertNotSplitLocked: (): undefined => undefined,
            assertStartAllowed: (): undefined => undefined,
            projectOwner: readable({ kind: 'personal' }),
            localAuthorityId: 'local',
          },
        });
        const [first, second] = appFirst
          ? [appFiring, starts.firing]
          : [starts.firing, appFiring];
        const [taken] = await first.acceptOccurrence(occurrence());
        const [again] = await second.acceptOccurrence(occurrence());
        expect(taken.status).toBe('accepted');
        expect(again).toMatchObject({
          status: 'duplicate',
          operation: {
            operationId: taken.status === 'accepted' && taken.operationId,
          },
        });
      },
    );

    const paused = readable(new Set([`project:${fixHook}`]));
    const noAccess = 'Project access could not be confirmed.';
    const skippedBy = (gate: string, message: unknown): object => {
      const gates: unknown = expect.arrayContaining([
        expect.objectContaining({ gate, decision: 'skipped', message }),
      ]);
      return {
        status: 'completed',
        outcome: { disposition: 'skipped', gates },
      };
    };
    const once = <T>(value: () => Promise<T>): (() => Promise<T>) => {
      let failed = false;
      return () => {
        if (failed) return value();
        failed = true;
        return unreadable();
      };
    };
    it.each<[string, () => Partial<Ports>, object, boolean]>([
      [
        'it is paused',
        (): Partial<Ports> => ({ pausedHookKeys: paused }),
        skippedBy('pause', containing('paused')),
        false,
      ],
      [
        'the paused hooks cannot be read',
        (): Partial<Ports> => ({ pausedHookKeys: unreadable }),
        skippedBy('pause', containing('could not be read')),
        false,
      ],
      [
        'project access was lost',
        (): Partial<Ports> => ({
          childEnvironment: () =>
            Promise.reject(
              new CanopyOperationError({
                kind: 'permission_denied',
                message: noAccess,
                retry: { kind: 'never' },
              }),
            ),
        }),
        skippedBy('owner', noAccess),
        false,
      ],
      [
        'the worktree tracks another pull request',
        (): Partial<Ports> => ({
          trackedPullRequest: readable({ repository: 'acme/app', number: 8 }),
        }),
        skippedBy('activePr', containing('another pull request')),
        false,
      ],
      [
        'the environment changed',
        (): Partial<Ports> => ({
          childEnvironment: () => environment({ TOKEN: 'new' }),
        }),
        { status: 'completed', outcome: { disposition: 'ran' } },
        true,
      ],
      [
        'its environment cannot be read for a moment',
        (): Partial<Ports> => ({
          childEnvironment: once(() => environment({ TOKEN: 'new' })),
        }),
        { status: 'completed', outcome: { disposition: 'ran' } },
        true,
      ],
      [
        'its environment stays unreadable',
        (): Partial<Ports> => ({ childEnvironment: unreadable }),
        { status: 'failed' },
        false,
      ],
      [
        'it is paused while its environment is read again',
        (): Partial<Ports> => ({
          childEnvironment: once(() => {
            return environment();
          }),
          trackedPullRequest: () => {
            ports.pausedHookKeys = paused;
            return Promise.resolve({ repository: 'acme/app', number: 7 });
          },
        }),
        skippedBy('pause', containing('paused')),
        false,
      ],
    ])(
      'checks again right before a waiting hook runs: %s',
      async (_case, change, outcome, runsIt) => {
        const [id, release] = await behindAnother();
        Object.assign(ports, change());
        release();
        expect(await ended(id)).toMatchObject(outcome);
        expect(scripts()).toEqual(
          runsIt ? ['echo created', 'echo merged'] : ['echo created'],
        );
        if (runsIt) expect(spawned[1]?.env).toMatchObject({ TOKEN: 'new' });
      },
    );

    it('runs after its time limit could not be read for a moment', async () => {
      ports.timeoutSeconds = once(readable(60));
      expect(await ended(await fire())).toMatchObject({ status: 'completed' });
      expect(scripts()).toEqual(['echo created']);
    });

    it('does not run for another pull request than the one it fired for', async () => {
      ports.trackedPullRequest = readable({
        repository: 'acme/other',
        number: 7,
      });
      expect(await ended(await fire())).toMatchObject({ status: 'failed' });
      expect(spawned).toEqual([]);
    });

    it('waits while a Split PR holds the worktree, also one that starts during its checks', async () => {
      held = true;
      const first = await fire();
      await until(() => heldReads > 2);
      expect(spawned).toEqual([]);
      held = false;
      expect(await ended(first)).toMatchObject({ status: 'completed' });
      const [second, release] = await behindSplit();
      expect(scripts()).toEqual(['echo created']);
      release();
      expect(await ended(second)).toMatchObject({
        status: 'completed',
        outcome: { disposition: 'ran' },
      });
      expect(scripts()).toEqual(['echo created', 'echo merged']);
    });

    it.each<[string, () => void]>([
      [
        'is open and starts hooks itself',
        (): void => {
          Object.assign(app, { attached: true, serves: false });
        },
      ],
      [
        'runs but has not connected',
        (): void => {
          ports.appGone = readable(false);
        },
      ],
      [
        'cannot be looked for',
        (): void => {
          ports.appGone = unreadable;
        },
      ],
      [
        'opens at that moment and starts hooks itself',
        (): void => {
          ports.projectOwner = (): ReturnType<Ports['projectOwner']> => {
            Object.assign(app, { attached: true, serves: false });
            return Promise.resolve({ kind: 'personal' });
          };
        },
      ],
    ])('is left to a desktop app that %s', async (_case, arrange) => {
      arrange();
      await expect(fire()).rejects.toThrow('The desktop app starts the hooks');
      expect(await operations.sourceHead('github.pr', 'pr:create')).toBeNull();
      expect((await operations.list({ limit: 10 })).items).toEqual([]);
      expect(spawned).toEqual([]);
    });

    it('waits for a desktop app when it starts a chat', async () => {
      ports.actions = readable([{ type: 'chat', needsApp: true }]);
      const id = await fire();
      await until(() => app.tell.size > 0);
      await settle();
      expect(spawned).toEqual([]);
      app.attached = true;
      for (const tell of app.tell) tell();
      expect(await ended(id)).toMatchObject({ status: 'completed' });
      expect(spawned).toHaveLength(1);
    });

    it.each([
      ['another hook', 'stops', behindAnother, stopService],
      ['another hook', 'crashes', behindAnother, crash],
      ['a Split PR', 'stops', behindSplit, stopService],
      ['a Split PR', 'crashes', behindSplit, crash],
    ] as const)(
      'runs once after a restart when it waited for %s and the service %s',
      async (_what, _how, wait, end) => {
        const [id] = await wait();
        expect(await operations.get(id)).toMatchObject({ status: 'queued' });
        await end();
        await comeBack();
        expect(await ended(id)).toMatchObject({
          status: 'completed',
          outcome: { disposition: 'ran' },
        });
        await stopService();
        await comeBack();
        expect(await fire(fixHook)).toBe(id);
        await settle();
        expect(scripts().filter((script) => script === 'echo merged')).toEqual([
          'echo merged',
        ]);
      },
    );

    it.each([
      ['stops', stopService, 'cancelled'],
      ['crashes', crash, 'failed'],
    ] as const)(
      'never runs again when it was running as the service %s',
      async (_how, end, status) => {
        endings.push(new Promise(() => undefined));
        const id = await fire();
        await until(() => spawned.length === 1);
        expect(await operations.get(id)).toMatchObject({ status: 'running' });
        const before = runs;
        await end();
        await comeBack();
        expect(await ended(id)).toMatchObject({ status });
        await settle();
        expect(scripts()).toEqual(['echo created']);
        await before.shutdown();
      },
    );

    it('keeps running when a new desktop app takes over', async () => {
      const finish = Promise.withResolvers<void>();
      endings.push(finish.promise);
      const id = await fire();
      await until(() => spawned.length === 1);
      await operations.registerOwnerDomains(
        [
          {
            domain: 'core.initiatedWork',
            kinds: [CORE_INITIATED_WORK_RUN_KIND],
            restartClass: 'resumable',
          },
        ],
        { ownerRun: 'app-2' },
      );
      await operations.whenReconciled();
      expect(await operations.get(id)).toMatchObject({ status: 'running' });
      finish.resolve();
      expect(await ended(id)).toMatchObject({ status: 'completed' });
      expect(spawned).toHaveLength(1);
    });

    it('stops for good, running or waiting, when a person stops it', async () => {
      const [waiting] = await behindAnother();
      const stop = (hookKey?: string): Promise<void> =>
        starts.cancel({
          ...scope,
          ...(hookKey && { hookKey }),
          _meta: { idempotencyKey: `stop-${hookKey}` },
        });
      await stop(`project:${fixHook}`);
      expect(await ended(waiting)).toMatchObject({ status: 'cancelled' });
      const running = await fire();
      expect(await operations.get(running)).toMatchObject({
        status: 'running',
      });
      expect(starts.hasRuns(workspaceId, worktreeId)).toBe(true);
      await stop();
      expect(await ended(running)).toMatchObject({ status: 'cancelled' });
      await until(() => !starts.hasRuns(workspaceId, worktreeId));
      await stopService();
      await comeBack();
      expect(await fire(fixHook)).toBe(waiting);
      await settle();
      expect(await operations.get(waiting)).toMatchObject({
        status: 'cancelled',
      });
      expect(scripts()).toEqual(['echo created']);
    });
  });

  it('accepts a manual run only with its project owner and no operation', () => {
    const accepts = (firing: object): boolean =>
      CoreHookRunStartParamsSchema.safeParse({ ...params('run'), firing })
        .success;
    expect(accepts({ ...manual })).toBe(true);
    expect(accepts({ invocation: 'manual' })).toBe(false);
    expect(accepts({ ...manual, operationId: 'x' })).toBe(false);
    expect(
      accepts({ invocation: 'manual', operationId: 'x', pullRequest: true }),
    ).toBe(false);
  });
});

it('keeps a one-time schedule and a usage-limit wait for the app when they come due while it is closed', async () => {
  const at = '2026-12-25T09:00:00.000Z';
  const saved = (id: string, fields: object): object => ({
    version: 1,
    id,
    name: id,
    enabled: true,
    action: { type: 'worktree_pipeline', pipelineId: 'report' },
    nextRunAt: at,
    createdAt: at,
    updatedAt: at,
    failureCount: 0,
    schedule: { kind: 'cron', expression: '0 * * * *', timezone: 'local' },
    ...fields,
  });
  const kept = [
    saved('once', {
      schedule: { kind: 'one_time', runAt: at, timezone: 'local' },
    }),
    saved('waiting', {
      usageLimitWait: { provider: 'claude', scheduledFor: at, since: at },
    }),
  ];
  await writeFile(
    join(dir, 'automations.json'),
    JSON.stringify({
      version: 1,
      activities: [...kept, saved('hourly', {})],
      recentRuns: [],
    }),
  );
  const store = new AutomationStore(
    dir,
    () => Promise.resolve('flushed'),
    false,
  );
  let open = false;
  let opened = (): void => undefined;
  let passes = 0;
  const asked: string[] = [];
  const scheduler = new AutomationScheduler(
    store,
    {
      presence: (): 'attached' | 'detached' => (open ? 'attached' : 'detached'),
      onPresenceChange: (listener): (() => void) => {
        opened = listener;
        return (): void => undefined;
      },
      execute: ({
        activityIds,
      }): ReturnType<AutomationSchedulerHost['execute']> => {
        asked.push(...activityIds);
        return Promise.resolve({ status: 'done', unconfirmed: [] });
      },
    },
    {
      now: (): number => Date.parse(at) + 300_000,
      graceMs: 0,
      setTimer: (): (() => void) => {
        passes += 1;
        return (): void => undefined;
      },
      unattended: {
        runDue: (): Promise<'unowned'> => Promise.resolve('unowned'),
        settle: (): Promise<void> => Promise.resolve(),
      },
    },
  );
  try {
    scheduler.start();
    await until(() => passes === 1);
    const { state } = await store.get(signal);
    expect(state?.activities.slice(0, 2)).toEqual(kept);
    expect(state?.recentRuns).toMatchObject([
      {
        activityId: 'hourly',
        scheduledFor: at,
        status: 'skipped',
        skipReason: 'host_unavailable',
      },
    ]);
    open = true;
    opened();
    await until(() => passes === 2);
    expect(asked).toEqual(['once', 'waiting']);
  } finally {
    scheduler.stop();
  }
});

describe('watchers', () => {
  type Rows = CanopyJsonValue[];
  interface Change {
    canonical?: Rows;
    legacy?: Rows;
    promoted?: Rows;
    fences?: WatcherStoreBotFence[];
    token?: string;
  }
  const updatedAt = '2026-12-18T16:00:00.000Z';
  const code = (name: string): object => ({
    payload: { code: containing(name) },
  });
  const base = (): WatcherStoreOptions => ({
    dataRoot: dir,
    platform: 'linux',
    flushDirectory: () => Promise.resolve(),
  });
  const open = (options: Partial<WatcherStoreOptions> = {}): WatcherStore =>
    new WatcherStore({ ...base(), ...options });
  const commit = async (
    store: WatcherStore,
    { canonical, legacy, promoted, fences, token }: Change,
    stop = signal,
    revisions: object = {},
  ): ReturnType<WatcherStore['commit']> => {
    const now = await store.read('both', signal);
    return store.commit(
      {
        expectedCanonicalRevision: now.canonical?.revision ?? null,
        expectedLegacyRevision: now.legacy?.revision ?? null,
        ...(canonical && { canonicalRows: canonical }),
        ...(legacy && {
          legacy: { version: 1 as const, updatedAt, watchers: legacy },
        }),
        ...(promoted && { promotedCanonicalRows: promoted }),
        ...(fences && {
          canonicalBotFences: fences,
          legacyBotFences: legacy && fences,
        }),
        ...(token && { admissionToken: token }),
        ...revisions,
      },
      stop,
    );
  };
  const disk = async (): Promise<string[][]> =>
    Promise.all(
      (await readdir(dir))
        .sort()
        .map(async (name) => [name, await readFile(join(dir, name), 'utf8')]),
    );
  const staged = (id: string): CanopyJsonValue => ({
    id,
    chatWatcherBatch: { state: 'staged', batchId: 'b1' },
  });
  const witness = { id: 'l2', chatWatcherBatchId: 'b1' };
  const receipt = (id: string, releasedAt?: string): CanopyJsonValue => ({
    kind: 'chat_delivery_authority',
    watcher: { id, chatDeliveryId: `delivery-${id}` },
    ...(releasedAt && { released: true, releasedAt }),
  });
  const recent = (): string => new Date().toISOString();
  const fence = (revision = 1): WatcherStoreBotFence => ({
    rowId: 'c2',
    botId: 'bot--alpha',
    primary: { chatId: 'chat-primary', revision },
  });
  const admitted = (): Promise<{ outcome: 'admitted' }> =>
    Promise.resolve({ outcome: 'admitted' });
  const busyOnce = (): WatcherStoreOptions['rename'] => {
    let attempts = 0;
    return async (from, to) => {
      if (attempts++ === 0)
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      await rename(from, to);
    };
  };

  it('saves both lists together and keeps them over a restart, without staging marks', async () => {
    const store = open({
      platform: 'win32',
      rename: busyOnce(),
      sleep: () => Promise.resolve(),
    });
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const releasedAt = recent();
    const saved = await commit(store, {
      canonical: [
        receipt('old', old),
        receipt('sent'),
        receipt('kept', releasedAt),
        staged('c2'),
        {
          id: 'abandoned',
          chatWatcherBatch: { state: 'staged', batchId: 'x' },
        },
      ],
      legacy: [witness],
      promoted: [
        receipt('sent', releasedAt),
        receipt('kept', releasedAt),
        { id: 'c2' },
      ],
    });
    const { legacy, canonical } = await open().read('both', signal);
    expect(canonical).toEqual({
      revision: saved.canonicalRevision,
      rows: [
        receipt('sent', releasedAt),
        receipt('kept', releasedAt),
        { id: 'c2' },
      ],
    });
    expect(legacy).toEqual({
      revision: saved.legacyRevision,
      raw: saved.legacyRaw,
    });
    expect(JSON.parse(saved.legacyRaw ?? '')).toMatchObject({
      version: 1,
      watchers: [witness],
    });
  });

  let botRevision: number;
  const stop = new AbortController();
  const both: Change = { canonical: [{ id: 'c2' }], legacy: [{ id: 'l2' }] };
  const promoting = (row: CanopyJsonValue): Change => ({
    canonical: [row, { id: 'c2' }],
    legacy: [{ id: 'l2' }],
    promoted: [{ id: 'c2' }],
  });
  const big = 'x'.repeat(9 * 1024 * 1024);
  const unreadable: Partial<WatcherStoreOptions> = {
    withBotFenceLock: (_fences, run) =>
      run({ status: 'unavailable', message: 'Unreadable.' }),
  };
  it.each<[string, Change, object, Partial<WatcherStoreOptions>?, object?]>([
    [
      'the watchers changed since they were read',
      both,
      code('revisionChanged'),
      {},
      { expectedLegacyRevision: null },
    ],
    [
      'the chat watchers changed since they were read',
      both,
      code('revisionChanged'),
      {},
      { expectedCanonicalRevision: null },
    ],
    ...(['canonicalRowChanges', 'legacyRowChanges'] as const).flatMap((list) =>
      Object.entries({
        'a row that is not there': [{ keepFrom: 2, count: 2 }],
        'one row twice': [
          { keepFrom: 0, count: 1 },
          { row: { id: 'new' } },
          { keepFrom: 0, count: 1 },
        ],
        'rows that overlap': [
          { keepFrom: 1, count: 2 },
          { keepFrom: 0, count: 2 },
        ],
        'rows inside other rows': [
          { keepFrom: 0, count: 3 },
          { keepFrom: 1, count: 1 },
        ],
      }).map(([what, rows]): [string, Change, object, object, object] => {
        const reordered = [
          { keepFrom: 2, count: 1 },
          { keepFrom: 0, count: 2 },
        ];
        const forList = (name: string): object[] =>
          name === list ? rows : reordered;
        return [
          `${list} keeps ${what}`,
          {},
          invalid,
          {},
          {
            canonicalRowChanges: forList('canonicalRowChanges'),
            legacyRowChanges: { updatedAt, rows: forList('legacyRowChanges') },
          },
        ];
      }),
    ),
    [
      'they are too large',
      {
        canonical: [{ id: 'c2' }],
        legacy: [
          { id: 'l2', big },
          { id: 'l3', big },
        ],
      },
      invalid,
    ],
    [
      'the final list holds a row that was never staged',
      { ...both, promoted: [{ id: 'forged' }] },
      invalid,
    ],
    ...[undefined, recent(), 'not a date'].map(
      (released): [string, Change, object] => [
        `a delivery released at ${released} would be forgotten`,
        promoting(receipt('sent', released)),
        invalid,
      ],
    ),
    [
      'the Bot has moved to another chat',
      { ...both, fences: [fence(0)], token: 't' },
      {
        payload: {
          code: containing('botFenceMismatch'),
          kind: 'conflict',
          details: {
            canonicalPublished: false,
            botIds: ['bot--alpha'],
            rowIds: ['c2'],
          },
        },
      },
    ],
    [
      'the Bot list cannot be read',
      { ...both, fences: [fence()], token: 't' },
      code('admissionUnavailable'),
      unreadable,
    ],
    [
      'nothing can check the Bot',
      { ...both, fences: [fence()], token: 't' },
      code('admissionUnavailable'),
      { withBotFenceLock: undefined },
    ],
    [
      'the Bot moves while Windows holds the file',
      { ...both, fences: [fence()], token: 't' },
      code('botFenceMismatch'),
      {
        platform: 'win32',
        rename: busyOnce(),
        sleep: (): Promise<void> => {
          botRevision = 2;
          return Promise.resolve();
        },
      },
    ],
    [
      'the caller stops while Windows holds the file',
      both,
      { name: 'AbortError' },
      {
        platform: 'win32',
        rename: busyOnce(),
        sleep: (): Promise<void> => {
          stop.abort(new DOMException('Aborted', 'AbortError'));
          return Promise.resolve();
        },
      },
    ],
  ])(
    'saves nothing when %s',
    async (_case, change, expected, options = {}, revisions = {}) => {
      botRevision = 1;
      await commit(open(), {
        canonical: [{ id: 'c1' }, { id: 'c3' }, { id: 'c4' }],
        legacy: [{ id: 'l1' }, { id: 'l3' }, { id: 'l4' }],
      });
      const before = await disk();
      const store = open({
        withBotFenceLock: (fences, run) => {
          const failed = fences.filter(
            ({ primary }) => primary?.revision !== botRevision,
          );
          return run(
            failed.length ? { status: 'mismatch', failed } : { status: 'ok' },
          );
        },
        confirmAdmission: admitted,
        ...options,
      });
      await refused(
        commit(
          store,
          change,
          stop.signal.aborted ? signal : stop.signal,
          revisions,
        ),
        expected,
      );
      expect(await disk()).toEqual(before);
    },
  );

  it('rejects oversized watcher writes before waiting for admission', async (): Promise<void> => {
    const gate = Promise.withResolvers<{ outcome: 'admitted' }>();
    const confirmAdmission = jest.fn((): typeof gate.promise => gate.promise);
    const store = open({ confirmAdmission });
    const first = commit(store, { canonical: [{ id: 'head' }], token: 't' });
    try {
      await until(() => confirmAdmission.mock.calls.length === 1);
      const oversized = store.commit(
        {
          expectedCanonicalRevision: null,
          canonicalRows: [
            {
              id: 'too-big',
              blob: 'x'.repeat(WATCHER_STORE_MAX_FILE_BYTES + 128),
            },
          ],
        },
        signal,
      );
      await refused(Promise.race([oversized, settle()]), invalid);
    } finally {
      gate.resolve({ outcome: 'admitted' });
      await first;
    }
  });

  it('leaves the watcher list alone when stopped halfway', async () => {
    const halfway = new AbortController();
    const store = open({
      rename: async (from, to) => {
        await rename(from, to);
        halfway.abort(new DOMException('Aborted', 'AbortError'));
      },
    });
    await refused(
      commit(
        store,
        { canonical: [staged('c2')], legacy: [witness] },
        halfway.signal,
      ),
      { name: 'AbortError' },
    );
    expect(await store.read('both', signal)).toMatchObject({
      legacy: { raw: null },
      canonical: { rows: [staged('c2')] },
    });
  });

  it.each<[string, () => Partial<WatcherStoreOptions>]>([
    [
      'the disk fills up',
      (): Partial<WatcherStoreOptions> => {
        let writes = 0;
        return {
          rename: async (from, to): Promise<void> => {
            if (++writes === 3)
              throw Object.assign(new Error('full'), { code: 'ENOSPC' });
            await rename(from, to);
          },
        };
      },
    ],
    [
      'the Bot is refused',
      (): Partial<WatcherStoreOptions> => {
        let checks = 0;
        return {
          confirmAdmission: (): ReturnType<ConfirmWatcherAdmission> =>
            ++checks < 3 ? admitted() : Promise.resolve({ outcome: 'refused' }),
        };
      },
    ],
  ])(
    'reports watchers as saved when only the last tidy-up fails: %s',
    async (_case, options) => {
      const store = open({
        withBotFenceLock: (_fences, run) => run({ status: 'ok' }),
        confirmAdmission: admitted,
        ...options(),
      });
      const saved = await commit(store, {
        canonical: [staged('c2')],
        legacy: [witness],
        promoted: [{ id: 'c2' }],
        fences: [fence()],
        token: 't',
      });
      expect(await open().read('both', signal)).toEqual({
        legacy: { revision: saved.legacyRevision, raw: saved.legacyRaw },
        canonical: {
          revision: saved.canonicalRevision,
          rows: [staged('c2')],
        },
      });
    },
  );

  it.each<[string, (path: string) => Promise<void>]>([
    [
      'from a newer version',
      (path): Promise<void> => writeFile(path, '{"version":2,"watchers":[]}\n'),
    ],
    ['damaged', (path): Promise<void> => writeFile(path, '{')],
    [
      'too large',
      (path): Promise<void> =>
        writeFile(path, 'a'.repeat(WATCHER_STORE_MAX_FILE_BYTES + 16)),
    ],
    [
      'a symlink',
      (path): Promise<void> => symlink(join(dir, 'elsewhere'), path),
    ],
    [
      'a hard link',
      (path): Promise<void> => link(join(dir, 'elsewhere'), path),
    ],
  ])(
    'refuses a watcher file that is %s, and never overwrites it',
    async (_case, make) => {
      await writeFile(join(dir, 'elsewhere'), '{"version":1,"watchers":[]}\n');
      await make(join(dir, WATCHER_LEGACY_FILE_NAME));
      const before = await disk();
      for (const platform of ['linux', 'win32']) {
        const store = open({ platform });
        for (const scope of ['legacy', 'both'] as const)
          await refused(store.read(scope, signal), code('unreadable'));
        await refused(
          store.commit(
            {
              expectedLegacyRevision: null,
              legacy: { version: 1, updatedAt, watchers: [] },
            },
            signal,
          ),
          code('unreadable'),
        );
      }
      expect(await disk()).toEqual(before);
      await open().commit(
        { expectedCanonicalRevision: null, canonicalRows: [receipt('r')] },
        signal,
      );
      expect(await open().read('canonical', signal)).toMatchObject({
        canonical: { rows: [receipt('r')] },
      });
    },
  );

  it('treats the Bots switch as unknown until it can be read', async () => {
    const gate = createLabsChoicesBotsGate(dir);
    const path = join(dir, ...BOTS_EFFECTIVE_GATE_RELATIVE_PATH);
    await mkdir(dirname(path), { recursive: true });
    const states = [await gate.refreshState?.()];
    for (const text of [
      '{bad json',
      '{"version":2,"enabled":false}',
      '{"version":1,"enabled":false}',
      '{"version":1,"enabled":true}',
    ]) {
      await writeFile(`${path}.next`, text);
      await rename(`${path}.next`, path);
      states.push(await gate.refreshState?.());
    }
    expect(states).toEqual([
      'unavailable',
      'unavailable',
      'unavailable',
      'disabled',
      'enabled',
    ]);
  });

  const serve = (
    options: Partial<WatcherStoreOptions> = {},
  ): CanopyDispatcher => {
    const { module } = createWatcherStoreModule({
      ...base(),
      withBotFenceLock: (_fences, run) => run({ status: 'ok' }),
      ...options,
    });
    return createCanopyDispatcher({ profile: 'core+worker', ...module });
  };
  const COMMIT = 'core.initiatedWork.watcher.store.commit';
  const RESPOND = 'core.initiatedWork.watcher.store.admission.respond';
  const REQUESTS = 'core.initiatedWork.watcher.store.admissionRequests';
  const botWatcher = {
    expectedCanonicalRevision: null,
    canonicalRows: [{ id: 'c2' }],
    canonicalBotFences: [fence()],
    admissionToken: 'token',
  };

  it('saves a Bot watcher only while a desktop is there to admit it', async () => {
    const dispatcher = serve();
    const save = (): Promise<unknown> =>
      dispatcher.instruction(COMMIT, botWatcher, { caller: desktop });
    await refused(save(), code('admissionUnavailable'));
    const first = new AbortController();
    const second = new AbortController();
    const requests: unknown[] = [];
    const listen = async (owner: AbortController): Promise<void> => {
      await dispatcher.openStream(
        REQUESTS,
        { cursor: null },
        {
          caller: desktop,
          signal: owner.signal,
          onFrame: (frame): void => {
            if (frame.kind === 'item') requests.push(frame.item);
          },
        },
      );
    };
    const next = async (): Promise<string> => {
      await until(() => requests.length === 1);
      const item = WatcherStoreAdmissionRequestSchema.parse(requests.shift());
      expect(item).toMatchObject({
        stage: 'canonical',
        admissionToken: 'token',
      });
      return item.requestId;
    };
    try {
      await listen(first);
      await listen(second);
      const rejected = refused(save(), {
        payload: { kind: 'conflict', details: { rowIds: ['c2'] } },
      });
      await dispatcher.instruction(
        RESPOND,
        {
          requestId: await next(),
          outcome: 'refused',
          rowIds: ['c2'],
        },
        { caller: desktop },
      );
      await rejected;
      const detached = refused(save(), code('admissionUnavailable'));
      await next();
      const left = Date.now();
      second.abort();
      await detached;
      expect(Date.now() - left).toBeLessThan(2_000);
      expect(await disk()).toEqual([]);
      const approved = save();
      await dispatcher.instruction(
        RESPOND,
        {
          requestId: await next(),
          outcome: 'admitted',
        },
        { caller: desktop },
      );
      await approved;
      expect(await disk()).toHaveLength(1);
    } finally {
      second.abort();
      first.abort();
    }
  });

  it('lets only the desktop that started the daemon admit watchers over its socket', async () => {
    const { module } = createWatcherStoreModule({
      ...base(),
      withBotFenceLock: (_fences, run) => run({ status: 'ok' }),
    });
    const { dispatcher, operations } = createRuntimeProfileGraph({
      profile: 'core+worker',
      identity: { runtimeId: 'rt', hostId: 'host', authorityId: 'desktop' },
      phaseDeadlineMs: 1_000,
      principalFor: () => 'interface',
      modules: [module],
    });
    const auth = { secret: 'test-secret', dataRootHash: '0'.repeat(64) };
    for (const trusted of [true, false]) {
      const [clientWire, serverWire] = duplexPair();
      const incoming: AsyncIterator<unknown, unknown> =
        serverWire[Symbol.asyncIterator]();
      const closing = Promise.withResolvers<void>();
      const plane = serveCanopyDaemonControlPlane({
        binding: {
          listener: {
            address: { kind: 'unix-socket', path: join(dir, 'cp.sock') },
            connections: async function* () {
              yield {
                signal,
                read: async (): Promise<Uint8Array | null> => {
                  const { value } = await incoming.next();
                  return value instanceof Uint8Array
                    ? new Uint8Array(value)
                    : null;
                },
                write: (chunk: Uint8Array): Promise<void> =>
                  new Promise((resolve) => {
                    serverWire.write(chunk, () => resolve());
                  }),
                close: (): Promise<void> => {
                  serverWire.end();
                  return Promise.resolve();
                },
              };
              await closing.promise;
            },
            close: (): Promise<void> => {
              closing.resolve();
              return Promise.resolve();
            },
          },
          auth,
        },
        dispatcher,
        operations,
        callerFor: () => ({
          ...desktop,
          dispatchTagPrincipal: undefined,
          grants: [
            'core.runtime.read',
            'core.client.manage',
            WATCHER_STORE_GRANT,
          ],
        }),
        dispatchTagPrincipalFor: () =>
          trusted ? DESKTOP_DISPATCH_TAG_PRINCIPAL : undefined,
        buildVersion: 'test',
        onIdle: () => undefined,
      });
      try {
        const connection = await createCanopyFramedConnection(clientWire, {
          role: 'client',
          auth,
        });
        try {
          let id = 0;
          const deadline = AbortSignal.timeout(4_000);
          const receive = async (match: {
            readonly id?: number;
            readonly method?: string;
          }): Promise<object> => {
            for (;;) {
              deadline.throwIfAborted();
              const message = await connection.receive({ signal: deadline });
              if (
                Object.entries(match).every(
                  ([key, value]) => Reflect.get(message, key) === value,
                )
              )
                return message;
            }
          };
          const send = async (
            method: `core.${string}.${string}`,
            params: Record<string, unknown>,
          ): Promise<number> => {
            id += 1;
            await connection.send({ jsonrpc: '2.0', id, method, params });
            return id;
          };
          const rpc = async (
            method: `core.${string}.${string}`,
            params: Record<string, unknown>,
          ): Promise<void> => {
            expect(
              await receive({ id: await send(method, params) }),
            ).toHaveProperty('result');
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
            clientInstanceId: 'electron-main',
            interfaceKind: 'desktop',
            label: 'Test',
            interactive: false,
            foreground: false,
            renewalIntervalMs: 30_000,
            _meta: { idempotencyKey: `lease-${trusted}` },
          });
          await rpc(REQUESTS, { cursor: null });
          if (trusted) {
            const saving = await send(COMMIT, botWatcher);
            const asked = await receive({ method: `${REQUESTS}.item` });
            const params: unknown = Reflect.get(asked, 'params');
            const { requestId } = WatcherStoreAdmissionRequestSchema.parse(
              Reflect.get(Object.assign({}, params), 'item'),
            );
            await send(RESPOND, {
              requestId,
              outcome: 'admitted',
            });
            const canonicalRevision: unknown =
              expect.stringMatching(/^[a-f0-9]{64}$/);
            expect(await receive({ id: saving })).toMatchObject({
              result: { canonicalRevision },
            });
          } else {
            expect(await receive({ method: `${REQUESTS}.end` })).toMatchObject({
              params: {
                outcome: 'error',
                error: { kind: 'permission_denied' },
              },
            });
          }
        } finally {
          connection.close();
        }
      } finally {
        await plane.close();
      }
    }
  });

  it('reads and saves only what changed since the caller last looked', async () => {
    const store = open();
    const rows = [{ id: 'one' }, { id: 'two' }, { id: 'three' }];
    const first = await commit(store, { canonical: rows, legacy: rows });
    const known = {
      legacy: first.legacyRevision ?? undefined,
      canonical: first.canonicalRevision ?? undefined,
    };
    expect(await store.read('both', signal, known)).toEqual({
      unchanged: ['legacy', 'canonical'],
    });
    const { canonicalRevision } = await commit(store, {}, signal, {
      canonicalRowChanges: [
        { keepFrom: 2, count: 1 },
        { row: { id: 'new' } },
        { keepFrom: 0, count: 1 },
      ],
    });
    expect(await store.read('both', signal, known)).toEqual({
      canonical: {
        revision: canonicalRevision,
        rows: [{ id: 'three' }, { id: 'new' }, { id: 'one' }],
      },
      unchanged: ['legacy'],
    });
  });

  describe('that run a command, with no desktop app open', () => {
    type Row = { [key: string]: CanopyJsonValue };
    type Prepare = CommandWatcherHost['prepare'];
    type Run = (stop: AbortSignal) => Promise<CommandWatcherOutcome>;
    interface Read {
      readonly revision: string | null;
      readonly rows: Row[];
    }
    const armedAt = '2026-12-25T08:00:00.000Z';
    const awayMs = 120_000;
    let at: number;
    let timers: Set<{ readonly run: () => void; readonly due: number }>;
    let prepare: jest.Mock<ReturnType<Prepare>, Parameters<Prepare>>;
    let stop: () => Promise<void>;
    let connect: () => void;
    let app: CanopyDispatcher;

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
    const file = (watchers: Row[]): string =>
      JSON.stringify({ version: 1, updatedAt: armedAt, watchers });
    const isRows = (value: unknown): value is Row[] => Array.isArray(value);
    const parsed = (raw: string): Row[] => {
      const file: unknown = JSON.parse(raw);
      const watchers: unknown =
        typeof file === 'object' && file && Reflect.get(file, 'watchers');
      if (!isRows(watchers)) throw new Error('Expected saved watchers.');
      return watchers;
    };
    const rows = async (): Promise<Row[]> =>
      parsed(await readFile(join(dir, WATCHER_LEGACY_FILE_NAME), 'utf8'));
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
    const advance = (ms: number): void => {
      at += ms;
      for (const timer of [...timers])
        if (timer.due <= at) {
          timers.delete(timer);
          timer.run();
        }
    };
    const reaches = (check: () => boolean | Promise<boolean>): Promise<void> =>
      until(() => {
        advance(0);
        return check();
      });
    const fires = (): Promise<void> =>
      reaches(async () =>
        (await rows()).every(({ status }) => status === 'firing'),
      );
    const read = async (): Promise<Read> => {
      const { legacy } = WatcherStoreReadResultSchema.parse(
        await app.query(
          'core.initiatedWork.watcher.store.read',
          { scope: 'legacy' },
          { caller: desktop },
        ),
      );
      return {
        revision: legacy?.revision ?? null,
        rows: parsed(legacy?.raw ?? file([])),
      };
    };
    const write = (from: Read, next: Row[], whole = true): Promise<unknown> =>
      app.instruction(
        COMMIT,
        {
          expectedLegacyRevision: from.revision,
          ...(whole
            ? { legacy: { version: 1, updatedAt: armedAt, watchers: next } }
            : {
                legacyRowChanges: {
                  updatedAt: armedAt,
                  rows: toWatcherRowChanges(next, from.rows),
                },
              }),
        },
        { caller: desktop },
      );
    async function watch(
      watchers: Row[],
      run: Run | null,
      options: Partial<WatcherStoreOptions> = {},
    ): Promise<void> {
      await writeFile(join(dir, WATCHER_LEGACY_FILE_NAME), file(watchers));
      let presence: 'attached' | 'detached' = 'detached';
      let changed = (): void => undefined;
      prepare = jest.fn<ReturnType<Prepare>, Parameters<Prepare>>(() =>
        Promise.resolve(run),
      );
      const { module } = createWatcherStoreModule({
        ...base(),
        now: () => new Date(at),
        ...options,
        commandWatchers: {
          host: { prepare, close: () => Promise.resolve() },
          presence: {
            presence: () => presence,
            onPresenceChange: (listener) => {
              changed = listener;
              return (): void => undefined;
            },
          },
          options: {
            now: () => at,
            setTimer: (callback, ms) => {
              const timer = { run: callback, due: at + ms };
              timers.add(timer);
              return (): void => void timers.delete(timer);
            },
          },
        },
      });
      app = createCanopyDispatcher({ profile: 'core+worker', ...module });
      connect = (): void => {
        presence = 'attached';
        changed();
      };
      const lifecycle = module.services?.[0];
      await lifecycle?.start?.(signal);
      stop = async (): Promise<void> => {
        await lifecycle?.stop?.[3]?.(signal);
      };
    }
    function running(): {
      run: jest.Mock<ReturnType<Run>, Parameters<Run>>;
      finish: () => void;
    } {
      const result = Promise.withResolvers<CommandWatcherResult | null>();
      return {
        run: jest.fn((stopped: AbortSignal) => {
          stopped.addEventListener('abort', () => result.resolve(null));
          return result.promise;
        }),
        finish: () => result.resolve(exited(0, 'ready')),
      };
    }
    const found = {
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

    beforeEach(() => {
      at = Date.parse('2026-12-25T09:00:00.000Z');
      timers = new Set();
      stop = (): Promise<void> => Promise.resolve();
    });
    afterEach(() => stop());

    it('run once when the app has been away for a while, and keep the result for it', async () => {
      const run = jest.fn(() => Promise.resolve(exited(0, 'ready')));
      await watch([watcher('build')], run);
      advance(awayMs - 1);
      await read();
      advance(awayMs - 1);
      await settle();
      expect(prepare).not.toHaveBeenCalled();
      advance(1);
      await fires();
      expect(await rows()).toMatchObject([found]);
      expect(prepare.mock.calls[0]?.[0]).toEqual({
        watcherId: 'build',
        projectId: 'project-1',
        worktreeId: 'task-1',
        command: 'test -f done',
        cwd: '/work/task-1',
        armedAt,
      });
      advance(24 * 60 * 60_000);
      await settle();
      expect(run).toHaveBeenCalledTimes(1);
    });

    it.each([true, false])(
      'keep a running check and its result when the app opens and saves its older list (whole list: %s)',
      async (whole) => {
        const { run, finish } = running();
        await watch([watcher('build')], run);
        advance(awayMs);
        await reaches(() => run.mock.calls.length === 1);
        connect();
        const during = await read();
        expect(
          dueLocalWatcherIds(
            file(during.rows),
            at + COMMAND_CHECK_LEASE_MS - 1,
          ),
        ).toEqual([]);
        finish();
        await fires();
        await write(during, [...during.rows, watcher('added')], whole);
        expect(await rows()).toMatchObject([found, { id: 'added' }]);
        await write(await read(), during.rows, whole);
        expect(await rows()).toMatchObject([found]);
        const last = await read();
        await write(last, [], whole);
        expect(await rows()).toEqual([]);
        await refused(
          write(last, [watcher('late')], whole),
          code('revisionChanged'),
        );
        expect(run).toHaveBeenCalledTimes(1);
      },
    );

    it('try again after the interval and report the last try', async () => {
      const run = jest.fn(() => Promise.resolve(exited(1)));
      await watch([watcher('build', { attempts: 1 })], run);
      advance(awayMs);
      await reaches(async () =>
        JSON.stringify(await rows()).includes('"running":false'),
      );
      expect(await rows()).toMatchObject([
        {
          status: 'active',
          runtimeState: {
            attempts: 2,
            nextAttemptAt: new Date(at + 60_000).toISOString(),
          },
        },
      ]);
      advance(60_000);
      await fires();
      const event = { outcome: 'failure', reason: 'max_attempts', attempts: 3 };
      expect(await rows()).toMatchObject([
        { runtimeState: { pendingDelivery: { event } } },
      ]);
      expect(run).toHaveBeenCalledTimes(2);
    });

    it('count a try that a crash cut off, and never repeat it', async () => {
      const cutOff = { running: true, nextAttemptAt: armedAt };
      const run = jest.fn(() => Promise.resolve(exited(0)));
      await watch(
        [
          watcher('more', { ...cutOff, attempts: 1 }),
          watcher('last', { ...cutOff, attempts: 3 }),
        ],
        run,
      );
      advance(awayMs);
      await fires();
      const last = { reason: 'interrupted', attempts: 3 };
      expect(await rows()).toMatchObject([
        { runtimeState: { pendingDelivery: { event: { attempts: 2 } } } },
        { runtimeState: { pendingDelivery: { event: last } } },
      ]);
      expect(run).toHaveBeenCalledTimes(1);
      expect(
        prepare.mock.calls.map(([check]) => check.interruptedAttempt),
      ).toEqual([1, 3]);
    });

    const changing = (row: Row, change: Row): Row => {
      const state = row.runtimeState;
      const isState =
        typeof state === 'object' && state !== null && !Array.isArray(state);
      return {
        ...row,
        runtimeState: { ...(isState ? state : {}), ...change },
      };
    };
    const neverStarts = async (
      watchers: Row[],
      meanwhile: Row = {},
    ): Promise<Row[]> => {
      let stopping: Promise<void> | undefined;
      let left: Row[] = [];
      await watch(watchers, async () => {
        left = (await rows()).map((row) => changing(row, meanwhile));
        await writeFile(join(dir, WATCHER_LEGACY_FILE_NAME), file(left));
        stopping = stop();
        return 'not_started';
      });
      advance(awayMs);
      await reaches(() => stopping !== undefined);
      await stopping;
      return left;
    };

    it('give back a try that never started, and still count the one a crash cut off before it', async () => {
      const cutOff = watcher('build', { attempts: 1, running: true });
      expect(await neverStarts([cutOff])).toMatchObject([
        { runtimeState: { attempts: 2, running: true } },
      ]);
      expect((await rows())[0]?.runtimeState).toEqual(cutOff.runtimeState);
      await watch(await rows(), () => Promise.resolve(exited(0, 'ready')));
      advance(awayMs);
      await fires();
      expect(prepare.mock.calls[0]?.[0].interruptedAttempt).toBe(1);
      expect(await rows()).toMatchObject([
        { runtimeState: { pendingDelivery: { event: { attempts: 2 } } } },
      ]);
    });

    it.each<[string, Row]>([
      ['started a newer try', { attempts: 2 }],
      ['took a newer lease', { nextAttemptAt: '2026-12-26T09:00:00.000Z' }],
      ['ended the try', { running: false }],
      [
        'saved a result',
        {
          pendingDelivery: {
            eventId: 'event-1',
            attempts: 0,
            event: {
              type: 'local_watcher_resolved',
              completedAt: armedAt,
              outcome: 'success',
              reason: 'exit_zero',
              attempts: 1,
            },
          },
        },
      ],
    ])(
      'do not give back a try after another service %s',
      async (_what, theirs) => {
        const left = await neverStarts([watcher('build')], theirs);
        expect(left).toHaveLength(1);
        expect(await rows()).toEqual(left);
      },
    );

    it('keep a cancel the app saved when a try is given back', async () => {
      const cancel = { cancellationPending: { previousStatus: 'active' } };
      const own = watcher('build');
      await neverStarts([own], cancel);
      expect((await rows())[0]?.runtimeState).toEqual(
        changing(own, cancel).runtimeState,
      );
    });

    it('leave alone what only the app may run', async () => {
      const place = { projectId: 'project-1', worktreeId: 'task-1' };
      const chat = { ...place, chatId: 'chat-1' };
      const elsewhere = { ...place, worktreeId: 'task-2', createdAt: armedAt };
      const bot = { ...chat, projectId: `bot--${'0'.repeat(26)}` };
      const left = [
        watcher('refused'),
        watcher('bot', {}, { destination: bot }),
        watcher('bot-turn', {}, { botModeOrigins: ['app_advisor'] }),
        watcher(
          'delegate',
          {},
          { destination: { ...chat, delegationId: 'd' } },
        ),
        watcher('shared', {}, { executionContext: 'organization:acme' }),
        watcher('elsewhere', {}, { executionScope: elsewhere }),
        watcher('stopping', {
          cancellationPending: { previousStatus: 'active' },
        }),
      ];
      await watch(left, null);
      advance(awayMs);
      await reaches(() => prepare.mock.calls.length > 0);
      await settle();
      expect(await rows()).toEqual(left);
      expect(
        prepare.mock.calls.every(([check]) => check.watcherId === 'refused'),
      ).toBe(true);
    });

    it('stop when their watcher is deleted', async () => {
      const { run } = running();
      await watch([watcher('build')], run);
      advance(awayMs);
      await reaches(() => run.mock.calls.length === 1);
      connect();
      await write(await read(), []);
      await reaches(() => run.mock.calls[0]?.[0].aborted === true);
      expect(await rows()).toEqual([]);
    });

    it('keep trying to save a result the disk refused, without running again', async () => {
      let renames = 0;
      const run = jest.fn(() => Promise.resolve(exited(0, 'ready')));
      await watch([watcher('build')], run, {
        rename: (from, to) =>
          ++renames === 2
            ? Promise.reject(new Error('disk full'))
            : rename(from, to),
      });
      advance(awayMs);
      await reaches(() =>
        [...timers].some(({ due }) => renames === 2 && due === at + 1_000),
      );
      expect(await rows()).toMatchObject([
        { status: 'active', runtimeState: { attempts: 1, running: true } },
      ]);
      advance(1_000);
      await fires();
      expect(await rows()).toMatchObject([found]);
      expect(run).toHaveBeenCalledTimes(1);
    });
  });

  it('wakes the desktop for watchers that are due, and waits longer after each failure', async () => {
    const T0 = '2026-12-19T01:00:00Z';
    const row = (
      id: string,
      at: string,
      status = 'active',
    ): CanopyJsonValue => ({
      id,
      status,
      runtimeState: { kind: 'local_watcher', nextAttemptAt: at },
    });
    const now = Date.parse(T0);
    expect(dueLocalWatcherIds('{', now)).toEqual([]);
    expect(
      dueLocalWatcherIds(
        JSON.stringify({
          version: 1,
          updatedAt: T0,
          watchers: [
            row('due', T0),
            row('overdue', '2026-12-19T00:59:00Z', 'firing'),
            row('later', '2026-12-19T01:05:00Z'),
            row('fired', T0, 'fired'),
            {
              id: 'cancelling',
              status: 'active',
              runtimeState: {
                kind: 'local_watcher',
                nextAttemptAt: T0,
                cancellationPending: {},
              },
            },
            { kind: 'admission_pending_watcher', watcher: row('w', T0) },
          ],
        }),
        now,
      ),
    ).toEqual(['overdue', 'due']);

    let attached = false;
    let changed = (): void => undefined;
    let expire = (): void => undefined;
    const timers: { run: () => void; ms: number }[] = [];
    const ticks: { ids: readonly string[]; signal: AbortSignal }[] = [];
    let answer: () => Promise<WatcherSchedulerTickAnswer> = () =>
      Promise.resolve({ status: 'done', nextCheckInMs: 500 });
    const { module, store } = createWatcherStoreModule({
      ...base(),
      scheduler: {
        host: {
          presence: () => (attached ? 'attached' : 'detached'),
          onPresenceChange: (listener) => {
            changed = listener;
            return (): undefined => undefined;
          },
          tick: ({ watcherIds }, tick) => {
            ticks.push({ ids: watcherIds, signal: tick });
            return answer();
          },
        },
        options: {
          now: () => now,
          tickTimeoutMs: 999,
          backoffMinMs: 100,
          backoffMaxMs: 300,
          setTimer: (run, ms) => {
            if (ms === 999) expire = run;
            else timers.push({ run, ms });
            return (): undefined => undefined;
          },
        },
      },
    });
    const presence = (value: boolean): void => {
      attached = value;
      changed();
    };
    const waits = (count: number): Promise<void> =>
      until(() => timers.length === count);
    const [scheduler] = module.services ?? [];
    await scheduler.start?.(signal);
    try {
      await commit(store, { legacy: [row('w1', '2026-12-19T00:59:00Z')] });
      await settle();
      expect(ticks).toEqual([]);
      presence(true);
      await waits(1);
      expect(ticks[0].ids).toEqual(['w1']);
      for (const next of [
        (): typeof answer extends () => infer R ? R : never =>
          Promise.resolve({ status: 'busy' }),
        (): Promise<{ status: 'not_ready' }> =>
          Promise.resolve({ status: 'not_ready' as const }),
        (): Promise<never> => Promise.reject(new Error('boom')),
        (): Promise<{ status: 'done'; nextCheckInMs: number }> =>
          Promise.resolve({ status: 'done' as const, nextCheckInMs: 250 }),
      ]) {
        answer = next;
        const count = timers.length;
        timers[count - 1].run();
        await waits(count + 1);
      }
      expect(timers.map(({ ms }) => ms)).toEqual([500, 100, 200, 300, 250]);
      await commit(store, { legacy: [row('w2', '2026-12-19T01:00:05Z')] });
      await waits(6);
      expect(timers[5].ms).toBe(5_000);

      answer = (): Promise<WatcherSchedulerTickAnswer> =>
        new Promise(() => undefined);
      await commit(store, { legacy: [row('w3', T0)] });
      await until(() => ticks.length === 6);
      presence(false);
      presence(true);
      await until(() => ticks.length === 7);
      expire();
      await waits(7);
      expect(timers[6].ms).toBe(100);
      timers[6].run();
      await until(() => ticks.length === 8);
    } finally {
      await scheduler.stop?.[3]?.(signal);
    }
    expect(ticks.slice(5).map((tick) => tick.signal.aborted)).toEqual([
      true,
      true,
      true,
    ]);
  });

  describe('control', () => {
    const recipient = {
      workspaceId: 'ws-1',
      worktreeId: 'wt-1',
      chatId: 'c-1',
    };
    const away = 'core.initiatedWork.watcher.unavailable';
    const failure = (
      kind: CanopyErrorPayload['kind'],
      name?: CanopyErrorPayload['code'],
    ): CanopyOperationError =>
      new CanopyOperationError({
        kind,
        ...(name && { code: name }),
        message: 'No.',
        retry: { kind: 'never' },
      });
    const createWatchers = jest.fn<
      Promise<{ accepted: true; report: string }>,
      []
    >();
    const acknowledgeDelivery = jest.fn<
      ReturnType<WatcherControlHost['acknowledgeDelivery']>,
      Parameters<WatcherControlHost['acknowledgeDelivery']>
    >();
    const setFiringHold = jest.fn<Promise<void>, []>();
    const releaseFiringHold = jest.fn<Promise<void>, []>();
    let detach: () => void;
    let dispatcher: CanopyDispatcher;
    const send = (
      name: string,
      params: object,
      caller: Partial<CanopyCallerDescriptor> = {},
      idempotencyKey?: string,
    ): Promise<unknown> =>
      dispatcher.instruction(`core.initiatedWork.watcher.${name}`, params, {
        caller: { ...desktop, ...caller },
        ...(idempotencyKey && { metadata: { idempotencyKey } }),
      });
    const create = (key: string, extra: object = {}): Promise<unknown> =>
      send(
        'create',
        {
          recipient,
          request: { kind: 'wakeup', delaySeconds: 60 },
          createdBy: 'tool-1',
          chatTurn: true,
          _meta: { idempotencyKey: key },
          ...extra,
        },
        {},
        key,
      );
    const target = {
      scope: 'worktree',
      projectId: 'proj-1',
      worktreeId: 'wt-1',
      chatId: 'chat-0',
    };
    const hold = (chatId: string): Promise<unknown> =>
      send('firingHold.set', { ...target, chatId });
    const release = (chatId: string): Promise<unknown> =>
      send('firingHold.release', { ...target, chatId });

    beforeEach(() => {
      let count = 0;
      createWatchers
        .mockReset()
        .mockImplementation(() =>
          Promise.resolve({ accepted: true, report: `created ${++count}` }),
        );
      for (const mock of [setFiringHold, releaseFiringHold])
        mock.mockReset().mockResolvedValue(undefined);
      acknowledgeDelivery
        .mockReset()
        .mockResolvedValue({ acknowledged: false });
      const controlHost: WatcherControlHost = {
        listWatchers: () => Promise.resolve({ accepted: true, report: '{}' }),
        createWatchers,
        deleteWatchers: () => Promise.resolve({ accepted: true, report: '{}' }),
        setFiringHold,
        releaseFiringHold,
        acknowledgeDelivery,
        onOwnerDetach: (listener) => {
          detach = listener;
          return () => undefined;
        },
      };
      dispatcher = serve({ controlHost });
    });

    it('is closed to every caller but the desktop that started the daemon', async () => {
      const key = { _meta: { idempotencyKey: 'k' } };
      const ack = { watcherId: 'w', deliveryId: 'd', ok: true };
      const wakeup = { kind: 'wakeup', delaySeconds: 60 };
      const list = 'core.initiatedWork.watcher.list';
      const read = 'core.initiatedWork.watcher.store.read';
      const instructions: Record<string, object> = {
        create: { recipient, request: wakeup, createdBy: 't', ...key },
        delete: { recipient, watcherIds: ['w-1'], ...key },
        'firingHold.set': target,
        'firingHold.release': target,
        'delivery.acknowledge': ack,
        'store.commit': botWatcher,
        'store.admission.respond': { requestId: 'r', outcome: 'admitted' },
      };
      for (const caller of [
        { grants: [] },
        { dispatchTagPrincipal: 'remote-peer' },
        { dispatchTagPrincipal: undefined },
      ]) {
        const options = { caller: { ...desktop, ...caller } };
        for (const [name, params] of [
          [list, { recipient, search: {} }],
          [read, { scope: 'both' }],
        ] as const)
          await refused(dispatcher.query(name, params, options), denied);
        for (const [name, params] of Object.entries(instructions))
          await refused(
            send(name, params, caller, '_meta' in params ? 'k' : undefined),
            denied,
          );
      }
      await refused(
        serve().query(list, { recipient, search: {} }, { caller: desktop }),
        code(away),
      );
      for (const unsafe of [
        send('firingHold.set', { ...target, projectId: '../bad' }),
        send('delivery.acknowledge', { ...ack, watcherId: '../bad' }),
        create('k', { createdBy: undefined }),
        send('delete', instructions.delete, {}, 'other-key'),
      ])
        await refused(unsafe, invalid);
      expect(acknowledgeDelivery).not.toHaveBeenCalled();
      const completed = { ...ack, stage: 'completed' };
      const acknowledgements = [
        ack,
        { ...completed, ok: false, error: 'renderer busy' },
        { ...ack, stage: 'received' },
        completed,
        completed,
      ];
      for (const [index, params] of acknowledgements.entries()) {
        const acknowledged =
          index !== 0 && index !== acknowledgements.length - 1;
        acknowledgeDelivery.mockResolvedValueOnce({ acknowledged });
        expect(await send('delivery.acknowledge', params)).toEqual({
          ok: true,
          acknowledged,
        });
      }
      expect(
        acknowledgeDelivery.mock.calls.map(([params]): object => params),
      ).toEqual(acknowledgements);
      expect(createWatchers).not.toHaveBeenCalled();
    });

    it('creates a watcher once per request, retrying only what certainly did not happen', async () => {
      const first = await create('k');
      expect(first).toEqual({ accepted: true, report: 'created 1' });
      const traceparent = `00-${'1'.repeat(32)}-${'1'.repeat(16)}-01`;
      expect(
        await create('k', { _meta: { idempotencyKey: 'k', traceparent } }),
      ).toEqual(first);
      await refused(
        create('k', { request: { kind: 'wakeup', delaySeconds: 180 } }),
        { payload: { kind: 'conflict' } },
      );
      expect(createWatchers).toHaveBeenCalledTimes(1);
      for (const error of [
        failure('failed_precondition', away),
        failure('cancelled'),
        failure('resource_exhausted'),
      ]) {
        createWatchers.mockRejectedValueOnce(error);
        const key = `retry-${createWatchers.mock.calls.length}`;
        await refused(create(key), { payload: { kind: error.payload.kind } });
        expect(await create(key)).toMatchObject({ accepted: true });
      }
      const unknown = 'core.runtime.outcomeUnknown';
      const calls = createWatchers.mock.calls.length;
      createWatchers.mockRejectedValueOnce(failure('unavailable', unknown));
      for (let attempt = 0; attempt < 2; attempt++)
        await refused(create('unknown'), code(unknown));
      expect(createWatchers).toHaveBeenCalledTimes(calls + 1);
    });

    it('holds a limited number of chats and frees a place only when one is really released', async () => {
      const full = { payload: { kind: 'resource_exhausted' } };
      for (let index = 0; index < MAX_HELD_CHAT_TARGETS - 1; index++)
        await hold(`chat-${index}`);
      const slow = Promise.withResolvers<void>();
      setFiringHold.mockReturnValueOnce(slow.promise);
      const last = hold('last');
      try {
        await refused(hold('extra'), full);
      } finally {
        slow.resolve();
        await last;
      }
      setFiringHold.mockRejectedValueOnce(failure('failed_precondition', away));
      await refused(hold('chat-0'), code(away));
      await refused(hold('extra'), full);
      for (const error of [
        failure('failed_precondition', away),
        failure('resource_exhausted'),
      ]) {
        releaseFiringHold.mockRejectedValueOnce(error);
        await refused(release('chat-0'), {
          payload: { kind: error.payload.kind },
        });
        await refused(hold('extra'), full);
      }
      releaseFiringHold.mockRejectedValueOnce(failure('internal'));
      await refused(release('chat-0'), { payload: { kind: 'internal' } });
      await hold('second');
      await release('second');
      await hold('third');
      const releasing = Promise.withResolvers<void>();
      releaseFiringHold.mockReturnValueOnce(releasing.promise);
      const released = release('third');
      try {
        await hold('third');
      } finally {
        releasing.resolve();
        await released;
      }
      await refused(hold('extra'), full);
      detach();
      expect(await hold('extra')).toEqual({ ok: true });
    });
  });
});
