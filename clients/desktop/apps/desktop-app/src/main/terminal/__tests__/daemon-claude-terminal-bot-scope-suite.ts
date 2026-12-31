import {
  createDefaultApprovalDefaults,
  type ApprovalMode,
} from '@canopy/protocol/approval-policy';
import type { RemoteTerminalCreate } from '@canopy/core-runtime/node/terminal';
import type * as BotMemorySession from '../../bots/memory-session';
import type * as ResolveWorktree from '../../lib/resolve-worktree';
import type {
  CoreClaudeTerminalState,
  CoreClaudeTerminalEvent,
  WorkerTerminalCreateResult,
} from '@canopy/protocol/canopy-core';
import type { ClaudeTerminalHookCallbackBody } from '@canopy/desktop-shared/lib/desktop-integration-transport';
import type {
  DefaultClaudeTerminalSessionService,
  HookStateUpdate,
} from '../../integration/claude-terminal-session-service';
import {
  mkdirSync,
  promises as fsPromises,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  SAVED_PREFERENCES,
  savePreferenceFiles,
} from '../../__tests__/damaged-preferences-memory-suite';
import { overriding } from './daemon-claude-terminal-chat-route-suite';
import { forgetDoMock } from './forget-do-mock';

const LIMIT = {
  code: 'terminal_limit',
  message: 'Close a terminal and try again',
};
const BOT_FOLDER = {
  code: 'cannot_start',
  message:
    "This Bot's terminal can't start because its folder isn't the Bot's own, is a link or couldn't be checked.",
};
const WORKTREE = { projectId: 'p1', worktreeId: 'w1' };
const COWORK_HOME = { projectId: 'cowork-1', worktreeId: 'home' };
const WORK_ENTRY = { projectId: 'cowork-1', worktreeId: 'entry-1' };

async function registerCowork(): Promise<void> {
  const { registerWorkspaceTypes, registerWorkspaceExternalPaths } =
    await import('../../lib/workspace-registry');
  registerWorkspaceTypes(new Map([['cowork-1', 'cowork']]));
  registerWorkspaceExternalPaths(new Map([['cowork-1', process.cwd()]]));
}

const BOT_PROJECT_ID = 'bot--01hzk3m5n7p9q1r3s5t7v9w1x3';
const scope = {
  projectId: BOT_PROJECT_ID,
  worktreeId: 'entry-1',
  chatId: 'bot-chat-1',
};

interface RegisteredRoute {
  chatId: string;
  sessionKey: string;
  authToken: string;
  hookHandler(body: ClaudeTerminalHookCallbackBody): Promise<unknown>;
}

interface BotLaunchFixture {
  service: DefaultClaudeTerminalSessionService;
  target: { projectId: string; worktreeId: string };
  routes: Map<string, RegisteredRoute>;
  takeOrigin: jest.Mock;
  register: jest.Mock;
  unregister: jest.Mock;
  daemonStart: jest.Mock<Promise<{ id: string }>, [RemoteTerminalCreate]>;
  daemonCount: jest.Mock<number, []>;
  daemonList: jest.Mock<object[], []>;
  saveSession: jest.Mock;
  settle: jest.Mock;
  ipc: Map<string, (event: unknown, request: unknown) => unknown>;
  kill: jest.Mock;
  reach: jest.Mock;
  folder: jest.Mock;
  selectManagedTarget: jest.Mock;
  localStart: jest.Mock;
  close: jest.Mock;
  redeem: jest.Mock;
  health: { latched: boolean };
  prepare: jest.Mock;
  observe: jest.Mock;
  stage: jest.Mock<Promise<void>, [string, boolean]>;
  systemPrompts: string[];
  launch: (
    chatId: string,
    reload?: boolean,
    remotePrompt?: string,
    place?: { projectId: string; worktreeId: string },
  ) => ReturnType<DefaultClaudeTerminalSessionService['launch']>;
  cleanup: (
    chatId: string,
    place?: { projectId: string; worktreeId: string },
  ) => Promise<void>;
}

async function botLaunchFixture(
  mock: (path: string, values: object) => void,
  defaultRoute?: 'daemon',
): Promise<BotLaunchFixture> {
  const { APP_ADVISOR_PROJECT_ID: projectId } =
    await import('@canopy/protocol/chat-targets');
  const target = { projectId, worktreeId: scope.worktreeId };
  const routes = new Map<string, RegisteredRoute>();
  const register = jest.fn((route: RegisteredRoute) => {
    routes.set(route.sessionKey, route);
  });
  const unregister = jest.fn((key: string) => routes.delete(key));
  const localStart = jest.fn(() => ({ id: 'main-pty' }));
  const daemonStart = jest
    .fn<Promise<{ id: string }>, [RemoteTerminalCreate]>()
    .mockResolvedValue({ id: 'daemon-pty' });
  const daemonCount = jest.fn(() => 47);
  const daemonList = jest.fn((): object[] => []);
  const saveSession = jest.fn(() =>
    Promise.resolve({
      status: 'prepared',
      tab: { sessionApprovalRules: [], planMode: false },
      sdkSessionId: 'sdk',
      state: { startedAt: 1 },
      interfaceMode: 'claude-code',
    }),
  );
  const settle = jest.fn(() =>
    Promise.resolve({ applied: true, superseded: false }),
  );
  const ipc: BotLaunchFixture['ipc'] = new Map();
  const kill = jest.fn();
  const reach = jest.fn().mockResolvedValue({});
  const folder = jest.fn().mockResolvedValue('named');
  const selectManagedTarget = jest.fn().mockResolvedValue(null);
  const close = jest.fn();
  const redeem = jest.fn();
  const health = { latched: false };
  const prepare = jest
    .fn()
    .mockResolvedValue({ renderedBlock: 'Local memory' });
  const observe = jest.fn();
  const stage = jest
    .fn<Promise<void>, [string, boolean]>()
    .mockResolvedValue(undefined);
  const systemPrompts: string[] = [];
  const executable = join(process.cwd(), 'bundled-cli');
  mock('../../integration/desktop-integration-server', {
    getDesktopIntegrationServer: () => ({
      ensureStarted: jest.fn(),
      registerCanopyWorktreeSessionRoute: register,
      unregisterCanopyWorktreeSessionRoute: unregister,
      unregisterMcpProxyRoutesForSession: jest.fn(),
    }),
  });
  mock('../../canopy-runtime/electron-daemon-health', {
    getElectronDaemonHealth: () => ({
      isLatched: (): boolean => health.latched,
      noteSettingsHeld: jest.fn(),
      setConsumerEnabled: jest.fn(),
    }),
  });
  mock('../worker-terminal', {
    workerTerminal: {
      daemonTerminals: {
        count: daemonCount,
        list: daemonList,
        create: daemonStart,
      },
      setEventSink: jest.fn(),
      create: localStart,
      get: () => ({}),
      hasOutput: () => false,
      kill,
    },
    desktopManagedTerminalEnvironmentFor: () => ({}),
  });
  mock('../../canopy-runtime/electron-daemon-runtime-client', {
    getDaemonDomainRoute: () => null,
  });
  mock('../daemon-terminal-route', {
    sweepOrphanedDaemonManagedTerminals: jest.fn(),
    noteDaemonTerminalServed: jest.fn(),
    selectDaemonManagedTerminalTarget: selectManagedTarget,
    daemonTerminalSession: reach,
    checkDaemonLaunchFolder: folder,
  });
  mock('../../pipelines/config-paths', {
    getBundledClaudeBinaryPath: () => executable,
  });
  mock('../../lib/worktree-git-setup', {
    waitForWorktreeGitSetup: () => undefined,
  });
  mock('../../lib/claude-tui-chats', { isClaudeTuiChatsEnabled: () => true });
  mock('../../agents/work-owner', { captureSessionWorkOwner: jest.fn() });
  mock('../../lib/app-advisor-workspace', {
    ensureAppAdvisorHomeScaffold: jest.fn(),
  });
  mock('../../integration/claude-workspace-trust', {
    ensureClaudeWorkspaceTrust: jest.fn(),
  });
  mock('../../auth/provider-auth-state', {
    getCachedClaudeAuthStatusObserved: () =>
      Promise.resolve({ authenticated: true }),
  });
  mock('../../app-advisor/system-prompt-lazy', {
    orchestratorPrompts: () => ({ APP_ADVISOR_SYSTEM_PROMPT: 'Test prompt' }),
  });
  mock('../../observability/ingest', {
    getExecutionObservabilityIngest: () => ({
      recordInjectedPromptForOpenChatTurn: jest.fn(),
      observeChatEvent: jest.fn(),
      completeChatTurn: jest.fn(),
      recordSessionDiagnostic: jest.fn(),
    }),
  });
  mock('../../bots/bot-modes-rollout', { isBotModesEnabled: () => false });
  mock('../../bots/bot-work-rollout', { isBotWorkEnabled: () => false });
  mock('../../bots/gate', { isBotsExperimentEnabled: () => true });
  let preferences = { approvalDefaults: createDefaultApprovalDefaults() };
  if (defaultRoute) {
    mock('../../lib/preferences-broadcast', {
      broadcastPreferencesSynced: jest.fn(),
    });
  }
  mock('../../lib/preferences-store', {
    ...(defaultRoute && {
      peekPreferencesLoadError: (): null => null,
      readPreferencesFileDetailed: (): Promise<object> =>
        Promise.resolve({
          authority: 'stored',
          preferences,
        }),
      updatePreferencesFile: (
        update: (previous: typeof preferences) => typeof preferences,
      ): Promise<typeof preferences> => {
        preferences = update(preferences);
        return Promise.resolve(preferences);
      },
    }),
    readLocalMemoryEnabledPreference: () => Promise.resolve(true),
  });
  mock('../../memory/local/prepare', { prepareBotMemoryContext: prepare });
  mock('../../approvals/approval-rule-sources', {
    protectedApprovalFileWritePaths: () => Promise.resolve([]),
    protectedApprovalWriteOnlyPaths: () => Promise.resolve([]),
    ...(!defaultRoute && {
      readApprovalPreferencesForSurface: (): Promise<object> =>
        Promise.resolve({ preferences: null, defaults: {} }),
      resolveApprovalMode: (): ApprovalMode => 'ask',
    }),
  });
  mock('../../lib/approvals-persistence', {
    readWorkspaceApprovals: () => Promise.resolve({ version: 1, rules: [] }),
  });
  mock('../../lib/workspace-approvals-manifest', {
    readWorkspaceApprovalsManifest: () =>
      Promise.resolve({ status: 'missing', rules: [] }),
  });
  mock('../../integration/claude-terminal-settings', {
    buildClaudeTerminalLaunchConfig: async (input: {
      chatId: string;
      authTokenByReference?: boolean;
      authToken: string;
      systemPromptAppend?: string;
    }) => {
      systemPrompts.push(input.systemPromptAppend ?? '');
      await stage(input.chatId, input.authTokenByReference === true);
      return {
        executable,
        args: [],
        env: input.authTokenByReference ? {} : { TOKEN: input.authToken },
      };
    },
  });
  mock('../daemon-claude-terminal-launch-route', {
    resolveClaudeTerminalLaunchRoute: () => (): string => 'daemon',
    prepareClaudeTerminalLaunchOnDaemon: saveSession,
    settleClaudeTerminalLaunchOnDaemon: settle,
  });
  mock('../../ipc/register', {
    registerIpcHandler: (
      channel: string,
      handler: (event: unknown, request: unknown) => unknown,
    ) => ipc.set(channel, handler),
  });
  const resolveWorktree = jest.requireActual<typeof ResolveWorktree>(
    '../../lib/resolve-worktree',
  );
  mock('../../lib/resolve-worktree', {
    resolveWorktreeCwd: (projectId: string, worktreeId: string) =>
      projectId === WORKTREE.projectId
        ? process.cwd()
        : resolveWorktree.resolveWorktreeCwd(projectId, worktreeId),
  });
  mock('../../canopy-tools/ledger-tools-runtime', {
    mayExposeLedgerTools: () => false,
  });
  const states = new Map<string, CoreClaudeTerminalState>();
  mock('../../canopy-runtime/daemon-claude-terminal-route', {
    transitionClaudeTerminal: async (
      _scope: unknown,
      sessionKey: string,
      _seq: number,
      event: CoreClaudeTerminalEvent,
    ) => {
      const { projectClaudeTerminalState } =
        await import('@canopy/core-runtime');
      const current = states.get(sessionKey);
      const state: CoreClaudeTerminalState | undefined =
        event.kind === 'open'
          ? {
              sessionKey,
              sdkSessionId: event.sdkSessionId,
              startedAt: event.at,
              turnState: 'starting',
            }
          : current && projectClaudeTerminalState(current, event);
      if (state) states.set(sessionKey, state);
      return state;
    },
    admitClaudeTerminalCleanup: (
      _target: unknown,
      _reason: unknown,
      hosted: () => unknown,
    ) => {
      hosted();
      return Promise.resolve('release');
    },
  });
  mock('../daemon-claude-terminal-hook-route', {
    openDaemonClaudeTerminalSession: async (params: {
      scope: typeof scope;
      sessionKey: string;
      launchId: string;
    }) => {
      const { redeemClaudeTerminalLaunch } =
        await import('../daemon-claude-terminal-hook-route');
      const request = {
        ...params.scope,
        sessionKey: params.sessionKey,
        launchId: params.launchId,
      };
      const token = redeemClaudeTerminalLaunch(request);
      expect(token).toBe(routes.get(params.sessionKey)?.authToken);
      expect(redeemClaudeTerminalLaunch(request)).toBeNull();
      redeem(params.sessionKey);
    },
    closeDaemonClaudeTerminalSession: (_scope: unknown, key: string) => {
      close(key);
      return Promise.resolve();
    },
  });
  mock('../../canopy-runtime/electron-daemon-access', {
    getElectronDaemonFilesContext: () =>
      Promise.resolve({ authorityId: 'desktop' }),
    getElectronDaemonConnections: () => ({
      get: (): Promise<object> =>
        Promise.resolve({
          client: {
            instruction: (
              name: string,
              params: HookStateUpdate,
            ): Promise<object> => {
              const reply: unknown = observe(params);
              if (name === 'core.terminal.claude.session.update')
                return Promise.resolve(reply).then((value) => ({
                  applied: value !== false,
                }));
              return Promise.resolve({ output: null });
            },
          },
        }),
    }),
  });
  const paths = await import('../../lib/paths');
  const memory = jest.requireActual<typeof BotMemorySession>(
    '../../bots/memory-session',
  );
  const takeOrigin = jest.fn(memory.takeBotTerminalPromptOrigin);
  mock('../../bots/memory-session', {
    takeBotTerminalPromptOrigin: takeOrigin,
  });
  const home = paths.getAppAdvisorHomeDir();
  mkdirSync(home, { recursive: true });
  const {
    DefaultClaudeTerminalSessionService,
    getClaudeTerminalSessionService,
  } = await import('../../integration/claude-terminal-session-service');
  const service = getClaudeTerminalSessionService();
  if (!(service instanceof DefaultClaudeTerminalSessionService))
    throw new Error('Expected the default terminal session service.');
  const launch = (
    chatId: string,
    reload = false,
    remotePrompt?: string,
    place: { projectId: string; worktreeId: string } = target,
  ): ReturnType<DefaultClaudeTerminalSessionService['launch']> =>
    service.launch(
      {
        ...place,
        chatId,
        cols: 80,
        rows: 24,
        ...(remotePrompt !== undefined && { initialPrompt: remotePrompt }),
      },
      {
        initialPromptOrigin: remotePrompt === undefined ? 'local' : 'remote',
        ...(reload && {
          deferredToolsReloadContinuation: {
            text: 'continue',
            enabledResources: [],
          },
        }),
      },
    );
  const cleanup = (
    chatId: string,
    place: { projectId: string; worktreeId: string } = target,
  ): Promise<void> => service.cleanup({ ...place, chatId, reason: 'manual' });
  return {
    service,
    target,
    routes,
    takeOrigin,
    register,
    unregister,
    daemonStart,
    daemonCount,
    daemonList,
    saveSession,
    settle,
    ipc,
    kill,
    reach,
    folder,
    selectManagedTarget,
    localStart,
    close,
    redeem,
    health,
    prepare,
    observe,
    stage,
    systemPrompts,
    launch,
    cleanup,
  };
}

async function withBotLaunch(
  run: (fixture: BotLaunchFixture) => Promise<void>,
  defaultRoute?: 'daemon',
): Promise<void> {
  await jest.isolateModulesAsync(async () => {
    const mocked: string[] = [];
    try {
      const fixture = await botLaunchFixture((path, values) => {
        mocked.push(path);
        jest.doMock(path, () => ({
          ...jest.requireActual<object>(path),
          ...values,
        }));
      }, defaultRoute);
      await run(fixture);
    } finally {
      for (const path of mocked) forgetDoMock(path);
    }
  });
}

export function registerDaemonClaudeTerminalBotScopeGolden(): void {
  describe('CAN-9905 Bot Claude terminals handed to core-daemon', () => {
    async function settings(
      fixture: BotLaunchFixture,
    ): Promise<(mode: ApprovalMode) => Promise<void>> {
      fixture.selectManagedTarget.mockResolvedValue({
        scope: {
          workspaceId: WORKTREE.projectId,
          worktreeId: WORKTREE.worktreeId,
        },
        cwdRootId: 'root',
        rootPath: process.cwd(),
      });
      const { registerPreferenceHandlers } =
        await import('../../ipc/preferences');
      registerPreferenceHandlers();
      const save = fixture.ipc.get('preferences:set-approval-default');
      if (!save) throw new Error('No approval default handler');
      return async (mode: ApprovalMode) => {
        await expect(
          save({ sender: { id: 123 } }, { surface: 'worktree', mode }),
        ).resolves.toMatchObject({ approvalDefaults: { worktree: mode } });
      };
    }

    function tool(route: RegisteredRoute, id: string): Promise<unknown> {
      return route.hookHandler({
        hookEventName: 'PreToolUse',
        hookPayload: {
          tool_name: 'Bash',
          tool_input: { command: 'pwd' },
          tool_use_id: id,
        },
      });
    }

    it.each(['ask', 'auto', 'full-access'] as const)(
      'forwards just the prompt for an unchanged terminal default of %s (CAN-9909)',
      async (mode) => {
        await withBotLaunch(async (fixture) => {
          const save = await settings(fixture);
          const { launch, routes, observe, cleanup } = fixture;
          await save(mode);
          const chatId = 'unchanged-default';
          const { sessionKey } = await launch(
            chatId,
            false,
            undefined,
            WORKTREE,
          );
          const route = routes.get(sessionKey);
          if (!route) throw new Error('No terminal hooks');
          try {
            await tool(route, 'first');
            await route.hookHandler({ hookEventName: 'Stop', hookPayload: {} });
            observe.mockClear();
            await route.hookHandler({
              hookEventName: 'UserPromptSubmit',
              hookPayload: { prompt: 'Next' },
            });
            expect(observe).toHaveBeenCalledTimes(1);
            expect(observe).toHaveBeenCalledWith(
              expect.objectContaining({
                sessionKey,
                hookEventName: 'UserPromptSubmit',
              }),
            );
          } finally {
            await cleanup(chatId, WORKTREE);
          }
        }, 'daemon');
      },
    );

    it('denies the tool and retires the terminal after an unconfirmed mode update (CAN-9909)', async () => {
      await withBotLaunch(async (fixture) => {
        const save = await settings(fixture);
        const { launch, routes, observe, close, cleanup } = fixture;
        await save('auto');
        const chatId = 'unconfirmed-default';
        const { sessionKey } = await launch(chatId, false, undefined, WORKTREE);
        const route = routes.get(sessionKey);
        if (!route) throw new Error('No terminal hooks');
        try {
          await save('ask');
          const pending = Promise.withResolvers<void>();
          const reply = Promise.withResolvers<boolean>();
          observe.mockImplementationOnce(() => {
            pending.resolve();
            return reply.promise;
          });
          const next = tool(route, 'next');
          const overlapping = tool(route, 'overlapping');
          await pending.promise;
          const concurrent = tool(route, 'concurrent');
          await new Promise<void>((resolve) => setImmediate(resolve));
          reply.resolve(false);
          for (const result of await Promise.all([
            next,
            overlapping,
            concurrent,
          ])) {
            expect(result).toMatchObject({
              hookSpecificOutput: { permissionDecision: 'deny' },
            });
          }
          expect(observe).toHaveBeenCalledTimes(1);
          expect(observe).toHaveBeenCalledWith(
            expect.objectContaining({ sessionKey, approvalMode: 'ask' }),
          );
          expect(close).toHaveBeenCalledWith(sessionKey);
        } finally {
          await cleanup(chatId, WORKTREE);
        }
      }, 'daemon');
    });

    it('checks the saved default on the next terminal tool (CAN-9909)', async () => {
      await withBotLaunch(async (fixture) => {
        const save = await settings(fixture);
        const { launch, routes, service, observe, kill } = fixture;
        const chatId = 'uses-default';
        const started = await launch(chatId, false, undefined, WORKTREE);
        const route = routes.get(started.sessionKey);
        if (!route) throw new Error('No terminal hooks');
        jest.spyOn(service, 'markHookState').mockResolvedValue(undefined);
        await tool(route, 'first');
        expect(observe).toHaveBeenCalledWith(
          expect.objectContaining({ hookEventName: 'PreToolUse' }),
        );
        await save('ask');
        const { resolvePersistedApprovalMode } =
          await import('../../lib/approval-mode-resolution');
        expect(await resolvePersistedApprovalMode('p1', 'w1')).toBe('ask');
        expect(await tool(route, 'second')).toMatchObject({
          hookSpecificOutput: { permissionDecision: 'deny' },
        });
        expect(kill).toHaveBeenCalled();
        expect(service.runsLiveTerminal('p1', 'w1', chatId)).toBe(false);
      }, 'daemon');
    });

    it.each(['ordinary', 'limited'])(
      'keeps a raised default out of the running %s turn (CAN-9909)',
      async (kind) => {
        await withBotLaunch(async (fixture) => {
          const save = await settings(fixture);
          const { routes, service, observe, cleanup } = fixture;
          const { callerBoundingApprovalMode } =
            await import('../../approvals/live-approval-modes');
          const running = (): ApprovalMode =>
            callerBoundingApprovalMode(
              WORKTREE.projectId,
              WORKTREE.worktreeId,
              kind,
              'full-access',
            );
          await save('ask');
          const started = await service.launch(
            { ...WORKTREE, chatId: kind, cols: 80, rows: 24 },
            {
              initialPromptOrigin: 'local',
              ...(kind === 'limited' && {
                hookPromptMessageId: 'message',
                approvalCeiling: (): Promise<ApprovalMode> =>
                  Promise.resolve('ask'),
              }),
            },
          );
          const route = routes.get(started.sessionKey);
          if (!route) throw new Error('No terminal hooks');
          try {
            await save('full-access');
            await tool(route, 'one');
            const full: unknown = expect.objectContaining({
              approvalMode: 'full-access',
            });
            expect(observe).not.toHaveBeenCalledWith(full);
            expect(running()).toBe('ask');
            await route.hookHandler({
              hookEventName: 'UserPromptSubmit',
              hookPayload: { prompt: 'Check the folder' },
            });
            if (kind === 'limited')
              expect(observe).not.toHaveBeenCalledWith(full);
            else expect(observe).toHaveBeenCalledWith(full);
            expect(running()).toBe(kind === 'limited' ? 'ask' : 'full-access');
          } finally {
            await cleanup(kind, WORKTREE);
          }
          expect(running()).toBe('full-access');
        }, 'daemon');
      },
    );

    it.each(SAVED_PREFERENCES)(
      'tells the Bot whether its memory is on when %s (CAN-9908)',
      async (state, files, on) => {
        await withBotLaunch(async ({ launch, cleanup, systemPrompts }) => {
          const { BOT_MEMORY_OFF_PROMPT, BOT_MEMORY_PROMPT } =
            await import('../../bots/memory-prompt');
          const chatId = `memory-${state.replaceAll(' ', '-')}`;
          await savePreferenceFiles(files);
          try {
            await launch(chatId);
            const prompt = systemPrompts.at(-1);
            expect(prompt).toContain(
              on ? BOT_MEMORY_PROMPT : BOT_MEMORY_OFF_PROMPT,
            );
            expect(prompt).not.toContain(
              on ? BOT_MEMORY_OFF_PROMPT : BOT_MEMORY_PROMPT,
            );
          } finally {
            await savePreferenceFiles({});
            await cleanup(chatId);
          }
        });
      },
    );

    it("admits a Bot's prompt before it forwards it, and sends only a memory block that fits", async () => {
      const { createClaudeTerminalHookForwarder } =
        await import('../daemon-claude-terminal-hook-route');
      const steps: string[] = [];
      const sent: Record<string, unknown>[] = [];
      let memory: string | undefined = 'What the Bot remembers.';
      let answering = true;
      const forward = createClaudeTerminalHookForwarder(scope, 'session-1', {
        ownsTerminal: () => true,
        session: () =>
          Promise.resolve({
            instruction: (
              _name: string,
              params: Record<string, unknown>,
            ): Promise<unknown> => {
              steps.push('forwarded');
              sent.push(params);
              return answering
                ? Promise.resolve({ output: null })
                : Promise.reject(new Error('The daemon went away.'));
            },
          } as never),
        takePromptOrigin: () => 'local',
        admitBotPrompt: () => {
          steps.push('admitted');
          return Promise.resolve(memory);
        },
      });
      const prompt = {
        hookEventName: 'UserPromptSubmit',
        hookPayload: { prompt: 'go' },
      } as never;
      await forward(prompt);
      expect(steps).toEqual(['admitted', 'forwarded']);
      expect(sent[0]).toMatchObject({
        botMemoryContext: 'What the Bot remembers.',
      });

      for (const block of ['x'.repeat(65_537), undefined]) {
        memory = block;
        sent.length = 0;
        await forward(prompt);
        expect(sent).toHaveLength(1);
        expect(sent[0]).not.toHaveProperty('botMemoryContext');
      }

      steps.length = 0;
      await forward({ hookEventName: 'Stop', hookPayload: {} } as never);
      expect(steps).toEqual(['forwarded']);

      answering = false;
      steps.length = 0;
      await forward(prompt);
      expect(steps).toEqual(['admitted', 'forwarded']);
      steps.length = 0;
      await forward({
        hookEventName: 'UserPromptSubmit',
        hookPayload: { prompt: 'x'.repeat(2 * 1024 * 1024 + 1) },
      } as never);
      expect(steps).toEqual(['admitted']);
    });

    it("records who wrote a Bot's prompt before its memory is ready, and leaves a closed terminal's turn alone", async () => {
      const { createClaudeTerminalHookForwarder } =
        await import('../daemon-claude-terminal-hook-route');
      const { isTerminalRemotePending, resetTerminalInputOriginForTests } =
        await import('../../remote-control/host/terminal-input-origin');
      resetTerminalInputOriginForTests();
      const memory = Promise.withResolvers<string>();
      const steps: string[] = [];
      let owned = true;
      const forward = createClaudeTerminalHookForwarder(scope, 'session-1', {
        session: () =>
          Promise.resolve({
            instruction: (): Promise<unknown> => {
              steps.push('forwarded');
              return Promise.resolve({ output: null });
            },
          } as never),
        ownsTerminal: () => owned,
        takePromptOrigin: () => {
          steps.push('origin');
          return 'remote';
        },
        admitBotPrompt: () => {
          steps.push('admitted');
          return memory.promise;
        },
        endBotTurn: () => steps.push('ended'),
      });
      try {
        const prompt = {
          hookEventName: 'UserPromptSubmit',
          hookPayload: { prompt: 'go' },
        } as never;
        const answer = forward(prompt);
        expect(steps).toEqual(['admitted', 'origin']);
        expect(isTerminalRemotePending(scope)).toBe(true);
        memory.resolve('What the Bot remembers.');
        await answer;
        expect(steps).toEqual(['admitted', 'origin', 'forwarded']);

        owned = false;
        steps.length = 0;
        await forward(prompt);
        await forward({ hookEventName: 'Stop', hookPayload: {} } as never);
        expect(steps).toEqual([]);

        owned = true;
        await forward({ hookEventName: 'Stop', hookPayload: {} } as never);
        expect(steps).toEqual(['ended', 'forwarded']);
      } finally {
        resetTerminalInputOriginForTests();
      }
    });

    it("gives the memory block only to a prompt typed at this computer, and never admits the daemon's hand-back again", async () => {
      await jest.isolateModulesAsync(async () => {
        jest.dontMock('../../integration/claude-terminal-session-service');
        let failing = false;
        jest.doMock('../../memory/local/prepare', () => ({
          prepareBotMemoryContext: (): Promise<{ renderedBlock: string }> =>
            failing
              ? Promise.reject(new Error('The memory store is unreadable.'))
              : Promise.resolve({ renderedBlock: 'What the Bot remembers.' }),
        }));
        try {
          const memory = await import('../../bots/memory-session');
          const { DefaultClaudeTerminalSessionService } =
            await import('../../integration/claude-terminal-session-service');
          const service =
            new DefaultClaudeTerminalSessionService() as unknown as {
              endBotTerminalTurn(record: unknown): void;
              admitForwardedBotPrompt(
                record: unknown,
                payload: unknown,
              ): Promise<string | undefined>;
              admitBotTerminalPrompt(
                record: unknown,
                prompt: string,
                carriesInputMarker: boolean,
                startsTurn: boolean,
              ): Promise<string | undefined>;
            };
          const record = {
            ...scope,
            forwardedBotTurn: null,
            state: { turnState: 'idle' },
            daemonHooks: { scope, sessionKey: 'session-1' },
          };
          memory.captureBotChatMemorySession({
            projectId: scope.projectId,
            chatId: scope.chatId,
            startsNewSession: true,
            experimentOn: true,
            memoryOn: true,
            executionHarness: 'claude',
          });
          const local = (): boolean =>
            memory.isLocalPersonBotChatTurn({
              botId: 'bot_01hzk3m5n7p9q1r3s5t7v9w1x3',
              projectId: scope.projectId,
              chatId: scope.chatId,
            });
          const type = (localPersonInput: boolean): void =>
            memory.recordBotTerminalInput({
              projectId: scope.projectId,
              chatId: scope.chatId,
              localPersonInput,
            });

          type(true);
          await expect(
            service.admitForwardedBotPrompt(record, { prompt: 'go' }),
          ).resolves.toBe('What the Bot remembers.');
          expect(local()).toBe(true);
          await expect(
            service.admitBotTerminalPrompt(record, 'go', false, true),
          ).resolves.toBeUndefined();
          expect(local()).toBe(true);

          service.endBotTerminalTurn(record);
          failing = true;
          type(true);
          await expect(
            service.admitForwardedBotPrompt(record, { prompt: 'go' }),
          ).resolves.toBeUndefined();
          failing = false;

          service.endBotTerminalTurn(record);
          type(false);
          await expect(
            service.admitForwardedBotPrompt(record, { prompt: 'go' }),
          ).resolves.toBeUndefined();
          expect(local()).toBe(false);
          service.endBotTerminalTurn(record);
          await expect(
            service.admitForwardedBotPrompt(record, 'not a payload'),
          ).resolves.toBeUndefined();
          expect(local()).toBe(false);
        } finally {
          jest.dontMock('../../memory/local/prepare');
        }
      });
    }, 30_000);

    it('admits a queued local prompt once and keeps its memory tools through the preceding Stop import', async () => {
      await withBotLaunch(
        async ({
          service,
          launch,
          cleanup,
          target,
          routes,
          observe,
          prepare,
          takeOrigin,
        }) => {
          const memory = await import('../../bots/memory-session');
          const chatId = 'slow-stop';
          const turn = { ...target, chatId, botId: 'app_advisor' as const };
          memory.recordBotChatTurnOrigin({ ...turn, localPersonTurn: true });
          const { sessionKey } = await launch(chatId, true);
          const route = routes.get(sessionKey);
          if (!route) throw new Error('Missing hook route');
          const importing = Promise.withResolvers<void>();
          const finish = Promise.withResolvers<void>();
          const presented: Promise<void>[] = [];
          Object.assign(service, {
            observeWatcherTerminal: jest.fn(),
            acceptWatcherInput: jest.fn(),
            observeTerminalPromptOrigin: jest.fn(),
            beginPlanTurn: jest.fn(),
            openAuditTurn: jest.fn(),
            openTurnDiffCapture: jest.fn(),
            recordDiagnostic: jest.fn(),
            syncTranscriptForHook: async () => {
              importing.resolve();
              await finish.promise;
              return {
                importedMessages: [
                  { role: 'assistant', blocks: [{ type: 'turn_timer' }] },
                ],
              };
            },
          });
          const submit = (prompt: string): Promise<unknown> =>
            route.hookHandler({
              hookEventName: 'UserPromptSubmit',
              hookPayload: { prompt },
            });
          try {
            observe.mockImplementation((params: HookStateUpdate) => {
              presented.push(service.markHookState(params));
            });
            memory.recordBotTerminalInput({ ...turn, localPersonInput: true });
            await submit('continue');
            await Promise.all(presented);
            expect(memory.isLocalPersonBotMemoryTurn(turn)).toBe(true);
            expect(prepare).not.toHaveBeenCalled();
            await route.hookHandler({ hookEventName: 'Stop', hookPayload: {} });
            await Promise.race([importing.promise, Promise.all(presented)]);
            expect(
              service.getState(target.projectId, target.worktreeId, chatId)
                ?.turnState,
            ).toBe('running');
            expect(memory.isLocalPersonBotMemoryTurn(turn)).toBe(false);
            await submit('next');
            expect(observe).toHaveBeenLastCalledWith(
              expect.objectContaining({ botMemoryContext: 'Local memory' }),
            );
            expect(memory.isLocalPersonBotMemoryTurn(turn)).toBe(true);
            finish.resolve();
            await Promise.all(presented);
            expect(presented).toHaveLength(3);
            expect(
              service.getState(target.projectId, target.worktreeId, chatId)
                ?.turnState,
            ).toBe('running');
            expect(prepare).toHaveBeenCalledTimes(1);
            expect(takeOrigin).toHaveBeenCalledTimes(1);
            expect(prepare).toHaveBeenCalledWith(
              expect.objectContaining({ userText: 'next' }),
            );
            expect(memory.isLocalPersonBotMemoryTurn(turn)).toBe(true);
            memory.recordBotTerminalInput({ ...turn, localPersonInput: false });
            await submit('steer');
            await Promise.all(presented);
            expect(memory.isLocalPersonBotMemoryTurn(turn)).toBe(false);
            expect(prepare).toHaveBeenCalledTimes(1);
          } finally {
            finish.resolve();
            await cleanup(chatId);
          }
        },
      );
    }, 30_000);

    it('takes the step that parts a stopped turn from the next prompt before core-daemon hears of that prompt (CAN-9909)', async () => {
      await withBotLaunch(
        async ({ service, launch, cleanup, routes, observe }) => {
          const chatId = 'parted-prompt';
          const route = routes.get((await launch(chatId)).sessionKey);
          if (!route) throw new Error('Missing hook route');
          const steps: string[] = [];
          Object.assign(service, {
            separateNextPromptCalls: (record: { chatId: string }): void => {
              steps.push(`parted ${record.chatId}`);
            },
          });
          observe.mockImplementation(() => {
            steps.push('forwarded');
          });
          try {
            await route.hookHandler({
              hookEventName: 'UserPromptSubmit',
              hookPayload: { prompt: 'next' },
            });
            expect(steps).toEqual([`parted ${chatId}`, 'forwarded']);
          } finally {
            await cleanup(chatId);
          }
        },
      );
    }, 30_000);

    it.each(['before admission', 'during memory preparation'] as const)(
      'preserves replacement terminal input when the old route closes %s (NX20)',
      async (when) => {
        await withBotLaunch(
          async ({ launch, cleanup, target, routes, prepare, observe }) => {
            const memory = await import('../../bots/memory-session');
            const { recordTerminalInput } =
              await import('../../remote-control/host/terminal-input-origin');
            const chatId = 'replace-terminal';
            const turn = { ...target, chatId, botId: 'app_advisor' as const };
            const open = async (): Promise<RegisteredRoute> => {
              const route = routes.get((await launch(chatId)).sessionKey);
              if (!route) throw new Error('Missing hook route');
              return route;
            };
            const submit = (
              route: RegisteredRoute,
              prompt: string,
            ): Promise<unknown> =>
              route.hookHandler({
                hookEventName: 'UserPromptSubmit',
                hookPayload: { prompt },
              });
            const preparing = Promise.withResolvers<void>();
            const resume = Promise.withResolvers<{ renderedBlock: string }>();
            const old = await open();
            let pending: Promise<unknown> | undefined;
            try {
              if (when === 'during memory preparation') {
                prepare.mockImplementationOnce(() => {
                  preparing.resolve();
                  return resume.promise;
                });
                memory.recordBotTerminalInput({
                  ...turn,
                  localPersonInput: true,
                });
                pending = submit(old, 'old');
                await Promise.race([preparing.promise, pending]);
                expect(prepare).toHaveBeenCalledTimes(1);
              }
              await cleanup(chatId);
              const replacement = await open();
              memory.recordBotTerminalInput({
                ...turn,
                localPersonInput: true,
              });
              recordTerminalInput(turn, false);
              resume.resolve({ renderedBlock: 'Old memory' });
              await (pending ?? submit(old, 'old'));
              await submit(replacement, 'next');
              expect(observe).toHaveBeenLastCalledWith(
                expect.objectContaining({
                  sessionKey: replacement.sessionKey,
                  origin: 'local',
                  botMemoryContext: 'Local memory',
                }),
              );
              expect(observe).toHaveBeenCalledTimes(1);
              await old.hookHandler({ hookEventName: 'Stop', hookPayload: {} });
              expect(memory.isLocalPersonBotMemoryTurn(turn)).toBe(true);
            } finally {
              resume.resolve({ renderedBlock: 'Old memory' });
              await pending;
              await cleanup(chatId);
            }
          },
        );
      },
      30_000,
    );

    it('gives the last daemon slot to one of two launches, and starts the refused one once a terminal closes', async () => {
      await withBotLaunch(
        async ({
          launch,
          cleanup,
          stage,
          health,
          register,
          unregister,
          daemonStart,
          localStart,
          redeem,
          close,
          saveSession,
        }) => {
          const staging = Promise.withResolvers<void>();
          const resume = Promise.withResolvers<void>();
          stage.mockImplementationOnce(() => {
            staging.resolve();
            return resume.promise;
          });
          const first = launch('first');
          await Promise.race([staging.promise, first]);
          try {
            await expect(launch('second')).rejects.toMatchObject(LIMIT);
            expect(stage.mock.calls).toEqual([['first', true]]);
            expect(saveSession).toHaveBeenCalledTimes(1);
            expect(register).toHaveBeenCalledTimes(1);
            expect(localStart).not.toHaveBeenCalled();
            expect(daemonStart).not.toHaveBeenCalled();
            expect(redeem).not.toHaveBeenCalled();
            health.latched = true;
          } finally {
            resume.resolve();
          }
          const placed = await first;
          expect(placed.terminalId).toBe('daemon-pty');
          expect(daemonStart).toHaveBeenCalledTimes(1);
          expect(daemonStart.mock.calls[0]?.[0]).toMatchObject({
            cwdRootId: 'bot-home',
            managed: { chatId: 'first' },
          });
          expect(register).toHaveBeenCalledTimes(1);
          expect(redeem.mock.calls).toEqual([[placed.sessionKey]]);
          expect(close).not.toHaveBeenCalled();
          await cleanup('first');
          expect(close.mock.calls).toEqual([[placed.sessionKey]]);
          health.latched = false;
          await expect(launch('second')).resolves.toMatchObject({
            terminalId: 'daemon-pty',
          });
          await cleanup('second');
          expect(unregister).toHaveBeenCalledTimes(2);

          stage.mockRejectedValueOnce(new Error('Staging failed'));
          await expect(launch('unstaged')).rejects.toThrow('Staging failed');
          expect(redeem).toHaveBeenCalledTimes(2);
          expect(close).toHaveBeenCalledTimes(2);

          daemonStart.mockRejectedValueOnce(new Error('Lost create reply'));
          await expect(launch('unknown')).rejects.toThrow('Lost create reply');
          expect(daemonStart).toHaveBeenCalledTimes(3);
          expect(localStart).not.toHaveBeenCalled();
          expect(register).toHaveBeenCalledTimes(4);
          expect(unregister).toHaveBeenCalledTimes(4);
          expect(redeem).toHaveBeenCalledTimes(3);
          expect(close.mock.calls).toEqual(redeem.mock.calls);

          const { reserveDaemonTerminalSlot } =
            await import('../daemon-terminal-capacity');
          const release = reserveDaemonTerminalSlot('reserved');
          if (!release) throw new Error('Missing Bot reservation');
          expect(reserveDaemonTerminalSlot('reserved')).toBeNull();
          release();
        },
      );
    }, 30_000);

    it.each([
      ["a Bot's launch from this computer", undefined, undefined],
      ["a Bot's launch from Remote Control", undefined, 'go'],
      ["an ordinary chat's launch", WORKTREE, undefined],
      ["an ordinary chat's launch from Remote Control", WORKTREE, 'go'],
      ["a Cowork home chat's launch", COWORK_HOME, undefined],
      ["a Cowork home chat's launch from Remote Control", COWORK_HOME, 'go'],
    ] as const)(
      'refuses %s with 48 terminals open before anything is saved, and starts it once one closes',
      async (_label, place, prompt) => {
        await withBotLaunch(async (fixture) => {
          const { launch, cleanup, daemonCount, service, target } = fixture;
          const chat = place ?? target;
          await registerCowork();
          fixture.selectManagedTarget.mockResolvedValue({
            scope: { workspaceId: 'p1', worktreeId: 'w1' },
            cwdRootId: 'root',
            rootPath: process.cwd(),
          });
          daemonCount.mockReturnValue(48);
          await expect(
            launch('full', false, prompt, chat),
          ).rejects.toMatchObject(LIMIT);
          for (const effect of [
            fixture.saveSession,
            fixture.settle,
            fixture.register,
            fixture.stage,
            fixture.redeem,
            fixture.close,
            fixture.daemonStart,
            fixture.localStart,
          ])
            expect(effect).not.toHaveBeenCalled();
          expect(
            service.getState(chat.projectId, chat.worktreeId, 'full'),
          ).toBeUndefined();

          daemonCount.mockReturnValue(47);
          await expect(
            launch('full', false, prompt, chat),
          ).resolves.toMatchObject({ terminalId: 'daemon-pty' });
          expect(fixture.localStart).not.toHaveBeenCalled();
          await cleanup('full', chat);
        });
      },
      30_000,
    );

    it("keeps an ordinary chat's other placement failure, and gives its slot back", async () => {
      await withBotLaunch(
        async ({ launch, selectManagedTarget, daemonStart, localStart }) => {
          selectManagedTarget.mockResolvedValue(null);
          await expect(
            launch('unplaced', false, undefined, WORKTREE),
          ).rejects.toMatchObject({
            code: 'cannot_start',
            message:
              "This terminal can't start because the background service can't place it.",
          });
          expect(selectManagedTarget).toHaveBeenCalledWith(
            expect.objectContaining({ holdsSlot: true }),
          );
          expect(daemonStart).not.toHaveBeenCalled();
          expect(localStart).not.toHaveBeenCalled();
          const { reserveDaemonTerminalSlot } =
            await import('../daemon-terminal-capacity');
          const release = reserveDaemonTerminalSlot('reserved');
          expect(release).not.toBeNull();
          release?.();
        },
      );
    }, 30_000);

    it('refuses a launch at the terminal limit while an outage is still recorded, and starts nothing in main', async () => {
      await withBotLaunch(async (fixture) => {
        const { launch, health, daemonCount } = fixture;
        health.latched = true;
        daemonCount.mockReturnValue(48);
        await expect(launch('full')).rejects.toMatchObject(LIMIT);
        expect(fixture.reach).toHaveBeenCalledTimes(1);
        expect(fixture.saveSession).not.toHaveBeenCalled();
        expect(fixture.localStart).not.toHaveBeenCalled();
        daemonCount.mockReturnValue(47);
        const { reserveDaemonTerminalSlot } =
          await import('../daemon-terminal-capacity');
        const release = reserveDaemonTerminalSlot('reserved');
        expect(release).not.toBeNull();
        release?.();
      });
    }, 30_000);

    it("keeps a terminal open whose reload core-daemon can't be reached for", async () => {
      await withBotLaunch(async (fixture) => {
        const { launch, cleanup, health, reach, service, target } = fixture;
        const { getRegisteredResumeHandler } =
          await import('../../deferred-tools/reload-coordinator');
        await launch('mine');
        const scope = { ...target, chatId: 'mine' };
        const resume = getRegisteredResumeHandler(scope);
        if (!resume) throw new Error('Missing terminal resume handler');
        health.latched = true;
        reach.mockRejectedValue(new Error('offline'));
        await expect(
          resume({
            scope,
            requestId: 'reload',
            toolCallId: 'tool',
            userMessageId: 'turn',
            continuationText: 'continue',
            enabledResources: [],
            signal: new AbortController().signal,
          }),
        ).rejects.toMatchObject({ code: 'cannot_start' });
        expect(fixture.kill).not.toHaveBeenCalled();
        expect(
          service.getState(target.projectId, target.worktreeId, 'mine')
            ?.terminalId,
        ).toBe('daemon-pty');
        await cleanup('mine');
      });
    }, 30_000);

    it.each([
      ['unreadable', "This project's records couldn't be read"],
      ['missing', "This project's folder couldn't be found"],
      ['other', "This project's folder doesn't match its saved settings"],
    ] as const)(
      'refuses a Cowork chat whose folder core-daemon finds %s before anything is saved',
      async (found, message) => {
        await withBotLaunch(async (fixture) => {
          const { STANDALONE_CHAT_PROJECT_ID } =
            await import('@canopy/protocol/chat-targets');
          await registerCowork();
          fixture.folder.mockResolvedValue(found);
          for (const place of [
            COWORK_HOME,
            WORK_ENTRY,
            { projectId: STANDALONE_CHAT_PROJECT_ID, worktreeId: 'cowork-1' },
          ]) {
            await expect(
              fixture.launch('refused', false, undefined, place),
            ).rejects.toThrow(message);
            expect(fixture.folder).toHaveBeenLastCalledWith(
              expect.objectContaining(place),
              process.cwd(),
            );
          }
          for (const effect of [
            fixture.saveSession,
            fixture.settle,
            fixture.register,
            fixture.stage,
            fixture.daemonStart,
            fixture.localStart,
          ])
            expect(effect).not.toHaveBeenCalled();
        });
      },
      30_000,
    );

    it('refuses a Cowork chat with the reason when core-daemon goes away during its folder check', async () => {
      await withBotLaunch(async (fixture) => {
        const { assertClaudeTerminalCanOpen } =
          await import('../claude-terminal-open-check');
        await registerCowork();
        fixture.folder.mockRejectedValue(new Error('connection lost'));
        const refusal = {
          code: 'cannot_start',
          message: "The background service isn't running. Try again.",
        };
        await expect(
          fixture.launch('lost', false, undefined, COWORK_HOME),
        ).rejects.toMatchObject(refusal);
        await expect(
          assertClaudeTerminalCanOpen({ ...COWORK_HOME, chatId: 'lost' }),
        ).rejects.toMatchObject(refusal);
        expect(fixture.reach).toHaveBeenCalledTimes(1);
        expect(fixture.saveSession).not.toHaveBeenCalled();
        expect(fixture.daemonStart).not.toHaveBeenCalled();
      });
    }, 30_000);

    it("refuses a Cowork chat whose folder can't be checked as unreadable, without its path", async () => {
      await withBotLaunch(async (fixture) => {
        const { STANDALONE_CHAT_PROJECT_ID } =
          await import('@canopy/protocol/chat-targets');
        const { assertClaudeTerminalCanOpen } =
          await import('../claude-terminal-open-check');
        await registerCowork();
        const attached = process.cwd();
        const stat = fsPromises.stat;
        const denied = jest
          .spyOn(fsPromises, 'stat')
          .mockImplementation((path, options) =>
            String(path) === attached
              ? Promise.reject(
                  Object.assign(
                    new Error(`EACCES: permission denied, stat '${attached}'`),
                    { code: 'EACCES' },
                  ),
                )
              : stat(path, options),
          );
        const unreadable = {
          code: 'cannot_start',
          message:
            "This project's records couldn't be read, so its terminal can't open. Nothing was saved or deleted.",
        };
        try {
          for (const place of [
            COWORK_HOME,
            { projectId: STANDALONE_CHAT_PROJECT_ID, worktreeId: 'cowork-1' },
          ]) {
            await expect(
              fixture.launch('denied', false, undefined, place),
            ).rejects.toMatchObject(unreadable);
            await expect(
              assertClaudeTerminalCanOpen({ ...place, chatId: 'denied' }),
            ).rejects.toMatchObject(unreadable);
          }
        } finally {
          denied.mockRestore();
        }
        expect(fixture.saveSession).not.toHaveBeenCalled();
        expect(fixture.daemonStart).not.toHaveBeenCalled();
      });
    }, 30_000);

    it('reopens a chat whose own terminal is still closing with 48 open, and no other chat', async () => {
      await withBotLaunch(
        async ({ launch, cleanup, target, daemonCount, daemonList }) => {
          daemonCount.mockReturnValue(48);
          daemonList.mockReturnValue([
            { ...target, id: 'closing', kind: 'claude-code', chatId: 'mine' },
            { ...target, id: 'shell', kind: 'shell' },
          ]);
          await expect(launch('other')).rejects.toMatchObject(LIMIT);
          await expect(launch('mine')).resolves.toMatchObject({
            terminalId: 'daemon-pty',
          });
          await cleanup('mine');
        },
      );
    }, 30_000);

    it('reloads an open terminal in its own slot with 48 open, and keeps it open when there is none to take', async () => {
      await withBotLaunch(
        async ({
          launch,
          cleanup,
          target,
          service,
          daemonCount,
          daemonList,
          daemonStart,
          kill,
        }) => {
          const { getRegisteredResumeHandler } =
            await import('../../deferred-tools/reload-coordinator');
          await launch('mine');
          const scope = { ...target, chatId: 'mine' };
          const reload = async (): Promise<void> => {
            const resume = getRegisteredResumeHandler(scope);
            if (!resume) throw new Error('Missing terminal resume handler');
            await resume({
              scope,
              requestId: 'reload',
              toolCallId: 'tool',
              userMessageId: 'turn',
              continuationText: 'continue',
              enabledResources: [],
              signal: new AbortController().signal,
            });
          };
          daemonCount.mockReturnValue(48);
          await expect(reload()).rejects.toMatchObject(LIMIT);
          expect(kill).not.toHaveBeenCalled();
          expect(
            service.getState(target.projectId, target.worktreeId, 'mine')
              ?.terminalId,
          ).toBe('daemon-pty');

          daemonList.mockReturnValue([{ ...scope, kind: 'claude-code' }]);
          await reload();
          expect(kill).toHaveBeenCalledTimes(1);
          expect(daemonStart).toHaveBeenCalledTimes(2);
          await cleanup('mine');
        },
      );
    }, 30_000);

    it.each([
      ['the limit', LIMIT, 0],
      [
        'an outage',
        {
          code: 'cannot_start',
          message: "The background service isn't running. Try again.",
        },
        0,
      ],
      [
        'an outage nothing recorded yet',
        {
          code: 'cannot_start',
          message: "The background service isn't running. Try again.",
        },
        0,
      ],
      [
        'an attached folder that was moved',
        {
          code: 'cannot_start',
          message: 'Couldn\'t find the "moved-folder" folder.',
        },
        0,
      ],
      [
        'a folder that changed during the launch',
        {
          code: 'cannot_start',
          message:
            "This project's folder doesn't match its saved settings, so its terminal can't open. Reload the project and try again.",
        },
        1,
      ],
    ] as const)(
      "answers the window with %s as data and leaves the chat's driver as it was",
      async (refused, error, saved) => {
        await withBotLaunch(async (fixture) => {
          const { registerTerminalHandlers } =
            await import('../../ipc/terminal');
          const { chatDriver, noteChatDriver } =
            await import('../../remote-control/host/chat-drivers');
          const { isClaudeTerminalLaunchRejectedResponse } =
            await import('@canopy/desktop-shared/types');
          registerTerminalHandlers(() => null);
          const launch = fixture.ipc.get('claude-terminal:launch');
          if (!launch) throw new Error('Main has no launch handler.');
          if (refused === 'the limit') fixture.daemonCount.mockReturnValue(48);
          if (refused.startsWith('an outage'))
            fixture.reach.mockRejectedValue(new Error('offline'));
          fixture.health.latched = refused === 'an outage';
          await registerCowork();
          const moved = refused === 'an attached folder that was moved';
          if (moved) {
            const { registerWorkspaceExternalPaths } =
              await import('../../lib/workspace-registry');
            registerWorkspaceExternalPaths(
              new Map([['cowork-1', join(process.cwd(), 'moved-folder')]]),
            );
          }
          noteChatDriver('full', 'other-computer');
          const answer = await launch(undefined, {
            ...(saved || moved ? COWORK_HOME : fixture.target),
            chatId: 'full',
            cols: 80,
            rows: 24,
          });
          expect(answer).toEqual({ ok: false, error });
          expect(isClaudeTerminalLaunchRejectedResponse(answer)).toBe(true);
          expect(fixture.saveSession).toHaveBeenCalledTimes(saved);
          expect(fixture.daemonStart).not.toHaveBeenCalled();
          expect(chatDriver('full')).toBe('other-computer');
        });
      },
      30_000,
    );

    it("refuses a Bot whose folder is a link before anything is saved, and leaves the chat's driver as it was", async () => {
      await withBotLaunch(async (fixture) => {
        const { registerTerminalHandlers } = await import('../../ipc/terminal');
        const { chatDriver, noteChatDriver } =
          await import('../../remote-control/host/chat-drivers');
        const { assertClaudeTerminalCanOpen } =
          await import('../claude-terminal-open-check');
        const paths = await import('../../lib/paths');
        registerTerminalHandlers(() => null);
        const launch = fixture.ipc.get('claude-terminal:launch');
        if (!launch) throw new Error('Main has no launch handler.');
        for (const projectId of [fixture.target.projectId, BOT_PROJECT_ID]) {
          const chat = { ...fixture.target, projectId, chatId: 'linked' };
          const home = paths.getBotHomeDirForProjectId(projectId);
          const moved = `${home}-moved`;
          mkdirSync(home, { recursive: true });
          renameSync(home, moved);
          symlinkSync(moved, home, 'junction');
          try {
            noteChatDriver('linked', 'other-computer');
            const answer = await launch(undefined, {
              ...chat,
              cols: 80,
              rows: 24,
            });
            expect(answer).toEqual({ ok: false, error: BOT_FOLDER });
            expect(chatDriver('linked')).toBe('other-computer');
            await expect(
              assertClaudeTerminalCanOpen(chat),
            ).rejects.toMatchObject(BOT_FOLDER);
          } finally {
            rmSync(home, { recursive: true, force: true });
            renameSync(moved, home);
          }
        }
        for (const effect of [
          fixture.saveSession,
          fixture.settle,
          fixture.register,
          fixture.daemonStart,
          fixture.localStart,
        ])
          expect(effect).not.toHaveBeenCalled();
      });
    }, 30_000);

    it("tells a Bot before its message is stored that the chat's terminal can't open, and not once it is open", async () => {
      await withBotLaunch(
        async ({
          launch,
          cleanup,
          target,
          daemonCount,
          health,
          reach,
          stage,
        }) => {
          const { assertClaudeTerminalCanOpen } =
            await import('../claude-terminal-open-check');
          const chat = { ...target, chatId: 'asked' };
          await expect(
            assertClaudeTerminalCanOpen(chat),
          ).resolves.toBeUndefined();
          daemonCount.mockReturnValue(48);
          await expect(assertClaudeTerminalCanOpen(chat)).rejects.toMatchObject(
            LIMIT,
          );
          await registerCowork();
          await expect(
            assertClaudeTerminalCanOpen({ ...COWORK_HOME, chatId: 'asked' }),
          ).rejects.toMatchObject(LIMIT);
          health.latched = true;
          await expect(assertClaudeTerminalCanOpen(chat)).rejects.toMatchObject(
            LIMIT,
          );
          reach.mockRejectedValueOnce(new Error('offline'));
          await expect(assertClaudeTerminalCanOpen(chat)).rejects.toMatchObject(
            { code: 'cannot_start' },
          );
          health.latched = false;
          daemonCount.mockReturnValue(47);
          const staging = Promise.withResolvers<void>();
          const resume = Promise.withResolvers<void>();
          stage.mockImplementationOnce(() => {
            staging.resolve();
            return resume.promise;
          });
          const opening = launch('asked');
          await Promise.race([staging.promise, opening]);
          try {
            await expect(
              assertClaudeTerminalCanOpen({ ...chat, chatId: 'other' }),
            ).rejects.toMatchObject(LIMIT);
            await expect(
              assertClaudeTerminalCanOpen(chat),
            ).resolves.toBeUndefined();
          } finally {
            resume.resolve();
          }
          await opening;
          daemonCount.mockReturnValue(48);
          await expect(
            assertClaudeTerminalCanOpen(chat),
          ).resolves.toBeUndefined();
          await cleanup('asked');
        },
      );
    }, 30_000);

    it("places a Bot's launch from Remote Control in core-daemon, with its first prompt still another computer's", async () => {
      await withBotLaunch(
        async ({
          launch,
          cleanup,
          target,
          routes,
          observe,
          prepare,
          stage,
          daemonStart,
          localStart,
          redeem,
          close,
          unregister,
        }) => {
          const memory = await import('../../bots/memory-session');
          const chatId = 'from-remote';
          const turn = { ...target, chatId, botId: 'app_advisor' as const };
          const { terminalId, sessionKey } = await launch(chatId, false, 'go');
          expect(terminalId).toBe('daemon-pty');
          expect(stage.mock.calls).toEqual([[chatId, true]]);
          expect(daemonStart.mock.calls[0]?.[0]).toMatchObject({
            cwdRootId: 'bot-home',
            managed: { chatId },
          });
          expect(redeem.mock.calls).toEqual([[sessionKey]]);
          const route = routes.get(sessionKey);
          if (!route) throw new Error('Missing hook route');
          const sent: unknown[] = [];
          observe.mockImplementation((params: unknown) => {
            sent.push(params);
          });
          await route.hookHandler({
            hookEventName: 'UserPromptSubmit',
            hookPayload: { prompt: 'go' },
          });
          expect(observe).toHaveBeenLastCalledWith(
            expect.objectContaining({ sessionKey, origin: 'remote' }),
          );
          expect(sent).toHaveLength(1);
          expect(sent[0]).not.toHaveProperty('botMemoryContext');
          expect(memory.isLocalPersonBotMemoryTurn(turn)).toBe(false);
          expect(prepare).not.toHaveBeenCalled();
          await cleanup(chatId);

          for (const failed of ['create-refused', 'reply-lost']) {
            daemonStart.mockRejectedValueOnce(new Error(failed));
            await expect(launch(failed, false, 'go')).rejects.toThrow(failed);
          }
          expect(daemonStart).toHaveBeenCalledTimes(3);
          expect(localStart).not.toHaveBeenCalled();
          expect(close.mock.calls).toEqual(redeem.mock.calls);
          expect(unregister).toHaveBeenCalledTimes(3);
        },
      );
    }, 30_000);

    it('gives a regular chat slot 48 while the mirrored Bot is still attaching', async () => {
      await withBotLaunch(
        async ({
          launch,
          cleanup,
          daemonCount,
          daemonStart,
          selectManagedTarget,
          localStart,
        }) => {
          const { RemoteTerminals } =
            await import('@canopy/core-runtime/node/terminal');
          const { spawnDaemonOwnedClaudeTerminal } =
            await import('../../services/terminal-service');
          const { reserveDaemonTerminalSlot } =
            await import('../daemon-terminal-capacity');
          const attaching = Promise.withResolvers<void>();
          const resume = Promise.withResolvers<void>();
          let created = 0;
          const terminals = new RemoteTerminals({
            transport: {
              create: (params): Promise<WorkerTerminalCreateResult> =>
                Promise.resolve({
                  terminalId: 'pty-' + ++created,
                  scope: params.scope,
                  state: 'running' as const,
                  cwdRootId: params.cwdRootId ?? 'root',
                  cwdRelativePath: params.cwdRelativePath,
                  cols: params.cols,
                  rows: params.rows,
                  exitCode: null,
                  signal: null,
                  outputOffset: 0,
                  profileId: null,
                  initialCommand: null,
                }),
              attach: async ({ terminalId }): Promise<{ close(): void }> => {
                if (terminalId === 'pty-1') {
                  attaching.resolve();
                  await resume.promise;
                }
                return { close: jest.fn() };
              },
              restore: jest.fn(),
              release: jest.fn(),
              write: jest.fn(),
              resize: jest.fn(),
              kill: jest.fn(),
            },
            persistence: {
              registerLiveSession: jest.fn(),
              appendTerminalOutput: jest.fn(),
              markTerminalExited: jest.fn(),
              getPersistedTerminalEntry: jest.fn(),
            },
            resources: { register: jest.fn() },
            emit: jest.fn(),
            log: jest.fn(),
            createIdempotencyKey: (): string => 'create-' + created,
          });
          daemonCount.mockImplementation(() => 46 + terminals.count());
          daemonStart.mockImplementation((request) =>
            terminals.create(request),
          );
          const bot = launch('bot');
          await Promise.race([attaching.promise, bot]);
          try {
            expect(daemonCount()).toBe(47);
            selectManagedTarget.mockResolvedValueOnce({
              scope: { workspaceId: 'p1', worktreeId: 'w1' },
              cwdRootId: 'root',
              rootPath: process.cwd(),
            });
            const chat = await spawnDaemonOwnedClaudeTerminal(
              {
                projectId: 'p1',
                worktreeId: 'w1',
                cwd: process.cwd(),
                cols: 80,
                rows: 24,
                managedCommand: {
                  kind: 'claude-code',
                  title: 'Chat',
                  executable: join(process.cwd(), 'bundled-cli'),
                  args: [],
                  chatId: 'regular',
                },
              },
              {},
            );
            expect(chat.id).toBe('pty-2');
            expect(daemonCount()).toBe(48);
            expect(localStart).not.toHaveBeenCalled();
          } finally {
            resume.resolve();
            await bot;
            await cleanup('bot');
          }
          expect(reserveDaemonTerminalSlot('reserved')).toBeNull();
        },
      );
    }, 30_000);

    it('refuses the first launch in an outage nothing recorded yet, before anything is saved', async () => {
      await withBotLaunch(async (fixture) => {
        fixture.reach.mockRejectedValueOnce(new Error('offline'));
        fixture.saveSession.mockRejectedValue(new Error('offline'));
        expect(fixture.health.latched).toBe(false);
        await expect(fixture.launch('first')).rejects.toMatchObject({
          code: 'cannot_start',
          message: "The background service isn't running. Try again.",
        });
        for (const effect of [
          fixture.saveSession,
          fixture.settle,
          fixture.register,
          fixture.daemonStart,
          fixture.localStart,
        ])
          expect(effect).not.toHaveBeenCalled();
      });
    }, 30_000);

    it("refuses a launch in an attached folder that was moved, and still tells a message's sender by the error's type", async () => {
      await withBotLaunch(async (fixture) => {
        const { STANDALONE_CHAT_PROJECT_ID } =
          await import('@canopy/protocol/chat-targets');
        const { registerWorkspaceTypes, registerWorkspaceExternalPaths } =
          await import('../../lib/workspace-registry');
        const { assertClaudeTerminalCanOpen } =
          await import('../claude-terminal-open-check');
        const moved = join(process.cwd(), 'moved-folder');
        registerWorkspaceTypes(new Map([['cowork-1', 'cowork']]));
        registerWorkspaceExternalPaths(new Map([['cowork-1', moved]]));
        for (const place of [
          COWORK_HOME,
          { projectId: STANDALONE_CHAT_PROJECT_ID, worktreeId: 'cowork-1' },
        ]) {
          await expect(
            fixture.launch('moved', false, undefined, place),
          ).rejects.toMatchObject({
            code: 'cannot_start',
            message: 'Couldn\'t find the "moved-folder" folder.',
          });
          await expect(
            assertClaudeTerminalCanOpen({ ...place, chatId: 'moved' }),
          ).rejects.toMatchObject({
            name: 'CoworkFolderMissingError',
            workspaceId: 'cowork-1',
            folderName: 'moved-folder',
          });
        }
        expect(fixture.saveSession).not.toHaveBeenCalled();
        expect(fixture.daemonStart).not.toHaveBeenCalled();
      });
    }, 30_000);

    it("refuses a launch while core-daemon can't be reached before anything is saved, and starts it there once it can", async () => {
      await withBotLaunch(async (fixture) => {
        const { launch, cleanup, health, reach, service, target } = fixture;
        health.latched = true;
        reach.mockRejectedValueOnce(new Error('offline'));
        await expect(launch('outage')).rejects.toMatchObject({
          code: 'cannot_start',
          message: "The background service isn't running. Try again.",
        });
        for (const effect of [
          fixture.saveSession,
          fixture.register,
          fixture.stage,
          fixture.redeem,
          fixture.daemonStart,
          fixture.localStart,
        ])
          expect(effect).not.toHaveBeenCalled();
        expect(
          service.getState(target.projectId, target.worktreeId, 'outage'),
        ).toBeUndefined();

        await expect(launch('outage')).resolves.toMatchObject({
          terminalId: 'daemon-pty',
        });
        expect(fixture.stage.mock.calls).toEqual([['outage', true]]);
        expect(fixture.localStart).not.toHaveBeenCalled();
        await cleanup('outage');
      });
    }, 30_000);

    it("refuses a code project's home chat before anything is saved", async () => {
      await withBotLaunch(async (fixture) => {
        const { registerWorkspaceTypes } =
          await import('../../lib/workspace-registry');
        registerWorkspaceTypes(new Map([['code-1', 'single-repo']]));
        await expect(
          fixture.service.launch(
            {
              projectId: 'code-1',
              worktreeId: 'home',
              chatId: 'not-cowork',
              cols: 80,
              rows: 24,
            },
            { initialPromptOrigin: 'local' },
          ),
        ).rejects.toMatchObject({
          code: 'cannot_start',
          message:
            "This chat's terminal can't open because its Cowork project wasn't found.",
        });
        for (const effect of [
          fixture.saveSession,
          fixture.register,
          fixture.stage,
          fixture.daemonStart,
          fixture.localStart,
        ])
          expect(effect).not.toHaveBeenCalled();
      });
    }, 30_000);

    it("refuses a chat whose project isn't found, or that can't have a terminal, before anything is saved", async () => {
      await withBotLaunch(async (fixture) => {
        const {
          CODE_REVIEW_CHAT_PROJECT_ID,
          PIPELINE_EDITOR_PROJECT_ID,
          STANDALONE_CHAT_PROJECT_ID,
        } = await import('@canopy/protocol/chat-targets');
        const { RETIRED_CODE_REVIEW_CHAT_MESSAGE } =
          await import('@canopy/protocol/retired-chat-scopes');
        for (const [projectId, refusal] of [
          [
            CODE_REVIEW_CHAT_PROJECT_ID,
            {
              name: 'RetiredChatScopeError',
              message: RETIRED_CODE_REVIEW_CHAT_MESSAGE,
            },
          ],
          [
            STANDALONE_CHAT_PROJECT_ID,
            {
              code: 'cannot_start',
              message:
                "This chat's terminal can't open because its Cowork project wasn't found.",
            },
          ],
          [
            PIPELINE_EDITOR_PROJECT_ID,
            {
              code: 'cannot_start',
              message: "This chat can't open a terminal.",
            },
          ],
        ] as const)
          await expect(
            fixture.launch('unknown', false, undefined, {
              projectId,
              worktreeId: 'gone',
            }),
          ).rejects.toMatchObject(refusal);
        for (const effect of [
          fixture.saveSession,
          fixture.settle,
          fixture.register,
          fixture.daemonStart,
          fixture.localStart,
        ])
          expect(effect).not.toHaveBeenCalled();
      });
    }, 30_000);

    it("ends core-daemon's session when the reply to its open is lost", async () => {
      await withBotLaunch(
        async ({ launch, redeem, close, daemonStart, localStart }) => {
          redeem.mockImplementationOnce(() => {
            throw new Error('Lost open reply');
          });
          await expect(launch('lost-open')).rejects.toThrow('Lost open reply');
          expect(close).toHaveBeenCalledTimes(1);
          expect(close.mock.calls).toEqual(redeem.mock.calls);
          expect(daemonStart).not.toHaveBeenCalled();
          expect(localStart).not.toHaveBeenCalled();
        },
      );
    }, 30_000);

    it('loads the workspace of a standalone or Cowork home chat main has not loaded, with its attached folder', async () => {
      await jest.isolateModulesAsync(async () => {
        const attached = process.cwd();
        const load = jest.fn();
        const health = '../../canopy-runtime/electron-daemon-health';
        const sidebar = '../../lib/sidebar-items';
        const route = '../daemon-terminal-route';
        const folder = jest.fn().mockResolvedValue('named');
        jest.doMock(health, () => ({
          ...jest.requireActual<object>(health),
          getElectronDaemonHealth: (): { isLatched: () => boolean } => ({
            isLatched: (): boolean => false,
          }),
        }));
        jest.doMock(
          sidebar,
          overriding(sidebar, { readAllSidebarItemsSnapshot: load }),
        );
        jest.doMock(route, () => ({
          ...jest.requireActual<object>(route),
          checkDaemonLaunchFolder: folder,
        }));
        try {
          const registry = await import('../../lib/workspace-registry');
          const { resolveWorktreeCwd, resolveWorktreeTargetIds } =
            await import('../../lib/resolve-worktree');
          const { STANDALONE_CHAT_PROJECT_ID } =
            await import('@canopy/protocol/chat-targets');
          const { assertDaemonCanStartClaudeTerminal: check } =
            await import('../daemon-claude-terminal-bot-target');
          const registers = (folder?: string): void => {
            load.mockImplementation(() => {
              registry.registerWorkspaceTypes(
                new Map([
                  ['cowork-1', 'cowork'],
                  ['code-1', 'single-repo'],
                ]),
              );
              if (folder !== undefined)
                registry.registerWorkspaceExternalPaths(
                  new Map([['cowork-1', folder]]),
                );
              return Promise.resolve({ indexAuthority: 'ok' });
            });
          };
          const home = { projectId: 'cowork-1', worktreeId: 'home' };
          const chats = [
            { projectId: STANDALONE_CHAT_PROJECT_ID, worktreeId: 'cowork-1' },
            home,
          ];
          registers(attached);
          for (const { projectId, worktreeId } of chats)
            for (const indexed of [false, true]) {
              registry.resetWorkspaceRegistry();
              if (indexed)
                registry.registerWorkspaceTypes(
                  new Map([['cowork-1', 'cowork']]),
                );
              load.mockClear();
              await check({ projectId, worktreeId });
              expect(resolveWorktreeCwd(projectId, worktreeId)).toBe(attached);
              expect(resolveWorktreeTargetIds(projectId, worktreeId)).toEqual(
                home,
              );
              expect(folder).toHaveBeenLastCalledWith(
                { projectId, worktreeId },
                attached,
              );
              await check({ projectId, worktreeId });
              expect(load).toHaveBeenCalledTimes(1);
            }

          for (const projectId of ['code-1', 'gone'])
            await expect(
              check({ projectId, worktreeId: 'home' }),
            ).rejects.toMatchObject({ code: 'cannot_start' });

          for (const [folder, message] of [
            [undefined, "records couldn't be read"],
            [join(attached, 'missing-folder'), 'missing-folder'],
          ] as const) {
            registers(folder);
            for (const chat of chats) {
              registry.resetWorkspaceRegistry();
              await expect(check(chat)).rejects.toThrow(message);
            }
          }
          for (const failed of [
            (): Promise<object> => Promise.reject(new Error('EACCES')),
            (): Promise<object> =>
              Promise.resolve({ indexAuthority: 'unreadable' }),
          ]) {
            load.mockImplementation(failed);
            registry.resetWorkspaceRegistry();
            await expect(check(home)).rejects.toThrow(
              "records couldn't be read, so its terminal can't open. Nothing was saved or deleted.",
            );
          }
        } finally {
          for (const path of [health, sidebar, route]) forgetDoMock(path);
        }
      });
    }, 60_000);

    it("reserves a Cowork home chat a daemon slot, and refuses a folder core-daemon doesn't name", async () => {
      await withBotLaunch(
        async ({ daemonStart, selectManagedTarget, localStart }) => {
          const { daemonTakesClaudeTerminalLaunch } =
            await import('../daemon-claude-terminal-bot-target');
          const { spawnDaemonOwnedClaudeTerminal } =
            await import('../../services/terminal-service');
          const { registerWorkspaceTypes } =
            await import('../../lib/workspace-registry');
          registerWorkspaceTypes(new Map([['cowork-1', 'cowork']]));
          const chat = { projectId: 'cowork-1', worktreeId: 'home' };
          const cwd = process.cwd();
          const target = {
            scope: { workspaceId: 'cowork-1', worktreeId: 'home' },
            cwdRootId: 'workspace',
            rootPath: cwd,
          };
          const take = (): ReturnType<typeof daemonTakesClaudeTerminalLaunch> =>
            daemonTakesClaudeTerminalLaunch(chat, cwd);

          await expect(take()).rejects.toThrow(
            "folder doesn't match its saved settings",
          );

          selectManagedTarget.mockResolvedValue(target);
          const placement = await take();
          if (!placement.reservation) throw new Error('Missing reservation');
          await expect(take()).rejects.toMatchObject(LIMIT);

          const start = (
            held: typeof placement,
          ): ReturnType<typeof spawnDaemonOwnedClaudeTerminal> =>
            spawnDaemonOwnedClaudeTerminal(
              {
                ...chat,
                cwd,
                cols: 80,
                rows: 24,
                managedCommand: {
                  kind: 'claude-code',
                  title: 'Chat',
                  executable: join(cwd, 'bundled-cli'),
                  args: [],
                  chatId: 'home-chat',
                },
              },
              held,
            );
          selectManagedTarget.mockResolvedValueOnce(null);
          await expect(start(placement)).rejects.toThrow("can't place it");
          expect(daemonStart).not.toHaveBeenCalled();
          await expect(start(placement)).resolves.toEqual({ id: 'daemon-pty' });
          expect(daemonStart.mock.calls[0]?.[0]).toMatchObject({
            scope: target.scope,
            cwdRootId: 'workspace',
          });

          const again = await take();
          if (!again.reservation) throw new Error('Slot was not freed');
          daemonStart.mockRejectedValueOnce(new Error('Lost create reply'));
          await expect(start(again)).rejects.toThrow('Lost create reply');
          const last = await take();
          expect(last.reservation).toBeDefined();
          last.reservation?.release();
          expect(localStart).not.toHaveBeenCalled();
        },
      );
    }, 30_000);

    it("places a Bot's terminal only in its own home, also while an outage is still recorded", async () => {
      await jest.isolateModulesAsync(async () => {
        const health = { latched: false };
        jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
          getElectronDaemonHealth: (): { isLatched: () => boolean } => ({
            isLatched: (): boolean => health.latched,
          }),
        }));
        const paths = await import('../../lib/paths');
        const { APP_ADVISOR_PROJECT_ID } =
          await import('@canopy/protocol/chat-targets');
        const {
          daemonTakesClaudeTerminalLaunch,
          selectDaemonBotClaudeTerminalTarget,
        } = await import('../daemon-claude-terminal-bot-target');
        mkdirSync(paths.getDataDir(), { recursive: true });
        const dataDir = realpathSync(paths.getDataDir());
        const made: string[] = [];
        try {
          for (const projectId of [APP_ADVISOR_PROJECT_ID, BOT_PROJECT_ID]) {
            const home = paths.getBotHomeDirForProjectId(projectId);
            mkdirSync(home, { recursive: true });
            made.push(home);
            const bot = { projectId, worktreeId: 'entry-1' };
            await expect(
              selectDaemonBotClaudeTerminalTarget({ ...bot, cwd: home }),
            ).resolves.toEqual({
              scope: { workspaceId: projectId, worktreeId: 'entry-1' },
              cwdRootId: 'bot-home',
              rootPath: home,
            });
            const placement = await daemonTakesClaudeTerminalLaunch(bot, home);
            if (!placement.reservation)
              throw new Error('Missing Bot reservation');
            expect(placement.reservation.target?.rootPath).toBe(home);
            placement.reservation.release();
            await expect(
              daemonTakesClaudeTerminalLaunch(bot, dataDir),
            ).rejects.toMatchObject(BOT_FOLDER);
            health.latched = true;
            const recorded = await daemonTakesClaudeTerminalLaunch(bot, home);
            expect(recorded.reservation?.target?.rootPath).toBe(home);
            recorded.reservation?.release();
            health.latched = false;
            if (process.platform !== 'win32') {
              const real = join(dataDir, `moved-home-${projectId}`);
              renameSync(home, real);
              made.push(real);
              symlinkSync(real, home);
              await expect(
                daemonTakesClaudeTerminalLaunch(bot, home),
              ).rejects.toMatchObject(BOT_FOLDER);
            }
          }
          const other = await daemonTakesClaudeTerminalLaunch(
            { projectId: 'proj-1', worktreeId: 'wt-1' },
            dataDir,
          );
          expect(other.reservation).toBeDefined();
          expect(other.reservation).not.toHaveProperty('target');
          other.reservation?.release();
        } finally {
          for (const path of made)
            rmSync(path, { recursive: true, force: true });
          jest.dontMock('../../canopy-runtime/electron-daemon-health');
        }
      });
    }, 30_000);
  });
}
