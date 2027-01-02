/**
 * @jest-environment-options {"releaseFinishedTests": true}
 */
import { standIn } from '@canopy/core-runtime/platform/testing';
import { forgetDoMock } from '../../__tests__/forgetDoMock';
import { registerResumeBackgroundWorkSuite } from './resume-background-work-suite';
import { registerResumeDaemonChatReadsSuite } from './resume-daemon-chat-reads-suite';
import { registerMainSendHoldsSuite } from '../services/__tests__/main-send-holds-suite';
import { registerResumeQueueChecksSuite } from '../services/__tests__/resume-queue-checks-suite';
import { registerResumeQueueOutageSuite } from '../services/__tests__/resume-queue-service-outage-suite';
import {
  boundTurn,
  press as typed,
  request as scheduled,
  SCOPE,
  WINDOW_CALLER,
  withHostSendHarness,
  type Harness,
} from '../canopy-runtime/__tests__/daemon-host-send-payer-suite';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { createCanopyClient } from '@canopy/core-client';
import type {
  ChatSendMessageRequest,
  ChatTabsFile,
  PersistedChatMessage,
  PersistedChatTab,
  ResumeQueueEntry,
  UsageLimitedChatEntry,
} from '@canopy/desktop-shared/types';
import type { AuthDependencyFailure } from '@canopy/protocol/auth-recovery';
import {
  CORE_CHAT_RESUME_AGENT_UNCONFIRMED_MESSAGE,
  CORE_CHAT_RESUME_NOT_HERE_MESSAGE,
  CoreChatMessageSendResultSchema,
  type CanopyCallerDescriptor,
  type CanopyInstructionParams,
  type CanopyInstructionResult,
  type CoreChatTurnBillingSource,
} from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import type { AgentSession } from '@canopy/core-runtime/node/agent/session';
import type * as SessionManagerModule from '@canopy/desktop-shared/node/agent/session/session-manager';
import type * as ResumeModule from '../ipc/usage-limited-chats';
import type * as RegistryModule from '../lib/usage-limited-chats-registry';
import type * as PathsModule from '../lib/paths';
import type * as QueueModule from '../services/resume-queue-service';
import type * as QueueStorageModule from '../services/resume-queue-storage';
import type { ChatStateServiceOptions } from '../services/chat-state-service';
import type * as StorageModule from '@canopy/core-runtime/storage';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import type * as HostingModule from '@canopy/core-runtime/node/agent/hosting';
import type * as ProjectionModule from '@canopy/core-runtime/node/chat/state/services/chat-event-projection';
import { buildChatSessionKey } from '@canopy/core-runtime/node/agent/session';
import type * as ChatServiceModule from '../services/chat-service';
import type * as HostChatModule from '../services/main-hosted-host-chat';
import type { HostedTurnSettings } from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import { STORED_SESSION_UNREAD } from '../services/main-hosted-host-chat';
import {
  PINNED_RESUME_AI_CREDITS,
  PINNED_RESUME_NATIVE_SIGN_IN,
  PINNED_RESUME_PINNED_ELSEWHERE,
  PINNED_RESUME_UNAVAILABLE,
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
let mockHostComposed = true;
let mockMainChatsRefused = false;
let mockChatServed = false;
let mockChatRuntime: object = {};
let mockBeforeAccept: (() => Promise<void>) | undefined;
let mockHostedSend:
  | ((request: ChatSendMessageRequest) => Promise<void>)
  | undefined;
let mockMainStop: (() => Promise<boolean>) | undefined;
const mockDaemonSends: {
  params: unknown;
  caller: CanopyCallerDescriptor | undefined;
}[] = [];
let mockDaemonRefusal: Error | undefined;
let mockDaemon:
  | {
      client: Awaited<ReturnType<typeof createCanopyClient>>;
      folder: Harness['folder'];
    }
  | undefined;
const mockNotedAtQuit: { chatId: string; projectId: string }[] = [];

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

function mockRecordResumeSend(
  request: SentResume & {
    chatId: string;
    autoResume?: PersistedChatMessage['autoResume'];
  },
): Promise<{ ok: true; chatId: string }> {
  const tab = mockChat.tab;
  if (!tab) throw new Error('No chat to send to.');
  const { userMessageId, text, worktreeId, autoResume } = request;
  mockChat.sent.push({ userMessageId, text, worktreeId });
  const anchor = autoResume?.resumesUserMessageId;
  mockChat.tab = {
    ...tab,
    messages: [
      ...tab.messages,
      {
        id: userMessageId,
        role: 'user',
        timestamp: Date.now(),
        userMessageSource: 'auto_resume',
        ...(autoResume ? { autoResume } : {}),
        blocks: [{ type: 'text', text }],
      },
    ],
    lastAcceptedUserMessageId: userMessageId,
    interruptedTurns: anchor
      ? {
          ...tab.interruptedTurns,
          [anchor]: {
            ...tab.interruptedTurns?.[anchor],
            resumedBy: userMessageId,
          },
        }
      : tab.interruptedTurns,
  };
  return Promise.resolve({ ok: true, chatId: request.chatId });
}

const mockActualChatService = (): typeof ChatServiceModule =>
  jest.requireActual<typeof ChatServiceModule>('../services/chat-service');

jest.mock('../services/chat-service', () =>
  mockPartially('../services/chat-service', {
    buildExistingTabDispatchOptions: (): Promise<object> => Promise.resolve({}),
    sendWorktreeChatMessage: mockRecordResumeSend,
    readExistingTabDispatch: (
      ...args: Parameters<typeof ChatServiceModule.readExistingTabDispatch>
    ): Promise<unknown> =>
      mockChatServed
        ? Promise.resolve({ tab: mockChat.tab, options: {} })
        : mockActualChatService().readExistingTabDispatch(...args),
    dispatchLocalWorktreeChatMessage: async (
      ...args: Parameters<
        typeof ChatServiceModule.dispatchLocalWorktreeChatMessage
      >
    ): Promise<unknown> => {
      if (mockHostedSend) return mockHostedSend(args[0]);
      if (!mockChatServed)
        return mockActualChatService().dispatchLocalWorktreeChatMessage(
          ...args,
        );
      await mockBeforeAccept?.();
      return mockRecordResumeSend(args[0]);
    },
    stopMainHostedSend: (
      ...args: Parameters<typeof ChatServiceModule.stopMainHostedSend>
    ): Promise<unknown> =>
      mockMainStop?.() ?? mockActualChatService().stopMainHostedSend(...args),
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
      if (!mockFailNextClear) return actual.clearUsageLimitedChat(...args);
      mockFailNextClear = false;
      return Promise.reject(new Error('Registry cleanup failed.'));
    },
  };
});

jest.setTimeout(60_000);

const scope: { projectId: string; worktreeId: string } = { ...SCOPE };
const target = { ...scope, chatId: 'chat-1' };
const LEGACY_UUID = '5b0d7c1e-3a2f-5e4d-9c8b-7a6f5e4d3c2b';
const RELAUNCHED_AT = 1_786_104_000_000;
const RESUMED = { resumedCount: 1, failedTargets: [] };
const HELD = {
  resumedCount: 0,
  failedTargets: [target],
  heldTargets: [target],
};
const previousDataDir = process.env.CANOPY_DATA_DIR;
let root: string;

function chatWith(turns: string[], startedAt = 1): PersistedChatTab {
  const last = turns.at(-1) ?? '';
  return standIn<PersistedChatTab>({
    id: 'chat-1',
    title: 'Running chat',
    providerType: 'claude',
    lastAcceptedUserMessageId: last,
    interruptedTurns: { [last]: {} },
    messages: turns.map((id, index) => ({
      id,
      role: 'user',
      timestamp: index === 0 ? startedAt : 10,
      blocks: [
        { type: 'text', text: index === 0 ? 'Question' : 'Next question' },
      ],
    })),
  });
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'resume-after-quit-')));
  process.env.CANOPY_DATA_DIR = root;
  resetResolvedCanopyDataDirForTests();
  mockChat.sent = [];
  mockChat.tab = chatWith(['user-1']);
  mockDaemonSends.length = 0;
  mockDaemonRefusal = undefined;
  mockDaemon = undefined;
  mockNotedAtQuit.length = 0;
  mockHostComposed = true;
  mockFailNextClear = false;
});

const faked = new Set<string>();
function fake(path: string, overrides: Record<string, unknown>): void {
  faked.add(path);
  jest.doMock(path, () => mockPartially(path, overrides));
}
function stopFaking(): void {
  for (const path of faked) forgetDoMock(jest, path);
  faked.clear();
  mockMainChatsRefused = false;
  mockChatServed = false;
  mockChatRuntime = {};
  mockBeforeAccept = undefined;
  mockHostedSend = undefined;
  mockMainStop = undefined;
}

afterEach(async () => {
  stopFaking();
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

const NO_TURNS = {
  runningChatIds: [],
  backgroundWorkChatIds: [],
  launchingChatIds: [],
  anyChatLaunching: false,
};
const STORED_SESSION = 'stored-session-1';
const storedSession = {
  status: 'read',
  stored: { providerType: 'claude', sdkSessionId: STORED_SESSION },
  answered: ['providerType', 'sdkSessionId', 'sessionApprovalRules'],
  unreadable: [],
};
const storedScope = {
  tabsFile: {
    version: 1,
    activeTabId: target.chatId,
    tabs: [
      {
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
      },
    ],
  },
};
const launchIntent = {
  cwdRootId: 'root',
  model: {
    selectedModelId: null,
    thinkingLevel: null,
    speed: null,
    contextWindow: null,
  },
  approval: { mode: 'ask' as const, policyRevision: 1 },
};

function serveChat(): () => void {
  mockChatServed = true;
  fake('../services/session-chat-scope-reads', {
    readSessionChatScope: () =>
      Promise.resolve({
        tabsFile: {
          version: 1,
          tabs: mockChat.tab ? [mockChat.tab] : [],
          activeTabId: '',
        },
        daemon: {
          runtimeByChatId: {},
          queue: [],
          staleChatIds: new Set<string>(),
          ...mockChatRuntime,
        },
      }),
  });
  fake('../canopy-runtime/desktop-runtime', {
    getActiveDesktopRuntimeIfAccepting: () => ({
      daemonChatStatePort: {
        getTranscriptPage: (): Promise<object> =>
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
  });
  fake('../canopy-runtime/daemon-chat-work', {
    readDaemonStartingTurns: () => Promise.resolve(NO_TURNS),
  });
  fake('../services/served-chat-dispatch', {
    mainSendsIntoServedChats: () => true,
  });
  fake('../lib/approval-mode-resolution', {
    resolvePersistedApprovalMode: () => Promise.resolve('ask'),
  });
  return stopFaking;
}

async function sendToDaemon(
  params: CanopyInstructionParams<'core.chat.message.send'>,
  options: {
    caller: CanopyCallerDescriptor;
    metadata: { idempotencyKey: string };
  },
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
      ...options,
      signal: new AbortController().signal,
    }),
  );
}

async function sendChatsThroughDaemon(): Promise<void> {
  const { createDaemonHostChatSend } =
    await import('../canopy-runtime/daemon-host-chat-send');
  const chat = await import('../services/chat-service');
  chat.setDaemonHostChatSend(
    createDaemonHostChatSend({
      hasRuntime: () => mockHostComposed,
      send: (params, options) => {
        mockDaemonSends.push({ params, caller: options.caller });
        if (mockDaemon) return sendToDaemon(params, options);
        return Promise.reject(
          mockDaemonRefusal ?? new Error('No daemon in this golden.'),
        );
      },
      findWorkerRoot: () =>
        Promise.resolve({ id: mockDaemon?.folder.rootId ?? 'root' }),
      resolveCwd: () => mockDaemon?.folder.path ?? '/unused',
      approvalRevision: () => 0,
    }),
  );
}

async function inProcess<T>(
  run: (app: App) => Promise<T>,
  chats?: 'main',
): Promise<T> {
  let outcome: { value: T } | undefined;
  await jest.isolateModulesAsync(async () => {
    if (chats)
      jest.doMock('@canopy/core-runtime/storage', () => {
        const actual = jest.requireActual<typeof StorageModule>(
          '@canopy/core-runtime/storage',
        );
        let rows: readonly StorageOwnershipRow[] | undefined;
        return {
          __esModule: true,
          ...actual,
          get STORAGE_OWNERSHIP(): readonly StorageOwnershipRow[] {
            const daemonOwned = new Set<string>(
              jest.requireActual<typeof HostingModule>(
                '@canopy/core-runtime/node/agent/hosting',
              ).CHAT_STORAGE_WRITER_NAMESPACES,
            );
            return (rows ??= actual.STORAGE_OWNERSHIP.filter(
              ({ id }) => !daemonOwned.has(id),
            ));
          },
        };
      });
    const paths = await import('../lib/paths');
    if (!chats) await sendChatsThroughDaemon();
    const uninstallRowSource = paths.installDesktopWorktreeRowSource();
    try {
      outcome = {
        value: await run({
          sessions:
            await import('@canopy/desktop-shared/node/agent/session/session-manager'),
          get resume(): typeof ResumeModule {
            return jest.requireActual<typeof ResumeModule>(
              '../ipc/usage-limited-chats',
            );
          },
          registry: await import('../lib/usage-limited-chats-registry'),
          queue: await import('../services/resume-queue-service'),
          queueStorage: await import('../services/resume-queue-storage'),
          paths,
        }),
      };
    } finally {
      uninstallRowSource();
      if (chats) forgetDoMock(jest, '@canopy/core-runtime/storage');
    }
  });
  if (!outcome) throw new Error('The app process returned no result.');
  return outcome.value;
}

function shutdownEntry(
  detectedAt: number,
  interruptedUserMessageId?: string,
  resumeReason: UsageLimitedChatEntry['resumeReason'] = 'app_shutdown',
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

function openTurn(
  { sessions }: App,
  target: { worktreeId?: string; chatId?: string; turnId?: string },
  provider: 'claude' | 'codex',
  onDestroy = (): void => undefined,
): void {
  const { worktreeId = scope.worktreeId, chatId = 'chat-1' } = target;
  const key = sessions.buildSessionKey(scope.projectId, worktreeId, chatId);
  const session: Partial<AgentSession> = {
    isDisposed: (): boolean => false,
    destroy: (): Promise<void> => {
      onDestroy();
      return Promise.resolve();
    },
    setApprovalMode: (): Promise<void> => Promise.resolve(),
  };
  sessions.registerSession(
    key,
    standIn<AgentSession>(session),
    new AbortController(),
    provider,
  );
  sessions.markTurnActive(key, target.turnId ?? 'user-1');
}

const saying = (text: string): unknown => expect.stringContaining(text);
const like = (shape: object): unknown => expect.objectContaining(shape);

function quitDuring(
  turnId: string,
  stored: UsageLimitedChatEntry[] = [],
  worktreeId = scope.worktreeId,
): Promise<UsageLimitedChatEntry[]> {
  return inProcess(async (app) => {
    const { sessions, registry } = app;
    openTurn(app, { worktreeId, turnId }, 'claude');
    if (stored.length > 0) await registry.recordInterruptedChats(stored);
    await sessions.destroyAllSessions({ recordInterrupted: true });
    return registry.readUsageLimitedChats(true);
  });
}

function pressResume(
  { resume }: App,
  at = target,
  options?: { remote: true },
): ReturnType<typeof ResumeModule.handleResumeUsageLimitedChats> {
  return resume.handleResumeUsageLimitedChats(
    { targets: [at] },
    () => null,
    undefined,
    options,
  );
}

function resumeQueue(
  { resume, queue, queueStorage }: App,
  now: () => number,
  dispatch = (entry: ResumeQueueEntry): Promise<'resumed' | 'skipped'> =>
    resume.dispatchResumeQueueEntry(entry, () => null),
): QueueModule.ResumeQueueService {
  const storage = new queueStorage.ResumeQueueStorage();
  return new queue.ResumeQueueService({
    load: () => storage.load(),
    save: (next) => storage.save(next),
    dispatch,
    reconcile: () => Promise.resolve({ status: 'waiting' }),
    now,
    changed: (): void => undefined,
  });
}

function queuedResume(
  detectedAt: number,
): Parameters<QueueModule.ResumeQueueService['enqueue']>[0][number] {
  return {
    target: { kind: 'chat', ...target },
    title: 'Running chat',
    workspaceName: 'Workspace',
    interruptionId: String(detectedAt),
  };
}

it('a clean quit records the interrupted turn, and a repeat Resume after a failed cleanup sends once and ends as a quiet already-resumed', async () => {
  const recorded = await quitDuring('user-1');
  expect(recorded).toEqual([
    expect.objectContaining({
      ...target,
      resumeReason: 'app_shutdown',
      interruptedUserMessageId: 'user-1',
    }),
  ]);
  expect(mockNotedAtQuit).toEqual([
    { chatId: 'chat-1', projectId: scope.projectId },
  ]);

  await inProcess(async (app) => {
    mockFailNextClear = true;
    expect(await pressResume(app)).toEqual(RESUMED);
    expect(await app.registry.readUsageLimitedChats(true)).toEqual(recorded);
    expect(await pressResume(app)).toEqual(RESUMED);
    expect(mockChat.sent).toHaveLength(1);
    expect(await app.registry.readUsageLimitedChats(true)).toEqual([]);
  }, 'main');
});

it('continues a resumed turn once when a later quit interrupts it too, and leaves another chat’s entry alone', async () => {
  const other: UsageLimitedChatEntry = {
    ...shutdownEntry(3, undefined, 'usage_limit'),
    chatId: 'chat-2',
  };
  await quitDuring('user-1', [other]);
  await inProcess(async (app) => {
    mockFailNextClear = true;
    expect(await pressResume(app)).toEqual(RESUMED);
  }, 'main');
  const resumed = mockChat.sent[0]?.userMessageId;
  if (!resumed || !mockChat.tab) throw new Error('The Resume sent nothing.');
  mockChat.tab.interruptedTurns = {
    ...mockChat.tab.interruptedTurns,
    [resumed]: {},
  };

  const recorded = await quitDuring(resumed);
  expect(recorded).toHaveLength(2);
  expect(recorded).toContainEqual(other);
  expect(recorded).toContainEqual(
    expect.objectContaining({
      chatId: 'chat-1',
      interruptedUserMessageId: resumed,
    }),
  );
  await inProcess(async (app) => {
    mockFailNextClear = true;
    expect(await pressResume(app)).toEqual(RESUMED);
    expect(await pressResume(app)).toEqual(RESUMED);
    expect(mockChat.sent).toHaveLength(2);
    expect(mockChat.tab?.interruptedTurns?.[resumed]?.resumedBy).toBe(
      mockChat.sent[1]?.userMessageId,
    );
    expect(await app.registry.readUsageLimitedChats(true)).toEqual([other]);
  }, 'main');
});

it('keeps the stored interruption unless a different turn started after it, and only a quit entry takes a missing turn', async () => {
  const withoutTurn = shutdownEntry(10);
  const withTurn = shutdownEntry(10, 'user-1');
  await inProcess(async ({ registry }) => {
    for (const [stored, nextTurn, turnStartedAt, expected] of [
      [withoutTurn, 'user-1', undefined, withTurn],
      [withoutTurn, 'user-1', 10, withTurn],
      [withoutTurn, 'user-1', 11, shutdownEntry(20, 'user-1')],
      [withTurn, 'user-2', undefined, withTurn],
      [withTurn, 'user-2', 10, withTurn],
      [withTurn, 'user-1', 11, withTurn],
      [withTurn, 'user-2', 11, shutdownEntry(20, 'user-2')],
      ...(['usage_limit', 'authentication'] as const).map((reason) => {
        const entry = shutdownEntry(10, undefined, reason);
        return [entry, 'user-1', undefined, entry] as const;
      }),
    ] as const) {
      await registry.clearUsageLimitedChat(target);
      await registry.recordInterruptedChats([stored]);
      await registry.recordInterruptedChats([
        {
          ...shutdownEntry(20, nextTurn),
          ...(turnStartedAt === undefined ? {} : { turnStartedAt }),
        },
      ]);
      expect(await registry.readUsageLimitedChats(true)).toEqual([expected]);
    }
  });
  const duringQuit = shutdownEntry(Date.now() + 60_000);
  await inProcess(({ registry }) => registry.clearUsageLimitedChat(target));
  expect(await quitDuring('user-1', [duringQuit])).toEqual([
    { ...duringQuit, interruptedUserMessageId: 'user-1' },
  ]);
});

function inertHost(): Omit<ChatStateServiceOptions, 'repository'> {
  let ids = 0;
  return {
    now: (): number => RELAUNCHED_AT,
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

async function relaunchWithRunningTurn(startedAt: number): Promise<void> {
  await inProcess(async () => {
    const chatState = await import('../services/chat-state-service');
    const repositories = await import('../services/chat-state-v2-repository');
    const repository = new repositories.ChatStateV2Repository({
      enableFormat4: true,
    });
    const app = new chatState.ChatStateService({ repository, ...inertHost() });
    await app.command({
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
    await repository.transact(
      scope,
      [
        {
          type: 'message.upserted',
          chatId: 'chat-1',
          message: {
            id: 'user-1',
            role: 'user',
            timestamp: startedAt,
            blocks: [{ type: 'text', text: 'Question' }],
          },
        },
        {
          type: 'runtime.patched',
          chatId: 'chat-1',
          runtime: {
            status: 'streaming',
            activeTurn: { userMessageId: 'user-1', startedAt },
            queuedMessageIds: [],
          },
        },
      ],
      { source: 'provider' },
    );
    await repository.drainAll();
  }, 'main');
  await inProcess(async () => {
    const chatState = await import('../services/chat-state-service');
    const app = new chatState.ChatStateService(inertHost());
    try {
      const state = await app.getState(scope);
      expect(state.runtimeByChatId['chat-1']?.status).toBe('interrupted');
    } finally {
      await app.drain();
    }
  }, 'main');
}

it.each([
  ['running at the quit', 1, 50, 'resumed'],
  ['started after it', 100, RELAUNCHED_AT, 'skipped'],
] as const)(
  'resumes once after a relaunch finds an unfinished turn that was %s',
  async (_name, startedAt, recordedAt, queueStatus) => {
    mockChat.tab = chatWith(['user-1'], startedAt);
    await inProcess(({ registry }) =>
      registry.recordInterruptedChats([shutdownEntry(50)]),
    );
    await relaunchWithRunningTurn(startedAt);
    await inProcess(async (app) => {
      expect(await app.registry.readUsageLimitedChats(true)).toEqual([
        expect.objectContaining({
          ...target,
          resumeReason: 'app_shutdown',
          interruptedUserMessageId: 'user-1',
          detectedAt: recordedAt,
        }),
      ]);
      const service = resumeQueue(app, () => 1_000);
      await service.enqueue([queuedResume(50)]);
      mockFailNextClear = true;
      expect(await pressResume(app)).toEqual(RESUMED);
      await service.tick();
      const [entry] = service.snapshot().entries;
      expect(entry).toMatchObject({ status: queueStatus });
      expect(entry?.error).toBeUndefined();
      if (queueStatus === 'skipped')
        expect(await pressResume(app)).toEqual(RESUMED);
      expect(mockChat.sent).toHaveLength(1);
      expect(await app.registry.readUsageLimitedChats(true)).toEqual([]);
    }, 'main');
  },
);

it('a stored shutdown entry and a later turn never send twice, whatever the turn start the record carries', async () => {
  for (const stale of [shutdownEntry(5), shutdownEntry(5, 'user-1')])
    for (const turnStartedAt of [undefined, 5, 10]) {
      await rm(root, { recursive: true, force: true });
      mockChat.sent = [];
      mockChat.tab = chatWith(['user-1', 'user-b']);
      await inProcess(async (app) => {
        await app.registry.recordInterruptedChats([stale]);
        await app.registry.recordInterruptedChats([
          {
            ...shutdownEntry(20, 'user-b'),
            ...(turnStartedAt === undefined ? {} : { turnStartedAt }),
          },
        ]);
        const service = resumeQueue(app, () => 1_000);
        await service.enqueue([queuedResume(5), queuedResume(20)]);
        mockFailNextClear = true;
        await pressResume(app);
        await service.tick();
        await pressResume(app);
      }, 'main');
      expect(mockChat.sent).toHaveLength(turnStartedAt === 10 ? 1 : 0);
      expect(mockChat.sent.map(({ text }) => text)).not.toContain('Question');
    }
});

it('resumes once by its UUID a chat whose stored interruption names the worktree’s old folder', async () => {
  await inProcess(async ({ paths }) => {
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
  });
  const recorded = await quitDuring('user-1', [shutdownEntry(10)], LEGACY_UUID);
  expect(recorded).toEqual([
    {
      ...shutdownEntry(recorded[0]?.detectedAt ?? 0, 'user-1'),
      worktreeId: LEGACY_UUID,
    },
  ]);
  expect(recorded[0]?.detectedAt).toBeGreaterThan(10);

  await inProcess(async (app) => {
    const current = { ...target, worktreeId: LEGACY_UUID };
    mockFailNextClear = true;
    expect(await pressResume(app, current)).toEqual(RESUMED);
    expect(await pressResume(app, current)).toEqual(RESUMED);
    expect(mockChat.sent).toEqual([
      expect.objectContaining({ worktreeId: LEGACY_UUID }),
    ]);
    expect(await app.registry.readUsageLimitedChats(true)).toEqual([]);
  }, 'main');
});

describe('while chats run in the background service', () => {
  const text = (
    id: string,
    role: 'user' | 'assistant' | 'system',
    value: string,
  ): PersistedChatMessage => ({
    id,
    role,
    timestamp: Date.now(),
    blocks: [{ type: 'text', text: value }],
  });
  const waitsWith = (reason: string): object => ({
    ...HELD,
    refusalReason: saying(reason),
  });

  it('resumes only a recorded interruption, from this device, and clears it once the chat takes the message', async () => {
    const recorded = shutdownEntry(10, 'user-1');
    await inProcess(async (app) => {
      expect(await pressResume(app)).toEqual(
        waitsWith('cannot be resumed from here yet'),
      );
      await app.registry.recordUsageLimitedChat(recorded);
      expect(await pressResume(app, target, { remote: true })).toEqual(
        waitsWith('started on another device'),
      );
    });
    serveChat();
    await inProcess(async (app) => {
      mockBeforeAccept = (): Promise<void> =>
        Promise.reject(new Error('Not accepted.'));
      expect(await pressResume(app)).toMatchObject({
        resumedCount: 0,
        failedTargets: [target],
      });
      expect(mockChat.sent).toEqual([]);
      mockBeforeAccept = async (): Promise<void> => {
        expect(await app.registry.readUsageLimitedChats(true)).toEqual([
          recorded,
        ]);
      };
      expect(await pressResume(app)).toEqual(RESUMED);
      expect(mockChat.sent).toEqual([
        expect.objectContaining({ text: 'Question' }),
      ]);
      expect(await app.registry.readUsageLimitedChats(true)).toEqual([]);
    });
    expect(mockDaemonSends).toEqual([]);
  });

  it('keeps a queued Resume of a message with files waiting with its reason, tries it once per launch, and resumes it once', async () => {
    const recorded = await quitDuring('user-1');
    const detectedAt = recorded[0]?.detectedAt ?? 0;
    const question = mockChat.tab?.messages[0];
    if (!question) throw new Error('No question.');
    serveChat();
    await inProcess(async (app) => {
      let now = detectedAt;
      let dispatches = 0;
      const launch = (): QueueModule.ResumeQueueService =>
        resumeQueue(
          app,
          () => now,
          (entry) => {
            dispatches += 1;
            return app.resume.dispatchResumeQueueEntry(entry, () => null);
          },
        );
      const service = launch();
      Object.assign(question, { hasAttachments: true });
      await service.enqueue([queuedResume(detectedAt)]);
      await service.tick();
      expect(service.snapshot().entries).toEqual([
        expect.objectContaining({
          status: 'waiting',
          error:
            'This message has files that cannot be sent again from here. Send it again in the chat.',
        }),
      ]);
      now += 60_000;
      await service.tick();
      expect(dispatches).toBe(1);
      expect(mockChat.sent).toEqual([]);
      expect(await app.registry.readUsageLimitedChats(true)).toEqual(recorded);

      Object.assign(question, { hasAttachments: false });
      const relaunched = launch();
      await relaunched.tick();
      now += 60_000;
      await relaunched.tick();
      const [entry] = relaunched.snapshot().entries;
      expect(entry).toMatchObject({ status: 'resumed' });
      expect(entry?.error).toBeUndefined();
      expect(mockChat.sent).toHaveLength(1);
      expect(await app.registry.readUsageLimitedChats(true)).toEqual([]);
    });
  });

  interface Ran {
    readonly continues?: true;
    readonly question?: object;
    readonly queued?: PersistedChatMessage[];
    readonly prompt?: object;
    readonly failed?: true;
    readonly after?: PersistedChatMessage[];
    readonly running?: true;
  }
  const edited = (value: string): object => ({
    blocks: [{ type: 'text', text: value }],
  });
  const failedFirst = [
    text('queued', 'user', 'Write tests'),
    text('queued-send-error', 'system', 'It could not be sent.'),
  ];
  const answeredFirst = [
    text('queued', 'user', 'Write tests'),
    text('queued-reply', 'assistant', 'Tests written.'),
  ];
  const files = { hasAttachments: true };
  const delivery = (hidden: boolean): PersistedChatMessage[] => [
    { ...text('delivery', 'user', 'Delivered.'), hidden },
    text('answer', 'assistant', 'Something.'),
  ];
  const child = (parent: object): PersistedChatMessage[] => [
    { ...text('child', 'assistant', 'Something.'), ...parent },
  ];
  const uncertain = 'could not confirm that this resume ran as it was sent';
  it.each<[string, 'ran' | 'uncertain' | 'stopped', Ran]>([
    ['its message, answered', 'ran', {}],
    ['Continue, answered', 'ran', { continues: true }],
    ['its message, after a queued one failed', 'ran', { queued: failedFirst }],
    [
      'its message, after a queued one was answered',
      'ran',
      { queued: answeredFirst },
    ],
    [
      'its message, edited by one line break',
      'uncertain',
      { prompt: edited('Question\n') },
    ],
    [
      'Continue, edited by one space',
      'uncertain',
      { continues: true, prompt: edited(' Continue') },
    ],
    ['its message, with files added', 'uncertain', { prompt: files }],
    ['its message, without its files', 'uncertain', { question: files }],
    [
      'a prompt that names no message it resumed',
      'uncertain',
      { continues: true, prompt: { autoResume: undefined } },
    ],
    [
      'a prompt that resumed another message',
      'uncertain',
      {
        continues: true,
        prompt: {
          autoResume: {
            reason: 'app_shutdown',
            resumesUserMessageId: 'another',
            resendsUserMessage: false,
          },
        },
      },
    ],
    [
      'its message, edited to a queued one that failed',
      'uncertain',
      { queued: failedFirst, prompt: edited('Write tests') },
    ],
    [
      'its message, edited to Continue after a queued one was answered',
      'uncertain',
      { queued: answeredFirst, prompt: edited('Continue') },
    ],
    [
      'only a child agent’s reply, by its tool call',
      'stopped',
      { failed: true, after: child({ parentToolUseId: 'one' }) },
    ],
    [
      'only a child agent’s reply, by its block',
      'stopped',
      { failed: true, after: child({ parentBlockId: 'one' }) },
    ],
    [
      'only the answer to a hidden delivery',
      'stopped',
      { failed: true, after: delivery(true) },
    ],
    [
      'only the answer to a delivery everyone sees',
      'stopped',
      { failed: true, after: delivery(false) },
    ],
    [
      'no answer, only another delivery’s',
      'stopped',
      { after: delivery(true) },
    ],
    [
      'another turn that just started',
      'stopped',
      { failed: true, running: true },
    ],
  ])(
    'counts a Resume as done only when the chat shows it ran as sent: %s',
    async (_name, outcome, ran) => {
      const recorded = shutdownEntry(10, 'user-1');
      serveChat();
      for (const path of ['the restart check', 'a second Resume'])
        await inProcess(async ({ resume, registry }) => {
          mockChat.sent = [];
          mockChatRuntime = {};
          mockBeforeAccept = undefined;
          const started = chatWith(['user-1']);
          if (ran.continues)
            started.messages.push(text('work', 'assistant', 'Working on it.'));
          mockChat.tab = started;
          await registry.recordInterruptedChats([recorded]);
          const entry = (id: string): ResumeQueueEntry => ({
            ...queuedResume(10),
            id,
            status: 'resuming',
            createdAt: 10,
          });
          mockFailNextClear = true;
          await resume.dispatchResumeQueueEntry(entry('first'), () => null);
          expect(mockChat.sent).toEqual([
            expect.objectContaining({
              text: ran.continues ? 'Continue' : 'Question',
            }),
          ]);
          const sent = mockChat.tab.messages.at(-1);
          if (!sent) throw new Error('No Resume.');
          mockChat.tab = {
            ...mockChat.tab,
            ...(outcome === 'stopped' && {
              lastAcceptedUserMessageId: undefined,
            }),
            messages: [
              ...mockChat.tab.messages
                .slice(0, -1)
                .map((message) =>
                  message.id === 'user-1'
                    ? { ...message, ...ran.question }
                    : message,
                ),
              ...(ran.queued ?? []),
              { ...sent, ...ran.prompt },
              ...(ran.failed
                ? [text(`${sent.id}-send-error`, 'system', 'Not sent.')]
                : []),
              ...(outcome === 'stopped'
                ? (ran.after ?? [])
                : [text('reply', 'assistant', 'Done.')]),
            ],
          };
          if (ran.running)
            mockChatRuntime = {
              runtimeByChatId: {
                [target.chatId]: { status: 'streaming', queuedMessageIds: [] },
              },
              runningMessageIds: { [target.chatId]: 'another' },
            };
          mockBeforeAccept = (): Promise<void> =>
            Promise.reject(new Error('Never again.'));

          const reason = outcome === 'stopped' ? 'stopped during' : uncertain;
          if (path === 'the restart check')
            expect(
              await resume.reconcileResumeQueueEntry(entry('first')),
            ).toEqual(
              outcome === 'ran'
                ? { status: 'resumed' }
                : {
                    status: 'failed',
                    error: saying(reason),
                  },
            );
          else {
            const again = resume.dispatchResumeQueueEntry(
              entry('second'),
              () => null,
            );
            if (outcome === 'ran') expect(await again).toBe('resumed');
            else
              await expect(again).rejects.toThrow(
                outcome === 'uncertain' ? uncertain : '',
              );
          }
          expect(await registry.readUsageLimitedChats(true)).toEqual(
            outcome === 'ran' ? [] : [recorded],
          );
          expect(mockChat.sent).toHaveLength(1);
          await registry.clearUsageLimitedChat(target);
        });
    },
  );

  it('lets a chat send through only as the feature it belongs to, from this device', async () => {
    const asked: object[] = [];
    let stored: object = storedSession;
    fake('../canopy-runtime/daemon-message-login', {
      messageLogin: () => Promise.resolve({}),
    });
    fake('../services/session-chat-scope-reads', {
      readSessionChatScope: () => Promise.resolve(storedScope),
    });
    fake('../canopy-runtime/daemon-chat-hosted-turn-settings', {
      readHostedTurnSettings: () => Promise.resolve(stored),
    });
    fake('../canopy-runtime/daemon-chat-main-hosted-peer', {
      hasMainHostedPeer: () => true,
      desktopPeer: {
        intent: () => Promise.resolve(launchIntent),
        connect: () =>
          Promise.resolve({
            instruction: (name: string, params: object): Promise<never> => {
              asked.push({ name, ...params });
              return Promise.reject(new Error('No daemon in this golden.'));
            },
          }),
      },
    });
    await inProcess(async () => {
      const chat = await import('../services/chat-service');
      const { isDaemonRoutableChatWriteCaller } =
        await import('../canopy-runtime/daemon-routable-caller');
      const send = { ...target, userMessageId: 'host-send', text: 'Continue' };
      const stoppedSend = { ...send, resumesInterruptedTurn: true };
      const resumeSend: ChatSendMessageRequest = {
        ...stoppedSend,
        autoResume: {
          reason: 'usage_limit',
          resumesUserMessageId: 'user-1',
          resendsUserMessage: false,
        },
      };
      const watcherSend = { ...send, watcherFired: { kind: 'ci' } };
      const refused = (reason: string): object => ({
        payload: { kind: 'capability_unavailable', details: { reason } },
      });
      const sends = [
        [resumeSend, 'usage-resume'],
        [watcherSend, 'watcher-delivery'],
        [
          { ...send, managedDelegationDeliveryId: 'host-send' },
          'managed-delegation',
        ],
      ] as const;
      const remote = 'remote_host_send_unwired';
      for (const [request, admit, fromRemote, feature, reason] of [
        ...sends.flatMap(([each, own]) => [
          [each, undefined, true, own, remote] as const,
          [each, (): boolean => true, false, own, remote] as const,
        ]),
        [resumeSend, undefined, false, undefined, 'host_state_unwired'],
        [resumeSend, undefined, false, 'watcher-delivery', 'host_send_unwired'],
        [
          watcherSend,
          undefined,
          false,
          'watcher-delivery',
          'host_send_unwired',
        ],
      ] as const)
        await expect(
          chat.dispatchLocalWorktreeChatMessage(
            { ...request, deferredToolsAllowed: false },
            admit,
            fromRemote,
            undefined,
            feature,
          ),
        ).rejects.toMatchObject(refused(reason));
      const { UNRUN_MESSAGE } = await import('../lib/unrun-message-refusal');
      await expect(
        chat.dispatchLocalWorktreeChatMessage(
          { ...stoppedSend, deferredToolsAllowed: false },
          undefined,
          false,
          true,
          'usage-resume',
        ),
      ).rejects.toThrow(UNRUN_MESSAGE);
      expect(asked).toEqual([]);

      const throughDaemon = (request: typeof send): Promise<unknown> =>
        chat.sendHostChatThroughDaemon(request, 'usage-resume', 'local');
      stored = { status: 'unread' };
      await expect(throughDaemon(send)).rejects.toThrow(
        'This chat could not be read just now',
      );
      stored = storedSession;
      for (const [request, feature] of sends) {
        if (feature === 'watcher-delivery') continue;
        await expect(
          chat.dispatchLocalWorktreeChatMessage(
            { ...request, deferredToolsAllowed: false },
            undefined,
            false,
            undefined,
            feature,
          ),
        ).rejects.toThrow('No daemon in this golden.');
        expect(asked.splice(0)).toEqual([
          expect.objectContaining({
            name: 'core.chat.message.send',
            messageId: 'host-send',
            hostSend: like({ feature }),
          }),
        ]);
      }
      expect(mockDaemonSends).toEqual([]);

      await expect(throughDaemon(send)).rejects.toThrow(
        'No daemon in this golden.',
      );
      const params = like({
        chatId: target.chatId,
        messageId: 'host-send',
        text: 'Continue',
      });
      const caller = like({
        clientInstanceId: 'desktop-main:usage-resume',
      });
      expect(mockDaemonSends).toEqual([{ params, caller }]);
      expect(isDaemonRoutableChatWriteCaller(mockDaemonSends[0]?.caller)).toBe(
        true,
      );
      await expect(throughDaemon(resumeSend)).rejects.toMatchObject(
        refused('host_send_unwired'),
      );
      mockHostComposed = false;
      await expect(throughDaemon(send)).rejects.toBeInstanceOf(Error);
      expect(mockDaemonSends).toHaveLength(1);
    });
  });
});

describe('a sign-in that pauses a running Codex chat', () => {
  interface SignIn {
    steps: string[];
    changes: {
      chatId: string;
      kind: string;
      attemptId?: string;
      deadlineAt?: string;
    }[];
    releases: 'saved' | 'unreachable' | 'reply lost';
    pauses: 'saved' | 'refused for chat-2' | 'never answered';
    stopTurn: (signal?: AbortSignal) => Promise<boolean>;
    dismissBanner: (signal?: AbortSignal) => Promise<object>;
    reconnect: () => void;
  }
  function serveSignIn(): SignIn {
    const held = new Map<string, string | undefined>();
    const daemon: SignIn = {
      steps: [],
      changes: [],
      releases: 'saved',
      pauses: 'saved',
      stopTurn: () => Promise.resolve(false),
      dismissBanner: () => Promise.resolve({ cancelled: false }),
      reconnect: () => undefined,
    };
    const failure = async (
      message: string,
      kind: 'unavailable' | 'deadline_exceeded' = 'unavailable',
    ): Promise<never> => {
      const { CanopyOperationError } = await import('@canopy/core-runtime');
      throw new CanopyOperationError({
        kind,
        message,
        retry: { kind: 'same_request' },
      });
    };
    const change = async (
      chatId: string,
      { kind, attemptId }: { kind: string; attemptId?: string },
      deadlineAt?: string,
    ): Promise<object> => {
      daemon.changes.push({ chatId, kind, attemptId, deadlineAt });
      if (kind === 'pause') {
        daemon.steps.push(`pause ${chatId}`);
        if (daemon.pauses === 'refused for chat-2' && chatId === 'chat-2')
          return failure('The sign-in pause was not saved.');
        held.set(chatId, attemptId);
        if (daemon.pauses === 'never answered')
          return failure(
            'The daemon did not answer in time.',
            'deadline_exceeded',
          );
        return { attemptId };
      }
      if (daemon.releases === 'unreachable') return failure('Not reachable.');
      const before = held.get(chatId);
      if (kind === 'stop' || attemptId === before) held.delete(chatId);
      if (before !== undefined && !held.has(chatId))
        daemon.steps.push(`let go ${chatId}`);
      if (daemon.releases === 'reply lost') {
        daemon.releases = 'saved';
        return failure('The reply was lost.');
      }
      return { attemptId: before ?? null };
    };
    fake('../canopy-runtime/electron-daemon-access', {
      onElectronDaemonLeaseActive: (listener: () => void): (() => void) => {
        const earlier = daemon.reconnect;
        daemon.reconnect = (): void => {
          earlier();
          listener();
        };
        return () => undefined;
      },
    });
    fake('../canopy-runtime/daemon-chat-scope-owner', {
      daemonServesChatScope: () => true,
    });
    fake('../canopy-runtime/daemon-chat-session', {
      openDaemonChatSession: () =>
        Promise.resolve({
          instruction: (
            operation: string,
            params: {
              chatId: string;
              change: { kind: string; attemptId?: string };
            },
            options?: { metadata?: { deadlineAt?: string } },
          ): Promise<object> =>
            operation === 'core.terminal.claude.launch.settle'
              ? Promise.resolve({
                  applied: false,
                  superseded: false,
                  chat: { chatStartedPending: false, chatStartedFired: true },
                })
              : change(
                  params.chatId,
                  params.change,
                  options?.metadata?.deadlineAt,
                ),
        }),
    });
    fake('../canopy-runtime/daemon-chat-sessions-route', {
      stopDaemonChatRetry: (
        _at: unknown,
        _options?: unknown,
        limit?: { signal: AbortSignal },
      ): Promise<boolean> => {
        daemon.steps.push('stop turn');
        return daemon.stopTurn(limit?.signal);
      },
      cancelDaemonChatTransientRetry: (
        _at: unknown,
        _options?: unknown,
        limit?: { signal: AbortSignal },
      ): Promise<object> => daemon.dismissBanner(limit?.signal),
    });
    mockMainStop = (): Promise<boolean> => {
      daemon.steps.push('stop turn here');
      return Promise.resolve(false);
    };
    fake('../ipc/register', {
      registerIpcHandler: (channel: string, handler: unknown): void => {
        handlers.set(channel, handler);
      },
    });
    return daemon;
  }
  const handlers = new Map<string, unknown>();

  async function stopInWindow(req: object = target): Promise<unknown> {
    const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
    if (!handlers.has(IPC_CHANNELS.chatCancel)) {
      const { registerChatHandlers } = await import('../ipc/chat');
      Reflect.apply(registerChatHandlers, undefined, [
        { getMainWindow: (): null => null },
        {
          resolveCaller: (): object => ({
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-web-contents:1',
            authorityId: 'local-desktop',
            interfaceKind: 'desktop',
            grants: ['core.chat.write'],
          }),
        },
      ]);
    }
    const stop = handlers.get(IPC_CHANNELS.chatCancel);
    if (typeof stop !== 'function') throw new Error('No Stop handler.');
    const answer: unknown = await Reflect.apply(stop, undefined, [
      { sender: { id: 1 } },
      req,
    ]);
    return answer;
  }

  function runCodexTurn(app: App, chatId = 'chat-1'): () => number {
    let destroyed = 0;
    openTurn(app, { chatId }, 'codex', () => {
      destroyed += 1;
    });
    return () => destroyed;
  }

  async function signIn(
    { sessions }: App,
    attemptId = 'attempt-1',
  ): Promise<number> {
    const gate = sessions.pauseCodexSessionsForAuthentication(attemptId);
    try {
      return await gate.paused;
    } finally {
      gate.release();
    }
  }

  async function eventually(check: () => Promise<boolean>): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Timed out.');
  }

  beforeEach(() => handlers.clear());

  it('stops its turn and holds it, also while its Resume is refused, until a person stops it, even while the service is away', async () => {
    const daemon = serveSignIn();
    await inProcess(async (app) => {
      const { registry, resume, sessions } = app;
      const destroyed = runCodexTurn(app);
      expect(await signIn(app)).toBe(1);
      expect(destroyed()).toBe(1);
      expect(await registry.readUsageLimitedChats(true)).toEqual([
        expect.objectContaining({
          ...target,
          resumeReason: 'provider_sign_in',
          authenticationAttemptId: 'attempt-1',
        }),
      ]);
      expect(
        await resume.handleResumeUsageLimitedChats(
          { targets: [target] },
          () => null,
          {
            attemptId: 'attempt-1',
            userMessageId: 'resume-1',
            onDispatched: () => undefined,
          },
        ),
      ).toMatchObject({ resumedCount: 0, failedTargets: [target] });
      expect(daemon.steps).toEqual(['pause chat-1']);
      expect(await sessions.suppressCodexAuthenticationRecovery(target)).toBe(
        true,
      );
      expect(await registry.readUsageLimitedChats(true)).toEqual([]);
      expect(daemon.steps).toEqual(['pause chat-1', 'let go chat-1']);

      runCodexTurn(app);
      const open = sessions.pauseCodexSessionsForAuthentication('attempt-2');
      try {
        expect(await open.paused).toBe(1);
        daemon.releases = 'unreachable';
        expect(await sessions.suppressCodexAuthenticationRecovery(target)).toBe(
          false,
        );
        expect(await registry.readUsageLimitedChats(true)).toHaveLength(1);
        daemon.releases = 'saved';
        daemon.reconnect();
        await eventually(
          async () => (await registry.readUsageLimitedChats(true)).length === 0,
        );
        expect(daemon.steps.at(-1)).toBe('let go chat-1');
        expect(daemon.changes.at(-1)).toMatchObject({
          kind: 'release',
          chatId: 'chat-1',
          attemptId: 'attempt-2',
        });
      } finally {
        open.release();
      }
    });
  });

  it.each(['refused for chat-2', 'never answered'] as const)(
    'stops no turn and holds no chat when its pause is %s, and the next sign-in pauses them',
    async (pauses) => {
      const daemon = serveSignIn();
      await inProcess(async (app) => {
        const turns = [runCodexTurn(app), runCodexTurn(app, 'chat-2')];
        daemon.pauses = pauses;
        const attempt = signIn(app);
        await expect(attempt).rejects.toBeInstanceOf(Error);
        if (pauses === 'never answered') {
          const pause = daemon.changes.find(({ kind }) => kind === 'pause');
          expect(Date.parse(pause?.deadlineAt ?? '')).not.toBeNaN();
        } else {
          await expect(attempt).rejects.toThrow(
            'The sign-in pause was not saved.',
          );
          await eventually(() =>
            Promise.resolve(
              daemon.changes.filter(({ kind }) => kind === 'release').length ===
                2,
            ),
          );
          expect(
            daemon.changes
              .filter(({ kind }) => kind === 'release')
              .map(({ chatId }) => chatId)
              .sort(),
          ).toEqual(['chat-1', 'chat-2']);
        }
        await eventually(() =>
          Promise.resolve(daemon.steps.includes('let go chat-1')),
        );
        expect(turns.map((destroyed) => destroyed())).toEqual([0, 0]);
        expect(await app.registry.readUsageLimitedChats(true)).toEqual([]);
        daemon.pauses = 'saved';
        expect(await signIn(app, 'attempt-2')).toBe(2);
        expect(turns.map((destroyed) => destroyed())).toEqual([1, 1]);
      });
    },
  );

  it('is let go by Stop in the window, but not by a Stop of one message or in a view that can only read', async () => {
    const daemon = serveSignIn();
    await inProcess(async (app) => {
      runCodexTurn(app);
      expect(await signIn(app)).toBe(1);
      const { SHARED_CONTAINER_VIEWER_PROJECT_ID } =
        await import('@canopy/desktop-shared/types');
      daemon.stopTurn = (): Promise<boolean> => Promise.resolve(true);
      expect(
        await stopInWindow({ ...target, expectedUserMessageId: 'user-1' }),
      ).toEqual({ outcome: 'stop_requested' });
      await expect(
        stopInWindow({
          ...target,
          projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
        }),
      ).rejects.toThrow('read-only');
      expect(daemon.steps).toEqual(['pause chat-1', 'stop turn']);
      expect(await app.registry.readUsageLimitedChats(true)).toHaveLength(1);
      daemon.stopTurn = (): Promise<boolean> => Promise.resolve(false);
      expect(await stopInWindow()).toEqual({});
      expect(daemon.steps.at(-1)).toBe('let go chat-1');
      expect(await app.registry.readUsageLimitedChats(true)).toEqual([]);
    });
  });

  it.each<[string, Partial<SignIn>, boolean, string[]]>([
    ['is answered', {}, false, ['stop turn', 'let go chat-1']],
    [
      'does not arrive',
      {
        stopTurn: (): Promise<never> =>
          Promise.reject(new Error('Not arrived.')),
      },
      false,
      ['stop turn', 'let go chat-1'],
    ],
    [
      'loses the reply that let it go',
      { releases: 'reply lost' },
      false,
      ['stop turn', 'let go chat-1'],
    ],
    [
      'stops a turn that runs here',
      { releases: 'reply lost' },
      true,
      ['stop turn here', 'stop turn', 'let go chat-1'],
    ],
  ])(
    'never has the message it held back stopped by the Stop that lets it go, when that Stop %s',
    async (_name, stop, runsHere, steps) => {
      const daemon = serveSignIn();
      await inProcess(async (app) => {
        runCodexTurn(app);
        expect(await signIn(app)).toBe(1);
        if (runsHere) runCodexTurn(app);
        daemon.steps = [];
        Object.assign(daemon, stop);
        if (_name === 'does not arrive')
          await expect(stopInWindow()).rejects.toThrow('Not arrived.');
        else
          await expect(stopInWindow()).resolves.toEqual(
            runsHere ? { outcome: 'turn_not_active' } : {},
          );
        if (stop.releases === 'reply lost')
          expect(daemon.changes.map(({ kind }) => kind)).toEqual([
            'pause',
            'stop',
            'stop',
          ]);
        else expect(await app.registry.readUsageLimitedChats(true)).toEqual([]);
        expect(daemon.steps).toEqual(steps);
      });
    },
  );

  it.each([
    ['stopping its turn and its banner', true, 'rejected'],
    ['only its banner', false, 'fulfilled'],
  ] as const)(
    'is let go after 20 seconds when the service never answers %s',
    async (_name, stopHangs, status) => {
      const daemon = serveSignIn();
      const limits: AbortController[] = [];
      const given: (AbortSignal | undefined)[] = [];
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const limited = jest
        .spyOn(AbortSignal, 'timeout')
        .mockImplementation((ms) => {
          if (ms !== 20_000) return timeout(ms);
          const limit = new AbortController();
          limits.push(limit);
          return limit.signal;
        });
      const hang = (signal?: AbortSignal): Promise<never> => {
        given.push(signal);
        return new Promise(() => undefined);
      };
      try {
        await inProcess(async (app) => {
          runCodexTurn(app);
          expect(await signIn(app)).toBe(1);
          daemon.dismissBanner = hang;
          if (stopHangs) daemon.stopTurn = hang;
          const pressed = Promise.allSettled([stopInWindow()]);
          await eventually(() =>
            Promise.resolve(given.length === (stopHangs ? 2 : 1)),
          );
          expect(daemon.steps).not.toContain('let go chat-1');
          for (const limit of limits) limit.abort();
          expect(await pressed).toEqual([expect.objectContaining({ status })]);
          expect(limits).toHaveLength(1);
          expect(await pressed).toEqual([
            stopHangs
              ? { status, reason: new Error('The outcome is unknown.') }
              : { status, value: {} },
          ]);
          expect(given.every((signal) => signal?.aborted)).toBe(true);
          expect(daemon.steps.at(-1)).toBe('let go chat-1');
          expect(await app.registry.readUsageLimitedChats(true)).toEqual([]);
        });
      } finally {
        limited.mockRestore();
      }
    },
  );
});

describe('a Resume that waited on one account of the account proxy', () => {
  interface Pinned {
    live: boolean;
    stored: object;
    routes: () => Promise<boolean>;
    serves: boolean;
    send: (request: ChatSendMessageRequest) => Promise<void>;
    sent: { connectionId: string; request: ChatSendMessageRequest }[];
    tail: string[];
  }
  let asked: object[] = [];

  function servePinned(): Pinned {
    asked = [];
    const pinned: Pinned = {
      live: true,
      stored: storedSession,
      routes: () => Promise.resolve(true),
      serves: true,
      send: () => Promise.resolve(),
      sent: [],
      tail: ['user-1'],
    };
    fake('../services/chat-state-construction-gate', {
      isChatStateConstructionAdmitted: () => false,
    });
    fake('../services/session-chat-scope-reads', {
      readSessionChatScope: () =>
        Promise.resolve({
          tabsFile: {
            ...storedScope.tabsFile,
            tabs: storedScope.tabsFile.tabs.map((tab) => ({
              ...tab,
              approvalMode: 'full-access',
            })),
          },
        }),
    });
    fake('../canopy-runtime/daemon-chat-work', {
      readDaemonStartingTurns: () => Promise.resolve(NO_TURNS),
    });
    fake('../canopy-runtime/daemon-chat-hosted-turn-settings', {
      readHostedTurnSettings: () => Promise.resolve(pinned.stored),
    });
    fake('../services/main-hosted-host-chat', {
      hasMainHostedLiveSession: () => pinned.live,
      readMainHostedHostChat: (...args: unknown[]): unknown =>
        pinned.live
          ? Promise.resolve({
              tab: { id: target.chatId, providerType: 'claude' },
              options: { providerType: 'claude', model: 'claude-sonnet-4-5' },
            })
          : Reflect.apply(
              jest.requireActual<typeof HostChatModule>(
                '../services/main-hosted-host-chat',
              ).readMainHostedHostChat,
              undefined,
              args,
            ),
      readMainHostedChatTail: () =>
        Promise.resolve(
          pinned.tail.map((id, index) => ({
            id,
            role: 'user',
            userMessageSource: 'human',
            timestamp: index + 1,
            blocks: [{ type: 'text', text: 'Question' }],
          })),
        ),
    });
    fake('../account-proxy/routing', {
      previewAccountProxySessionRoute: (route: object): Promise<boolean> => {
        asked.push(route);
        return pinned.routes();
      },
    });
    fake('../canopy-runtime/daemon-host-chat-send', {
      pinnedUsageResumeSender: () =>
        pinned.serves
          ? async (
              request: ChatSendMessageRequest,
              connectionId: string,
            ): Promise<void> => {
              pinned.sent.push({ connectionId, request });
              await pinned.send(request);
            }
          : undefined,
    });
    return pinned;
  }

  const pin = (
    { registry }: App,
    connectionId: string | undefined,
    detectedAt: number,
  ): Promise<void> =>
    registry.recordUsageLimitedChat({
      ...shutdownEntry(detectedAt, 'user-1', 'usage_limit'),
      ...(connectionId && { accountProxyConnectionId: connectionId }),
    });
  const pinnedItem = (detectedAt: number): ReturnType<typeof queuedResume> => ({
    ...queuedResume(detectedAt),
    providers: ['claude'],
    accountProxyConnectionId: 'proxy-1',
  });

  it.each([
    ['its session is still open', true],
    ['its session closed', false],
  ])(
    'continues once on the account recorded last, also after a restart, when %s',
    async (_name, live) => {
      const pinned = servePinned();
      pinned.live = live;
      for (const [index, connectionId] of ['proxy-1', 'proxy-2'].entries()) {
        await inProcess((app) => pin(app, connectionId, 10 + index));
        await inProcess(async (app) => {
          expect(await pressResume(app)).toEqual(RESUMED);
          expect(await app.registry.readUsageLimitedChats(true)).toEqual([]);
        });
        if (!live)
          expect(pinned.sent[0]?.request).not.toHaveProperty(
            'sessionApprovalRules',
          );
        expect(pinned.sent.splice(0)).toEqual([
          {
            connectionId,
            request: like({
              ...(live
                ? {}
                : {
                    sdkSessionId: STORED_SESSION,
                    providerType: 'claude',
                    approvalMode: 'full-access',
                  }),
              model: 'claude-sonnet-4-5',
              resumesInterruptedTurn: true,
            }),
          },
        ]);
        expect(asked.at(-1)).toMatchObject({
          requiredConnectionId: connectionId,
          harness: 'claude',
          sessionId: buildChatSessionKey(
            target.projectId,
            target.worktreeId,
            target.chatId,
          ),
        });
      }
      asked = [];
      await inProcess(async (app) => {
        await pin(app, undefined, 20);
        await pressResume(app);
      });
      expect([asked, pinned.sent, mockChat.sent, mockDaemonSends]).toEqual([
        [],
        [],
        [],
        [],
      ]);
    },
  );

  const fails = (message: string): Partial<Pinned> => ({
    routes: () => Promise.reject(new Error(message)),
  });
  it.each<[string, string, boolean, Partial<Pinned> | 'credits' | 'busy']>([
    [
      'that account is gone',
      PINNED_RESUME_UNAVAILABLE,
      false,
      { routes: (): Promise<boolean> => Promise.resolve(false) },
    ],
    [
      'AI Credits are chosen for all chats',
      PINNED_RESUME_AI_CREDITS,
      false,
      'credits',
    ],
    [
      'AI Credits are chosen for the chat',
      PINNED_RESUME_AI_CREDITS,
      false,
      {
        live: false,
        stored: {
          ...storedSession,
          stored: {
            ...storedSession.stored,
            aiCreditsRouting: {
              active: true,
              scope: 'persistent',
              activatedAt: Date.now(),
            },
          },
        },
      },
    ],
    [
      'the chat now uses the Claude login',
      PINNED_RESUME_NATIVE_SIGN_IN,
      false,
      fails(PINNED_RESUME_NATIVE_SIGN_IN),
    ],
    [
      'the chat now uses an account on another proxy',
      PINNED_RESUME_PINNED_ELSEWHERE,
      false,
      fails(
        'This chat is pinned to Work account on another account proxy. Nothing was sent to another account.',
      ),
    ],
    [
      'the chat runs a turn',
      'This chat is running a turn. Resume it again once that turn ends.',
      true,
      'busy',
    ],
    [
      'the saved session cannot be read',
      STORED_SESSION_UNREAD,
      true,
      { live: false, stored: { status: 'unread' } },
    ],
    [
      'the service never answered for its session',
      STORED_SESSION_UNREAD,
      true,
      {
        live: false,
        stored: {
          ...storedSession,
          stored: { providerType: 'claude' },
          answered: ['providerType', 'sessionApprovalRules'],
        },
      },
    ],
    [
      'nothing here can send on that account',
      'account proxy',
      true,
      { serves: false },
    ],
  ])(
    'waits and says why when %s, never naming another account, and then continues',
    async (_name, reason, held, blocked) => {
      const pinned = servePinned();
      await inProcess(async (app) => {
        const credits = await import('../agents/ai-credits-routing');
        const { ChatTurnBusyError } =
          await import('../services/chat-queue-service');
        await pin(app, 'proxy-1', 10);
        const entries = await app.registry.readUsageLimitedChats(true);
        const usual = { ...pinned };
        if (blocked === 'credits') credits.setAiCreditsRoutingModeCache('on');
        else if (blocked === 'busy')
          pinned.send = (): Promise<never> =>
            Promise.reject(new ChatTurnBusyError());
        else Object.assign(pinned, blocked);

        const says = saying(reason);
        const refused = await pressResume(app);
        expect(refused).toEqual({
          resumedCount: 0,
          failedTargets: [target],
          explanation: says,
          ...(held && { heldTargets: [target], refusalReason: says }),
        });
        expect(JSON.stringify(refused)).not.toContain('Work account');
        if (blocked !== 'busy') {
          const service = resumeQueue(app, () => 1_000);
          await service.enqueue([pinnedItem(10)]);
          await service.tick(
            async (entry) =>
              (await app.resume.pinnedResumeQueueWait(entry, target)) ?? true,
          );
          expect(service.snapshot().entries).toEqual([
            expect.objectContaining({ status: 'waiting', error: says }),
          ]);
        }
        expect(await app.registry.readUsageLimitedChats(true)).toEqual(entries);
        expect(pinned.sent.length > 0).toBe(blocked === 'busy');
        expect(pinned.sent).toHaveLength(blocked === 'busy' ? 1 : 0);
        if (!pinned.serves) expect(asked).toEqual([]);
        expect([mockChat.sent, mockDaemonSends]).toEqual([[], []]);

        credits.setAiCreditsRoutingModeCache('off');
        Object.assign(pinned, usual, { sent: [] });
        expect(
          await app.resume.pinnedResumeQueueWait(pinnedItem(10), target),
        ).toBeUndefined();
        expect(await pressResume(app)).toEqual(RESUMED);
        expect(pinned.sent).toEqual([
          expect.objectContaining({ connectionId: 'proxy-1' }),
        ]);
      });
    },
  );

  it('sends nothing for a queued Resume whose account changed, or over a message sent since', async () => {
    const pinned = servePinned();
    await inProcess(async (app) => {
      await pin(app, 'proxy-2', 10);
      const service = resumeQueue(app, () => 1_000);
      await service.enqueue([pinnedItem(10)]);
      await service.tick();
      expect(service.snapshot().entries).toEqual([
        expect.objectContaining({ status: 'skipped' }),
      ]);
      pinned.tail = ['user-1', 'resume-original', 'later'];
      const result = await app.resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
        'resume-original',
      );
      expect(result.resumedCount).toBe(0);
      expect(pinned.sent).toEqual([]);
    });
  });

  const FIRST = 'resume-first';
  interface LostStart {
    readonly retries: boolean;
    readonly restarts?: true;
    readonly refused?: true;
    readonly withdrawn?: true;
    readonly stop?: 'while starting' | 'while ending';
    readonly endReplyLost?: true;
    readonly proofReplyLost?: true;
    readonly unproven?: 'older service' | 'may have run';
  }

  function serveLostStart(lost: LostStart): {
    starts: string[];
    events: string[];
    checks: (() => void)[];
    stopped: () => Promise<boolean> | undefined;
    send: (request: ChatSendMessageRequest) => Promise<void>;
  } {
    const starts: string[] = [];
    const events: string[] = [];
    const checks: (() => void)[] = [];
    let ended = false;
    let proven = false;
    let stop: Promise<boolean> | undefined;
    async function send(request: ChatSendMessageRequest): Promise<void> {
      const route =
        await import('../canopy-runtime/daemon-chat-provider-event-route');
      const { CanopyClientError } = await import('@canopy/core-client');
      const { CanopyOutcomeUnknownError } =
        await import('@canopy/core-client/outcome');
      const { stopMainHostedSend } = await import('../services/chat-service');
      const { REPLAY_PROBE_ROOT_ID } =
        await import('../canopy-runtime/daemon-chat-send-launch');
      const id = request.userMessageId;
      const first = id === FIRST;
      const launchReceipt = {
        attemptRef: `attempt-${id}`,
        admissionGeneration: 1,
      };
      const run = {
        ...launchReceipt,
        disposition: 'main_hosted',
        turnRunId: `run-${id}`,
        durableRevision: 2,
      };
      const press = (): void => {
        stop = stopMainHostedSend(target, id, false, { withdrawWaiting: true });
      };
      const refuse = (
        details: Record<string, string | boolean>,
      ): Promise<never> =>
        Promise.reject(
          new CanopyClientError({
            kind: 'conflict',
            code: 'core.chat.turn.launch.refused',
            message: 'The chat turn launch was refused.',
            details,
            retry: { kind: 'never' },
          }),
        );
      let claims = 0;
      const answers: Record<
        string,
        (params: Record<string, unknown>) => Promise<unknown>
      > = {
        'core.chat.message.send': ({ commandId }) =>
          Promise.resolve({
            commandId,
            messageId: id,
            revision: 1,
            outcome: first && ended ? 'already_applied' : 'applied',
            ...(!(first && ended) && { queued: false }),
            launchReceipt,
          }),
        'core.chat.turn.cancel': ({ attempt }): Promise<unknown> => {
          const veto = ended;
          const user = veto || lost.stop === 'while starting';
          if (!lost.refused)
            checks.push((): void => {
              expect(attempt).toMatchObject({
                ...launchReceipt,
                ...(veto && { turnRunId: run.turnRunId }),
                stopRequestId: `${user ? 'chat-stop' : 'chat-withdraw'}:${launchReceipt.attemptRef}`,
                ...(!user && { unlessQueued: true }),
              });
              if (user) expect(attempt).not.toHaveProperty('unlessQueued');
            });
          events.push(
            veto ? 'veto' : lost.withdrawn ? 'withdraw' : 'not_found',
          );
          if (ended) proven = false;
          if (lost.withdrawn) ended = true;
          return Promise.resolve({
            attemptStop: ended ? 'stopped' : 'not_found',
          });
        },
        'core.chat.turn.launch': ({ receipt, intent }): Promise<unknown> => {
          checks.push((): void => expect(receipt).toEqual(launchReceipt));
          if (!first) {
            events.push('launch');
            return Promise.resolve(run);
          }
          if (lost.refused) return refuse({ reason: 'not_first' });
          if (!ended) {
            claims += 1;
            if (claims > 2) {
              events.push('recovered');
              return Promise.resolve(run);
            }
            events.push('lost');
            if (claims === 2 && lost.stop === 'while starting') press();
            return Promise.reject(new CanopyOutcomeUnknownError());
          }
          checks.push((): void =>
            expect(intent).toMatchObject({ cwdRootId: REPLAY_PROBE_ROOT_ID }),
          );
          if (lost.proofReplyLost && !events.includes('lost proof')) {
            events.push('lost proof');
            return Promise.reject(new CanopyOutcomeUnknownError());
          }
          events.push('probe');
          if (lost.withdrawn)
            return refuse({
              reason: 'stopped_before_handoff',
              claimState: 'stopped',
              ...(lost.stop
                ? { cancelledByUser: true }
                : { automaticWithdrawal: true }),
            });
          if (lost.stop || lost.unproven === 'may have run')
            return Promise.resolve({ ...run, disposition: 'accepted' });
          return refuse({
            reason: 'intent_changed',
            claimState: 'ended',
            ...(proven && { promptNotHandedOver: true }),
          });
        },
        'core.chat.turn.endInProcess': ({
          outcome,
          promptNotHandedOver,
          turnRunId,
          _meta,
        }): Promise<unknown> => {
          if (!first) return Promise.resolve({ disposition: 'ended' });
          events.push(ended ? 'repeat end' : 'end');
          if (!lost.refused)
            checks.push((): void => {
              expect(turnRunId).toBe(run.turnRunId);
              expect(outcome).toBe(
                lost.stop === 'while starting' ? 'cancelled' : 'failed',
              );
              expect(promptNotHandedOver).toBe(true);
              expect(_meta).toEqual({
                idempotencyKey: `chat-turn:${target.chatId}:${FIRST}:withdraw:${run.turnRunId}`,
              });
            });
          if (ended) return Promise.resolve({ disposition: 'already_settled' });
          ended = true;
          proven =
            !lost.unproven &&
            outcome === 'failed' &&
            promptNotHandedOver === true;
          if (lost.stop === 'while ending') press();
          return lost.endReplyLost
            ? Promise.reject(new CanopyOutcomeUnknownError())
            : Promise.resolve({ disposition: 'ended' });
        },
      };
      const instruction = (
        name: string,
        params: Record<string, unknown>,
      ): Promise<unknown> => {
        if (name === 'core.chat.message.send')
          events.push(first && ended ? 'replay' : 'send');
        const answer = answers[name];
        if (!answer) throw new Error(name);
        return answer(params);
      };
      const turn = route.openMainHostedTurn(request, {
        takesPromptNotHandedOver: true,
        connect: () => Promise.resolve({ instruction }),
        intent: () => Promise.resolve(launchIntent),
      });
      try {
        const opened = await turn.open(request, false, 'usage-resume');
        if (opened.alreadyAccepted) return;
        await turn.claim();
        turn.notePromptSent();
        starts.push(id);
      } finally {
        const outcome = lost.refused && first ? 'withdrawn' : 'failed';
        if (turn.promptStored)
          await route.closeMainHostedTurn(
            turn,
            turn.isClaimed ? 'completed' : outcome,
          );
        else route.forgetMainHostedTurn(turn);
      }
    }
    return { starts, events, checks, stopped: () => stop, send };
  }

  it.each<[string, LostStart]>([
    ['it never started', { retries: true }],
    [
      'it never started, found after a restart',
      { retries: true, restarts: true },
    ],
    ['the reply that ended it was lost', { retries: true, endReplyLost: true }],
    [
      'the proof of withdrawal was lost',
      { retries: true, proofReplyLost: true },
    ],
    [
      'it was withdrawn before it started',
      { retries: true, restarts: true, withdrawn: true },
    ],
    [
      'its start was refused and it was withdrawn',
      { retries: true, refused: true, withdrawn: true },
    ],
    [
      'its start was refused, but not withdrawn',
      { retries: false, refused: true },
    ],
    [
      'the person stopped it while it started',
      { retries: false, stop: 'while starting' },
    ],
    [
      'the person stopped it before a restart',
      { retries: false, stop: 'while starting', restarts: true },
    ],
    [
      'the person stopped it before it was taken',
      {
        retries: false,
        stop: 'while starting',
        restarts: true,
        withdrawn: true,
      },
    ],
    [
      'the person stopped it while it ended',
      { retries: false, stop: 'while ending' },
    ],
    [
      'an older background service cannot say',
      { retries: false, restarts: true, unproven: 'older service' },
    ],
    [
      'it may have run',
      { retries: false, restarts: true, unproven: 'may have run' },
    ],
  ])(
    'sends again, once, only when its first try is known not to have started: %s',
    async (_name, lost) => {
      const pinned = servePinned();
      const daemon = serveLostStart(lost);
      const resumeFirst = ({
        resume,
      }: App): ReturnType<typeof ResumeModule.handleResumeUsageLimitedChats> =>
        resume.handleResumeUsageLimitedChats(
          { targets: [target] },
          () => null,
          FIRST,
        );
      await inProcess((app) => pin(app, 'proxy-1', 10));
      if (lost.restarts)
        await inProcess(async (app) => {
          pinned.send = (): Promise<never> =>
            Promise.reject(new Error('The app stopped here.'));
          await resumeFirst(app);
          const request = pinned.sent.splice(0)[0]?.request;
          if (!request) throw new Error('No pinned request.');
          const { withPinnedUsageResumeSend } =
            await import('../canopy-runtime/daemon-host-chat-send');
          await expect(
            withPinnedUsageResumeSend(request, () => daemon.send(request)),
          ).rejects.toBeInstanceOf(Error);
        });
      await inProcess(async (app) => {
        pinned.send = daemon.send;
        if (lost.proofReplyLost) {
          await resumeFirst(app);
          expect(daemon.starts).toEqual([]);
          expect(
            pinned.sent.map(({ request }) => request.userMessageId),
          ).toEqual([FIRST]);
          pinned.send = async (request): Promise<void> => {
            if (request.userMessageId === FIRST) {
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
            await daemon.send(request);
          };
        }
        const result = await resumeFirst(app);
        if (lost.stop) expect(await daemon.stopped()).toBe(true);
        expect(result).toMatchObject(
          lost.retries ? RESUMED : { resumedCount: 0, failedTargets: [target] },
        );
        const tries = pinned.sent.map(({ connectionId, request }) => {
          expect(connectionId).toBe('proxy-1');
          return request.userMessageId;
        });
        expect(tries).toEqual(
          lost.proofReplyLost
            ? [FIRST, FIRST, expect.not.stringMatching(FIRST)]
            : lost.retries
              ? [FIRST, expect.not.stringMatching(FIRST)]
              : [FIRST],
        );
        expect(daemon.starts).toEqual(tries.slice(lost.proofReplyLost ? 2 : 1));
        expect(daemon.checks.length).toBeGreaterThan(0);
        for (const check of daemon.checks) check();
        if (lost.endReplyLost) expect(daemon.events).toContain('repeat end');
        if (lost.proofReplyLost)
          expect(daemon.events).toEqual([
            'send',
            'lost',
            'lost',
            'not_found',
            'recovered',
            'end',
            'lost proof',
            'probe',
            'send',
            'launch',
          ]);
        expect(await app.registry.readUsageLimitedChats(true)).toHaveLength(
          lost.retries ? 0 : 1,
        );
      });
    },
  );
});

describe('a Resume the background service runs', () => {
  type Reason = NonNullable<UsageLimitedChatEntry['resumeReason']>;
  type Press = Reason | 'bot_task_restart' | 'auth_recovery';
  interface Sent extends Record<string, unknown> {
    messageId?: string;
  }
  interface Service {
    stored: HostedTurnSettings;
    payer: CoreChatTurnBillingSource | 'unread';
    ownKey: boolean;
    signedIn: string | null;
    login: string | undefined;
    tail: PersistedChatMessage[];
    readTail: () => void;
    turns: object;
    chats: object;
    mode: 'ask' | 'full-access';
  }
  const ME = 'me@example.com';
  const OTHER = 'you@example.com';
  const NOT_NOW = 'No daemon in this golden.';
  const BILLING = ['aiCreditsRouting', 'subscriptionBillingOverride'] as const;
  const credits = {
    active: true,
    scope: 'persistent' as const,
    activatedAt: 5,
  };
  const settings = (
    choice: Partial<
      Pick<PersistedChatTab, (typeof BILLING)[number] | 'deferredToolsAllowed'>
    > = {},
    unreadable: readonly (typeof BILLING)[number][] = [],
  ): HostedTurnSettings => ({
    status: 'read',
    stored: {
      providerType: 'claude',
      sdkSessionId: STORED_SESSION,
      deferredToolsAllowed: false,
      ...choice,
    },
    answered: [
      'providerType',
      'sdkSessionId',
      'sessionApprovalRules',
      'deferredToolsAllowed',
      ...BILLING.filter((field) => !unreadable.includes(field)),
    ],
    unreadable: [...unreadable],
  });
  const question = (id: string, timestamp = 1): PersistedChatMessage => ({
    id,
    role: 'user',
    userMessageSource: 'human',
    timestamp,
    blocks: [{ type: 'text', text: 'Question' }],
  });

  function serve(over: Partial<Service> = {}): Service {
    const service: Service = {
      stored: settings(),
      payer: 'subscription',
      ownKey: false,
      signedIn: ME,
      login: undefined,
      tail: [question('user-1')],
      readTail: () => undefined,
      turns: {},
      chats: {},
      mode: 'ask',
      ...over,
    };
    const authStatus = (): Promise<object> =>
      Promise.resolve({
        authenticated: service.signedIn !== null,
        accountLabel: null,
        detail: null,
        accountEmail: service.signedIn,
        accountKind: 'subscription',
      });
    const tab = { ...storedScope.tabsFile.tabs[0], approvalMode: service.mode };
    const tabsFile = { ...storedScope.tabsFile, tabs: [tab] };
    fake('../services/chat-state-construction-gate', {
      isChatStateConstructionAdmitted: () => false,
    });
    fake('../services/session-chat-scope-reads', {
      readSessionChatScope: () =>
        Promise.resolve({ tabsFile, ...service.chats }),
    });
    fake('../canopy-runtime/daemon-chat-work', {
      readDaemonStartingTurns: () =>
        Promise.resolve({ ...NO_TURNS, ...service.turns }),
    });
    fake('../canopy-runtime/daemon-chat-hosted-turn-settings', {
      readHostedTurnSettings: () => Promise.resolve(service.stored),
    });
    fake('../services/main-hosted-host-chat', {
      readMainHostedChatTail: () => {
        const { tail } = service;
        service.readTail();
        return Promise.resolve(tail);
      },
    });
    fake('../account-proxy/routing', {
      previewAccountProxySessionRoute: () => Promise.resolve(true),
    });
    fake('../canopy-runtime/daemon-message-login', {
      messageLogin: () => Promise.resolve({}),
    });
    fake('../canopy-runtime/electron-daemon-owner', {
      chatTurnPayer: () =>
        service.payer === 'unread'
          ? Promise.reject(new Error('Too late.'))
          : Promise.resolve(service.payer),
    });
    fake('../agents/user-supplied-credential', {
      hasUserSuppliedProviderCredential: () => service.ownKey,
    });
    fake('../auth/provider-auth-state', {
      getCachedClaudeAuthStatusObserved: authStatus,
      getCachedCodexAuthStatusObserved: authStatus,
      peekProviderAccountIdentity: () =>
        service.login && {
          providerAccountKey: `claude:${service.login}`,
          accountEmail: service.login,
          planType: null,
        },
    });
    fake('../canopy-runtime/daemon-chat-session', {
      openDaemonChatSession: () =>
        mockDaemon
          ? Promise.resolve(mockDaemon.client)
          : Promise.reject(new Error(NOT_NOW)),
    });
    fake('../project-discovery/runtime-state', {
      routeTaskChatSettingsRead: () =>
        Promise.resolve({ kind: 'settings_unserved' }),
    });
    fake('../services/served-chat-dispatch', {
      readServedChatDispatch: () =>
        Promise.resolve({
          kind: 'read',
          tab: {
            ...tab,
            ...(service.stored.status === 'read' && service.stored.stored),
          },
        }),
    });
    fake('../lib/stored-send-settings', {
      storedRouteFacts: async (): Promise<object> => {
        const { PICKED_ROUTE } =
          await import('../canopy-runtime/chat-send-route-facts');
        return {
          ...scope,
          deferredToolsAllowed: false,
          [PICKED_ROUTE]: 'daemon',
        };
      },
    });
    fake('../bots/bot-work-limit', {
      restartChatBotProjectId: () => Promise.resolve('bot-project'),
    });
    fake('../bots/bot-home', {
      assertBotTurnHomeAvailable: () => Promise.resolve(APP_ADVISOR_BOT_ID),
    });
    fake('../lib/resume-chat-reads', {
      readDaemonResumeChat: () =>
        Promise.resolve({
          version: 1,
          activeTabId: target.chatId,
          tabs: [{ ...tab, lastAcceptedUserMessageId: 'user-1' }],
        }),
    });
    return service;
  }

  const sent = (): Sent[] =>
    mockDaemonSends.map(({ params }): Sent => ({
      ...(typeof params === 'object' ? params : {}),
    }));
  const refusal = async (
    message: string,
    details: Record<string, string>,
    kind: 'failed_precondition' | 'conflict' = 'failed_precondition',
  ): Promise<Error> => {
    const { CanopyOperationError } =
      await import('@canopy/core-runtime/runtime/errors');
    return new CanopyOperationError({
      kind,
      code: 'core.chat.turn.launch.refused',
      message,
      details,
      retry: { kind: 'never' },
    });
  };
  const answering = async (
    answer: (sends: number) => Error | undefined,
  ): Promise<ChatSendMessageRequest[]> => {
    const chat = await import('../services/chat-service');
    const { isOwnUsageResume } =
      await import('../canopy-runtime/own-usage-resume');
    const requests: ChatSendMessageRequest[] = [];
    chat.setDaemonHostChatSend((request) => {
      expect(isOwnUsageResume(request)).toBe(true);
      requests.push(request);
      const refused = answer(requests.length);
      return refused ? Promise.reject(refused) : Promise.resolve(true);
    });
    return requests;
  };
  const ids = (requests: readonly ChatSendMessageRequest[]): string[] =>
    requests.map(({ userMessageId }) => userMessageId);

  const DETECTED_AT = 10;
  const record = (
    { registry }: App,
    resumeReason: Reason,
    extra: Partial<UsageLimitedChatEntry> = {},
  ): Promise<void> =>
    registry.recordUsageLimitedChat({
      ...shutdownEntry(DETECTED_AT, 'user-1', resumeReason),
      ...(resumeReason === 'provider_sign_in' && {
        authenticationAttemptId: 'attempt-1',
        usageResumeAccountEmail: ME,
      }),
      ...extra,
    });

  const serverSignIn: AuthDependencyFailure = {
    dependencyClass: 'mcp',
    dependencyId: 'server',
    displayName: 'Server',
    failureClass: 'expired',
    recovery: { kind: 'mcp_oauth', serverId: 'server', configId: 'config' },
  };
  const needsSignIn = async (
    account: { modelAccount?: string; modelAccountUnknown?: true } = {
      modelAccount: ME,
    },
    failure = serverSignIn,
    toolName = 'mcp__server__list_issues',
  ): Promise<void> => {
    const { stopTurnForAuthFailure } =
      await import('../lib/auth-failure-turn-stop');
    await stopTurnForAuthFailure({
      target,
      event: { type: 'canopy_auth_failure', failure },
      toolName,
      batchHasUnresolvedToolCalls: false,
      stopMainHosted: () => Promise.resolve(true),
      getWindow: () => null,
      ...account,
    });
  };
  const signIn = async (
    serverId = 'server',
    configId = 'config',
  ): Promise<string[]> => {
    const { resumeChatsAfterMcpOAuthSuccess } =
      await import('../lib/auth-failure-resume');
    return resumeChatsAfterMcpOAuthSuccess({
      serverId,
      configId,
      getWindow: () => null,
    });
  };
  const press = async (
    { resume }: App,
    how: Press,
    detectedAt = DETECTED_AT,
  ): Promise<number> => {
    if (how === 'auth_recovery')
      return (await signIn()).filter((outcome) => outcome === 'resumed').length;
    const { resumedCount } = await resume.handleResumeUsageLimitedChats(
      { targets: [target] },
      () => null,
      how === 'provider_sign_in'
        ? {
            attemptId: 'attempt-1',
            userMessageId: 'sign-in-resume',
            onDispatched: (): undefined => undefined,
          }
        : how === 'bot_task_restart'
          ? {
              restart: {
                provider: 'claude',
                detectedAt,
                userMessageId: 'user-1',
              },
            }
          : undefined,
    );
    return resumedCount;
  };

  it.each([
    ['usage came back', 'usage_limit', 'usage_limit'],
    ['the app restarted', 'app_shutdown', 'app_shutdown'],
    ['a restart, in a task a Bot started', 'bot_task_restart', 'app_shutdown'],
    ['a new provider sign-in', 'provider_sign_in', 'provider_sign_in'],
    ['a new sign-in of a tool', 'auth_recovery', 'auth_recovery'],
  ] as const)(
    'goes to it as the app’s own after %s, stays paused while refused, and then runs as the same message',
    async (_name, how, reason) => {
      serve();
      await inProcess(async (app) => {
        if (reason === 'auth_recovery') await needsSignIn();
        else await record(app, reason);
        const paused = await app.registry.readUsageLimitedChats(true);
        for (let presses = 0; presses < 2; presses += 1)
          expect(await press(app, how)).toBe(0);
        const [first, again] = sent();
        expect(sent()).toHaveLength(2);
        expect(mockDaemonSends[0]?.caller).toMatchObject({
          clientInstanceId: 'desktop-main:usage-resume',
        });
        expect(first).toMatchObject({
          chatId: target.chatId,
          hostSend: {
            feature: 'usage-resume',
            resumesInterruptedTurn: true,
            autoResume: { reason, resumesUserMessageId: 'user-1' },
          },
        });
        if (how === 'app_shutdown')
          expect(first?.hostSend).not.toHaveProperty('expectedAccount');
        expect(first?.hostSend).not.toHaveProperty(
          'requiredAccountProxyConnectionId',
        );
        expect(again).toMatchObject({
          messageId: first?.messageId,
          commandId: first?.commandId,
        });
        expect(await app.registry.readUsageLimitedChats(true)).toEqual(paused);
        const accepted = await answering(() => undefined);
        expect(await press(app, how)).toBe(1);
        expect(ids(accepted)).toEqual([first?.messageId]);
        expect(await app.registry.readUsageLimitedChats(true)).toEqual([]);
        expect(await press(app, how)).toBe(0);
        expect(accepted).toHaveLength(1);
        expect(mockChat.sent).toEqual([]);
      });
    },
  );

  const OTHER_ACCOUNT =
    'This reply was paused on another account than the one signed in now, so it was not continued. Nothing was sent. Sign in to that account, or send a message in the chat to continue.';
  const ACCOUNT_UNKNOWN =
    "It isn't known which account this reply was paused on, or which one is signed in now, so it was not continued. Nothing was sent. Send a message in the chat to continue.";
  const WOULD_SPEND_CREDITS =
    'AI Credits could pay for this reply now, so it was not continued. Nothing was sent. Send a message in the chat to continue.';
  const WOULD_USE_PROXY =
    'Your account proxy would pay for this reply now, so it was not continued. Nothing was sent. Send a message in the chat to continue.';
  const OTHER_PAYER =
    'This reply would not run on your own sign-in now, so it was not continued. Nothing was sent. Send a message in the chat to continue.';
  const PAYER_CHANGED =
    'What pays for this chat changed after this reply was paused, so it was not continued. Nothing was sent. Switch back to your own sign-in and the model you used, or send a message in the chat to continue.';
  const UNREAD =
    "This chat's settings cannot be read here yet. Send it a message first.";
  const onMe = { expectedAccount: `claude:${ME}` };
  const ownRequest = (
    reason: Reason | 'auth_recovery',
  ): ChatSendMessageRequest => ({
    ...target,
    userMessageId: 'resume-1',
    text: 'Continue',
    providerType: 'claude',
    resumesInterruptedTurn: true,
    initiationSource: 'automation',
    subscriptionBillingOverride: true,
    autoResume: {
      reason,
      resumesUserMessageId: 'user-1',
      resendsUserMessage: false,
    },
  });
  type Way = Reason | 'retry';
  interface Facts extends Partial<Service> {
    pausedOn?: string;
  }
  const signIns: Way[] = ['authentication', 'provider_sign_in'];
  const loginOnly: Way[] = [...signIns, 'retry'];
  const anyPayer: Way[] = [...loginOnly, 'usage_limit'];
  it.each<[string, Way[], Facts, string | object]>([
    ['the same account', signIns, { pausedOn: 'Me@Example.com' }, onMe],
    ['another account', signIns, { signedIn: OTHER }, OTHER_ACCOUNT],
    ['an unknown account', signIns, { pausedOn: '' }, ACCOUNT_UNKNOWN],
    ['nobody signed in', signIns, { signedIn: null }, ACCOUNT_UNKNOWN],
    [
      'another account',
      ['retry'],
      { signedIn: OTHER },
      'Your account or organization changed.',
    ],
    [
      'nobody signed in',
      ['retry'],
      { signedIn: null },
      "It isn't known which account is signed in now.",
    ],
    [
      'AI Credits chosen since',
      [...signIns, 'usage_limit', 'app_shutdown'],
      { stored: settings({ aiCreditsRouting: credits }) },
      WOULD_SPEND_CREDITS,
    ],
    [
      'AI Credits whose time is over',
      ['usage_limit'],
      {
        stored: settings({
          aiCreditsRouting: { ...credits, scope: 'session', resetsAt: 10 },
        }),
      },
      {},
    ],
    [
      'a billing choice that cannot be read',
      ['usage_limit'],
      { stored: settings({}, BILLING) },
      UNREAD,
    ],
    ['AI Credits', loginOnly, { payer: 'ai_credits' }, WOULD_SPEND_CREDITS],
    ['an account proxy', anyPayer, { payer: 'account_proxy' }, WOULD_USE_PROXY],
    ['a gateway', loginOnly, { payer: 'model_gateway' }, OTHER_PAYER],
    ['an own key', loginOnly, { ownKey: true }, OTHER_PAYER],
    ['nobody knows who', anyPayer, { payer: 'unread' }, UNREAD],
    [
      'the credits it already ran on',
      ['usage_limit'],
      { payer: 'ai_credits' },
      {},
    ],
    [
      'a payer nobody noted before a restart',
      ['app_shutdown'],
      { payer: 'account_proxy' },
      {},
    ],
  ])(
    'never moves a reply to another account or payer by itself: %s, after %j',
    async (_what, ways, { pausedOn = ME, ...over }, outcome) => {
      serve(over);
      await inProcess(async () => {
        const chat = await import('../services/chat-service');
        const own = await import('../canopy-runtime/own-usage-resume');
        const requestFor = (way: Way): ChatSendMessageRequest | undefined => {
          if (way !== 'retry')
            return own.asOwnUsageResume(ownRequest(way), pausedOn || undefined);
          const { autoResume, subscriptionBillingOverride, ...plain } =
            ownRequest('usage_limit');
          expect([autoResume, subscriptionBillingOverride]).toBeDefined();
          return own.ownRetryForDaemon(own.asOwnRetry(plain, pausedOn));
        };
        for (const way of ways) {
          mockDaemonSends.length = 0;
          const request = requestFor(way);
          if (!request) throw new Error('The retry was not marked.');
          await expect(
            chat.sendHostChatThroughDaemon(request, 'usage-resume', 'local'),
          ).rejects.toThrow(typeof outcome === 'string' ? outcome : NOT_NOW);
          expect(sent()).toMatchObject(
            typeof outcome === 'string' ? [] : [{ hostSend: outcome }],
          );
        }
      });
    },
  );

  it('retries a failed turn by itself only on its known account, not as a resume, and not once the chat moved on', async () => {
    serve();
    await inProcess(async () => {
      const chat = await import('../services/chat-service');
      const own = await import('../canopy-runtime/own-usage-resume');
      const retries = await import('../canopy-runtime/main-hosted-retries');
      const retry = (
        failedOn: string | undefined,
        wanted = true,
      ): Promise<void> | undefined => {
        const request = own.ownRetryForDaemon(
          own.asOwnRetry(
            {
              ...target,
              userMessageId: 'retry-1',
              text: 'Fix the build',
              providerType: 'claude',
              initiationSource: 'automation',
              botModeOrigins: [],
            },
            failedOn,
          ),
        );
        if (!request) return undefined;
        const send = async (): Promise<void> => {
          await chat.sendHostChatThroughDaemon(
            request,
            'usage-resume',
            'local',
          );
        };
        return retries.withRetrySend(request, () => wanted, send);
      };
      expect(retry(undefined)).toBeUndefined();
      await expect(retry(ME, false)).rejects.toThrow(
        'The chat moved on before the automatic retry was sent.',
      );
      expect(mockDaemonSends).toEqual([]);
      await expect(retry(ME)).rejects.toThrow(NOT_NOW);
      expect(sent().map(({ hostSend }) => hostSend)).toEqual([
        {
          feature: 'usage-resume',
          initiationSource: 'automation',
          resumesInterruptedTurn: true,
          botModeOrigins: [],
          ...onMe,
        },
      ]);
    });
  });

  it.each<[string, (() => Promise<Error>) | undefined, unknown]>([
    ['another account is signed in', undefined, OTHER_ACCOUNT],
    [
      'the service finds another account',
      (): Promise<Error> => refusal(OTHER_ACCOUNT, { reason: 'native_auth' }),
      OTHER_ACCOUNT,
    ],
    [
      'the service finds another payer',
      (): Promise<Error> => refusal(PAYER_CHANGED, { reason: 'native_auth' }),
      PAYER_CHANGED,
    ],
    [
      'an older service cannot check the account',
      async (): Promise<Error> => {
        const { CanopyOperationError } =
          await import('@canopy/core-runtime/runtime/errors');
        return new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'Unrecognized key.',
          retry: { kind: 'never' },
        });
      },
      saying('The background service is older than the app'),
    ],
    [
      'the usage limit is still there',
      (): Promise<Error> =>
        refusal('The turn did not start.', { reason: 'billing_usage_limit' }),
      undefined,
    ],
  ])(
    'stays paused on its account and says why when %s',
    async (_when, refuse, explanation) => {
      serve({ signedIn: refuse ? ME : OTHER });
      await inProcess(async (app) => {
        mockDaemonRefusal = await refuse?.();
        await record(app, 'authentication', { usageResumeAccountEmail: ME });
        const paused = await app.registry.readUsageLimitedChats(true);
        expect(await pressResume(app)).toMatchObject({
          resumedCount: 0,
          failedTargets: [target],
          ...(explanation !== undefined && { explanation }),
        });
        expect(mockDaemonSends).toHaveLength(refuse ? 1 : 0);
        expect(await app.registry.readUsageLimitedChats(true)).toEqual(paused);
      });
    },
  );

  it('remembers the account a reply paused for a sign-in ran on', async () => {
    const { withPausedAccount } =
      await import('../lib/usage-limited-chats-recording');
    const paused = shutdownEntry(1, 'user-1', 'provider_sign_in');
    expect(withPausedAccount(paused, () => ME)).toEqual({
      ...paused,
      usageResumeAccountEmail: ME,
    });
    expect(withPausedAccount(paused, () => undefined)).toEqual(paused);
    const quit = shutdownEntry(1, 'user-1');
    expect(withPausedAccount(quit, () => ME)).toEqual(quit);
  });

  it.each([
    ['never set them', undefined, true],
    ['turned them off', false, false],
  ])(
    'states the tools of a chat that %s, whatever the resume says',
    async (_what, saved, stated) => {
      serve({ stored: settings({ deferredToolsAllowed: saved }) });
      await inProcess(async () => {
        const chat = await import('../services/chat-service');
        const own = await import('../canopy-runtime/own-usage-resume');
        await expect(
          chat.sendHostChatThroughDaemon(
            own.asOwnUsageResume({
              ...ownRequest('usage_limit'),
              ...(saved === false && { deferredToolsAllowed: true }),
            }),
            'usage-resume',
            'local',
          ),
        ).rejects.toThrow(NOT_NOW);
        expect(sent()).toMatchObject([
          { launchIntent: { capabilities: { deferredToolsAllowed: stated } } },
        ]);
      });
    },
  );

  it('goes again once, as the same message, in the stricter approval mode the service allows', async () => {
    serve();
    await inProcess(async () => {
      const chat = await import('../services/chat-service');
      const own = await import('../canopy-runtime/own-usage-resume');
      mockDaemonRefusal = await refusal(
        "The chat's approval mode is stricter than this claim's.",
        { reason: 'approval_widened', approvalMode: 'ask' },
        'conflict',
      );
      await expect(
        chat.sendHostChatThroughDaemon(
          own.asOwnUsageResume({
            ...ownRequest('usage_limit'),
            approvalMode: 'full-access',
          }),
          'usage-resume',
          'local',
        ),
      ).rejects.toMatchObject({
        payload: { details: { reason: 'approval_widened' } },
      });
      expect(sent()).toMatchObject(
        ['full-access', 'ask'].map((mode) => ({
          messageId: 'resume-1',
          launchIntent: { approval: { mode } },
        })),
      );
    });
  });

  it.each(['app_shutdown', 'provider_sign_in', 'auth_recovery'] as const)(
    'goes again by itself, once and as a new message, only when the service confirms its tools went off as it started (%s)',
    async (how) => {
      serve({ stored: settings({ deferredToolsAllowed: true }) });
      const message =
        "This chat's tools were turned off as it started. Resume it again.";
      await inProcess(async (app) => {
        if (how === 'auth_recovery') await needsSignIn();
        else await record(app, how);
        const unconfirmed = await answering(() => new Error(message));
        await press(app, how);
        expect(unconfirmed).toHaveLength(1);
        const confirmed = await refusal(message, {
          reason: 'harness_unavailable',
        });
        const requests = await answering((count) =>
          count === 1 ? confirmed : undefined,
        );
        await press(app, how);
        expect(new Set(ids(requests)).size).toBe(2);
        expect(
          requests.map(({ deferredToolsAllowed }) => deferredToolsAllowed),
        ).toEqual([true, false]);
      });
    },
  );

  it.each([
    ['a copy of the request', 'host_send_unwired'],
    ['another feature', 'host_send_unwired'],
    ['a paired device', 'remote_host_send_unwired'],
    ['a request that came from a device', 'host_send_unwired'],
    ['another reason', 'host_send_unwired'],
  ])('gives no trust to %s', async (sender, reason) => {
    serve();
    await inProcess(async () => {
      const chat = await import('../services/chat-service');
      const own = await import('../canopy-runtime/own-usage-resume');
      const marked = own.asOwnUsageResume({
        ...ownRequest(
          sender === 'another reason' ? 'auth_recovery' : 'usage_limit',
        ),
        ...(sender === 'a request that came from a device' && {
          remoteInput: true,
        }),
      });
      await expect(
        chat.sendHostChatThroughDaemon(
          sender === 'a copy of the request' ? { ...marked } : marked,
          sender === 'another feature' ? 'watcher-delivery' : 'usage-resume',
          sender === 'a paired device' ? 'remote' : 'local',
        ),
      ).rejects.toMatchObject({ payload: { details: { reason } } });
      expect(mockDaemonSends).toEqual([]);
    });
  });

  it('sends nothing for a Bot’s restarted task whose record changed since', async () => {
    serve();
    await inProcess(async (app) => {
      await record(app, 'app_shutdown');
      const requests = await answering(() => undefined);
      expect(await press(app, 'bot_task_restart', DETECTED_AT - 1)).toBe(0);
      expect(requests).toEqual([]);
      expect(await app.registry.readUsageLimitedChats(true)).toHaveLength(1);
    });
  });

  describe('of a turn that ran in Ask in a chat now set to Full access', () => {
    const PAYER = {
      preferences: { aiCreditsRoutingMode: 'off' as const },
      now: (): number => 0,
      asked: [],
    };
    const messagesOf = async ({
      repository,
    }: Harness): Promise<readonly PersistedChatMessage[]> => {
      const { tabsFile } = await repository.getState(SCOPE, {
        chatIds: [target.chatId],
      });
      const tab = tabsFile.tabs.find(({ id }) => id === target.chatId);
      if (!tab) throw new Error('Expected the chat');
      return tab.messages;
    };
    const turnOf = async (
      { repository }: Harness,
      id: string | undefined,
    ): Promise<unknown[]> =>
      z
        .object({ records: z.array(z.looseObject({ messageId: z.string() })) })
        .parse(await repository.getTurnLaunchAttempts(SCOPE))
        .records.filter(({ messageId }) => messageId === id);
    const ranIn = (mode: string): unknown =>
      like({ intent: like({ approval: like({ mode }) }) });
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
    const interrupted =
      (sentBy: Partial<PersistedChatMessage>) =>
      async ({ repository }: Harness): Promise<void> => {
        await repository.transact(
          SCOPE,
          [
            {
              type: 'message.upserted',
              chatId: target.chatId,
              message: { ...question('user-1'), ...sentBy },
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
    const byAgent = interrupted({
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
    const byOutsideCaller = interrupted({ scopedCaller: true });

    const onService = (
      start: (daemon: Harness) => Promise<void>,
      reason: Reason,
      run: (app: App, daemon: Harness) => Promise<void>,
    ): Promise<void> =>
      withHostSendHarness(
        async (daemon) => {
          await daemon.repository.transact(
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
          await start(daemon);
          serve({ mode: 'full-access' });
          await inProcess(async (app) => {
            const { createCanopyClient: createClient } =
              await import('@canopy/core-client');
            mockDaemon = {
              client: await daemon.connect(createClient),
              folder: daemon.folder,
            };
            await record(app, reason);
            await run(app, daemon);
          });
        },
        {
          providerType: 'claude',
          ...(reason === 'provider_sign_in'
            ? { pausedOn: ME }
            : { payer: PAYER }),
        },
      );

    it.each<[string, string, (daemon: Harness) => Promise<void>, Reason]>([
      ["a schedule's turn", 'a quit', bySchedule, 'app_shutdown'],
      ["a schedule's turn", 'a usage limit', bySchedule, 'usage_limit'],
      [
        "a schedule's turn",
        'a failed provider sign-in',
        bySchedule,
        'provider_sign_in',
      ],
      ["an agent's message", 'a quit', byAgent, 'app_shutdown'],
    ])(
      'goes on with %s after %s once, in Ask, and a second press sends nothing',
      async (_whose, _why, start, reason) => {
        await onService(start, reason, async (app, daemon) => {
          const before = daemon.binds.length;
          expect(await press(app, reason)).toBe(1);
          expect(sent()).toMatchObject(
            ['full-access', 'ask'].map((mode) => ({
              launchIntent: { approval: { mode } },
            })),
          );
          const resumed = (await messagesOf(daemon)).filter(
            ({ autoResume }) => autoResume !== undefined,
          );
          expect(resumed).toHaveLength(1);
          expect(await turnOf(daemon, resumed[0]?.id)).toEqual([ranIn('ask')]);
          expect(daemon.binds).toHaveLength(before + 1);
          expect(await app.registry.readUsageLimitedChats(true)).toEqual([]);
          expect(await press(app, reason)).toBe(0);
          expect(mockDaemonSends).toHaveLength(2);
          expect(daemon.binds).toHaveLength(before + 1);
        });
      },
    );

    const byOutsideAgent = interrupted({
      userMessageSource: 'agent',
      agentSent: {
        kind: 'external_agent',
        connectionId: '0b9f3c2e-7d41-4c55-9a7e-2f1e6d8b4a10',
        clientName: 'Portal agent',
        verified: false,
        userId: '5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f',
      },
    });

    it.each([
      ['an outside caller', byOutsideCaller, CORE_CHAT_RESUME_NOT_HERE_MESSAGE],
      [
        'an outside agent nobody can confirm',
        byOutsideAgent,
        CORE_CHAT_RESUME_AGENT_UNCONFIRMED_MESSAGE,
      ],
    ] as const)(
      'says why a message from %s is not resumed, and takes and runs one typed next',
      async (_whose, start, refusalReason) => {
        await onService(start, 'app_shutdown', async (app, daemon) => {
          const before = daemon.binds.length;
          expect(await pressResume(app)).toMatchObject({
            resumedCount: 0,
            refusalReason,
          });
          expect(mockDaemonSends.length).toBeGreaterThan(0);
          expect(daemon.binds).toHaveLength(before);
          expect(
            (await messagesOf(daemon)).filter(({ role }) => role === 'user'),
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
          const turns = await turnOf(daemon, 'user-typed');
          expect(turns).toEqual([ranIn('full-access')]);
          expect(turns).toEqual([like({ state: 'accepted' })]);
        });
      },
    );
  });

  describe('on one account of the account proxy', () => {
    const throughProxy = async (
      request: ChatSendMessageRequest,
    ): Promise<void> => {
      const chat = await import('../services/chat-service');
      await chat.dispatchLocalWorktreeChatMessage(
        request,
        undefined,
        false,
        true,
        'usage-resume',
        undefined,
        'proxy-1',
      );
    };
    const pinned = async (
      send: (request: ChatSendMessageRequest) => Promise<void>,
    ): Promise<string[]> => {
      const seam = await import('../canopy-runtime/daemon-host-chat-send');
      const connections: string[] = [];
      seam.servePinnedUsageResume((request, connectionId) => {
        connections.push(connectionId);
        return send(request);
      });
      return connections;
    };
    const proxied = { accountProxyConnectionId: 'proxy-1' };

    it('carries that account and not the chat’s billing choice, and stays paused on it when refused', async () => {
      serve();
      await inProcess(async (app) => {
        await record(app, 'usage_limit', proxied);
        const ids: string[] = [];
        await pinned((request): Promise<void> => {
          ids.push(request.userMessageId);
          return throughProxy({
            ...request,
            subscriptionBillingOverride: true,
          });
        });
        mockDaemonRefusal = await refusal('The turn did not start.', {
          reason: 'billing_pinned_connection_ai_credits',
        });
        expect(await pressResume(app)).toEqual({
          resumedCount: 0,
          failedTargets: [target],
          explanation: PINNED_RESUME_AI_CREDITS,
        });
        expect(ids).toHaveLength(1);
        expect(mockDaemonSends[0]?.caller?.clientInstanceId).toBe(
          'desktop-main:usage-resume',
        );
        expect(mockChat.sent).toEqual([]);
        expect(sent()).toMatchObject([
          {
            messageId: ids[0],
            hostSend: {
              feature: 'usage-resume',
              resumesInterruptedTurn: true,
              requiredAccountProxyConnectionId: 'proxy-1',
            },
          },
        ]);
        expect(JSON.stringify(sent())).not.toContain(
          'subscriptionBillingOverride',
        );
        expect(await app.registry.readUsageLimitedChats(true)).toEqual([
          like(proxied),
        ]);
      });
    });

    it.each(['app_shutdown', 'provider_sign_in'] as const)(
      'never goes without that account after %s',
      async (reason) => {
        serve();
        await inProcess(async (app) => {
          await record(app, reason, proxied);
          const unpinned = await answering(() => undefined);
          const connections = await pinned(() =>
            Promise.reject(new Error('Not now.')),
          );
          expect(await press(app, reason)).toBe(0);
          expect(connections).toEqual(['proxy-1']);
          expect(unpinned).toEqual([]);
          expect(await app.registry.readUsageLimitedChats(true)).toEqual([
            like(proxied),
          ]);
        });
      },
    );

    it('is refused to any other send, to another agent, and while the settings cannot be read', async () => {
      const service = serve();
      await inProcess(async () => {
        const seam = await import('../canopy-runtime/daemon-host-chat-send');
        const request: ChatSendMessageRequest = {
          ...target,
          userMessageId: 'resume-1',
          text: 'Continue',
          providerType: 'claude',
          resumesInterruptedTurn: true,
          initiationSource: 'automation',
        };
        await expect(throughProxy(request)).rejects.toMatchObject({
          payload: { details: { reason: 'account_proxy_unwired' } },
        });
        const codex: ChatSendMessageRequest = {
          ...request,
          providerType: 'codex',
        };
        await expect(
          seam.withPinnedUsageResumeSend(codex, () => throughProxy(codex)),
        ).rejects.toThrow('which this chat cannot use here yet');
        service.stored = { status: 'unread' };
        await expect(
          seam.withPinnedUsageResumeSend(request, () => throughProxy(request)),
        ).rejects.toMatchObject({
          payload: { details: { reason: 'host_send_unwired' } },
        });
        expect(mockDaemonSends).toEqual([]);
      });
    });
  });

  describe('after a sign-in to a tool', () => {
    it.each([
      ['was stopped', 'requires-explicit-retry'],
      ['runs a turn', 'chat-busy'],
      ['starts a turn', 'chat-busy'],
      ['has a message waiting', 'chat-busy'],
    ])('sends nothing when the chat %s meanwhile', async (change, outcome) => {
      const service = serve();
      await inProcess(async () => {
        const requests = await answering(() => undefined);
        await needsSignIn();
        const { clearPendingAuthResume } =
          await import('../lib/auth-failure-turn-stop');
        service.readTail = (): void => {
          if (change === 'was stopped') clearPendingAuthResume(target);
          else if (change === 'has a message waiting')
            service.chats = {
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
            };
          else
            service.turns =
              change === 'runs a turn'
                ? { runningChatIds: [target.chatId] }
                : { launchingChatIds: [target.chatId] };
        };
        expect(await signIn()).toEqual([outcome]);
        expect(requests).toEqual([]);
      });
    });

    it('keeps one message until that one is known never to have run, then goes once', async () => {
      serve();
      await inProcess(async () => {
        const { replayNotSent } =
          await import('../canopy-runtime/daemon-chat-send-launch');
        const answers = [
          new Error('Not now.'),
          replayNotSent('unknown'),
          replayNotSent('never_ran'),
        ];
        const requests = await answering((count) => answers[count - 1]);
        await needsSignIn();
        expect(await signIn()).toEqual(['dispatch-failed']);
        expect(await signIn()).toEqual(['dispatch-failed']);
        expect(await signIn()).toEqual(['resumed']);
        expect(await signIn()).toEqual([]);
        const [first, ...rest] = ids(requests);
        expect(rest.slice(0, 2)).toEqual([first, first]);
        expect(rest).toHaveLength(3);
        expect(rest[2]).not.toBe(first);
      });
    });

    it('leaves out a message that was taken back unsent', async () => {
      serve();
      await inProcess(async () => {
        const requests = await answering(() => new Error('Not now.'));
        await needsSignIn();
        await signIn();
        const turns =
          await import('../canopy-runtime/daemon-chat-provider-event-route');
        const [first] = ids(requests);
        jest
          .spyOn(turns, 'isMainHostedPromptWithdrawn')
          .mockImplementation(({ userMessageId }) => userMessageId === first);
        await signIn();
        expect(new Set(ids(requests)).size).toBe(2);
      });
    });

    it('gives way to a newer message, and to a stop', async () => {
      const service = serve();
      await inProcess(async () => {
        const requests = await answering(() => new Error('Not now.'));
        await needsSignIn();
        await signIn();
        const [first = ''] = ids(requests);
        const tail = [question('user-1'), question(first, Date.now() + 1)];
        service.tail = [...tail, question('newer', Date.now() + 2)];
        expect(await signIn()).toEqual(['dispatch-failed']);
        expect(requests).toHaveLength(1);
        service.tail = tail;
        await signIn();
        expect(ids(requests)).toEqual([first, first]);
        const { clearPendingAuthResume } =
          await import('../lib/auth-failure-turn-stop');
        clearPendingAuthResume(target);
        expect(await signIn()).toEqual([]);
        expect(requests).toHaveLength(2);
      });
    });

    it('waits for the sign-in that paused it, and for the login its reply ran on', async () => {
      const service = serve();
      await inProcess(async () => {
        const requests = await answering(() => undefined);
        await needsSignIn();
        expect(await signIn('other')).toEqual([]);
        expect(await signIn('server', 'other')).toEqual([]);
        Object.assign(service, { signedIn: OTHER, login: OTHER });
        expect(await signIn()).toEqual(['dispatch-failed']);
        expect(requests).toEqual([]);
        Object.assign(service, { signedIn: ME, login: ME });
        expect(await signIn()).toEqual(['resumed']);
        expect(await signIn()).toEqual([]);
        expect(requests).toHaveLength(1);
      });
    });

    it('leaves going on to the person when its login is unknown, or it watched GitHub', async () => {
      serve();
      await inProcess(async () => {
        const requests = await answering(() => undefined);
        await needsSignIn({ modelAccountUnknown: true });
        expect(await signIn()).toEqual(['requires-explicit-retry']);
        const { resumeChatsAfterGitHubLogin } =
          await import('../lib/auth-failure-resume');
        await needsSignIn(
          { modelAccount: ME },
          {
            dependencyClass: 'integration',
            dependencyId: 'integration:github',
            displayName: 'GitHub',
            failureClass: 'unauthenticated',
            recovery: { kind: 'github_login' },
          },
          'mcp__canopy__WatchGitHubItems',
        );
        expect(
          await resumeChatsAfterGitHubLogin({ getWindow: () => null }),
        ).toEqual(['requires-explicit-retry']);
        expect(requests).toEqual([]);
      });
    });
  });
});

registerResumeBackgroundWorkSuite({
  quit: async () => {
    const [recorded] = await quitDuring('user-1');
    if (!recorded) throw new Error('The quit recorded nothing.');
    return recorded;
  },
  serve: serveChat,
  run: (use) => inProcess(use),
  target,
  sent: () => mockChat.sent.length,
});
registerResumeQueueOutageSuite();
registerResumeQueueChecksSuite();
registerResumeDaemonChatReadsSuite({
  dataRoot: () => root,
  run: async (use) => {
    mockMainChatsRefused = true;
    await inProcess(use);
  },
  sentCount: () => mockChat.sent.length + mockDaemonSends.length,
  answerSends: (answer) => {
    mockHostedSend = answer;
  },
});
registerMainSendHoldsSuite();
