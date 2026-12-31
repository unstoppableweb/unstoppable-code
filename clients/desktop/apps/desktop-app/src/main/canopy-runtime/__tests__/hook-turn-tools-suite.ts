import { createMainHostedPeer } from '../daemon-chat-main-hosted-peer';
import { NO_BOT_MODE_ORIGINS } from '@canopy/protocol/bots/bot-mode-origins';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { chatInputBotOriginsField } from '@canopy/core-runtime/node/chat/state/services/chat-input-bot-origins';
import { bindClaudeBotTools } from '../../../../../core-daemon/src/agent-claude-bot-tools';
import { openDaemonCodexTurnApprovals } from '../../../../../core-daemon/src/agent-codex-turn-approvals';
import { createDaemonTurnStarterReader } from '../../../../../core-daemon/src/chat-turn-starter';
import { DAEMON_OUTSIDE_EVENT_READS_ONLY } from '../../../../../core-daemon/src/outside-event-tools';
import {
  botModeHarnessRefusal,
  DEFAULT_BOT_MODE_GATE_DEPS,
  type BotModeGateDeps,
} from '../../app-advisor/bot-mode-gate';
import { bindBotModeToolRefusal } from '../../approvals/bot-mode-binding';
import { readTurnBotModeOrigins } from '../../bots/bot-mode-origins';
import {
  featureCaller,
  press,
  WINDOW_CALLER,
  withHostSendHarness,
  type Harness,
} from './daemon-host-send-payer-suite';

const READ = { file_path: 'README.md' };
const BASH = { command: 'npm test' };

interface ToolAnswers {
  readonly daemon: { read: unknown; bash: unknown; codex: unknown };
  readonly app: Record<
    'modesOff' | 'modesOn',
    { read: unknown; bash: unknown; codex: unknown }
  >;
}

async function daemonAnswers(
  { repository, worktree, dataRoot }: Harness,
  request: ChatSendMessageRequest,
  modesOn = false,
  storedMode = 'ask',
): Promise<ToolAnswers['daemon'] & { readonly cards: number }> {
  const scope = {
    workspaceId: request.projectId,
    worktreeId: request.worktreeId,
    chatId: request.chatId,
  };
  const starterFor = (
    executionHarness: 'claude' | 'codex',
  ): ReturnType<typeof createDaemonTurnStarterReader> =>
    createDaemonTurnStarterReader(
      () => ({
        getState: async (...call) => {
          const state = await repository.getState(...call);
          const tabs = state.tabsFile.tabs.map((tab) => ({
            ...tab,
            executionHarness,
          }));
          return { ...state, tabsFile: { ...state.tabsFile, tabs } };
        },
      }),
      undefined,
      {
        botModesOn: () => modesOn,
        storedMode: () => Promise.resolve(storedMode),
      },
    );
  const turnStarter = starterFor('claude');
  const { signal } = new AbortController();
  const refusal = bindClaudeBotTools(
    scope,
    undefined,
    signal,
    () => true,
    () => undefined,
    () => turnStarter(scope, request.userMessageId),
    'desktop',
  );
  const chat = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatId: request.chatId,
    chatTurn: true,
  };
  let cards = 0;
  const approvals = openDaemonCodexTurnApprovals(
    {
      port: {
        readRules: () =>
          Promise.resolve({ project: [], global: [], unreadable: [] }),
        open: () => {
          cards += 1;
          return Promise.resolve({
            state: 'allowed',
            decision: { behavior: 'allow', scope: 'once' },
            by: 'client',
            secret: null,
          });
        },
        saveRule: () => Promise.resolve(),
      },
      turnStarter: starterFor('codex'),
      dataRoot,
    },
    {
      turnRunId: 'run-1',
      messageId: request.userMessageId,
      scope,
      cwd: worktree,
      mode: 'ask',
      signal,
    },
  );
  const codex = await approvals.answer({
    method: 'item/commandExecution/requestApproval',
    params: { kind: 'command', command: 'npm test', cwd: worktree },
  });
  const secret = await approvals.answer({
    method: 'item/tool/call',
    params: {},
    secretTool: true,
  });
  expect(secret.allowed).toBe(codex.allowed);
  approvals.dispose();
  return {
    read: await refusal(chat, 'Read', READ),
    bash: await refusal(chat, 'Bash', BASH),
    codex: codex.allowed,
    cards,
  };
}

async function appAnswers(
  { repository, worktree }: Harness,
  request: ChatSendMessageRequest,
  enabled: boolean,
): Promise<ToolAnswers['app']['modesOn']> {
  const scope = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
  };
  const state = await repository.getState(scope, { chatIds: [request.chatId] });
  const messages =
    state.tabsFile.tabs.find(({ id }) => id === request.chatId)?.messages ?? [];
  const origins = chatInputBotOriginsField(state, request.chatId, messages);
  const deps: BotModeGateDeps = {
    ...DEFAULT_BOT_MODE_GATE_DEPS,
    isEnabled: () => enabled,
    isShellEnabled: () => enabled,
    readTurnOrigins: (chat) =>
      readTurnBotModeOrigins(chat, {
        enabled: () => enabled,
        hosted: () => Promise.resolve([request]),
        hostedChatOrigins: () =>
          Promise.resolve(origins?.kind === 'set' ? origins.origins : null),
        load: () => Promise.reject(new Error('Main owns no chat.')),
      }),
    readContext: () => Promise.resolve({ kind: 'personal' }),
    readChatAccessMode: () => Promise.resolve('ask'),
    isFullAccessUnconfirmed: () => Promise.resolve(false),
    readSendAccessMode: () => Promise.resolve('ask'),
  };
  const refusal = bindBotModeToolRefusal(
    {
      ...scope,
      chatId: request.chatId,
      chatTurn: true,
      workspaceRoot: worktree,
    },
    deps,
  );
  return {
    read: await refusal('Read', READ, 'tool-1'),
    bash: await refusal('Bash', BASH, 'tool-2'),
    codex: await botModeHarnessRefusal(
      request,
      'codex',
      { chatTurn: true },
      deps,
    ),
  };
}

const SOME_BOT = `bot_${'0'.repeat(26)}` as const;

const START = {
  hook: {
    request: press('m-start', undefined, { initiationSource: 'hook' }),
    options: {
      caller: featureCaller('hook-chat'),
      trusted: { feature: 'hook-chat' as const, initiator: 'local' as const },
    },
  },
  person: {
    request: press('m-start', undefined),
    options: { caller: WINDOW_CALLER },
  },
};

export function registerHookTurnToolsSuite(): void {
  describe("CAN-9912: the tools of a hook chat's turn, in core-daemon and in the app", () => {
    const answers = async (
      sender: keyof typeof START,
    ): Promise<Record<string, unknown>> => {
      const { request, options } = START[sender];
      const found: Record<string, unknown> = {};
      await withHostSendHarness(
        async (harness) => {
          await harness.route(request, options);
          found.source = (await harness.message('m-start'))?.userMessageSource;
          found.daemonModesOff = await daemonAnswers(harness, request);
          found.daemonModesOn = await daemonAnswers(harness, request, true);
          found.daemonFullAccess = await daemonAnswers(
            harness,
            request,
            true,
            'full-access',
          );
          found.appModesOff = await appAnswers(harness, request, false);
          found.appModesOn = await appAnswers(harness, request, true);
        },
        { providerType: 'claude' },
      );
      return found;
    };
    const RUNS = { read: null, bash: null, codex: null };
    const ASKS = { read: null, bash: null, codex: true, cards: 1 };

    it("a person's message uses tools in both", async () => {
      await expect(answers('person')).resolves.toEqual({
        source: 'human',
        daemonModesOff: ASKS,
        daemonModesOn: ASKS,
        daemonFullAccess: ASKS,
        appModesOff: RUNS,
        appModesOn: RUNS,
      });
    });

    it('keeps the outside event after a daemon restart without claiming no Bot was involved', async () => {
      const { request, options } = START.hook;
      await withHostSendHarness(
        async ({ route, message, starter, restart }) => {
          await route(request, options);
          const id = request.userMessageId;
          await expect(starter(id)).resolves.toBe('outside_event');
          await restart();
          await expect(message(id)).resolves.toMatchObject({
            userMessageSource: 'hook',
          });
          await expect(message(id)).resolves.not.toHaveProperty(
            'botModeOrigins',
          );
          await expect(starter(id)).resolves.toBe('outside_event');
        },
        { providerType: 'claude' },
      );
    });

    it('reports a conflicting recovered hook send as uncertain without handing it over again', async () => {
      const { request } = START.hook;
      await withHostSendHarness(
        async ({ leased, message }) => {
          const operations: string[] = [];
          const peer = (): ReturnType<typeof createMainHostedPeer> =>
            createMainHostedPeer(
              request,
              {
                connect: () =>
                  Promise.resolve({
                    instruction: (operation, params) => {
                      operations.push(operation);
                      return leased(operation, params);
                    },
                  }),
                intent: () =>
                  Promise.resolve({
                    cwdRootId: 'root',
                    model: {
                      selectedModelId: request.model ?? null,
                      thinkingLevel: null,
                      speed: null,
                      contextWindow: null,
                    },
                    approval: { mode: 'ask', policyRevision: 1 },
                  }),
              },
              new AbortController().signal,
            );
          await expect(
            peer().open(
              request,
              { ...request, botModeOrigins: NO_BOT_MODE_ORIGINS },
              {
                hostFeature: 'hook-chat',
                idempotencyKey: 'original-hook',
              },
            ),
          ).resolves.toMatchObject({ alreadyAccepted: false });
          operations.length = 0;
          await expect(
            peer().open(request, request, {
              hostFeature: 'hook-chat',
              idempotencyKey: 'recovered-hook',
            }),
          ).rejects.toMatchObject({
            payload: { details: { reason: 'replay_unconfirmed' } },
          });
          expect(operations).toEqual(['core.chat.message.send']);
          expect(await message(request.userMessageId)).toMatchObject({
            botModeOrigins: [],
          });
        },
        { providerType: 'claude' },
      );
    });

    it('lets a verified hook use tools and still asks for approval in core-daemon', async () => {
      const request = press('m-start', undefined, {
        initiationSource: 'hook',
        botModeOrigins: NO_BOT_MODE_ORIGINS,
        deferredToolsAllowed: true,
      });
      await withHostSendHarness(
        async (harness) => {
          await harness.route(request, START.hook.options);
          expect(await harness.message('m-start')).toMatchObject({
            userMessageSource: 'hook',
            botModeOrigins: [],
          });
          await expect(daemonAnswers(harness, request)).resolves.toEqual({
            read: null,
            bash: null,
            codex: true,
            cards: 1,
          });
        },
        { providerType: 'claude' },
      );
    });

    it('CAN-9907: a hook message gets the same tools in core-daemon as in the app, with Bot modes on and off', async () => {
      await expect(answers('hook')).resolves.toEqual({
        source: 'hook',
        daemonModesOff: ASKS,
        daemonModesOn: { read: null, bash: null, codex: false, cards: 0 },
        daemonFullAccess: ASKS,
        appModesOff: RUNS,
        appModesOn: {
          ...RUNS,
          codex: expect.stringContaining("this model can't run it") as string,
        },
      });
    });

    it.each([
      ["a Bot's message only reads", { botModeOrigins: [SOME_BOT] }, true],
      [
        'a message whose Bots nobody recorded runs its tools',
        { botModeOriginsUnrecorded: true as const },
        false,
      ],
    ])(
      'CAN-9907: a hook message in a chat that holds %s while Bot modes are on, in both',
      async (_name, mark, held) => {
        const { request, options } = START.hook;
        await withHostSendHarness(
          async (harness) => {
            await harness.route(request, options);
            const { repository } = harness;
            const withBot: Harness = {
              ...harness,
              repository: Object.assign(Object.create(repository) as object, {
                getState: async (
                  ...call: Parameters<typeof repository.getState>
                ) => {
                  const state = await repository.getState(...call);
                  const tabs = state.tabsFile.tabs.map((tab) => ({
                    ...tab,
                    messages: [
                      {
                        id: 'm-bot',
                        role: 'user' as const,
                        blocks: [],
                        userMessageSource: 'human' as const,
                        ...mark,
                      },
                      ...tab.messages,
                    ],
                  }));
                  return { ...state, tabsFile: { ...state.tabsFile, tabs } };
                },
              }) as Harness['repository'],
            };
            await expect(
              daemonAnswers(withBot, request, true),
            ).resolves.toEqual({
              read: null,
              bash: held ? DAEMON_OUTSIDE_EVENT_READS_ONLY : null,
              codex: false,
              cards: 0,
            });
            await expect(appAnswers(withBot, request, true)).resolves.toEqual({
              read: null,
              bash: held ? (expect.any(String) as string) : null,
              codex: expect.any(String) as string,
            });
            await expect(daemonAnswers(withBot, request)).resolves.toEqual(
              ASKS,
            );
          },
          { providerType: 'claude' },
        );
      },
    );
  });
}
