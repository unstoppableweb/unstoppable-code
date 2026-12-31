/**
 * @jest-environment-options {"releaseFinishedTests": true}
 */
import { forgetDoMock } from '../../__tests__/forgetDoMock';
import { registerResumeBackgroundWorkSuite } from './resume-background-work-suite';
import { registerResumeQueueOutageSuite } from '../services/__tests__/resume-queue-service-outage-suite';
import { registerResumeDaemonChatReadsSuite } from './resume-daemon-chat-reads-suite';
import { registerResumeQueueChecksSuite } from '../services/__tests__/resume-queue-checks-suite';
import { registerMainSendHoldsSuite } from '../services/__tests__/main-send-holds-suite';
import {
  boundTurn,
  press as typed,
  request as scheduled,
  SCOPE,
  WINDOW_CALLER,
  withHostSendHarness,
  type Harness,
} from '../canopy-runtime/__tests__/daemon-host-send-payer-suite';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import '@canopy/protocol/settings';
import { USAGE_LIMITED_CHATS_FILE } from '@canopy/core-runtime/node/chat/usage-limited-chats-store';
import type * as ProjectionModule from '@canopy/core-runtime/node/chat/state/services/chat-event-projection';
import { buildChatSessionKey } from '@canopy/core-runtime/node/agent/session';
import type {
  ChatSendMessageRequest,
  ChatTabsFile,
  PersistedChatMessage,
  PersistedChatTab,
  ResumeQueueEntry,
  ResumeQueueSnapshot,
  UsageLimitedChatEntry,
} from '@canopy/desktop-shared/types';
import type { createCanopyClient } from '@canopy/core-client';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import type { AgentSession } from '@canopy/core-runtime/node/agent/session';
import type * as SessionManagerModule from '@canopy/desktop-shared/node/agent/session/session-manager';
import type * as ResumeModule from '../ipc/usage-limited-chats';
import type * as RegistryModule from '../lib/usage-limited-chats-registry';
import type * as PathsModule from '../lib/paths';
import type * as QueueModule from '../services/resume-queue-service';
import type * as QueueStorageModule from '../services/resume-queue-storage';
import type * as ChatServiceModule from '../services/chat-service';
import type * as StorageModule from '@canopy/core-runtime/storage';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import type * as HostingModule from '@canopy/core-runtime/node/agent/hosting';
import type { HostedTurnSettings } from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import {
  CoreChatMessageSendResultSchema,
  type CanopyCallerDescriptor,
  type CanopyInstructionParams,
  type CanopyInstructionResult,
  type CoreChatTurnBillingSource,
  type CoreTerminalClaudeLaunchSettleResult,
} from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { STORED_SESSION_UNREAD } from '../services/main-hosted-host-chat';
import {
  PINNED_RESUME_AI_CREDITS,
  PINNED_RESUME_NATIVE_SIGN_IN,
  PINNED_RESUME_PINNED_ELSEWHERE,
} from '../services/pinned-usage-resume';

interface SentResume {
  userMessageId: string;
  text: string;
  worktreeId?: string;
}

const mockChat: { tab: PersistedChatTab | undefined; sent: SentResume[] } = {
  tab: undefined,
  sent: [],
};
let mockFailNextClear = false;
let mockMainChatsRefused = false;
const mockDaemonSends: { params: unknown; caller: unknown }[] = [];
const mockRouteRefusals: unknown[] = [];
let mockDaemon: Awaited<ReturnType<typeof createCanopyClient>> | undefined;
let mockDaemonFolder: Harness['folder'] | undefined;
let mockDaemonRefusal: Error | undefined;
let mockChatServed = false;
let mockBeforeAccept: (() => Promise<void>) | undefined;
let mockHostedSend:
  | ((request: ChatSendMessageRequest) => Promise<void>)
  | undefined;
const mockHostRuntime = { composed: true };

function mockPartially(
  path: string,
  overrides: Record<string, unknown>,
): object {
  return new Proxy(overrides, {
    get: (target, property): unknown =>
      typeof property === 'string' && property in target
        ? target[property]
        : jest.requireActual<Record<string | symbol, unknown>>(path)[property],
    has: (target, property): boolean =>
      property in target ||
      property in jest.requireActual<Record<string | symbol, unknown>>(path),
  });
}

const mockNotedAtQuit: { chatId: string; projectId: string }[] = [];
jest.mock('../canopy-runtime/daemon-message-login', () => ({
  messageLogin: (): Promise<object> => Promise.resolve({}),
}));

jest.mock('../pipelines/bot-run-usage-resume', () =>
  mockPartially('../pipelines/bot-run-usage-resume', {
    noteInterruptedBotChats: (
      entries: readonly { chatId: string; projectId: string }[],
    ): void => {
      mockNotedAtQuit.push(
        ...entries.map(({ chatId, projectId }) => ({ chatId, projectId })),
      );
    },
  }),
);

jest.mock('../services/attention-tracker', () => ({
  getAttentionTracker: (): { mark: () => void; clear: () => void } => ({
    mark: (): void => undefined,
    clear: (): void => undefined,
  }),
}));

jest.mock('../lib/chat-tabs-reader', () =>
  mockPartially('../lib/chat-tabs-reader', {
    readChatTabsFile: (): Promise<ChatTabsFile> =>
      mockMainChatsRefused
        ? Promise.reject(new Error('Main reads no chats: daemon_owned.'))
        : Promise.resolve({
            version: 1,
            tabs: mockChat.tab ? [mockChat.tab] : [],
            activeTabId: mockChat.tab?.id ?? '',
          }),
  }),
);

jest.mock('../observability/ingest', () =>
  mockPartially('../observability/ingest', {
    getExecutionObservabilityIngest: (): object =>
      new Proxy({}, { get: (): (() => void) => (): void => undefined }),
  }),
);

jest.mock('../lib/chat-usage-limit-cleanup', () => ({
  capturePersistedUsageLimitBannerSnapshot: (): object => ({}),
  clearPersistedUsageLimitBanner: (): Promise<void> => Promise.resolve(),
}));

function mockRecordResumeSend(request: {
  worktreeId: string;
  chatId: string;
  text: string;
  userMessageId: string;
  autoResume?: PersistedChatMessage['autoResume'];
}): Promise<{ ok: true; chatId: string }> {
  const tab = mockChat.tab;
  if (!tab) throw new Error('No chat to send to.');
  mockChat.sent.push({
    userMessageId: request.userMessageId,
    text: request.text,
    worktreeId: request.worktreeId,
  });
  const anchor = request.autoResume?.resumesUserMessageId;
  mockChat.tab = {
    ...tab,
    messages: [
      ...tab.messages,
      {
        id: request.userMessageId,
        role: 'user',
        timestamp: Date.now(),
        userMessageSource: 'auto_resume',
        ...(request.autoResume ? { autoResume: request.autoResume } : {}),
        blocks: [{ type: 'text', text: request.text }],
      },
    ],
    lastAcceptedUserMessageId: request.userMessageId,
    interruptedTurns: anchor
      ? {
          ...tab.interruptedTurns,
          [anchor]: {
            ...tab.interruptedTurns?.[anchor],
            resumedBy: request.userMessageId,
          },
        }
      : tab.interruptedTurns,
  };
  return Promise.resolve({ ok: true, chatId: request.chatId });
}

jest.mock('../services/chat-service', () =>
  mockPartially('../services/chat-service', {
    buildExistingTabDispatchOptions: (): Promise<object> => Promise.resolve({}),
    sendWorktreeChatMessage: mockRecordResumeSend,
    readExistingTabDispatch: (
      ...args: Parameters<typeof ChatServiceModule.readExistingTabDispatch>
    ): Promise<unknown> =>
      mockChatServed
        ? Promise.resolve({ tab: mockChat.tab, options: {} })
        : jest
            .requireActual<typeof ChatServiceModule>('../services/chat-service')
            .readExistingTabDispatch(...args),
    dispatchLocalWorktreeChatMessage: (
      ...args: Parameters<
        typeof ChatServiceModule.dispatchLocalWorktreeChatMessage
      >
    ): Promise<unknown> =>
      mockHostedSend
        ? mockHostedSend(args[0])
        : mockChatServed
          ? (mockBeforeAccept?.() ?? Promise.resolve()).then(() =>
              mockRecordResumeSend(args[0]),
            )
          : jest
              .requireActual<typeof ChatServiceModule>(
                '../services/chat-service',
              )
              .dispatchLocalWorktreeChatMessage(...args),
  }),
);

jest.mock('../lib/usage-limited-chats-registry', () => {
  const actual = jest.requireActual<typeof RegistryModule>(
    '../lib/usage-limited-chats-registry',
  );
  return {
    ...actual,
    clearUsageLimitedChat: (
      ...args: Parameters<typeof actual.clearUsageLimitedChat>
    ): Promise<void> => {
      if (mockFailNextClear) {
        mockFailNextClear = false;
        return Promise.reject(new Error('Registry cleanup failed.'));
      }
      return actual.clearUsageLimitedChat(...args);
    },
  };
});

jest.setTimeout(60_000);

const scope = { ...SCOPE };
const target = { ...scope, chatId: 'chat-1' };
let root: string;
const previousDataDir = process.env.CANOPY_DATA_DIR;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'resume-after-quit-'));
  process.env.CANOPY_DATA_DIR = root;
  resetResolvedCanopyDataDirForTests();
  mockChat.sent = [];
  mockDaemonSends.length = 0;
  mockRouteRefusals.length = 0;
  mockDaemonRefusal = undefined;
  mockDaemon = undefined;
  mockDaemonFolder = undefined;
  mockHostRuntime.composed = true;
  mockFailNextClear = false;
  mockChat.tab = {
    id: 'chat-1',
    title: 'Running chat',
    providerType: 'claude',
    lastAcceptedUserMessageId: 'user-1',
    interruptedTurns: { 'user-1': {} },
    messages: [
      {
        id: 'user-1',
        role: 'user',
        timestamp: 1,
        blocks: [{ type: 'text', text: 'Question' }],
      },
    ],
  } as unknown as PersistedChatTab;
});

afterEach(async () => {
  jest.restoreAllMocks();
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  resetResolvedCanopyDataDirForTests();
  await rm(root, { recursive: true, force: true });
});

interface App {
  sessions: typeof SessionManagerModule;
  resume: typeof ResumeModule;
  registry: typeof RegistryModule;
  queue: typeof QueueModule;
  queueStorage: typeof QueueStorageModule;
  paths: typeof PathsModule;
}

async function sendToDaemon(
  params: CanopyInstructionParams<'core.chat.message.send'>,
  {
    caller,
    metadata,
  }: { caller: CanopyCallerDescriptor; metadata: { idempotencyKey: string } },
): Promise<CanopyInstructionResult<'core.chat.message.send'>> {
  const { routeChatMessagingInstructions } =
    await import('../canopy-runtime/daemon-chat-messaging-route');
  const routed = routeChatMessagingInstructions(
    {
      'core.chat.message.send': () =>
        Promise.reject(new Error('The in-process send must not run')),
    },
    (_scope, work) => work(),
    { route: () => 'daemon' },
  );
  return CoreChatMessageSendResultSchema.parse(
    await routed['core.chat.message.send'](params, {
      requestId: params.commandId,
      caller,
      metadata,
      signal: new AbortController().signal,
    }),
  );
}

async function inProcess<T>(
  run: (app: App) => Promise<T>,
  options: { inProcessChats?: true } = {},
): Promise<T> {
  let outcome: { value: T } | undefined;
  await jest.isolateModulesAsync(async () => {
    if (options.inProcessChats)
      jest.doMock('@canopy/core-runtime/storage', () => {
        const actual = jest.requireActual<typeof StorageModule>(
          '@canopy/core-runtime/storage',
        );
        let inProcess: readonly StorageOwnershipRow[] | undefined;
        return {
          __esModule: true,
          ...actual,
          get STORAGE_OWNERSHIP(): readonly StorageOwnershipRow[] {
            if (!inProcess) {
              const chatWriters: ReadonlySet<string> = new Set(
                jest.requireActual<typeof HostingModule>(
                  '@canopy/core-runtime/node/agent/hosting',
                ).CHAT_STORAGE_WRITER_NAMESPACES,
              );
              inProcess = actual.STORAGE_OWNERSHIP.filter(
                (row) => !chatWriters.has(row.id),
              );
            }
            return inProcess;
          },
        };
      });
    const paths = await import('../lib/paths');
    if (!options.inProcessChats) {
      const { createDaemonHostChatSend } =
        await import('../canopy-runtime/daemon-host-chat-send');
      const hostSend = createDaemonHostChatSend({
        hasRuntime: () => mockHostRuntime.composed,
        send: async (params, sendOptions) => {
          mockDaemonSends.push({ params, caller: sendOptions.caller });
          if (mockDaemon) return sendToDaemon(params, sendOptions);
          return Promise.reject(
            mockDaemonRefusal ?? new Error('No daemon in this golden.'),
          );
        },
        findWorkerRoot: () =>
          Promise.resolve({ id: mockDaemonFolder?.rootId ?? 'root' }),
        resolveCwd: () => mockDaemonFolder?.path ?? '/unused',
        approvalRevision: () => 0,
      });
      (await import('../services/chat-service')).setDaemonHostChatSend(
        async (...args) => {
          try {
            return await hostSend(...args);
          } catch (error) {
            mockRouteRefusals.push(error);
            throw error;
          }
        },
      );
    }
    const uninstallRowSource = paths.installDesktopWorktreeRowSource();
    try {
      outcome = {
        value: await run({
          sessions:
            await import('@canopy/desktop-shared/node/agent/session/session-manager'),
          resume: await import('../ipc/usage-limited-chats'),
          registry: await import('../lib/usage-limited-chats-registry'),
          queue: await import('../services/resume-queue-service'),
          queueStorage: await import('../services/resume-queue-storage'),
          paths,
        }),
      };
    } finally {
      uninstallRowSource();
      if (options.inProcessChats)
        forgetDoMock(jest, '@canopy/core-runtime/storage');
    }
  });
  if (!outcome) throw new Error('The app process returned no result.');
  return outcome.value;
}

async function quitWithRunningTurn(): Promise<UsageLimitedChatEntry> {
  return inProcess(async ({ sessions, registry }) => {
    const key = sessions.buildSessionKey(
      scope.projectId,
      scope.worktreeId,
      'chat-1',
    );
    const session: Partial<AgentSession> = {
      isDisposed: (): boolean => false,
      destroy: (): Promise<void> => Promise.resolve(),
      setApprovalMode: (): Promise<void> => Promise.resolve(),
    };
    sessions.registerSession(
      key,
      session as AgentSession,
      new AbortController(),
      'claude',
    );
    sessions.markTurnActive(key, 'user-1');
    await sessions.destroyAllSessions({ recordInterrupted: true });
    const [recorded] = await registry.readUsageLimitedChats(true);
    if (!recorded) throw new Error('The quit recorded nothing.');
    return recorded;
  });
}

let earlierQuit:
  | { recorded: UsageLimitedChatEntry; stored: string }
  | undefined;

async function openAfterEarlierQuit(): Promise<UsageLimitedChatEntry> {
  const file = join(root, USAGE_LIMITED_CHATS_FILE);
  if (earlierQuit) await writeFile(file, earlierQuit.stored);
  else {
    const recorded = await quitWithRunningTurn();
    earlierQuit = { recorded, stored: await readFile(file, 'utf8') };
  }
  return { ...earlierQuit.recorded };
}

it('CAN-10390 a clean quit notes every chat whose turn was running, not only a Bot project’s, for the restart Continue', async () => {
  mockNotedAtQuit.length = 0;
  await quitWithRunningTurn();
  expect(mockNotedAtQuit).toEqual([
    { chatId: 'chat-1', projectId: scope.projectId },
  ]);
});

function shutdownEntry(
  resumeReason: UsageLimitedChatEntry['resumeReason'],
  detectedAt: number,
  interruptedUserMessageId?: string,
): UsageLimitedChatEntry {
  return {
    ...target,
    provider: 'claude',
    detectedAt,
    resumeReason,
    ...(interruptedUserMessageId ? { interruptedUserMessageId } : {}),
    workspaceName: '',
    chatTitle: '',
  };
}

it('CAN-7225 a shutdown entry without its turn takes the turn from a later shutdown record, keeping its own interruption', async () => {
  await inProcess(async ({ registry }) => {
    await registry.recordInterruptedChats([shutdownEntry('app_shutdown', 10)]);
    await registry.recordInterruptedChats([
      shutdownEntry('app_shutdown', 20, 'user-1'),
    ]);
    expect(await registry.readUsageLimitedChats(true)).toEqual([
      shutdownEntry('app_shutdown', 10, 'user-1'),
    ]);

    await registry.recordInterruptedChats([
      shutdownEntry('app_shutdown', 30, 'user-2'),
    ]);
    expect(await registry.readUsageLimitedChats(true)).toEqual([
      shutdownEntry('app_shutdown', 10, 'user-1'),
    ]);
  });
});

it('CAN-7225 a shutdown entry without its turn takes the turn from a later shutdown record whose turn started by then, and gives way to one whose turn started after it', async () => {
  await inProcess(async ({ registry }) => {
    for (const [turnStartedAt, expected] of [
      [10, shutdownEntry('app_shutdown', 10, 'user-1')],
      [11, shutdownEntry('app_shutdown', 20, 'user-1')],
    ] as const) {
      await registry.clearUsageLimitedChat(target);
      await registry.recordInterruptedChats([
        shutdownEntry('app_shutdown', 10),
      ]);
      await registry.recordInterruptedChats([
        { ...shutdownEntry('app_shutdown', 20, 'user-1'), turnStartedAt },
      ]);
      expect(await registry.readUsageLimitedChats(true)).toEqual([expected]);
    }
  });
});

it('CAN-7225 a shutdown entry with its turn keeps it against a record for the same turn or for a different turn that started at or before it, and gives way only to a different turn that started after it', async () => {
  const stored = shutdownEntry('app_shutdown', 10, 'user-1');
  await inProcess(async ({ registry }) => {
    for (const [interruptedUserMessageId, turnStartedAt, expected] of [
      ['user-2', undefined, stored],
      ['user-2', 5, stored],
      ['user-2', 10, stored],
      ['user-1', 11, stored],
      ['user-2', 11, shutdownEntry('app_shutdown', 20, 'user-2')],
    ] as const) {
      await registry.clearUsageLimitedChat(target);
      await registry.recordInterruptedChats([stored]);
      await registry.recordInterruptedChats([
        {
          ...shutdownEntry('app_shutdown', 20, interruptedUserMessageId),
          ...(turnStartedAt === undefined ? {} : { turnStartedAt }),
        },
      ]);
      expect(await registry.readUsageLimitedChats(true)).toEqual([expected]);
    }
  });
});

it('CAN-7225 a usage-limit or authentication entry never takes a turn from a shutdown record', async () => {
  await inProcess(async ({ registry }) => {
    for (const resumeReason of ['usage_limit', 'authentication'] as const) {
      await registry.clearUsageLimitedChat(target);
      await registry.recordInterruptedChats([shutdownEntry(resumeReason, 10)]);
      await registry.recordInterruptedChats([
        shutdownEntry('app_shutdown', 20, 'user-1'),
      ]);
      expect(await registry.readUsageLimitedChats(true)).toEqual([
        shutdownEntry(resumeReason, 10),
      ]);
    }
  });
});

function startTurnB(): void {
  mockChat.tab = {
    ...mockChat.tab,
    lastAcceptedUserMessageId: 'user-b',
    interruptedTurns: { 'user-b': {} },
    messages: [
      ...(mockChat.tab?.messages ?? []),
      {
        id: 'user-b',
        role: 'user',
        timestamp: 10,
        blocks: [{ type: 'text', text: 'Next question' }],
      },
    ],
  } as unknown as PersistedChatTab;
}

it('CAN-7225 a stale shutdown entry without its turn gives way to a later turn recorded at the next quit: Resume continues that turn once, a repeat is quiet, and nothing else changes', async () => {
  const other: UsageLimitedChatEntry = {
    ...scope,
    chatId: 'chat-2',
    provider: 'claude',
    detectedAt: 3,
    resumeReason: 'usage_limit',
    workspaceName: 'Workspace',
    chatTitle: 'chat-2',
  };
  const stale = shutdownEntry('app_shutdown', 5);
  startTurnB();

  const recorded = await inProcess(async ({ sessions, registry }) => {
    await registry.recordInterruptedChats([stale, other]);
    const key = sessions.buildSessionKey(
      scope.projectId,
      scope.worktreeId,
      'chat-1',
    );
    const session: Partial<AgentSession> = {
      isDisposed: (): boolean => false,
      destroy: (): Promise<void> => Promise.resolve(),
      setApprovalMode: (): Promise<void> => Promise.resolve(),
    };
    sessions.registerSession(
      key,
      session as AgentSession,
      new AbortController(),
      'claude',
    );
    sessions.markTurnActive(key, 'user-b');
    await sessions.destroyAllSessions({ recordInterrupted: true });
    return registry.readUsageLimitedChats(true);
  });
  const replaced = recorded.find((item) => item.chatId === 'chat-1');
  expect(replaced).toMatchObject({
    resumeReason: 'app_shutdown',
    interruptedUserMessageId: 'user-b',
  });
  expect(replaced?.detectedAt).toBeGreaterThan(stale.detectedAt);
  expect(recorded.find((item) => item.chatId === 'chat-2')).toEqual(other);

  await inProcess(async ({ resume, registry, queue, queueStorage }) => {
    const storage = new queueStorage.ResumeQueueStorage();
    const service = new queue.ResumeQueueService({
      load: (): Promise<ResumeQueueSnapshot | null> => storage.load(),
      save: (next): Promise<void> => storage.save(next),
      dispatch: (entry: ResumeQueueEntry): Promise<'resumed' | 'skipped'> =>
        resume.dispatchResumeQueueEntry(entry, () => null),
      reconcile: (): Promise<{ status: 'waiting' }> =>
        Promise.resolve({ status: 'waiting' }),
      now: (): number => 1_000,
      changed: (): void => undefined,
    });
    mockFailNextClear = true;
    const first = await resume.handleResumeUsageLimitedChats(
      { targets: [target] },
      () => null,
    );
    expect(first).toEqual({ resumedCount: 1, failedTargets: [] });
    expect(mockChat.sent).toHaveLength(1);
    const second = await resume.handleResumeUsageLimitedChats(
      { targets: [target] },
      () => null,
    );
    expect(second).toEqual({ resumedCount: 1, failedTargets: [] });
    expect(mockChat.sent).toHaveLength(1);
    await service.enqueue([
      {
        target: { kind: 'chat', ...target },
        title: 'Running chat',
        workspaceName: 'Workspace',
        interruptionId: String(stale.detectedAt),
      },
    ]);
    await service.tick();
    expect(service.snapshot().entries).toEqual([
      expect.objectContaining({ interruptionId: '5', status: 'skipped' }),
    ]);
    expect(service.snapshot().entries[0]?.error).toBeUndefined();
    expect(mockChat.sent).toHaveLength(1);
    expect(await registry.readUsageLimitedChats(true)).toEqual([other]);
  }, IN_PROCESS_CHATS);
});

async function resumeEveryWay(
  { resume, queue, queueStorage }: App,
  interruptionIds: string[],
): Promise<void> {
  const storage = new queueStorage.ResumeQueueStorage();
  const service = new queue.ResumeQueueService({
    load: (): Promise<ResumeQueueSnapshot | null> => storage.load(),
    save: (next): Promise<void> => storage.save(next),
    dispatch: (entry: ResumeQueueEntry): Promise<'resumed' | 'skipped'> =>
      resume.dispatchResumeQueueEntry(entry, () => null),
    reconcile: (): Promise<{ status: 'waiting' }> =>
      Promise.resolve({ status: 'waiting' }),
    now: (): number => 1_000,
    changed: (): void => undefined,
  });
  await service.enqueue(
    Array.from(new Set(interruptionIds)).map((interruptionId) => ({
      target: { kind: 'chat' as const, ...target },
      title: 'Running chat',
      workspaceName: 'Workspace',
      interruptionId,
    })),
  );
  mockFailNextClear = true;
  await resume.handleResumeUsageLimitedChats({ targets: [target] }, () => null);
  await service.tick();
  await resume.handleResumeUsageLimitedChats({ targets: [target] }, () => null);
}

const IN_PROCESS_CHATS = { inProcessChats: true } as const;

it('CAN-7225 a stored shutdown entry and a later turn never send twice, whatever the turn start the record carries', async () => {
  const outcomes: Record<string, number> = {};
  for (const [storedKind, stale, turnStartedAt] of [
    'without-turn',
    'with-turn',
  ].flatMap((kind) =>
    [undefined, 1, 5, 10].map(
      (start) =>
        [
          kind,
          kind === 'with-turn'
            ? shutdownEntry('app_shutdown', 5, 'user-1')
            : shutdownEntry('app_shutdown', 5),
          start,
        ] as const,
    ),
  )) {
    mockChat.sent = [];
    mockChat.tab = undefined;
    await rm(root, { recursive: true, force: true });
    mockChat.tab = {
      id: 'chat-1',
      title: 'Running chat',
      providerType: 'claude',
      lastAcceptedUserMessageId: 'user-1',
      interruptedTurns: { 'user-1': {} },
      messages: [
        {
          id: 'user-1',
          role: 'user',
          timestamp: 1,
          blocks: [{ type: 'text', text: 'Question' }],
        },
      ],
    } as unknown as PersistedChatTab;
    startTurnB();
    await inProcess(async (app) => {
      await app.registry.recordInterruptedChats([stale]);
      await app.registry.recordInterruptedChats([
        {
          ...shutdownEntry('app_shutdown', 20, 'user-b'),
          ...(turnStartedAt === undefined ? {} : { turnStartedAt }),
        },
      ]);
      const [recorded] = await app.registry.readUsageLimitedChats(true);
      await resumeEveryWay(app, [
        String(stale.detectedAt),
        String(recorded?.detectedAt),
      ]);
    }, IN_PROCESS_CHATS);
    expect(mockChat.sent.length).toBeLessThanOrEqual(1);
    const texts = mockChat.sent.map((sent) => sent.text);
    expect(new Set(texts).size).toBe(texts.length);
    expect(texts).not.toContain('Question');
    outcomes[`${storedKind} ${String(turnStartedAt)}`] = mockChat.sent.length;
  }
  expect(outcomes).toEqual({
    'without-turn undefined': 0,
    'without-turn 1': 0,
    'without-turn 5': 0,
    'without-turn 10': 1,
    'with-turn undefined': 0,
    'with-turn 1': 0,
    'with-turn 5': 0,
    'with-turn 10': 1,
  });
});

const LEGACY_UUID = '5b0d7c1e-3a2f-5e4d-9c8b-7a6f5e4d3c2b';

async function seedLegacyWorktreeRow(paths: typeof PathsModule): Promise<void> {
  const path = paths.getWorkspaceWorktreesFilePath(scope.projectId);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    JSON.stringify({
      version: 2,
      worktrees: [
        {
          uuid: LEGACY_UUID,
          displayName: 'renamed',
          storageKey: scope.worktreeId,
          branchName: 'renamed',
          createdAt: new Date(0).toISOString(),
        },
      ],
    }),
  );
}

it('CAN-7153 a shutdown entry saved under the old name of a worktree gives way to a later quit keyed by its UUID as one entry, and Resume by its UUID sends once, a repeat is quiet, and the entry clears', async () => {
  const stored = shutdownEntry('app_shutdown', 10);
  await inProcess(async ({ paths, registry }) => {
    await seedLegacyWorktreeRow(paths);
    await registry.recordInterruptedChats([stored]);
  });

  const recorded = await inProcess(async ({ sessions, registry }) => {
    const key = sessions.buildSessionKey(
      scope.projectId,
      LEGACY_UUID,
      'chat-1',
    );
    const session: Partial<AgentSession> = {
      isDisposed: (): boolean => false,
      destroy: (): Promise<void> => Promise.resolve(),
      setApprovalMode: (): Promise<void> => Promise.resolve(),
    };
    sessions.registerSession(
      key,
      session as AgentSession,
      new AbortController(),
      'claude',
    );
    sessions.markTurnActive(key, 'user-1');
    await sessions.destroyAllSessions({ recordInterrupted: true });
    return registry.readUsageLimitedChats(true);
  });
  expect(recorded).toEqual([
    {
      ...shutdownEntry('app_shutdown', recorded[0]?.detectedAt ?? 0, 'user-1'),
      worktreeId: LEGACY_UUID,
    },
  ]);
  expect(recorded[0]?.detectedAt).toBeGreaterThan(stored.detectedAt);

  await inProcess(async ({ resume, registry }) => {
    const current = { ...target, worktreeId: LEGACY_UUID };
    mockFailNextClear = true;
    expect(
      await resume.handleResumeUsageLimitedChats(
        { targets: [current] },
        () => null,
      ),
    ).toEqual({ resumedCount: 1, failedTargets: [] });
    expect(
      await resume.handleResumeUsageLimitedChats(
        { targets: [current] },
        () => null,
      ),
    ).toEqual({ resumedCount: 1, failedTargets: [] });
    expect(mockChat.sent).toEqual([
      expect.objectContaining({ worktreeId: LEGACY_UUID }),
    ]);
    expect(await registry.readUsageLimitedChats(true)).toEqual([]);
  }, IN_PROCESS_CHATS);
});

const refusedFor = (reason: string): object => ({
  payload: { kind: 'capability_unavailable', details: { reason } },
});

let mockChatRuntime: object = {};
function serveMockChatFromDaemon(): () => void {
  const reads = '../services/session-chat-scope-reads';
  const runtime = '../canopy-runtime/desktop-runtime';
  const work = '../canopy-runtime/daemon-chat-work';
  const served = '../services/served-chat-dispatch';
  const approvals = '../lib/approval-mode-resolution';
  mockChatServed = true;
  const tabs = (): PersistedChatTab[] => (mockChat.tab ? [mockChat.tab] : []);
  jest.doMock(reads, () =>
    mockPartially(reads, {
      readSessionChatScope: () =>
        Promise.resolve({
          tabsFile: { version: 1, tabs: tabs(), activeTabId: '' },
          daemon: {
            runtimeByChatId: {},
            queue: [],
            staleChatIds: new Set<string>(),
            ...mockChatRuntime,
          },
        }),
    }),
  );
  jest.doMock(runtime, () =>
    mockPartially(runtime, {
      getActiveDesktopRuntimeIfAccepting: () => ({
        daemonChatStatePort: {
          getTranscriptPage: (): Promise<{ messages: unknown[] }> =>
            Promise.resolve(
              jest
                .requireActual<typeof ProjectionModule>(
                  '@canopy/core-runtime/node/chat/state/services/chat-event-projection',
                )
                .portableTranscriptRows(
                  { messages: mockChat.tab?.messages ?? [] },
                  true,
                ),
            ),
        },
      }),
    }),
  );
  jest.doMock(work, () =>
    mockPartially(work, {
      readDaemonStartingTurns: (): Promise<object> =>
        Promise.resolve({
          runningChatIds: [],
          backgroundWorkChatIds: [],
          launchingChatIds: [],
          anyChatLaunching: false,
        }),
    }),
  );
  jest.doMock(served, () =>
    mockPartially(served, { mainSendsIntoServedChats: () => true }),
  );
  jest.doMock(approvals, () =>
    mockPartially(approvals, {
      resolvePersistedApprovalMode: () => Promise.resolve('ask'),
    }),
  );
  return () => {
    mockChatServed = false;
    mockChatRuntime = {};
    mockBeforeAccept = undefined;
    for (const path of [reads, runtime, work, served, approvals])
      forgetDoMock(jest, path);
  };
}

it('CAN-9908 under the compiled rows a manual Resume of a recorded interruption is sent by main’s own hosted turn, never the host send route, and its record is cleared only once the send is accepted', async () => {
  const recorded = await openAfterEarlierQuit();
  const stopServing = serveMockChatFromDaemon();

  await inProcess(async ({ resume, registry }) => {
    const { daemonHostChatCaller } =
      await import('../canopy-runtime/daemon-host-chat-send');
    const { isDaemonRoutableChatWriteCaller } =
      await import('../canopy-runtime/daemon-routable-caller');
    expect(daemonHostChatCaller('usage-resume')).toMatchObject({
      clientInstanceId: 'desktop-main:usage-resume',
      interfaceKind: 'desktop',
    });
    expect(
      isDaemonRoutableChatWriteCaller(daemonHostChatCaller('usage-resume')),
    ).toBe(true);

    mockBeforeAccept = (): Promise<void> =>
      Promise.reject(new Error('Not accepted.'));
    expect(
      await resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
      ),
    ).toMatchObject({ resumedCount: 0, failedTargets: [target] });
    expect(mockChat.sent).toEqual([]);
    expect(await registry.readUsageLimitedChats(true)).toEqual([recorded]);

    const atSend: UsageLimitedChatEntry[][] = [];
    mockBeforeAccept = async (): Promise<void> => {
      atSend.push(await registry.readUsageLimitedChats(true));
    };
    const manual = await resume.handleResumeUsageLimitedChats(
      { targets: [target] },
      () => null,
    );
    expect(manual).toEqual({ resumedCount: 1, failedTargets: [] });
    expect(atSend).toEqual([[recorded]]);
    expect(mockChat.sent).toEqual([
      expect.objectContaining({ text: 'Question' }),
    ]);
    expect(mockRouteRefusals).toEqual([]);
    expect(mockDaemonSends).toEqual([]);
    expect(await registry.readUsageLimitedChats(true)).toEqual([]);
  }).finally(stopServing);
});

const NO_TERMINAL: CoreTerminalClaudeLaunchSettleResult = {
  applied: false,
  superseded: false,
  chat: { chatStartedPending: false, chatStartedFired: true },
};

async function recordSignInPauses(refusedChatId?: string): Promise<{
  changes: { chatId: string; kind: string; attemptId?: string }[];
  unreachable: { releases: boolean };
  unanswered: { pauses: boolean };
  replies: { loseNext: boolean };
  reconnect: () => void;
  onEnded: { hear?: (chatId: string) => void };
}> {
  const { CanopyOperationError } = await import('@canopy/core-runtime');
  const changes: { chatId: string; kind: string; attemptId?: string }[] = [];
  const held = new Map<string, string | undefined>();
  const unreachable = { releases: false };
  const unanswered = { pauses: false };
  const replies = { loseNext: false };
  const onEnded: { hear?: (chatId: string) => void } = {};
  const listeners: (() => void)[] = [];
  jest
    .spyOn(
      await import('../canopy-runtime/electron-daemon-access'),
      'onElectronDaemonLeaseActive',
    )
    .mockImplementation((listener) => {
      listeners.push(listener);
      return (): void => undefined;
    });
  jest
    .spyOn(
      await import('../canopy-runtime/daemon-chat-scope-owner'),
      'daemonServesChatScope',
    )
    .mockReturnValue(true);
  jest
    .spyOn(
      await import('../canopy-runtime/daemon-chat-session'),
      'openDaemonChatSession',
    )
    .mockResolvedValue({
      instruction: (
        operation: string,
        params: {
          chatId: string;
          change: { kind: string; attemptId?: string };
          outcome?: { kind: string };
        },
        options?: { metadata?: { deadlineAt?: string } },
      ): Promise<
        { attemptId: string | null } | CoreTerminalClaudeLaunchSettleResult
      > => {
        if (
          operation === 'core.terminal.claude.launch.settle' &&
          params.outcome?.kind === 'chat'
        )
          return Promise.resolve(NO_TERMINAL);
        if (operation !== 'core.chat.queue.authenticationPause.commit')
          throw new Error(`This daemon does not serve ${operation}.`);
        const { chatId, change } = params;
        changes.push({ chatId, ...change });
        const lost = (): Promise<never> =>
          Promise.reject(
            new CanopyOperationError({
              kind: 'unavailable',
              message: 'The daemon is not reachable.',
              retry: { kind: 'same_request' },
            }),
          );
        if (change.kind !== 'pause' && unreachable.releases) return lost();
        const before = held.get(chatId);
        if (change.kind === 'pause' && chatId !== refusedChatId)
          held.set(chatId, change.attemptId);
        if (change.kind === 'pause' && unanswered.pauses)
          return options?.metadata?.deadlineAt === undefined
            ? new Promise(() => undefined)
            : Promise.reject(
                new CanopyOperationError({
                  kind: 'deadline_exceeded',
                  message: 'The daemon did not answer in time.',
                  retry: { kind: 'same_request' },
                }),
              );
        else if (change.kind === 'stop' || change.attemptId === before)
          held.delete(chatId);
        if (before !== undefined && !held.has(chatId)) onEnded.hear?.(chatId);
        if (change.kind !== 'pause' && replies.loseNext) {
          replies.loseNext = false;
          return lost();
        }
        return params.change.kind === 'pause' && params.chatId === refusedChatId
          ? Promise.reject(
              new CanopyOperationError({
                kind: 'unavailable',
                message: 'The sign-in pause was not saved.',
                retry: { kind: 'same_request', delayMs: 1_000 },
              }),
            )
          : Promise.resolve({
              attemptId:
                change.kind === 'stop'
                  ? (before ?? null)
                  : (change.attemptId ?? null),
            });
      },
    } as never);
  return {
    changes,
    unreachable,
    unanswered,
    replies,
    onEnded,
    reconnect: (): void => {
      if (listeners.length === 0) throw new Error('Nothing waits to reconnect');
      for (const listener of listeners) listener();
    },
  };
}

function runCodexTurn(
  sessions: typeof SessionManagerModule,
  chatId: string,
): () => number {
  let destroyed = 0;
  const key = sessions.buildSessionKey(
    scope.projectId,
    scope.worktreeId,
    chatId,
  );
  const session: Partial<AgentSession> = {
    isDisposed: (): boolean => false,
    destroy: (): Promise<void> => {
      destroyed += 1;
      return Promise.resolve();
    },
    setApprovalMode: (): Promise<void> => Promise.resolve(),
  };
  sessions.registerSession(
    key,
    session as AgentSession,
    new AbortController(),
    'codex',
  );
  sessions.markTurnActive(key, 'user-1');
  return () => destroyed;
}

async function eventually(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out.');
}

it('CAN-9909 a sign-in pauses a Codex turn main runs through core-daemon, a refused Resume leaves the chat held, and Stop lets it go', async () => {
  await inProcess(async ({ sessions, registry, resume }) => {
    const daemon = await recordSignInPauses();
    const destroyed = runCodexTurn(sessions, 'chat-1');
    const gate = sessions.pauseCodexSessionsForAuthentication('attempt-1');
    try {
      await expect(gate.paused).resolves.toBe(1);
    } finally {
      gate.release();
    }
    const paused = [
      { chatId: 'chat-1', kind: 'pause', attemptId: 'attempt-1' },
    ];
    expect(daemon.changes).toEqual(paused);
    expect(destroyed()).toBe(1);
    expect(await registry.readUsageLimitedChats(true)).toEqual([
      expect.objectContaining({
        ...target,
        resumeReason: 'provider_sign_in',
        authenticationAttemptId: 'attempt-1',
      }),
    ]);

    const refused = await resume.handleResumeUsageLimitedChats(
      { targets: [target] },
      () => null,
      {
        attemptId: 'attempt-1',
        userMessageId: 'resume-1',
        onDispatched: (): void => undefined,
      },
    );
    expect(refused).toMatchObject({ resumedCount: 0, failedTargets: [target] });
    expect(daemon.changes).toEqual(paused);

    await expect(
      sessions.suppressCodexAuthenticationRecovery(target),
    ).resolves.toBe(true);
    expect(await registry.readUsageLimitedChats(true)).toEqual([]);
    expect(daemon.changes).toEqual([
      ...paused,
      { chatId: 'chat-1', kind: 'stop' },
    ]);
  });
});

async function windowStop(): Promise<(req: object) => Promise<unknown>> {
  const retry = await import('../canopy-runtime/daemon-chat-sessions-route');
  jest.spyOn(retry, 'stopDaemonChatRetry').mockResolvedValue(false);
  jest
    .spyOn(retry, 'cancelDaemonChatTransientRetry')
    .mockResolvedValue({ cancelled: false });
  const handlers = new Map<string, unknown>();
  jest
    .spyOn(await import('../ipc/register'), 'registerIpcHandler')
    .mockImplementation((channel, handler) => {
      handlers.set(channel, handler);
    });
  const { registerChatHandlers } = await import('../ipc/chat');
  registerChatHandlers(
    { getMainWindow: () => null } as never,
    {
      resolveCaller: () => ({
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-web-contents:1',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop',
        grants: ['core.chat.write'],
      }),
    } as never,
  );
  const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
  const handler = handlers.get(IPC_CHANNELS.chatCancel);
  if (typeof handler !== 'function') throw new Error('No Stop handler');
  return async (req): Promise<unknown> => {
    const answer: unknown = await Reflect.apply(handler, undefined, [
      { sender: { id: 1 } },
      req,
    ]);
    return answer;
  };
}

it("CAN-9909 the window's Stop ends a sign-in's hold on a chat with no turn, clears its record and answers success; an exact Stop ends no hold", async () => {
  await inProcess(async ({ sessions, registry }) => {
    const daemon = await recordSignInPauses();
    const stop = await windowStop();
    runCodexTurn(sessions, 'chat-1');
    const gate = sessions.pauseCodexSessionsForAuthentication('attempt-1');
    try {
      await expect(gate.paused).resolves.toBe(1);
    } finally {
      gate.release();
    }
    const paused = [
      { chatId: 'chat-1', kind: 'pause', attemptId: 'attempt-1' },
    ];
    const retry = await import('../canopy-runtime/daemon-chat-sessions-route');
    jest.spyOn(retry, 'stopDaemonChatRetry').mockResolvedValueOnce(true);
    await expect(
      stop({ ...target, expectedUserMessageId: 'user-1' }),
    ).resolves.toEqual({ outcome: 'stop_requested' });
    expect(daemon.changes).toEqual(paused);
    expect(await registry.readUsageLimitedChats(true)).toHaveLength(1);

    const { SHARED_CONTAINER_VIEWER_PROJECT_ID } =
      await import('@canopy/desktop-shared/types');
    await expect(
      stop({ ...target, projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID }),
    ).rejects.toThrow('read-only');
    expect(daemon.changes).toEqual(paused);
    expect(retry.stopDaemonChatRetry).toHaveBeenCalledTimes(1);
    expect(retry.cancelDaemonChatTransientRetry).not.toHaveBeenCalled();

    await expect(stop(target)).resolves.toEqual({});
    expect(daemon.changes).toEqual([
      ...paused,
      { chatId: 'chat-1', kind: 'stop' },
    ]);
    expect(await registry.readUsageLimitedChats(true)).toEqual([]);
  });
});

it('CAN-9909 the window’s Stop asks the daemon to stop the running turn before it ends the hold, so it never stops the message that starts then, and ends the hold when that stop fails', async () => {
  await inProcess(async ({ sessions, registry }) => {
    const daemon = await recordSignInPauses();
    const stop = await windowStop();
    const retry = await import('../canopy-runtime/daemon-chat-sessions-route');
    const steps: string[] = [];
    const stopped: string[] = [];
    let running: string | undefined;
    const stopRunning = jest
      .spyOn(retry, 'stopDaemonChatRetry')
      .mockImplementation(() => {
        steps.push('stop');
        if (running !== undefined) stopped.push(running);
        return Promise.resolve(running !== undefined);
      });
    daemon.onEnded.hear = (): void => {
      steps.push('release');
      running = 'm-held';
    };
    const hold = async (attemptId: string): Promise<void> => {
      running = undefined;
      steps.length = 0;
      runCodexTurn(sessions, 'chat-1');
      const gate = sessions.pauseCodexSessionsForAuthentication(attemptId);
      try {
        await expect(gate.paused).resolves.toBe(1);
      } finally {
        gate.release();
      }
    };

    await hold('attempt-1');
    await expect(stop(target)).resolves.toEqual({});
    expect({ steps, running, stopped }).toEqual({
      steps: ['stop', 'release'],
      running: 'm-held',
      stopped: [],
    });

    await hold('attempt-2');
    stopRunning.mockImplementationOnce(() => {
      steps.push('stop');
      return Promise.reject(new Error('The Stop did not arrive.'));
    });
    await expect(stop(target)).rejects.toThrow('The Stop did not arrive.');
    expect({ steps, running, stopped }).toEqual({
      steps: ['stop', 'release'],
      running: 'm-held',
      stopped: [],
    });
    expect(await registry.readUsageLimitedChats(true)).toEqual([]);
  });
});

it.each<
  [
    string,
    readonly ('cancelDaemonChatTransientRetry' | 'stopDaemonChatRetry')[],
    'failed' | 'stopped',
  ]
>([
  ['stop', ['stopDaemonChatRetry'], 'failed'],
  [
    'stop and banner dismissal',
    ['cancelDaemonChatTransientRetry', 'stopDaemonChatRetry'],
    'failed',
  ],
  ['banner dismissal alone', ['cancelDaemonChatTransientRetry'], 'stopped'],
])(
  'CAN-9909 a Stop whose %s the daemon never answers is given up after its limit, and still ends the hold',
  async (_which, hanging, ending) => {
    const limits: AbortController[] = [];
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const limited = jest
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms) => {
        if (ms !== 20_000) return timeout(ms);
        const limit = new AbortController();
        limits.push(limit);
        return limit.signal;
      });
    try {
      await inProcess(async ({ sessions, registry }) => {
        const daemon = await recordSignInPauses();
        const stop = await windowStop();
        const retry =
          await import('../canopy-runtime/daemon-chat-sessions-route');
        runCodexTurn(sessions, 'chat-1');
        const gate = sessions.pauseCodexSessionsForAuthentication('attempt-1');
        try {
          await expect(gate.paused).resolves.toBe(1);
        } finally {
          gate.release();
        }
        const given: (
          | { signal: AbortSignal; deadlineAt: string }
          | undefined
        )[] = [];
        const hang = (
          _target: unknown,
          _options?: unknown,
          limit?: { signal: AbortSignal; deadlineAt: string },
        ): Promise<never> => {
          given.push(limit);
          return new Promise<never>(() => undefined);
        };
        const pressedAt = Date.now();
        for (const call of hanging)
          jest.spyOn(retry, call).mockImplementationOnce(hang);
        const pressed = stop(target);
        const ended =
          ending === 'failed'
            ? expect(pressed).rejects.toThrow('The outcome is unknown.')
            : expect(pressed).resolves.toEqual({});
        await eventually(() => Promise.resolve(given.length > 0));
        expect(given).toHaveLength(hanging.length);
        for (const limit of given) {
          const wait = Date.parse(limit?.deadlineAt ?? '') - pressedAt;
          expect(wait).toBeGreaterThanOrEqual(20_000);
          expect(wait).toBeLessThan(25_000);
        }
        expect(daemon.changes.map(({ kind }) => kind)).toEqual(['pause']);
        expect(limits).toHaveLength(1);
        const givenUpAt = Date.now();
        for (const limit of limits) limit.abort();
        await ended;
        expect(Date.now() - givenUpAt).toBeLessThan(
          ending === 'failed' ? 10_000 : 2_000,
        );
        expect(given.map((limit) => limit?.signal.aborted)).toEqual(
          hanging.map(() => true),
        );
        expect(daemon.changes.map(({ kind }) => kind)).toEqual([
          'pause',
          'stop',
        ]);
        expect(await registry.readUsageLimitedChats(true)).toEqual([]);
      });
    } finally {
      limited.mockRestore();
    }
  },
);

it.each([
  ['runs no turn', false, ['release']],
  ['runs a turn', true, ['main stop', 'release']],
] as const)(
  'CAN-9909 the window’s Stop never runs main’s own Stop after the hold ended, also when the release’s reply was lost, while main %s',
  async (_which, runs, order) => {
    await inProcess(async ({ sessions }) => {
      const daemon = await recordSignInPauses();
      const stop = await windowStop();
      const steps: string[] = [];
      jest
        .spyOn(await import('../services/chat-service'), 'stopMainHostedSend')
        .mockImplementation(() => {
          steps.push('main stop');
          return Promise.resolve(false);
        });
      daemon.onEnded.hear = (): void => {
        steps.push('release');
      };
      runCodexTurn(sessions, 'chat-1');
      const gate = sessions.pauseCodexSessionsForAuthentication('attempt-1');
      try {
        await expect(gate.paused).resolves.toBe(1);
      } finally {
        gate.release();
      }
      if (runs) runCodexTurn(sessions, 'chat-1');
      steps.length = 0;
      daemon.replies.loseNext = true;
      await stop(target).catch(() => undefined);
      expect(daemon.changes.map(({ kind }) => kind)).toEqual([
        'pause',
        'stop',
        'stop',
      ]);
      expect(steps).toEqual(order);
    });
  },
);

it('CAN-9909 a Stop during an open sign-in keeps the chat’s record until its release is saved, also when that is after a reconnect', async () => {
  await inProcess(async ({ sessions, registry }) => {
    const daemon = await recordSignInPauses();
    runCodexTurn(sessions, 'chat-1');
    const gate = sessions.pauseCodexSessionsForAuthentication('attempt-1');
    try {
      await expect(gate.paused).resolves.toBe(1);
      daemon.unreachable.releases = true;
      await expect(
        sessions.suppressCodexAuthenticationRecovery(target),
      ).resolves.toBe(false);
      expect(await registry.readUsageLimitedChats(true)).toHaveLength(1);
      daemon.unreachable.releases = false;
      daemon.reconnect();
      await eventually(
        async () => (await registry.readUsageLimitedChats(true)).length === 0,
      );
      expect(daemon.changes.at(-1)).toEqual({
        chatId: 'chat-1',
        kind: 'release',
        attemptId: 'attempt-1',
      });
    } finally {
      gate.release();
    }
  });
});

it('CAN-9909 a sign-in pause refused for one chat lets go of every chat and stops no turn', async () => {
  await inProcess(async ({ sessions, registry }) => {
    const daemon = await recordSignInPauses('chat-2');
    const first = runCodexTurn(sessions, 'chat-1');
    const second = runCodexTurn(sessions, 'chat-2');
    const gate = sessions.pauseCodexSessionsForAuthentication('attempt-1');
    try {
      await expect(gate.paused).rejects.toThrow(
        'The sign-in pause was not saved.',
      );
    } finally {
      gate.release();
    }
    await eventually(() =>
      Promise.resolve(
        daemon.changes.filter(({ kind }) => kind === 'release').length === 2,
      ),
    );
    expect([first(), second()]).toEqual([0, 0]);
    expect(await registry.readUsageLimitedChats(true)).toEqual([]);
  });
});

it('CAN-9909 a sign-in whose pause the daemon never answers fails without stopping a turn, lets go of the chat, and the next one pauses it', async () => {
  await inProcess(async ({ sessions, registry }) => {
    const daemon = await recordSignInPauses();
    const destroyed = runCodexTurn(sessions, 'chat-1');
    daemon.unanswered.pauses = true;
    const first = sessions.pauseCodexSessionsForAuthentication('attempt-1');
    let outcome = 'pausing';
    void first.paused.then(
      (): void => {
        outcome = 'paused';
      },
      (): void => {
        outcome = 'failed';
      },
    );
    try {
      await eventually(() => Promise.resolve(outcome !== 'pausing'));
      expect(outcome).toBe('failed');
      expect(destroyed()).toBe(0);
      expect(await registry.readUsageLimitedChats(true)).toEqual([]);
      await eventually(() => Promise.resolve(daemon.changes.length === 2));
    } finally {
      first.release();
    }
    daemon.unanswered.pauses = false;
    const next = sessions.pauseCodexSessionsForAuthentication('attempt-2');
    try {
      await expect(next.paused).resolves.toBe(1);
      expect(destroyed()).toBe(1);
      expect(daemon.changes).toEqual([
        { chatId: 'chat-1', kind: 'pause', attemptId: 'attempt-1' },
        { chatId: 'chat-1', kind: 'release', attemptId: 'attempt-1' },
        { chatId: 'chat-1', kind: 'pause', attemptId: 'attempt-2' },
      ]);
    } finally {
      next.release();
    }
  });
});

it('CAN-9908 main’s real daemon host send reaches the daemon as the named feature caller for a wire-only send, and its writer check refuses a caller without the runtime', async () => {
  await inProcess(async () => {
    const chat = await import('../services/chat-service');
    const wireOnly = {
      ...target,
      userMessageId: 'wire-only',
      text: 'Continue',
    };
    const settings =
      await import('../canopy-runtime/daemon-chat-hosted-turn-settings');
    const read = jest
      .spyOn(settings, 'readHostedTurnSettings')
      .mockResolvedValue({ status: 'unread' });
    await expect(
      chat.sendHostChatThroughDaemon(wireOnly, 'usage-resume', 'local'),
    ).rejects.toThrow('This chat could not be read just now');
    expect(mockDaemonSends).toEqual([]);
    mockRouteRefusals.length = 0;
    read.mockResolvedValue(storedRead);
    await expect(
      chat.sendHostChatThroughDaemon(wireOnly, 'usage-resume', 'local'),
    ).rejects.toThrow('No daemon in this golden.');
    expect(mockDaemonSends).toHaveLength(1);
    expect(mockDaemonSends[0]?.params).toMatchObject({
      chatId: target.chatId,
      messageId: 'wire-only',
      text: 'Continue',
    });
    expect(mockDaemonSends[0]?.caller).toMatchObject({
      clientInstanceId: 'desktop-main:usage-resume',
    });
    await expect(
      chat.sendHostChatThroughDaemon(
        {
          ...wireOnly,
          userMessageId: 'resume',
          resumesInterruptedTurn: true,
        },
        'usage-resume',
        'local',
      ),
    ).rejects.toMatchObject(refusedFor('host_send_unwired'));
    expect(mockDaemonSends).toHaveLength(1);
    mockHostRuntime.composed = false;
    await expect(
      chat.sendHostChatThroughDaemon(
        { ...wireOnly, userMessageId: 'no-caller' },
        'usage-resume',
        'local',
      ),
    ).rejects.toBeInstanceOf(Error);
    expect(mockDaemonSends).toHaveLength(1);
    expect(mockRouteRefusals).toHaveLength(3);
  });
});

it('CAN-9908 a queued Resume runs once after a clean quit, ends resumed and clears its record', async () => {
  const recorded = await quitWithRunningTurn();
  const stopServing = serveMockChatFromDaemon();

  await inProcess(async ({ resume, registry, queue, queueStorage }) => {
    const storage = new queueStorage.ResumeQueueStorage();
    let now = recorded.detectedAt;
    const service = new queue.ResumeQueueService({
      load: (): Promise<ResumeQueueSnapshot | null> => storage.load(),
      save: (next): Promise<void> => storage.save(next),
      dispatch: (entry: ResumeQueueEntry): Promise<'resumed' | 'skipped'> =>
        resume.dispatchResumeQueueEntry(entry, () => null),
      reconcile: (): Promise<{ status: 'waiting' }> =>
        Promise.resolve({ status: 'waiting' }),
      now: (): number => now,
      changed: (): void => undefined,
    });
    await service.enqueue([
      {
        target: { kind: 'chat', ...target },
        title: 'Running chat',
        workspaceName: 'Workspace',
        interruptionId: String(recorded.detectedAt),
      },
    ]);
    await service.tick();
    expect(service.snapshot().entries).toEqual([
      expect.objectContaining({ status: 'resumed' }),
    ]);
    now += 60_000;
    await service.tick();
    expect(mockChat.sent).toEqual([
      expect.objectContaining({ text: 'Question' }),
    ]);
    expect(await registry.readUsageLimitedChats(true)).toEqual([]);
  }).finally(stopServing);
});

describe('CAN-9909 queued Resume: an id the chat has, and what ran under it', () => {
  interface Ran {
    readonly prompt?: object;
    readonly source?: object;
    readonly first?: 'failed' | 'answered';
  }
  const ranAs = ({ prompt, source, first }: Ran): void => {
    const { tab } = mockChat;
    if (!tab) throw new Error('No chat.');
    const [resumed] = tab.messages.slice(-1);
    if (!resumed) throw new Error('No Resume.');
    const row = (
      id: string,
      role: PersistedChatMessage['role'],
      value: string,
    ): PersistedChatMessage => ({
      id,
      role,
      timestamp: resumed.timestamp,
      blocks: [{ type: 'text', text: value }],
    });
    mockChat.tab = {
      ...tab,
      messages: [
        ...tab.messages
          .slice(0, -1)
          .map((message) =>
            message.id === 'user-1' ? { ...message, ...source } : message,
          ),
        ...(first
          ? [
              row('queued', 'user', 'Write tests'),
              first === 'failed'
                ? row('queued-send-error', 'system', 'It could not be sent.')
                : row('queued-reply', 'assistant', 'Tests written.'),
            ]
          : []),
        { ...resumed, ...prompt },
        row('reply', 'assistant', 'Done.'),
      ],
    };
  };
  const text = (value: string): Ran => ({
    prompt: { blocks: [{ type: 'text', text: value }] },
  });
  const files = { hasAttachments: true };
  const uncertain = 'could not confirm that this resume ran as it was sent';

  it.each(
    (['a manual re-enqueue', 'the restart check'] as const).flatMap((path) =>
      (
        [
          ['its message, unchanged', 'Question', {}, true],
          ['its message, edited', 'Question', text('replacement'), false],
          [
            'its message, with a line break an edit added',
            'Question',
            text('Question\n'),
            false,
          ],
          [
            'its message, with files an edit added',
            'Question',
            { prompt: files },
            false,
          ],
          [
            'its message, whose files it does not have',
            'Question',
            { source: files },
            false,
          ],
          ['Continue, unchanged', 'Continue', {}, true],
          ['Continue, edited', 'Continue', text('replacement'), false],
          [
            'Continue, with a space an edit added',
            'Continue',
            text(' Continue'),
            false,
          ],
          [
            'a prompt that does not say what it resumed',
            'Continue',
            { prompt: { autoResume: undefined } },
            false,
          ],
          [
            'a prompt that resumed another message',
            'Continue',
            {
              prompt: {
                autoResume: {
                  reason: 'app_shutdown',
                  resumesUserMessageId: 'another',
                  resendsUserMessage: false,
                },
              },
            },
            false,
          ],
          [
            'its message after a queued one that failed, unchanged',
            'Question',
            { first: 'failed' },
            true,
          ],
          [
            'its message after a queued one that failed, edited to that one',
            'Question',
            { first: 'failed', ...text('Write tests') },
            false,
          ],
          [
            'its message after a queued one that was answered, unchanged',
            'Question',
            { first: 'answered' },
            true,
          ],
          [
            'its message after a queued one that was answered, edited to Continue',
            'Question',
            { first: 'answered', ...text('Continue') },
            false,
          ],
        ] as const satisfies readonly (readonly [
          string,
          string,
          Ran,
          boolean,
        ])[]
      ).map((each) => [path, ...each] as const),
    ),
  )('%s of a daemon chat meets %s', async (path, _how, sent, ran, original) => {
    const recorded = await (path === 'the restart check'
      ? quitWithRunningTurn()
      : openAfterEarlierQuit());
    const stopServing = serveMockChatFromDaemon();
    if (sent === 'Continue' && mockChat.tab)
      mockChat.tab = {
        ...mockChat.tab,
        messages: [
          ...mockChat.tab.messages,
          {
            id: 'work',
            role: 'assistant',
            timestamp: 2,
            blocks: [{ type: 'text', text: 'Working on it.' }],
          },
        ],
      };

    await inProcess(async ({ resume, registry }) => {
      const entry = (id: string): ResumeQueueEntry => ({
        id,
        target: { kind: 'chat', ...target },
        title: 'Running chat',
        workspaceName: 'Workspace',
        interruptionId: String(recorded.detectedAt),
        status: 'resuming',
        createdAt: recorded.detectedAt,
      });
      mockFailNextClear = true;
      await resume.dispatchResumeQueueEntry(entry('first'), () => null);
      expect(mockChat.sent).toEqual([expect.objectContaining({ text: sent })]);
      expect(await registry.readUsageLimitedChats(true)).toEqual([recorded]);
      ranAs(ran);

      if (path === 'the restart check')
        await expect(
          resume.reconcileResumeQueueEntry(entry('first')),
        ).resolves.toEqual(
          original
            ? { status: 'resumed' }
            : {
                status: 'failed',
                error: expect.stringContaining(uncertain) as unknown,
              },
        );
      else {
        const again = resume.dispatchResumeQueueEntry(
          entry('second'),
          () => null,
        );
        await (original
          ? expect(again).resolves.toBe('resumed')
          : expect(again).rejects.toThrow(uncertain));
      }
      expect(await registry.readUsageLimitedChats(true)).toEqual(
        original ? [] : [recorded],
      );
      expect(mockChat.sent).toHaveLength(1);
    }).finally(stopServing);
  });

  it.each(
    (['a manual re-enqueue', 'the restart check'] as const).flatMap((path) =>
      (
        [
          ['a child agent’s reply, by its tool call', 'parentToolUseId'],
          ['a child agent’s reply, by its block', 'parentBlockId'],
          ['another turn that just started', undefined],
          ['the answer to a hidden delivery', 'hidden'],
          ['the answer to a delivery everyone sees', 'visible'],
          ['the answer to a hidden delivery, only saved,', 'hidden-saved'],
        ] as const
      ).map((each) => [path, ...each] as const),
    ),
  )(
    '%s does not take %s for the agent’s answer to a Resume that failed',
    async (path, _how, parent) => {
      const recorded = await (path === 'the restart check'
        ? quitWithRunningTurn()
        : openAfterEarlierQuit());
      const stopServing = serveMockChatFromDaemon();
      await inProcess(async ({ resume, registry }) => {
        const entry: ResumeQueueEntry = {
          id: 'first',
          target: { kind: 'chat', ...target },
          title: 'Running chat',
          workspaceName: 'Workspace',
          interruptionId: String(recorded.detectedAt),
          status: 'resuming',
          createdAt: recorded.detectedAt,
        };
        mockFailNextClear = true;
        await resume.dispatchResumeQueueEntry(entry, () => null);
        const { tab } = mockChat;
        const sent = tab?.messages.at(-1);
        if (!tab || !sent) throw new Error('No Resume.');
        const row = (
          id: string,
          role: PersistedChatMessage['role'],
          fields: object = {},
        ): PersistedChatMessage => ({
          id,
          role,
          timestamp: sent.timestamp,
          blocks: [{ type: 'text', text: 'Something.' }],
          ...fields,
        });
        mockChat.tab = {
          ...tab,
          lastAcceptedUserMessageId: undefined,
          messages: [
            ...tab.messages,
            ...(parent === 'hidden-saved'
              ? []
              : [row(`${sent.id}-send-error`, 'system')]),
            ...(parent?.startsWith('parent')
              ? [row('child', 'assistant', { [parent]: 'one' })]
              : []),
            ...(parent?.startsWith('hidden') || parent === 'visible'
              ? [
                  row('delivery', 'user', { hidden: parent !== 'visible' }),
                  row('answer', 'assistant'),
                ]
              : []),
          ],
        };
        if (!parent)
          mockChatRuntime = {
            runtimeByChatId: {
              [target.chatId]: { status: 'streaming', queuedMessageIds: [] },
            },
            runningMessageIds: { [target.chatId]: 'another' },
          };
        mockBeforeAccept = (): Promise<void> =>
          Promise.reject(new Error('Never again.'));
        await (path === 'the restart check'
          ? expect(resume.reconcileResumeQueueEntry(entry)).resolves.toEqual({
              status: 'failed',
              error: expect.stringContaining('stopped during') as unknown,
            })
          : expect(
              resume.dispatchResumeQueueEntry(
                { ...entry, id: 'second' },
                () => null,
              ),
            ).rejects.toBeInstanceOf(Error));
        expect(await registry.readUsageLimitedChats(true)).toEqual([recorded]);
        expect(mockChat.sent).toHaveLength(1);
      }).finally(stopServing);
    },
  );
});

it('CAN-9908 a queued Resume whose message has files is refused, stays waiting with its reason, is held for the process past the start spacing, and drops the reason once it settles', async () => {
  const recorded = await openAfterEarlierQuit();
  const stopServing = serveMockChatFromDaemon();
  for (const message of mockChat.tab?.messages ?? [])
    Object.assign(message, { hasAttachments: true });

  await inProcess(async ({ resume, registry, queue, queueStorage }) => {
    const storage = new queueStorage.ResumeQueueStorage();
    let now = recorded.detectedAt;
    let dispatches = 0;
    const service = new queue.ResumeQueueService({
      load: (): Promise<ResumeQueueSnapshot | null> => storage.load(),
      save: (next): Promise<void> => storage.save(next),
      dispatch: (entry: ResumeQueueEntry): Promise<'resumed' | 'skipped'> => {
        dispatches += 1;
        return resume.dispatchResumeQueueEntry(entry, () => null);
      },
      reconcile: (): Promise<{ status: 'waiting' }> =>
        Promise.resolve({ status: 'waiting' }),
      now: (): number => now,
      changed: (): void => undefined,
    });
    await service.enqueue([
      {
        target: { kind: 'chat', ...target },
        title: 'Running chat',
        workspaceName: 'Workspace',
        interruptionId: String(recorded.detectedAt),
      },
    ]);
    await service.tick();
    expect(dispatches).toBe(1);
    expect(service.snapshot().entries).toEqual([
      expect.objectContaining({
        status: 'waiting',
        error:
          'This message has files that cannot be sent again from here. Send it again in the chat.',
      }),
    ]);
    expect(mockRouteRefusals).toEqual([]);
    now += 60_000;
    await service.tick();
    expect(dispatches).toBe(1);
    expect(service.snapshot().entries).toEqual([
      expect.objectContaining({ status: 'waiting' }),
    ]);
    expect(mockDaemonSends).toEqual([]);
    expect(mockChat.sent).toEqual([]);
    expect(await registry.readUsageLimitedChats(true)).toEqual([recorded]);

    const later = new queue.ResumeQueueService({
      load: (): Promise<ResumeQueueSnapshot | null> => storage.load(),
      save: (next): Promise<void> => storage.save(next),
      dispatch: (): Promise<'resumed'> => {
        dispatches += 1;
        return Promise.resolve('resumed');
      },
      reconcile: (): Promise<{ status: 'waiting' }> =>
        Promise.resolve({ status: 'waiting' }),
      now: (): number => now,
      changed: (): void => undefined,
    });
    await later.tick();
    expect(dispatches).toBe(2);
    expect(later.snapshot().entries).toEqual([
      expect.objectContaining({ status: 'resumed' }),
    ]);
    expect(later.snapshot().entries[0]?.error).toBeUndefined();
  }).finally(stopServing);
});

it('CAN-9908 under the compiled rows a Resume with no recorded interruption, and the same Resume from another device, are refused typed before the host send route', async () => {
  await inProcess(async ({ resume }) => {
    const refusedAs = (reason: string): object => ({
      resumedCount: 0,
      failedTargets: [target],
      heldTargets: [target],
      refusalReason: expect.stringContaining(reason) as unknown,
    });
    await expect(
      resume.handleResumeUsageLimitedChats({ targets: [target] }, () => null),
    ).resolves.toEqual(refusedAs('cannot be resumed from here yet'));
    await expect(
      resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
        undefined,
        { remote: true },
      ),
    ).resolves.toEqual(refusedAs('started on another device'));
    expect(mockRouteRefusals).toEqual([]);
    expect(mockDaemonSends).toEqual([]);
    expect(mockChat.sent).toEqual([]);
  });
});

it('CAN-9908 under the compiled rows a recorded Remote Control Resume, and a local one pinned to an account-proxy connection, are refused before the host send route', async () => {
  const recorded = await openAfterEarlierQuit();

  await inProcess(async ({ resume, registry }) => {
    const remote = await resume.handleResumeUsageLimitedChats(
      { targets: [target] },
      () => null,
      undefined,
      { remote: true },
    );
    expect(remote).toEqual({
      resumedCount: 0,
      failedTargets: [target],
      heldTargets: [target],
      refusalReason: expect.stringContaining(
        'started on another device',
      ) as unknown,
    });
    expect(await registry.readUsageLimitedChats(true)).toEqual([recorded]);

    await registry.recordUsageLimitedChat({
      ...recorded,
      detectedAt: recorded.detectedAt + 1,
      resumeReason: 'usage_limit',
      accountProxyConnectionId: 'proxy-connection-1',
    });
    const { preview, pinned } = await mainHostedResume({ preview: false });
    await expect(
      resume.handleResumeUsageLimitedChats({ targets: [target] }, () => null),
    ).resolves.toEqual({
      resumedCount: 0,
      failedTargets: [target],
      explanation: ACCOUNT_PROXY_UNAVAILABLE,
    });
    expect(preview).toHaveBeenCalledWith(
      expect.objectContaining({ requiredConnectionId: 'proxy-connection-1' }),
    );
    expect(pinned).toEqual([]);
    expect(mockRouteRefusals).toEqual([]);
    expect(mockDaemonSends).toEqual([]);
    expect(mockChat.sent).toEqual([]);
  });
});

it('CAN-9908 under the compiled rows a host send refuses typed when it is another device’s, names no feature or names one its facts do not match, and is saved only as its own feature, also when it may only start now', async () => {
  await inProcess(async () => {
    const chat = await import('../services/chat-service');
    const { isDaemonHostSendRefusal } =
      await import('../canopy-runtime/daemon-host-chat-send');
    const scopes = await import('../services/session-chat-scope-reads');
    jest.spyOn(scopes, 'readSessionChatScope').mockResolvedValue({
      tabsFile: { version: 1, tabs: [storedTab], activeTabId: target.chatId },
    });
    const settings =
      await import('../canopy-runtime/daemon-chat-hosted-turn-settings');
    jest
      .spyOn(settings, 'readHostedTurnSettings')
      .mockResolvedValue(storedRead);
    const peer = await import('../canopy-runtime/daemon-chat-main-hosted-peer');
    jest.spyOn(peer, 'hasMainHostedPeer').mockReturnValue(true);
    jest.spyOn(peer.desktopPeer, 'intent').mockResolvedValue({
      cwdRootId: 'root',
      model: {
        selectedModelId: null,
        thinkingLevel: null,
        speed: null,
        contextWindow: null,
      },
      approval: { mode: 'ask', policyRevision: 1 },
    } as unknown as Awaited<ReturnType<typeof peer.desktopPeer.intent>>);
    const asked: { name: string; params: Record<string, unknown> }[] = [];
    const connect = jest.spyOn(peer.desktopPeer, 'connect').mockResolvedValue({
      instruction: (name: string, params: Record<string, unknown>) => {
        asked.push({ name, params });
        return Promise.reject(new Error('No daemon in this golden.'));
      },
    });
    const refused = async (
      send: Promise<unknown>,
      reason: string,
    ): Promise<void> => {
      const error: unknown = await send.then(
        () => 'sent',
        (caught: unknown) => caught,
      );
      expect(error).toMatchObject(refusedFor(reason));
      expect(isDaemonHostSendRefusal(error)).toBe(true);
      expect(connect).not.toHaveBeenCalled();
    };

    const toolsOff = { ...target, deferredToolsAllowed: false };
    const stoppedSend = {
      ...toolsOff,
      userMessageId: 'host-send',
      text: 'Continue',
      resumesInterruptedTurn: true,
    };
    const resumeSend = {
      ...stoppedSend,
      autoResume: {
        reason: 'usage_limit',
        resumesUserMessageId: 'user-1',
        resendsUserMessage: false,
      },
    } satisfies ChatSendMessageRequest;
    const watcherSend = {
      ...toolsOff,
      userMessageId: 'watcher-send',
      text: 'Watcher fired',
      watcherFired: { kind: 'ci' },
    };
    const delegateSend = {
      ...toolsOff,
      userMessageId: 'delegate-send',
      text: 'From the delegate',
      managedDelegationDeliveryId: 'delegate-send',
    };
    const sends = [
      [resumeSend, 'usage-resume'],
      [watcherSend, 'watcher-delivery'],
      [delegateSend, 'managed-delegation'],
    ] as const;
    for (const [send, feature] of sends)
      for (const deferredToolsAllowed of [true, false])
        for (const [canCommit, remoteSend] of [
          [undefined, true],
          [(): boolean => true, false],
        ] as const)
          await refused(
            chat.dispatchLocalWorktreeChatMessage(
              { ...send, deferredToolsAllowed },
              canCommit,
              remoteSend,
              undefined,
              feature,
            ),
            'remote_host_send_unwired',
          );
    await refused(
      chat.dispatchLocalWorktreeChatMessage(resumeSend),
      'host_state_unwired',
    );
    await refused(
      chat.dispatchLocalWorktreeChatMessage(
        resumeSend,
        undefined,
        false,
        undefined,
        'watcher-delivery',
      ),
      'host_send_unwired',
    );

    await refused(
      chat.dispatchLocalWorktreeChatMessage(
        watcherSend,
        undefined,
        false,
        undefined,
        'watcher-delivery',
      ),
      'host_send_unwired',
    );

    const started = sends.filter(
      ([, feature]) => feature !== 'watcher-delivery',
    );
    for (const [index, [send, feature]] of started.entries()) {
      await expect(
        chat.dispatchLocalWorktreeChatMessage(
          send,
          undefined,
          false,
          index === 0 ? true : undefined,
          feature,
        ),
      ).rejects.toThrow('No daemon in this golden.');
      expect(asked).toHaveLength(index + 1);
      expect(asked[index]).toMatchObject({
        name: 'core.chat.message.send',
        params: { messageId: send.userMessageId, hostSend: { feature } },
      });
    }
    expect(mockRouteRefusals).toEqual([]);
    expect(mockDaemonSends).toEqual([]);
    expect(mockChat.sent).toEqual([]);
  });
});

interface PinnedSend {
  userMessageId: string;
  connectionId: string;
  request: ChatSendMessageRequest;
}

const storedTab = {
  id: target.chatId,
  kind: 'chat',
  title: 'Running chat',
  createdAt: '2026-12-22T00:00:00.000Z',
  providerType: 'claude',
  model: 'claude-sonnet-4-5',
  executionHarness: 'claude',
  thinkingLevel: 'medium',
  planMode: false,
  interfaceMode: 'canopy',
  approvalMode: 'ask',
  messages: [],
} as unknown as PersistedChatTab;
const STORED_SESSION = 'stored-session-1';
const storedRead: HostedTurnSettings = {
  status: 'read',
  stored: { providerType: 'claude', sdkSessionId: STORED_SESSION },
  answered: ['providerType', 'sdkSessionId', 'sessionApprovalRules'],
  unreadable: [],
};

async function mainHostedResume(
  options: {
    preview?: boolean;
    serve?: boolean;
    busy?: boolean;
    released?: HostedTurnSettings;
    approvalMode?: PersistedChatTab['approvalMode'];
    send?: (request: ChatSendMessageRequest, call: number) => Promise<void>;
  } = {},
): Promise<{ preview: jest.SpyInstance; pinned: PinnedSend[] }> {
  const gate = await import('../services/chat-state-construction-gate');
  jest.spyOn(gate, 'isChatStateConstructionAdmitted').mockReturnValue(false);
  const hostChat = await import('../services/main-hosted-host-chat');
  const scope = await import('../services/session-chat-scope-reads');
  const { approvalMode = storedTab.approvalMode } = options;
  jest.spyOn(scope, 'readSessionChatScope').mockResolvedValue({
    tabsFile: {
      version: 1,
      tabs: [{ ...storedTab, approvalMode }],
      activeTabId: target.chatId,
    },
  });
  const work = await import('../canopy-runtime/daemon-chat-work');
  jest.spyOn(work, 'readDaemonStartingTurns').mockResolvedValue({
    runningChatIds: [],
    backgroundWorkChatIds: [],
    launchingChatIds: [],
    anyChatLaunching: false,
  });
  if (!options.released) {
    jest.spyOn(hostChat, 'hasMainHostedLiveSession').mockReturnValue(true);
    jest.spyOn(hostChat, 'readMainHostedHostChat').mockResolvedValue({
      tab: { id: target.chatId, providerType: 'claude' } as PersistedChatTab,
      options: { providerType: 'claude', model: 'claude-sonnet-4-5' },
    });
  } else {
    const hosted =
      await import('../canopy-runtime/daemon-chat-hosted-turn-settings');
    jest
      .spyOn(hosted, 'readHostedTurnSettings')
      .mockResolvedValue(options.released);
  }
  jest.spyOn(hostChat, 'readMainHostedChatTail').mockResolvedValue([
    {
      id: 'user-1',
      role: 'user',
      userMessageSource: 'human',
      timestamp: 1,
      blocks: [{ type: 'text', text: 'Question' }],
    },
  ] as PersistedChatMessage[]);
  const routing = await import('../account-proxy/routing');
  const preview = jest
    .spyOn(routing, 'previewAccountProxySessionRoute')
    .mockResolvedValue(options.preview ?? true);
  const pinned: PinnedSend[] = [];
  const { ChatTurnBusyError } = await import('../services/chat-queue-service');
  const seam = await import('../canopy-runtime/daemon-host-chat-send');
  seam.servePinnedUsageResume(
    options.serve === false
      ? undefined
      : (request, connectionId): Promise<void> => {
          pinned.push({
            userMessageId: request.userMessageId,
            connectionId,
            request,
          });
          if (options.send) return options.send(request, pinned.length - 1);
          return options.busy
            ? Promise.reject(new ChatTurnBusyError())
            : Promise.resolve();
        },
  );
  return { preview, pinned };
}

async function pinTo(
  registry: typeof RegistryModule,
  recorded: UsageLimitedChatEntry,
  connectionId: string | undefined,
  detectedAt = recorded.detectedAt + 1,
): Promise<void> {
  await registry.recordUsageLimitedChat({
    ...recorded,
    detectedAt,
    resumeReason: 'usage_limit',
    ...(connectionId !== undefined && {
      accountProxyConnectionId: connectionId,
    }),
  });
}

const ACCOUNT_PROXY_UNAVAILABLE =
  'The account proxy connection for this continuation is unavailable.';
const PINNED_RESUME_BUSY =
  'This chat is running a turn. Resume it again once that turn ends.';

function resumeQueue({
  resume,
  queue,
  queueStorage,
}: Pick<
  App,
  'resume' | 'queue' | 'queueStorage'
>): QueueModule.ResumeQueueService {
  const storage = new queueStorage.ResumeQueueStorage();
  return new queue.ResumeQueueService({
    load: (): Promise<ResumeQueueSnapshot | null> => storage.load(),
    save: (next): Promise<void> => storage.save(next),
    dispatch: (entry: ResumeQueueEntry): Promise<'resumed' | 'skipped'> =>
      resume.dispatchResumeQueueEntry(entry, () => null),
    reconcile: (): Promise<{ status: 'waiting' }> =>
      Promise.resolve({ status: 'waiting' }),
    now: (): number => Date.now(),
    changed: (): void => undefined,
  });
}

function pinnedGate(
  resume: typeof ResumeModule,
): (entry: ResumeQueueEntry) => Promise<boolean | string> {
  return async (entry) =>
    (await resume.pinnedResumeQueueWait(entry, target)) ?? true;
}

function pinnedItem(
  recorded: UsageLimitedChatEntry | undefined,
): Parameters<QueueModule.ResumeQueueService['enqueue']>[0][number] {
  return {
    target: { kind: 'chat', ...target },
    title: 'Running chat',
    workspaceName: 'Workspace',
    providers: ['claude'],
    interruptionId: String(recorded?.detectedAt),
    accountProxyConnectionId: 'proxy-1',
  };
}

it('CAN-9909 row 221 a pinned Resume is sent once, through the send that carries its pin, on the connection main recorded', async () => {
  const recorded = await openAfterEarlierQuit();

  await inProcess(async ({ resume, registry }) => {
    await pinTo(registry, recorded, 'proxy-1');
    const { preview, pinned } = await mainHostedResume();
    await expect(
      resume.handleResumeUsageLimitedChats({ targets: [target] }, () => null),
    ).resolves.toEqual({ resumedCount: 1, failedTargets: [] });
    expect(pinned).toEqual([
      expect.objectContaining({
        userMessageId: expect.any(String) as unknown,
        connectionId: 'proxy-1',
      }),
    ]);
    expect(preview).toHaveBeenCalledWith(
      expect.objectContaining({
        harness: 'claude',
        requiredConnectionId: 'proxy-1',
      }),
    );
    expect(mockDaemonSends).toEqual([]);
    expect(mockRouteRefusals).toEqual([]);
    expect(mockChat.sent).toEqual([]);
    expect(await registry.readUsageLimitedChats(true)).toEqual([]);
  });
});

it('CAN-9909 row 221 a pinned Resume whose connection is gone or signed out keeps its entry, sends nothing and says why; one whose connection changed is skipped', async () => {
  const recorded = await openAfterEarlierQuit();

  await inProcess(async ({ resume, registry, queue, queueStorage }) => {
    await pinTo(registry, recorded, 'proxy-1');
    const { pinned } = await mainHostedResume({ preview: false });
    await expect(
      resume.handleResumeUsageLimitedChats({ targets: [target] }, () => null),
    ).resolves.toEqual({
      resumedCount: 0,
      failedTargets: [target],
      explanation: ACCOUNT_PROXY_UNAVAILABLE,
    });
    expect(pinned).toEqual([]);
    const [kept] = await registry.readUsageLimitedChats(true);
    expect(kept).toMatchObject({ accountProxyConnectionId: 'proxy-1' });

    const storage = new queueStorage.ResumeQueueStorage();
    const service = new queue.ResumeQueueService({
      load: (): Promise<ResumeQueueSnapshot | null> => storage.load(),
      save: (next): Promise<void> => storage.save(next),
      dispatch: (entry: ResumeQueueEntry): Promise<'resumed' | 'skipped'> =>
        resume.dispatchResumeQueueEntry(entry, () => null),
      reconcile: (): Promise<{ status: 'waiting' }> =>
        Promise.resolve({ status: 'waiting' }),
      now: (): number => Date.now(),
      changed: (): void => undefined,
    });
    await service.enqueue([
      {
        target: { kind: 'chat', ...target },
        title: 'Running chat',
        workspaceName: 'Workspace',
        interruptionId: String(kept?.detectedAt),
        accountProxyConnectionId: 'proxy-1',
      },
    ]);
    await pinTo(registry, recorded, 'proxy-2', kept?.detectedAt);
    await service.tick();
    expect(service.snapshot().entries).toEqual([
      expect.objectContaining({ status: 'skipped' }),
    ]);
    expect(pinned).toEqual([]);
    expect(mockDaemonSends).toEqual([]);
    expect(mockChat.sent).toEqual([]);
  });
});

it('CAN-9909 row 221 a pinned Resume into a busy chat is refused, held and never queued', async () => {
  const recorded = await openAfterEarlierQuit();

  await inProcess(async ({ resume, registry }) => {
    await pinTo(registry, recorded, 'proxy-1');
    const { pinned } = await mainHostedResume({ busy: true });
    await expect(
      resume.handleResumeUsageLimitedChats({ targets: [target] }, () => null),
    ).resolves.toEqual({
      resumedCount: 0,
      failedTargets: [target],
      heldTargets: [target],
      explanation: PINNED_RESUME_BUSY,
      refusalReason: PINNED_RESUME_BUSY,
    });
    expect(pinned).toHaveLength(1);
    expect(mockDaemonSends).toEqual([]);
    expect(mockChat.sent).toEqual([]);
    expect(await registry.readUsageLimitedChats(true)).toEqual([
      expect.objectContaining({ accountProxyConnectionId: 'proxy-1' }),
    ]);
  });
});

it('CAN-9909 row 221 after a restart a pinned Resume reads its connection again from the registry', async () => {
  const recorded = await quitWithRunningTurn();

  await inProcess(async ({ resume, registry }) => {
    await pinTo(registry, recorded, 'proxy-1');
    await mainHostedResume({ preview: false });
    await resume.handleResumeUsageLimitedChats(
      { targets: [target] },
      () => null,
    );
    await pinTo(registry, recorded, 'proxy-2', recorded.detectedAt + 2);
  });
  await inProcess(async ({ resume }) => {
    const { preview, pinned } = await mainHostedResume();
    await expect(
      resume.handleResumeUsageLimitedChats({ targets: [target] }, () => null),
    ).resolves.toEqual({ resumedCount: 1, failedTargets: [] });
    expect(pinned.map(({ connectionId }) => connectionId)).toEqual(['proxy-2']);
    expect(preview).toHaveBeenCalledWith(
      expect.objectContaining({ requiredConnectionId: 'proxy-2' }),
    );
  });
});

it('CAN-9909 row 221 without the send that carries the pin a pinned Resume is refused with its reason, waits in the queue and is never sent', async () => {
  const recorded = await openAfterEarlierQuit();

  await inProcess(async ({ resume, registry }) => {
    await pinTo(registry, recorded, 'proxy-1');
    const { preview, pinned } = await mainHostedResume({ serve: false });
    const refused = await resume.handleResumeUsageLimitedChats(
      { targets: [target] },
      () => null,
    );
    expect(refused).toEqual({
      resumedCount: 0,
      failedTargets: [target],
      heldTargets: [target],
      explanation: expect.stringContaining('account proxy') as unknown,
      refusalReason: expect.stringContaining('account proxy') as unknown,
    });
    expect(preview).not.toHaveBeenCalled();
    expect(pinned).toEqual([]);
    expect(mockDaemonSends).toEqual([]);
    expect(mockRouteRefusals).toEqual([]);
    expect(mockChat.sent).toEqual([]);
  });
});

it('CAN-9909 row 221 an unpinned Resume never takes the pinned send', async () => {
  const recorded = await openAfterEarlierQuit();

  await inProcess(async ({ resume, registry }) => {
    await pinTo(registry, recorded, undefined);
    const { preview, pinned } = await mainHostedResume();
    await resume.handleResumeUsageLimitedChats(
      { targets: [target] },
      () => null,
    );
    expect(pinned).toEqual([]);
    expect(preview).not.toHaveBeenCalled();
    expect(mockChat.sent).toEqual([]);
  });
});

it("CAN-9909 row 221 after 10 idle minutes and after a restart a pinned Resume runs once, on its pin and the chat's stored session", async () => {
  const recorded = await quitWithRunningTurn();
  const runs = async (app: App, detectedAt: number): Promise<void> => {
    await pinTo(app.registry, recorded, 'proxy-1', detectedAt);
    const { preview, pinned } = await mainHostedResume({
      released: storedRead,
    });
    const [kept] = await app.registry.readUsageLimitedChats(true);
    await expect(
      app.resume.pinnedResumeQueueWait(pinnedItem(kept), target),
    ).resolves.toBeUndefined();
    await expect(
      app.resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
      ),
    ).resolves.toEqual({ resumedCount: 1, failedTargets: [] });
    expect(pinned).toHaveLength(1);
    const [sent] = pinned;
    expect(sent?.connectionId).toBe('proxy-1');
    expect(sent?.request).toMatchObject({
      sdkSessionId: STORED_SESSION,
      providerType: 'claude',
      model: 'claude-sonnet-4-5',
      resumesInterruptedTurn: true,
    });
    expect(sent?.request).not.toHaveProperty('sessionApprovalRules');
    expect(preview).toHaveBeenCalledWith(
      expect.objectContaining({
        requiredConnectionId: 'proxy-1',
        sessionId: buildChatSessionKey(
          target.projectId,
          target.worktreeId,
          target.chatId,
        ),
      }),
    );
    expect(mockDaemonSends).toEqual([]);
    expect(mockChat.sent).toEqual([]);
    expect(await app.registry.readUsageLimitedChats(true)).toEqual([]);
  };
  await inProcess((app) => runs(app, recorded.detectedAt + 1));
  await inProcess((app) => runs(app, recorded.detectedAt + 2));
});

it("CAN-9908 after a restart a Resume asks for the approval mode its chat has now, so core-daemon has to hold a workflow's message to its own", async () => {
  const recorded = await openAfterEarlierQuit();
  await inProcess(async ({ resume, registry }) => {
    await pinTo(registry, recorded, 'proxy-1');
    const { pinned } = await mainHostedResume({
      released: storedRead,
      approvalMode: 'full-access',
    });
    await expect(
      resume.handleResumeUsageLimitedChats({ targets: [target] }, () => null),
    ).resolves.toEqual({ resumedCount: 1, failedTargets: [] });
    expect(pinned.map(({ request }) => request.approvalMode)).toEqual([
      'full-access',
    ]);
  });
});

it('CAN-9911 a pinned Resume says that the session cannot be read when core-daemon never answered for it', async () => {
  const recorded = await quitWithRunningTurn();

  await inProcess(async (app) => {
    await pinTo(app.registry, recorded, 'proxy-1');
    const { pinned } = await mainHostedResume({
      released: {
        status: 'read',
        stored: { providerType: 'claude' },
        answered: ['providerType', 'sessionApprovalRules'],
        unreadable: [],
      },
    });
    await expect(
      app.resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
      ),
    ).resolves.toMatchObject({
      resumedCount: 0,
      failedTargets: [target],
      explanation: STORED_SESSION_UNREAD,
    });
    expect(pinned).toEqual([]);
    expect(mockDaemonSends).toEqual([]);
    expect(mockChat.sent).toEqual([]);
  });
});

it('CAN-9909 row 221 with no live session a pinned Resume whose stored chat cannot be read waits with the reason and sends nothing', async () => {
  const recorded = await openAfterEarlierQuit();

  await inProcess(async (app) => {
    await pinTo(app.registry, recorded, 'proxy-1');
    const { preview, pinned } = await mainHostedResume({
      released: { status: 'unread' },
    });
    await expect(
      app.resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
      ),
    ).resolves.toEqual({
      resumedCount: 0,
      failedTargets: [target],
      heldTargets: [target],
      explanation: STORED_SESSION_UNREAD,
      refusalReason: STORED_SESSION_UNREAD,
    });
    const [kept] = await app.registry.readUsageLimitedChats(true);
    expect(kept).toMatchObject({ accountProxyConnectionId: 'proxy-1' });
    const service = resumeQueue(app);
    await service.enqueue([pinnedItem(kept)]);
    await service.tick(pinnedGate(app.resume));
    expect(service.snapshot().entries).toEqual([
      expect.objectContaining({
        status: 'waiting',
        error: STORED_SESSION_UNREAD,
      }),
    ]);
    expect(preview).not.toHaveBeenCalled();
    expect(pinned).toEqual([]);
    expect(mockDaemonSends).toEqual([]);
    expect(mockChat.sent).toEqual([]);
  });
});

it.each([
  [
    'is now pinned to an account on another proxy',
    PINNED_RESUME_PINNED_ELSEWHERE,
    storedRead,
    (preview: jest.SpyInstance): void => {
      preview.mockRejectedValue(
        new Error(
          'This chat is pinned to Work account on another account proxy. Nothing was sent to another account. Choose an account or Automatic from the usage indicator below the message box.',
        ),
      );
    },
  ],
  [
    'stores AI Credits for itself',
    PINNED_RESUME_AI_CREDITS,
    {
      ...storedRead,
      stored: {
        ...storedRead.stored,
        aiCreditsRouting: {
          active: true,
          scope: 'persistent',
          activatedAt: Date.now(),
        },
      },
    },
    (): void => undefined,
  ],
] as const)(
  'CAN-9909 row 221 with no live session a pinned Resume whose chat %s after the stored read is refused before any write',
  async (_case, reason, stored, refuse) => {
    const recorded = await openAfterEarlierQuit();

    await inProcess(async (app) => {
      await pinTo(app.registry, recorded, 'proxy-1');
      const { preview, pinned } = await mainHostedResume({ released: stored });
      refuse(preview);
      const refused = await app.resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
      );
      expect(refused).toEqual({
        resumedCount: 0,
        failedTargets: [target],
        explanation: reason,
      });
      expect(JSON.stringify(refused)).not.toContain('Work account');
      expect(pinned).toEqual([]);
      expect(mockDaemonSends).toEqual([]);
      expect(mockChat.sent).toEqual([]);
      expect(await app.registry.readUsageLimitedChats(true)).toEqual([
        expect.objectContaining({ accountProxyConnectionId: 'proxy-1' }),
      ]);
    });
  },
);

it.each([
  [
    'AI Credits are chosen over the account proxy',
    PINNED_RESUME_AI_CREDITS,
    async (preview: jest.SpyInstance, on: boolean): Promise<void> => {
      preview.mockResolvedValue(true);
      const routing = await import('../agents/ai-credits-routing');
      routing.setAiCreditsRoutingModeCache(on ? 'on' : 'off');
    },
  ],
  [
    'the chat now uses the Claude login',
    PINNED_RESUME_NATIVE_SIGN_IN,
    (preview: jest.SpyInstance, on: boolean): Promise<void> => {
      if (on)
        preview.mockRejectedValue(new Error(PINNED_RESUME_NATIVE_SIGN_IN));
      else preview.mockResolvedValue(true);
      return Promise.resolve();
    },
  ],
  [
    'the chat is pinned to an account on another proxy',
    PINNED_RESUME_PINNED_ELSEWHERE,
    (preview: jest.SpyInstance, on: boolean): Promise<void> => {
      if (on)
        preview.mockRejectedValue(
          new Error(
            'This chat is pinned to Work account on another account proxy. Nothing was sent to another account. Choose an account or Automatic from the usage indicator below the message box.',
          ),
        );
      else preview.mockResolvedValue(true);
      return Promise.resolve();
    },
  ],
] as const)(
  'CAN-9909 row 221 a pinned Resume refused because %s writes nothing, keeps its entry, says why, and runs once that changed',
  async (_setting, reason, set) => {
    const recorded = await openAfterEarlierQuit();

    await inProcess(async ({ resume, registry, queue, queueStorage }) => {
      await pinTo(registry, recorded, 'proxy-1');
      const { preview, pinned } = await mainHostedResume();
      await set(preview, true);
      const refused = await resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
      );
      expect(refused).toEqual({
        resumedCount: 0,
        failedTargets: [target],
        explanation: reason,
      });
      expect(JSON.stringify(refused)).not.toContain('Work account');
      expect(preview).toHaveBeenCalledWith(
        expect.objectContaining({
          requiredConnectionId: 'proxy-1',
          sessionId: buildChatSessionKey(
            target.projectId,
            target.worktreeId,
            target.chatId,
          ),
        }),
      );
      expect(pinned).toEqual([]);
      expect(mockDaemonSends).toEqual([]);
      expect(mockChat.sent).toEqual([]);
      const [kept] = await registry.readUsageLimitedChats(true);
      expect(kept).toMatchObject({ accountProxyConnectionId: 'proxy-1' });

      const service = resumeQueue({ resume, queue, queueStorage });
      await service.enqueue([pinnedItem(kept)]);
      await service.tick(pinnedGate(resume));
      expect(service.snapshot().entries).toEqual([
        expect.objectContaining({ status: 'waiting', error: reason }),
      ]);
      expect(pinned).toEqual([]);

      await set(preview, false);
      await expect(
        resume.pinnedResumeQueueWait(pinnedItem(kept), target),
      ).resolves.toBeUndefined();
      await expect(
        resume.handleResumeUsageLimitedChats({ targets: [target] }, () => null),
      ).resolves.toEqual({ resumedCount: 1, failedTargets: [] });
      expect(pinned.map(({ connectionId }) => connectionId)).toEqual([
        'proxy-1',
      ]);
    });
  },
);

describe('CAN-3166 a pinned Resume of a chat whose turns run in core-daemon', () => {
  const released: HostedTurnSettings = {
    ...storedRead,
    stored: { ...storedRead.stored, deferredToolsAllowed: false },
    answered: [...storedRead.answered, 'deferredToolsAllowed'],
  };
  async function onDaemon(
    run: (
      app: App,
      send: (request: ChatSendMessageRequest) => Promise<void>,
    ) => Promise<void>,
  ): Promise<void> {
    const recorded = await openAfterEarlierQuit();
    await inProcess(async (app) => {
      await pinTo(app.registry, recorded, 'proxy-1');
      const facts = await import('../canopy-runtime/chat-send-route-facts');
      const settings = await import('../lib/stored-send-settings');
      jest.spyOn(settings, 'storedRouteFacts').mockResolvedValue({
        ...scope,
        deferredToolsAllowed: false,
        [facts.PICKED_ROUTE]: 'daemon',
      });
      const session = await import('../canopy-runtime/daemon-chat-session');
      jest
        .spyOn(session, 'openDaemonChatSession')
        .mockRejectedValue(new Error('No daemon in this golden.'));
      const chat = await import('../services/chat-service');
      await run(app, (request) =>
        chat.dispatchLocalWorktreeChatMessage(
          request,
          undefined,
          false,
          true,
          'usage-resume',
          undefined,
          'proxy-1',
        ),
      );
    });
  }

  it("goes to core-daemon with its connection, and without the chat's billing choice", async () => {
    await onDaemon(async ({ resume }, send) => {
      const { pinned } = await mainHostedResume({
        released,
        send: (request) =>
          send({ ...request, subscriptionBillingOverride: true }),
      });
      await resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
      );
      expect(pinned).toHaveLength(1);
      expect(mockDaemonSends).toEqual([
        {
          caller: expect.objectContaining({
            clientInstanceId: 'desktop-main:usage-resume',
          }) as unknown,
          params: expect.objectContaining({
            messageId: pinned[0]?.userMessageId,
            hostSend: expect.objectContaining({
              feature: 'usage-resume',
              resumesInterruptedTurn: true,
              requiredAccountProxyConnectionId: 'proxy-1',
            }) as unknown,
          }) as unknown,
        },
      ]);
      expect(mockChat.sent).toEqual([]);
    });
  });

  it.each<[string, HostedTurnSettings]>([
    [
      'says that the tools are on in a chat that never set them',
      {
        ...storedRead,
        answered: [...storedRead.answered, 'deferredToolsAllowed'],
      },
    ],
    [
      "sends nothing while the chat's settings cannot be read",
      { status: 'unread' },
    ],
  ])('CAN-9909: %s', async (_what, settings) => {
    await onDaemon(async (_app, send) => {
      await mainHostedResume({ released: settings });
      const seam = await import('../canopy-runtime/daemon-host-chat-send');
      const request = {
        ...target,
        userMessageId: 'resume-1',
        text: 'Continue',
        providerType: 'claude' as const,
        resumesInterruptedTurn: true as const,
        initiationSource: 'automation' as const,
      };
      const sent = seam.withPinnedUsageResumeSend(request, () => send(request));
      if (settings.status === 'read') {
        await expect(sent).rejects.toThrow('No daemon in this golden.');
        expect(mockDaemonSends[0]?.params).toMatchObject({
          launchIntent: { capabilities: { deferredToolsAllowed: true } },
        });
      } else {
        await expect(sent).rejects.toMatchObject(
          refusedFor('host_send_unwired'),
        );
        expect(mockDaemonSends).toEqual([]);
      }
    });
  });

  it('keeps the paused reply and says why when core-daemon refuses after the check', async () => {
    await onDaemon(async ({ resume, registry }, send) => {
      await mainHostedResume({ released, send });
      const { CanopyOperationError } =
        await import('@canopy/core-runtime/runtime/errors');
      mockDaemonRefusal = new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.chat.turn.launch.refused',
        message: 'The turn did not start.',
        details: { reason: 'billing_pinned_connection_ai_credits' },
        retry: { kind: 'never' },
      });
      await expect(
        resume.handleResumeUsageLimitedChats({ targets: [target] }, () => null),
      ).resolves.toEqual({
        resumedCount: 0,
        failedTargets: [target],
        explanation: PINNED_RESUME_AI_CREDITS,
      });
      expect(mockDaemonSends).toHaveLength(1);
      expect(await registry.readUsageLimitedChats(true)).toEqual([
        expect.objectContaining({ accountProxyConnectionId: 'proxy-1' }),
      ]);
    });
  });

  it('takes no connection from any other send, and none for another agent', async () => {
    await onDaemon(async (_app, send) => {
      await mainHostedResume();
      const seam = await import('../canopy-runtime/daemon-host-chat-send');
      const request = {
        ...target,
        userMessageId: 'resume-1',
        text: 'Continue',
        providerType: 'claude' as const,
        resumesInterruptedTurn: true as const,
        initiationSource: 'automation' as const,
      };
      await expect(send(request)).rejects.toMatchObject(
        refusedFor('account_proxy_unwired'),
      );
      const codex = { ...request, providerType: 'codex' as const };
      await expect(
        seam.withPinnedUsageResumeSend(codex, () => send(codex)),
      ).rejects.toThrow(
        'This resume runs on an account proxy connection, which this chat cannot use here yet.',
      );
      expect(mockDaemonSends).toEqual([]);
    });
  });
});

describe('CAN-3166 an unpinned Resume of a chat whose turns run in core-daemon', () => {
  const BILLING = ['aiCreditsRouting', 'subscriptionBillingOverride'] as const;
  const chatPaying = (
    choice: Partial<
      Pick<PersistedChatTab, (typeof BILLING)[number] | 'deferredToolsAllowed'>
    > = {},
  ): HostedTurnSettings => ({
    ...storedRead,
    stored: { ...storedRead.stored, deferredToolsAllowed: false, ...choice },
    answered: [...storedRead.answered, 'deferredToolsAllowed', ...BILLING],
  });
  const CREDITS = {
    active: true,
    scope: 'persistent' as const,
    activatedAt: 5,
  };
  const WOULD_SPEND_CREDITS =
    'AI Credits could pay for this reply now, so it was not continued. Nothing was sent. Send a message in the chat to continue.';
  const ownRequest = (): ChatSendMessageRequest => ({
    ...target,
    userMessageId: 'resume-1',
    text: 'Continue',
    providerType: 'claude',
    resumesInterruptedTurn: true,
    initiationSource: 'automation',
    autoResume: {
      reason: 'usage_limit',
      resumesUserMessageId: 'user-1',
      resendsUserMessage: false,
    },
  });

  type Interruption =
    | 'app_shutdown'
    | 'bot_task_restart'
    | 'provider_sign_in'
    | 'auth_recovery';
  const SIGN_IN = {
    resumeReason: 'provider_sign_in' as const,
    authenticationAttemptId: 'attempt-1',
  };
  let restart: { provider: string; detectedAt: number; userMessageId: string };

  async function onDaemon(
    run: (app: App) => Promise<void>,
    options: {
      released?: HostedTurnSettings;
      reason?: Interruption;
      connectionId?: string;
      pausedOn?: string;
      payer?: CoreChatTurnBillingSource | 'unread';
      ownKey?: boolean;
      daemon?: Harness;
    } = {},
  ): Promise<void> {
    const recorded = await openAfterEarlierQuit();
    const { payer = 'subscription', ownKey = false } = options;
    await inProcess(async (app) => {
      const owner = await import('../canopy-runtime/electron-daemon-owner');
      const ownPays = jest.spyOn(owner, 'chatTurnPayer');
      if (payer === 'unread') ownPays.mockRejectedValue(new Error('Too late.'));
      else ownPays.mockResolvedValue(payer);
      const keys = await import('../agents/user-supplied-credential');
      jest
        .spyOn(keys, 'hasUserSuppliedProviderCredential')
        .mockReturnValue(ownKey);
      if (options.pausedOn !== undefined)
        await app.registry.recordUsageLimitedChat({
          ...recorded,
          detectedAt: recorded.detectedAt + 1,
          resumeReason: 'authentication',
          usageResumeAccountEmail: options.pausedOn,
        });
      const { reason, connectionId } = options;
      restart = {
        provider: 'claude',
        detectedAt: recorded.detectedAt,
        userMessageId: 'user-1',
      };
      if (!reason && options.pausedOn === undefined)
        await pinTo(app.registry, recorded, undefined);
      if (reason === 'provider_sign_in' || reason === 'auth_recovery')
        await signedInAs('me@example.com');
      if (reason === 'provider_sign_in' || connectionId !== undefined) {
        await app.registry.clearUsageLimitedChat(target);
        await app.registry.recordUsageLimitedChat({
          ...recorded,
          ...(reason === 'provider_sign_in' && {
            ...SIGN_IN,
            usageResumeAccountEmail: 'me@example.com',
          }),
          ...(connectionId !== undefined && {
            accountProxyConnectionId: connectionId,
          }),
        });
      }
      if (reason === 'bot_task_restart') {
        const limit = await import('../bots/bot-work-limit');
        jest
          .spyOn(limit, 'restartChatBotProjectId')
          .mockResolvedValue('bot-project');
        const home = await import('../bots/bot-home');
        jest
          .spyOn(home, 'assertBotTurnHomeAvailable')
          .mockResolvedValue(APP_ADVISOR_BOT_ID);
        const reads = await import('../lib/resume-chat-reads');
        jest.spyOn(reads, 'readDaemonResumeChat').mockResolvedValue({
          version: 1,
          activeTabId: target.chatId,
          tabs: [{ ...storedTab, lastAcceptedUserMessageId: 'user-1' }],
        });
      }

      const facts = await import('../canopy-runtime/chat-send-route-facts');
      const settings = await import('../lib/stored-send-settings');
      jest.spyOn(settings, 'storedRouteFacts').mockResolvedValue({
        ...scope,
        deferredToolsAllowed: false,
        [facts.PICKED_ROUTE]: 'daemon',
      });
      const released = options.released ?? chatPaying();
      const chatNow: Pick<PersistedChatTab, 'approvalMode'> = options.daemon
        ? { approvalMode: 'full-access' }
        : {};
      await mainHostedResume({ released, ...chatNow });
      const session = await import('../canopy-runtime/daemon-chat-session');
      const opens = jest
        .spyOn(session, 'openDaemonChatSession')
        .mockRejectedValue(new Error('No daemon in this golden.'));
      if (options.daemon) {
        const { createCanopyClient: createClient } =
          await import('@canopy/core-client');
        mockDaemon = await options.daemon.connect(createClient);
        mockDaemonFolder = options.daemon.folder;
        opens.mockResolvedValue(mockDaemon);
      }
      const discovery = await import('../project-discovery/runtime-state');
      jest
        .spyOn(discovery, 'routeTaskChatSettingsRead')
        .mockResolvedValue({ kind: 'settings_unserved' });
      const served = await import('../services/served-chat-dispatch');
      jest.spyOn(served, 'readServedChatDispatch').mockResolvedValue({
        kind: 'read',
        tab: {
          ...storedTab,
          ...(released.status === 'read' && released.stored),
          ...chatNow,
        },
      });
      await run(app);
    });
  }

  it('leaves a GitHub watch to the person after sign-in', async () => {
    await onDaemon(
      async () => {
        const { stopTurnForAuthFailure } =
          await import('../lib/auth-failure-turn-stop');
        const { resumeChatsAfterGitHubLogin } =
          await import('../lib/auth-failure-resume');
        await stopTurnForAuthFailure({
          target,
          modelAccount: 'me@example.com',
          event: {
            type: 'canopy_auth_failure',
            failure: {
              dependencyClass: 'integration',
              dependencyId: 'integration:github',
              displayName: 'GitHub',
              failureClass: 'unauthenticated',
              recovery: { kind: 'github_login' },
            },
          },
          toolName: 'mcp__canopy__WatchGitHubItems',
          batchHasUnresolvedToolCalls: false,
          stopMainHosted: () => Promise.resolve(true),
          getWindow: () => null,
        });
        await expect(
          resumeChatsAfterGitHubLogin({ getWindow: () => null }),
        ).resolves.toEqual(['requires-explicit-retry']);
        expect(mockDaemonSends).toEqual([]);
        expect(mockChat.sent).toEqual([]);
      },
      { reason: 'auth_recovery' },
    );
  });

  const stoppedForSignIn = async (
    modelAccount?: string,
    modelAccountUnknown?: true,
  ): Promise<void> => {
    const { stopTurnForAuthFailure } =
      await import('../lib/auth-failure-turn-stop');
    await stopTurnForAuthFailure({
      target,
      event: {
        type: 'canopy_auth_failure',
        failure: {
          dependencyClass: 'mcp',
          dependencyId: 'server',
          displayName: 'Server',
          failureClass: 'expired',
          recovery: {
            kind: 'mcp_oauth',
            serverId: 'server',
            configId: 'config',
          },
        },
      },
      toolName: 'mcp__server__list_issues',
      batchHasUnresolvedToolCalls: false,
      stopMainHosted: () => Promise.resolve(true),
      getWindow: () => null,
      now: Date.now(),
      ...(modelAccount !== undefined && { modelAccount }),
      ...(modelAccountUnknown && { modelAccountUnknown }),
    });
  };
  const signedInAgain = async (): Promise<unknown> => {
    const { resumeChatsAfterMcpOAuthSuccess } =
      await import('../lib/auth-failure-resume');
    return resumeChatsAfterMcpOAuthSuccess({
      serverId: 'server',
      configId: 'config',
      getWindow: () => null,
    });
  };
  const press = async (
    { resume }: Pick<App, 'resume'>,
    reason: Interruption,
  ): Promise<unknown> => {
    if (reason === 'auth_recovery') return signedInAgain();
    return resume.handleResumeUsageLimitedChats(
      { targets: [target] },
      () => null,
      reason === 'provider_sign_in'
        ? {
            attemptId: SIGN_IN.authenticationAttemptId,
            userMessageId: 'sign-in-resume',
            onDispatched: (): void => undefined,
          }
        : reason === 'bot_task_restart'
          ? { restart }
          : undefined,
    );
  };

  it.each([
    ['an app restart', 'app_shutdown', 'app_shutdown'],
    ['a restart, in a task a Bot started', 'bot_task_restart', 'app_shutdown'],
    ['a new provider sign-in', 'provider_sign_in', 'provider_sign_in'],
    ['a new sign-in of a tool', 'auth_recovery', 'auth_recovery'],
  ] as const)(
    'the app’s own Resume after %s goes to core-daemon',
    async (_name, reason, stored) => {
      await onDaemon(
        async (app) => {
          if (reason === 'auth_recovery')
            await stoppedForSignIn('me@example.com');
          await press(app, reason);
          expect(mockRouteRefusals).toEqual([
            expect.objectContaining({ message: 'No daemon in this golden.' }),
          ]);
          expect(mockDaemonSends).toHaveLength(1);
          expect(mockDaemonSends[0]).toMatchObject({
            caller: { clientInstanceId: 'desktop-main:usage-resume' },
            params: {
              chatId: target.chatId,
              hostSend: {
                feature: 'usage-resume',
                resumesInterruptedTurn: true,
                autoResume: { reason: stored, resumesUserMessageId: 'user-1' },
              },
            },
          });
          expect(mockChat.sent).toEqual([]);
        },
        { reason },
      );
    },
  );

  const answerSends = async (
    answer: (sends: number) => Error | undefined,
  ): Promise<ChatSendMessageRequest[]> => {
    const chat = await import('../services/chat-service');
    const { isOwnUsageResume } =
      await import('../canopy-runtime/own-usage-resume');
    const sends: ChatSendMessageRequest[] = [];
    chat.setDaemonHostChatSend((request) => {
      expect(isOwnUsageResume(request)).toBe(true);
      sends.push(request);
      const refusal = answer(sends.length);
      return refusal ? Promise.reject(refusal) : Promise.resolve(true);
    });
    return sends;
  };
  const idsOf = (sends: readonly ChatSendMessageRequest[]): string[] =>
    sends.map(({ userMessageId }) => userMessageId);

  it.each(['app_shutdown', 'bot_task_restart', 'provider_sign_in'] as const)(
    'a refused %s Resume keeps the reply paused, and the next press sends the same message',
    async (reason) => {
      await onDaemon(
        async (app) => {
          const sends = await answerSends((count) =>
            count === 1 ? new Error('Not now.') : undefined,
          );
          const paused = await app.registry.readUsageLimitedChats(true);
          expect(paused).toHaveLength(1);
          await expect(press(app, reason)).resolves.toMatchObject({
            resumedCount: 0,
            failedTargets: [target],
          });
          expect(await app.registry.readUsageLimitedChats(true)).toEqual(
            paused,
          );
          await expect(press(app, reason)).resolves.toMatchObject({
            resumedCount: 1,
          });
          expect(sends).toHaveLength(2);
          expect(new Set(idsOf(sends)).size).toBe(1);
          expect(await app.registry.readUsageLimitedChats(true)).toEqual([]);
        },
        { reason },
      );
    },
  );

  it.each(['stops', 'runs', 'queues', 'starts'] as const)(
    'a Resume after a tool’s sign-in sends nothing once core-daemon %s work in the chat',
    async (change) => {
      await onDaemon(
        async () => {
          const sends = await answerSends(() => undefined);
          await stoppedForSignIn('me@example.com');
          const hostChat = await import('../services/main-hosted-host-chat');
          const tail = await hostChat.readMainHostedChatTail(target);
          jest
            .spyOn(hostChat, 'readMainHostedChatTail')
            .mockImplementation(async () => {
              if (change === 'stops') {
                const { clearPendingAuthResume } =
                  await import('../lib/auth-failure-turn-stop');
                clearPendingAuthResume(target);
              } else if (change === 'queues') {
                const reads =
                  await import('../services/session-chat-scope-reads');
                jest.spyOn(reads, 'readSessionChatScope').mockResolvedValue({
                  tabsFile: {
                    version: 1,
                    tabs: [storedTab],
                    activeTabId: target.chatId,
                  },
                  daemon: {
                    runtimeByChatId: {
                      [target.chatId]: {
                        status: 'queued',
                        queuedMessageIds: ['waiting'],
                      },
                    },
                    queue: [],
                    turnByChatId: {},
                    staleChatIds: new Set(),
                    archivedChatIds: new Set(),
                  },
                });
              } else {
                const work = await import('../canopy-runtime/daemon-chat-work');
                jest.spyOn(work, 'readDaemonStartingTurns').mockResolvedValue({
                  runningChatIds: change === 'runs' ? [target.chatId] : [],
                  backgroundWorkChatIds: [],
                  launchingChatIds: change === 'starts' ? [target.chatId] : [],
                  anyChatLaunching: false,
                });
              }
              return tail;
            });
          await expect(signedInAgain()).resolves.toEqual([
            change === 'stops' ? 'requires-explicit-retry' : 'chat-busy',
          ]);
          expect(sends).toEqual([]);
        },
        { reason: 'auth_recovery' },
      );
    },
  );

  it('a Resume after a tool’s sign-in leaves out a message that was taken back unsent', async () => {
    await onDaemon(
      async () => {
        const sends = await answerSends(() => new Error('Not now.'));
        await stoppedForSignIn('me@example.com');
        await signedInAgain();
        const turns =
          await import('../canopy-runtime/daemon-chat-provider-event-route');
        jest
          .spyOn(turns, 'isMainHostedPromptWithdrawn')
          .mockImplementation(
            ({ userMessageId }) => userMessageId === idsOf(sends)[0],
          );
        await signedInAgain();
        expect(sends).toHaveLength(2);
        expect(new Set(idsOf(sends)).size).toBe(2);
      },
      { reason: 'auth_recovery' },
    );
  });

  it.each(['app_shutdown', 'provider_sign_in', 'auth_recovery'] as const)(
    'a Resume after %s whose tools went off as it started goes again by itself, once',
    async (reason) => {
      await onDaemon(
        async (app) => {
          const { CanopyOperationError } = await import('@canopy/core-runtime');
          const sends = await answerSends((count) =>
            count === 1
              ? new CanopyOperationError({
                  kind: 'failed_precondition',
                  code: 'core.chat.turn.launch.refused',
                  details: { reason: 'harness_unavailable' },
                  retry: { kind: 'never' },
                  message:
                    "This chat's tools were turned off as it started. Resume it again.",
                })
              : undefined,
          );
          if (reason === 'auth_recovery')
            await stoppedForSignIn('me@example.com');
          await press(app, reason);
          expect(sends).toHaveLength(2);
          expect(new Set(idsOf(sends)).size).toBe(2);
          expect(sends.map((send) => send.deferredToolsAllowed)).toEqual([
            true,
            false,
          ]);
        },
        { reason, released: chatPaying({ deferredToolsAllowed: true }) },
      );
    },
  );

  it('does not repeat a Resume on an unconfirmed error with the same text', async () => {
    await onDaemon(
      async (app) => {
        const sends = await answerSends(
          () =>
            new Error(
              "This chat's tools were turned off as it started. Resume it again.",
            ),
        );
        await press(app, 'app_shutdown');
        expect(sends).toHaveLength(1);
        expect(await app.registry.readUsageLimitedChats(true)).toHaveLength(1);
      },
      { reason: 'app_shutdown' },
    );
  });

  describe('of a turn that ran in Ask in a chat now set to Full access', () => {
    const PAYER = {
      preferences: { aiCreditsRoutingMode: 'off' as const },
      now: (): number => 0,
      asked: [],
    };
    const openChat = ({ repository }: Harness): Promise<unknown> =>
      repository.transact(
        SCOPE,
        [
          {
            type: 'tab.created',
            tab: {
              id: target.chatId,
              title: 'Running chat',
              createdAt: '2026-12-22T00:00:00.000Z',
              messages: [],
              providerType: 'claude',
              approvalMode: 'full-access',
            },
          },
        ],
        { source: 'automation' },
      );
    const chatOf = async ({
      repository,
    }: Harness): Promise<PersistedChatTab> => {
      const { tabsFile } = await repository.getState(SCOPE, {
        chatIds: [target.chatId],
      });
      const tab = tabsFile.tabs.find(({ id }) => id === target.chatId);
      if (!tab) throw new Error('Expected the chat');
      return tab;
    };
    const turnsOf = async ({
      repository,
    }: Harness): Promise<Record<string, unknown>[]> =>
      z
        .object({ records: z.array(z.record(z.string(), z.unknown())) })
        .parse(await repository.getTurnLaunchAttempts(SCOPE)).records;
    const bySchedule = async (daemon: Harness): Promise<void> => {
      await daemon.automation(
        scheduled('user-1', {
          chatId: target.chatId,
          providerType: 'claude',
          text: 'Question',
        }),
        { savedApprovalMode: 'ask' },
      );
      await boundTurn(daemon.binds, 'user-1');
      await daemon.restart();
    };
    const saveInterrupted = async (
      { repository }: Harness,
      sentBy: Partial<PersistedChatMessage>,
    ): Promise<void> => {
      await repository.transact(
        SCOPE,
        [
          {
            type: 'message.upserted',
            chatId: target.chatId,
            message: {
              id: 'user-1',
              role: 'user',
              timestamp: 1,
              blocks: [{ type: 'text', text: 'Question' }],
              ...sentBy,
            },
          },
          {
            type: 'tab.metadata_patched',
            tabId: target.chatId,
            patch: { interruptedTurns: { 'user-1': {} } },
          },
        ],
        { source: 'automation', chatIds: [target.chatId] },
      );
    };
    const byAgent = (daemon: Harness): Promise<void> =>
      saveInterrupted(daemon, {
        userMessageSource: 'agent',
        agentSent: {
          sender: {
            kind: 'project',
            projectType: 'code',
            projectId: 'other',
            taskId: 'task',
            chatId: 'sender',
          },
          chatTitle: 'Sender',
          projectLabel: 'Other',
        },
      });
    const byOutsideCaller = (daemon: Harness): Promise<void> =>
      saveInterrupted(daemon, {
        userMessageSource: 'human',
        scopedCaller: true,
      });

    it.each([
      ["a schedule's turn", 'a quit', bySchedule, 'app_shutdown'],
      ["a schedule's turn", 'a usage limit', bySchedule, undefined],
      [
        "a schedule's turn",
        'a failed provider sign-in',
        bySchedule,
        'provider_sign_in',
      ],
      ["an agent's message", 'a quit', byAgent, 'app_shutdown'],
    ] as const)(
      'goes on with %s after %s once, in Ask, and a second press sends nothing',
      async (_whose, _why, start, reason) => {
        await withHostSendHarness(
          async (daemon) => {
            await openChat(daemon);
            await start(daemon);
            const before = daemon.binds.length;
            await onDaemon(
              async (app) => {
                const pressed = await press(app, reason ?? 'app_shutdown');
                expect(mockRouteRefusals).toEqual([]);
                expect(pressed).toMatchObject({ resumedCount: 1 });
                expect(mockDaemonSends).toMatchObject(
                  ['full-access', 'ask'].map((mode) => ({
                    params: { launchIntent: { approval: { mode } } },
                  })),
                );
                const { messages } = await chatOf(daemon);
                const resumed = messages.filter(
                  ({ autoResume }) => autoResume !== undefined,
                );
                expect(resumed).toHaveLength(1);
                expect(
                  (await turnsOf(daemon)).filter(
                    ({ messageId }) => messageId === resumed[0]?.id,
                  ),
                ).toEqual([
                  expect.objectContaining({
                    intent: expect.objectContaining({
                      approval: expect.objectContaining({
                        mode: 'ask',
                      }) as unknown,
                    }) as unknown,
                  }),
                ]);
                expect(daemon.binds).toHaveLength(before + 1);
                expect(await app.registry.readUsageLimitedChats(true)).toEqual(
                  [],
                );
                await press(app, reason ?? 'app_shutdown').catch(
                  () => undefined,
                );
                expect(mockDaemonSends).toHaveLength(2);
                expect(daemon.binds).toHaveLength(before + 1);
              },
              { reason, daemon },
            );
          },
          {
            providerType: 'claude',
            ...(reason === 'provider_sign_in'
              ? { pausedOn: 'me@example.com' }
              : { payer: PAYER }),
          },
        );
      },
      60_000,
    );

    it.each([['an outside caller', byOutsideCaller]] as const)(
      'takes and runs a message typed after a refused Resume of a message from %s',
      async (_whose, start) => {
        await withHostSendHarness(
          async (daemon) => {
            await openChat(daemon);
            await start(daemon);
            const before = daemon.binds.length;
            await onDaemon(
              async (app) => {
                await expect(
                  press(app, 'app_shutdown').catch(() => ({
                    resumedCount: 0,
                  })),
                ).resolves.toMatchObject({ resumedCount: 0 });
                expect(mockDaemonSends.length).toBeGreaterThan(0);
                expect(daemon.binds).toHaveLength(before);
                expect(
                  (await chatOf(daemon)).messages.filter(
                    ({ role }) => role === 'user',
                  ),
                ).toHaveLength(1);
                await expect(
                  daemon.route(
                    typed('user-typed', undefined, {
                      chatId: target.chatId,
                      approvalMode: 'full-access',
                      text: 'New question',
                    }),
                    { caller: WINDOW_CALLER },
                  ),
                ).resolves.toEqual({ disposition: 'dispatched' });
                await boundTurn(daemon.binds, 'user-typed');
                expect(await turnsOf(daemon)).toContainEqual(
                  expect.objectContaining({
                    messageId: 'user-typed',
                    state: 'accepted',
                    intent: expect.objectContaining({
                      approval: expect.objectContaining({
                        mode: 'full-access',
                      }) as unknown,
                    }) as unknown,
                  }),
                );
              },
              { reason: 'app_shutdown', daemon },
            );
          },
          { providerType: 'claude', payer: PAYER },
        );
      },
      60_000,
    );
  });

  it('a Resume after a restart whose record changed since sends nothing', async () => {
    await onDaemon(
      async (app) => {
        const sends = await answerSends(() => undefined);
        restart = { ...restart, detectedAt: restart.detectedAt - 1 };
        await expect(press(app, 'bot_task_restart')).resolves.toMatchObject({
          resumedCount: 0,
          failedTargets: [target],
        });
        expect(sends).toEqual([]);
        expect(await app.registry.readUsageLimitedChats(true)).toHaveLength(1);
      },
      { reason: 'bot_task_restart' },
    );
  });

  it.each(['app_shutdown', 'provider_sign_in'] as const)(
    'a %s Resume pinned to an account proxy connection never goes without it',
    async (reason) => {
      await onDaemon(
        async (app) => {
          const sends = await answerSends(() => undefined);
          const { pinned } = await mainHostedResume({
            released: chatPaying(),
            send: () => Promise.reject(new Error('Not now.')),
          });
          await expect(press(app, reason)).resolves.toMatchObject({
            resumedCount: 0,
            failedTargets: [target],
          });
          expect(pinned.map(({ connectionId }) => connectionId)).toEqual([
            'proxy-1',
          ]);
          expect(sends).toEqual([]);
          expect(await app.registry.readUsageLimitedChats(true)).toEqual([
            expect.objectContaining({ accountProxyConnectionId: 'proxy-1' }),
          ]);
        },
        { reason, connectionId: 'proxy-1' },
      );
    },
  );

  it('goes to core-daemon as the app’s own resume, and a second Resume sends the same message', async () => {
    await onDaemon(
      async ({ resume }) => {
        for (let press = 0; press < 2; press += 1)
          await resume.handleResumeUsageLimitedChats(
            { targets: [target] },
            () => null,
          );
        expect(mockDaemonSends).toHaveLength(2);
        const [first, again] = mockDaemonSends.map(
          ({ params }) => params as Record<string, unknown>,
        );
        expect(mockDaemonSends[0]?.caller).toMatchObject({
          clientInstanceId: 'desktop-main:usage-resume',
        });
        expect(first).toMatchObject({
          chatId: target.chatId,
          hostSend: {
            feature: 'usage-resume',
            resumesInterruptedTurn: true,
            autoResume: {
              reason: 'usage_limit',
              resumesUserMessageId: 'user-1',
            },
          },
        });
        expect(first?.hostSend).not.toHaveProperty(
          'requiredAccountProxyConnectionId',
        );
        expect(again).toMatchObject({
          messageId: first?.messageId,
          commandId: first?.commandId,
        });
        expect(mockChat.sent).toEqual([]);
      },
      { released: chatPaying({ subscriptionBillingOverride: true }) },
    );
  });

  it.each([
    ['never set its tools', undefined, true],
    ['turned its tools off', false, false],
  ] as const)(
    'CAN-9909: states the tools of a chat that %s, whatever the resume says',
    async (_what, saved, stated) => {
      await onDaemon(
        async () => {
          const chat = await import('../services/chat-service');
          const own = await import('../canopy-runtime/own-usage-resume');
          await expect(
            chat.sendHostChatThroughDaemon(
              own.asOwnUsageResume({
                ...ownRequest(),
                ...(saved === false && { deferredToolsAllowed: true }),
              }),
              'usage-resume',
              'local',
            ),
          ).rejects.toThrow('No daemon in this golden.');
          expect(mockDaemonSends).toHaveLength(1);
          expect(mockDaemonSends[0]?.params).toMatchObject({
            launchIntent: { capabilities: { deferredToolsAllowed: stated } },
          });
        },
        {
          released: {
            ...storedRead,
            stored: {
              ...storedRead.stored,
              ...(saved === false && { deferredToolsAllowed: false }),
            },
            answered: [
              ...storedRead.answered,
              'deferredToolsAllowed',
              ...BILLING,
            ],
          },
        },
      );
    },
  );

  const signedInAs = async (accountEmail: string | null): Promise<void> => {
    const auth = await import('../auth/provider-auth-state');
    const status = {
      authenticated: accountEmail !== null,
      accountLabel: null,
      detail: null,
      accountEmail,
      accountKind: 'subscription' as const,
    };
    jest
      .spyOn(auth, 'getCachedClaudeAuthStatusObserved')
      .mockResolvedValue(status as never);
    jest
      .spyOn(auth, 'getCachedCodexAuthStatusObserved')
      .mockResolvedValue(status as never);
  };
  const ACCOUNT_UNKNOWN =
    "It isn't known which account this reply was paused on, or which one is signed in now, so it was not continued. Nothing was sent. Send a message in the chat to continue.";
  const OTHER_ACCOUNT =
    'This reply was paused on another account than the one signed in now, so it was not continued. Nothing was sent. Sign in to that account, or send a message in the chat to continue.';
  const PAYER_CHANGED =
    'What pays for this chat changed after this reply was paused, so it was not continued. Nothing was sent. Switch back to your own sign-in and the model you used, or send a message in the chat to continue.';

  describe.each(['authentication', 'provider_sign_in'] as const)(
    'CAN-9909: after a sign-in for %s',
    (reason) => {
      it.each<[string, string | undefined, string | null, string | undefined]>([
        ['the same account', 'Me@Example.com', 'me@example.com', undefined],
        ['another account', 'me@example.com', 'you@example.com', OTHER_ACCOUNT],
        ['no saved account', undefined, 'me@example.com', ACCOUNT_UNKNOWN],
        ['nobody signed in', 'me@example.com', null, ACCOUNT_UNKNOWN],
      ])(
        'a resume goes on only on the account it was paused on: %s',
        async (_what, paused, now, refusal) => {
          await onDaemon(async () => {
            await signedInAs(now);
            const chat = await import('../services/chat-service');
            const own = await import('../canopy-runtime/own-usage-resume');
            const request = ownRequest();
            if (request.autoResume) request.autoResume.reason = reason;
            await expect(
              chat.sendHostChatThroughDaemon(
                own.asOwnUsageResume(request, paused),
                'usage-resume',
                'local',
              ),
            ).rejects.toThrow(refusal ?? 'No daemon in this golden.');
            expect(mockDaemonSends.map(({ params }) => params)).toMatchObject(
              refusal
                ? []
                : [{ hostSend: { expectedAccount: 'claude:me@example.com' } }],
            );
          });
        },
      );
    },
  );

  it('CAN-9909: a resume after a sign-in never moves the reply to AI Credits', async () => {
    await onDaemon(
      async () => {
        await signedInAs('me@example.com');
        const chat = await import('../services/chat-service');
        const own = await import('../canopy-runtime/own-usage-resume');
        const request = {
          ...ownRequest(),
          subscriptionBillingOverride: true,
        };
        if (request.autoResume) request.autoResume.reason = 'provider_sign_in';
        await expect(
          chat.sendHostChatThroughDaemon(
            own.asOwnUsageResume(request, 'me@example.com'),
            'usage-resume',
            'local',
          ),
        ).rejects.toThrow(WOULD_SPEND_CREDITS);
        expect(mockDaemonSends).toEqual([]);
      },
      { released: chatPaying({ aiCreditsRouting: CREDITS }) },
    );
  });

  const WOULD_USE_PROXY =
    'Your account proxy would pay for this reply now, so it was not continued. Nothing was sent. Send a message in the chat to continue.';
  const OTHER_PAYER =
    'This reply would not run on your own sign-in now, so it was not continued. Nothing was sent. Send a message in the chat to continue.';
  const UNREAD =
    "This chat's settings cannot be read here yet. Send it a message first.";

  it.each<
    [string, CoreChatTurnBillingSource | 'unread', boolean, string, string]
  >([
    ['the proxy', 'account_proxy', false, WOULD_USE_PROXY, WOULD_USE_PROXY],
    ['credits', 'ai_credits', false, WOULD_SPEND_CREDITS, ''],
    ['a gateway', 'model_gateway', false, OTHER_PAYER, ''],
    ['an own key', 'subscription', true, OTHER_PAYER, ''],
    ['nobody knows who', 'unread', false, UNREAD, UNREAD],
  ])(
    'CAN-9909: a reply that ran on the login is not sent once %s would pay',
    async (_who, payer, ownKey, named, limited) => {
      await onDaemon(
        async () => {
          await signedInAs('me@example.com');
          const chat = await import('../services/chat-service');
          const own = await import('../canopy-runtime/own-usage-resume');
          const send = (request: ChatSendMessageRequest): Promise<unknown> =>
            chat.sendHostChatThroughDaemon(request, 'usage-resume', 'local');
          const retry = own.ownRetryForDaemon(
            own.asOwnRetry(
              { ...ownRequest(), autoResume: undefined },
              'me@example.com',
            ),
          );
          if (!retry) throw new Error('The retry was not marked.');
          const signIn = ownRequest();
          if (signIn.autoResume) signIn.autoResume.reason = 'authentication';
          await expect(send(retry)).rejects.toThrow(named);
          await expect(
            send(own.asOwnUsageResume(signIn, 'me@example.com')),
          ).rejects.toThrow(named);
          expect(mockDaemonSends).toEqual([]);
          await expect(
            send(own.asOwnUsageResume(ownRequest())),
          ).rejects.toThrow(limited || 'No daemon in this golden.');
          expect(mockDaemonSends).toHaveLength(limited ? 0 : 1);
        },
        { payer, ownKey },
      );
    },
  );

  it('CAN-9909: a resume after a restart does not ask who pays, because nobody saved who paid', async () => {
    await onDaemon(
      async () => {
        const chat = await import('../services/chat-service');
        const own = await import('../canopy-runtime/own-usage-resume');
        const request = ownRequest();
        if (request.autoResume) request.autoResume.reason = 'app_shutdown';
        await expect(
          chat.sendHostChatThroughDaemon(
            own.asOwnUsageResume(request),
            'usage-resume',
            'local',
          ),
        ).rejects.toThrow('No daemon in this golden.');
        expect(mockDaemonSends).toHaveLength(1);
      },
      { payer: 'account_proxy' },
    );
  });

  it('CAN-9909: keeps a reply paused after a sign-in to another account, and says why', async () => {
    await onDaemon(
      async ({ resume, registry }) => {
        await signedInAs('you@example.com');
        await expect(
          resume.handleResumeUsageLimitedChats(
            { targets: [target] },
            () => null,
          ),
        ).resolves.toEqual({
          resumedCount: 0,
          failedTargets: [target],
          heldTargets: [target],
          refusalReason: OTHER_ACCOUNT,
          explanation: OTHER_ACCOUNT,
        });
        expect(mockDaemonSends).toEqual([]);
        expect(await registry.readUsageLimitedChats(true)).toEqual([
          expect.objectContaining({
            chatId: target.chatId,
            resumeReason: 'authentication',
            usageResumeAccountEmail: 'me@example.com',
          }),
        ]);
      },
      { pausedOn: 'me@example.com' },
    );
  });

  it.each([
    [
      'core-daemon finds another account when it takes the turn',
      {
        kind: 'failed_precondition' as const,
        code: 'core.chat.turn.launch.refused' as const,
        message: OTHER_ACCOUNT,
        details: { reason: 'native_auth' },
      },
      OTHER_ACCOUNT,
    ],
    [
      'core-daemon finds that something else would pay',
      {
        kind: 'failed_precondition' as const,
        code: 'core.chat.turn.launch.refused' as const,
        message: PAYER_CHANGED,
        details: { reason: 'native_auth' },
      },
      PAYER_CHANGED,
    ],
    [
      'an older core-daemon cannot check the account',
      { kind: 'invalid_argument' as const, message: 'Unrecognized key.' },
      "The background service is older than the app, so it can't check which account this reply would run on. Nothing was sent. Restart the app, then resume again.",
    ],
  ])(
    'CAN-9909: keeps the reply paused and says why when %s',
    async (_when, refusal, explanation) => {
      await onDaemon(
        async ({ resume, registry }) => {
          await signedInAs('me@example.com');
          const { CanopyOperationError } =
            await import('@canopy/core-runtime/runtime/errors');
          mockDaemonRefusal = new CanopyOperationError({
            ...refusal,
            retry: { kind: 'never' },
          });
          await expect(
            resume.handleResumeUsageLimitedChats(
              { targets: [target] },
              () => null,
            ),
          ).resolves.toMatchObject({
            resumedCount: 0,
            failedTargets: [target],
            explanation,
          });
          expect(mockDaemonSends).toHaveLength(1);
          expect(await registry.readUsageLimitedChats(true)).toEqual([
            expect.objectContaining({
              chatId: target.chatId,
              usageResumeAccountEmail: 'me@example.com',
            }),
          ]);
        },
        { pausedOn: 'me@example.com' },
      );
    },
  );

  it('CAN-9909: a reply paused for a sign-in keeps the account it ran on, and nothing else of it', async () => {
    const { withPausedAccount } =
      await import('../lib/usage-limited-chats-recording');
    const paused = {
      ...target,
      provider: 'codex' as const,
      detectedAt: 1,
      resumeReason: 'provider_sign_in' as const,
      workspaceName: '',
      chatTitle: '',
    };
    expect(withPausedAccount(paused, () => 'me@example.com')).toEqual({
      ...paused,
      usageResumeAccountEmail: 'me@example.com',
    });
    expect(withPausedAccount(paused, () => undefined)).toEqual(paused);
    const quit = { ...paused, resumeReason: 'app_shutdown' as const };
    expect(withPausedAccount(quit, () => 'me@example.com')).toEqual(quit);
  });

  describe('CAN-9909: an automatic retry of a turn the app ran', () => {
    const retried = async (
      failedOn: string | undefined,
      wanted = true,
    ): Promise<unknown> => {
      const chat = await import('../services/chat-service');
      const own = await import('../canopy-runtime/own-usage-resume');
      const retries = await import('../canopy-runtime/main-hosted-retries');
      const request = own.asOwnRetry(
        {
          ...target,
          userMessageId: 'retry-1',
          text: 'Fix the build',
          providerType: 'claude',
          initiationSource: 'automation',
          botModeOrigins: [],
        },
        failedOn,
      );
      const sent = own.ownRetryForDaemon(request);
      if (!sent) return 'stays in the app';
      return retries
        .withRetrySend(
          sent,
          () => wanted,
          () =>
            chat
              .sendHostChatThroughDaemon(sent, 'usage-resume', 'local')
              .then(() => undefined),
        )
        .then(
          () => 'sent',
          (error: Error) => error.message,
        );
    };

    it('names its account and its starter, and is not marked as a resume', async () => {
      await onDaemon(async () => {
        await signedInAs('Me@example.com');
        await expect(retried('me@example.com')).resolves.toBe(
          'No daemon in this golden.',
        );
        expect(mockDaemonSends).toHaveLength(1);
        const [params] = mockDaemonSends.map(
          (sent) => sent.params as Record<string, unknown>,
        );
        expect(params?.hostSend).toEqual({
          feature: 'usage-resume',
          initiationSource: 'automation',
          resumesInterruptedTurn: true,
          expectedAccount: 'claude:me@example.com',
          botModeOrigins: [],
        });
      });
    });

    it.each<[string, string | undefined, string | null, boolean, string]>([
      [
        'another account is signed in',
        'me@example.com',
        'you@example.com',
        true,
        'Your account or organization changed.',
      ],
      [
        'nobody is signed in',
        'me@example.com',
        null,
        true,
        "It isn't known which account is signed in now.",
      ],
      [
        'nobody knows which account it ran on',
        undefined,
        'me@example.com',
        true,
        'stays in the app',
      ],
      [
        'it was cancelled while it was prepared',
        'me@example.com',
        'me@example.com',
        false,
        'The chat moved on before the automatic retry was sent.',
      ],
    ])(
      'sends nothing when %s',
      async (_when, failedOn, now, wanted, outcome) => {
        await onDaemon(async () => {
          await signedInAs(now);
          await expect(retried(failedOn, wanted)).resolves.toBe(outcome);
          expect(mockDaemonSends).toEqual([]);
        });
      },
    );
  });

  it('keeps the paused reply when core-daemon refuses it', async () => {
    await onDaemon(async ({ resume, registry }) => {
      const { CanopyOperationError } =
        await import('@canopy/core-runtime/runtime/errors');
      mockDaemonRefusal = new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.chat.turn.launch.refused',
        message: 'The turn did not start.',
        details: { reason: 'billing_usage_limit' },
        retry: { kind: 'never' },
      });
      await expect(
        resume.handleResumeUsageLimitedChats({ targets: [target] }, () => null),
      ).resolves.toMatchObject({ resumedCount: 0, failedTargets: [target] });
      expect(mockDaemonSends).toHaveLength(1);
      expect(await registry.readUsageLimitedChats(true)).toEqual([
        expect.objectContaining({
          chatId: target.chatId,
          resumeReason: 'usage_limit',
        }),
      ]);
    });
  });

  it('goes again once, as the same message, in the only mode core-daemon allows it (CAN-9908)', async () => {
    await onDaemon(async () => {
      const chat = await import('../services/chat-service');
      const own = await import('../canopy-runtime/own-usage-resume');
      const { CanopyOperationError } =
        await import('@canopy/core-runtime/runtime/errors');
      mockDaemonRefusal = new CanopyOperationError({
        kind: 'conflict',
        code: 'core.chat.turn.launch.refused',
        message: "The chat's approval mode is stricter than this claim's.",
        details: { reason: 'approval_widened', approvalMode: 'ask' },
        retry: { kind: 'never' },
      });
      await expect(
        chat.sendHostChatThroughDaemon(
          own.asOwnUsageResume({
            ...ownRequest(),
            approvalMode: 'full-access',
          }),
          'usage-resume',
          'local',
        ),
      ).rejects.toMatchObject({
        payload: { details: { reason: 'approval_widened' } },
      });
      expect(mockDaemonSends.map(({ params }) => params)).toEqual(
        ['full-access', 'ask'].map(
          (mode) =>
            expect.objectContaining({
              messageId: 'resume-1',
              launchIntent: expect.objectContaining({
                approval: expect.objectContaining({ mode }) as unknown,
              }) as unknown,
            }) as unknown,
        ),
      );
    });
  });

  it('CAN-9909: a Resume after a restart goes to core-daemon, and a refused one stays paused under the same message', async () => {
    await onDaemon(
      async ({ resume, registry }) => {
        const paused = await registry.readUsageLimitedChats(true);
        expect(paused).toHaveLength(1);
        for (let press = 0; press < 2; press += 1)
          await expect(
            resume.handleResumeUsageLimitedChats(
              { targets: [target] },
              () => null,
            ),
          ).resolves.toMatchObject({
            resumedCount: 0,
            failedTargets: [target],
          });
        expect(mockDaemonSends).toHaveLength(2);
        const [first, again] = mockDaemonSends.map(
          ({ params }) => params as Record<string, unknown>,
        );
        expect(first).toMatchObject({
          chatId: target.chatId,
          hostSend: {
            feature: 'usage-resume',
            resumesInterruptedTurn: true,
            autoResume: {
              reason: 'app_shutdown',
              resumesUserMessageId: 'user-1',
            },
          },
        });
        expect(first?.hostSend).not.toHaveProperty('expectedAccount');
        expect(again).toMatchObject({
          messageId: first?.messageId,
          commandId: first?.commandId,
        });
        expect(mockChat.sent).toEqual([]);
        expect(await registry.readUsageLimitedChats(true)).toEqual(paused);
      },
      { reason: 'app_shutdown' },
    );
  });

  it('CAN-9909: a Resume after a restart never moves the reply to AI Credits', async () => {
    await onDaemon(
      async () => {
        const chat = await import('../services/chat-service');
        const own = await import('../canopy-runtime/own-usage-resume');
        const request = { ...ownRequest(), subscriptionBillingOverride: true };
        if (request.autoResume) request.autoResume.reason = 'app_shutdown';
        await expect(
          chat.sendHostChatThroughDaemon(
            own.asOwnUsageResume(request),
            'usage-resume',
            'local',
          ),
        ).rejects.toThrow(WOULD_SPEND_CREDITS);
        expect(mockDaemonSends).toEqual([]);
      },
      { released: chatPaying({ aiCreditsRouting: CREDITS }) },
    );
  });

  describe("CAN-9909: a Resume after a tool's sign-in", () => {
    afterEach(() => {
      mockHostedSend = undefined;
    });
    const answering = (
      answer: (sends: number) => Error | undefined,
    ): string[] => {
      const ids: string[] = [];
      mockHostedSend = (request): Promise<void> => {
        ids.push(request.userMessageId);
        const refusal = answer(ids.length);
        return refusal ? Promise.reject(refusal) : Promise.resolve();
      };
      return ids;
    };

    it('keeps one message until that one is known never to have run, and waits for the next sign-in after a refusal', async () => {
      await onDaemon(
        async () => {
          const { replayNotSent } =
            await import('../canopy-runtime/daemon-chat-send-launch');
          const answers = [
            new Error('Not now.'),
            replayNotSent('unknown'),
            replayNotSent('never_ran'),
            undefined,
          ];
          const ids = answering((count) => answers[count - 1]);
          await stoppedForSignIn();
          await expect(signedInAgain()).resolves.toEqual(['dispatch-failed']);
          await expect(signedInAgain()).resolves.toEqual(['dispatch-failed']);
          await expect(signedInAgain()).resolves.toEqual(['resumed']);
          await expect(signedInAgain()).resolves.toEqual([]);
          expect(ids).toHaveLength(4);
          const [first, again, third, next] = ids;
          expect([again, third]).toEqual([first, first]);
          expect(next).not.toBe(first);
        },
        { reason: 'app_shutdown' },
      );
    });

    it('gives way to a newer message, also behind its own earlier try', async () => {
      await onDaemon(
        async () => {
          const ids = answering(() => new Error('Not now.'));
          await stoppedForSignIn();
          await signedInAgain();
          const hostChat = await import('../services/main-hosted-host-chat');
          const [first] = await hostChat.readMainHostedChatTail(target);
          if (!first) throw new Error('No message to continue.');
          const own = {
            ...first,
            id: ids[0] ?? '',
            timestamp: Date.now() + 1,
          };
          const tail = jest
            .spyOn(hostChat, 'readMainHostedChatTail')
            .mockResolvedValue([first, own, { ...own, id: 'newer' }]);
          await expect(signedInAgain()).resolves.toEqual(['dispatch-failed']);
          expect(ids).toHaveLength(1);
          tail.mockResolvedValue([first, own]);
          await signedInAgain();
          expect(ids).toEqual([ids[0], ids[0]]);
        },
        { reason: 'app_shutdown' },
      );
    });

    it('leaves going on to the person when nobody knows which login the stopped reply ran on', async () => {
      await onDaemon(
        async () => {
          const ids = answering(() => undefined);
          await stoppedForSignIn(undefined, true);
          await expect(signedInAgain()).resolves.toEqual([
            'requires-explicit-retry',
          ]);
          expect(ids).toEqual([]);
        },
        { reason: 'app_shutdown' },
      );
    });

    it('never goes on with another login than the one the stopped reply ran on, and goes on once that one is back', async () => {
      await onDaemon(
        async () => {
          const ids = answering(() => undefined);
          const auth = await import('../auth/provider-auth-state');
          const loggedIn = jest.spyOn(auth, 'peekProviderAccountIdentity');
          const logIn = (accountEmail: string): unknown =>
            loggedIn.mockReturnValue({
              providerAccountKey: `claude:${accountEmail}`,
              accountEmail,
              planType: null,
            });
          await stoppedForSignIn('me@example.com');
          logIn('you@example.com');
          await expect(signedInAgain()).resolves.toEqual(['dispatch-failed']);
          expect(ids).toEqual([]);
          logIn('me@example.com');
          await expect(signedInAgain()).resolves.toEqual(['resumed']);
          await expect(signedInAgain()).resolves.toEqual([]);
          expect(ids).toHaveLength(1);
        },
        { reason: 'app_shutdown' },
      );
    });

    it.each([
      ['another server', 'other', 'config'],
      ['another account of the same server', 'server', 'other'],
    ])(
      'stays paused after a sign-in to %s',
      async (_name, serverId, configId) => {
        await onDaemon(
          async () => {
            const ids = answering(() => undefined);
            await stoppedForSignIn();
            const { resumeChatsAfterMcpOAuthSuccess } =
              await import('../lib/auth-failure-resume');
            await expect(
              resumeChatsAfterMcpOAuthSuccess({
                serverId,
                configId,
                getWindow: () => null,
              }),
            ).resolves.toEqual([]);
            expect(ids).toEqual([]);
            await expect(signedInAgain()).resolves.toEqual(['resumed']);
          },
          { reason: 'app_shutdown' },
        );
      },
    );

    it('sends nothing once the chat was stopped again', async () => {
      await onDaemon(
        async () => {
          const ids = answering(() => new Error('Not now.'));
          await stoppedForSignIn();
          await signedInAgain();
          const { clearPendingAuthResume } =
            await import('../lib/auth-failure-turn-stop');
          clearPendingAuthResume(target);
          await expect(signedInAgain()).resolves.toEqual([]);
          expect(ids).toHaveLength(1);
        },
        { reason: 'app_shutdown' },
      );
    });
  });

  it.each([
    ['a copy of the request', 'host_send_unwired'],
    ['another feature', 'host_send_unwired'],
    ['a paired device', 'remote_host_send_unwired'],
    ['a request that came from a device', 'host_send_unwired'],
    ['another reason', 'host_send_unwired'],
  ] as const)(
    'gives no trust to %s, even beside the app’s own resume',
    async (sender, reason) => {
      await onDaemon(async () => {
        const chat = await import('../services/chat-service');
        const own = await import('../canopy-runtime/own-usage-resume');
        const request = ownRequest();
        if (sender === 'a request that came from a device')
          request.remoteInput = true;
        if (sender === 'another reason' && request.autoResume)
          request.autoResume.reason = 'auth_recovery';
        const marked = own.asOwnUsageResume(request);
        await expect(
          chat.sendHostChatThroughDaemon(
            sender === 'a copy of the request' ? { ...marked } : marked,
            sender === 'another feature' ? 'watcher-delivery' : 'usage-resume',
            sender === 'a paired device' ? 'remote' : 'local',
          ),
        ).rejects.toMatchObject(refusedFor(reason));
        expect(mockDaemonSends).toEqual([]);
      });
    },
  );

  it.each([
    [
      'credits the chat chose after its reply ran on the subscription',
      chatPaying({ aiCreditsRouting: CREDITS }),
      WOULD_SPEND_CREDITS,
    ],
    [
      'a billing choice that cannot be read',
      { ...storedRead, unreadable: BILLING },
      "This chat's settings cannot be read here yet. Send it a message first.",
    ],
    [
      'credits whose time is over',
      chatPaying({
        aiCreditsRouting: { ...CREDITS, scope: 'session', resetsAt: 10 },
      }),
      undefined,
    ],
  ] as const)(
    'never moves the reply to AI Credits by itself: %s',
    async (_name, released, refusal) => {
      await onDaemon(
        async () => {
          const chat = await import('../services/chat-service');
          const own = await import('../canopy-runtime/own-usage-resume');
          const request = {
            ...ownRequest(),
            subscriptionBillingOverride: true,
          };
          await expect(
            chat.sendHostChatThroughDaemon(
              own.asOwnUsageResume(request),
              'usage-resume',
              'local',
            ),
          ).rejects.toThrow(refusal ?? 'No daemon in this golden.');
          expect(mockDaemonSends).toHaveLength(refusal ? 0 : 1);
        },
        { released },
      );
    },
  );
});

async function refusedAtClaim(
  request: ChatSendMessageRequest,
  attemptStop: 'stopped' | 'not_found',
): Promise<never> {
  const route =
    await import('../canopy-runtime/daemon-chat-provider-event-route');
  const { CanopyClientError: PeerError } = await import('@canopy/core-client');
  const receipt = { attemptRef: 'attempt-1', admissionGeneration: 1 };
  const instruction = jest.fn(
    (name: string, params: Record<string, unknown>): Promise<unknown> => {
      if (name === 'core.chat.message.send')
        return Promise.resolve({
          commandId: params.commandId,
          messageId: params.messageId,
          revision: 1,
          outcome: 'applied',
          launchReceipt: receipt,
        });
      if (name === 'core.chat.turn.launch')
        return Promise.reject(
          new PeerError({
            kind: 'conflict',
            code: 'core.chat.turn.launch.refused',
            message: 'The chat turn launch was refused.',
            details: { reason: 'not_first' },
            retry: { kind: 'never' },
          }),
        );
      if (name === 'core.chat.turn.cancel')
        return Promise.resolve({ attemptStop });
      return Promise.resolve({ outcome: 'applied' });
    },
  );
  const turn = route.openMainHostedTurn(
    {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId: request.chatId,
      userMessageId: request.userMessageId,
    },
    {
      instruction,
      connect: (signal: AbortSignal) => {
        signal.throwIfAborted();
        return Promise.resolve({ instruction });
      },
      intent: () =>
        Promise.resolve({
          cwdRootId: 'root',
          model: {
            selectedModelId: request.model ?? null,
            thinkingLevel: null,
            speed: null,
            contextWindow: null,
          },
          approval: { mode: 'ask' as const, policyRevision: 1 },
        }),
    } as unknown as Parameters<typeof route.openMainHostedTurn>[1],
  );
  await turn.open(request, false, 'usage-resume');
  const refusal: unknown = await turn.claim().then(
    () => new Error('The claim was not refused.'),
    (error: unknown) => error,
  );
  await route.closeMainHostedTurn(turn, 'withdrawn');
  throw refusal;
}

it('CAN-9909 an earlier failed Resume cannot hide a newer root turn', async () => {
  const recorded = await openAfterEarlierQuit();
  await inProcess(async ({ resume, registry }) => {
    await pinTo(registry, recorded, 'proxy-1');
    const { pinned } = await mainHostedResume();
    const host = await import('../services/main-hosted-host-chat');
    jest.mocked(host.readMainHostedChatTail).mockResolvedValue(
      ['user-1', 'resume-original', 'later'].map<PersistedChatMessage>(
        (id, index) => ({
          id,
          role: 'user',
          userMessageSource: 'human',
          timestamp: index + 1,
          blocks: [{ type: 'text', text: 'Question' }],
        }),
      ),
    );
    const result = await resume.handleResumeUsageLimitedChats(
      { targets: [target] },
      () => null,
      'resume-original',
    );
    expect(result.resumedCount).toBe(0);
    expect(pinned).toEqual([]);
  });
});

it.each([
  ['restart', true],
  ['same process', true],
  ['lost end', true],
  ['late Stop', false],
  ['unclaimed Stop', false],
  ['automatic withdrawal', true],
  ['early Stop', false],
  ['lost proof', true],
  ['earlier failed end', false],
  ['Stop', false],
  ['older daemon', false],
] as const)(
  'CAN-9909 I3 pinned Resume after two lost launch replies and %s',
  async (scenario, retries) => {
    const first = 'resume-original';
    const next = '1f0b50e7-0b65-5414-b8d8-ad15d444b6bf';
    const events: string[] = [];
    const starts: string[] = [];
    let ended = false;
    let proof = false;
    let stop: Promise<boolean> | undefined;
    const sameProcess = [
      'same process',
      'lost proof',
      'lost end',
      'early Stop',
      'late Stop',
    ].includes(scenario);
    const recorded = await (sameProcess
      ? openAfterEarlierQuit()
      : quitWithRunningTurn());
    const early =
      scenario === 'Stop' ||
      scenario === 'early Stop' ||
      scenario === 'unclaimed Stop';
    const unclaimed =
      scenario === 'unclaimed Stop' || scenario === 'automatic withdrawal';

    async function send(request: ChatSendMessageRequest): Promise<void> {
      const route =
        await import('../canopy-runtime/daemon-chat-provider-event-route');
      const { REPLAY_PROBE_ROOT_ID } =
        await import('../canopy-runtime/daemon-chat-send-launch');
      const { CanopyClientError: PeerError } =
        await import('@canopy/core-client');
      const { CanopyOutcomeUnknownError } =
        await import('@canopy/core-client/outcome');
      const { stopMainHostedSend } = await import('../services/chat-service');
      const id = request.userMessageId;
      const press = (): Promise<boolean> =>
        stopMainHostedSend(target, id, false, { withdrawWaiting: true });
      const receipt = { attemptRef: 'attempt-' + id, admissionGeneration: 1 };
      const run = {
        ...receipt,
        disposition: 'main_hosted',
        turnRunId: 'run-' + id,
        durableRevision: 2,
      };
      let claims = 0;
      const instruction = (
        name: string,
        params: Record<string, unknown>,
      ): Promise<unknown> => {
        if (name === 'core.chat.message.send') {
          expect(params.mainHosted).toBe(true);
          const replay = id === first && ended;
          events.push(replay ? 'replay' : 'send:' + id);
          return Promise.resolve({
            commandId: params.commandId,
            messageId: id,
            revision: 1,
            outcome: replay ? 'already_applied' : 'applied',
            ...(!replay && { queued: false }),
            launchReceipt: receipt,
          });
        }
        if (name === 'core.chat.turn.cancel') {
          if (ended && (scenario === 'late Stop' || early)) {
            expect(params.attempt).toMatchObject({
              ...receipt,
              turnRunId: run.turnRunId,
              stopRequestId: 'chat-stop:' + receipt.attemptRef,
            });
            expect(params.attempt).not.toHaveProperty('unlessQueued');
            events.push('veto');
            proof = false;
            return Promise.resolve({ attemptStop: 'stopped' });
          }
          expect(params.attempt).toMatchObject({
            ...receipt,
            ...(!early && { unlessQueued: true }),
          });
          if (early) expect(params.attempt).not.toHaveProperty('unlessQueued');
          if (unclaimed) {
            expect(params.attempt).toMatchObject({
              stopRequestId:
                (early ? 'chat-stop:' : 'chat-withdraw:') + receipt.attemptRef,
            });
            events.push('withdraw');
            ended = true;
            return Promise.resolve({ attemptStop: 'stopped' });
          }
          events.push('not_found');
          return Promise.resolve({ attemptStop: 'not_found' });
        }
        if (name === 'core.chat.turn.launch') {
          expect(params.receipt).toEqual(receipt);
          if (id !== first) {
            events.push('launch:' + id);
            return Promise.resolve(run);
          }
          if (ended) {
            expect(params.intent).toMatchObject({
              cwdRootId: REPLAY_PROBE_ROOT_ID,
            });
            if (scenario === 'lost proof' && !events.includes('lost proof')) {
              events.push('lost proof');
              return Promise.reject(new CanopyOutcomeUnknownError());
            }
            events.push('probe');
            if (scenario === 'earlier failed end' || scenario === 'Stop')
              return Promise.resolve({ ...run, disposition: 'accepted' });
            if (unclaimed)
              return Promise.reject(
                new PeerError({
                  kind: 'failed_precondition',
                  code: 'core.chat.turn.launch.refused',
                  message: 'The chat turn launch was refused.',
                  details: {
                    reason: 'stopped_before_handoff',
                    claimState: 'stopped',
                    ...(early
                      ? { cancelledByUser: true }
                      : { automaticWithdrawal: true }),
                  },
                  retry: { kind: 'never' },
                }),
              );
            return Promise.reject(
              new PeerError({
                kind: 'conflict',
                code: 'core.chat.turn.launch.refused',
                message: 'Changed intent',
                details: {
                  reason: 'intent_changed',
                  claimState: 'ended',
                  ...(proof && { promptNotHandedOver: true }),
                },
                retry: { kind: 'never' },
              }),
            );
          }
          if (++claims <= 2) {
            events.push('lost');
            if (early && claims === 2) stop = press();
            return Promise.reject(new CanopyOutcomeUnknownError());
          }
          events.push('recovered');
          return Promise.resolve(run);
        }
        if (name !== 'core.chat.turn.endInProcess') throw new Error(name);
        if (id === first) {
          expect(params).toMatchObject({
            turnRunId: run.turnRunId,
            outcome: early ? 'cancelled' : 'failed',
            promptNotHandedOver: true,
          });
          if (scenario === 'lost end' && ended) {
            events.push('repeat end');
            expect(params._meta).toEqual({
              idempotencyKey:
                'chat-turn:' +
                target.chatId +
                ':' +
                first +
                ':withdraw:' +
                run.turnRunId,
            });
            return Promise.resolve({ disposition: 'already_settled' });
          }
          events.push('end');
          ended = true;
          proof =
            scenario !== 'older daemon' &&
            scenario !== 'earlier failed end' &&
            params.outcome === 'failed' &&
            params.promptNotHandedOver === true;
          if (scenario === 'late Stop') stop = press();
          if (scenario === 'lost end')
            return Promise.reject(new CanopyOutcomeUnknownError());
        }
        return Promise.resolve({ disposition: 'ended' });
      };
      const turn = route.openMainHostedTurn(request, {
        takesPromptNotHandedOver: true,
        connect: () => Promise.resolve({ instruction }),
        intent: () =>
          Promise.resolve({
            cwdRootId: 'root',
            model: {
              selectedModelId: null,
              thinkingLevel: null,
              speed: null,
              contextWindow: null,
            },
            approval: { mode: 'ask', policyRevision: 1 },
          }),
      });
      try {
        if ((await turn.open(request, false, 'usage-resume')).alreadyAccepted)
          return;
        await turn.claim();
        turn.notePromptSent();
        starts.push(id);
      } finally {
        if (turn.promptStored)
          await route.closeMainHostedTurn(
            turn,
            turn.isClaimed ? 'completed' : 'failed',
          );
        else route.forgetMainHostedTurn(turn);
      }
    }

    if (!sameProcess) {
      await inProcess(async ({ registry, resume }) => {
        await pinTo(registry, recorded, 'proxy-1');
        const { withPinnedUsageResumeSend } =
          await import('../canopy-runtime/daemon-host-chat-send');
        const { pinned } = await mainHostedResume({
          send: () =>
            Promise.reject(new Error('Capture request before dispatch')),
        });
        await resume.handleResumeUsageLimitedChats(
          { targets: [target] },
          () => null,
          first,
        );
        const request = pinned[0]?.request;
        if (!request) throw new Error('Expected the pinned request');
        await expect(
          withPinnedUsageResumeSend(request, () => send(request)),
        ).rejects.toThrow();
        expect(ended).toBe(true);
        const route =
          await import('../canopy-runtime/daemon-chat-provider-event-route');
        expect(route.isMainHostedPromptWithdrawn(request)).toBe(retries);
      });
    }
    await inProcess(async ({ registry, resume }) => {
      if (sameProcess) await pinTo(registry, recorded, 'proxy-1');
      const { pinned } = await mainHostedResume({
        send: async (request) => {
          if (
            scenario === 'lost proof' &&
            ended &&
            request.userMessageId === first
          ) {
            const session =
              await import('../canopy-runtime/daemon-chat-session');
            const read = jest
              .spyOn(session, 'daemonChatRouteSession')
              .mockImplementation(
                jest.fn().mockResolvedValue({
                  query: () => Promise.resolve({ snapshots: [] }),
                }),
              );
            try {
              const { checkMainHostedSend } =
                await import('../services/main-hosted-send-checks');
              await checkMainHostedSend(request);
            } finally {
              read.mockRestore();
            }
          }
          await send(request);
        },
      });
      if (scenario === 'lost proof') {
        await resume.handleResumeUsageLimitedChats(
          { targets: [target] },
          () => null,
          first,
        );
        expect(starts).toEqual([]);
        expect(pinned.map(({ userMessageId }) => userMessageId)).toEqual([
          first,
        ]);
      }
      const result = await resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
        first,
      );
      if (retries)
        expect(result).toEqual({ resumedCount: 1, failedTargets: [] });
      else {
        expect(result.resumedCount).toBe(0);
        expect(result.failedTargets).toEqual([target]);
      }
      if (early || scenario === 'late Stop')
        await expect(stop).resolves.toBe(true);
      expect(
        pinned.map(({ userMessageId, connectionId }) => [
          userMessageId,
          connectionId,
        ]),
      ).toEqual(
        (scenario === 'lost proof'
          ? [first, first, next]
          : retries
            ? [first, next]
            : [first]
        ).map((id) => [id, 'proxy-1']),
      );
    });
    expect(events).toEqual([
      'send:' + first,
      'lost',
      'lost',
      ...(unclaimed ? ['withdraw'] : ['not_found', 'recovered', 'end']),
      ...(scenario === 'lost end' ? ['repeat end'] : []),
      ...(scenario === 'lost proof'
        ? ['lost proof']
        : early || unclaimed
          ? []
          : ['probe']),
      ...(scenario === 'late Stop' || (early && !unclaimed) ? ['veto'] : []),
      ...(scenario === 'lost proof'
        ? ['probe']
        : sameProcess
          ? []
          : ['replay', 'probe']),
      ...(retries ? ['send:' + next, 'launch:' + next] : []),
    ]);
    expect(starts).toEqual(retries ? [next] : []);
  },
);

it('CAN-9909 row 221 a pinned Resume whose withdrawal the daemon answered stopped goes again under its next id, once', async () => {
  const recorded = await openAfterEarlierQuit();

  await inProcess(async ({ resume, registry }) => {
    await pinTo(registry, recorded, 'proxy-1');
    const { pinned } = await mainHostedResume({
      send: (request, call) =>
        call === 0 ? refusedAtClaim(request, 'stopped') : Promise.resolve(),
    });
    await expect(
      resume.handleResumeUsageLimitedChats({ targets: [target] }, () => null),
    ).resolves.toEqual({ resumedCount: 1, failedTargets: [] });
    expect(pinned).toHaveLength(2);
    expect(pinned[1]?.userMessageId).not.toBe(pinned[0]?.userMessageId);
    expect(pinned.map(({ connectionId }) => connectionId)).toEqual([
      'proxy-1',
      'proxy-1',
    ]);
  });
});

it('CAN-9909 row 221 a pinned Resume whose withdrawal is not proven stopped is never sent again', async () => {
  const recorded = await openAfterEarlierQuit();

  await inProcess(async ({ resume, registry }) => {
    await pinTo(registry, recorded, 'proxy-1');
    const { pinned } = await mainHostedResume({
      send: (request) => refusedAtClaim(request, 'not_found'),
    });
    await expect(
      resume.handleResumeUsageLimitedChats({ targets: [target] }, () => null),
    ).resolves.toMatchObject({ resumedCount: 0, failedTargets: [target] });
    await resume.handleResumeUsageLimitedChats(
      { targets: [target] },
      () => null,
    );
    expect(new Set(pinned.map(({ userMessageId }) => userMessageId)).size).toBe(
      1,
    );
    expect(await registry.readUsageLimitedChats(true)).toEqual([
      expect.objectContaining({ accountProxyConnectionId: 'proxy-1' }),
    ]);
  });
});

registerResumeBackgroundWorkSuite({
  quit: openAfterEarlierQuit,
  serve: serveMockChatFromDaemon,
  run: (use) => inProcess(({ resume, registry }) => use({ resume, registry })),
  target,
  sent: () => mockChat.sent.length,
});

registerResumeQueueOutageSuite();
registerResumeQueueChecksSuite();

registerResumeDaemonChatReadsSuite({
  dataRoot: () => root,
  run: async (use) => {
    mockMainChatsRefused = true;
    try {
      await inProcess(({ resume, registry, queue }) =>
        use({ resume, registry, queue }),
      );
    } finally {
      mockMainChatsRefused = false;
      mockHostedSend = undefined;
    }
  },
  sentCount: () => mockChat.sent.length + mockDaemonSends.length,
  answerSends: (answer) => {
    mockHostedSend = answer;
  },
});
registerMainSendHoldsSuite();
