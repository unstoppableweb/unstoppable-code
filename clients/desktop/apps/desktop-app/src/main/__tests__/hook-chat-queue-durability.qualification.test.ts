import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { access, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type {
  HookChatTabStartedEvent,
  FileReference,
  PersistedChatTab,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import type * as SharedTypes from '@canopy/desktop-shared/types';
import type * as HookChatModule from '../lib/hook-chat';
import type * as ChatControlsRouteModule from '../canopy-runtime/daemon-hook-queue-chat-controls-route';
import type * as RecoveryModule from '../lib/hook-recovery';
import type * as PlaceholderModule from '../lib/hook-chat-placeholders';
import type * as PathsModule from '../lib/paths';
import type { OperationRecord } from '@canopy/protocol/canopy-core';
import {
  HookQueueChatControls,
  HookQueuePayloadStore,
  type HookQueueHost,
  type HookQueueSavedEntry,
} from '@canopy/core-runtime/node/initiated-work';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import {
  createTestInitiatedWork,
  type TestInitiatedWork,
} from './helpers/initiated-work-runtime';
import { resolveHookForRun } from '../services/hooks-service';
import { readWorkspaceWorktreesDetailed } from '../lib/workspace-persistence';

const mockTrace: string[] = [];
const mockRemovedEvents: unknown[] = [];
const mockRemovalStatuses: Promise<OperationRecord['status']>[] = [];
const mockStartedEvents: HookChatTabStartedEvent[] = [];
const mockDispatches: Array<Record<string, unknown>> = [];
const mockCreatedTabs: PersistedChatTab[] = [];
const mockTerminalRequests: Array<{ chatId: string }> = [];
const mockActivityListeners = new Set<() => void>();
let mockActiveTargets = new Set<string>();
let mockRendererAvailable = true;
let mockPreferences: PreferencesData;
let mockFileReferences: FileReference[] | undefined;
let mockReferencedPluginSelections: unknown;
const mockPromptWorktreeIds: string[] = [];
const mockRemovedChatIds = new Set<string>();
const mockDeliveredWindows: unknown[] = [];
let mockDispatchError: Error | undefined;
let mockNativeAccepts = true;
let mockAdmissionError: Error | undefined;
let mockBeforePrepare: (() => Promise<void>) | undefined;
let mockBeforeAdmission: (() => Promise<void>) | undefined;
let mockBeforePersist: (() => Promise<void>) | undefined;
let mockRuntime: TestInitiatedWork;
const mockRevalidate = jest.fn<
  ReturnType<typeof RecoveryModule.revalidateQueuedHookWork>,
  Parameters<typeof RecoveryModule.revalidateQueuedHookWork>
>();
jest.mock('../canopy-runtime/desktop-runtime', () => ({
  getActiveDesktopRuntime: (): unknown => ({
    initiatedWork: mockRuntime.engine,
    hookChatClaims: mockRuntime.hookChatClaims,
    hookQueue: mockRuntime.hookQueue,
  }),
  getActiveDesktopRuntimeIfAccepting: (): unknown => ({
    initiatedWork: mockRuntime.engine,
  }),
}));
jest.mock('../lib/hook-recovery', () => ({
  revalidateQueuedHookWork: (
    ...args: Parameters<typeof RecoveryModule.revalidateQueuedHookWork>
  ): ReturnType<typeof RecoveryModule.revalidateQueuedHookWork> =>
    mockRevalidate(...args),
}));
jest.mock('../lib/hook-runner', () => ({ resumedHookRunBody: jest.fn() }));
jest.mock('../services/hooks-service', () => ({
  resolveHookForRun: jest.fn(),
}));
jest.mock('../lib/workspace-persistence', () => ({
  readWorkspaceWorktreesDetailed: jest.fn(() =>
    Promise.resolve({ authority: 'ok', worktrees: [] }),
  ),
  readWorkspaceWorktrees: (): Promise<unknown[]> => Promise.resolve([]),
}));
jest.mock('../lib/window-send', () => ({
  sendToWindow: (
    _window: unknown,
    channel: string,
    payload: unknown,
  ): boolean => {
    if (!mockRendererAvailable) return false;
    if (channel === 'chat:hook-queue-removed') {
      mockRemovedEvents.push(payload);
      const removed = z.object({ queueId: z.string() }).parse(payload);
      mockRemovalStatuses.push(
        queueOperation(removed.queueId).then((operation) => operation.status),
      );
      return true;
    }
    const event = payload as HookChatTabStartedEvent;
    mockStartedEvents.push(event);
    mockDeliveredWindows.push(_window);
    mockTrace.push(
      `${channel} ${event.worktreeId} ${event.chatId} ${event.queuedMessage ? 'queued' : 'started'}`,
    );
    return true;
  },
}));
jest.mock('../lib/chat-tab-dispatch-utils', () => ({
  removePersistedChatTab: (args: { chatId: string }): Promise<void> => {
    mockTrace.push(`remove ${args.chatId}`);
    return Promise.resolve();
  },
  completePersistedChatTabTurn: (): Promise<void> => Promise.resolve(),
  emitChatDispatchFailure: (): Promise<void> => Promise.resolve(),
  commitProviderChatEvent: (): Promise<void> => Promise.resolve(),
}));
jest.mock('../lib/worktree-chat-turn', () => ({
  dispatchWorktreeChatTurn: (
    args: Record<string, unknown> & { onTurnAccepted?: () => void },
  ): Promise<void> => {
    mockTrace.push(
      `dispatch ${String(args.worktreeId)} ${String(args.chatId)}`,
    );
    mockDispatches.push(args);
    if (mockDispatchError) return Promise.reject(mockDispatchError);
    if (mockNativeAccepts) args.onTurnAccepted?.();
    return Promise.resolve();
  },
}));
jest.mock('../services/chat-queue-service', () => ({
  runAdmittedDirectDispatch: async (
    _target: unknown,
    _userMessageId: string,
    run: (authorization: unknown) => Promise<boolean>,
  ): Promise<void> => {
    await mockBeforeAdmission?.();
    if (mockAdmissionError) {
      const error = mockAdmissionError;
      mockAdmissionError = undefined;
      throw error;
    }
    await run(undefined);
  },
}));
jest.mock('../services/chat-state-service', () => ({
  getChatStateService: (): unknown => ({
    createHookChat: async (
      scope: { worktreeId: string },
      tab: PersistedChatTab,
    ): Promise<string> => {
      await mockBeforePersist?.();
      mockCreatedTabs.push(tab);
      if (mockRemovedChatIds.has(tab.id)) return Promise.resolve('removed');
      mockTrace.push(`persist ${scope.worktreeId} ${tab.id} activate=false`);
      return Promise.resolve('created');
    },
    runWithScopeActivity: async <T>(
      _scope: unknown,
      operation: () => Promise<T>,
    ): Promise<T> => operation(),
  }),
}));
jest.mock('../services/active-chat-input', () => ({
  notifyCanonicalChatStarted: (): Promise<void> => Promise.resolve(),
}));
import type * as AgentSessionModule from '@canopy/core-runtime/node/agent/session';
jest.mock('@canopy/core-runtime/node/agent/session', () => ({
  ...jest.requireActual<typeof AgentSessionModule>(
    '@canopy/core-runtime/node/agent/session',
  ),
  hasActiveChatTurnsForWorktree: (
    projectId: string,
    worktreeId: string,
  ): boolean => mockActiveTargets.has(`${projectId}/${worktreeId}`),
  subscribeChatSessionActivity: (listener: () => void): (() => void) => {
    mockActivityListeners.add(listener);
    return (): void => {
      mockActivityListeners.delete(listener);
    };
  },
}));
jest.mock('../lib/preferences-store', () => ({
  readPreferencesFileDetailed: async (): Promise<{
    preferences: PreferencesData;
    authority: 'ok';
  }> => {
    await mockBeforePrepare?.();
    return { preferences: mockPreferences, authority: 'ok' };
  },
  peekPreferencesLoadError: (): null => null,
  readPreferencesFile: (): Promise<PreferencesData> =>
    Promise.resolve(mockPreferences),
}));
jest.mock('../lib/approvals-persistence', () => ({
  readWorkspaceApprovals: (): Promise<unknown> =>
    Promise.resolve({ version: 1, rules: [] }),
}));
jest.mock('../lib/workspace-approvals-manifest', () => ({
  readWorkspaceApprovalsManifest: (): Promise<unknown> =>
    Promise.resolve({ rules: [] }),
}));
jest.mock('../lib/sidebar-items', () => ({
  readAllSidebarItems: (): Promise<unknown> =>
    Promise.resolve({
      version: 1,
      items: [
        {
          id: 'p',
          name: 'Project',
          repoPath: '/tmp/project',
          color: '#000000',
          worktrees: [],
          collapsed: false,
          order: 0,
          type: 'single-repo',
        },
      ],
    }),
}));
jest.mock('../lib/configured-prompt-resolution', () => ({
  resolveConfiguredPrompt: (args: {
    prompt: string;
    worktreeId: string;
  }): Promise<unknown> => {
    mockPromptWorktreeIds.push(args.worktreeId);
    return Promise.resolve({
      prompt: args.prompt,
      fileReferences: mockFileReferences,
      referencedPluginSelections: mockReferencedPluginSelections,
    });
  },
}));
jest.mock('../integration/claude-terminal-session-service', () => ({
  getClaudeTerminalSessionService: (): unknown => ({
    launch: (request: { chatId: string }): Promise<unknown> => {
      mockTerminalRequests.push(request);
      mockTrace.push(`terminal ${request.chatId}`);
      return Promise.resolve({});
    },
  }),
}));
jest.mock('../feature-flags', () => ({
  getFeatureFlagService: (): unknown => ({ isEnabled: (): boolean => true }),
}));
jest.mock('../observability', () => ({
  getObservabilityService: (): unknown => ({ completeChatTurn: jest.fn() }),
}));

function preferences(): PreferencesData {
  const base = {
    defaultWorktreeProvider: 'codex',
    defaultWorktreeModelByProvider: {
      claude: { model: 'claude-sonnet-4-6', thinkingLevel: 'high' },
      codex: { model: 'gpt-5.5', thinkingLevel: 'medium' },
      ollama: null,
    },
    approvalDefaults: { worktree: 'ask', cowork: 'ask', appAdvisor: 'ask' },
    defaultChatInterfaceMode: 'canopy',
    scriptTimeoutMinutes: 5,
  };
  return base as unknown as PreferencesData;
}

let replayPlaceholders: typeof PlaceholderModule.replayHookChatPlaceholders;
let dir: string;
let hookChat: typeof HookChatModule;
let chatControlsRoute: typeof ChatControlsRouteModule;
let registeredChatHost: HookQueueHost | undefined;
let chatControls: HookQueueChatControls;

function loadChat(loadRoute = false): void {
  mockActivityListeners.clear();
  registeredChatHost = undefined;
  const registerHost = mockRuntime.hookQueue.registerHost.bind(
    mockRuntime.hookQueue,
  );
  const registerSpy = jest
    .spyOn(mockRuntime.hookQueue, 'registerHost')
    .mockImplementation((kind, host) => {
      if (kind === 'chat') registeredChatHost = host;
      registerHost(kind, host);
    });
  try {
    jest.isolateModules(() => {
      // Fresh modules have no row source; main installs one at startup.
      jest
        .requireActual<typeof PathsModule>('../lib/paths')
        .installDesktopWorktreeRowSource();
      const types = jest.requireActual<typeof SharedTypes>(
        '@canopy/desktop-shared/types',
      );
      types.initClaudeModels([{ id: 'claude-sonnet-4-6', label: 'Sonnet' }]);
      types.initCodexModels([
        { id: 'gpt-5.5', label: 'GPT 5.5' },
        { id: 'gpt-5.4', label: 'GPT 5.4' },
      ]);
      hookChat = jest.requireActual<typeof HookChatModule>('../lib/hook-chat');
      if (loadRoute) {
        chatControlsRoute = jest.requireActual<typeof ChatControlsRouteModule>(
          '../canopy-runtime/daemon-hook-queue-chat-controls-route',
        );
      }
      replayPlaceholders = jest.requireActual<typeof PlaceholderModule>(
        '../lib/hook-chat-placeholders',
      ).replayHookChatPlaceholders;
    });
    hookChat.registerHookChatQueueHost(() => null);
  } finally {
    registerSpy.mockRestore();
  }
  chatControls = new HookQueueChatControls({
    operations: mockRuntime.operations,
    payloads: new HookQueuePayloadStore({
      directory: (): string => join(dir, 'hook-queue'),
      writeFileAtomically: (path, text): Promise<void> => writeFile(path, text),
      quarantine: (path): Promise<void> =>
        rename(path, `${path}.damaged-${Date.now()}`),
    }),
    queue: mockRuntime.hookQueue,
    checkoutDir: (): Promise<string | null> => Promise.resolve('/project'),
    host: {
      forceStart: (ref): Promise<{ forced: boolean }> =>
        registeredChatHost?.forceStart
          ? registeredChatHost.forceStart(ref)
          : Promise.resolve({ forced: false }),
      syncChatEdit: (ref, update): Promise<{ applied: boolean }> =>
        Promise.resolve({
          applied: registeredChatHost?.syncChatEdit?.(ref, update) ?? false,
        }),
    },
  });
}
async function runIdentity(): Promise<HookChatModule.HookChatLaunchIdentity> {
  const run = await mockRuntime.operations.admit({
    kind: 'core.initiatedWork.run',
    status: 'running',
    origin: {
      kind: 'hook',
      sourceId: 'project:pr:create',
      context: {
        triggerName: 'pr:create',
        target: 'project',
        invocation: 'automatic',
        projectOwner: { kind: 'personal' },
      },
    },
    owner: { kind: 'principal', id: 'local' },
    scope: { workspaceId: 'p', worktreeId: 'w' },
  });
  return { operationId: run.operation.operationId, actionIndex: 0 };
}
function launch(
  identity: HookChatModule.HookChatLaunchIdentity,
): Promise<HookChatModule.HookChatLaunchResult> {
  return hookChat.launchHookChat({
    identity,
    projectId: 'p',
    worktreeId: 'w',
    action: { type: 'chat', prompt: 'Review', model: 'gpt-5.5' },
    prompt: 'Review',
    triggerName: 'pr:create',
    getWindow: () => null,
  });
}
async function queueOperation(queueId: string): Promise<OperationRecord> {
  const listed = await mockRuntime.operations.list({
    kinds: ['core.initiatedWork.queuedHookChat'],
    limit: 50,
  });
  const found = listed.items.find(
    (operation) => operation.receipt.idempotencyKey === queueId,
  );
  if (!found) throw new Error('Queue operation missing');
  return found;
}
/**
 * How long one wait may take. It stays below the case budget, so a wait that
 * hangs fails with its label instead of the bare Jest timeout.
 */
const SETTLE_TIMEOUT_MS = 20_000;
/**
 * Waits for `check`, up to a deadline rather than a count of polls: each poll
 * reads the ledger, which takes far longer on a loaded CI shard. A stall
 * names what it waited for.
 */
async function until(
  check: () => boolean | Promise<boolean>,
  label = 'the hook queue',
  timeoutMs = SETTLE_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline)
      throw new Error(`Hook queue did not settle: waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}
async function saved(
  queueId: string,
): Promise<Pick<HookQueueSavedEntry, 'revision' | 'payload'>> {
  const value: unknown = JSON.parse(
    await readFile(join(dir, 'hook-queue', `${queueId}.json`), 'utf8'),
  );
  return z.object({ revision: z.number(), payload: z.json() }).parse(value);
}
/**
 * Budget for every case and hook in this file. Each `beforeEach` loads the hook
 * chat module and `restart()` and `loadChat()` load it again, which evaluates a
 * large part of the main-process module graph: about half a second on a quiet
 * machine, but a restarting case has passed 20 s on a loaded CI shard. A case
 * that times out keeps running into the next one, closes that case's runtime
 * and fires its activity listeners, so one slow case fails two.
 */
const RESTART_CASE_TIMEOUT_MS = 60_000;
jest.setTimeout(RESTART_CASE_TIMEOUT_MS);
async function restart(): Promise<void> {
  mockRuntime.operations.close();
  mockRuntime = createTestInitiatedWork(dir);
  loadChat();
  await mockRuntime.operations.whenReconciled();
  await mockRuntime.hookQueue.sweep();
}
function clearActivity(): void {
  mockActiveTargets.clear();
  for (const listener of mockActivityListeners) listener();
}
async function finished(queueId: string): Promise<void> {
  await until(
    async () => (await queueOperation(queueId)).status === 'completed',
    `${queueId} to complete`,
  );
  await until(async () => {
    try {
      await access(join(dir, 'hook-queue', `${queueId}.json`));
      return false;
    } catch {
      return true;
    }
  }, `${queueId} to leave the queue folder`);
}
function queueId(identity: HookChatModule.HookChatLaunchIdentity): string {
  return `queued-hook-${identity.operationId}-${identity.actionIndex}`;
}
function chatId(identity: HookChatModule.HookChatLaunchIdentity): string {
  return `chat-hook-${identity.operationId}-${identity.actionIndex}`;
}
const LEGACY_UUID = '5b0d7c1e-3a2f-5e4d-9c8b-7a6f5e4d3c2b';
const legacyRow = {
  uuid: LEGACY_UUID,
  displayName: 'renamed',
  storageKey: 'w',
  branchName: 'feature',
  createdAt: '2026-11-05T10:00:00Z',
};
/**
 * Lists worktree `w` as one created before UUID IDs, where the row source
 * reads it, so its saved references resolve. Returns the list path to remove.
 */
function writeLegacyWorktreeRow(): string {
  const dataRoot = process.env.CANOPY_DATA_DIR;
  if (!dataRoot) throw new Error('Jest sets a private data root.');
  const listPath = join(dataRoot, 'workspaces', 'p', 'worktrees.json');
  mkdirSync(dirname(listPath), { recursive: true });
  writeFileSync(
    listPath,
    JSON.stringify({ version: 2, worktrees: [legacyRow] }),
  );
  return listPath;
}

beforeEach(() => {
  jest.clearAllMocks();
  dir = mkdtempSync(join(tmpdir(), 'hook-chat-durability-'));
  mockRuntime = createTestInitiatedWork(dir);
  mockTrace.length = 0;
  mockStartedEvents.length = 0;
  mockRemovedEvents.length = 0;
  mockRemovalStatuses.length = 0;
  mockDispatches.length = 0;
  mockCreatedTabs.length = 0;
  mockTerminalRequests.length = 0;
  mockRemovedChatIds.clear();
  mockDeliveredWindows.length = 0;
  mockActiveTargets = new Set(['p/w']);
  mockRendererAvailable = true;
  mockPreferences = preferences();
  mockFileReferences = undefined;
  mockReferencedPluginSelections = undefined;
  mockPromptWorktreeIds.length = 0;
  mockNativeAccepts = true;
  mockDispatchError = undefined;
  mockAdmissionError = undefined;
  mockBeforePrepare = undefined;
  mockBeforeAdmission = undefined;
  mockBeforePersist = undefined;
  mockRevalidate.mockResolvedValue({
    status: 'valid',
    cwd: '/project',
    action: { type: 'chat', prompt: 'Review' },
    hook: {
      hookKey: 'project:pr:create',
      triggerName: 'pr:create',
      label: 'PR created',
      target: 'project',
      actions: [{ type: 'chat', prompt: 'Review' }],
    },
  });
  loadChat();
});
afterEach(() => {
  mockRuntime.operations.close();
  rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

it('never replays a placeholder for an admission that has not committed', async () => {
  const identity = await runIdentity();
  let rejectAdmission: (error: Error) => void = () => {
    throw new Error('Admission has not started');
  };
  const enqueue = jest
    .spyOn(mockRuntime.hookQueue, 'enqueue')
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectAdmission = reject;
        }),
    );
  const launching = launch(identity);
  try {
    await until(() => enqueue.mock.calls.length === 1);
    replayPlaceholders(null);
    expect(mockStartedEvents).toHaveLength(0);
  } finally {
    rejectAdmission(new Error('Ledger unavailable'));
    await expect(launching).rejects.toThrow('Ledger unavailable');
  }
  replayPlaceholders(null);
  expect(mockStartedEvents).toHaveLength(0);
  expect(
    hookChat.hasQueuedHookChat({
      projectId: 'p',
      worktreeId: 'w',
      chatId: chatId(identity),
    }),
  ).toBe(false);
});

it.each([false, true])(
  'coalesces concurrent launches after the final durable queue lookup (delayed: %s)',
  async (delayed) => {
    const identity = await runIdentity();
    clearActivity();
    const enqueue = jest.spyOn(mockRuntime.hookQueue, 'enqueue');
    let results: HookChatModule.HookChatLaunchResult[];
    if (delayed) {
      const lookup = mockRuntime.hookQueue.lookup.bind(mockRuntime.hookQueue);
      let callCount = 0;
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      jest
        .spyOn(mockRuntime.hookQueue, 'lookup')
        .mockImplementation(async (...args) => {
          const call = ++callCount;
          const result = await lookup(...args);
          if (call === 2) await gate;
          return result;
        });
      const pending = launch(identity);
      await until(() => callCount === 2);
      const concurrent = launch(identity);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(callCount).toBe(2);
      release();
      results = await Promise.all([pending, concurrent]);
    } else results = await Promise.all([launch(identity), launch(identity)]);
    expect(results.map((result) => result.status).sort()).toEqual([
      'already_started',
      'started',
    ]);
    expect(enqueue).not.toHaveBeenCalled();
    expect(mockCreatedTabs).toHaveLength(1);
    expect(
      mockStartedEvents.filter((event) => event.queuedMessage),
    ).toHaveLength(0);
    expect(mockDispatches).toHaveLength(1);
  },
);

it('shares a failed admission and lets the identity retry after settlement', async () => {
  const identity = await runIdentity();
  const enqueue = jest
    .spyOn(mockRuntime.hookQueue, 'enqueue')
    .mockRejectedValueOnce(new Error('Admission unavailable'));
  const outcomes = await Promise.allSettled([
    launch(identity),
    launch(identity),
  ]);
  expect(outcomes.map((outcome) => outcome.status)).toEqual([
    'rejected',
    'rejected',
  ]);
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(mockStartedEvents).toHaveLength(0);
  expect(await launch(identity)).toMatchObject({ status: 'queued' });
  expect(enqueue).toHaveBeenCalledTimes(2);
  expect(await chatControls.cancel(queueId(identity), 'local')).toEqual({
    cancelled: true,
  });
});

it(
  'starts a queued hook chat after a restart',
  async () => {
    mockFileReferences = [
      {
        displayPath: 'review.txt',
        absolutePath: '/project/review.txt',
        repoName: 'Project',
        kind: 'text',
        textStart: 7,
      },
    ];
    const identity = await runIdentity();
    expect(await launch(identity)).toMatchObject({
      status: 'queued',
      queueId: queueId(identity),
    });
    expect((await saved(queueId(identity))).payload).toMatchObject({
      fileReferences: mockFileReferences,
    });
    expect(
      JSON.stringify(await queueOperation(queueId(identity))),
    ).not.toContain('/project/review.txt');
    await restart();
    clearActivity();
    await finished(queueId(identity));
    expect(
      mockTrace.filter((line) => line.startsWith('persist ')),
    ).toHaveLength(1);
    expect(mockDispatches).toHaveLength(1);
    expect(mockDispatches[0]).toMatchObject({
      chatId: chatId(identity),
      fileReferences: mockFileReferences,
    });
    expect(await queueOperation(queueId(identity))).toMatchObject({
      status: 'completed',
      outcome: { kind: 'chat', result: 'started' },
    });
  },
  RESTART_CASE_TIMEOUT_MS,
);
it(
  'keeps all seven queued edits across a restart',
  async () => {
    const identity = await runIdentity();
    await launch(identity);
    const target = {
      projectId: 'p',
      worktreeId: 'w',
      chatId: chatId(identity),
    };
    await hookChat.updateQueuedHookChatModel({
      ...target,
      model: 'claude-sonnet-4-6',
    });
    await hookChat.flushPendingQueuedHookChatWrites(target);
    expect(
      await chatControls.setInterfaceMode({
        workspaceId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
        interfaceMode: 'claude-code',
      }),
    ).toEqual({ updated: true });
    hookChat.updateQueuedHookChatCodexFastMode({ ...target, enabled: true });
    await hookChat.updateQueuedHookChatModel({ ...target, model: 'gpt-5.4' });
    hookChat.updateQueuedHookChatThinkingLevel({ ...target, level: 'low' });
    hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
    hookChat.updateQueuedHookChatApprovalMode({ ...target, mode: 'auto' });
    const plugins = {
      collectionIds: ['collection'],
      skillRefs: [],
      pluginRefs: [],
      mcpServerRefs: [],
    };
    hookChat.updateQueuedHookChatPluginSelections({
      ...target,
      pluginSelections: plugins,
      deferredToolsAllowed: false,
    });
    await until(() =>
      saved(queueId(identity)).then(
        (entry) => entry.revision >= 9,
        () => false,
      ),
    );
    expect((await saved(queueId(identity))).payload).toMatchObject({
      model: 'gpt-5.4',
      interfaceMode: 'claude-code',
      retainedCodexSpeed: 'fast',
      planMode: true,
      approvalMode: 'auto',
      thinkingLevel: 'low',
      pluginSelections: plugins,
    });
    await restart();
    clearActivity();
    await finished(queueId(identity));
    expect(mockDispatches[0]).toMatchObject({
      model: 'gpt-5.4',
      planMode: true,
      approvalMode: 'ask',
      thinkingLevel: 'low',
      modelConfig: { speed: 'fast', fastMode: true, thinkingLevel: 'low' },
      pluginSelections: undefined,
      deferredToolsAllowed: false,
    });
    expect(mockCreatedTabs[0]).toMatchObject({ interfaceMode: 'claude-code' });
  },
  RESTART_CASE_TIMEOUT_MS,
);
it(
  'CAN-7153 starts a hook chat queued under the old name of a worktree by its UUID after a restart',
  async () => {
    const identity = await runIdentity();
    expect(await launch(identity)).toMatchObject({ status: 'queued' });
    const listPath = writeLegacyWorktreeRow();
    try {
      await restart();
      clearActivity();
      await finished(queueId(identity));
      expect(mockDispatches).toEqual([
        expect.objectContaining({
          chatId: chatId(identity),
          worktreeId: LEGACY_UUID,
        }),
      ]);
      expect(mockStartedEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ worktreeId: LEGACY_UUID }),
        ]),
      );
    } finally {
      rmSync(listPath, { force: true });
    }
  },
  RESTART_CASE_TIMEOUT_MS,
);
it(
  'keeps recovered hook chats ahead of new ones on their worktree',
  async () => {
    const first = await runIdentity();
    const second = await runIdentity();
    await launch(first);
    await launch(second);
    const release = Promise.withResolvers<void>();
    mockRevalidate.mockImplementation(async () => {
      await release.promise;
      return {
        status: 'valid',
        cwd: '/project',
        action: { type: 'chat', prompt: 'Review' },
        hook: {
          hookKey: 'project:pr:create',
          triggerName: 'pr:create',
          label: 'PR created',
          target: 'project',
          actions: [{ type: 'chat', prompt: 'Review' }],
        },
      };
    });
    mockRuntime.operations.close();
    mockRuntime = createTestInitiatedWork(dir);
    loadChat();
    await mockRuntime.operations.ready();
    clearActivity();
    const third = await runIdentity();
    expect(await launch(third)).toMatchObject({ status: 'queued' });
    release.resolve();
    await mockRuntime.operations.whenReconciled();
    await finished(queueId(third));
    expect(mockDispatches.map((args) => args.chatId)).toEqual([
      chatId(first),
      chatId(second),
      chatId(third),
    ]);
  },
  RESTART_CASE_TIMEOUT_MS,
);
it(
  'returns removed for a cancelled identity after a restart',
  async () => {
    const identity = await runIdentity();
    await launch(identity);
    expect(await chatControls.cancel(queueId(identity), 'local')).toEqual({
      cancelled: true,
    });
    await restart();
    clearActivity();
    expect(await launch(identity)).toEqual({
      status: 'removed',
      chatId: chatId(identity),
    });
    expect(mockDispatches).toHaveLength(0);
  },
  RESTART_CASE_TIMEOUT_MS,
);
it('keeps the entry queued when its cancel cannot be recorded', async () => {
  const identity = await runIdentity();
  await launch(identity);
  jest
    .spyOn(mockRuntime.operations, 'cancel')
    .mockRejectedValueOnce(new Error('Ledger unavailable'));
  await expect(chatControls.cancel(queueId(identity), 'local')).rejects.toThrow(
    'Ledger unavailable',
  );
  expect(
    hookChat.hasQueuedHookChat({
      projectId: 'p',
      worktreeId: 'w',
      chatId: chatId(identity),
    }),
  ).toBe(true);
  expect((await queueOperation(queueId(identity))).status).toBe('queued');
  clearActivity();
  await finished(queueId(identity));
  expect(mockDispatches).toHaveLength(1);
});
it.each([
  ['worktree is gone', 'This worktree no longer exists.'],
  [
    'hook action changed',
    "This hook's action changed, so the queued work was not run.",
  ],
  ['hook is now paused', 'This hook is paused.'],
])(
  'ends a recovered hook chat invalidated when its %s',
  async (_case, message) => {
    const identity = await runIdentity();
    await launch(identity);
    mockRevalidate.mockResolvedValue({ status: 'invalidated', message });
    await restart();
    clearActivity();
    expect(await queueOperation(queueId(identity))).toMatchObject({
      status: 'failed',
      error: { code: 'core.initiatedWork.hookQueue.invalidated', message },
    });
    expect(mockCreatedTabs).toHaveLength(0);
    expect(mockDispatches).toHaveLength(0);
  },
  RESTART_CASE_TIMEOUT_MS,
);
it.each([true, false])(
  'distinguishes an unavailable model from damaged saved data (model unavailable: %s)',
  async (unavailable) => {
    const identity = await runIdentity();
    await launch(identity);
    const savedEntry = await saved(queueId(identity));
    const payload = z.record(z.string(), z.json()).parse(savedEntry.payload);
    await mockRuntime.hookQueue.saveEdit({
      version: 1,
      kind: 'chat',
      queueId: queueId(identity),
      runOperationId: identity.operationId,
      actionIndex: identity.actionIndex,
      revision: 2,
      savedAt: new Date().toISOString(),
      payload: unavailable
        ? { ...payload, model: 'removed-model' }
        : { ...payload, prompt: 17 },
    });
    await restart();
    if (unavailable) expect(mockRevalidate).toHaveBeenCalled();
    else expect(mockRevalidate).not.toHaveBeenCalled();
    expect(await queueOperation(queueId(identity))).toMatchObject({
      status: 'failed',
      error: {
        code: unavailable
          ? 'core.initiatedWork.hookQueue.modelUnavailable'
          : 'core.initiatedWork.hookQueue.invalidated',
        message: unavailable
          ? "The queued hook chat's model is no longer available."
          : "This queued hook work's saved details could not be read, so it was not run.",
      },
    });
    clearActivity();
    expect(mockDispatches).toHaveLength(0);
  },
  RESTART_CASE_TIMEOUT_MS,
);

it.each([true, false])(
  'reconciles a hook chat that may have started with its start claim (claim: %s)',
  async (withClaim) => {
    const identity = await runIdentity();
    await launch(identity);
    const blocked = (): Promise<void> => new Promise(() => {});
    if (withClaim) mockBeforePersist = blocked;
    else mockBeforeAdmission = blocked;
    clearActivity();
    await until(async () => {
      if ((await queueOperation(queueId(identity))).status !== 'running')
        return false;
      return (
        !withClaim ||
        (await mockRuntime.hookChatClaims.lookup({
          runOperationId: identity.operationId,
          chatId: chatId(identity),
          userMessageId: `msg-hook-${identity.operationId}-0`,
          scope: { workspaceId: 'p', worktreeId: 'w' },
        })) !== null
      );
    }, 'the start to run and record its claim');
    mockActiveTargets.add('p/w');
    mockBeforePersist = undefined;
    mockBeforeAdmission = undefined;
    await restart();
    clearActivity();
    await finished(queueId(identity));
    expect(mockDispatches).toHaveLength(withClaim ? 0 : 1);
    expect(mockCreatedTabs).toHaveLength(withClaim ? 0 : 1);
    expect(
      (
        await mockRuntime.operations.list({
          kinds: ['core.initiatedWork.hookChat'],
          limit: 50,
        })
      ).items,
    ).toHaveLength(1);
  },
  RESTART_CASE_TIMEOUT_MS,
);
it(
  'does not confirm a starting cancellation until its ledger write succeeds',
  async () => {
    const identity = await runIdentity();
    await launch(identity);
    let release: () => void = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const markStarting = mockRuntime.hookQueue.markStarting.bind(
      mockRuntime.hookQueue,
    );
    const mark = jest
      .spyOn(mockRuntime.hookQueue, 'markStarting')
      .mockImplementationOnce(async (id) => {
        const result = await markStarting(id);
        await blocked;
        return result;
      });
    const finishCancelled = jest.spyOn(
      mockRuntime.hookQueue,
      'finishCancelled',
    );
    clearActivity();
    await until(() => mark.mock.calls.length === 1);
    const runningOp = await queueOperation(queueId(identity));
    await until(
      async () =>
        (await queueOperation(queueId(identity))).status === 'running',
    );
    const ledger = await mockRuntime.operations.ready();
    const realFinish = ledger.finish.bind(ledger);
    const finish = jest
      .spyOn(ledger, 'finish')
      .mockImplementation((operationId, ...rest) => {
        if (operationId === runningOp.operationId) {
          throw new Error('Cancel write failed');
        }
        return realFinish(operationId, ...rest);
      });
    const cancelling = mockRuntime.operations.cancel(runningOp.operationId, {
      requestedBy: 'local',
      reason: 'Queued hook chat cancelled by user.',
    });
    release();
    await expect(cancelling).rejects.toThrow('Cancel write failed');
    expect(finishCancelled).not.toHaveBeenCalled();
    expect((await queueOperation(queueId(identity))).status).toBe('running');
    expect(mockDispatches).toHaveLength(0);
    finish.mockRestore();
    expect(await chatControls.cancel(queueId(identity), 'local')).toEqual({
      cancelled: true,
    });
    await restart();
    clearActivity();
    expect((await queueOperation(queueId(identity))).status).toBe('cancelled');
    expect(mockDispatches).toHaveLength(0);
  },
  RESTART_CASE_TIMEOUT_MS,
);

it.each([true, false])(
  'keeps an entry cancellable when marking it running fails (force: %s)',
  async (force) => {
    const identity = await runIdentity();
    await launch(identity);
    const mark = jest
      .spyOn(mockRuntime.hookQueue, 'markStarting')
      .mockRejectedValueOnce(new Error('Writer unavailable'));
    if (force)
      await expect(chatControls.force(queueId(identity))).rejects.toThrow(
        'Writer unavailable',
      );
    else {
      clearActivity();
      await until(
        () => mark.mock.calls.length > 0,
        'the start to be marked running',
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect((await queueOperation(queueId(identity))).status).toBe('queued');
    expect(
      hookChat.hasQueuedHookChat({
        projectId: 'p',
        worktreeId: 'w',
        chatId: chatId(identity),
      }),
    ).toBe(true);
    expect(await chatControls.cancel(queueId(identity), 'local')).toEqual({
      cancelled: true,
    });
    await restart();
    clearActivity();
    expect(mockDispatches).toHaveLength(0);
  },
  RESTART_CASE_TIMEOUT_MS,
);

it('retries a failed running transition on later activity ahead of newer work', async () => {
  const first = await runIdentity();
  await launch(first);
  const mark = jest
    .spyOn(mockRuntime.hookQueue, 'markStarting')
    .mockRejectedValueOnce(new Error('Writer unavailable'));
  clearActivity();
  await until(() => mark.mock.calls.length === 1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const second = await runIdentity();
  await launch(second);
  expect(mark).toHaveBeenCalledTimes(1);
  clearActivity();
  await finished(queueId(first));
  await finished(queueId(second));
  expect(mockDispatches.map((request) => request.chatId)).toEqual([
    chatId(first),
    chatId(second),
  ]);
});

it('retains a core-cancelled placeholder until the terminal ledger write succeeds', async () => {
  const identity = await runIdentity();
  await launch(identity);
  const operation = await queueOperation(queueId(identity));
  const ledger = await mockRuntime.operations.ready();
  jest.spyOn(ledger, 'finish').mockImplementationOnce(() => {
    throw new Error('Terminal ledger write failed');
  });
  await expect(
    mockRuntime.operations.cancel(operation.operationId, {
      requestedBy: 'portal-client',
      reason: 'stop',
    }),
  ).rejects.toThrow('Terminal ledger write failed');
  expect(
    hookChat.hasQueuedHookChat({
      projectId: 'p',
      worktreeId: 'w',
      chatId: chatId(identity),
    }),
  ).toBe(true);
  expect(mockRemovedEvents).toHaveLength(0);
  clearActivity();
  expect(await chatControls.force(queueId(identity))).toEqual({
    forced: false,
  });
  expect(await chatControls.cancel(queueId(identity), 'local')).toEqual({
    cancelled: true,
  });
  expect((await queueOperation(queueId(identity))).status).toBe('cancelled');
  expect(mockRemovedEvents).toHaveLength(1);
  clearActivity();
  expect(mockDispatches).toHaveLength(0);
});

it('cancels a waiting hook chat through core.operation.cancel', async () => {
  const identity = await runIdentity();
  await launch(identity);
  const operation = await queueOperation(queueId(identity));
  await mockRuntime.operations.cancel(operation.operationId, {
    requestedBy: 'portal-client',
    reason: 'stop',
  });
  expect(
    hookChat.hasQueuedHookChat({
      projectId: 'p',
      worktreeId: 'w',
      chatId: chatId(identity),
    }),
  ).toBe(false);
  expect((await queueOperation(queueId(identity))).status).toBe('cancelled');
  expect(mockRemovedEvents).toEqual([
    {
      projectId: 'p',
      worktreeId: 'w',
      chatId: chatId(identity),
      queueId: queueId(identity),
    },
  ]);
  expect(await Promise.all(mockRemovalStatuses)).toEqual(['cancelled']);
  clearActivity();
  expect(mockDispatches).toHaveLength(0);
});

describe('revalidateQueuedHookWork', () => {
  it('invalidates queued work whose worktree no longer exists', async () => {
    const identity = await runIdentity();
    await launch(identity);
    jest
      .mocked(readWorkspaceWorktreesDetailed)
      .mockResolvedValue({ authority: 'ok', worktrees: [] });
    const recovery = jest.requireActual<typeof RecoveryModule>(
      '../lib/hook-recovery',
    );
    expect(
      await recovery.revalidateQueuedHookWork(
        await queueOperation(queueId(identity)),
        0,
        'chat',
        new AbortController().signal,
      ),
    ).toEqual({
      status: 'invalidated',
      message: 'This worktree no longer exists.',
    });
  });
  it('invalidates queued work whose hook action changed', async () => {
    const identity = await runIdentity();
    await launch(identity);
    jest.mocked(readWorkspaceWorktreesDetailed).mockResolvedValue({
      authority: 'ok',
      worktrees: [
        {
          uuid: 'w',
          displayName: 'w',
          branchName: 'feature',
          createdAt: '2026-11-05T10:00:00Z',
        },
      ],
    });
    jest.mocked(resolveHookForRun).mockResolvedValue({
      hook: {
        hookKey: 'project:pr:create',
        triggerName: 'pr:create',
        label: 'PR created',
        target: 'project',
        actions: [{ type: 'command', command: 'notify' }],
      },
      cwd: '/project',
      workspaceId: 'p',
      repoStorageKey: 'project',
    });
    const recovery = jest.requireActual<typeof RecoveryModule>(
      '../lib/hook-recovery',
    );
    expect(
      await recovery.revalidateQueuedHookWork(
        await queueOperation(queueId(identity)),
        0,
        'chat',
        new AbortController().signal,
      ),
    ).toEqual({
      status: 'invalidated',
      message: "This hook's action changed, so the queued work was not run.",
    });
  });
  it('CAN-7153 keeps work queued under the old name of a worktree valid once its row is keyed by a UUID', async () => {
    const identity = await runIdentity();
    await launch(identity);
    const listPath = writeLegacyWorktreeRow();
    try {
      jest.mocked(readWorkspaceWorktreesDetailed).mockResolvedValue({
        authority: 'ok',
        worktrees: [legacyRow],
      });
      jest.mocked(resolveHookForRun).mockResolvedValue({
        hook: {
          hookKey: 'project:pr:create',
          triggerName: 'pr:create',
          label: 'PR created',
          target: 'project',
          actions: [{ type: 'chat', prompt: 'Review' }],
        },
        cwd: '/project',
        workspaceId: 'p',
        repoStorageKey: 'project',
      });
      const recovery = jest.requireActual<typeof RecoveryModule>(
        '../lib/hook-recovery',
      );
      expect(
        await recovery.revalidateQueuedHookWork(
          await queueOperation(queueId(identity)),
          0,
          'chat',
          new AbortController().signal,
        ),
      ).toEqual(expect.objectContaining({ status: 'valid' }));
    } finally {
      rmSync(listPath, { force: true });
    }
  });
});

describe('saved queued hook chat authority (CAN-8204)', () => {
  type QueuedChatAction = Parameters<
    typeof HookChatModule.launchHookChat
  >[0]['action'];
  type SavedJson = z.infer<ReturnType<typeof z.json>>;
  const keptPlugins = {
    collectionIds: ['kept'],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
  };

  function hookAction(
    extra: Pick<QueuedChatAction, 'approvalMode' | 'pluginSelections'> = {},
  ): QueuedChatAction {
    return { type: 'chat', prompt: 'Review', model: 'gpt-5.5', ...extra };
  }
  function todayIs(action: QueuedChatAction): void {
    mockRevalidate.mockResolvedValue({
      status: 'valid',
      cwd: '/project',
      action,
      hook: {
        hookKey: 'project:pr:create',
        triggerName: 'pr:create',
        label: 'PR created',
        target: 'project',
        actions: [action],
      },
    });
  }
  function autoByDefault(): void {
    mockPreferences = {
      ...mockPreferences,
      approvalDefaults: {
        worktree: 'auto',
        cowork: 'auto',
        appAdvisor: 'auto',
      },
    };
  }
  async function queued(
    action: QueuedChatAction = hookAction(),
  ): Promise<HookChatModule.HookChatLaunchIdentity> {
    todayIs(action);
    const identity = await runIdentity();
    expect(
      await hookChat.launchHookChat({
        identity,
        projectId: 'p',
        worktreeId: 'w',
        action,
        prompt: 'Review',
        triggerName: 'pr:create',
        getWindow: () => null,
      }),
    ).toMatchObject({ status: 'queued' });
    return identity;
  }
  async function editSaved(
    identity: HookChatModule.HookChatLaunchIdentity,
    edit: Record<string, SavedJson>,
  ): Promise<void> {
    const savedEntry = await saved(queueId(identity));
    const payload = z.record(z.string(), z.json()).parse(savedEntry.payload);
    await mockRuntime.hookQueue.saveEdit({
      version: 1,
      kind: 'chat',
      queueId: queueId(identity),
      runOperationId: identity.operationId,
      actionIndex: identity.actionIndex,
      revision: savedEntry.revision + 1,
      savedAt: new Date().toISOString(),
      payload: { ...payload, ...edit },
    });
  }
  async function resumedDispatch(
    identity: HookChatModule.HookChatLaunchIdentity,
  ): Promise<Record<string, unknown>> {
    await restart();
    clearActivity();
    await finished(queueId(identity));
    expect(mockDispatches).toHaveLength(1);
    const [dispatch] = mockDispatches;
    if (!dispatch) throw new Error('The resumed hook chat was not dispatched');
    return dispatch;
  }

  it(
    'a saved file raised to full-access resumes in the mode the hook would get now',
    async () => {
      const identity = await queued();
      await editSaved(identity, { approvalMode: 'full-access' });
      expect(await resumedDispatch(identity)).toMatchObject({
        approvalMode: 'ask',
      });
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  it(
    'a hook whose action now names a stricter mode resumes in that mode',
    async () => {
      autoByDefault();
      const identity = await queued();
      expect((await saved(queueId(identity))).payload).toMatchObject({
        approvalMode: 'auto',
      });
      todayIs(hookAction({ approvalMode: 'ask' }));
      expect(await resumedDispatch(identity)).toMatchObject({
        approvalMode: 'ask',
      });
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  it(
    'a saved file that lowers the mode keeps the lower mode',
    async () => {
      autoByDefault();
      const identity = await queued();
      await editSaved(identity, { approvalMode: 'ask' });
      expect(await resumedDispatch(identity)).toMatchObject({
        approvalMode: 'ask',
      });
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  it(
    'an unedited queued hook chat resumes in its prepared mode',
    async () => {
      autoByDefault();
      const identity = await queued();
      expect(await resumedDispatch(identity)).toMatchObject({
        approvalMode: 'auto',
      });
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  it(
    'a saved file that adds plugins resumes with only those the hook selects now',
    async () => {
      const identity = await queued(
        hookAction({ pluginSelections: keptPlugins }),
      );
      await editSaved(identity, {
        pluginSelections: { ...keptPlugins, collectionIds: ['kept', 'added'] },
      });
      expect(await resumedDispatch(identity)).toMatchObject({
        pluginSelections: { collectionIds: ['kept'] },
      });
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  it(
    'a saved file that drops a plugin keeps it dropped',
    async () => {
      const identity = await queued(
        hookAction({ pluginSelections: keptPlugins }),
      );
      await editSaved(identity, {
        pluginSelections: { ...keptPlugins, collectionIds: [] },
      });
      expect(await resumedDispatch(identity)).toMatchObject({
        pluginSelections: { collectionIds: [] },
      });
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  it(
    'a saved file that grants deferred tools resumes without that grant',
    async () => {
      const identity = await queued();
      await editSaved(identity, { deferredToolsAllowed: true });
      expect(
        (await resumedDispatch(identity)).deferredToolsAllowed,
      ).toBeUndefined();
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  it(
    'a saved file that refuses deferred tools keeps the refusal',
    async () => {
      const identity = await queued();
      await editSaved(identity, { deferredToolsAllowed: false });
      expect(await resumedDispatch(identity)).toMatchObject({
        deferredToolsAllowed: false,
      });
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  it(
    'a saved file naming another worktree than its record is not run',
    async () => {
      const identity = await queued();
      await editSaved(identity, { worktreeId: 'w2' });
      await restart();
      clearActivity();
      await until(async () => {
        const { status } = await queueOperation(queueId(identity));
        return status === 'completed' || status === 'failed';
      }, 'the edited queued hook chat to settle');
      expect(await queueOperation(queueId(identity))).toMatchObject({
        status: 'failed',
        error: {
          code: 'core.initiatedWork.hookQueue.invalidated',
          message:
            "This queued hook chat's saved details do not match its record, so it was not run.",
        },
      });
      expect(mockDispatches).toHaveLength(0);
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  it(
    'an unedited queued hook chat keeps a plugin its prompt references',
    async () => {
      mockReferencedPluginSelections = {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [
          {
            kind: 'plugin',
            marketplaceId: 'team-market',
            pluginName: 'reviewer',
          },
        ],
      };
      const identity = await queued();
      const { pluginSelections } = await resumedDispatch(identity);
      expect(stableStringify(pluginSelections)).toBe(
        stableStringify({
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [
            { marketplaceId: 'team-market', pluginName: 'reviewer' },
          ],
          mcpServerRefs: [],
          mcpHttpAuthPreferences: [],
        }),
      );
    },
    RESTART_CASE_TIMEOUT_MS,
  );
  it(
    "a hook chat queued under a worktree's old ID keeps its authority after the UUID switch",
    async () => {
      autoByDefault();
      mockReferencedPluginSelections = {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [
          {
            kind: 'plugin',
            marketplaceId: 'team-market',
            pluginName: 'reviewer',
          },
        ],
      };
      const identity = await queued();
      const listPath = writeLegacyWorktreeRow();
      try {
        await restart();
        clearActivity();
        await until(async () => {
          const { status } = await queueOperation(queueId(identity));
          return status === 'completed' || status === 'failed';
        }, 'the queued hook chat to settle');
        const { status, error } = await queueOperation(queueId(identity));
        expect({ status, message: error?.message }).toEqual({
          status: 'completed',
          message: undefined,
        });
        expect(mockPromptWorktreeIds[mockPromptWorktreeIds.length - 1]).toBe(
          LEGACY_UUID,
        );
        expect(mockDispatches).toHaveLength(1);
        expect(mockDispatches[0]).toMatchObject({
          worktreeId: LEGACY_UUID,
          approvalMode: 'auto',
          pluginSelections: {
            pluginRefs: [
              { marketplaceId: 'team-market', pluginName: 'reviewer' },
            ],
          },
        });
      } finally {
        rmSync(listPath, { force: true });
      }
    },
    RESTART_CASE_TIMEOUT_MS,
  );
});

describe('CAN-9910 daemon queued hook-chat control routes', () => {
  it(
    'routes chat:cancel-queued-hook-chat, chat:force-queued-hook-chat, and chat:set-queued-hook-chat-interface-mode to core.initiatedWork.queue.chat.* after flushing pending model writes',
    async () => {
      loadChat(true);
      const { IPC_CHANNELS } = jest.requireActual<typeof SharedTypes>(
        '@canopy/desktop-shared/types',
      );
      expect([
        IPC_CHANNELS.chatCancelQueuedHookChat,
        IPC_CHANNELS.chatForceQueuedHookChat,
        IPC_CHANNELS.chatSetQueuedHookChatInterfaceMode,
      ]).toEqual([
        'chat:cancel-queued-hook-chat',
        'chat:force-queued-hook-chat',
        'chat:set-queued-hook-chat-interface-mode',
      ]);
      const identity = await runIdentity();
      await launch(identity);
      const target = {
        projectId: 'p',
        worktreeId: 'w',
        chatId: chatId(identity),
      };
      await hookChat.updateQueuedHookChatModel({
        ...target,
        model: 'claude-sonnet-4-6',
      });

      const instructions: Array<{ name: string; params: unknown }> = [];
      let savedBeforeSetMode:
        | Pick<HookQueueSavedEntry, 'revision' | 'payload'>
        | undefined;
      const ownerClient = {
        instruction: jest.fn(
          async (name: string, params: unknown): Promise<unknown> => {
            instructions.push({ name, params });
            if (name === 'core.initiatedWork.queue.chat.setInterfaceMode') {
              savedBeforeSetMode = await saved(queueId(identity));
              return { updated: true };
            }
            if (name === 'core.initiatedWork.queue.chat.force')
              return { forced: true };
            if (name === 'core.initiatedWork.queue.chat.cancel')
              return { cancelled: true };
            throw new Error(`Unexpected instruction: ${name}`);
          },
        ),
      };
      (
        mockRuntime.hookQueue as unknown as {
          attachedOwnerClient: () => Promise<typeof ownerClient>;
        }
      ).attachedOwnerClient = (): Promise<typeof ownerClient> =>
        Promise.resolve(ownerClient);

      expect(
        chatControlsRoute.DAEMON_HOOK_QUEUE_CHAT_CONTROLS_PLATFORMS,
      ).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });

      await expect(
        chatControlsRoute.setQueuedHookChatInterfaceModeInDaemon({
          projectId: 'p',
          worktreeId: 'w',
          chatId: chatId(identity),
          interfaceMode: 'claude-code',
        }),
      ).resolves.toEqual({ updated: true });
      expect(savedBeforeSetMode?.payload).toMatchObject({
        model: 'claude-sonnet-4-6',
        providerType: 'claude',
      });

      await expect(
        chatControlsRoute.forceQueuedHookChatInDaemon(queueId(identity)),
      ).resolves.toEqual({ forced: true });
      await expect(
        chatControlsRoute.cancelQueuedHookChatInDaemon(queueId(identity)),
      ).resolves.toEqual({ cancelled: true });

      expect(instructions).toEqual([
        {
          name: 'core.initiatedWork.queue.chat.setInterfaceMode',
          params: {
            workspaceId: 'p',
            worktreeId: 'w',
            chatId: chatId(identity),
            interfaceMode: 'claude-code',
          },
        },
        {
          name: 'core.initiatedWork.queue.chat.force',
          params: { queueId: queueId(identity) },
        },
        {
          name: 'core.initiatedWork.queue.chat.cancel',
          params: { queueId: queueId(identity) },
        },
      ]);
    },
    RESTART_CASE_TIMEOUT_MS,
  );

  it('drives the real hook-chat host forceStart and syncChatEdit through createDaemonHookQueueRoute', async () => {
    const { createDaemonHookQueueRoute } =
      await import('../canopy-runtime/daemon-hook-queue-route');
    const opened: Array<Record<string, unknown>> = [];
    const resumed: Array<Record<string, unknown>> = [];
    let pushFrame: (item: unknown) => void = () => undefined;
    const client = {
      signal: new AbortController().signal,
      manifest: {
        schemaRevisions: new Map([
          ['core.initiatedWork.queue.hostRequests', 5],
          ['core.initiatedWork.queue.resume', 5],
        ]),
      },
      openStream: (
        _name: string,
        params: Record<string, unknown>,
        handlers: { onFrame(frame: unknown): void },
      ): Promise<{ close(): void }> => {
        opened.push(params);
        pushFrame = (item): void => handlers.onFrame({ kind: 'item', item });
        return Promise.resolve({ close: (): void => undefined });
      },
      instruction: (
        _name: string,
        params: Record<string, unknown>,
      ): Promise<unknown> => {
        resumed.push(params);
        return Promise.resolve({ status: 'ack' });
      },
    };
    const route = createDaemonHookQueueRoute({
      client: () => Promise.resolve(client as never),
      base: () => Promise.resolve('/project'),
      getOperation: (operationId) => mockRuntime.operations.get(operationId),
      cancelQueuedPipeline: () => Promise.resolve(false),
      onError: (): void => undefined,
    });
    if (!registeredChatHost)
      throw new Error(
        'Expected registerHookChatQueueHost to register chat host',
      );
    route.queue.registerHost('chat', registeredChatHost);
    await until(() => opened.length === 1, 'hostRequests open');
    expect(opened[0]).toMatchObject({ chatControls: true });

    const identity = await runIdentity();
    await launch(identity);
    const target = {
      projectId: 'p',
      worktreeId: 'w',
      chatId: chatId(identity),
    };
    await hookChat.updateQueuedHookChatModel({
      ...target,
      model: 'claude-sonnet-4-6',
    });
    await hookChat.flushPendingQueuedHookChatWrites(target);

    // Trigger a failed main edit so persistFailed is true before syncChatEdit runs.
    const saveEditSpy = jest.spyOn(mockRuntime.hookQueue, 'saveEdit');
    saveEditSpy.mockRejectedValueOnce(new Error('Transient edit failure'));
    hookChat.updateQueuedHookChatPlanMode({ ...target, enabled: true });
    await hookChat.flushPendingQueuedHookChatWrites(target);
    saveEditSpy.mockClear();

    const op = await queueOperation(queueId(identity));

    // Stale revision is rejected without mutating projection or writing disk.
    pushFrame({
      step: 'syncChatEdit',
      kind: 'chat',
      operationId: op.operationId,
      queueId: queueId(identity),
      operation: op,
      requestId: 'req-sync-stale',
      generation: 1,
      revision: 1,
      interfaceMode: 'auto',
    });
    await until(() => resumed.length === 1, 'stale syncChatEdit answer');
    expect(resumed[0]).toEqual({
      requestId: 'req-sync-stale',
      generation: 1,
      answer: { status: 'synced', applied: false },
    });

    // Current revision applies to the real host projection without writing back to disk
    // and without clearing persistFailed.
    pushFrame({
      step: 'syncChatEdit',
      kind: 'chat',
      operationId: op.operationId,
      queueId: queueId(identity),
      operation: op,
      requestId: 'req-sync-ok',
      generation: 1,
      revision: 4,
      interfaceMode: 'claude-code',
    });
    await until(() => resumed.length === 2, 'applied syncChatEdit answer');
    expect(resumed[1]).toEqual({
      requestId: 'req-sync-ok',
      generation: 1,
      answer: { status: 'synced', applied: true },
    });
    expect(saveEditSpy).not.toHaveBeenCalled();

    // Real forceStart retries the earlier failed persistNow (proving persistFailed
    // stayed set) carrying both planMode and synced interfaceMode, then launches
    // the Claude Code terminal and answers forced: true.
    pushFrame({
      step: 'forceStart',
      kind: 'chat',
      operationId: op.operationId,
      queueId: queueId(identity),
      operation: op,
      requestId: 'req-force-ok',
      generation: 1,
    });
    await until(() => resumed.length === 3, 'forceStart answer');
    expect(saveEditSpy).toHaveBeenCalledTimes(1);
    expect(saveEditSpy.mock.calls[0]?.[0]?.payload).toMatchObject({
      planMode: true,
      interfaceMode: 'claude-code',
    });
    expect(mockTerminalRequests).toEqual([
      expect.objectContaining({
        chatId: chatId(identity),
        interfaceMode: 'claude-code',
      }),
    ]);
    expect(resumed[2]).toEqual({
      requestId: 'req-force-ok',
      generation: 1,
      answer: { status: 'forced', forced: true },
    });

    // M2: syncChatEdit returns applied: false while an entry is already starting.
    const startingId = await runIdentity();
    await launch(startingId);
    let releaseStart: () => void = () => {};
    const blockedStart = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const realMarkStarting = mockRuntime.hookQueue.markStarting.bind(
      mockRuntime.hookQueue,
    );
    const markSpy = jest
      .spyOn(mockRuntime.hookQueue, 'markStarting')
      .mockImplementationOnce(async (id) => {
        await blockedStart;
        return realMarkStarting(id);
      });
    clearActivity();
    await until(
      () => markSpy.mock.calls.length === 1,
      'starting entry blocked',
    );
    const startingOp = await queueOperation(queueId(startingId));
    pushFrame({
      step: 'syncChatEdit',
      kind: 'chat',
      operationId: startingOp.operationId,
      queueId: queueId(startingId),
      operation: startingOp,
      requestId: 'req-sync-starting',
      generation: 1,
      revision: 2,
      interfaceMode: 'claude-code',
    });
    await until(() => resumed.length === 4, 'starting syncChatEdit answer');
    expect(resumed[3]).toEqual({
      requestId: 'req-sync-starting',
      generation: 1,
      answer: { status: 'synced', applied: false },
    });
    releaseStart();
    await finished(queueId(startingId));
    route.close();
  });

  it('skips finishQueue on a starting start error when coreCancelPending is set so daemon cancel still returns cancelled: true', async () => {
    const identity = await runIdentity();
    await launch(identity);
    let reachedPersist: () => void = () => {};
    const persistReached = new Promise<void>((resolve) => {
      reachedPersist = resolve;
    });
    let failPersist: (error: Error) => void = () => {};
    mockBeforePersist = (): Promise<void> => {
      reachedPersist();
      return new Promise<void>((_resolve, reject) => {
        failPersist = reject;
      });
    };
    const finishFailed = jest.spyOn(mockRuntime.hookQueue, 'finishFailed');
    if (!registeredChatHost)
      throw new Error(
        'Expected registerHookChatQueueHost to register chat host',
      );
    let hostCancelEntered: () => void = () => {};
    const hostCancelReady = new Promise<void>((resolve) => {
      hostCancelEntered = resolve;
    });
    const realHostCancel = registeredChatHost.cancel.bind(registeredChatHost);
    jest
      .spyOn(registeredChatHost, 'cancel')
      .mockImplementation(async (ref): Promise<void> => {
        const pending = realHostCancel(ref);
        hostCancelEntered();
        return pending;
      });
    clearActivity();
    await persistReached;
    await until(
      async () =>
        (await queueOperation(queueId(identity))).status === 'running',
      'entry running before cancel',
    );
    const cancelling = chatControls.cancel(queueId(identity), 'local');
    await hostCancelReady;
    failPersist(new Error('Tab persistence failed'));
    await expect(cancelling).resolves.toEqual({ cancelled: true });
    expect(finishFailed).not.toHaveBeenCalled();
    expect(mockTrace).toContain(`remove ${chatId(identity)}`);
    expect((await queueOperation(queueId(identity))).status).toBe('cancelled');
    expect(mockDispatches).toHaveLength(0);
  });
});
