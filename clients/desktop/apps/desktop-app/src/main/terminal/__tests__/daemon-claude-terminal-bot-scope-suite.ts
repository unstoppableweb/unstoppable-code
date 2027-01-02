import { standIn } from '@canopy/core-runtime/platform/testing';
import type { RemoteTerminalCreate } from '@canopy/core-runtime/node/terminal';
import type { ClaudeTerminalHookCallbackBody } from '@canopy/desktop-shared/lib/desktop-integration-transport';
import {
  createDefaultApprovalDefaults,
  type ApprovalMode,
} from '@canopy/protocol/approval-policy';
import type {
  CoreClaudeTerminalEvent,
  CoreClaudeTerminalState,
  WorkerTerminalCreateResult,
} from '@canopy/protocol/canopy-core';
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
import type * as BotMemorySession from '../../bots/memory-session';
import type * as ResolveWorktree from '../../lib/resolve-worktree';
import type {
  DefaultClaudeTerminalSessionService,
  HookStateUpdate,
} from '../../integration/claude-terminal-session-service';
import { overriding } from './daemon-claude-terminal-chat-route-suite';
import { forgetDoMock } from './forget-do-mock';

const BOT_PROJECT_ID = 'bot--01hzk3m5n7p9q1r3s5t7v9w1x3';
const ENTRY = 'entry-1';
const PROJECT = { projectId: 'p1', worktreeId: 'w1' };
const COWORK = { projectId: 'cowork-1', worktreeId: 'home' };
const LIMIT = {
  code: 'terminal_limit',
  message: 'Close a terminal and try again',
};
const cannotStart = (message: string): { code: string; message: string } => ({
  code: 'cannot_start',
  message,
});
const NOT_RUNNING = cannotStart(
  "The background service isn't running. Try again.",
);
const BOT_FOLDER = cannotStart(
  "This Bot's terminal can't start because its folder isn't the Bot's own, is a link or couldn't be checked.",
);
const UNREADABLE = cannotStart(
  "This project's records couldn't be read, so its terminal can't open. Nothing was saved or deleted.",
);
const OTHER_FOLDER = cannotStart(
  "This project's folder doesn't match its saved settings, so its terminal can't open. Reload the project and try again.",
);
const NO_PROJECT = cannotStart(
  "This chat's terminal can't open because its Cowork project wasn't found.",
);

interface World {
  running: number;
  latched: boolean;
  offline: boolean;
  open: object[];
  placeable: boolean;
  index: 'ok' | 'unreadable';
  attached: string | undefined;
  folder: 'named' | 'unreadable' | 'missing' | 'other' | 'connection lost';
}
const HEALTHY: World = {
  running: 0,
  latched: false,
  offline: false,
  open: [],
  placeable: true,
  index: 'ok',
  attached: process.cwd(),
  folder: 'named',
};
interface Place {
  projectId: string;
  worktreeId: string;
}

interface HookedTerminal {
  sessionKey: string;
  authToken: string;
  hookHandler(body: ClaudeTerminalHookCallbackBody): Promise<unknown>;
}

export function registerDaemonClaudeTerminalBotScopeGolden(): void {
  describe('Claude Code in a terminal of a Bot', () => {
    const executable = join(process.cwd(), 'bundled-cli');
    const terminals = new Map<string, HookedTerminal>();
    const states = new Map<string, CoreClaudeTerminalState>();
    const forwarded = jest.fn<unknown, [HookStateUpdate]>();
    const prepareMemory = jest.fn();
    const configure = jest.fn<Promise<void>, [string, boolean]>();
    const prompted = jest.fn<void, [string | undefined]>();
    const startThere = jest.fn<
      Promise<{ id: string }>,
      [RemoteTerminalCreate]
    >();
    const startHere = jest.fn();
    const redeemed = jest.fn<void, [string]>();
    const closed = jest.fn<void, [string]>();
    const killed = jest.fn();
    const saved = jest.fn<Promise<object>, []>();
    const checkFolder = jest.fn<void, [Place, string]>();
    const windowCalls = new Map<
      string,
      (event: unknown, request: object) => Promise<unknown>
    >();
    let world: World;
    let mocked: string[] = [];
    let bot: Place;
    let memory: typeof BotMemorySession;
    let service: DefaultClaudeTerminalSessionService;

    const mock = (path: string, values: object): void => {
      mocked.push(path);
      jest.doMock(path, () => ({
        ...jest.requireActual<object>(path),
        ...values,
      }));
    };
    const readProjects = async (): Promise<object> => {
      const registry = await import('../../lib/workspace-registry');
      if (world.index === 'ok') {
        registry.registerWorkspaceTypes(
          new Map([
            [COWORK.projectId, 'cowork'],
            ['code-1', 'single-repo'],
          ]),
        );
        if (world.attached !== undefined)
          registry.registerWorkspaceExternalPaths(
            new Map([[COWORK.projectId, world.attached]]),
          );
      }
      return { indexAuthority: world.index };
    };
    const start = async (savesDefault = false): Promise<void> => {
      for (const path of mocked) forgetDoMock(path);
      jest.resetModules();
      jest.dontMock('../../integration/claude-terminal-session-service');
      terminals.clear();
      states.clear();
      mocked = [];
      forwarded.mockReset();
      prepareMemory
        .mockReset()
        .mockResolvedValue({ renderedBlock: 'Local memory' });
      configure.mockReset().mockResolvedValue(undefined);
      prompted.mockReset();
      startThere.mockReset().mockResolvedValue({ id: 'there' });
      startHere.mockReset().mockReturnValue({ id: 'here' });
      redeemed.mockReset();
      closed.mockReset();
      killed.mockReset();
      saved.mockReset().mockResolvedValue({
        status: 'prepared',
        tab: { sessionApprovalRules: [], planMode: false },
        sdkSessionId: 'sdk',
        state: { startedAt: 1 },
        interfaceMode: 'claude-code',
      });
      checkFolder.mockReset();
      world = { ...HEALTHY };

      mock('../../canopy-runtime/electron-daemon-health', {
        getElectronDaemonHealth: () => ({
          isLatched: (): boolean => world.latched,
          noteSettingsHeld: jest.fn(),
          setConsumerEnabled: jest.fn(),
        }),
      });
      mock('../worker-terminal', {
        workerTerminal: {
          daemonTerminals: {
            count: (): number => world.running,
            list: () => world.open,
            create: startThere,
          },
          setEventSink: jest.fn(),
          create: startHere,
          get: () => ({}),
          hasOutput: () => false,
          kill: killed,
        },
        desktopManagedTerminalEnvironmentFor: () => ({}),
      });
      mock('../../integration/desktop-integration-server', {
        getDesktopIntegrationServer: () => ({
          ensureStarted: jest.fn(),
          registerCanopyWorktreeSessionRoute: (
            terminal: HookedTerminal,
          ): Map<string, HookedTerminal> =>
            terminals.set(terminal.sessionKey, terminal),
          unregisterCanopyWorktreeSessionRoute: (key: string): boolean =>
            terminals.delete(key),
          unregisterMcpProxyRoutesForSession: jest.fn(),
        }),
      });
      mock('../../canopy-runtime/electron-daemon-runtime-client', {
        getDaemonDomainRoute: () => null,
      });
      mock('../daemon-terminal-route', {
        sweepOrphanedDaemonManagedTerminals: jest.fn(),
        noteDaemonTerminalServed: jest.fn(),
        selectDaemonManagedTerminalTarget: (
          place: Place,
        ): Promise<object | null> => {
          const ids = resolveWorktreeTargetIds(
            place.projectId,
            place.worktreeId,
          );
          return Promise.resolve(
            world.placeable && ids
              ? {
                  scope: {
                    workspaceId: ids.projectId,
                    worktreeId: ids.worktreeId,
                  },
                  cwdRootId: 'workspace',
                  rootPath: process.cwd(),
                }
              : null,
          );
        },
        daemonTerminalSession: () =>
          world.offline
            ? Promise.reject(new Error('offline'))
            : Promise.resolve({}),
        checkDaemonLaunchFolder: (place: Place, cwd: string) => {
          checkFolder(place, cwd);
          return world.folder === 'connection lost'
            ? Promise.reject(new Error(world.folder))
            : Promise.resolve(world.folder);
        },
      });
      mock('../../pipelines/config-paths', {
        getBundledClaudeBinaryPath: () => executable,
      });
      mock('../../lib/worktree-git-setup', {
        waitForWorktreeGitSetup: () => undefined,
      });
      mock('../../lib/claude-tui-chats', {
        isClaudeTuiChatsEnabled: () => true,
      });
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
        orchestratorPrompts: () => ({ APP_ADVISOR_SYSTEM_PROMPT: 'Prompt' }),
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
      mock('../../lib/preferences-store', {
        readLocalMemoryEnabledPreference: () => Promise.resolve(true),
        ...(savesDefault && {
          peekPreferencesLoadError: (): null => null,
          readPreferencesFileDetailed: (): Promise<object> =>
            Promise.resolve({ authority: 'stored', preferences }),
          updatePreferencesFile: (
            update: (previous: typeof preferences) => typeof preferences,
          ): Promise<typeof preferences> => {
            preferences = update(preferences);
            return Promise.resolve(preferences);
          },
        }),
      });
      if (savesDefault)
        mock('../../lib/preferences-broadcast', {
          broadcastPreferencesSynced: jest.fn(),
        });
      mock('../../memory/local/prepare', {
        prepareBotMemoryContext: prepareMemory,
      });
      mock('../../approvals/approval-rule-sources', {
        protectedApprovalFileWritePaths: () => Promise.resolve([]),
        protectedApprovalWriteOnlyPaths: () => Promise.resolve([]),
        ...(!savesDefault && {
          readApprovalPreferencesForSurface: (): Promise<object> =>
            Promise.resolve({ preferences: null, defaults: {} }),
          resolveApprovalMode: (): ApprovalMode => 'ask',
        }),
      });
      mock('../../lib/approvals-persistence', {
        readWorkspaceApprovals: () =>
          Promise.resolve({ version: 1, rules: [] }),
      });
      mock('../../lib/workspace-approvals-manifest', {
        readWorkspaceApprovalsManifest: () =>
          Promise.resolve({ status: 'missing', rules: [] }),
      });
      mock('../../integration/claude-terminal-settings', {
        buildClaudeTerminalLaunchConfig: async (input: {
          chatId: string;
          authTokenByReference?: boolean;
          systemPromptAppend?: string;
        }) => {
          prompted(input.systemPromptAppend);
          await configure(input.chatId, input.authTokenByReference === true);
          return { executable, args: [], env: {} };
        },
      });
      mock('../daemon-claude-terminal-launch-route', {
        resolveClaudeTerminalLaunchRoute: () => (): string => 'daemon',
        prepareClaudeTerminalLaunchOnDaemon: saved,
        settleClaudeTerminalLaunchOnDaemon: () =>
          Promise.resolve({ applied: true, superseded: false }),
      });
      mock('../../ipc/register', {
        registerIpcHandler: (
          channel: string,
          handler: (event: unknown, request: object) => Promise<unknown>,
        ) => windowCalls.set(channel, handler),
      });
      const { resolveWorktreeCwd, resolveWorktreeTargetIds } =
        jest.requireActual<typeof ResolveWorktree>(
          '../../lib/resolve-worktree',
        );
      mock('../../lib/resolve-worktree', {
        resolveWorktreeCwd: (projectId: string, worktreeId: string) =>
          projectId === PROJECT.projectId
            ? process.cwd()
            : resolveWorktreeCwd(projectId, worktreeId),
      });
      mock('../../canopy-tools/ledger-tools-runtime', {
        mayExposeLedgerTools: () => false,
      });
      const sidebar = '../../lib/sidebar-items';
      mocked.push(sidebar);
      jest.doMock(
        sidebar,
        overriding(sidebar, { readAllSidebarItemsSnapshot: readProjects }),
      );
      const { projectClaudeTerminalState } =
        await import('@canopy/core-runtime');
      mock('../../canopy-runtime/daemon-claude-terminal-route', {
        transitionClaudeTerminal: (
          _scope: unknown,
          sessionKey: string,
          _seq: number,
          event: CoreClaudeTerminalEvent,
        ) => {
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
          return Promise.resolve(state);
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
          scope: { projectId: string; worktreeId: string; chatId: string };
          sessionKey: string;
          launchId: string;
        }) => {
          const { redeemClaudeTerminalLaunch } =
            await import('../daemon-claude-terminal-hook-route');
          const { scope, sessionKey, launchId } = params;
          expect(
            redeemClaudeTerminalLaunch({ ...scope, sessionKey, launchId }),
          ).toBe(terminals.get(sessionKey)?.authToken);
          redeemed(sessionKey);
        },
        closeDaemonClaudeTerminalSession: (_scope: unknown, key: string) => {
          closed(key);
          return Promise.resolve();
        },
      });
      const client = {
        instruction: async (
          name: string,
          params: HookStateUpdate,
        ): Promise<object> => {
          const reply = forwarded(params);
          return name === 'core.terminal.claude.session.update'
            ? { applied: (await reply) !== false }
            : { output: null };
        },
      };
      mock('../../canopy-runtime/electron-daemon-access', {
        getElectronDaemonFilesContext: () =>
          Promise.resolve({ authorityId: 'desktop' }),
        getElectronDaemonConnections: () => ({
          get: (): Promise<{ client: typeof client }> =>
            Promise.resolve({ client }),
        }),
      });

      const { APP_ADVISOR_PROJECT_ID } =
        await import('@canopy/protocol/chat-targets');
      const paths = await import('../../lib/paths');
      mkdirSync(paths.getAppAdvisorHomeDir(), { recursive: true });
      bot = { projectId: APP_ADVISOR_PROJECT_ID, worktreeId: ENTRY };
      memory = await import('../../bots/memory-session');
      const sessions =
        await import('../../integration/claude-terminal-session-service');
      const current = sessions.getClaudeTerminalSessionService();
      if (!(current instanceof sessions.DefaultClaudeTerminalSessionService))
        throw new Error('Expected the default terminal service');
      service = current;
    };
    beforeEach(() => start(), 30_000);
    afterEach(() => {
      for (const path of mocked) forgetDoMock(path);
      jest.resetModules();
    });

    const launch = (
      chatId: string,
      {
        place = bot,
        remotePrompt,
        reload,
      }: { place?: Place; remotePrompt?: string; reload?: boolean } = {},
    ): ReturnType<DefaultClaudeTerminalSessionService['launch']> =>
      service.launch(
        {
          ...place,
          chatId,
          cols: 80,
          rows: 24,
          ...(remotePrompt && { initialPrompt: remotePrompt }),
        },
        {
          initialPromptOrigin: remotePrompt ? 'remote' : 'local',
          ...(reload && {
            deferredToolsReloadContinuation: {
              text: 'continue',
              enabledResources: [],
            },
          }),
        },
      );
    const open = async (
      chatId: string,
      options?: Parameters<typeof launch>[1],
    ): Promise<HookedTerminal> => {
      const { sessionKey } = await launch(chatId, options);
      const terminal = terminals.get(sessionKey);
      if (!terminal) throw new Error('Missing hook route');
      return terminal;
    };
    const cleanup = (chatId: string, place = bot): Promise<void> =>
      service.cleanup({ ...place, chatId, reason: 'manual' });
    const submit = (
      terminal: HookedTerminal,
      prompt: unknown,
    ): Promise<unknown> =>
      terminal.hookHandler({
        hookEventName: 'UserPromptSubmit',
        hookPayload: { prompt },
      });
    const stop = (terminal: HookedTerminal): Promise<unknown> =>
      terminal.hookHandler({ hookEventName: 'Stop', hookPayload: {} });
    const type = (chatId: string, localPersonInput = true): void =>
      memory.recordBotTerminalInput({ ...bot, chatId, localPersonInput });
    const mayUseMemory = (chatId: string): boolean =>
      memory.isLocalPersonBotMemoryTurn({
        ...bot,
        chatId,
        botId: 'app_advisor',
      });

    describe('checks the default approval mode that is saved', () => {
      const tool = (terminal: HookedTerminal, id: string): Promise<unknown> =>
        terminal.hookHandler({
          hookEventName: 'PreToolUse',
          hookPayload: {
            tool_name: 'Bash',
            tool_input: { command: 'pwd' },
            tool_use_id: id,
          },
        });
      const answer = (permissionDecision: 'deny'): object => ({
        hookSpecificOutput: { permissionDecision },
      });
      const startSaving = async (): Promise<
        (mode: ApprovalMode) => Promise<void>
      > => {
        await start(true);
        const { registerPreferenceHandlers } =
          await import('../../ipc/preferences');
        registerPreferenceHandlers();
        const save = windowCalls.get('preferences:set-approval-default');
        if (!save) throw new Error('Missing approval default handler');
        return async (mode) => {
          await expect(
            save({ sender: { id: 123 } }, { surface: 'worktree', mode }),
          ).resolves.toMatchObject({ approvalDefaults: { worktree: mode } });
        };
      };

      it('and sends the service only the next prompt when it did not change', async () => {
        const save = await startSaving();
        for (const mode of ['ask', 'auto', 'full-access'] as const) {
          await save(mode);
          const terminal = await open('chat', { place: PROJECT });
          await tool(terminal, 'first');
          await stop(terminal);
          forwarded.mockClear();
          await submit(terminal, 'Next');
          expect({ mode, sent: forwarded.mock.calls }).toEqual({
            mode,
            sent: [
              [
                expect.objectContaining({
                  sessionKey: terminal.sessionKey,
                  hookEventName: 'UserPromptSubmit',
                }),
              ],
            ],
          });
          await cleanup('chat', PROJECT);
        }
      }, 30_000);

      it('and refuses every tool and closes the terminal when the service does not confirm a new one', async () => {
        const save = await startSaving();
        await save('auto');
        const terminal = await open('chat', { place: PROJECT });
        await save('ask');
        const asked = Promise.withResolvers<void>();
        const reply = Promise.withResolvers<boolean>();
        forwarded.mockImplementationOnce(() => {
          asked.resolve();
          return reply.promise;
        });
        const waiting = [tool(terminal, 'one'), tool(terminal, 'two')];
        await asked.promise;
        waiting.push(tool(terminal, 'three'));
        await new Promise((resolve) => setImmediate(resolve));
        reply.resolve(false);
        for (const result of await Promise.all(waiting))
          expect(result).toMatchObject(answer('deny'));
        expect(forwarded.mock.calls).toEqual([
          [
            expect.objectContaining({
              sessionKey: terminal.sessionKey,
              approvalMode: 'ask',
            }),
          ],
        ]);
        expect(closed).toHaveBeenCalledWith(terminal.sessionKey);
        await cleanup('chat', PROJECT);
      }, 30_000);

      it('on the next tool, and ends a terminal that has more', async () => {
        const save = await startSaving();
        const terminal = await open('chat', { place: PROJECT });
        await tool(terminal, 'first');
        expect(forwarded).toHaveBeenCalledWith(
          expect.objectContaining({ hookEventName: 'PreToolUse' }),
        );
        await save('ask');
        const { resolvePersistedApprovalMode } =
          await import('../../lib/approval-mode-resolution');
        await expect(
          resolvePersistedApprovalMode(PROJECT.projectId, PROJECT.worktreeId),
        ).resolves.toBe('ask');
        expect(await tool(terminal, 'second')).toMatchObject(answer('deny'));
        expect(killed).toHaveBeenCalled();
        expect(
          service.runsLiveTerminal(
            PROJECT.projectId,
            PROJECT.worktreeId,
            'chat',
          ),
        ).toBe(false);
      }, 30_000);

      it('but gives a running turn no more than it started with, and one with a limit never more than that', async () => {
        const save = await startSaving();
        const { callerBoundingApprovalMode } =
          await import('../../approvals/live-approval-modes');
        const full: unknown = expect.objectContaining({
          approvalMode: 'full-access',
        });
        for (const limited of [false, true]) {
          const running = (): ApprovalMode =>
            callerBoundingApprovalMode(
              PROJECT.projectId,
              PROJECT.worktreeId,
              'chat',
              'full-access',
            );
          await save('ask');
          const { sessionKey } = await service.launch(
            { ...PROJECT, chatId: 'chat', cols: 80, rows: 24 },
            {
              initialPromptOrigin: 'local',
              ...(limited && {
                hookPromptMessageId: 'message',
                approvalCeiling: (): Promise<ApprovalMode> =>
                  Promise.resolve('ask'),
              }),
            },
          );
          const terminal = terminals.get(sessionKey);
          if (!terminal) throw new Error('Missing hook route');
          forwarded.mockClear();
          await save('full-access');
          await tool(terminal, 'one');
          expect(forwarded).not.toHaveBeenCalledWith(full);
          expect(running()).toBe('ask');
          await submit(terminal, 'Check the folder');
          if (limited) expect(forwarded).not.toHaveBeenCalledWith(full);
          else expect(forwarded).toHaveBeenCalledWith(full);
          expect(running()).toBe(limited ? 'ask' : 'full-access');
          await cleanup('chat', PROJECT);
          expect(running()).toBe('full-access');
        }
      }, 30_000);
    });

    it('tells the Bot whether its memory is on, also when the saved settings are damaged', async () => {
      const { BOT_MEMORY_OFF_PROMPT, BOT_MEMORY_PROMPT } =
        await import('../../bots/memory-prompt');
      try {
        for (const [state, files, on] of SAVED_PREFERENCES) {
          await savePreferenceFiles(files);
          await launch('chat');
          const said = prompted.mock.lastCall?.[0];
          expect({
            state,
            on: said?.includes(BOT_MEMORY_PROMPT),
            off: said?.includes(BOT_MEMORY_OFF_PROMPT),
          }).toEqual({ state, on, off: !on });
          await cleanup('chat');
        }
      } finally {
        await savePreferenceFiles({});
      }
    }, 30_000);

    it('gets what the Bot remembers only for a prompt typed at this computer', async () => {
      const terminal = await open('chat');
      const given = async (prompt: unknown = 'go'): Promise<unknown> => {
        let context: unknown;
        forwarded.mockReset().mockImplementation((params) => {
          if (params.hookEventName === 'UserPromptSubmit')
            context = [
              mayUseMemory('chat'),
              Reflect.get(params, 'botMemoryContext'),
            ];
        });
        await submit(terminal, prompt);
        await stop(terminal);
        expect(mayUseMemory('chat')).toBe(false);
        return context;
      };
      type('chat');
      await expect(given()).resolves.toEqual([true, 'Local memory']);
      for (const local of [false, true]) {
        type('chat', local);
        await expect(given()).resolves.toEqual([false, undefined]);
      }
      for (const arrange of [
        (): unknown =>
          prepareMemory.mockResolvedValueOnce({
            renderedBlock: 'x'.repeat(65_537),
          }),
        (): unknown => prepareMemory.mockRejectedValueOnce(new Error('broken')),
      ]) {
        arrange();
        type('chat');
        await expect(given()).resolves.toEqual([true, undefined]);
      }
      type('chat');
      await expect(given('x'.repeat(2 * 1024 * 1024))).resolves.toBeUndefined();
      await cleanup('chat');

      forwarded.mockReset();
      prepareMemory.mockClear();
      await submit(await open('remote', { remotePrompt: 'go' }), 'go');
      expect(startThere).toHaveBeenCalledTimes(2);
      const [[sent]] = forwarded.mock.calls;
      expect(sent).toMatchObject({ origin: 'remote' });
      expect(sent).not.toHaveProperty('botMemoryContext');
      expect(mayUseMemory('remote')).toBe(false);
      expect(prepareMemory).not.toHaveBeenCalled();
      await cleanup('remote');
    }, 30_000);

    it('records remote origin before memory is ready and admits even an oversized prompt', async (): Promise<void> => {
      const { createClaudeTerminalHookForwarder } =
        await import('../daemon-claude-terminal-hook-route');
      const { isTerminalRemotePending, resetTerminalInputOriginForTests } =
        await import('../../remote-control/host/terminal-input-origin');
      type HookSession = NonNullable<
        Parameters<typeof createClaudeTerminalHookForwarder>[2]['session']
      >;
      type HookClient = Awaited<ReturnType<HookSession>>;
      const scope = {
        projectId: BOT_PROJECT_ID,
        worktreeId: ENTRY,
        chatId: 'held',
      };
      const steps: string[] = [];
      const held = Promise.withResolvers<string>();
      const forward = createClaudeTerminalHookForwarder(scope, 'session-1', {
        ownsTerminal: (): boolean => true,
        session: (): Promise<HookClient> =>
          Promise.resolve(
            standIn<HookClient>({
              instruction: (): Promise<never> => {
                steps.push('forwarded');
                return Promise.reject(new Error('delivery failed'));
              },
            }),
          ),
        takePromptOrigin: (): 'remote' => {
          steps.push('origin');
          return 'remote';
        },
        admitBotPrompt: (): Promise<string> => {
          steps.push('admitted');
          return held.promise;
        },
      });
      const send = (prompt: string): Promise<unknown> =>
        forward({ hookEventName: 'UserPromptSubmit', hookPayload: { prompt } });
      resetTerminalInputOriginForTests();
      try {
        const answer = send('go');
        expect(steps).toEqual(['admitted', 'origin']);
        expect(isTerminalRemotePending(scope)).toBe(true);
        held.resolve('Memory');
        await expect(answer).resolves.toBeUndefined();
        expect(steps).toEqual(['admitted', 'origin', 'forwarded']);
        steps.length = 0;
        await send('x'.repeat(2 * 1024 * 1024 + 1));
        expect(steps).toEqual(['admitted']);
      } finally {
        held.resolve('Memory');
        resetTerminalInputOriginForTests();
      }
    });

    it('gets it for the next prompt typed while the last turn is still being saved, but not for a remote one added to it', async () => {
      const chatId = 'chat';
      memory.recordBotChatTurnOrigin({
        ...bot,
        chatId,
        localPersonTurn: true,
      });
      const terminal = await open(chatId, { reload: true });
      const saving = Promise.withResolvers<void>();
      const presented: Promise<void>[] = [];
      const steps: string[] = [];
      Object.assign(service, {
        observeWatcherTerminal: jest.fn(),
        acceptWatcherInput: jest.fn(),
        observeTerminalPromptOrigin: jest.fn(),
        beginPlanTurn: jest.fn(),
        openAuditTurn: jest.fn(),
        openTurnDiffCapture: jest.fn(),
        recordDiagnostic: jest.fn(),
        separateNextPromptCalls: () => steps.push('parted'),
        syncTranscriptForHook: async () => {
          await saving.promise;
          return {
            importedMessages: [
              { role: 'assistant', blocks: [{ type: 'turn_timer' }] },
            ],
          };
        },
      });
      forwarded.mockImplementation((params) => {
        steps.push(params.hookEventName);
        presented.push(service.markHookState(params));
      });
      const turnState = (): string | undefined =>
        service.getState(bot.projectId, bot.worktreeId, chatId)?.turnState;
      try {
        type(chatId);
        await submit(terminal, 'continue');
        await Promise.all(presented);
        expect(mayUseMemory(chatId)).toBe(true);
        expect(prepareMemory).not.toHaveBeenCalled();
        await stop(terminal);
        expect(mayUseMemory(chatId)).toBe(false);
        steps.length = 0;
        await submit(terminal, 'next');
        expect(steps).toEqual(['parted', 'UserPromptSubmit']);
        expect(forwarded).toHaveBeenLastCalledWith(
          expect.objectContaining({ botMemoryContext: 'Local memory' }),
        );
        saving.resolve();
        await Promise.all(presented);
        expect(turnState()).toBe('running');
        expect(mayUseMemory(chatId)).toBe(true);
        type(chatId, false);
        await submit(terminal, 'steer');
        await Promise.all(presented);
        expect(mayUseMemory(chatId)).toBe(false);
        expect(prepareMemory.mock.calls).toEqual([
          [expect.objectContaining({ userText: 'next' })],
        ]);
      } finally {
        saving.resolve();
        await cleanup(chatId);
      }
    }, 30_000);

    it.each([false, true])(
      'does not spend what was typed into it on a prompt of the terminal it replaced (already being prepared: %s)',
      async (preparing) => {
        const chatId = 'chat';
        const reached = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<{ renderedBlock: string }>();
        const old = await open(chatId);
        let pending: Promise<unknown> | undefined;
        try {
          if (preparing) {
            prepareMemory.mockImplementationOnce(() => {
              reached.resolve();
              return resume.promise;
            });
            type(chatId);
            pending = submit(old, 'old');
            await Promise.race([reached.promise, pending]);
          }
          await cleanup(chatId);
          const replacement = await open(chatId);
          type(chatId);
          const { recordTerminalInput } =
            await import('../../remote-control/host/terminal-input-origin');
          recordTerminalInput({ ...bot, chatId }, false);
          resume.resolve({ renderedBlock: 'Old memory' });
          await (pending ?? submit(old, 'old'));
          await submit(replacement, 'next');
          expect(forwarded.mock.calls).toEqual([
            [
              expect.objectContaining({
                sessionKey: replacement.sessionKey,
                origin: 'local',
                botMemoryContext: 'Local memory',
              }),
            ],
          ]);
          await stop(old);
          expect(mayUseMemory(chatId)).toBe(true);
        } finally {
          resume.resolve({ renderedBlock: 'Old memory' });
          await pending;
          await cleanup(chatId);
        }
      },
      30_000,
    );

    it('counts a mirrored Bot once while a competing terminal takes the final slot', async (): Promise<void> => {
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
      Object.defineProperty(world, 'running', {
        get: (): number => 46 + terminals.count(),
      });
      startThere.mockImplementation((request): Promise<{ id: string }> =>
        terminals.create(request),
      );
      const opening = launch('bot');
      await Promise.race([attaching.promise, opening]);
      try {
        expect(world.running).toBe(47);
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
        expect(world.running).toBe(48);
        expect(startHere).not.toHaveBeenCalled();
      } finally {
        resume.resolve();
        await opening;
        await cleanup('bot');
      }
      expect(reserveDaemonTerminalSlot('reserved')).toBeNull();
    }, 30_000);

    it('takes the last free place once, tells the next one to close a terminal, and gives a failed start back', async () => {
      const { reserveDaemonTerminalSlot } =
        await import('../daemon-terminal-capacity');
      const { assertClaudeTerminalCanOpen } =
        await import('../claude-terminal-open-check');
      const asked = (chatId: string): Promise<void> =>
        assertClaudeTerminalCanOpen({ ...bot, chatId });
      const free = (kind: 'reserved' | 'other'): boolean => {
        const release = reserveDaemonTerminalSlot(kind);
        release?.();
        return release !== null;
      };
      world.running = 46;
      const other = reserveDaemonTerminalSlot('other');
      await expect(asked('second')).resolves.toBeUndefined();
      const reached = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      configure.mockImplementationOnce(() => {
        reached.resolve();
        return resume.promise;
      });
      startThere.mockImplementationOnce((request) => {
        world.running += 1;
        expect(free('other')).toBe(false);
        request.onMirrored?.();
        expect(free('other')).toBe(true);
        return Promise.resolve({ id: 'there' });
      });
      const first = launch('first');
      await Promise.race([reached.promise, first]);
      try {
        await expect(launch('second')).rejects.toMatchObject(LIMIT);
        await expect(asked('second')).rejects.toMatchObject(LIMIT);
        await expect(asked('first')).resolves.toBeUndefined();
        expect(saved).toHaveBeenCalledTimes(1);
        other?.();
        world.latched = true;
      } finally {
        resume.resolve();
      }
      const { terminalId, sessionKey } = await first;
      expect(terminalId).toBe('there');
      const managed: unknown = expect.objectContaining({ chatId: 'first' });
      expect(startThere.mock.calls).toEqual([
        [expect.objectContaining({ cwdRootId: 'bot-home', managed })],
      ]);
      expect(configure.mock.calls).toEqual([['first', true]]);
      expect(redeemed.mock.calls).toEqual([[sessionKey]]);
      world.running = 48;
      await expect(asked('first')).resolves.toBeUndefined();
      expect(closed).not.toHaveBeenCalled();
      await cleanup('first');
      expect(closed.mock.calls).toEqual([[sessionKey]]);

      world.running = 47;
      world.latched = false;
      configure.mockRejectedValueOnce(new Error('Not configured'));
      await expect(launch('unstaged')).rejects.toThrow('Not configured');
      startThere.mockRejectedValueOnce(new Error('Lost create reply'));
      await expect(launch('unknown')).rejects.toThrow('Lost create reply');
      redeemed.mockImplementationOnce(() => {
        throw new Error('Lost open reply');
      });
      await expect(launch('unopened')).rejects.toThrow('Lost open reply');
      world.placeable = false;
      await expect(
        launch('unplaced', { place: PROJECT }),
      ).rejects.toMatchObject(
        cannotStart(
          "This terminal can't start because the background service can't place it.",
        ),
      );
      expect(startThere).toHaveBeenCalledTimes(2);
      expect(closed.mock.calls).toEqual(redeemed.mock.calls);
      expect(startHere).not.toHaveBeenCalled();
      expect(terminals.size).toBe(0);
      expect(free('reserved')).toBe(true);
    }, 30_000);

    it('says why it cannot open before anything is saved or started, and opens once that is over', async () => {
      const targets = await import('@canopy/protocol/chat-targets');
      const registry = await import('../../lib/workspace-registry');
      const paths = await import('../../lib/paths');
      const drivers = await import('../../remote-control/host/chat-drivers');
      const { assertClaudeTerminalCanOpen } =
        await import('../claude-terminal-open-check');
      const { registerTerminalHandlers } = await import('../../ipc/terminal');
      registerTerminalHandlers(() => null);
      const openWindow = windowCalls.get('claude-terminal:launch');
      if (!openWindow) throw new Error('Missing launch handler');
      const custom = { projectId: BOT_PROJECT_ID, worktreeId: ENTRY };
      const standalone = {
        projectId: targets.STANDALONE_CHAT_PROJECT_ID,
        worktreeId: COWORK.projectId,
      };
      const denyFolder = (): (() => void) => {
        const { stat } = fsPromises;
        const spy = jest
          .spyOn(fsPromises, 'stat')
          .mockImplementation((path, options) =>
            path === process.cwd()
              ? Promise.reject(
                  Object.assign(new Error('EACCES'), { code: 'EACCES' }),
                )
              : stat(path, options),
          );
        return () => spy.mockRestore();
      };
      const linkFolder = ({ projectId }: Place): (() => void) => {
        const home = paths.getBotHomeDirForProjectId(projectId);
        const moved = `${home}-moved`;
        mkdirSync(home, { recursive: true });
        renameSync(home, moved);
        symlinkSync(moved, home, 'junction');
        return () => {
          rmSync(home, { recursive: true, force: true });
          renameSync(moved, home);
        };
      };
      const cowork = [COWORK, standalone];
      const full = { running: 48 };
      const attached = join(process.cwd(), 'moved-folder');
      const cases: [
        Place[],
        Partial<World> | ((place: Place) => () => void),
        { code: string; message: string },
        { mayAsk?: boolean; saved?: number }?,
      ][] = [
        [[bot, PROJECT, ...cowork], full, LIMIT],
        [[bot], { ...full, latched: true }, LIMIT],
        [[bot], { offline: true }, NOT_RUNNING, { mayAsk: true }],
        [[bot], { offline: true, latched: true }, NOT_RUNNING],
        [[bot, custom], linkFolder, BOT_FOLDER],
        [
          cowork,
          { attached },
          cannotStart('Couldn\'t find the "moved-folder" folder.'),
        ],
        [cowork, { attached: undefined }, UNREADABLE],
        [cowork, { index: 'unreadable' }, UNREADABLE],
        [cowork, denyFolder, UNREADABLE],
        [
          [...cowork, { ...COWORK, worktreeId: ENTRY }],
          { folder: 'unreadable' },
          UNREADABLE,
        ],
        [
          cowork,
          { folder: 'missing' },
          cannotStart(
            "This project's folder couldn't be found, so its terminal can't open.",
          ),
        ],
        [cowork, { folder: 'other' }, OTHER_FOLDER],
        [cowork, { folder: 'connection lost' }, NOT_RUNNING],
        [
          [
            { ...COWORK, projectId: 'code-1' },
            { ...COWORK, projectId: 'gone' },
            { ...standalone, worktreeId: 'gone' },
          ],
          {},
          NO_PROJECT,
        ],
        [
          [{ ...PROJECT, projectId: targets.PIPELINE_EDITOR_PROJECT_ID }],
          {},
          cannotStart("This chat can't open a terminal."),
          { mayAsk: true },
        ],
        [
          [COWORK],
          { placeable: false },
          OTHER_FOLDER,
          { mayAsk: true, saved: 1 },
        ],
      ];
      for (const [index, [places, trouble, error, but]] of cases.entries())
        for (const place of places) {
          const chat = { ...place, chatId: `chat-${index}` };
          const says = (value: unknown): unknown => [index, place, value];
          registry.resetWorkspaceRegistry();
          world = { ...HEALTHY, ...trouble };
          if (chat.worktreeId === ENTRY) await readProjects();
          const over =
            typeof trouble === 'function' ? trouble(place) : undefined;
          try {
            drivers.noteChatDriver(chat.chatId, 'other-computer');
            expect(
              says(
                await openWindow(undefined, { ...chat, cols: 80, rows: 24 }),
              ),
            ).toEqual(says({ ok: false, error }));
            expect(drivers.chatDriver(chat.chatId)).toBe('other-computer');
            const asked: unknown = await assertClaudeTerminalCanOpen(chat).then(
              () => 'may open',
              (refusal: Error): string => {
                if (world.attached === attached)
                  expect(refusal).toMatchObject({
                    name: 'CoworkFolderMissingError',
                    workspaceId: COWORK.projectId,
                    folderName: 'moved-folder',
                  });
                return refusal.message;
              },
            );
            expect(says(asked)).toEqual(
              says(but?.mayAsk ? 'may open' : error.message),
            );
          } finally {
            over?.();
          }
          expect(says(saved.mock.calls.splice(0).length)).toEqual(
            says(but?.saved ?? 0),
          );
        }
      const retired = targets.CODE_REVIEW_CHAT_PROJECT_ID;
      await expect(
        launch('retired', { place: { ...PROJECT, projectId: retired } }),
      ).rejects.toMatchObject({ name: 'RetiredChatScopeError' });
      for (const effect of [saved, startThere, startHere, redeemed])
        expect(effect).not.toHaveBeenCalled();
      expect(terminals.size).toBe(0);

      const { resolveWorktreeCwd, resolveWorktreeTargetIds } =
        await import('../../lib/resolve-worktree');
      world = { ...HEALTHY, running: 47 };
      for (const place of cowork) {
        registry.resetWorkspaceRegistry();
        await launch('chat', { place });
        expect(resolveWorktreeCwd(place.projectId, place.worktreeId)).toBe(
          process.cwd(),
        );
        expect(
          resolveWorktreeTargetIds(place.projectId, place.worktreeId),
        ).toEqual(COWORK);
        expect(startThere.mock.lastCall?.[0]).toMatchObject({
          scope: { workspaceId: COWORK.projectId, worktreeId: 'home' },
          cwdRootId: 'workspace',
        });
        expect(checkFolder).toHaveBeenLastCalledWith(
          expect.objectContaining(place),
          process.cwd(),
        );
        await cleanup('chat', place);
      }
      expect(startThere).toHaveBeenCalledTimes(2);
      expect(startHere).not.toHaveBeenCalled();
    }, 60_000);

    it('keeps its place when it reopens or reloads, and stays open when it cannot reload', async () => {
      const { getRegisteredResumeHandler } =
        await import('../../deferred-tools/reload-coordinator');
      const scope = { ...bot, chatId: 'mine' };
      const reload = async (): Promise<unknown> =>
        getRegisteredResumeHandler(scope)?.({
          scope,
          requestId: 'reload',
          toolCallId: 'tool',
          userMessageId: 'turn',
          continuationText: 'continue',
          enabledResources: [],
          signal: new AbortController().signal,
        });
      const own = { ...scope, kind: 'claude-code' };
      world.running = 48;
      world.open = [own, { ...bot, kind: 'shell' }];
      await expect(launch('other')).rejects.toMatchObject(LIMIT);
      await launch('mine');
      world.open = [];
      await expect(reload()).rejects.toMatchObject(LIMIT);
      world.open = [own];
      world.offline = true;
      await expect(reload()).rejects.toMatchObject(NOT_RUNNING);
      expect(killed).not.toHaveBeenCalled();
      expect(
        service.getState(bot.projectId, bot.worktreeId, 'mine')?.terminalId,
      ).toBe('there');
      world.offline = false;
      await reload();
      expect(killed).toHaveBeenCalledTimes(1);
      expect(startThere).toHaveBeenCalledTimes(2);
      await cleanup('mine');
    }, 30_000);

    it('of a Bot runs only in the own folder of that Bot', async () => {
      const paths = await import('../../lib/paths');
      const { daemonTakesClaudeTerminalLaunch } =
        await import('../daemon-claude-terminal-bot-target');
      for (const projectId of [bot.projectId, BOT_PROJECT_ID]) {
        const place = { projectId, worktreeId: ENTRY };
        const home = paths.getBotHomeDirForProjectId(projectId);
        mkdirSync(home, { recursive: true });
        const { reservation } = await daemonTakesClaudeTerminalLaunch(
          place,
          home,
        );
        reservation?.release();
        expect(reservation?.target).toEqual({
          scope: { workspaceId: projectId, worktreeId: ENTRY },
          cwdRootId: 'bot-home',
          rootPath: home,
        });
        await expect(
          daemonTakesClaudeTerminalLaunch(
            place,
            realpathSync(paths.getDataDir()),
          ),
        ).rejects.toMatchObject(BOT_FOLDER);
      }
    });
  });
}
