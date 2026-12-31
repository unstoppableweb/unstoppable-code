import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ChatLearningCoordinator,
  ChatLearningResult,
} from '@canopy/core-runtime/node/memory/transcript-learning/learn';
import type { MemoryScopeWatchRegistry } from '@canopy/core-runtime/node/memory';
import type { ConsolidationScheduler } from '@canopy/core-runtime/node/memory/consolidation';
import type * as OwnerChannelModule from '@canopy/core-runtime/node/pipeline/execution/owner-channel';
import type * as GateModule from '@canopy/core-runtime/node/memory/transcript-learning/gate';
import type * as MemoryNotes from '@canopy/memory-store/store';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  type WorkerPipelineHostRequest,
  type WorkerPipelineOwnerRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import type * as DaemonLearning from '../../../../core-daemon/src/memory-chats-learn';
import type * as DaemonScheduler from '../../../../core-daemon/src/memory-consolidation-scheduler';
import type * as MemorySyncRoute from '../lib/daemon-memory-sync-route';
import type { DaemonPipelineOwnerAnswer } from '../pipelines/daemon-pipeline-owner';

type Handler = (
  request: WorkerPipelineHostRequest,
  signal: AbortSignal,
) => Promise<DaemonPipelineOwnerAnswer>;

interface Modules {
  channel: typeof OwnerChannelModule;
  gate: typeof GateModule;
  learning: typeof DaemonLearning;
  notes: typeof MemoryNotes;
  scheduler: typeof DaemonScheduler;
  sync: typeof MemorySyncRoute;
}

const SESSION_MODULE = '@canopy/core-runtime/node/agent/session';
const EVIDENCE = 'Use pnpm here.';
const FACT = 'Use pnpm in this repository.';
const MODEL = { model: 'test-model', thinkingLevel: 'high' };
const SERVES = Object.entries(WORKER_PIPELINE_OWNER_SERVED_REVISIONS).map(
  ([kind, revision]) => ({ kind, revision }),
);

const UNWATCHED: MemoryScopeWatchRegistry = {
  watchScope: () => Promise.resolve(() => undefined),
  notifyChanged: () => undefined,
  retargetScopes: () => undefined,
  dropBotWatches: () => undefined,
  close: () => undefined,
  watchedDirectories: () => [],
};

const handlers = new Map<string, Handler>();
const closedListeners = new Set<() => void>();
const accountListeners = new Set<() => void>();
const activityListeners = new Set<() => void>();
const mocked: string[] = [];

let accountId: string | null | undefined;
let busy = false;
let learningFlag = false;
let whileReadingEvidence: () => Promise<void> = () => Promise.resolve();

const consolidate = jest.fn<Promise<unknown>, [{ userMessage: string }]>(() =>
  Promise.resolve({
    value: { memoryMd: `# Memory\n\n- ${FACT}\n`, topicFiles: [] },
  }),
);
const readEvidence = jest.fn(async (): Promise<unknown> => {
  await whileReadingEvidence();
  return {
    evidence: [
      {
        turnId: 'message-1',
        role: 'user',
        text: EVIDENCE,
        at: new Date().toISOString(),
      },
    ],
    prompt: EVIDENCE,
  };
});
const extractFacts = jest.fn((): Promise<unknown> =>
  Promise.resolve({
    value: {
      facts: [
        {
          text: FACT,
          evidence: [{ turnId: 'message-1', role: 'user', quote: EVIDENCE }],
        },
      ],
    },
  }),
);

function subscribeTo(
  listeners: Set<() => void>,
): (listener: () => void) => () => void {
  return (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
}

function changeAccount(next: string | null | undefined): void {
  accountId = next;
  for (const listener of Array.from(accountListeners)) listener();
}

function replaceModule(path: string, factory: () => unknown): void {
  mocked.push(path);
  jest.doMock(path, factory);
}

function replaceMainModules(): void {
  replaceModule(
    SESSION_MODULE,
    () =>
      new Proxy(
        {},
        {
          get: (_target, key): unknown => {
            if (key === 'getAllActiveSessionInfos')
              return () =>
                busy ? [{ turnActive: true, pendingMessageCount: 0 }] : [];
            if (key === 'subscribeChatSessionActivity')
              return subscribeTo(activityListeners);
            return Reflect.get(jest.requireActual<object>(SESSION_MODULE), key);
          },
        },
      ),
  );
  replaceModule('electron', () => ({
    app: { getVersion: (): string => '0.0.0-test' },
    BrowserWindow: { getAllWindows: (): unknown[] => [] },
    powerMonitor: { on: jest.fn(), removeListener: jest.fn() },
  }));
  replaceModule('../lib/canopy-cloud-account-store', () => ({
    peekCanopyCloudAccountId: (): string | null | undefined => accountId,
    peekCanopyCloudAccount: (): object | null =>
      accountId ? { account: { id: accountId }, capabilities: [] } : null,
    subscribeCanopyCloudAccountChanges: subscribeTo(accountListeners),
  }));
  replaceModule('../pipelines/daemon-pipeline-owner', () => ({
    setDaemonPipelineOwnerScopeHandler: (
      scope: string,
      handler: Handler | null,
    ): void => {
      if (handler) handlers.set(scope, handler);
      else handlers.delete(scope);
    },
    onDaemonPipelineOwnerClosed: subscribeTo(closedListeners),
    ensureDaemonPipelineOwnerSettlement: (): Promise<void> => Promise.resolve(),
  }));
  replaceModule('../canopy-runtime/electron-daemon-access', () => ({
    onElectronDaemonConnectionsDisposed: (): (() => void) => () => undefined,
    getElectronDaemonConnections: jest.fn(),
    getElectronDaemonFilesContext: jest.fn(),
  }));
  replaceModule('../canopy-runtime/electron-daemon-connection', () => ({
    daemonUnreachableReason: (): null => null,
    markUnreachable: (error: unknown): unknown => error,
  }));
  replaceModule('../canopy-runtime/electron-daemon-health', () => ({
    getElectronDaemonHealth: (): object => ({
      isLatched: (): boolean => false,
      setConsumerEnabled: jest.fn(),
      noteFallback: jest.fn(),
    }),
  }));
  replaceModule('../canopy-runtime/electron-daemon-owner', () => ({
    getDaemonPipelineOwnerClient: jest.fn(),
    isDaemonOwnerUnavailable: (): boolean => false,
    isDaemonOwnerClaimUnsupported: (): boolean => false,
  }));
  replaceModule('../canopy-runtime/electron-daemon-worktree-access', () => ({
    daemonWorktreeReadUnavailable: (): Error => new Error('unavailable'),
    errorPayload: (): undefined => undefined,
  }));
  replaceModule('../lib/daemon-memory-tools-route', () => ({
    memoryToolsDaemonSession: (): Promise<never> =>
      Promise.reject(new Error('offline')),
  }));
  replaceModule('../lib/daemon-bots-route', () => ({
    isCurrentBotsGateGeneration: (): boolean => false,
    syncEffectiveBotsGateForDaemon: (): Promise<null> => Promise.resolve(null),
  }));
  replaceModule('../lib/helper-observed-task', () => ({
    startObservedHelperTask: jest.fn(),
    finalizeObservedHelperTask: jest.fn(),
  }));
  replaceModule('../lib/preferences-store', () => ({
    readPreferencesFile: (): Promise<object> =>
      Promise.resolve({
        localMemoryEnabled: true,
        localMemoryLearnFromChats: true,
      }),
  }));
  replaceModule('../lib/background-helper-queue', () => ({
    BACKGROUND_HELPER_PRIORITIES: { memoryConsolidation: 0 },
    enqueueBackgroundHelperTask: (entry: { task: () => unknown }): unknown =>
      entry.task(),
  }));
  replaceModule('../lib/install-identity', () => ({ getInstallId: jest.fn() }));
  replaceModule('../lib/installation-generation', () => ({
    readInstallationGeneration: jest.fn(),
  }));
  replaceModule('../lib/web-contents-send', () => ({
    sendToWebContents: jest.fn(),
  }));
  replaceModule('../memory/local/change-events', () => ({
    broadcastLocalMemoryChanged: jest.fn(),
    retargetLocalMemoryWatches: jest.fn(),
  }));
  replaceModule('../memory/local/consolidation-task', () => ({
    generateStructuredOutput: consolidate,
  }));
  replaceModule('../memory/local/manual-consolidation-trigger', () => ({
    resolveQueuedRunModel: (): Promise<object> =>
      Promise.resolve({ helperModel: MODEL }),
  }));
  replaceModule('../memory/local/import-restage', () => ({
    ImportRestageRefusedError: Error,
    prepareRestagedImportSource: jest.fn(),
  }));
  replaceModule('../memory/local/policy', () => ({
    assertBotMemoryAdmitted: jest.fn(),
    BotMemoryUnavailableError: Error,
    resolveLocalMemoryPolicy: jest.fn(),
  }));
  replaceModule('../memory/local/structured-helper', () => ({
    assertOnDeviceBotMemoryModel: jest.fn(),
    BOT_MEMORY_MODEL_UNAVAILABLE_REASON: 'unavailable',
    runLocalMemoryStructuredHelper: extractFacts,
  }));
  replaceModule('../memory/local/helper-model', () => ({
    resolveLocalMemoryRunModel: (): Promise<object> =>
      Promise.resolve({ helperModel: MODEL }),
  }));
  replaceModule('../memory/local/memory-store', () => ({
    localMemoryStore: {},
  }));
  replaceModule('../memory/local/transcript-learning-source', () => ({
    readLearningTranscript: readEvidence,
  }));
}

async function until(
  what: string,
  done: () => boolean | Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export function registerBackgroundMemorySuite(): void {
  describe('background memory upkeep from core-daemon (CAN-9910)', () => {
    let modules: Modules;
    let dataRoot: string;
    let connected: boolean;
    let answering: boolean;
    let raised: string[];
    let learner: ChatLearningCoordinator | undefined;
    let scheduler: ConsolidationScheduler | undefined;
    let ask: (
      request: WorkerPipelineOwnerRequest,
    ) => Promise<WorkerPipelineOwnerResult | null>;

    const hostState = (): Promise<WorkerPipelineOwnerResult | null> =>
      ask({ action: 'owner.memory.chatsLearn.hostState' });
    const hostStateRequests = (): number =>
      raised.filter((action) => action === 'owner.memory.chatsLearn.hostState')
        .length;
    const askFacts = (
      scope: { memory: 'user' } | { memory: 'workspace'; workspaceId: string },
    ): Promise<WorkerPipelineOwnerResult | null> =>
      ask({
        action: 'owner.memory.chatsLearn.extractFacts',
        scope,
        workOwner: { kind: 'personal' },
        auditContext: {
          projectId: APP_ADVISOR_PROJECT_ID,
          worktreeId: APP_ADVISOR_PROJECT_ID,
          chatId: 'chat-1',
        },
        prompt: EVIDENCE,
      });
    const learn = (): Promise<ChatLearningResult> => {
      if (!learner) throw new Error('The daemon has no learner.');
      return learner.learn({ scope: 'user' });
    };
    const memoryIndex = (): Promise<string> =>
      readFile(join(dataRoot, 'memory', 'MEMORY.md'), 'utf8').catch(() => '');
    const consolidated = (): Promise<void> =>
      until('the consolidation', async () =>
        (await memoryIndex()).includes(FACT),
      );

    async function addInboxNote(): Promise<void> {
      const note = modules.notes.prepareInboxNote({
        text: 'A note waiting for consolidation.',
        source: { provider: 'chat-extraction', chatId: 'chat-0' },
      });
      if (!note) throw new Error('The note was not prepared.');
      const inbox = join(dataRoot, 'memory', 'inbox');
      await mkdir(inbox, { recursive: true });
      await writeFile(join(inbox, note.filename), note.content);
    }

    async function queueTurn(): Promise<void> {
      await writeFile(
        join(dataRoot, 'memory', 'chat-learning-state.json'),
        JSON.stringify({
          version: 1,
          turns: [
            {
              projectId: APP_ADVISOR_PROJECT_ID,
              worktreeId: APP_ADVISOR_PROJECT_ID,
              chatId: 'chat-1',
              userMessageId: 'message-1',
              at: Date.now(),
              accountId: 'account-a',
              accountBindingVersion: 1,
            },
          ],
        }),
      );
    }

    function requestConsolidation(): void {
      scheduler?.start();
      scheduler?.request({ scope: 'user' });
    }

    beforeAll(async () => {
      jest.useRealTimers();
      jest.resetModules();
      replaceMainModules();
      modules = {
        sync: await import('../lib/daemon-memory-sync-route'),
        gate: await import('@canopy/core-runtime/node/memory/transcript-learning/gate'),
        channel:
          await import('@canopy/core-runtime/node/pipeline/execution/owner-channel'),
        notes: await import('@canopy/memory-store/store'),
        learning:
          await import('../../../../core-daemon/src/memory-chats-learn'),
        scheduler:
          await import('../../../../core-daemon/src/memory-consolidation-scheduler'),
      };
      modules.gate.installChatLearningFlagSource({
        isEnabled: () => learningFlag,
        subscribe: (): (() => void) => () => undefined,
      });
    }, 120_000);

    afterAll(() => {
      for (const path of mocked.splice(0)) jest.dontMock(path);
      jest.resetModules();
    });

    beforeEach(async () => {
      jest.useRealTimers();
      consolidate.mockClear();
      readEvidence.mockClear();
      extractFacts.mockClear();
      accountId = 'account-a';
      busy = false;
      learningFlag = true;
      whileReadingEvidence = (): Promise<void> => Promise.resolve();
      connected = true;
      answering = true;
      raised = [];
      dataRoot = realpathSync(
        await mkdtemp(join(tmpdir(), 'background-memory-')),
      );
      await mkdir(join(dataRoot, 'memory'), { recursive: true });
      await writeFile(
        join(dataRoot, 'preferences.json'),
        JSON.stringify({
          version: 1,
          preferences: {
            localMemoryEnabled: true,
            localMemoryLearnFromChats: true,
          },
        }),
      );
      const { broker } = modules.channel.createPipelineOwnerChannel();
      broker.subscribe(
        (item) => {
          if ('withdrawn' in item) return;
          raised.push(item.request.action);
          const handler = answering
            ? handlers.get(item.executionId)
            : undefined;
          const answer: Promise<DaemonPipelineOwnerAnswer> = handler
            ? handler(item, new AbortController().signal)
            : Promise.resolve({
                result: {
                  status: 'failure',
                  failureReason: null,
                  message: 'No handler.',
                  outputs: {},
                },
              });
          void answer
            .then(({ result }) =>
              broker.respond(item.executionId, item.requestId, result),
            )
            .catch(() => undefined);
        },
        { serves: SERVES },
      );
      const owner = { broker, ownerSubscribed: (): boolean => connected };
      ask = (request): ReturnType<typeof ask> =>
        modules.learning.raiseMemoryOwner(
          owner,
          request,
          5_000,
          new AbortController().signal,
        );
      modules.learning.createDaemonMemoryChatsLearnModule({
        dataRoot,
        owner,
        onCoordinator: (coordinator) => {
          learner = coordinator;
        },
      });
      scheduler = modules.scheduler.createDaemonConsolidationScheduler({
        dataRoot,
        owner,
        learner: () => learner,
        watchRegistry: UNWATCHED,
        timing: { debounceMs: 20 },
      });
      modules.sync.attachMemorySync(async (): Promise<void> => {
        const { serveChatLearningOwnerRequests } =
          await import('../lib/daemon-memory-chats-learn-route');
        serveChatLearningOwnerRequests();
      });
      await until('main to serve memory requests', () =>
        ['core:memory', 'core:memory-consolidation'].every((scope) =>
          handlers.has(scope),
        ),
      );
    });

    afterEach(async () => {
      scheduler?.stop();
      modules.sync.detachMemorySync();
      for (const listener of Array.from(closedListeners)) listener();
      await rm(dataRoot, { recursive: true, force: true, maxRetries: 5 });
    });

    it('consolidates while chats are idle, with no run started by main', async () => {
      await addInboxNote();
      requestConsolidation();
      await consolidated();
      expect(consolidate).toHaveBeenCalledTimes(1);
    }, 30_000);

    it('waits while a chat is busy and runs once it is idle', async () => {
      busy = true;
      await addInboxNote();
      requestConsolidation();
      await until('two idle checks', () => hostStateRequests() >= 2);
      expect(consolidate).not.toHaveBeenCalled();
      expect(await memoryIndex()).toBe('');
      busy = false;
      await consolidated();
    }, 30_000);

    it('learns from chats before it consolidates', async () => {
      await queueTurn();
      requestConsolidation();
      await consolidated();
      expect(readEvidence).toHaveBeenCalledTimes(1);
      expect(extractFacts).toHaveBeenCalledTimes(1);
      expect(consolidate.mock.calls[0]?.[0].userMessage).toContain(FACT);
    }, 30_000);

    it('consolidates without learning while the learning flag is off', async () => {
      learningFlag = false;
      await queueTurn();
      await addInboxNote();
      requestConsolidation();
      await consolidated();
      expect(readEvidence).not.toHaveBeenCalled();
      expect(extractFacts).not.toHaveBeenCalled();
    }, 30_000);

    it('refuses the rest of a run once the account changes, even after it changes back', async () => {
      await queueTurn();
      whileReadingEvidence = (): Promise<void> => {
        changeAccount('account-b');
        return Promise.resolve();
      };
      await expect(learn()).resolves.toEqual({ status: 'skipped', notes: 0 });
      expect(readEvidence).toHaveBeenCalledTimes(1);
      changeAccount('account-a');
      await expect(askFacts({ memory: 'user' })).resolves.toEqual({
        kind: 'memory.chatsLearn.extractFacts',
        status: 'cancelled',
      });
      await expect(hostState()).resolves.toEqual({
        kind: 'memory.chatsLearn.hostState',
        flagEnabled: false,
        chatsIdle: true,
        accountBound: false,
        accountId: null,
      });
      expect(extractFacts).not.toHaveBeenCalled();
    }, 30_000);

    it('refuses facts for another project during a run', async () => {
      await queueTurn();
      const other: Array<WorkerPipelineOwnerResult | null> = [];
      whileReadingEvidence = async (): Promise<void> => {
        other.push(
          await askFacts({ memory: 'workspace', workspaceId: 'project-2' }),
        );
        expect(extractFacts).not.toHaveBeenCalled();
      };
      await expect(learn()).resolves.toEqual({ status: 'learned', notes: 1 });
      expect(other).toEqual([
        { kind: 'memory.chatsLearn.extractFacts', status: 'cancelled' },
      ]);
      expect(extractFacts).toHaveBeenCalledTimes(1);
    }, 30_000);

    it('does not learn while the account cannot be confirmed', async () => {
      changeAccount(undefined);
      await queueTurn();
      await expect(hostState()).resolves.toEqual({
        kind: 'memory.chatsLearn.hostState',
        flagEnabled: true,
        chatsIdle: true,
        accountBound: false,
        accountId: null,
      });
      await expect(learn()).resolves.toEqual({ status: 'skipped', notes: 0 });
      await expect(
        ask({
          action: 'owner.memory.chatsLearn.checkModel',
          workOwner: { kind: 'personal' },
        }),
      ).resolves.toEqual({
        kind: 'memory.chatsLearn.checkModel',
        admitted: false,
      });
      expect(readEvidence).not.toHaveBeenCalled();
    }, 30_000);

    it.each([
      ['the app is not connected', false, true, 0],
      ['main has no handler', true, false, 1],
    ])(
      'asks at most once and runs nothing while %s',
      async (_name, isConnected, isAnswering, requests) => {
        connected = isConnected;
        answering = isAnswering;
        await addInboxNote();
        requestConsolidation();
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(raised).toHaveLength(requests);
        expect(consolidate).not.toHaveBeenCalled();
        connected = true;
        answering = true;
        scheduler?.request({ scope: 'user' });
        await consolidated();
      },
      30_000,
    );
  });
}
