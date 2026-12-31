import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PersistedChatTab } from '@canopy/agent-transcript/chat-state/types';
import type { InputRow } from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import { terminalPresentationPrompt } from '@canopy/desktop-shared/lib/terminal-presentation';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { CoreTerminalClaudeLaunchSettleParamsSchema } from '@canopy/protocol/canopy-core';
import type { AgentSenderRequestFields } from '../../agent-messaging/sender-context';
import {
  createTurnOriginDaemon,
  type TurnOriginDaemon,
} from '../../remote-control/__tests__/helpers/turn-origin-daemon';
import type * as WatchersModule from '../../app-advisor/watchers';
import type * as DaemonChatSession from '../../canopy-runtime/daemon-chat-session';
import type * as SessionService from '../../integration/claude-terminal-session-service';
import type * as OriginModule from '../../remote-control/host/terminal-input-origin';
import type * as HookRouteModule from '../daemon-claude-terminal-hook-route';
import {
  daemonOutage,
  FakeTerminalChat,
  overriding,
  TARGET,
  withFlippedMain,
} from './daemon-claude-terminal-chat-route-suite';

const LIVE = {
  ...TARGET,
  sequence: 2,
  runtimeDir: 'runtime',
  state: { sessionKey: 'sess', terminalId: 'pty', turnState: 'idle' },
};

type LiveRecord = typeof LIVE & { automationTurnInputId?: string };

interface Terminal {
  readonly service: SessionService.DefaultClaudeTerminalSessionService;
  readonly record: LiveRecord;
  readonly written: string[];
  readonly send: (key?: string, data?: string) => Promise<void>;
  readonly submit: (prompt: string) => Promise<void>;
  readonly automation: () => boolean;
}

async function openTerminal(recordAudit = false): Promise<Terminal> {
  const {
    DefaultClaudeTerminalSessionService,
    getClaudeTerminalSessionService,
  }: typeof SessionService =
    await import('../../integration/claude-terminal-session-service');
  const { recordTerminalInput } =
    await import('../../remote-control/host/terminal-input-origin');
  const service = getClaudeTerminalSessionService();
  if (!(service instanceof DefaultClaudeTerminalSessionService))
    throw new Error('Expected the default terminal session service.');
  const record: LiveRecord = { ...LIVE, state: { ...LIVE.state } };
  Object.assign(service, {
    records: new Map([['p\0w\0c', record]]),
    recordsByTerminalId: new Map([['pty', record]]),
    acceptWatcherInput: () => Promise.resolve(),
    beginPlanTurn: () => undefined,
    ...(!recordAudit && { openAuditTurn: (): void => undefined }),
    openTurnDiffCapture: () => Promise.resolve(),
    recordDiagnostic: () => undefined,
    syncTranscriptForHook: () => Promise.resolve(undefined),
    scheduleTrailingTranscriptSync: () => undefined,
  });
  const written: string[] = [];
  return {
    service,
    record,
    written,
    send: async (key, data): Promise<void> => {
      const write = (): void => {
        written.push(key ?? 'typed');
        recordTerminalInput(TARGET, false, data);
      };
      const authorization = service.authorizeAgentInputTerminalWrite(
        'pty',
        key,
      );
      if (!authorization) return write();
      await authorization.then(write, async (error: unknown) => {
        await service.recordPlanImplementationWriteFailure('pty', key);
        throw error;
      });
    },
    automation: () => service.runningAutomationTurn(TARGET),
    submit: (prompt) =>
      service.markHookState({
        sessionKey: 'sess',
        hookEventName: 'UserPromptSubmit',
        hookPayload: { prompt },
      }),
  };
}

function watcherRow(
  chatId: string,
  released: string[],
): Record<string, () => unknown> {
  let service: unknown;
  const getAppAdvisorWatcherService = (): unknown => {
    service ??= Object.assign(
      jest
        .requireActual<typeof WatchersModule>('../../app-advisor/watchers')
        .getAppAdvisorWatcherService(),
      {
        readSharedWatchers: () =>
          Promise.resolve([
            {
              id: 'watcher-row',
              status: 'active',
              trigger: 'worktree_chat_completion',
              chatDeliveryId: 'd1',
              destination: { projectId: 'p', worktreeId: 'w', chatId },
            },
          ]),
        chatRowAccess: () => Promise.resolve({ allowed: true }),
        releaseChatDeliveryAuthority: (id: string) => {
          released.push(id);
          return Promise.resolve();
        },
      },
    );
    return service;
  };
  return {
    '../../app-advisor/watchers': overriding('../../app-advisor/watchers', {
      getAppAdvisorWatcherService,
    }),
    '../../project-discovery/chat-target': overriding(
      '../../project-discovery/chat-target',
      {
        resolveAuthorizedChatTarget: () =>
          Promise.resolve({
            address: { projectId: 'p', taskId: 'w', chatId: 'c' },
          }),
      },
    ),
  };
}

const BOT = { projectId: 'app-advisor', worktreeId: 'bot-task', chatId: 's' };
const CREATED = '2026-12-21T00:00:00.000Z';

function chatSnapshot({
  workspaceId,
  worktreeId,
}: {
  workspaceId: string;
  worktreeId: string;
}): unknown {
  const chatId = workspaceId === BOT.projectId ? BOT.chatId : TARGET.chatId;
  return {
    workspaceId,
    worktreeId,
    revision: 1,
    tabs: {
      activeTabId: chatId,
      items: [
        {
          chatId,
          kind: 'chat',
          title: `Chat ${chatId}`,
          createdAt: CREATED,
          readOnly: false,
          unread: false,
          todos: [],
          taskTodos: [],
          facts: {},
        },
      ],
    },
    archives: [],
    runtimeByChatId: {},
    queue: [],
  };
}

function senderFacts(senderRead: () => void): Record<string, () => unknown> {
  const query = (
    _operation: string,
    { scope }: { scope: { workspaceId: string; worktreeId: string } },
  ): Promise<unknown> => {
    if (scope.workspaceId === BOT.projectId) senderRead();
    return Promise.resolve(chatSnapshot(scope));
  };
  const facts: Record<string, Record<string, unknown>> = {
    '../../canopy-runtime/desktop-runtime': {
      getActiveDesktopRuntimeIfAccepting: () => ({
        daemonChatStatePort: {},
        query,
      }),
    },
    '../../pipeline-editor/workflow-scope-access': {
      assertWorkflowChatScopeAccess: () => Promise.resolve(),
    },
    '../../services/background-execution-context': {
      resolveBackgroundWorkspaceTarget: () =>
        Promise.resolve({ workspaceType: 'single-repo' }),
    },
    '../../lib/workspace-persistence': {
      readWorkspaceWorktreesDetailed: () =>
        Promise.resolve({ authority: 'ok', worktrees: [{ uuid: 'w' }] }),
    },
    '../../lib/project-owner': {
      resolveProjectSavedOwner: () => Promise.resolve({ kind: 'personal' }),
    },
    '../../lib/sidebar-items': {
      readWorkspaceIndexEntry: () => Promise.resolve({ name: 'Project' }),
    },
    '../../project-discovery/owner-policy': {
      requireAuthorizedProject: () => Promise.resolve({}),
    },
    '../../lib/cowork-work-entries-file': {
      readWorkEntriesFile: () =>
        Promise.resolve({
          version: 1,
          entries: [{ id: BOT.worktreeId, createdAt: CREATED }],
        }),
    },
  };
  return Object.fromEntries(
    Object.entries(facts).map(([path, exports]) => [
      path,
      overriding(path, exports),
    ]),
  );
}

async function botPromptFields(): Promise<AgentSenderRequestFields> {
  const { rebindAgentSenderRequest } =
    await import('../../agent-messaging/sender-context');
  const sender = {
    kind: 'bot',
    botId: 'app_advisor',
    taskId: BOT.worktreeId,
    chatId: BOT.chatId,
  };
  return rebindAgentSenderRequest(
    {
      agentSent: { sender, chatTitle: 'Bot chat', projectLabel: 'Bot' },
      provenance: {
        version: 1,
        capturedAt: CREATED,
        acceptedInputId: 'captured',
        sender,
        owner: { kind: 'none' },
      },
    },
    'agent',
    TARGET.projectId,
  );
}

const PROJECT_SENDER = {
  kind: 'project',
  projectType: 'code',
  projectId: 'sender-project',
  taskId: 'sender-task',
  chatId: 'sender-chat',
};

function savedLedger(chat: FakeTerminalChat): unknown {
  return {
    version: 1,
    epoch: 0,
    rows: [...chat.inputs].map(([id, input]) => ({
      id,
      revision: input.revision,
      createdAt: 0,
      state: 'pending',
      text: '',
      settingsKey: '',
      payload: {
        ...TARGET,
        userMessageId: id,
        text: '',
        ...(input.nativeAutomation && { nativeAutomationRunInputId: id }),
        ...(input.agent && {
          agentSent: {
            sender: PROJECT_SENDER,
            chatTitle: 'Sender',
            projectLabel: 'Project',
          },
          agentSenderProvenance: {
            version: 1,
            capturedAt: CREATED,
            acceptedInputId: id,
            sender: PROJECT_SENDER,
            owner: { kind: 'personal' },
          },
          hiddenContext: {
            kind: 'agent-sender-context',
            text: 'From an agent.',
          },
        }),
      },
      currentAttemptId: id,
      attempts: [
        {
          id,
          provider: 'claude',
          generation: 'managed-terminal',
          createdAt: 0,
        },
      ],
    })),
  };
}

interface PromptDaemon {
  readonly saved: TurnOriginDaemon;
  asked?: () => void;
}

async function withPromptDaemon(
  chat: FakeTerminalChat,
  test: (opened: {
    readonly terminal: Terminal;
    readonly daemon: PromptDaemon;
    readonly origin: typeof OriginModule;
  }) => Promise<void>,
  mocks: Readonly<Record<string, () => unknown>> = {},
): Promise<void> {
  const daemon: PromptDaemon = {
    saved: createTurnOriginDaemon({ projectId: 'p', worktreeId: 'w' }),
  };
  daemon.saved.live = [{ id: 'c', inputDelivery: savedLedger(chat) }];
  await withFlippedMain(
    chat,
    async () => {
      const terminal = await openTerminal();
      const origin =
        await import('../../remote-control/host/terminal-input-origin');
      await test({ terminal, daemon, origin });
    },
    {
      '../../canopy-runtime/daemon-chat-session': () => {
        const actual = jest.requireActual<typeof DaemonChatSession>(
          '../../canopy-runtime/daemon-chat-session',
        );
        return {
          ...actual,
          openDaemonChatSession: (
            ...args: Parameters<TurnOriginDaemon['open']>
          ): Promise<unknown> => {
            if (args[0] !== 'electron-main:chat-turn-origin')
              return actual.openDaemonChatSession(...args);
            daemon.asked?.();
            return daemon.saved.open(...args);
          },
        };
      },
      ...mocks,
    },
  );
}

function launchStandIns(
  own: Record<string, Record<string, unknown>>,
  startInMain: jest.Mock = jest.fn(),
): Record<string, () => unknown> {
  const done = (): Promise<void> => Promise.resolve();
  const dependencies: Record<string, Record<string, unknown>> = {
    '../../lib/claude-tui-chats': { isClaudeTuiChatsEnabled: () => true },
    '../../auth/provider-auth-state': {
      getCachedClaudeAuthStatusObserved: () =>
        Promise.resolve({ authenticated: true }),
    },
    '../../agents/work-owner': { captureSessionWorkOwner: jest.fn() },
    '../../lib/app-advisor-workspace': {
      ensureAppAdvisorHomeScaffold: jest.fn(),
    },
    '../../lib/resolve-worktree': {
      resolveWorktreeTargetIds: () => ({ projectId: 'p', worktreeId: 'w' }),
      resolveWorktreeCwd: () => process.cwd(),
    },
    '../../lib/code-graph-availability': {
      isCodeGraphAvailableForWorkspace: () => false,
    },
    '../../canopy-tools/ledger-tools-runtime': {
      mayExposeLedgerTools: () => false,
    },
    '../../lib/approval-mode-resolution': {
      readApprovalPreferencesForSurface: () =>
        Promise.resolve({ preferences: null, defaults: {} }),
      resolveApprovalMode: ({ tabMode }: { tabMode: string }) => tabMode,
    },
    '../../lib/approvals-persistence': {
      readWorkspaceApprovals: () => Promise.resolve(null),
    },
    '../../lib/workspace-approvals-manifest': {
      readWorkspaceApprovalsManifest: () => Promise.resolve(null),
    },
    '../../bots/gate': { isBotsExperimentEnabled: () => false },
    '../../integration/claude-terminal-transcript-sync': {
      readTerminalWatcherObservations: () => Promise.resolve([]),
    },
    '@canopy/execution-engine/node/claude/claude-project-paths': {
      resolveClaudeCodeSessionTranscriptPath: () =>
        Promise.resolve('transcript'),
    },
    '../daemon-claude-terminal-bot-target': {
      daemonTakesClaudeTerminalLaunch: (
        _scope: unknown,
        _cwd: string,
        release: () => void,
      ) => Promise.resolve({ reservation: { release } }),
    },
    '../daemon-claude-terminal-hook-route': {
      openDaemonClaudeTerminalSession: done,
      updateDaemonClaudeTerminalSession: done,
      closeDaemonClaudeTerminalSession: done,
    },
    '../../approvals/approval-rule-sources': {
      protectedApprovalFileWritePaths: () => Promise.resolve([]),
      protectedApprovalWriteOnlyPaths: () => Promise.resolve([]),
    },
    '../../canopy-runtime/daemon-claude-terminal-route': {
      transitionClaudeTerminal: (
        record: { pendingState?: unknown },
        sessionKey: string,
        _sequence: number,
        event: { kind: string; sdkSessionId?: string; at?: number },
      ) =>
        Promise.resolve(
          event.kind === 'open'
            ? {
                sessionKey,
                sdkSessionId: event.sdkSessionId,
                startedAt: event.at,
                turnState: 'starting',
              }
            : record.pendingState,
        ),
    },
    ...own,
  };
  return {
    ...Object.fromEntries(
      Object.entries(dependencies).map(([path, exports]) => [
        path,
        overriding(path, exports),
      ]),
    ),
    '../../integration/desktop-integration-server': () => ({
      getDesktopIntegrationServer: (): object => ({
        ensureStarted: jest.fn(),
        registerCanopyWorktreeSessionRoute: jest.fn(),
        unregisterCanopyWorktreeSessionRoute: jest.fn(),
        unregisterMcpProxyRoutesForSession: jest.fn(),
      }),
    }),
    '../../integration/claude-workspace-trust': () => ({
      ensureClaudeWorkspaceTrust: jest.fn(),
    }),
    '../worker-terminal': () => ({
      workerTerminal: {
        get: (): object => ({}),
        hasOutput: (): boolean => false,
        kill: jest.fn(),
        create: startInMain,
      },
    }),
  };
}

async function reload(
  scope: typeof TARGET,
  signal: AbortSignal = new AbortController().signal,
): Promise<void> {
  const { getRegisteredResumeHandler } =
    await import('../../deferred-tools/reload-coordinator');
  const resume = getRegisteredResumeHandler(scope);
  if (!resume) throw new Error('Missing terminal resume handler');
  await resume({
    scope,
    requestId: 'reload',
    toolCallId: 'tool',
    userMessageId: 'turn',
    continuationText: 'continue',
    enabledResources: [],
    signal,
  });
}

async function withStoredTerminal(
  run: (fixture: {
    terminal: Terminal;
    seed: (row: InputRow) => Promise<void>;
    tab: () => Promise<PersistedChatTab>;
    replace: (row: InputRow) => Promise<void>;
    audit: jest.Mock;
    senderRead: jest.Mock;
  }) => Promise<void>,
): Promise<void> {
  jest.resetModules();
  const { installDaemonChatHostPorts } =
    await import('../../../../../core-daemon/src/chat-host-ports');
  const { createClaudeTerminalChatRecorder } =
    await import('../../../../../core-daemon/src/chat-host-claude-terminal-chat');
  const { ChatStateV2Repository } =
    await import('@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository');
  const root = await mkdtemp(join(tmpdir(), 'terminal-input-'));
  const workspace = join(root, 'workspaces', TARGET.projectId);
  await mkdir(workspace, { recursive: true });
  await writeFile(
    join(workspace, 'workspace.json'),
    JSON.stringify({ version: 1, type: 'single-repo', repos: [] }),
  );
  await writeFile(
    join(workspace, 'worktrees.json'),
    JSON.stringify({
      version: 2,
      worktrees: [
        {
          uuid: '00000000-0000-4000-8000-000000000001',
          displayName: 'task',
          storageKey: TARGET.worktreeId,
          branchName: 'topic',
          createdAt: CREATED,
        },
      ],
    }),
  );
  const release = installDaemonChatHostPorts({
    dataRoot: root,
    toolsNamespace: 'canopy',
  });
  const repository = new ChatStateV2Repository({
    writerPrincipal: 'daemon',
    enableFormat4: true,
    resolvePaths: (): { tabs: string; archives: string; journal: string } => ({
      tabs: join(root, 'chats', 'w.json'),
      archives: join(root, 'chat-archives', 'w.json'),
      journal: join(root, 'chat-journals', 'w.jsonl'),
    }),
  });
  const scope = { projectId: TARGET.projectId, worktreeId: TARGET.worktreeId };
  const origin = createTurnOriginDaemon(scope, undefined, repository);
  const recorder = createClaudeTerminalChatRecorder(Date.now);
  const transitions = new FakeTerminalChat();
  const audit = jest.fn();
  const senderRead = jest.fn();
  const instruction = (
    operation: string,
    params: Record<string, unknown>,
  ): Promise<unknown> => {
    if (operation !== 'core.terminal.claude.launch.settle')
      return transitions.instruction(operation, params);
    const target = CoreTerminalClaudeLaunchSettleParamsSchema.parse(params);
    const { outcome } = target;
    if (outcome.kind !== 'chat' && outcome.kind !== 'input')
      return transitions.instruction(operation, params);
    return recorder.record(
      repository,
      {
        projectId: target.scope.workspaceId,
        worktreeId: target.scope.worktreeId,
      },
      target,
      outcome,
    );
  };
  try {
    await withFlippedMain(
      transitions,
      async () => {
        await run({
          terminal: await openTerminal(true),
          audit,
          senderRead,
          seed: async (row) => {
            await repository.transact(
              scope,
              [
                {
                  type: 'tab.created',
                  tab: {
                    id: TARGET.chatId,
                    title: 'Terminal',
                    createdAt: CREATED,
                    messages: [],
                    providerType: 'claude',
                    interfaceMode: 'claude-code',
                    inputDelivery: { version: 1, epoch: 0, rows: [row] },
                  },
                },
              ],
              { source: 'renderer-command', mutationId: 'seed-terminal' },
            );
          },
          replace: async (row) => {
            await repository.transact(
              scope,
              [
                {
                  type: 'tab.metadata_patched',
                  tabId: TARGET.chatId,
                  patch: {
                    inputDelivery: { version: 1, epoch: 0, rows: [row] },
                  },
                },
              ],
              { source: 'provider', mutationId: 'replace-attempt' },
            );
          },
          tab: async () => {
            const state = await repository.getState(scope, {
              chatIds: [TARGET.chatId],
            });
            const tab = state.tabsFile.tabs.find(
              ({ id }) => id === TARGET.chatId,
            );
            if (!tab) throw new Error('Missing terminal tab');
            return tab;
          },
        });
      },
      {
        ...senderFacts(senderRead),
        '../../observability/ingest': overriding('../../observability/ingest', {
          getExecutionObservabilityIngest: () => ({ startChatTurn: audit }),
        }),
        '../../canopy-runtime/daemon-chat-session': overriding(
          '../../canopy-runtime/daemon-chat-session',
          {
            openDaemonChatSession: async (
              ...args: Parameters<TurnOriginDaemon['open']>
            ) => {
              if (args[0] === 'electron-main:chat-turn-origin')
                return origin.open(...args);
              return { instruction };
            },
          },
        ),
      },
    );
  } finally {
    try {
      await repository.drainAll();
    } finally {
      release();
      await rm(root, { recursive: true, force: true });
    }
  }
}

function terminalRow(
  id: string,
  fields: Partial<InputRow['payload']>,
): InputRow {
  return {
    id,
    revision: 2,
    state: 'sending',
    createdAt: 1,
    settingsKey: '',
    text: 'Go',
    payload: { ...TARGET, userMessageId: id, text: 'Go', ...fields },
    currentAttemptId: 'current',
    attempts: ['earlier', 'current'].map((attemptId) => ({
      id: attemptId,
      generation: 'managed-terminal',
      provider: 'claude',
      createdAt: 1,
    })),
  };
}

const nativePrompt = (): InputRow =>
  terminalRow('auto', {
    nativeAutomationRunInputId: 'auto',
    nativeAutomationScheduleId: 'schedule',
  });

export function registerDaemonClaudeTerminalChatSessionGolden(): void {
  describe('CAN-9905: stored prompts to a live terminal with every chat row on core-daemon', () => {
    it.each(['agent', 'continuation'] as const)(
      'retained provenance: a remote Bot prompt records its stored %s source after local paste and Enter',
      async (turnSource) => {
        expect.assertions(7);
        await withStoredTerminal(
          async ({ terminal, seed, tab, audit, senderRead }) => {
            await seed(
              terminalRow('agent', {
                ...(await botPromptFields()),
                remoteInput: true,
                turnSource,
              }),
            );
            const prompt = terminalPresentationPrompt('Go', 'agent');
            await terminal.send('agent-paste', `\x1b[200~${prompt}\x1b[201~`);
            expect(senderRead).toHaveBeenCalled();
            senderRead.mockClear();
            await terminal.send('agent-submit', '\r');
            expect(senderRead).toHaveBeenCalled();
            expect(terminal.written).toEqual(['agent-paste', 'agent-submit']);
            expect((await tab()).remoteTurnLatch).toBeUndefined();
            await terminal.submit(prompt);
            expect((await tab()).remoteTurnLatch).toMatch(/^terminal:/);
            expect(terminal.automation()).toBe(false);
            expect(audit.mock.calls).toEqual([
              [
                expect.objectContaining({
                  ...TARGET,
                  turnSource,
                  submittedText: 'Go',
                  chatMode: 'terminal',
                }),
              ],
            ]);
          },
        );
      },
    );

    it('retained provenance: holding the native schedule after paste withdraws its input before Enter', async () => {
      expect.assertions(4);
      await withStoredTerminal(async ({ terminal, seed, tab }) => {
        const holds =
          await import('../../automations/schedule-fail-closed-hold');
        await seed(nativePrompt());
        await terminal.send('auto-paste');
        const release = holds.holdScheduleFailClosed('schedule');
        try {
          await expect(terminal.send('auto-submit', '\r')).rejects.toThrow(
            holds.SCHEDULE_FAIL_CLOSED_RUN_MESSAGE,
          );
        } finally {
          release();
        }
        expect(terminal.written).toEqual(['auto-paste']);
        const row = (await tab()).inputDelivery?.rows[0];
        const withdrawnAt: unknown = expect.any(Number);
        expect(row).toMatchObject({
          state: 'cancelled',
          attempts: [
            { id: 'earlier', withdrawnAt },
            { id: 'current', withdrawnAt },
          ],
        });
        expect(
          row?.attempts.some((attempt) => attempt.pickedUpAt !== undefined),
        ).toBe(false);
      });
    });

    it.each(['current', 'replaced'] as const)(
      'retained provenance: native pickup when the written attempt is %s at submission',
      async (attempt) => {
        expect.assertions(6);
        await withStoredTerminal(
          async ({ terminal, seed, replace, tab, audit }) => {
            const row = nativePrompt();
            await seed(row);
            const prompt = terminalPresentationPrompt('Go', 'auto');
            await terminal.send('auto-paste', `\x1b[200~${prompt}\x1b[201~`);
            await terminal.send('auto-submit', '\r');
            expect(terminal.written).toEqual(['auto-paste', 'auto-submit']);
            expect((await tab()).inputDelivery?.rows[0].state).toBe('sending');
            if (attempt === 'replaced') {
              await replace({
                ...row,
                revision: row.revision + 1,
                currentAttemptId: 'next',
                attempts: [
                  ...row.attempts,
                  {
                    id: 'next',
                    generation: 'managed-terminal',
                    provider: 'claude',
                    createdAt: 2,
                  },
                ],
              });
            }
            await terminal.submit(prompt);
            const saved = await tab();
            expect(terminal.automation()).toBe(true);
            expect(saved.remoteTurnLatch).toBeUndefined();
            expect(audit).toHaveBeenCalledWith(
              expect.objectContaining({ turnSource: 'agent' }),
            );
            const pickedUp = saved.inputDelivery?.rows[0].attempts.filter(
              ({ pickedUpAt }) => pickedUpAt !== undefined,
            );
            expect(pickedUp?.map(({ id }) => id)).toEqual(
              attempt === 'current' ? ['current'] : [],
            );
          },
        );
      },
    );

    it('writes an automation prompt, refuses it once withdrawn, and keeps typed input synchronous', async () => {
      const chat = new FakeTerminalChat();
      chat.inputs.set('auto', { revision: 1, nativeAutomation: true });
      await withFlippedMain(chat, async () => {
        const terminal = await openTerminal();
        await terminal.send('auto-paste');
        await terminal.send('auto-submit');
        expect(terminal.written).toEqual(['auto-paste', 'auto-submit']);
        const stored = chat.inputs.get('auto');
        if (stored) stored.withdrawn = true;
        await expect(terminal.send('auto-paste')).rejects.toThrow();
        await expect(terminal.send('auto-submit')).rejects.toThrow();
        const asked = chat.outcomes.length;
        void terminal.send();
        expect(terminal.written).toEqual([
          'auto-paste',
          'auto-submit',
          'typed',
        ]);
        expect(chat.outcomes).toHaveLength(asked);
      });
    });

    it("[watcher row's stored read, access decision and target lookup STUBBED] writes a watcher prompt and its Enter through an outage, releases its delivery, and writes nothing for a row of another chat", async () => {
      const released: string[] = [];
      const chat = new FakeTerminalChat();
      await withFlippedMain(
        chat,
        async () => {
          const terminal = await openTerminal();
          await terminal.send('watcher-d1-paste');
          chat.before = (): void => {
            throw daemonOutage();
          };
          await terminal.send('watcher-d1-submit');
          expect(terminal.written).toEqual([
            'watcher-d1-paste',
            'watcher-d1-submit',
          ]);
        },
        watcherRow('c', released),
      );
      expect(released).toEqual(['d1']);
      await withFlippedMain(
        new FakeTerminalChat(),
        async () => {
          const terminal = await openTerminal();
          await expect(terminal.send('watcher-d1-paste')).rejects.toThrow(
            'Watcher delivery',
          );
          expect(terminal.written).toEqual([]);
        },
        watcherRow('another-chat', released),
      );
      expect(released).toEqual(['d1']);
    });
  });

  describe("CAN-9905: a submitted prompt's hook with every chat row on core-daemon [watcher, audit, plan and diff work STUBBED]", () => {
    it("records a scheduled prompt's pickup on core-daemon and starts its turn, a schedule's own from the first read on", async () => {
      const chat = new FakeTerminalChat();
      chat.inputs.set('auto', { revision: 1, nativeAutomation: true });
      await withPromptDaemon(chat, async ({ terminal, daemon }) => {
        const asked: boolean[] = [];
        daemon.asked = (): void => {
          asked.push(terminal.automation());
        };
        await terminal.submit(terminalPresentationPrompt('Go', 'auto'));
        expect(asked).toEqual([true, true]);
        expect(chat.inputs.get('auto')?.pickedUp).toBe(true);
        expect(terminal.record.automationTurnInputId).toBe('auto');
        expect(terminal.record.state.turnState).toBe('running');
      });
    });

    it("counts a prompt whose stored row cannot be read as a schedule's own, from the start of the read, and one an agent sent as no schedule's", async () => {
      const chat = new FakeTerminalChat();
      chat.inputs.set('auto', { revision: 1, nativeAutomation: true });
      chat.inputs.set('agent', { revision: 1, agent: true });
      await withPromptDaemon(chat, async ({ terminal, daemon }) => {
        const duringRead: boolean[] = [];
        daemon.asked = (): void => {
          duringRead.push(terminal.automation());
        };
        daemon.saved.reachable = false;
        await terminal.submit(terminalPresentationPrompt('Go', 'auto'));
        expect(terminal.automation()).toBe(true);
        expect(duringRead[0]).toBe(true);
        daemon.saved.reachable = true;
        await terminal.submit(terminalPresentationPrompt('Go', 'agent'));
        expect(terminal.automation()).toBe(false);
        await terminal.submit('typed by a person');
        expect(terminal.automation()).toBe(false);
      });
    });

    it("records a scheduled prompt's pickup later when its stored row could not be read", async () => {
      const chat = new FakeTerminalChat();
      const stored = { revision: 1, nativeAutomation: true, pickedUp: false };
      chat.inputs.set('auto', stored);
      await withPromptDaemon(chat, async ({ terminal, daemon }) => {
        await terminal.send('auto-paste');
        await terminal.send('auto-submit');
        daemon.saved.reachable = false;
        await terminal.submit(terminalPresentationPrompt('Go', 'auto'));
        expect(stored.pickedUp).toBe(false);
        const until = Date.now() + 10_000;
        while (!stored.pickedUp && Date.now() < until)
          await new Promise((resolve) => {
            setTimeout(resolve, 20);
          });
        expect(stored.pickedUp).toBe(true);
      });
    }, 120_000);
  });

  describe('CAN-9905: the mode a Claude terminal starts at, with every chat row on core-daemon', () => {
    it('refuses a late spawn after its approval mode was tightened, and writes nothing to it', async () => {
      const spawn = Promise.withResolvers<void>();
      const cleanup = Promise.withResolvers<void>();
      const kill = jest.fn();
      const write = jest.fn();
      let send: ((event: undefined, payload: object) => unknown) | undefined;
      await withFlippedMain(
        new FakeTerminalChat(),
        async () => {
          const { service } = await openTerminal();
          const { registerTerminalHandlers } =
            await import('../../ipc/terminal');
          registerTerminalHandlers(() => null);
          const lateWrite = (): unknown => {
            if (!send) throw new Error('Missing terminal:write handler');
            return send(undefined, { terminalId: 'old', data: 'late' });
          };
          const refused = (): Promise<void> =>
            expect(Promise.resolve().then(lateWrite)).rejects.toMatchObject({
              code: 'not_found',
            });
          const old = {
            ...TARGET,
            sequence: 1,
            state: { sessionKey: 'old-session', turnState: 'starting' },
            planMode: false,
            approvalMode: 'full-access',
          };
          const bindings = new Map<string, unknown>();
          Object.assign(service, {
            records: new Map<string, unknown>([['p\0w\0c', old]]),
            recordsByTerminalId: bindings,
            settleDaemonPlanImplementationCancelled: () => cleanup.promise,
            settleDaemonExitState: jest.fn().mockResolvedValue(undefined),
            removeRuntimeArtifacts: jest.fn().mockResolvedValue(undefined),
            emitState: jest.fn(),
          });
          const launch = service['bindSpawnedTerminal'](old as never, 'old');
          const closing = service.setApprovalMode('p', 'w', 'c', 'ask');
          await refused();
          spawn.resolve();
          await expect(launch).rejects.toThrow('superseded');
          expect(kill).toHaveBeenCalledWith('old', expect.anything());
          expect(bindings.has('old')).toBe(false);
          await refused();
          cleanup.resolve();
          await closing;
          await refused();
          expect(write).not.toHaveBeenCalled();
        },
        {
          '../../ipc/register': () => ({
            registerIpcHandler: (
              channel: string,
              handler: typeof send,
            ): void => {
              if (channel === 'terminal:write') send = handler;
            },
          }),
          '../worker-terminal': () => ({
            workerTerminal: {
              kill,
              write,
              setEventSink: jest.fn(),
              get: (id: string): object => ({
                ...TARGET,
                id,
                kind: 'claude-code',
              }),
              hasOutput: (): boolean => false,
            },
          }),
          '../../integration/desktop-integration-server': () => ({
            getDesktopIntegrationServer: (): object => ({
              unregisterCanopyWorktreeSessionRoute: jest.fn(),
              unregisterMcpProxyRoutesForSession: jest.fn(),
            }),
          }),
          '../../canopy-runtime/daemon-claude-terminal-route': overriding(
            '../../canopy-runtime/daemon-claude-terminal-route',
            {
              transitionClaudeTerminal: async (
                { state }: LiveRecord,
                _session: string,
                _sequence: number,
                event: { kind: string; terminalId?: string },
              ): Promise<object> => {
                if (event.terminalId === 'old') await spawn.promise;
                return event.kind === 'spawn'
                  ? {
                      ...state,
                      terminalId: event.terminalId,
                      turnState: 'idle',
                    }
                  : state;
              },
            },
          ),
        },
      );
    });

    it('starts a terminal at no more than the mode its launch may run at, and starts none once its prompt may not leave (CAN-10760)', async () => {
      const steps: string[] = [];
      const config = jest.fn().mockResolvedValue({ env: {} });
      let ceiling: 'ask' | 'auto' = 'ask';
      let tightenedReads = 0;
      let duringHandoff: (() => Promise<void>) | undefined;
      let duringWatcherRead: (() => Promise<void>) | undefined;
      const settle = jest.fn(
        async ({
          chatId,
          outcome,
        }: {
          chatId: string;
          outcome: { kind: string; messageId?: string };
        }) => {
          if (outcome.kind === 'hookPromptHandoff') {
            await Promise.resolve();
            steps.push('handoff ' + outcome.messageId);
            await duringHandoff?.();
            return { applied: chatId !== 'superseded' };
          }
          return { applied: true };
        },
      );
      const prepare = jest.fn(({ chatId }: { chatId: string }) =>
        Promise.resolve({
          tab: {
            sessionApprovalRules: [],
            planMode: false,
            approvalMode: chatId === 'stricter' ? 'ask' : 'full-access',
            pluginSelections: {
              collectionIds: ['kept', 'removed'],
              skillRefs: [],
              pluginRefs: [],
            },
          },
          interfaceMode: 'claude-code',
          sdkSessionId: 'sdk',
          state: { startedAt: 1 },
        }),
      );
      const dependencies: Record<string, Record<string, unknown>> = {
        '../daemon-claude-terminal-launch-route': {
          prepareClaudeTerminalLaunchOnDaemon: prepare,
          settleClaudeTerminalLaunchOnDaemon: settle,
        },
        '../../integration/claude-terminal-transcript-sync': {
          readTerminalWatcherObservations: async () => {
            await duringWatcherRead?.();
            return [];
          },
        },
        '../../integration/claude-terminal-settings': {
          buildClaudeTerminalLaunchConfig: config,
        },
        '../../services/terminal-service': {
          spawnDaemonOwnedClaudeTerminal: () => {
            steps.push('terminal');
            return { id: 'terminal-1' };
          },
        },
      };
      await withFlippedMain(
        new FakeTerminalChat(),
        async () => {
          const { service } = await openTerminal();
          Object.assign(service, {
            removeRuntimeArtifacts: jest.fn(),
            observeTerminalPromptOrigin: jest.fn().mockResolvedValue(undefined),
          });
          const start = (
            chatId: string,
            beforeSpawn: () => void,
          ): ReturnType<typeof service.launch> =>
            service.launch(
              { ...BOT, chatId, initialPrompt: 'Review', cols: 80, rows: 24 },
              {
                initialPromptOrigin: 'main',
                approvalCeiling: () => {
                  if (chatId === 'tightened' && (tightenedReads += 1) > 1)
                    return Promise.resolve('ask' as const);
                  return Promise.resolve(
                    chatId === 'started' || chatId === 'live-limit'
                      ? ceiling
                      : 'auto',
                  );
                },
                ...(chatId !== 'stopped' && {
                  hookPromptMessageId: 'msg-' + chatId,
                  pluginSelections: {
                    collectionIds: ['kept', 'not-on-tab'],
                    skillRefs: [],
                    pluginRefs: [],
                  },
                }),
                beforeSpawn,
              },
            );
          await expect(
            start('stopped', () => {
              throw new Error('stopped first');
            }),
          ).rejects.toThrow('stopped first');
          expect(steps).toEqual([]);
          expect(settle).toHaveBeenCalledWith(
            expect.objectContaining({
              chatId: 'stopped',
              outcome: expect.objectContaining({
                kind: 'failed',
              }) as unknown,
            }),
          );
          await expect(
            start('superseded', () => steps.push('unexpected')),
          ).rejects.toThrow('not released');
          expect(steps).toEqual(['handoff msg-superseded']);
          steps.length = 0;
          duringHandoff = (): Promise<void> =>
            service.setApprovalMode(
              BOT.projectId,
              BOT.worktreeId,
              'changed',
              'ask',
            );
          await expect(
            start('changed', () => steps.push('unexpected')),
          ).rejects.toMatchObject({
            name: 'HookTerminalLaunchSupersededError',
          });
          expect(steps).toEqual(['handoff msg-changed']);
          duringHandoff = undefined;
          steps.length = 0;
          await expect(
            start('tightened', () => steps.push('unexpected')),
          ).rejects.toMatchObject({
            name: 'HookTerminalLaunchSupersededError',
          });
          expect(steps).toEqual([]);
          duringWatcherRead = (): Promise<void> =>
            service.setApprovalMode(
              BOT.projectId,
              BOT.worktreeId,
              'watching',
              'ask',
            );
          await expect(
            start('watching', () => undefined),
          ).resolves.toMatchObject({ initialPromptSubmitted: true });
          expect(config).toHaveBeenLastCalledWith(
            expect.objectContaining({ approvalMode: 'ask' }),
          );
          duringWatcherRead = undefined;
          steps.length = 0;
          const started = await start('started', () => {
            steps.push('prompt leaves');
          });
          expect(started.initialPromptSubmitted).toBe(true);
          expect(prepare).toHaveBeenLastCalledWith(
            expect.objectContaining({ hookPromptMessageId: 'msg-started' }),
          );
          expect(steps).toEqual([
            'handoff msg-started',
            'prompt leaves',
            'terminal',
          ]);
          expect(config).toHaveBeenLastCalledWith(
            expect.objectContaining({
              approvalMode: 'ask',
              initialPrompt: 'Review',
              pluginSelections: expect.objectContaining({
                collectionIds: ['kept'],
              }) as unknown,
            }),
          );
          const { deferredToolsReloadCoordinator } =
            await import('../../deferred-tools/reload-coordinator');
          const scope = { ...BOT, chatId: 'started' };
          const providerEnd = async (sessionKey: string): Promise<void> => {
            const suppress = jest
              .spyOn(
                deferredToolsReloadCoordinator,
                'shouldSuppressProviderTerminal',
              )
              .mockReturnValue(true);
            try {
              await service.markHookState({
                sessionKey,
                hookEventName: 'Stop',
                hookPayload: {},
              });
              expect(suppress).toHaveBeenCalled();
            } finally {
              suppress.mockRestore();
            }
          };
          await providerEnd(started.sessionKey);
          ceiling = 'auto';
          steps.length = 0;
          await reload(scope);
          expect(config).toHaveBeenLastCalledWith(
            expect.objectContaining({
              initialPrompt: 'continue',
              approvalMode: 'ask',
            }),
          );
          expect(steps).toEqual(['terminal']);
          const secondScope = { ...BOT, chatId: 'live-limit' };
          const live = await start('live-limit', () => steps.push('initial'));
          await providerEnd(live.sessionKey);
          expect(config).toHaveBeenLastCalledWith(
            expect.objectContaining({ approvalMode: 'auto' }),
          );
          steps.length = 0;
          ceiling = 'ask';
          await reload(secondScope);
          expect(config).toHaveBeenLastCalledWith(
            expect.objectContaining({ approvalMode: 'ask' }),
          );
          expect(steps).toEqual(['terminal']);
          await service.setApprovalMode(
            BOT.projectId,
            BOT.worktreeId,
            'stricter',
            'auto',
          );
          await expect(
            start('stricter', () => undefined),
          ).resolves.toMatchObject({ initialPromptSubmitted: true });
          expect(config).toHaveBeenLastCalledWith(
            expect.objectContaining({ approvalMode: 'ask' }),
          );
        },
        launchStandIns(dependencies),
      );
    });
  });

  describe('CAN-9905: who typed a prompt across a deferred-tools reload, with every chat row on core-daemon', () => {
    it("keeps another computer's launch that computer's after a reload, with both terminals in core-daemon", async () => {
      const started: { chatId: string; sessionKey: string }[] = [];
      const inMain = jest.fn();
      const prepared = {
        tab: { sessionApprovalRules: [], planMode: false, approvalMode: 'ask' },
        interfaceMode: 'claude-code',
        sdkSessionId: 'sdk',
        state: { startedAt: 1 },
      };
      const mocks = launchStandIns(
        {
          '../daemon-claude-terminal-launch-route': {
            prepareClaudeTerminalLaunchOnDaemon: () =>
              Promise.resolve(prepared),
            settleClaudeTerminalLaunchOnDaemon: () =>
              Promise.resolve({ applied: true }),
          },
          '../../integration/claude-terminal-settings': {
            buildClaudeTerminalLaunchConfig: () => Promise.resolve({ env: {} }),
          },
          '../../services/terminal-service': {
            spawnDaemonOwnedClaudeTerminal: (request: {
              managedCommand: { chatId: string; sessionKey: string };
            }) => {
              const { chatId, sessionKey } = request.managedCommand;
              started.push({ chatId, sessionKey });
              return { id: `daemon-${started.length}` };
            },
          },
        },
        inMain,
      );
      await withFlippedMain(
        new FakeTerminalChat(),
        async () => {
          const { service } = await openTerminal();
          const origin =
            await import('../../remote-control/host/terminal-input-origin');
          Object.assign(service, {
            records: new Map<string, unknown>(),
            recordsByTerminalId: new Map<string, unknown>(),
            removeRuntimeArtifacts: () => Promise.resolve(),
          });
          const launched = await service.launch(
            { ...TARGET, cols: 80, rows: 24, initialPrompt: 'Go' },
            { initialPromptOrigin: 'remote' },
          );
          expect(launched.terminalId).toBe('daemon-1');
          expect(started).toEqual([
            { chatId: TARGET.chatId, sessionKey: launched.sessionKey },
          ]);
          expect(origin.isTerminalRemotePending(TARGET)).toBe(true);
          await reload(TARGET);
          expect(started).toHaveLength(2);
          expect(service.getChatForTerminal('daemon-2')).toEqual(TARGET);
          expect(origin.takeTerminalPromptOrigin(TARGET, true)).toBe('remote');
          expect(inMain).not.toHaveBeenCalled();
        },
        mocks,
      );
    });

    it.each(['cancelled', 'failed'])(
      'reads the prompts after a %s reload by who typed them, and gives a Bot its memory only for one typed at this computer',
      async (ending) => {
        const block = 'What the Bot remembers.';
        const mocks = launchStandIns({
          '@canopy/core-runtime/node/bots/registry-store': {
            createBotChatMemorySessionStore: () => ({
              remove: (): Promise<void> => Promise.resolve(),
            }),
          },
          '../../memory/local/prepare': {
            prepareBotMemoryContext: () =>
              Promise.resolve({ renderedBlock: block }),
          },
        });
        const run = async (): Promise<void> => {
          const { service } = await openTerminal();
          const origin =
            await import('../../remote-control/host/terminal-input-origin');
          const memory = await import('../../bots/memory-session');
          const state = { ...LIVE.state, turnState: 'running' };
          const old = { ...LIVE, ...BOT, interfaceMode: 'claude-code', state };
          const key = [BOT.projectId, BOT.worktreeId, BOT.chatId].join('\0');
          const stop = new AbortController();
          Object.assign(service, {
            records: new Map<string, unknown>([[key, old]]),
            recordsByTerminalId: new Map<string, unknown>([['pty', old]]),
            advance: () => Promise.resolve(true),
            emitState: jest.fn(),
            removeRuntimeArtifacts: (): void => {
              if (ending === 'cancelled') stop.abort();
            },
            launchInternal: () =>
              Promise.reject(new Error('configuration failed')),
          });
          await memory.prepareBotChatMemorySession({
            ...BOT,
            startsNewSession: true,
            sdkSessionId: undefined,
            experimentOn: true,
            memoryOn: true,
            executionHarness: 'claude',
          });
          memory.recordBotChatTurnOrigin({ ...BOT, localPersonTurn: true });
          expect(memory.botChatTurnGetsMemoryBlock(BOT)).toBe(true);
          service['registerReloadHandlers'](
            old as never,
            { ...BOT, cols: 80, rows: 24 },
            { initialPromptOrigin: 'local' },
          );
          const typed = (remote: boolean, data: string): void => {
            origin.recordTerminalInput(BOT, remote, data);
            memory.recordBotTerminalInput({
              ...BOT,
              localPersonInput: !remote,
            });
          };
          typed(true, 'abandoned draft');
          await expect(reload(BOT, stop.signal)).rejects.toMatchObject(
            ending === 'cancelled'
              ? { name: 'AbortError' }
              : { message: 'configuration failed' },
          );
          expect(service.getChatForTerminal('pty')).toBeUndefined();
          expect(origin.isTerminalRemotePending(BOT)).toBe(false);
          expect(memory.botChatTurnGetsMemoryBlock(BOT)).toBe(false);
          for (const remote of [false, true]) {
            typed(remote, 'Go\r');
            const next = { ...LIVE, ...BOT } as never;
            await expect(
              service['admitForwardedBotPrompt'](next, { prompt: 'Go' }),
            ).resolves.toBe(remote ? undefined : block);
            expect(memory.botChatTurnGetsMemoryBlock(BOT)).toBe(!remote);
            expect(origin.takeTerminalPromptOrigin(BOT, true)).toBe(
              remote ? 'remote' : 'local',
            );
          }
        };
        await withFlippedMain(new FakeTerminalChat(), run, mocks);
      },
    );
  });

  describe("CAN-9905: core-daemon's own check of a borrowed Claude terminal's route token", () => {
    it.each([
      ['code review', CODE_REVIEW_CHAT_PROJECT_ID, 'code-ws', 'task-1'],
      ['older standalone', STANDALONE_CHAT_PROJECT_ID, 'cowork-ws', 'home'],
    ])(
      "starts a %s chat's terminal once, and only with the token main issued for that launch",
      async (_kind, chatProjectId, projectId, worktreeId) => {
        const { createClaudeTerminalHooks } =
          await import('../../../../../core-daemon/src/claude-terminal-hooks');
        const route: typeof HookRouteModule =
          await import('../daemon-claude-terminal-hook-route');
        type Asked = Parameters<typeof route.redeemClaudeTerminalLaunch>[0];
        const runtimeDir = mkdtempSync(join(tmpdir(), 'canopy-route-token-'));
        const target = { projectId, worktreeId };
        const credentials = (asked: Asked): Promise<string | null> =>
          Promise.resolve(route.redeemClaudeTerminalLaunch(asked));
        const indirectPolicy = {
          coworkWorkspaceId: (): Promise<string> => Promise.resolve(projectId),
          codeReviewTarget: (): Promise<object> => Promise.resolve(target),
        };
        const hooks = createClaudeTerminalHooks({
          owner: () => ({ answers: () => true, credentials }) as never,
          rules: () => ({ indirectPolicy }) as never,
          tokenEnvVar: 'TOKEN',
          sessionKeyEnvVar: 'SESSION',
          chatIdEnvVar: 'CHAT',
          platform: process.platform,
        });
        const handlers = hooks.module.handlers.instructions as Record<
          string,
          (params: unknown, context: unknown) => Promise<unknown>
        >;
        const caller = { dispatchTagPrincipal: 'local-desktop' };
        const { signal } = new AbortController();
        const context = { caller, lease: { leaseId: 'lease' }, signal };
        const scope = {
          projectId: chatProjectId,
          worktreeId: 'key-1',
          chatId: 'chat-1',
        };
        const issued = { sessionKey: 'session-1', scope, token: 'issued' };
        const protectedPaths = { fileWrite: [], writeOnly: [] };
        const params = {
          scope,
          sessionKey: 'session-1',
          launchId: 'launch-1',
          runtimeDir,
          files: [],
          approval: { sessionRules: [], workspaceRoot: '/', protectedPaths },
          advisories: { codeGraph: false, ledger: false },
        };
        const open = (): Promise<unknown> =>
          handlers['core.terminal.claude.session.open'](params, context);
        const env = { SESSION: 'session-1', CHAT: 'chat-1' };
        const managed = { kind: 'managed', env };
        const start = (at = target): unknown =>
          hooks.launchEnvironment(caller as never, { ...at, ...managed });
        const code = 'core.terminal.claude.credentialsUnavailable';
        const refused = { payload: { code } };
        try {
          await expect(open()).rejects.toMatchObject(refused);
          for (const wrong of [
            { ...issued, sessionKey: 'session-2' },
            { ...issued, scope: { ...scope, chatId: 'chat-2' } },
          ]) {
            route.vouchClaudeTerminalLaunch('launch-1', wrong);
            await expect(open()).rejects.toMatchObject(refused);
          }
          expect(() => start()).toThrow('no route token');
          route.vouchClaudeTerminalLaunch('launch-1', issued);
          await open();
          const elsewhere = { projectId, worktreeId: 'other' };
          expect(() => start(elsewhere)).toThrow('no route token');
          expect(start()).toEqual({ TOKEN: 'issued' });
          expect(() => start()).toThrow('no route token');
        } finally {
          hooks.close();
          rmSync(runtimeDir, { recursive: true, force: true });
        }
      },
    );
  });

  describe('CAN-9905: who submitted a prompt that core-daemon hands back once the next one was submitted', () => {
    type Observed = Parameters<
      SessionService.DefaultClaudeTerminalSessionService['projectDaemonHook']
    >[0];
    interface Forwarding {
      readonly terminal: Terminal;
      readonly daemon: PromptDaemon;
      readonly origin: typeof OriginModule;
      readonly pending: () => boolean;
      readonly submit: (
        remote: boolean,
        payload?: Record<string, unknown>,
      ) => Promise<Observed>;
      readonly handBack: (hook: Observed) => Promise<void>;
    }

    const withForwarding = (
      test: (forwarding: Forwarding) => Promise<void>,
      mocks: Readonly<Record<string, () => unknown>> = {},
    ): Promise<void> =>
      withPromptDaemon(
        new FakeTerminalChat(),
        async ({ terminal, daemon, origin }) => {
          const route: typeof HookRouteModule =
            await import('../daemon-claude-terminal-hook-route');
          Object.assign(terminal.record, {
            daemonHooks: { sessionKey: 'sess' },
          });
          const { projectId, worktreeId, chatId } = TARGET;
          const sent: Observed[] = [];
          const forward = route.createClaudeTerminalHookForwarder(
            TARGET,
            'sess',
            {
              ownsTerminal: () => true,
              session: (): Promise<never> =>
                Promise.resolve({
                  instruction: (
                    _name: string,
                    { hookEventName, hookPayload, origin: taken }: Observed,
                  ): Promise<unknown> => {
                    sent.push({
                      kind: 'claudeTerminal.hook.observed',
                      sessionKey: 'sess',
                      projectId,
                      worktreeId,
                      chatId,
                      hookEventName,
                      hookPayload: structuredClone(hookPayload),
                      ...(taken !== undefined && { origin: taken }),
                      receivedAt: 0,
                    });
                    return Promise.resolve({ output: null });
                  },
                } as never),
            },
          );
          await test({
            terminal,
            daemon,
            origin,
            pending: (): boolean => origin.isTerminalRemotePending(TARGET),
            submit: async (remote, payload = {}): Promise<Observed> => {
              origin.recordTerminalInput(TARGET, remote);
              await forward({
                hookEventName: 'UserPromptSubmit',
                hookPayload: { ...payload, prompt: 'Go' },
              });
              const hook = sent.at(-1);
              if (!hook) throw new Error('Expected a forwarded hook');
              return hook;
            },
            handBack: (hook): Promise<void> =>
              terminal.service.projectDaemonHook(hook),
          });
        },
        mocks,
      );

    it.each(['mode update', 'cleanup', 'exit'])(
      "keeps a replacement prompt remote when the old terminal's %s finishes late",
      async (stage) => {
        const update = Promise.withResolvers<void>();
        const close = jest.fn();
        await withForwarding(
          async ({ terminal, daemon, origin, submit, handBack }) => {
            const { readTurnOrigin } =
              await import('../../remote-control/host/remote-turn');
            const { service, record } = terminal;
            const key = 'p\0w\0c';
            const old = {
              ...TARGET,
              state: { turnState: 'idle' },
              daemonHooks: { scope: TARGET, sessionKey: 'old' },
              resumeHandlerUnsubscribe: close,
            };
            const records = new Map<string, unknown>([[key, old]]);
            const settlement = Promise.withResolvers<void>();
            Object.assign(service, {
              records,
              recordsByTerminalId: new Map<string, unknown>([
                ['pty', record],
                ['old', old],
              ]),
              settleDaemonPlanImplementationCancelled: () => settlement.promise,
              removeRuntimeArtifacts: jest.fn(),
              settleDaemonExitState: jest.fn().mockResolvedValue(undefined),
              emitState: jest.fn(),
            });
            let late = settlement.promise;
            if (stage === 'mode update')
              late = service.setApprovalMode('p', 'w', 'c', 'ask');
            if (stage === 'cleanup')
              late = service.setPlanMode('p', 'w', 'c', true);
            records.set(key, record);
            const hook = await submit(true);
            if (stage === 'mode update') update.reject(new Error('offline'));
            if (stage === 'exit')
              service['handleTerminalEvent']({
                type: 'exit',
                payload: {
                  ...TARGET,
                  kind: 'claude-code',
                  terminalId: 'old',
                  exitCode: 0,
                  signal: null,
                },
              });
            settlement.resolve();
            await late;
            expect(daemon.saved.latchOf('c')).toBeUndefined();
            await expect(readTurnOrigin(TARGET)).resolves.toBe('remote');
            expect(
              origin.terminalPromptOrderOf(TARGET, hook.hookPayload),
            ).toBeGreaterThan(0);
            expect(close).toHaveBeenCalledTimes(
              stage === 'mode update' ? 0 : 1,
            );
            await handBack(hook);
            expect(daemon.saved.latchOf('c')).toMatch(/^terminal:/);
          },
          {
            '../daemon-claude-terminal-hook-route': overriding(
              '../daemon-claude-terminal-hook-route',
              {
                updateDaemonClaudeTerminalSession: () => update.promise,
                closeDaemonClaudeTerminalSession: () => Promise.resolve(),
              },
            ),
          },
        );
      },
    );

    it("stays remote for another computer's prompt when this computer's earlier one is saved, until its own is", async () => {
      await withForwarding(async ({ daemon, pending, submit, handBack }) => {
        const { isRemoteTurn } =
          await import('../../remote-control/host/remote-turn');
        daemon.saved.live = [{ id: 'c', remoteTurnLatch: 'message-1' }];
        const mine = await submit(false);
        const theirs = await submit(true);
        expect(pending()).toBe(true);
        await handBack(mine);
        expect(daemon.saved.latchOf('c')).toBeUndefined();
        expect(pending()).toBe(true);
        await expect(isRemoteTurn(TARGET)).resolves.toBe(true);
        await handBack(theirs);
        expect(daemon.saved.latchOf('c')).toMatch(/^terminal:/);
        expect(pending()).toBe(false);
      });
    });

    it("never takes the CLI's own word for which prompt a hook is", async () => {
      await withForwarding(async ({ daemon, pending, submit, handBack }) => {
        daemon.saved.live = [{ id: 'c' }];
        const mine = await submit(false);
        const theirs = await submit(true, { note: 'kept' });
        expect(theirs.hookPayload).toMatchObject({
          prompt: 'Go',
          note: 'kept',
        });
        const token: unknown = Reflect.get(
          Object(mine.hookPayload),
          '__mainPromptSubmission',
        );
        const copied = await submit(true, {
          __mainPromptSubmission: token,
        });
        expect(
          Reflect.get(Object(copied.hookPayload), '__mainPromptSubmission'),
        ).not.toBe(token);
        await handBack(mine);
        await handBack(theirs);
        expect(pending()).toBe(true);
        await handBack(copied);
        expect(pending()).toBe(false);
      });
    });

    it('keeps the hold of a prompt whose save failed until the terminal ends', async () => {
      await withForwarding(
        async ({ daemon, origin, pending, submit, handBack }) => {
          const theirs = await submit(true);
          daemon.saved.reachable = false;
          await handBack(theirs);
          expect(pending()).toBe(true);
          origin.forgetTerminalInput(TARGET);
          expect(pending()).toBe(false);
        },
      );
    });
  });
}
