import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type * as HostingModule from '@canopy/core-runtime/node/agent/hosting';
import type { AgentSession } from '@canopy/core-runtime/node/agent/session';
import {
  ChatDeltaJournalWriter,
  promoteToDeltaJournal,
} from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/writer';
import { CHAT_STORAGE_WRITER_NAMESPACES } from '@canopy/core-runtime/node/chat/storage/chat-writer-authority';
import { createResumeQueueStore } from '@canopy/core-runtime/node/chat/usage-limited-chats-store';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type * as StorageModule from '@canopy/core-runtime/storage';
import {
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import type * as SessionManagerModule from '@canopy/desktop-shared/node/agent/session/session-manager';
import {
  CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE,
  type ResumeQueueSnapshot,
  type UsageLimitedChatEntry,
} from '@canopy/desktop-shared/types';
import {
  CORE_AGENT_RESUME_QUEUE_MAX_ERROR,
  CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED,
} from '@canopy/protocol/canopy-core';
import type { AgentModelDefinition } from '@canopy/execution-engine/types/agent-models';
import type * as ResumeQueueRouteModule from '../canopy-runtime/daemon-resume-queue-route';
import {
  acquireChatScopeWriterLock,
  CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
  ChatScopeWriterLockError,
  chatScopeWriterLockPath,
  holdsChatScopeWriterLock,
  releaseChatScopeWriterLock,
  removeChatScopeWriterLock,
} from '../lib/chat-delta-journal/writer-lock';
import '../lib/chat-storage-host-ports';
import { ChatStorageV2 } from '../lib/chat-storage-v2';
import type * as PathsModule from '../lib/paths';
import { getResumeQueueFilePath } from '../lib/paths';
import type * as RegistryModule from '../lib/usage-limited-chats-registry';
import {
  getChatQueueService,
  isMainChatQueueAdmitted,
} from '../services/chat-queue-service';
import type * as ChatStateModule from '../services/chat-state-service';
import {
  ChatStateService,
  type ChatStateServiceOptions,
} from '../services/chat-state-service';
import type * as RepositoryModule from '../services/chat-state-v2-repository';
import type { ChatStateV2Repository } from '../services/chat-state-v2-repository';
import { ResumeQueueService } from '../services/resume-queue-service';
import { ResumeQueueStorage } from '../services/resume-queue-storage';
import {
  readPopulatedCache,
  treeDigests,
} from './helpers/chat-delta-journal-harness';
import {
  crashCases,
  delegationCrashCases,
  delegationReferenceStates,
  expectCrashImage,
  expectDelegationCrashImage,
  expectKilledImage,
  gate,
  killedCrashCases,
  observe,
  observeJournalSyncs,
  openAt,
  referenceStates,
  scope as r0Scope,
  settledYet,
  STEPS,
  useR0Root,
  type DelegationObserved,
  type Format,
  type Observed,
} from './helpers/chat-r0-commit-workload';
import {
  childWriterHost,
  liveChildGroups,
  reapChildWriters,
  startChildWriter,
} from './helpers/chat-writer-child';
import { runApp, type App, type Sender } from './helpers/quit-resume-app';
import {
  openService,
  serviceBundle,
  until,
  type Service,
} from './helpers/quit-resume-service';

jest.mock('../services/attention-tracker', () => ({
  getAttentionTracker: (): { mark: () => void; clear: () => void } => ({
    mark: (): void => undefined,
    clear: (): void => undefined,
  }),
}));

jest.setTimeout(60_000);

const scope = { projectId: 'project', worktreeId: 'worktree' };
let root: string;
const previousDataDir = process.env.CANOPY_DATA_DIR;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'r0-quit-resume-'));
  process.env.CANOPY_DATA_DIR = root;
  resetResolvedCanopyDataDirForTests();
});

afterEach(async () => {
  if (isMainChatQueueAdmitted()) getChatQueueService().resetForTests();
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  resetResolvedCanopyDataDirForTests();
  await rm(root, { recursive: true, force: true });
});

function inertHost(): ChatStateServiceOptions {
  let ids = 0;
  return {
    now: (): number => 1_786_104_000_000,
    createId: (): string => `event-${(ids += 1)}`,
    dispatch: (): Promise<void> => Promise.resolve(),
    authorizeSend: (): Promise<void> => Promise.resolve(),
    approvePlanReview: (): Promise<boolean> => Promise.resolve(true),
    withPlanReviewRevision: async <T>(
      _request: unknown,
      commit: () => Promise<T>,
    ): Promise<{ accepted: true; result: T }> => ({
      accepted: true,
      result: await commit(),
    }),
    cleanupSession: (): Promise<void> => Promise.resolve(),
    recordDiagnostic: (): void => undefined,
  };
}
const lockCode = async (attempt: Promise<unknown>): Promise<unknown> => {
  let current: unknown = await attempt.then(
    () => undefined,
    (error: unknown) => error,
  );
  for (let depth = 0; current && depth < 8; depth += 1) {
    if (current instanceof ChatScopeWriterLockError) return current.code;
    current =
      typeof current === 'object' ? Reflect.get(current, 'cause') : undefined;
  }
  return undefined;
};
const outsideLocks = (path: string): boolean =>
  readPopulatedCache(path) ||
  path.split('/').includes(CHAT_SCOPE_WRITER_LOCKS_DIRECTORY);

describe('a saved chat change', () => {
  const at = useR0Root();
  const references = new Map<Format, Observed[]>();
  const reference = async (format: Format): Promise<Observed[]> => {
    const known =
      references.get(format) ??
      (await referenceStates(join(at(), 'reference'), format));
    references.set(format, known);
    return known;
  };
  let delegations: DelegationObserved[] | undefined;
  const posixIt = process.platform === 'win32' ? it.skip : it;

  afterEach(reapChildWriters);
  afterAll(() => expect(liveChildGroups()).toEqual([]));

  it.each<Format>(['format 3', 'format 4'])(
    'is confirmed and shown only once it is safely on disk, and applied once when retried (%s)',
    async (format) => {
      const order: string[] = [];
      const reached = gate();
      const hold = gate();
      let watching = false;
      observeJournalSyncs(order);
      const repository = openAt(
        join(at(), 'service'),
        format,
        async (point) => {
          if (!watching || point !== 'record-written') return;
          reached.open();
          await hold.wait;
        },
      );
      const service = new ChatStateService({ ...inertHost(), repository });
      await service.command({
        schemaVersion: 1,
        commandId: 'create',
        ...r0Scope,
        command: {
          type: 'chat.create_tab',
          tabId: 'chat',
          title: 'Chat',
          providerType: 'claude',
          model: 'claude-opus-4-6',
        },
      });
      service.subscribe(() => order.push('shown'));
      const envelope = {
        schemaVersion: 1,
        commandId: 'unread',
        ...r0Scope,
        command: { type: 'chat.mark_unread', chatId: 'chat', manual: true },
      } as const;
      order.length = 0;
      watching = true;
      const command = service.command(envelope);
      await reached.wait;
      expect(await settledYet(command)).toBe(false);
      expect(order).toEqual([]);
      hold.open();
      const { outcome, revision } = await command;
      expect(outcome).toBe('applied');
      expect(order.slice(0, 2)).toEqual(['journal-synced', 'shown']);
      expect(await service.command(envelope)).toMatchObject({
        outcome: 'already_applied',
        revision,
      });
      expect(await repository.getRevision(r0Scope)).toBe(revision);
    },
  );

  it('waits for its own sync when it is made while another is being saved', async () => {
    const order: string[] = [];
    const reached = gate();
    const hold = gate();
    let watching = false;
    observeJournalSyncs(order);
    const repository = openAt(
      join(at(), 'queued'),
      'format 4',
      async (point) => {
        if (!watching || point !== 'record-written') return;
        reached.open();
        await hold.wait;
      },
    );
    const save = async (step: number): Promise<void> => {
      const { mutations, options } = STEPS[step];
      const saved = await repository.transact(r0Scope, mutations, options);
      order.push(`saved ${saved.revision}`);
    };
    await save(0);
    await save(1);
    order.length = 0;
    watching = true;
    const first = save(2);
    await reached.wait;
    const saves = [first, save(3), save(4)];
    for (const each of saves) expect(await settledYet(each)).toBe(false);
    hold.open();
    await Promise.all(saves);
    const synced = (event: string): boolean => event === 'journal-synced';
    expect(order.filter((event) => !synced(event))).toEqual([
      'saved 3',
      'saved 4',
      'saved 5',
    ]);
    const beforeSecond = order.slice(0, order.indexOf('saved 4'));
    expect(beforeSecond.filter(synced).length).toBeGreaterThan(1);
  });

  it.each([...crashCases('format 3'), ...crashCases('format 4')])(
    'survives a crash if it was confirmed, and is otherwise all or nothing ($format, $step at $boundary, $image)',
    async (crash) =>
      expectCrashImage(at(), crash, await reference(crash.format)),
  );

  it.each(delegationCrashCases())(
    "keeps a delegated agent's transcript whole after a crash ($step at $boundary)",
    async (crash) => {
      delegations ??= await delegationReferenceStates(join(at(), 'reference'));
      await expectDelegationCrashImage(at(), crash, delegations);
    },
  );

  posixIt.each(killedCrashCases())(
    'survives the app being killed ($step at $boundary)',
    async (crash) =>
      expectKilledImage(
        at(),
        crash,
        await reference('format 4'),
        childWriterHost,
      ),
    120_000,
  );

  posixIt(
    'comes from one app at a time: a second one is refused and changes nothing',
    async () => {
      const shared = join(at(), 'shared');
      const writer = await startChildWriter({
        root: shared,
        socketDirectory: at(),
        pauseStep: 'send',
        pauseAt: 'record-written',
      });
      await writer.send(0);
      const send = writer.send(1);
      send.catch(() => undefined);
      await writer.paused;
      const held = await treeDigests(shared, outsideLocks);
      const contender = openAt(shared, 'format 4');
      expect(
        await lockCode(
          contender.transact(r0Scope, STEPS[2].mutations, STEPS[2].options),
        ),
      ).toBe('WRITER_UNAVAILABLE');
      expect(await treeDigests(shared, outsideLocks)).toEqual(held);
      await contender.drainAll();
      await writer.kill();
      await expect(send).rejects.toThrow(/without replying|exited/);

      const holder = openAt(shared, 'format 4');
      expect(await observe(holder)).toEqual((await reference('format 4'))[2]);
      await holder.transact(r0Scope, STEPS[2].mutations, STEPS[2].options);
      const before = await treeDigests(shared, outsideLocks);
      await rm(join(at(), 'w.sock'));
      const second = await startChildWriter({
        root: shared,
        socketDirectory: at(),
      });
      await expect(second.send(3)).rejects.toThrow(
        /WRITER_UNAVAILABLE|Another process is writing|without replying|exited/,
      );
      await second.kill();
      expect(await treeDigests(shared, outsideLocks)).toEqual(before);
    },
    120_000,
  );
});

interface AppProcess {
  chatState: typeof ChatStateModule;
  repositories: typeof RepositoryModule;
  sessions: typeof SessionManagerModule;
  registry: typeof RegistryModule;
  paths: typeof PathsModule;
}

async function inProcess<T>(run: (app: AppProcess) => Promise<T>): Promise<T> {
  let outcome: { value: T } | undefined;
  await jest.isolateModulesAsync(async () => {
    jest.doMock('@canopy/core-runtime/storage', () => {
      const actual = jest.requireActual<typeof StorageModule>(
        '@canopy/core-runtime/storage',
      );
      return {
        __esModule: true,
        ...actual,
        get STORAGE_OWNERSHIP(): readonly StorageOwnershipRow[] {
          const daemonRows = new Set<string>(
            jest.requireActual<typeof HostingModule>(
              '@canopy/core-runtime/node/agent/hosting',
            ).CHAT_STORAGE_WRITER_NAMESPACES,
          );
          return actual.STORAGE_OWNERSHIP.filter(
            ({ id }) => !daemonRows.has(id),
          );
        },
      };
    });
    const paths = await import('../lib/paths');
    const uninstallRowSource = paths.installDesktopWorktreeRowSource();
    try {
      outcome = {
        value: await run({
          chatState: await import('../services/chat-state-service'),
          repositories: await import('../services/chat-state-v2-repository'),
          sessions:
            await import('@canopy/desktop-shared/node/agent/session/session-manager'),
          registry: await import('../lib/usage-limited-chats-registry'),
          paths,
        }),
      };
    } finally {
      const { disposeElectronDaemonConnections } =
        await import('../canopy-runtime/electron-daemon-access');
      const { peekObservabilityService } = await import('../observability');
      await disposeElectronDaemonConnections();
      await peekObservabilityService()?.dispose();
      uninstallRowSource();
      jest.dontMock('@canopy/core-runtime/storage');
    }
  });
  if (!outcome) throw new Error('The app process returned no result.');
  return outcome.value;
}

function standInSession(
  register: typeof SessionManagerModule.registerSession,
  key: string,
  destroy: () => Promise<void>,
): void {
  const session: Partial<AgentSession> = {
    isDisposed: (): boolean => false,
    destroy,
    setApprovalMode: (): Promise<void> => Promise.resolve(),
  };
  Reflect.apply(register, undefined, [
    key,
    session,
    new AbortController(),
    'claude',
  ]);
}

function relaunch(worktreeId = scope.worktreeId): Promise<{
  status: string | undefined;
  entries: UsageLimitedChatEntry[];
}> {
  return inProcess(async ({ chatState, registry }) => {
    const app = new chatState.ChatStateService(inertHost());
    try {
      const state = await app.getState({ ...scope, worktreeId });
      return {
        status: state.runtimeByChatId['chat-1']?.status,
        entries: await registry.readUsageLimitedChats(true),
      };
    } finally {
      await app.drain();
    }
  });
}

async function runningChat({
  chatState,
  repositories,
}: Pick<AppProcess, 'chatState' | 'repositories'>): Promise<{
  app: ChatStateService;
  repository: ChatStateV2Repository;
}> {
  const repository = new repositories.ChatStateV2Repository({
    enableFormat4: true,
  });
  const app = new chatState.ChatStateService({
    repository,
    ...inertHost(),
  });
  const created = await app.command({
    schemaVersion: 1,
    commandId: 'create',
    ...scope,
    command: {
      type: 'chat.create_tab',
      tabId: 'chat-1',
      title: 'Running chat',
      providerType: 'claude',
      model: 'claude-opus-4-6',
    },
  });
  expect(created.outcome).toBe('applied');
  await repository.transact(
    scope,
    [
      {
        type: 'message.upserted',
        chatId: 'chat-1',
        message: {
          id: 'user-1',
          role: 'user',
          timestamp: 1,
          blocks: [{ type: 'text', text: 'Question' }],
        },
      },
    ],
    { source: 'migration' },
  );
  await app.ingestProviderEvent({
    ...scope,
    chatId: 'chat-1',
    mutationId: 'chat-1:user-1:accepted',
    turnUserMessageId: 'user-1',
    data: {
      type: CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE,
      canopy_turn_user_message_id: 'user-1',
    },
  });
  await repository.transact(
    scope,
    [
      {
        type: 'runtime.patched',
        chatId: 'chat-1',
        runtime: {
          status: 'streaming',
          activeTurn: { userMessageId: 'user-1', startedAt: 1 },
          queuedMessageIds: [],
        },
      },
    ],
    { source: 'provider' },
  );
  return { app, repository };
}

async function quitWithTeardownPending(): Promise<void> {
  await inProcess(async ({ sessions, ...modules }) => {
    const { repository } = await runningChat(modules);

    const key = sessions.buildSessionKey(
      scope.projectId,
      scope.worktreeId,
      'chat-1',
    );
    let teardownStarted: () => void = (): void => undefined;
    const tearingDown = new Promise<void>((resolve) => {
      teardownStarted = resolve;
    });
    standInSession(sessions.registerSession, key, (): Promise<void> => {
      teardownStarted();
      return new Promise<void>(() => undefined);
    });
    sessions.markTurnActive(key, 'user-1');
    void sessions.destroyAllSessions({ recordInterrupted: true });
    await tearingDown;
    await repository.drainAll();
  });
}

async function expectInterruptedOnce(worktreeId?: string): Promise<void> {
  const first = await relaunch(worktreeId);
  expect(first.status).toBe('interrupted');
  expect(first.entries).toEqual([
    expect.objectContaining({
      projectId: scope.projectId,
      chatId: 'chat-1',
      resumeReason: 'app_shutdown',
      interruptedUserMessageId: 'user-1',
    }),
  ]);
  expect(await relaunch(worktreeId)).toEqual(first);
}

it('finds an interrupted chat after an update gives its worktree a new ID', async () => {
  await quitWithTeardownPending();
  const uuid = '5b0d7c1e-3a2f-5e4d-9c8b-7a6f5e4d3c2b';
  await inProcess(async ({ paths }) => {
    const path = paths.getWorkspaceWorktreesFilePath(scope.projectId);
    await mkdir(dirname(path), { recursive: true });
    const worktree = {
      uuid,
      displayName: 'renamed',
      storageKey: scope.worktreeId,
      branchName: 'renamed',
      createdAt: new Date(0).toISOString(),
    };
    await writeFile(
      path,
      JSON.stringify({ version: 2, worktrees: [worktree] }),
    );
  });
  await expectInterruptedOnce(uuid);
});

const queued = (
  revision: number,
  target: ResumeQueueSnapshot['entries'][number]['target'] = {
    kind: 'chat',
    ...scope,
    chatId: 'queued',
  },
): ResumeQueueSnapshot => ({
  version: 1,
  revision,
  paused: false,
  entries: [
    {
      id: 'entry',
      target,
      title: 'Interrupted',
      workspaceName: 'Workspace',
      interruptionId: 'interruption',
      createdAt: 1,
      status: 'waiting',
    },
  ],
});

type SessionLifecycle = NonNullable<
  Parameters<typeof SessionManagerModule.getOrCreateSession>[3]
>;

async function startSession(
  sessions: typeof SessionManagerModule,
  chatId: string,
  onEvent: (data: unknown, settled?: () => void) => Promise<void>,
  lifecycle: SessionLifecycle,
  onDestroy: (emit: (data: unknown) => void) => Promise<void>,
): Promise<(data: unknown) => void> {
  const host = await import('@canopy/core-runtime/node/agent/session');
  const router =
    await import('@canopy/desktop-shared/node/agent/session/session-event-router');
  const { runInAgentWorker } =
    await import('@canopy/desktop-shared/node/lib/agent-worker-context');
  const { windowAgentInterfacePort } =
    await import('../agent-host-adapters/window-agent-interface-port');
  const key = sessions.buildSessionKey(
    scope.projectId,
    scope.worktreeId,
    chatId,
  );
  let emit: (data: unknown) => void = (): void => undefined;
  const realHost = host.agentSessionHostPort();
  const overrides = {
    ensureProviderAuthBaselineForSession: (): Promise<void> =>
      Promise.resolve(),
    isModelBlockedByStoredPolicy: (): Promise<boolean> =>
      Promise.resolve(false),
    assertTurnModelGatewayRoute: (): Promise<void> => Promise.resolve(),
    previewAccountProxySessionRoute: (): Promise<boolean> =>
      Promise.resolve(false),
    workerProviderRuntimeFor: (): Promise<object> =>
      Promise.resolve({
        providerFor: () => ({
          createSession: (
            _options: unknown,
            deliver: (data: unknown) => void | Promise<void>,
          ): AgentSession => {
            emit = (data): void => void deliver(data);
            const session: Partial<AgentSession> = {
              isDisposed: (): boolean => false,
              destroy: () => onDestroy(emit),
              setApprovalMode: (): Promise<void> => Promise.resolve(),
            };
            sessions.registerSession(
              key,
              session as AgentSession,
              new AbortController(),
              'claude',
            );
            return session as AgentSession;
          },
        }),
      }),
  };
  host.resetAgentSessionHostPortForTests();
  host.configureAgentSessionHostPort(
    Object.create(
      realHost,
      Object.getOwnPropertyDescriptors(overrides),
    ) as typeof realHost,
  );
  try {
    await runInAgentWorker({ kind: 'turn', runId: `run-${chatId}` }, () =>
      router.getOrCreateRoutedSession(
        {
          ...scope,
          chatId,
          cwd: root,
          providerType: 'claude',
          executionHarness: 'claude',
          approvalMode: 'ask',
          model: 'claude-opus-4-6',
        },
        onEvent,
        windowAgentInterfacePort(() => null),
        {
          turnUserMessageId: 'user-1',
          acceptTurnRoot: () => Promise.resolve({ accepted: true }),
          drainEventsBeforeRemoval: () => Promise.resolve(),
          ...lifecycle,
        },
      ),
    );
  } finally {
    host.resetAgentSessionHostPortForTests();
    host.configureAgentSessionHostPort(realHost);
  }
  sessions.markTurnActive(key, 'user-1');
  return emit;
}

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 50; turn += 1)
    await new Promise<void>((resolve) => setImmediate(resolve));
};

describe('what a provider sends', () => {
  const reply = (id: string, text: string): object => ({
    type: 'assistant',
    message: { id, role: 'assistant', content: [{ type: 'text', text }] },
  });

  it('is saved to the end of the reply when it arrives while the app is quitting', async () => {
    await inProcess(async ({ sessions, ...modules }) => {
      const { app } = await runningChat(modules);
      const earlierWrite = Promise.withResolvers<void>();
      let tail = Promise.resolve();
      let sequence = 0;
      let stopping = false;
      const emit = await startSession(
        sessions,
        'chat-1',
        (data, settled) => {
          const mutationId = `chat-1:user-1:provider:${(sequence += 1)}`;
          const wait = stopping ? earlierWrite.promise : undefined;
          tail = tail
            .then(async () => {
              await wait;
              await app.ingestProviderEventWithResult({
                ...scope,
                chatId: 'chat-1',
                data,
                mutationId,
                providerType: 'claude',
                turnUserMessageId: 'user-1',
              });
            })
            .catch(() => undefined)
            .finally(settled);
          return tail;
        },
        {
          drainEventsBeforeRemoval: () => {
            if (stopping) earlierWrite.resolve();
            return tail;
          },
        },
        async (send) => {
          stopping = true;
          await new Promise<void>((resolve) => setImmediate(resolve));
          send(reply('reply-end', 'The end.'));
        },
      );
      emit(reply('reply-start', 'The start.'));
      await sessions.destroyAllSessions({ recordInterrupted: true });
      await app.drain();
      earlierWrite.resolve();
      await tail;
    });

    await inProcess(async ({ repositories }) => {
      const repository = new repositories.ChatStateV2Repository({
        enableFormat4: true,
      });
      const { messages } = await repository.page(scope, 'chat-1');
      await repository.drainAll();
      expect(
        messages
          .filter(({ role }) => role === 'assistant')
          .map(({ blocks }) => blocks),
      ).toEqual([
        [expect.objectContaining({ type: 'text', text: 'The start.' })],
        [expect.objectContaining({ type: 'text', text: 'The end.' })],
      ]);
    });
  });

  it('arrives complete, in order and in bounded memory when the chat falls behind', async () => {
    const text = (piece: string): object => ({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: piece },
      },
    });
    const output = (aggregated: string): object => ({
      type: 'codex',
      event: {
        type: 'item.updated',
        item: {
          id: 'command-1',
          type: 'command_execution',
          aggregated_output: aggregated,
        },
      },
    });
    const large = {
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tool-1',
            content: 'review finding '.repeat(40 * 1024),
          },
        ],
      },
    };
    const pieces = Array.from(
      { length: 400 },
      (_, index) => `${String(index).padStart(4, '0')}:${'x'.repeat(1019)}`,
    );
    const outputs = Array.from({ length: 60 }, (_, index) =>
      `${String(index).padStart(2, '0')}`.repeat(16 * 1024),
    );
    await inProcess(async ({ sessions }) => {
      const backlog =
        await import('@canopy/core-runtime/node/heap-guard/chat-event-backlog');
      const stream = async (
        chatId: string,
        events: object[],
        perChatBytes?: number,
      ): Promise<{ delivered: unknown[]; peak: number }> => {
        backlog.chatEventBacklogTestExports.reset();
        backlog.chatEventBacklogTestExports.setLimits(
          perChatBytes === undefined
            ? undefined
            : { perChatBytes, totalBytes: 64 * 1024 * 1024 },
        );
        const saved = Promise.withResolvers<void>();
        const delivered: unknown[] = [];
        const emit = await startSession(
          sessions,
          chatId,
          async (data) => {
            delivered.push(data);
            await saved.promise;
          },
          {},
          () => Promise.resolve(),
        );
        for (const event of events) emit(event);
        const peak = backlog.chatEventBacklogSnapshot().maxChatBytes;
        saved.resolve();
        await settle();
        backlog.chatEventBacklogTestExports.reset();
        return { delivered, peak };
      };

      const typed = await stream('typed', pieces.map(text), 512 * 1024);
      const characters = typed.delivered.map((data) => {
        const event = isRecord(data) ? data.event : undefined;
        const delta = isRecord(event) ? event.delta : undefined;
        return isRecord(delta) ? delta.text : undefined;
      });
      expect(characters.join('')).toBe(pieces.join(''));
      expect(characters.length).toBeLessThan(pieces.length);

      const limit = 1024 * 1024;
      const command = await stream(
        'command',
        [...outputs.map(output), text('done')],
        limit,
      );
      expect(command.delivered.slice(-2)).toEqual([
        output(outputs.at(-1) ?? ''),
        text('done'),
      ]);
      expect(command.peak).toBeLessThan(limit + 256 * 1024);

      const unchanged = [text('before'), large, large, large, large];
      expect((await stream('large', unchanged)).delivered).toEqual(unchanged);
    });
  });
});

it('keeps the model chosen for a Claude chat the CLI moved to another one, and says so once, after a relaunch', async () => {
  const agent: AgentModelDefinition = {
    id: 'agent_model_lead',
    name: 'Lead',
    baseModel: 'opus[1m]',
    instructions: 'Lead the team.',
    pluginSelections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:00.000Z',
  };
  const route = `${agent.id}@opus[1m]`;
  const useModels = async (): Promise<void> => {
    const models = await import('@canopy/desktop-shared/types');
    models.initClaudeModels([
      { id: 'opus[1m]', label: 'Opus 5.6' },
      { id: 'claude-opus-5-5', label: 'Opus 5.5' },
    ]);
    models.initModelAliases({ 'claude-opus-5-6': 'opus[1m]' });
    models.initAgentModels([{ ...agent, available: true }]);
  };
  const moved = (subtype: string, uuid: string): object => ({
    type: 'system',
    subtype,
    trigger: 'last_resort',
    direction: 'retry',
    scope: 'session',
    original_model: 'claude-opus-5-6',
    fallback_model: 'claude-opus-5-5',
    content: 'Switched to Opus 5.5',
    session_id: 'session-1',
    uuid,
  });
  const down = (uuid: string): object => moved('model_fallback', uuid);
  const refusal = moved('model_refusal_fallback', 'refusal');
  const reply = {
    type: 'assistant',
    message: {
      role: 'assistant',
      model: 'claude-opus-5-5',
      content: [{ type: 'text', text: 'Done' }],
      usage: { input_tokens: 10, output_tokens: 2 },
    },
  };
  const end = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'Done',
    num_turns: 1,
  };
  const compacted = {
    type: 'system',
    subtype: 'compact_boundary',
    session_id: 'session-1',
    compact_metadata: { trigger: 'auto' },
  };
  const chats = [
    ['agent', agent.id, down('1'), reply, end, down('2'), reply, end],
    ['agent-refused', route, reply, end, refusal, reply, end],
    ['plain-refused', 'opus[1m]', reply, end, refusal, reply, end],
    ['agent-compacted', route, reply, down('1'), end, compacted, down('2')],
  ] as const;
  await inProcess(async ({ chatState, repositories }) => {
    await useModels();
    const repository = new repositories.ChatStateV2Repository({
      enableFormat4: true,
    });
    const app = new chatState.ChatStateService({ repository, ...inertHost() });
    for (const [chatId, model, ...events] of chats) {
      await app.command({
        schemaVersion: 1,
        commandId: `create-${chatId}`,
        ...scope,
        command: {
          type: 'chat.create_tab',
          tabId: chatId,
          title: chatId,
          providerType: 'claude',
          model,
        },
      });
      for (const [index, event] of events.entries())
        await app.ingestProviderEvent({
          ...scope,
          chatId,
          mutationId: `${chatId}:${index}`,
          data:
            event === reply
              ? {
                  ...reply,
                  message: { ...reply.message, id: `reply-${index}` },
                }
              : { ...event },
        });
    }
    await app.drain();
    await repository.drainAll();
  });

  await inProcess(async ({ chatState, repositories }) => {
    await useModels();
    const repository = new repositories.ChatStateV2Repository({
      enableFormat4: true,
    });
    const sent: (string | undefined)[] = [];
    const app = new chatState.ChatStateService({
      repository,
      ...inertHost(),
      dispatch: ({ model }): Promise<void> => {
        sent.push(model);
        return Promise.resolve();
      },
      resolveSendModel: (): Promise<undefined> => Promise.resolve(undefined),
    });
    const { tabs } = (await app.getState(scope)).tabsFile;
    for (const [chatId, model] of chats) {
      const { messages } = await repository.page(scope, chatId);
      const notices = messages.flatMap(({ blocks }) =>
        blocks.flatMap((block): unknown[] =>
          block.type === 'tool_use' && block.toolName === 'ClaudeModelChange'
            ? [JSON.parse(block.input)]
            : [],
        ),
      );
      expect([tabs.find(({ id }) => id === chatId)?.model, notices]).toEqual([
        model,
        [
          expect.objectContaining({
            previous_model: model,
            detected_model: 'claude-opus-5-5',
            fallback: chatId.endsWith('refused')
              ? 'model_refusal_fallback'
              : 'model_fallback',
          }),
        ],
      ]);
    }
    await app.command({
      schemaVersion: 1,
      commandId: 'send',
      ...scope,
      command: {
        type: 'chat.send_message',
        chatId: 'agent-compacted',
        userMessageId: 'next',
        text: 'Next step',
      },
    });
    expect(sent).toEqual([route]);
    const store = await import('../agents/agent-model-store');
    const { resolveAgentModelRuntime } =
      await import('../agents/agent-model-runtime');
    const lookup = jest.spyOn(store, 'getAgentModel').mockResolvedValue(agent);
    const persona: unknown = expect.stringContaining(agent.instructions);
    expect(
      await resolveAgentModelRuntime({
        projectId: scope.projectId,
        model: sent[0] ?? '',
        systemPromptAppend: 'Workspace prompt.',
      }),
    ).toMatchObject({
      selectedModel: route,
      runtimeModel: 'opus[1m]',
      systemPromptAppend: persona,
    });
    lookup.mockRestore();
    await app.drain();
    await repository.drainAll();
  });
});

describe('the right to write a chat', () => {
  const workspace = (): string => join(root, 'chats');
  const directoryIn = (base: string): string =>
    join(base, 'chat-storage-v2', 'scope');
  const directory = (): string => directoryIn(workspace());
  afterEach(() => releaseChatScopeWriterLock(directory()));

  it('belongs to the one process named as its owner', async () => {
    const chatRows = new Set<string>(CHAT_STORAGE_WRITER_NAMESPACES);
    const withoutChats = STORAGE_OWNERSHIP.filter(
      ({ id }) => !chatRows.has(id),
    );
    const ownershipRows = STORAGE_OWNERSHIP.map((row): StorageOwnershipRow =>
      chatRows.has(row.id)
        ? {
            id: row.id,
            transitionOwner: 'daemon',
            currentWriters: ['daemon'],
            schemaVersion: 'none',
            backupPolicy: 'none',
          }
        : row,
    );
    const store = new ChatStorageV2(workspace(), 'scope');
    for (const [options, reason] of [
      [{ writerPrincipal: 'electron_main', ownershipRows }, 'daemon_owned'],
      [{ writerPrincipal: 'electron_main' }, 'daemon_owned'],
      [
        { writerPrincipal: 'daemon', ownershipRows: withoutChats },
        'unknown_namespace',
      ],
    ] as const)
      for (const attempt of [
        (): Promise<ChatDeltaJournalWriter> =>
          ChatDeltaJournalWriter.open(store, options),
        (): Promise<void> => promoteToDeltaJournal(store, options),
      ]) {
        const refused = await attempt().catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(StorageWriteRefusedError);
        expect(refused).toMatchObject({ reason });
      }
    expect(existsSync(workspace())).toBe(false);
    for (const options of [
      { writerPrincipal: 'daemon', ownershipRows },
      { writerPrincipal: 'daemon' },
      { writerPrincipal: 'electron_main', ownershipRows: withoutChats },
    ] as const)
      await expect(
        ChatDeltaJournalWriter.open(store, options),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await holdsChatScopeWriterLock(store.directory)).toBe(true);
  });

  it('waits for a busy lock, refuses one it cannot trust, and follows a moved folder', async () => {
    const path = await chatScopeWriterLockPath(directory(), true);
    const holdElsewhere = (at = path): DatabaseSync => {
      const db = new DatabaseSync(at);
      try {
        db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
        return db;
      } catch (error) {
        db.close();
        throw error;
      }
    };
    const acquire = (timeoutMs: number): Promise<unknown> =>
      acquireChatScopeWriterLock(directory(), { timeoutMs });
    await acquire(100);
    expect(() => holdElsewhere()).toThrow();
    await releaseChatScopeWriterLock(directory());

    await link(path, `${path}.999999.${randomUUID()}.tmp`);
    await acquire(100);
    expect(await readdir(dirname(path))).toEqual([basename(path)]);
    await releaseChatScopeWriterLock(directory());

    const stray = join(dirname(path), 'elsewhere');
    await link(path, stray);
    expect(await lockCode(acquire(100))).toBe('STORAGE_UNAVAILABLE');
    await rm(stray);

    const busy = holdElsewhere();
    expect(await lockCode(acquire(100))).toBe('WRITER_UNAVAILABLE');
    expect(await holdsChatScopeWriterLock(directory())).toBe(false);
    setTimeout(() => busy.close(), 150);
    await acquire(5_000);
    expect(await holdsChatScopeWriterLock(directory())).toBe(true);

    await rm(path);
    const replacement = holdElsewhere();
    expect(await holdsChatScopeWriterLock(directory())).toBe(false);
    expect(await lockCode(acquire(100))).toBe('WRITER_UNAVAILABLE');
    replacement.close();
    await acquire(100);
    await removeChatScopeWriterLock(directory());
    expect(await readdir(dirname(path))).toEqual([]);
    expect(await holdsChatScopeWriterLock(directory())).toBe(false);

    await writeFile(path, '', { mode: 0o600 });
    expect(await lockCode(acquire(100))).toBe('STORAGE_UNAVAILABLE');
    await rm(path);

    await mkdir(directory(), { recursive: true });
    await acquire(100);
    const moved = join(root, 'moved');
    await rename(workspace(), moved);
    try {
      const target = directoryIn(moved);
      await acquireChatScopeWriterLock(target, { timeoutMs: 100 });
      expect(await holdsChatScopeWriterLock(target)).toBe(true);
      const movedLock = await chatScopeWriterLockPath(target);
      expect(() => holdElsewhere(movedLock)).toThrow();
    } finally {
      await releaseChatScopeWriterLock(directoryIn(moved));
    }
  });
});

describe('the queue of chats waiting to resume', () => {
  const save = (snapshot: ResumeQueueSnapshot): Promise<void> =>
    new ResumeQueueStorage().save(snapshot);
  const load = (): Promise<ResumeQueueSnapshot | null> =>
    new ResumeQueueStorage().load();
  const onDisk = (): Promise<string> =>
    readFile(getResumeQueueFilePath(), 'utf8');

  it('is read from older versions and never lost to an outage, a bad save or a damaged file', async () => {
    const route = jest.requireMock<typeof ResumeQueueRouteModule>(
      '../canopy-runtime/daemon-resume-queue-route',
    );
    const legacy = JSON.stringify(queued(3));
    await writeFile(getResumeQueueFilePath(), legacy);
    const away = jest
      .spyOn(route, 'sendResumeQueueCall')
      .mockRejectedValue(new Error('The background service is not running.'));
    await expect(save(queued(4))).rejects.toThrow('not running');
    await expect(load()).rejects.toThrow('not running');
    away.mockRestore();
    const { createDaemonResumeQueueRoute } = jest.requireActual<
      typeof ResumeQueueRouteModule
    >('../canopy-runtime/daemon-resume-queue-route');
    const send = jest.fn(() => Promise.resolve({}));
    await expect(
      createDaemonResumeQueueRoute({
        platform: 'win32',
        reachable: () => false,
        send,
      })({ operation: 'core.agent.usageLimit.resumeQueue.load', params: {} }),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(send).not.toHaveBeenCalled();
    await expect(save(queued(-1))).rejects.toMatchObject({
      payload: { kind: 'invalid_argument' },
    });
    const rows = STORAGE_OWNERSHIP.map((row): StorageOwnershipRow =>
      row.id === 'resume_queue'
        ? {
            id: row.id,
            transitionOwner: 'legacy',
            currentWriters: ['electron_main'],
            schemaVersion: 1,
            backupPolicy: 'none',
          }
        : row,
    );
    await expect(
      createResumeQueueStore({ dataRoot: root, platform: 'darwin', rows }).save(
        { version: 1, revision: 4, paused: false, entries: [] },
      ),
    ).rejects.toBeInstanceOf(StorageWriteRefusedError);
    expect(await onDisk()).toBe(legacy);
    expect(await load()).toEqual(queued(3));

    await save(queued(5));
    expect(await load()).toEqual(queued(5));
    const damaged = '{"version":1,"revision":"bad"}';
    await writeFile(getResumeQueueFilePath(), damaged);
    await expect(load()).rejects.toThrow(
      'Resume queue state is unsupported or corrupt.',
    );
    expect(await onDisk()).toBe(damaged);
  });

  it('shortens a long error and remembers the newest dismissals', async () => {
    const long = 'x'.repeat(CORE_AGENT_RESUME_QUEUE_MAX_ERROR + 250);
    await save({
      ...queued(1),
      error: long,
      entries: [],
      suppressedAutomaticResumes: Array.from(
        { length: CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED + 5 },
        (_, index) => ({
          targetKey: `chat:project/worktree/chat-${index}`,
          interruptionId: `int-${index}`,
        }),
      ),
    });
    const saved = await load();
    expect(saved?.error).toHaveLength(CORE_AGENT_RESUME_QUEUE_MAX_ERROR);
    expect(saved?.suppressedAutomaticResumes).toHaveLength(
      CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED,
    );
    expect(saved?.suppressedAutomaticResumes?.[0]?.interruptionId).toBe(
      'int-5',
    );

    const service = new ResumeQueueService({
      load,
      save,
      dispatch: (): Promise<'resumed' | 'skipped'> =>
        Promise.reject(new Error(long)),
      reconcile: (): Promise<{ status: 'waiting' }> =>
        Promise.resolve({ status: 'waiting' }),
      now: (): number => 200,
      changed: (): undefined => undefined,
    });
    await service.enqueue([
      {
        target: { kind: 'chat', ...scope, chatId: 'failing' },
        accountProxyConnectionId: 'conn-1',
        interruptionId: 'failing',
        title: 'Failing chat',
        workspaceName: 'Workspace',
      },
    ]);
    await service.tick();
    const [failed] = service.snapshot().entries;
    expect(failed.status).toBe('failed');
    expect(failed.error).toHaveLength(CORE_AGENT_RESUME_QUEUE_MAX_ERROR);
    await service.control('stop');
    const { suppressedAutomaticResumes } = await service.control('dismiss');
    expect(suppressedAutomaticResumes).toHaveLength(
      CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED,
    );
    expect(suppressedAutomaticResumes?.at(-1)?.interruptionId).toBe('failing');
  });
});

const posixDescribe = process.platform === 'win32' ? describe.skip : describe;

posixDescribe('an answer that was cut off', () => {
  const STARTED_BY = {
    person: ['person', 'full-access'],
    agent: ['agent', 'ask'],
    schedule: ['schedule', 'ask'],
    'wake-up': ['agent', 'ask'],
  } as const satisfies Record<string, readonly [Sender, string]>;
  const CHATS = Object.keys(STARTED_BY) as (keyof typeof STARTED_BY)[];
  const STOPPED = 'stopped';

  const says = async (
    app: App,
    chatId: string,
    text: string,
  ): Promise<number> =>
    (await app.messages(chatId)).filter(({ blocks }) =>
      blocks.some((block) => block.type === 'text' && block.text === text),
    ).length;
  const untilStatus = (
    service: Service,
    status: string,
    chatIds: readonly string[],
  ): Promise<unknown> =>
    until(`${chatIds.join(', ')} to be ${status}`, async () => {
      const now = await service.statuses();
      return chatIds.every((chatId) => now[chatId] === status);
    });

  const answerEveryone = async (app: App, service: Service): Promise<void> => {
    const chats = [
      ...Object.entries(STARTED_BY),
      [STOPPED, ['person', 'ask']] as const,
    ];
    await Promise.all(
      chats.map(([chatId]) => app.createChat(chatId, 'full-access')),
    );
    await Promise.all(
      chats.map(([chatId, [sender, mode]]) => app.send(sender, chatId, mode)),
    );
    await untilStatus(service, 'completed', ['wake-up']);
    service.wake('wake-up');
    for (const chatId of [...CHATS, STOPPED])
      await until(`the start of the answer in ${chatId}`, () =>
        says(app, chatId, `Working on ${chatId}`),
      );
    await app.stop(STOPPED);
    await untilStatus(service, 'cancelled', [STOPPED]);
  };

  const resumeOnce = async (
    app: App,
    service: Service,
    cutOff: typeof CHATS,
  ): Promise<void> => {
    let offers = await app.offers();
    await until('every offer', async () => {
      offers = await app.offers();
      return offers.length >= cutOff.length;
    }).catch(() => undefined);
    const before = service.prompts.length;
    service.finishAnswers();
    const presses = await Promise.all(
      cutOff.map(async (chatId) => {
        const first = await app.resume(chatId);
        const second = await app.resume(chatId);
        return [chatId, first.resumedCount, second.resumedCount];
      }),
    );
    await untilStatus(
      service,
      'completed',
      cutOff.filter((_chatId, index) => presses[index]?.[1] === 1),
    );
    expect({
      offers: [...offers].sort(),
      presses,
      turns: service.prompts.slice(before).sort(),
      asked: [...service.cards].sort(),
      offersLeft: await app.offers(),
    }).toEqual({
      offers: [...cutOff].sort(),
      presses: cutOff.map((chatId) => [chatId, 1, 0]),
      turns: [...cutOff].sort(),
      asked: cutOff.filter((chatId) => STARTED_BY[chatId][1] === 'ask').sort(),
      offersLeft: [],
    });
    for (const chatId of cutOff)
      expect(await says(app, chatId, `Finished ${chatId}`)).toBe(1);
  };

  const VOUCHED_BY_THE_APP = CHATS.filter((chatId) => chatId !== 'wake-up');

  const whenServiceRestarts =
    (restart: (service: Service) => Promise<void>) =>
    (service: Service): Promise<void> =>
      runApp(service, async (app) => {
        await answerEveryone(app, service);
        await restart(service);
        await app.reconnect();
        await resumeOnce(app, service, CHATS);
      });

  let opened: Service | undefined;
  beforeAll(serviceBundle, 60_000);
  afterEach(async () => {
    await opened?.close();
    opened = undefined;
  });

  it.each<[string, (service: Service) => Promise<void>]>([
    [
      'after Canopy was quit',
      async (service): Promise<void> => {
        await runApp(service, async (app) => {
          await answerEveryone(app, service);
          await app.quit();
          await untilStatus(service, 'interrupted', VOUCHED_BY_THE_APP);
        });
        await service.stop('app-quit');
        await service.start();
        await runApp(service, (app) => resumeOnce(app, service, CHATS));
      },
    ],
    [
      'after Canopy crashed, while a wake-up goes on without it',
      async (service): Promise<void> => {
        await runApp(service, async (app) => {
          await answerEveryone(app, service);
          await app.vanish();
          await untilStatus(service, 'interrupted', VOUCHED_BY_THE_APP);
        });
        await runApp(service, async (app) => {
          await resumeOnce(app, service, VOUCHED_BY_THE_APP);
          await untilStatus(service, 'streaming', ['wake-up']);
        });
      },
    ],
    [
      'after the background service crashed',
      whenServiceRestarts(async (service) => {
        await service.crash();
        await service.start();
      }),
    ],
    [
      'after the background service was updated',
      whenServiceRestarts(async (service) => {
        await service.stop('update');
        await service.start('next');
      }),
    ],
  ])(
    'is offered and resumed once, whoever started it, unless it was stopped, %s',
    async (_when, cutOff) => {
      const service = await openService();
      opened = service;
      process.env.CANOPY_DATA_DIR = service.dataRoot;
      resetResolvedCanopyDataDirForTests();
      await service.start();
      await cutOff(service);
    },
    180_000,
  );
});
