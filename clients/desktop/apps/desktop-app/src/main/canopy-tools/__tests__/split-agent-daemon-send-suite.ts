import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as coreClient from '@canopy/core-client';
import * as clientOutcome from '@canopy/core-client/outcome';
import {
  CoreChatForkParamsSchema,
  type WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import type {
  ChatCommandRequest,
  ChatCommandResult,
  ChatSendMessageRequest,
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import * as daemonAccess from '../../canopy-runtime/electron-daemon-access';
import { endMock } from '../../canopy-runtime/__tests__/end-mock';
import type * as BotModeOriginsModule from '../../bots/bot-mode-origins';
import type * as MessagingRouteModule from '../../canopy-runtime/daemon-chat-messaging-route';
import type * as SendLaunchModule from '../../canopy-runtime/daemon-chat-send-launch';
import type * as DesktopRuntimeAccessModule from '../../canopy-runtime/desktop-runtime-access';
import type * as AppSenderGapsModule from '../../lib/app-sender-gaps';
import type { ExistingTabDispatchOptions } from '../../services/chat-service';
import {
  startDaemonChatHostSession,
  type DaemonChatHostSession,
} from '../../lib/__tests__/fixtures/daemon-chat-host-session';
import type * as SplitSendModule from '../split-agent-daemon-send';
import type * as SplitRuntimeModule from '../start-split-agent-runtime';

const SCOPE = {
  projectId: 'split-project',
  worktreeId: '3f1c2d4e-5a6b-5c7d-8e9f-0a1b2c3d4e5f',
};
const NEW_WORKTREE = '9a8b7c6d-5e4f-5a3b-8c2d-1e0f9a8b7c6d';
const BRANCH = { ...SCOPE, worktreeId: NEW_WORKTREE };
const SOURCE = 'chat-source';
const PERSON = 'person-message';
const SESSION = '7c1f0a3e-2b4d-4c6a-8e9f-1a2b3c4d5e6f';
const RESUME_AT = '0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f';
const SOURCE_BOT = `bot_${'0'.repeat(25)}1`;
const TASK = 'Check the login page and report back.';

type Tab = PersistedChatTab;
type Params = Record<string, unknown>;

const partially = (path: string, overrides: object): object =>
  new Proxy(overrides, {
    get: (target, property): unknown =>
      Reflect.has(target, property)
        ? Reflect.get(target, property)
        : Reflect.get(jest.requireActual<object>(path), property),
    has: (target, property): boolean =>
      Reflect.has(target, property) ||
      Reflect.has(jest.requireActual<object>(path), property),
  });

const claudeMessages = (
  uuid = RESUME_AT,
  splitTool = 'StartForkedAgent',
): PersistedChatMessage[] => [
  {
    id: 'asked',
    role: 'user',
    timestamp: 1,
    userMessageSource: 'human',
    blocks: [{ type: 'text', text: 'Start another agent.' }],
  },
  {
    id: 'calls',
    role: 'assistant',
    timestamp: 2,
    ...(uuid && { claudeUuid: uuid }),
    blocks: [
      {
        type: 'tool_use',
        toolUseId: 'tool-read',
        toolName: 'Read',
        input: '{}',
      },
      {
        type: 'tool_use',
        toolUseId: 'tool-split',
        toolName: `mcp__canopy__${splitTool}`,
        input: '{}',
      },
    ],
  },
];

const codexMessages = (): PersistedChatMessage[] => [
  claudeMessages()[0],
  {
    id: 'said',
    role: 'assistant',
    timestamp: 2,
    blocks: [{ type: 'text', text: 'On it.' }],
  },
];

async function seedWorkspace(root: string): Promise<void> {
  const folder = join(root, 'workspaces');
  const { projectId, worktreeId } = SCOPE;
  await mkdir(join(folder, projectId), { recursive: true });
  const write = (path: string, value: object): Promise<void> =>
    writeFile(join(folder, path), JSON.stringify(value), 'utf8');
  await write('index.json', {
    version: 1,
    workspaces: [
      {
        id: projectId,
        name: 'Split project',
        type: 'single-repo',
        color: 'blue',
        collapsed: false,
        order: 0,
      },
    ],
  });
  await write(join(projectId, 'workspace.json'), {
    version: 1,
    id: projectId,
    type: 'single-repo',
  });
  await write(join(projectId, 'worktrees.json'), {
    version: 2,
    worktrees: [worktreeId, NEW_WORKTREE].map((uuid, at) => ({
      uuid,
      storageKey: uuid,
      displayName: `split-worktree-${at}`,
      branchName: `split-worktree-${at}`,
      createdAt: '2026-12-11T00:00:00.000Z',
    })),
  });
}

const refusedByDaemon = (reason: string): coreClient.CanopyClientError =>
  new coreClient.CanopyClientError({
    kind: 'invalid_argument',
    message: reason,
    retry: { kind: 'never' },
  });

export function registerSplitAgentDaemonSendSuite(): void {
  describe("a forked agent's first turn", () => {
    let root = '';
    let checkout = '';
    let branchCheckout = '';
    let daemon: DaemonChatHostSession;
    let split: typeof SplitRuntimeModule;
    let sender: typeof SplitSendModule;
    let messaging: typeof MessagingRouteModule;
    let sendLaunch: typeof SendLaunchModule;
    let options: ExistingTabDispatchOptions;
    let origins: (string[] | undefined)[];
    let sourceTurn: Partial<ChatSendMessageRequest>;
    let starterPicksRoute: boolean;
    let splitFrom: string;
    let bound: WorkerAgentTurnRunParams[];
    let refuseTurn: boolean;
    let commands: ChatCommandRequest['command'][];
    let committedMode: string;
    let gitSetup: Promise<string> | undefined;
    let afterSend: ((tries: number) => Promise<void>) | undefined;
    let sends: number;
    let afterLaunch: (() => Promise<void>) | undefined;
    let afterTranscriptRead: (() => Promise<void>) | undefined;
    const mainSend = jest.fn((_request: Params, sent: Params) => {
      (sent.onTurnAccepted as () => void)();
      return Promise.resolve({ ok: true, chatId: 'main' });
    });
    const forkCodex = jest.fn(() => Promise.resolve('forked-thread'));

    const startDaemon = async (): Promise<void> => {
      daemon = await startDaemonChatHostSession({
        dataRoot: root,
        checkoutOf: () => checkout,
        asLaunchingDesktop: true,
        afterCall: async ({ operation }) => {
          if (operation === 'core.chat.turn.launch') await afterLaunch?.();
          if (operation === 'core.chat.transcript.page')
            await afterTranscriptRead?.();
        },
        onBind: (params) => {
          bound.push(params);
          return refuseTurn ? 'refuse' : undefined;
        },
      });
    };

    const client = async (): Promise<{
      instruction(
        name: string,
        params: object,
        options?: object,
      ): Promise<Params>;
    }> =>
      (
        (await daemonAccess
          .getElectronDaemonConnections()
          .get(
            { clientInstanceId: 'electron-main:chat-test' } as never,
            new AbortController().signal,
          )) as unknown as { client: never }
      ).client;

    const runCommand = async ({
      command,
      commandId,
      projectId,
      worktreeId,
    }: ChatCommandRequest): Promise<ChatCommandResult> => {
      commands.push(command);
      const operation =
        command.type === 'chat.fork_tab'
          ? 'core.chat.fork'
          : command.type === 'chat.close_tab'
            ? 'core.chat.delete'
            : 'core.chat.update';
      return (await (
        await client()
      ).instruction(operation, {
        projectId,
        worktreeId,
        commandId,
        action: command,
        _meta: { idempotencyKey: commandId },
      })) as unknown as ChatCommandResult;
    };

    const tabs = async (scope = SCOPE): Promise<Tab[]> => {
      const index = await daemon.repository.getState(scope, { chatIds: [] });
      const { tabsFile } = await daemon.repository.getState(scope, {
        chatIds: index.tabsFile.tabs.map(({ id }) => id),
        fullTranscript: true,
      });
      return tabsFile.tabs;
    };
    const newChats = async (scope = SCOPE): Promise<Tab[]> =>
      (await tabs(scope)).filter(({ id }) => id !== SOURCE);
    const continues = ({ messages }: Tab): number =>
      messages.filter(({ blocks }) =>
        blocks.some(
          (block) => block.type === 'text' && block.text === 'Continue',
        ),
      ).length;
    const archived = async (): Promise<string[]> =>
      (
        await daemon.repository.getState(SCOPE, { chatIds: [] })
      ).archivesFile.archived.map(({ tab }) => tab.id);

    const seedSource = async (
      patch: Partial<Tab> = {},
      running = false,
    ): Promise<void> => {
      await daemon.repository.transact(
        SCOPE,
        [
          {
            type: 'tab.created',
            tab: {
              id: SOURCE,
              title: 'Source chat',
              createdAt: '2026-12-26T00:00:00.000Z',
              providerType: 'claude',
              model: 'claude-sonnet-5-5',
              sdkSessionId: SESSION,
              approvalMode: 'ask',
              messages: claudeMessages(),
              ...patch,
            },
          },
          ...(running
            ? [
                {
                  type: 'runtime.patched' as const,
                  chatId: SOURCE,
                  runtime: {
                    status: 'streaming' as const,
                    queuedMessageIds: [],
                    activeTurn: { userMessageId: 'asked', startedAt: 1 },
                  },
                },
              ]
            : []),
        ],
        { source: 'automation', mutationId: 'seed-source' },
      );
      options = {
        providerType: patch.providerType ?? 'claude',
        model: patch.model ?? 'claude-sonnet-5-5',
        sdkSessionId: patch.sdkSessionId ?? SESSION,
      };
    };

    const codexSource = {
      providerType: 'codex',
      model: 'gpt-5.5-codex',
      sdkSessionId: 'source-thread',
      messages: codexMessages(),
    } as Partial<Tab>;

    const fork = (
      instruction = TASK,
      signal?: AbortSignal,
    ): Promise<{ chatId: string }> =>
      split.startSplitAgent(
        'start_forked_agent',
        { followUpInstruction: instruction },
        { ...SCOPE, chatId: splitFrom, signal } as never,
        { chatTurn: true },
      );

    const branch = (): Promise<{ chatId: string; worktreeId: string }> =>
      split.startSplitAgent(
        'start_branched_agent',
        { followUpInstruction: TASK },
        {
          ...SCOPE,
          chatId: SOURCE,
          interfacePort: { publishWorkspaceWorktrees: () => undefined },
        } as never,
        { chatTurn: true },
      );

    const throughRouter = (
      params: never,
      sent: { caller: unknown; metadata: unknown },
    ): Promise<unknown> =>
      Promise.resolve(
        messaging
          .routeChatMessagingInstructions(
            {
              'core.chat.message.send': () =>
                Promise.reject(new Error('Main must not run this send.')),
            },
            (_scope, work) => work(),
            { route: () => 'daemon' },
          )
          ['core.chat.message.send'](params, {
            requestId: 'split-send',
            signal: new AbortController().signal,
            ...sent,
          } as never),
      );

    const personContinues = async (
      chatId: string,
      resumes?: string,
    ): Promise<void> => {
      await sendLaunch.routeChatSendToDaemon(
        {
          ...SCOPE,
          chatId,
          userMessageId: PERSON,
          text: resumes ? 'Go on.' : 'I will take it from here.',
          providerType: 'claude',
          model: 'claude-sonnet-5-5',
          deferredToolsAllowed: true,
          ...(resumes && {
            resumesInterruptedTurn: true,
            autoResume: {
              reason: 'app_shutdown',
              resumesUserMessageId: resumes,
              resendsUserMessage: false,
            },
          }),
        },
        {
          caller: () => ({
            principalId: 'local-desktop-user',
            clientInstanceId: resumes
              ? 'desktop-main:usage-resume'
              : 'electron-web-contents:7',
            authorityId: 'local-desktop',
            interfaceKind: 'desktop',
            grants: ['core.chat.read', 'core.chat.write'],
          }),
          ...(resumes && {
            trustedHostSend: { feature: 'usage-resume', initiator: 'local' },
          }),
          send: async (params, sent) =>
            (await throughRouter(params as never, sent)) as never,
          assertCanRun: () => Promise.resolve(),
          servesBilling: () => Promise.resolve(false),
          findWorkerRoot: () => Promise.resolve({ id: 'root' }),
          resolveCwd: () => checkout,
          approvalRevision: () => 0,
        },
      );
    };

    const restartBeforeStart = (
      then: (chat: Tab, cutOff: string) => Promise<void> | void = () =>
        undefined,
    ): void => {
      afterSend = async (tries): Promise<void> => {
        if (tries > 1) return;
        await daemon.stop();
        await startDaemon();
        const [chat] = await newChats();
        await then(chat, chat.messages.at(-1)?.id ?? '');
        throw new clientOutcome.CanopyOutcomeUnknownError();
      };
    };

    const promptOf = (params: WorkerAgentTurnRunParams): string =>
      (params.launch?.prompt.blocks ?? [])
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n');

    const MOCKED = [
      '@canopy/core-client',
      '@canopy/core-client/outcome',
      '../../canopy-runtime/daemon-codex-thread-fork-route',
      '../../canopy-runtime/electron-daemon-access',
      '../../canopy-runtime/daemon-chat-provider-event-route',
      '../../canopy-runtime/desktop-runtime-access',
      '../../services/chat-service',
      '../../services/chat-state-service',
      '../../services/chat-state-construction-gate',
      '../../services/main-hosted-host-chat',
      '../../services/served-chat-dispatch',
      '../../services/split-lock-service',
      '../../ipc/chat',
      '../../lib/stored-send-settings',
      '../../lib/resolve-worktree',
      '../../lib/worktree-service',
      '../../lib/worktree-git-setup',
      '../../lib/project-worktree-runtime',
      '../../lib/workspace-worktree-runtime',
      '../../lib/inherited-plugin-defaults-normalization',
      '../../lib/workspace-persistence',
      '../../lib/git',
      '../../lib/approval-mode-resolution',
      '../../canopy-tools/agent-chat-interface',
      '../../lib/chat-turn-approval-authority',
      '../../agent-runs/turn-runs',
      '../../agent-runs/turn-approval-revision',
      '../../app-advisor/presentation-tools',
      '../../opencode/fork-session',
      '../../bots/bot-mode-origins',
    ] as const;

    const mocks = (): Record<(typeof MOCKED)[number], () => object> => {
      const partial = (path: string, overrides: object) => (): object =>
        partially(path, overrides);
      return {
        '@canopy/core-client': () => coreClient,
        '@canopy/core-client/outcome': () => clientOutcome,
        '../../canopy-runtime/daemon-codex-thread-fork-route': () => ({
          forkCodexThreadForNewChat: forkCodex,
        }),
        '../../canopy-runtime/electron-daemon-access': () => daemonAccess,
        '../../canopy-runtime/daemon-chat-provider-event-route': partial(
          '../../canopy-runtime/daemon-chat-provider-event-route',
          {
            isMainHostedForwardRoute: ({ send = {} }: { send?: object } = {}) =>
              Reflect.get(send, 'starterUnknown') === true,
          },
        ),
        '../../canopy-runtime/desktop-runtime-access': partial(
          '../../canopy-runtime/desktop-runtime-access',
          {
            getDesktopCanopyRuntime: () => ({
              instruction: async (
                operation: string,
                params: never,
                sent: { caller: unknown; metadata: unknown },
              ): Promise<unknown> => {
                expect(operation).toBe('core.chat.message.send');
                const answer = await throughRouter(params, sent);
                sends += 1;
                await afterSend?.(sends);
                return answer;
              },
            }),
          } satisfies Partial<
            Record<keyof typeof DesktopRuntimeAccessModule, unknown>
          >,
        ),
        '../../services/chat-service': () => ({
          buildExistingTabDispatchOptions: jest.fn(),
          readExistingTabDispatch: async (): Promise<object> => ({
            tab: (await tabs()).find(({ id }) => id === splitFrom),
            options,
          }),
          sendWorktreeChatMessage: mainSend,
        }),
        '../../services/chat-state-service': () => ({
          getChatStateService: (): never => {
            throw new Error('Main holds no chats.');
          },
        }),
        '../../services/chat-state-construction-gate': partial(
          '../../services/chat-state-construction-gate',
          { isChatStateConstructionAdmitted: () => false },
        ),
        '../../services/main-hosted-host-chat': () => ({
          readMainHostedChatTail: async (): Promise<unknown> =>
            (await tabs()).find(({ id }) => id === splitFrom)?.messages,
        }),
        '../../services/served-chat-dispatch': () => ({
          mainSendsIntoServedChats: (projectId: string): boolean =>
            projectId === SCOPE.projectId,
          withServedSettings: (use: () => unknown) => Promise.resolve(use()),
        }),
        '../../services/split-lock-service': () => ({
          assertNotSplitLocked: (): void => undefined,
        }),
        '../../ipc/chat': () => ({ dispatchCanonicalChatCommand: runCommand }),
        '../../lib/stored-send-settings': () => ({
          storedRouteFacts: (
            send: object,
            sender: AppSenderGapsModule.AppSender,
            request: ChatSendMessageRequest,
          ): Promise<object> => {
            const { isKnownStarter } = jest.requireActual<
              typeof AppSenderGapsModule
            >('../../lib/app-sender-gaps');
            return Promise.resolve({
              ...send,
              starterUnknown:
                starterPicksRoute && !isKnownStarter(sender, request),
            });
          },
        }),
        '../../lib/resolve-worktree': () => ({
          resolveWorktreeCwd: (_project: string, worktreeId: string) =>
            worktreeId === NEW_WORKTREE ? branchCheckout : checkout,
          resolveWorktreeTargetIds: () => SCOPE,
        }),
        '../../lib/worktree-service': () => ({
          createSingleRepoWorktree: () => Promise.resolve({ id: NEW_WORKTREE }),
        }),
        '../../lib/worktree-git-setup': () => ({
          waitForWorktreeGitSetup: () => gitSetup,
        }),
        '../../lib/project-worktree-runtime': () => ({}),
        '../../lib/workspace-worktree-runtime': () => ({}),
        '../../lib/inherited-plugin-defaults-normalization': partial(
          '../../lib/inherited-plugin-defaults-normalization',
          {
            readMcpServersBefore: () => Promise.resolve(undefined),
            saveReturningChats: (
              _project: string,
              _before: unknown,
              save: (keep: (tab: Tab) => Tab) => Promise<unknown>,
            ) => save((tab) => tab),
          },
        ),
        '../../lib/workspace-persistence': partial(
          '../../lib/workspace-persistence',
          {
            readWorkspaceConfig: () => Promise.resolve({ type: 'single-repo' }),
            readWorkspaceWorktrees: () => Promise.resolve([]),
          },
        ),
        '../../lib/git': partial('../../lib/git', {
          getCurrentBranch: () => Promise.resolve('split-worktree-0'),
        }),
        '../../lib/approval-mode-resolution': partial(
          '../../lib/approval-mode-resolution',
          {
            resolvePersistedApprovalMode: (
              _project: string,
              _worktree: string,
              mode?: string,
            ) => Promise.resolve(mode ?? 'ask'),
          },
        ),
        '../../canopy-tools/agent-chat-interface': () => ({
          AGENT_CHAT_INTERFACE_TEXTS: { needsWindow: 'No window.' },
          agentChatInterfacePresent: () => true,
        }),
        '../../lib/chat-turn-approval-authority': () => ({
          resolveCommittedChatApprovalMode: () =>
            Promise.resolve(committedMode),
        }),
        '../../agent-runs/turn-runs': () => ({
          findWorkerRoot: () => Promise.resolve({ id: 'root' }),
        }),
        '../../agent-runs/turn-approval-revision': () => ({
          chatTurnApprovalRevision: () => 0,
          chatTurnPolicyTierRevision: () => 0,
        }),
        '../../app-advisor/presentation-tools': () => ({
          presentAppAdvisorAction: () => Promise.resolve(),
        }),
        '../../opencode/fork-session': () => ({}),
        '../../bots/bot-mode-origins': () => ({
          readBotModeOriginsStamp: () => Promise.resolve(origins.shift()),
          startedWorkRecord: (
            chat: BotModeOriginsModule.TurnOriginsChat,
          ): Promise<BotModeOriginsModule.StartedWorkRecord> =>
            jest
              .requireActual<typeof BotModeOriginsModule>(
                '../../bots/bot-mode-origins',
              )
              .startedWorkRecord(chat, {
                enabled: () => true,
                load: () => Promise.reject(new Error('Main holds no chats.')),
                hosted: () =>
                  Promise.resolve([
                    {
                      ...chat,
                      userMessageId: 'asked',
                      text: 'Start another agent.',
                      ...sourceTurn,
                    },
                  ]),
                hostedChatOrigins: () => Promise.resolve([]),
              }),
        }),
      };
    };

    const dataDir = process.env.CANOPY_DATA_DIR;
    beforeEach(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'canopy-split-')));
      process.env.CANOPY_DATA_DIR = root;
      checkout = join(root, 'checkout');
      branchCheckout = join(root, 'branch-checkout');
      await mkdir(checkout, { recursive: true });
      await mkdir(branchCheckout, { recursive: true });
      await seedWorkspace(root);
      origins = [];
      sourceTurn = {};
      starterPicksRoute = false;
      splitFrom = SOURCE;
      bound = [];
      refuseTurn = false;
      commands = [];
      committedMode = 'ask';
      gitSetup = undefined;
      afterSend = undefined;
      sends = 0;
      afterLaunch = undefined;
      afterTranscriptRead = undefined;
      mainSend.mockClear();
      forkCodex.mockClear();
      await startDaemon();
      const factories = mocks();
      for (const path of MOCKED) jest.doMock(path, factories[path]);
      await jest.isolateModulesAsync(async () => {
        split = await import('../start-split-agent-runtime');
        sender = await import('../split-agent-daemon-send');
        messaging =
          await import('../../canopy-runtime/daemon-chat-messaging-route');
        sendLaunch =
          await import('../../canopy-runtime/daemon-chat-send-launch');
      });
      sender.SPLIT_RETRY_WAIT.ms = 1;
    }, 120_000);

    afterEach(async () => {
      try {
        await daemon.stop();
      } finally {
        if (dataDir === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = dataDir;
        await rm(root, { recursive: true, force: true });
        for (const path of MOCKED) endMock(path);
      }
    }, 120_000);

    it("runs in core-daemon from the point of the fork, with the calls it left open answered, its task, and never past the chat's approval mode", async () => {
      await seedSource();
      committedMode = 'full-access';
      const { chatId } = await fork();

      expect(mainSend).not.toHaveBeenCalled();
      expect(bound).toHaveLength(1);
      const [{ launch, scope }] = bound;
      expect(scope).toMatchObject({ chatId });
      expect(launch?.session).toEqual({
        providerSessionId: SESSION,
        reconstructionSeedId: null,
        fork: {
          forkSession: true,
          resumeAt: RESUME_AT,
          startsFresh: null,
          toolResults: [
            {
              toolUseId: 'tool-read',
              content:
                'Not run in this fork; the call belongs to the source chat.',
            },
            {
              toolUseId: 'tool-split',
              content:
                'This is the independent forked chat. The source chat continues separately.',
            },
          ],
        },
      });
      const prompt = promptOf(bound[0]);
      expect(prompt).toContain(TASK);
      expect(prompt).toContain('This chat has a new address');
      expect(prompt.trim().endsWith('Continue')).toBe(true);
      expect(launch?.approval.mode).toBe('ask');
      expect(launch?.capabilities.deferredToolsAllowed).toBe(true);
      expect(commands).toEqual([
        {
          type: 'chat.fork_tab',
          sourceTabId: SOURCE,
          targetTabId: chatId,
          atMessageId: 'calls',
          answersOpenCalls: true,
        },
        expect.objectContaining({
          type: 'chat.patch_tab_settings',
          tabId: chatId,
        }),
      ]);

      const [chat] = await newChats();
      expect(chat.pendingSystemInstructions ?? []).toEqual([]);
      const sent = chat.messages.at(-1);
      expect(sent?.blocks).toEqual([{ type: 'text', text: 'Continue' }]);
      expect(sent?.botModeOrigins).toEqual([]);
      const attempts = JSON.stringify(
        await daemon.repository.getTurnLaunchAttempts(SCOPE),
      );
      expect(attempts).toContain('"automatic":true');
      expect(attempts).not.toContain('writtenByPerson');
      expect(sent).not.toHaveProperty('writtenByPerson');
      expect(attempts).not.toContain(TASK);
    }, 60_000);

    it('starts once, with its task and its place in the session, when core-daemon restarts between the save and the start', async () => {
      await seedSource();
      restartBeforeStart();
      const { chatId } = await fork().catch((error: unknown): never => {
        throw new Error(JSON.stringify(Reflect.get(Object(error), 'payload')));
      });
      expect(sends).toBeGreaterThan(1);
      expect(bound).toHaveLength(1);
      expect(promptOf(bound[0])).toContain(TASK);
      expect(bound[0].launch?.session.fork).toMatchObject({
        resumeAt: RESUME_AT,
        toolResults: [{ toolUseId: 'tool-read' }, { toolUseId: 'tool-split' }],
      });
      const [chat] = await newChats();
      expect(chat.id).toBe(chatId);
      expect(await archived()).toEqual([]);
      expect(bound[0].turnId).toBe(chat.messages.at(-1)?.id);
    }, 60_000);

    it.each<[string, (chat: Tab, cutOff: string) => Promise<void> | void]>([
      [
        'pressed Resume',
        (chat, cutOff): Promise<void> => personContinues(chat.id, cutOff),
      ],
      ['sent a message', (chat): Promise<void> => personContinues(chat.id)],
      [
        'sent a message just as the app was about to send again',
        (chat): void => {
          afterTranscriptRead = async (): Promise<void> => {
            afterTranscriptRead = undefined;
            await personContinues(chat.id);
          };
        },
      ],
    ])(
      'sends nothing more and leaves the chat open when a restart ended its first turn and a person %s',
      async (_what, takeOver) => {
        await seedSource();
        restartBeforeStart(takeOver);
        await expect(fork()).rejects.toMatchObject({
          name: 'SplitTakenOverError',
        });
        expect(bound.map(({ turnId }) => turnId)).toEqual([PERSON]);
        const chats = await newChats();
        expect(chats.map(continues)).toEqual([1]);
        expect(await archived()).toEqual([]);
      },
      60_000,
    );

    it.each([
      ['resumed', { resumedBy: PERSON }],
      ['left behind', { abandoned: true as const }],
    ])(
      'sends nothing more and leaves the chat open when its first turn is saved as %s',
      async (_how, mark) => {
        await seedSource();
        restartBeforeStart(async (chat, cutOff) => {
          await daemon.repository.transact(
            SCOPE,
            [
              {
                type: 'tab.metadata_patched',
                tabId: chat.id,
                patch: { interruptedTurns: { [cutOff]: mark } },
              },
            ],
            { source: 'automation', mutationId: 'mark-taken-over' },
          );
        });
        await expect(fork()).rejects.toMatchObject({
          name: 'SplitTakenOverError',
        });
        expect(bound).toEqual([]);
        expect((await newChats()).map(continues)).toEqual([1]);
        expect(await archived()).toEqual([]);
      },
      60_000,
    );

    it('closes the chat, and blames nobody, when its message never arrived and is then refused', async () => {
      await seedSource();
      let asked = 0;
      daemon.intercept(({ operation }) => {
        if (operation !== 'core.chat.message.send') return Promise.resolve();
        asked += 1;
        return Promise.reject(
          asked === 1
            ? new clientOutcome.CanopyOutcomeUnknownError()
            : refusedByDaemon('Not this one.'),
        );
      });
      await expect(fork()).rejects.toThrow('Not this one.');
      expect(asked).toBe(2);
      expect(bound).toEqual([]);
      expect(await newChats()).toEqual([]);
      expect(await archived()).toHaveLength(1);
    }, 60_000);

    it('sends nothing more and closes the chat when the source turn is stopped before the message is sent again', async () => {
      await seedSource();
      const stop = new AbortController();
      restartBeforeStart(() => stop.abort());
      await expect(fork(TASK, stop.signal)).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(bound).toEqual([]);
      expect(await newChats()).toEqual([]);
      expect(await archived()).toHaveLength(1);
    }, 60_000);

    it('leaves the chat open when the source turn is stopped after a person took it over', async () => {
      await seedSource();
      const stop = new AbortController();
      restartBeforeStart(async (chat) => {
        await personContinues(chat.id);
        stop.abort();
      });
      await expect(fork(TASK, stop.signal)).rejects.toMatchObject({
        name: 'SplitTakenOverError',
      });
      expect(bound.map(({ turnId }) => turnId)).toEqual([PERSON]);
      expect(await archived()).toEqual([]);
    }, 60_000);

    it('starts a branch in a new worktree once, with its task, its approval mode, and its place in the Claude session', async () => {
      await seedSource(
        {
          approvalMode: 'auto',
          messages: claudeMessages(RESUME_AT, 'StartBranchedAgent'),
        },
        true,
      );
      committedMode = 'full-access';
      const { chatId, worktreeId } = await branch();

      expect(worktreeId).toBe(NEW_WORKTREE);
      expect(mainSend).not.toHaveBeenCalled();
      expect(sends).toBe(1);
      expect(bound).toHaveLength(1);
      const [{ launch, scope }] = bound;
      expect(scope).toEqual({
        workspaceId: SCOPE.projectId,
        worktreeId: NEW_WORKTREE,
        chatId,
      });
      expect(promptOf(bound[0])).toContain(TASK);
      expect(launch?.approval.mode).toBe('auto');
      expect(launch?.session).toEqual({
        providerSessionId: SESSION,
        reconstructionSeedId: null,
        fork: {
          forkSession: true,
          resumeAt: RESUME_AT,
          startsFresh: null,
          toolResults: [
            {
              toolUseId: 'tool-read',
              content:
                'Not run in this fork; the call belongs to the source chat.',
            },
            {
              toolUseId: 'tool-split',
              content:
                'This is the independent forked chat. The source chat continues separately.',
            },
          ],
        },
      });
      const chats = await newChats(BRANCH);
      expect(chats.map(({ id }) => id)).toEqual([chatId]);
      expect(chats.map(continues)).toEqual([1]);
      expect(chats[0].approvalMode).toBe('auto');
      expect(chats[0].messages.at(-1)?.botModeOrigins).toEqual([]);
      expect(await newChats()).toEqual([]);
    }, 60_000);

    it('keeps the chat and starts no second turn when core-daemon restarts after the turn began', async () => {
      await seedSource();
      afterLaunch = async (): Promise<void> => {
        afterLaunch = undefined;
        await daemon.stop();
        await startDaemon();
        throw new clientOutcome.CanopyOutcomeUnknownError();
      };
      const { chatId } = await fork();
      expect(bound).toHaveLength(1);
      expect((await newChats()).map(({ id }) => id)).toEqual([chatId]);
      expect(await archived()).toEqual([]);
    }, 60_000);

    it('does not start a turn again that was stopped while the app waited for the answer', async () => {
      await seedSource();
      let stopped = false;
      afterSend = async (tries): Promise<void> => {
        if (tries > 1) return;
        const [chat] = await newChats();
        const messageId = chat.messages.at(-1)?.id ?? '';
        const { records } = (await daemon.repository.getTurnLaunchAttempts(
          SCOPE,
        )) as { records: { messageId: string; attemptRef: string }[] };
        const attempt = records.find((each) => each.messageId === messageId);
        await (
          await client()
        ).instruction('core.chat.turn.cancel', {
          reason: 'user',
          chatId: chat.id,
          attempt: {
            scope: {
              workspaceId: SCOPE.projectId,
              worktreeId: SCOPE.worktreeId,
            },
            messageId,
            eventNamespace: 'initial',
            attemptRef: attempt?.attemptRef,
            admissionGeneration: 1,
            turnRunId: 'not-launched',
            withdrawWaiting: true,
            stopRequestId: 'person-stop',
          },
        });
        stopped = true;
        throw new clientOutcome.CanopyOutcomeUnknownError();
      };
      await expect(fork()).rejects.toThrow();
      expect(stopped).toBe(true);
      expect(bound).toEqual([]);
    }, 60_000);

    it.each([
      ['a lost reply', new clientOutcome.CanopyOutcomeUnknownError()],
      [
        'an answer that only says the service was away',
        new coreClient.CanopyClientError({
          kind: 'unavailable',
          message: 'Away.',
          retry: { kind: 'never' },
        }),
      ],
    ])(
      'never closes a chat whose start it could not confirm after %s, and starts no second turn',
      async (_what, error) => {
        await seedSource();
        afterSend = (): Promise<void> => Promise.reject(error);
        await expect(fork()).rejects.toMatchObject({
          name: 'SplitStartUnconfirmedError',
        });
        expect(sends).toBeGreaterThan(1);
        expect(bound.length).toBeLessThanOrEqual(1);
        expect(await newChats()).toHaveLength(1);
        expect(await archived()).toEqual([]);
      },
      60_000,
    );

    it('closes the new chat when no agent took its first turn', async () => {
      await seedSource();
      refuseTurn = true;
      await expect(fork()).rejects.toMatchObject({
        payload: { code: 'core.chat.turn.launch.refused' },
      });
      expect(bound).toHaveLength(1);
      expect(await newChats()).toEqual([]);
      expect(await archived()).toHaveLength(1);
      expect(mainSend).not.toHaveBeenCalled();
    }, 60_000);

    it('keeps the Bots its source turn came from', async () => {
      await seedSource();
      origins = [undefined, [SOURCE_BOT]];
      await fork();
      const [chat] = await newChats();
      expect(chat.messages.at(-1)).toMatchObject({
        botModeOrigins: [SOURCE_BOT],
      });
    }, 60_000);

    const UNRECORDED = { botModeOriginsUnrecorded: true } as const;

    it('stays in the app when nobody recorded who started its source turn', async () => {
      await seedSource();
      starterPicksRoute = true;
      sourceTurn = UNRECORDED;
      await fork();
      expect(bound).toEqual([]);
      expect(sends).toBe(0);
      expect(mainSend).toHaveBeenCalledTimes(1);
      expect(mainSend.mock.calls[0]?.[0]).not.toHaveProperty('botModeOrigins');
      expect(mainSend.mock.calls[0]?.[0]).toMatchObject(UNRECORDED);
    }, 60_000);

    it('keeps a split of the marked new chat in the app too', async () => {
      await seedSource();
      starterPicksRoute = true;
      sourceTurn = UNRECORDED;
      const { chatId } = await fork();
      const [first] = mainSend.mock.calls[0] ?? [];

      splitFrom = chatId;
      const readsAsPersonsButForTheMark = { initiationSource: 'user' } as const;
      sourceTurn = {
        ...(first as Partial<ChatSendMessageRequest>),
        ...readsAsPersonsButForTheMark,
      };
      await fork();
      expect(mainSend).toHaveBeenCalledTimes(2);
      expect(mainSend.mock.calls[1]?.[0]).toMatchObject(UNRECORDED);
      expect(commands.at(-1)).toMatchObject({ sourceTabId: chatId });
      expect(sends).toBe(0);
      expect(bound).toEqual([]);
    }, 60_000);

    it("goes to core-daemon with an empty Bot list when its source turn is a person's own", async () => {
      await seedSource();
      starterPicksRoute = true;
      await fork();
      expect(mainSend).not.toHaveBeenCalled();
      expect(bound).toHaveLength(1);
      const [chat] = await newChats();
      expect(chat.messages.at(-1)?.botModeOrigins).toEqual([]);
    }, 60_000);

    it('sends nothing and closes the new chat when the record of who started its source turn is gone before the send', async () => {
      await seedSource();
      starterPicksRoute = true;
      let forked = false;
      daemon.intercept(({ operation }) => {
        if (operation === 'core.chat.fork') {
          forked = true;
          sourceTurn = UNRECORDED;
        }
        return Promise.resolve();
      });
      await expect(fork()).rejects.toThrow(
        "couldn't confirm who started this chat's turn",
      );
      expect(forked).toBe(true);
      expect(sends).toBe(0);
      expect(bound).toEqual([]);
      expect(mainSend).not.toHaveBeenCalled();
      expect(await newChats()).toEqual([]);
      expect(await archived()).toHaveLength(1);
    }, 60_000);

    it('resumes the thread the app forked for Codex', async () => {
      await seedSource(codexSource);
      await fork();
      expect(forkCodex).toHaveBeenCalledTimes(1);
      expect(bound).toHaveLength(1);
      expect(bound[0].providerId).toBe('codex');
      expect(bound[0].launch?.session).toEqual({
        providerSessionId: 'forked-thread',
        reconstructionSeedId: null,
        fork: null,
      });
      expect(promptOf(bound[0])).toContain(TASK);
      expect((await newChats())[0].sdkSessionId).toBe('forked-thread');
    }, 60_000);

    it('carries the longest instruction the tool takes, and refuses one that cannot be saved before a chat is made', async () => {
      await seedSource();
      const longest = 'é'.repeat(100_000);
      await fork(longest);
      expect(promptOf(bound[0])).toContain(longest);

      commands = [];
      await expect(fork('\u0001'.repeat(100_000))).rejects.toThrow(
        'The follow-up instruction is too long',
      );
      expect(commands.some(({ type }) => type === 'chat.fork_tab')).toBe(false);
      expect(await newChats()).toHaveLength(1);
      expect(bound).toHaveLength(1);
    }, 60_000);

    const plugins = {
      collectionIds: [],
      pluginRefs: [{ marketplace: 'm', plugin: 'p' }],
      skillRefs: [],
    };
    it.each<[string, Params, RegExp]>([
      ['plugins', { pluginSelections: plugins }, /its own plugins/],
      [
        'the Claude Code terminal',
        { interfaceMode: 'claude-code' },
        /a setting the background service/,
      ],
    ])(
      'is refused before a chat or a thread is made when its source uses %s',
      async (_what, patch, message) => {
        await seedSource(codexSource);
        options = { ...options, ...patch };
        await expect(fork()).rejects.toThrow(message);
        expect(forkCodex).not.toHaveBeenCalled();
        expect(commands).toEqual([]);
        expect(await newChats()).toEqual([]);
        expect(mainSend).not.toHaveBeenCalled();
      },
      60_000,
    );

    it('is refused before a chat is made when its source pays with AI Credits for the session only', async () => {
      await seedSource();
      options = {
        ...options,
        aiCreditsRouting: { active: true, scope: 'session', activatedAt: 1 },
      };
      await expect(fork()).rejects.toThrow('AI Credits for this session only');
      expect(await newChats()).toEqual([]);
      expect(bound).toEqual([]);
    }, 60_000);

    it('starts on the payer its source chose, which the new chat stores', async () => {
      const paid = { subscriptionBillingOverride: true };
      await seedSource(paid);
      options = { ...options, ...paid };
      await fork();
      expect(bound).toHaveLength(1);
      expect((await newChats())[0]).toMatchObject(paid);
    }, 60_000);

    it('starts nothing when the new chat does not store the payer its source chose', async () => {
      await seedSource();
      options = {
        ...options,
        aiCreditsRouting: { active: true, scope: 'persistent', activatedAt: 1 },
      };
      await expect(fork()).rejects.toThrow('the same provider as this one');
      expect(bound).toEqual([]);
    }, 60_000);

    it('is refused, not started without its history, when the source has no point to continue from', async () => {
      await seedSource({ messages: claudeMessages('') });
      await expect(fork()).rejects.toThrow(
        "This chat's earlier messages can't be carried into the new chat",
      );
      expect(await newChats()).toEqual([]);
      expect(bound).toEqual([]);
    }, 60_000);

    it('is refused, not started without its history, by a core-daemon that does not know the new fork field', async () => {
      await seedSource();
      daemon.intercept(({ operation, params }) => {
        const action: unknown = Reflect.get(Object(params), 'action');
        return operation === 'core.chat.fork' &&
          Reflect.has(Object(action) as object, 'answersOpenCalls')
          ? Promise.reject(refusedByDaemon('Unrecognized key.'))
          : Promise.resolve();
      });
      await expect(fork()).rejects.toThrow('Unrecognized key.');
      expect(await newChats()).toEqual([]);
      expect(bound).toEqual([]);

      const known = {
        ...SCOPE,
        commandId: 'fork',
        action: {
          type: 'chat.fork_tab',
          sourceTabId: SOURCE,
          targetTabId: 'chat-new',
        },
        _meta: { idempotencyKey: 'fork' },
      };
      expect(CoreChatForkParamsSchema.safeParse(known).success).toBe(true);
      expect(
        CoreChatForkParamsSchema.safeParse({
          ...known,
          action: { ...known.action, fieldFromALaterVersion: true },
        }).success,
      ).toBe(false);
    }, 60_000);

    it('is refused for a Cowork or Bot chat', async () => {
      await seedSource();
      await expect(
        split.startSplitAgent(
          'start_forked_agent',
          { followUpInstruction: TASK },
          { ...SCOPE, projectId: 'a-cowork-project', chatId: SOURCE } as never,
          { chatTurn: true },
        ),
      ).rejects.toThrow('cannot start another agent on the background service');
      expect(commands).toEqual([]);
    }, 60_000);

    it.each(['failed', 'cancelled'])(
      'starts nothing and closes the chat when Git setup is %s in its worktree',
      async (outcome) => {
        await seedSource();
        gitSetup = Promise.resolve(outcome);
        await expect(fork()).rejects.toThrow('Git setup failed');
        expect(sends).toBe(0);
        expect(await newChats()).toEqual([]);
        expect(await archived()).toHaveLength(1);
      },
      60_000,
    );

    it('stops waiting for Git setup when the source turn is stopped', async () => {
      await seedSource();
      gitSetup = new Promise(() => undefined);
      const stop = new AbortController();
      const forking = fork(TASK, stop.signal);
      const settled = expect(forking).rejects.toMatchObject({
        name: 'AbortError',
      });
      for (let tries = 0; tries < 500; tries += 1) {
        if (commands.some(({ type }) => type === 'chat.patch_tab_settings'))
          break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(commands.at(-1)).toMatchObject({
        type: 'chat.patch_tab_settings',
      });
      stop.abort();
      await settled;
      expect(sends).toBe(0);
      expect(await newChats()).toEqual([]);
    }, 60_000);
  });
}
