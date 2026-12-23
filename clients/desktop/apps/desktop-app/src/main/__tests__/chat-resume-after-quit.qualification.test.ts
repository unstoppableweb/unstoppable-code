/**
 * CAN-7225: Resume after a clean quit. The quit records each interrupted
 * chat with the turn it interrupted, so a repeat Resume recognizes its own
 * accepted prompt and resolves without sending again. A repeat comes from a
 * second click, a cleanup that failed after the first Resume, or the resume
 * queue dispatching after a manual Resume. Without the turn, the repeat
 * Resume fails and an already-resumed chat is reported as failed.
 *
 * Resume runs through handleResumeUsageLimitedChats, the
 * `usage-limited-chats:resume` handler (IPC_CHANNELS.resumeUsageLimitedChats),
 * and the resume queue through dispatchResumeQueueEntry.
 */
import { registerResumeQueueOutageSuite } from '../services/__tests__/resume-queue-service-outage-suite';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  ChatTabsFile,
  PersistedChatMessage,
  PersistedChatTab,
  ResumeQueueEntry,
  ResumeQueueSnapshot,
  UsageLimitedChatEntry,
} from '@canopy/desktop-shared/types';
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
/** CAN-9908: what reached the doubled daemon dispatcher's message send. */
const mockDaemonSends: { params: unknown; caller: unknown }[] = [];
/** CAN-9908: what main's real daemon host send route threw, in order. */
const mockRouteRefusals: unknown[] = [];
/** CAN-9908: whether the host send's caller has its canonical runtime. */
const mockHostRuntime = { composed: true };

/** Overrides a few exports and reads every other one lazily, for import cycles. */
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

// CAN-10390 R2: what the quit hands main for its clean-quit record.
const mockNotedAtQuit: { chatId: string; projectId: string }[] = [];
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
      Promise.resolve({
        version: 1,
        tabs: mockChat.tab ? [mockChat.tab] : [],
        activeTabId: mockChat.tab?.id ?? '',
      }),
  }),
);

// Diagnostics only; its background writes would race the scratch root's removal.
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

/**
 * The chat's resume send: under the daemon chat route core-daemon takes it
 * (CAN-9908, `setDaemonHostChatSend`); on in-process rows main's
 * `sendWorktreeChatMessage` does. Either way the chat records it once.
 */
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

const scope = { projectId: 'project', worktreeId: 'worktree' };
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

/** One app process with its own session, queue and registry module state. */
async function inProcess<T>(
  run: (app: App) => Promise<T>,
  /**
   * CAN-6995: compose main as a host that keeps chats in process (the two
   * chat writer rows unlisted, as the host authorization golden names them),
   * or as one whose chats core-daemon hosts (every agent host namespace the
   * daemon's), whatever the compiled rows say. A process whose case reads no
   * chat route names neither. The usage-limit rows stay the daemon's.
   */
  options: { inProcessChats?: true; daemonChats?: true } = {},
): Promise<T> {
  let outcome: { value: T } | undefined;
  await jest.isolateModulesAsync(async () => {
    const namesRows = options.inProcessChats || options.daemonChats;
    if (namesRows)
      jest.doMock('@canopy/core-runtime/storage', () => {
        const actual = jest.requireActual<typeof StorageModule>(
          '@canopy/core-runtime/storage',
        );
        // Lazy: the hosting module reads these rows while it loads.
        let rows: readonly StorageOwnershipRow[] | undefined;
        return {
          __esModule: true,
          ...actual,
          get STORAGE_OWNERSHIP(): readonly StorageOwnershipRow[] {
            if (!rows) {
              const hosting = jest.requireActual<typeof HostingModule>(
                '@canopy/core-runtime/node/agent/hosting',
              );
              const replaced: ReadonlySet<string> = new Set(
                options.daemonChats
                  ? hosting.AGENT_HOST_NAMESPACES
                  : hosting.CHAT_STORAGE_WRITER_NAMESPACES,
              );
              rows = [
                ...actual.STORAGE_OWNERSHIP.filter(
                  (row) => !replaced.has(row.id),
                ),
                ...(options.daemonChats
                  ? hosting.AGENT_HOST_NAMESPACES.map(
                      (id): StorageOwnershipRow => ({
                        id,
                        transitionOwner: 'daemon',
                        currentWriters: ['daemon'],
                        schemaVersion: 1,
                        backupPolicy: 'required_before_flip',
                      }),
                    )
                  : []),
              ];
            }
            return rows;
          },
        };
      });
    const paths = await import('../lib/paths');
    // CAN-9908: under the daemon chat route a Resume's send goes to core-daemon
    // through main's real host send composition; only the daemon dispatcher
    // is doubled, and it records every instruction that reaches it.
    if (options.daemonChats) {
      const { createDaemonHostChatSend } =
        await import('../canopy-runtime/daemon-host-chat-send');
      const hostSend = createDaemonHostChatSend({
        hasRuntime: () => mockHostRuntime.composed,
        send: (params, sendOptions) => {
          mockDaemonSends.push({ params, caller: sendOptions.caller });
          return Promise.reject(new Error('No daemon in this golden.'));
        },
        findWorkerRoot: () => Promise.resolve({ id: 'root' }),
        resolveCwd: () => '/unused',
        approvalRevision: () => 0,
      });
      // Records what the real route threw, so a case can tell its refusal
      // (the writer check or the wire-field gate) from main's own pre-check.
      (await import('../services/chat-service')).setDaemonHostChatSend(
        async (request, feature, initiator) => {
          try {
            return await hostSend(request, feature, initiator);
          } catch (error) {
            mockRouteRefusals.push(error);
            throw error;
          }
        },
      );
    }
    // Fresh modules have no row source; main installs one at startup.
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
      if (namesRows) jest.dontMock('@canopy/core-runtime/storage');
    }
  });
  if (!outcome) throw new Error('The app process returned no result.');
  return outcome.value;
}

/** A clean quit with chat-1's turn for user-1 running. */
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

it('CAN-7225 a clean quit records the interrupted turn, and a repeat Resume after a failed cleanup sends once and ends as a quiet already-resumed', async () => {
  const recorded = await quitWithRunningTurn();
  expect(recorded).toMatchObject({
    ...target,
    resumeReason: 'app_shutdown',
    interruptedUserMessageId: 'user-1',
  });

  await inProcess(async ({ resume, registry }) => {
    mockFailNextClear = true;
    const first = await resume.handleResumeUsageLimitedChats(
      { targets: [target] },
      () => null,
    );
    expect(first).toEqual({ resumedCount: 1, failedTargets: [] });
    expect(await registry.readUsageLimitedChats(true)).toHaveLength(1);

    // The repeat is a quiet 'already resumed': the response the renderer
    // reads as accepted (no failedTargets, so no failed chat or error), and
    // no error logged.
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const second = await resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
      );
      expect(second).toEqual({ resumedCount: 1, failedTargets: [] });
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
    expect(mockChat.sent).toHaveLength(1);
    expect(await registry.readUsageLimitedChats(true)).toEqual([]);
  }, IN_PROCESS_CHATS);
});

it('CAN-10390 a clean quit notes every chat whose turn was running, not only a Bot project’s, for the restart Continue', async () => {
  mockNotedAtQuit.length = 0;
  // A task chat in a person's project (a Bot-created task lives there): the
  // next launch decides whose it is; the quit never drops it.
  await quitWithRunningTurn();
  expect(mockNotedAtQuit).toEqual([
    { chatId: 'chat-1', projectId: scope.projectId },
  ]);
});

it('CAN-7225 a resumed turn interrupted by a later quit replaces the stored entry it resumed, so Resume continues it once', async () => {
  const first = await quitWithRunningTurn();
  const resumed = await inProcess(async ({ resume, registry }) => {
    mockFailNextClear = true;
    expect(
      await resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
      ),
    ).toEqual({ resumedCount: 1, failedTargets: [] });
    // The cleanup failed, so the entry for the first quit remains.
    expect(await registry.readUsageLimitedChats(true)).toEqual([first]);
    const [sent] = mockChat.sent;
    if (!sent) throw new Error('The first Resume sent nothing.');
    return sent.userMessageId;
  }, IN_PROCESS_CHATS);
  // The resumed turn is running when the next quit interrupts it.
  mockChat.tab = {
    ...mockChat.tab,
    interruptedTurns: { ...mockChat.tab?.interruptedTurns, [resumed]: {} },
  } as unknown as PersistedChatTab;
  const recorded = await inProcess(async ({ sessions, registry }) => {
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
    sessions.markTurnActive(key, resumed);
    await sessions.destroyAllSessions({ recordInterrupted: true });
    return registry.readUsageLimitedChats(true);
  });
  expect(recorded).toEqual([
    expect.objectContaining({
      ...target,
      resumeReason: 'app_shutdown',
      interruptedUserMessageId: resumed,
    }),
  ]);
  expect(recorded[0]?.detectedAt).toBeGreaterThan(first.detectedAt);

  await inProcess(async ({ resume, registry }) => {
    // The first Resume continues the re-interrupted turn. Its cleanup fails
    // again, and the repeat is a quiet already-resumed.
    mockFailNextClear = true;
    expect(
      await resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
      ),
    ).toEqual({ resumedCount: 1, failedTargets: [] });
    expect(mockChat.sent).toHaveLength(2);
    expect(mockChat.tab?.interruptedTurns?.[resumed]?.resumedBy).toBe(
      mockChat.sent[1]?.userMessageId,
    );
    expect(
      await resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
      ),
    ).toEqual({ resumedCount: 1, failedTargets: [] });
    expect(mockChat.sent).toHaveLength(2);
    expect(await registry.readUsageLimitedChats(true)).toEqual([]);
  }, IN_PROCESS_CHATS);
});

it('CAN-7225 auto-resume through the resume queue after a clean quit and a manual Resume sends once and ends resumed, not failed', async () => {
  const recorded = await quitWithRunningTurn();

  await inProcess(async ({ resume, registry, queue, queueStorage }) => {
    mockFailNextClear = true;
    const manual = await resume.handleResumeUsageLimitedChats(
      { targets: [target] },
      () => null,
    );
    expect(manual).toEqual({ resumedCount: 1, failedTargets: [] });

    const storage = new queueStorage.ResumeQueueStorage();
    const service = new queue.ResumeQueueService({
      load: (): Promise<ResumeQueueSnapshot | null> => storage.load(),
      save: (next): Promise<void> => storage.save(next),
      dispatch: (entry: ResumeQueueEntry): Promise<'resumed' | 'skipped'> =>
        resume.dispatchResumeQueueEntry(entry, () => null),
      reconcile: (): Promise<{ status: 'waiting' }> =>
        Promise.resolve({ status: 'waiting' }),
      now: (): number => recorded.detectedAt,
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
    expect(service.snapshot().entries[0]?.error).toBeUndefined();
    expect(mockChat.sent).toHaveLength(1);
    expect(await registry.readUsageLimitedChats(true)).toEqual([]);
  }, IN_PROCESS_CHATS);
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

it('CAN-7225 a shutdown entry stored without its turn during a quit takes the turn that was running, keeping its own interruption', async () => {
  const [recorded, stored] = await inProcess(async ({ sessions, registry }) => {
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
    // Another path records the same chat first, without its turn.
    const first = shutdownEntry('app_shutdown', Date.now());
    await registry.recordInterruptedChats([first]);
    await sessions.destroyAllSessions({ recordInterrupted: true });
    return [await registry.readUsageLimitedChats(true), first] as const;
  });
  expect(recorded).toEqual([{ ...stored, interruptedUserMessageId: 'user-1' }]);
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
      // The turn's start time is never stored.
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

/** chat-1 continues with turn B for user-b, accepted at 10 and interrupted. */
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
  // An unresumed shutdown entry with no turn, from a terminal-mode quit or an
  // older version, then a new turn B that is running at the next quit.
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
    // The queue entry for the stale interruption completes without a send:
    // its interruption is no longer the chat's.
    expect(service.snapshot().entries).toEqual([
      expect.objectContaining({ interruptionId: '5', status: 'skipped' }),
    ]);
    expect(service.snapshot().entries[0]?.error).toBeUndefined();
    expect(mockChat.sent).toHaveLength(1);
    expect(await registry.readUsageLimitedChats(true)).toEqual([other]);
  }, IN_PROCESS_CHATS);
});

/**
 * A manual Resume whose cleanup fails, the resume queue dispatching each
 * interruption the chat was recorded with, then, unless `repeat` is false, a
 * repeat Resume.
 */
async function resumeEveryWay(
  { resume, queue, queueStorage }: App,
  interruptionIds: string[],
  repeat = true,
): Promise<{
  results: Awaited<
    ReturnType<typeof ResumeModule.handleResumeUsageLimitedChats>
  >[];
  entries: ResumeQueueEntry[];
}> {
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
  const first = await resume.handleResumeUsageLimitedChats(
    { targets: [target] },
    () => null,
  );
  await service.tick();
  const results = [first];
  if (repeat)
    results.push(
      await resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
      ),
    );
  return { results, entries: service.snapshot().entries };
}

const RELAUNCHED_AT = 1_786_104_000_000;
const IN_PROCESS_CHATS = { inProcessChats: true } as const;
/** CAN-9908: core-daemon hosts chats, so the daemon chat route is selected. */
const DAEMON_CHATS = { daemonChats: true } as const;

/** Inert host callbacks: nothing dispatches, authorizes or launches. */
function inertHost(): Omit<ChatStateServiceOptions, 'repository'> {
  let ids = 0;
  return {
    now: (): number => RELAUNCHED_AT,
    createId: (): string => `event-${(ids += 1)}`,
    dispatch: (): Promise<void> => Promise.resolve(),
    onInputPickup: (): Promise<void> => Promise.resolve(),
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

/**
 * chat-1 holds a durable running marker for user-1's turn, started at
 * `startedAt`, and the next launch reconciles it as production composes it.
 */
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
  }, IN_PROCESS_CHATS);
  await inProcess(async () => {
    const chatState = await import('../services/chat-state-service');
    const app = new chatState.ChatStateService(inertHost());
    try {
      const state = await app.getState(scope);
      expect(state.runtimeByChatId['chat-1']?.status).toBe('interrupted');
    } finally {
      await app.drain();
    }
  }, IN_PROCESS_CHATS);
}

it('CAN-7225 a terminal quit then relaunch reconciliation: the turn running at the quit merges into the stored entry, its queued resume stays valid and it resumes once; a turn started after it replaces the entry and resumes once', async () => {
  // The terminal quit records the chat without its turn.
  const terminalQuit = shutdownEntry('app_shutdown', 50);
  for (const [startedAt, recordedAt] of [
    [1, terminalQuit.detectedAt],
    [100, RELAUNCHED_AT],
  ] as const) {
    await rm(root, { recursive: true, force: true });
    mockChat.sent = [];
    mockChat.tab = {
      ...mockChat.tab,
      interruptedTurns: { 'user-1': {} },
      messages: [
        {
          id: 'user-1',
          role: 'user',
          timestamp: startedAt,
          blocks: [{ type: 'text', text: 'Question' }],
        },
      ],
    } as unknown as PersistedChatTab;
    await inProcess(({ registry }) =>
      registry.recordInterruptedChats([terminalQuit]),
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
      const merged = startedAt === 1;
      // Once the queue resolves a merged entry nothing is left to resume. A
      // replaced entry outlives its failed cleanup until a repeat Resume
      // resolves it quietly.
      const { results, entries } = await resumeEveryWay(
        app,
        [String(terminalQuit.detectedAt)],
        !merged,
      );
      expect(results).toEqual(
        Array.from({ length: merged ? 1 : 2 }, () => ({
          resumedCount: 1,
          failedTargets: [],
        })),
      );
      // A merged entry keeps the terminal quit's interruption, so its queued
      // resume stays current and resolves as already resumed. A replaced
      // entry's interruption is no longer the chat's: its queued resume skips.
      expect(entries).toEqual([
        expect.objectContaining({
          interruptionId: String(terminalQuit.detectedAt),
          status: merged ? 'resumed' : 'skipped',
        }),
      ]);
      expect(entries[0]?.error).toBeUndefined();
      expect(mockChat.sent).toHaveLength(1);
      expect(await app.registry.readUsageLimitedChats(true)).toEqual([]);
    }, IN_PROCESS_CHATS);
  }
});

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
    // No interrupted turn's prompt is ever sent again.
    const texts = mockChat.sent.map((sent) => sent.text);
    expect(new Set(texts).size).toBe(texts.length);
    expect(texts).not.toContain('Question');
    outcomes[`${storedKind} ${String(turnStartedAt)}`] = mockChat.sent.length;
  }
  // A start at or before the stored entry keeps today's rule, which can only
  // report the newer turn as failed; a later start resumes it once.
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

/** The row of a worktree created before UUID IDs: its storage keeps its old name. */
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
  // One entry for the chat: the turn started after the stored entry, so the
  // quit's record replaces it, as it does under a single ID.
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

it('CAN-9908 under the daemon chat route a manual Resume of a recorded interruption is refused typed by main’s pre-check, never the route: nothing reaches the daemon or runs in main', async () => {
  const recorded = await quitWithRunningTurn();

  await inProcess(async ({ resume, registry }) => {
    const { daemonHostChatCaller } =
      await import('../canopy-runtime/daemon-host-chat-send');
    const { isDaemonRoutableChatWriteCaller } =
      await import('../canopy-runtime/daemon-routable-caller');
    // A Resume writes as its own main feature caller, which the route's
    // writer check admits.
    expect(daemonHostChatCaller('usage-resume')).toMatchObject({
      clientInstanceId: 'desktop-main:usage-resume',
      interfaceKind: 'desktop',
    });
    expect(
      isDaemonRoutableChatWriteCaller(daemonHostChatCaller('usage-resume')),
    ).toBe(true);

    const manual = await resume.handleResumeUsageLimitedChats(
      { targets: [target] },
      () => null,
    );
    expect(manual).toEqual({
      resumedCount: 0,
      failedTargets: [target],
      heldTargets: [target],
    });
    // Every Resume of a recorded interruption has its durable message id,
    // whose registry flag has no daemon form, so main refuses it before the
    // route: the route threw nothing. The route's own refusals are below.
    expect(mockRouteRefusals).toEqual([]);
    expect(mockDaemonSends).toEqual([]);
    expect(mockChat.sent).toEqual([]);
    expect(await registry.readUsageLimitedChats(true)).toEqual([recorded]);
  }, DAEMON_CHATS);
});

it('CAN-9908 main’s real daemon host send reaches the daemon as the named feature caller for a wire-only send, and its writer check refuses a caller without the runtime', async () => {
  await inProcess(async () => {
    const chat = await import('../services/chat-service');
    const wireOnly = {
      ...target,
      userMessageId: 'wire-only',
      text: 'Continue',
    };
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
    // No canonical runtime, no caller: the route's writer check refuses
    // before the daemon.
    mockHostRuntime.composed = false;
    await expect(
      chat.sendHostChatThroughDaemon(
        { ...wireOnly, userMessageId: 'no-caller' },
        'usage-resume',
        'local',
      ),
    ).rejects.toBeInstanceOf(Error);
    expect(mockDaemonSends).toHaveLength(1);
    expect(mockRouteRefusals).toHaveLength(2);
  }, DAEMON_CHATS);
});

it('CAN-9908 a queued Resume is refused by main’s pre-check, stays waiting with its reason, is held for the process past the start spacing, and drops the reason once it settles', async () => {
  const recorded = await quitWithRunningTurn();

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
        error: 'This resume waits for the background service to accept it.',
      }),
    ]);
    // A recorded Resume (its entry's durable message id) is refused by
    // main's pre-check, before the route: the route threw nothing.
    expect(mockRouteRefusals).toEqual([]);
    // Past the start spacing another tick still does not dispatch it.
    now += 60_000;
    await service.tick();
    expect(dispatches).toBe(1);
    expect(service.snapshot().entries).toEqual([
      expect.objectContaining({ status: 'waiting' }),
    ]);
    expect(mockDaemonSends).toEqual([]);
    expect(mockChat.sent).toEqual([]);
    expect(await registry.readUsageLimitedChats(true)).toEqual([recorded]);

    // A later process that can resume it settles it without the old reason.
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
  }, DAEMON_CHATS);
});

it('CAN-9908 under the daemon chat route a Resume with no recorded interruption reaches main’s real daemon host send, whose wire-field gate refuses it typed; the same Resume from another device is refused before the route', async () => {
  await inProcess(async ({ resume }) => {
    const unwired = {
      resumedCount: 0,
      failedTargets: [target],
      heldTargets: [target],
    };
    await expect(
      resume.handleResumeUsageLimitedChats({ targets: [target] }, () => null),
    ).resolves.toEqual(unwired);
    // The route itself refused it, after its writer check admitted the
    // desktop-main:usage-resume caller: the wire-field gate, on the
    // Resume's automation facts.
    expect(mockRouteRefusals).toHaveLength(1);
    expect(mockRouteRefusals[0]).toMatchObject({
      payload: {
        kind: 'capability_unavailable',
        details: {
          reason: 'host_send_untrusted',
          operation: 'core.chat.message.send',
        },
      },
    });
    // A Remote Control click is a remote initiator, taken from the real
    // sender: the host send refuses it typed, so it never reaches the daemon
    // as this computer's user.
    await expect(
      resume.handleResumeUsageLimitedChats(
        { targets: [target] },
        () => null,
        undefined,
        { remote: true },
      ),
    ).resolves.toEqual(unwired);
    expect(mockRouteRefusals).toHaveLength(2);
    expect(mockRouteRefusals[1]).toMatchObject(
      refusedFor('remote_host_send_unwired'),
    );
    expect(mockDaemonSends).toEqual([]);
    expect(mockChat.sent).toEqual([]);
  }, DAEMON_CHATS);
});

it('CAN-9908 under the daemon chat route a recorded Remote Control Resume is refused as a remote initiator, and a local Resume pinned to an account-proxy connection by main’s pre-check', async () => {
  const recorded = await quitWithRunningTurn();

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
    });
    // Even a recorded one: the remote initiator is refused first.
    expect(mockRouteRefusals).toHaveLength(1);
    expect(mockRouteRefusals[0]).toMatchObject(
      refusedFor('remote_host_send_unwired'),
    );

    await registry.recordUsageLimitedChat({
      ...recorded,
      detectedAt: recorded.detectedAt + 1,
      resumeReason: 'usage_limit',
      accountProxyConnectionId: 'proxy-connection-1',
    });
    const pinned = await resume.handleResumeUsageLimitedChats(
      { targets: [target] },
      () => null,
    );
    expect(pinned).toEqual({
      resumedCount: 0,
      failedTargets: [target],
      heldTargets: [target],
    });
    // The local pinned Resume is refused by main's pre-check, not the route.
    expect(mockRouteRefusals).toHaveLength(1);
    expect(mockDaemonSends).toEqual([]);
    expect(mockChat.sent).toEqual([]);
  }, DAEMON_CHATS);
});

it('CAN-9908 under the daemon chat route a host send refuses typed when it is another device’s, start-now-only, names no feature or names one its facts do not match, and reaches the route only as its own feature', async () => {
  await inProcess(async () => {
    const chat = await import('../services/chat-service');
    const resumeSend = {
      ...target,
      userMessageId: 'host-send',
      text: 'Continue',
      resumesInterruptedTurn: true,
    };
    const unwired = refusedFor('host_send_unwired');
    const remote = refusedFor('remote_host_send_unwired');
    // Another device's send (its decision passed, or its pairing check) is a
    // remote initiator for every host feature: refused typed by the host
    // send, never sent as this computer's user.
    const watcherSend = {
      ...target,
      userMessageId: 'watcher-send',
      text: 'Watcher fired',
      watcherFired: { kind: 'ci' },
    };
    const delegateSend = {
      ...target,
      userMessageId: 'delegate-send',
      text: 'From the delegate',
      managedDelegationDeliveryId: 'delegate-send',
    };
    for (const [send, feature] of [
      [resumeSend, 'usage-resume'],
      [watcherSend, 'watcher-delivery'],
      [delegateSend, 'managed-delegation'],
    ] as const) {
      await expect(
        chat.dispatchLocalWorktreeChatMessage(
          send,
          undefined,
          true,
          undefined,
          feature,
        ),
      ).rejects.toMatchObject(remote);
      await expect(
        chat.dispatchLocalWorktreeChatMessage(
          send,
          () => true,
          false,
          undefined,
          feature,
        ),
      ).rejects.toMatchObject(remote);
    }
    expect(mockRouteRefusals).toHaveLength(6);
    expect(
      mockRouteRefusals.every(
        (error) =>
          error instanceof Error &&
          JSON.stringify(Reflect.get(error, 'payload')).includes(
            'remote_host_send_unwired',
          ),
      ),
    ).toBe(true);
    mockRouteRefusals.length = 0;
    await expect(
      chat.dispatchLocalWorktreeChatMessage(
        resumeSend,
        undefined,
        false,
        true,
        'usage-resume',
      ),
    ).rejects.toMatchObject(unwired);
    await expect(
      chat.dispatchLocalWorktreeChatMessage(resumeSend),
    ).rejects.toMatchObject(unwired);
    await expect(
      chat.dispatchLocalWorktreeChatMessage(
        resumeSend,
        undefined,
        false,
        undefined,
        'watcher-delivery',
      ),
    ).rejects.toMatchObject(unwired);
    expect(mockRouteRefusals).toEqual([]);
    // Its own feature reaches the route, whose wire-field gate refuses the
    // Resume's automation facts.
    await expect(
      chat.dispatchLocalWorktreeChatMessage(
        resumeSend,
        undefined,
        false,
        undefined,
        'usage-resume',
      ),
    ).rejects.toMatchObject(refusedFor('host_send_untrusted'));
    expect(mockRouteRefusals).toHaveLength(1);
    expect(mockDaemonSends).toEqual([]);
    expect(mockChat.sent).toEqual([]);
  }, DAEMON_CHATS);
});

registerResumeQueueOutageSuite();
