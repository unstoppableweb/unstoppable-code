import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unsentPromptErrorId } from '@canopy/agent-transcript/lib/turn-boundary';
import type {
  ChatCommand,
  ChatSendMessageRequest,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { CoreChatHostedTurnSettingsGetResultSchema } from '@canopy/protocol/canopy-core';
import {
  DEVICE_START_PROJECT_REFUSED,
  DEVICE_START_UNCONFIRMED,
} from '../../../../../core-daemon/src/chat-turn-remote-pairing';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import * as refusals from '../../agent-runs/background-service-refusal';
import * as turnRuns from '../../agent-runs/turn-runs';
import * as ipcRegistration from '../../ipc/register';
import * as storedSendSettings from '../../lib/stored-send-settings';
import { UNRUN_MESSAGE } from '../../lib/unrun-message-refusal';
import { getWorkspaceContextService } from '../../lib/workspace-context-service';
import * as workspaceRegistry from '../../lib/workspace-registry';
import * as globalPlugins from '../../plugins/global-plugin-overlay';
import { initiatingBridge } from '../daemon-chat-main-hosted-bridge';
import { getDesktopCanopyRuntime } from '../desktop-runtime-access';
import * as modelDefaults from '../daemon-model-default';
import * as turnCapabilities from '../daemon-turn-capabilities';
import * as daemonOwner from '../electron-daemon-owner';
import { restartUnansweredSendsForTests } from '../paired-unanswered-sends';
import * as pairedSettings from '../paired-settings-guard';
import {
  REMOTE_SEND_FIELD_REASON,
  REMOTE_SEND_FOLDER_REASON,
  REMOTE_SEND_REVOKED_REASON,
  REMOTE_SEND_UNCONFIRMED_REASON,
  setRemoteChatSendDeps,
  type RemoteSendHost,
} from '../remote-chat-command-send';
import {
  CHAT_ID,
  COWORK,
  COWORK_FOLDER,
  LAUNCH,
  lostReply,
  ORDINARY,
  SETTINGS,
  WINDOW_CALLER,
  first,
  type Setup,
  type Window,
} from './async-question-answer-route-suite';
import { eventually, seedWorkspace } from './daemon-chat-after-commit-suite';
import {
  DEVICE,
  pair,
  withDevice,
  type Device,
} from './paired-question-answer-route-suite';

const SEND = 'core.chat.message.send';
let sentCount = 0;
let currentId = '';
const PICKED: Setup = { mainHosts: true, pickedForDaemon: true };
const CLAUDE: Partial<PersistedChatTab> = {
  providerType: 'claude',
  model: 'claude-sonnet-4-6',
};
const CODEX: Partial<PersistedChatTab> = {
  providerType: 'codex',
  model: 'gpt-5.3-codex',
};
const ON_CODEX: Setup = { ...PICKED, tab: CODEX };
const AGENTS = [
  ['Claude', CLAUDE],
  ['Codex', CODEX],
] as const;
const PLUGINS = {
  collectionIds: ['collection-1'],
  pluginRefs: [],
  skillRefs: [],
};
const rule = (
  behavior: 'allow' | 'deny',
): NonNullable<PersistedChatTab['sessionApprovalRules']>[number] => ({
  id: `rule-${behavior}`,
  behavior,
  target: { kind: 'command', pattern: 'git push' },
  createdAt: '2026-12-20T00:00:00.000Z',
  origin: 'prompt',
});
const CREDITS = {
  active: true,
  scope: 'persistent',
  activatedAt: 1,
} as const;
const NOTE = { id: 'note-1', text: 'The folder of this chat moved.' };
const MENTION = {
  displayPath: 'docs/release-notes.md',
  absolutePath: '/repo/docs/release-notes.md',
  repoName: 'Repo',
};

const message = (
  extra: Partial<Extract<ChatCommand, { type: 'chat.send_message' }>> = {},
): ChatCommand => ({
  type: 'chat.send_message',
  chatId: CHAT_ID,
  userMessageId: currentId,
  text: 'Fix the build.',
  ...extra,
});

const runs = ({ sent }: Window): object[] =>
  sent.map(({ messageId, by }) => ({ messageId, by }));
const ranOnce = (): object[] => [{ messageId: currentId, by: 'daemon' }];

const showsNotRun = async ({ repository }: Window): Promise<boolean> => {
  const { messages } = await repository.page(ORDINARY, CHAT_ID);
  return messages.some(({ id }) => id === unsentPromptErrorId(currentId));
};

const LOSSES: readonly (readonly [string, (device: Device) => void, string])[] =
  [
    [
      'was removed',
      (device): void => device.unpair(),
      REMOTE_SEND_REVOKED_REASON,
    ],
    [
      'belongs to a session this run of the app does not hold',
      (device): void => device.close(),
      REMOTE_SEND_REVOKED_REASON,
    ],
    [
      'cannot be checked',
      (): void => {
        throw new Error('The app did not answer.');
      },
      DEVICE_START_UNCONFIRMED,
    ],
  ];

export function registerPairedDirectSendRouteSuite(): void {
  describe("a paired device's own message to a project chat starts in core-daemon (CAN-9910)", () => {
    let inMain: ChatSendMessageRequest[] = [];

    const setUp = (
      runsInMain?: boolean,
      host: Partial<RemoteSendHost> = {},
    ): void => {
      inMain = [];
      currentId = `device-message-${(sentCount += 1)}`;
      setRemoteChatSendDeps({
        host: {
          ...(runsInMain !== undefined && {
            runsInMain: (): Promise<boolean> => Promise.resolve(runsInMain),
          }),
          prepareModel: (send) => Promise.resolve(send),
          terminalDriven: () => Promise.resolve(false),
          stopsBackgroundWork: () => Promise.resolve(false),
          prepare: (send) => {
            inMain.push(send);
            return Promise.resolve({ disposition: 'dispatched' });
          },
          ...host,
        },
      });
      jest
        .spyOn(workspaceRegistry, 'getWorkspaceType')
        .mockReturnValue('single-repo');
      jest
        .spyOn(globalPlugins, 'resolveEffectiveChatPluginSelections')
        .mockResolvedValue({
          collectionIds: [],
          pluginRefs: [],
          skillRefs: [],
        });
      jest
        .spyOn(daemonOwner, 'unservedTurnBilling')
        .mockResolvedValue(undefined);
    };

    let unansweredIn: string;
    beforeEach(async () => {
      unansweredIn = await mkdtemp(join(tmpdir(), 'canopy-paired-direct-'));
      await restartUnansweredSendsForTests(join(unansweredIn, 'sends.json'));
      setUp();
    });
    afterEach(async () => {
      setRemoteChatSendDeps(null);
      jest.restoreAllMocks();
      await rm(unansweredIn, { recursive: true, force: true });
    });

    const press = (
      window: Window,
      { sender }: Pick<Device, 'sender'>,
      command = message(),
    ): Promise<string> => window.press(command, undefined, { from: sender });

    it.each(AGENTS)(
      'runs once for %s with the files it names and what the chat holds: plugins, approval rules, notes and approval mode',
      async (_agent, tab) => {
        await withDevice(
          {
            ...PICKED,
            takesFiles: true,
            tab: {
              ...tab,
              pluginSelections: PLUGINS,
              sessionApprovalRules: [rule('allow'), rule('deny')],
              pendingSystemInstructions: [NOTE],
            },
          },
          async (window, device) => {
            const capabilities = jest
              .spyOn(turnCapabilities, 'capabilitiesForDaemonTurn')
              .mockResolvedValue({ skills: [], plugins: [], unprepared: [] });
            expect(
              await press(
                window,
                device,
                message({ fileReferences: [MENTION] }),
              ),
            ).toBe('applied');
            if (tab.providerType === 'claude')
              expect(capabilities.mock.calls[0]?.[0]).toMatchObject({
                provider: 'claude',
                selections: PLUGINS,
              });
            expect(runs(window)).toEqual(ranOnce());
            const [turn] = window.sent;
            expect(turn?.text).toContain(NOTE.text);
            expect(turn?.text).toContain('release-notes.md');
            const [params, ...others] = window.params(SEND) as object[];
            expect(others).toEqual([]);
            expect(params).toMatchObject({
              remoteBridge: {
                controllerDeviceId: DEVICE,
                bridgeId: device.sender.id,
              },
              pendingSystemInstructionIds: [NOTE.id],
              hostAttachments: { fileReferences: [MENTION] },
              launchIntent: {
                approval: { mode: 'auto' },
                billing: { from: 'composer', choice: { kind: 'default' } },
              },
            });
            expect(await window.attempt(currentId)).toMatchObject({
              deviceStart: 'message',
              state: 'accepted',
            });
            const { tabsFile } = await window.repository.getState(ORDINARY, {
              chatIds: [CHAT_ID],
            });
            expect(tabsFile.tabs[0]).toMatchObject({
              pluginSelections: PLUGINS,
              sessionApprovalRules: [{ id: 'rule-allow' }, { id: 'rule-deny' }],
            });
            expect(tabsFile.tabs[0]?.messages).toContainEqual(
              expect.objectContaining({ id: currentId, remoteInput: true }),
            );
            expect(inMain).toEqual([]);
          },
        );
      },
    );

    it('stays in the app while the chat has a gap, and starts in core-daemon once it has none', async () => {
      const cases: readonly (readonly [Setup, boolean])[] = [
        [
          { mainHosts: true, codexMisses: 'load_more_tools', tab: CODEX },
          false,
        ],
        [{ mainHosts: true, tab: CODEX }, true],
        [ON_CODEX, true],
        [{ tab: { ...CODEX, deferredToolsAllowed: false } }, true],
        [
          {
            ...PICKED,
            tab: {
              providerType: 'ollama',
              executionHarness: 'codex',
              model: 'ollama-qwen3',
              approvalMode: 'full-access',
              sessionApprovalRules: [rule('deny')],
            },
          },
          false,
        ],
      ];
      for (const [setup, picked] of cases) {
        setUp(setup.mainHosts === true);
        await withDevice(setup, async (window, device) => {
          expect(await press(window, device)).toBe('applied');
          expect(runs(window)).toEqual(picked ? ranOnce() : []);
          expect(inMain.map((send) => send.remoteInput)).toEqual(
            picked ? [] : [true],
          );
        });
      }
    });

    it.each(
      [
        ['a browser or a phone', false],
        ["another computer's window", true],
      ].flatMap(([from, oneWindow]) =>
        (['ask', 'auto', 'full-access'] as const).map(
          (mode) => [from, mode, oneWindow] as [string, typeof mode, boolean],
        ),
      ),
    )(
      'CAN-9909: runs the first message that %s sends to a new chat with no saved agent, in approval mode %s',
      async (_from, approvalMode, oneWindow) => {
        setRemoteChatSendDeps({
          host: {
            prepareModel: (send) => Promise.resolve(send),
            terminalDriven: () => Promise.resolve(false),
            stopsBackgroundWork: () => Promise.resolve(false),
          },
        });
        await withDevice(
          {
            mainHosts: true,
            offersServed: false,
            defaultAgent: 'claude',
            defaultModel: 'claude-sonnet-4-6',
            tab: { providerType: undefined, approvalMode },
          },
          async (window, device) => {
            expect(await press(window, device)).toBe('applied');
            await eventually(async () =>
              expect(await window.attempt(currentId)).toMatchObject({
                state: expect.stringMatching(
                  /^(accepted|rejected)$/,
                ) as unknown,
              }),
            );
            expect(await window.attempt(currentId)).toMatchObject({
              state: 'accepted',
            });
            expect(runs(window)).toEqual(ranOnce());
            expect(window.params(SEND)).toMatchObject([
              {
                mainHosted: true,
                pairedSender: {
                  controllerDeviceId: DEVICE,
                  bridgeId: device.sender.id,
                },
                launchIntent: {
                  model: { selectedModelId: null },
                  approval: { mode: approvalMode },
                },
              },
            ]);
            expect((await window.messages()).inChat).toEqual([currentId]);
          },
          { oneWindow },
        );
      },
      30_000,
    );

    it.each([
      ['claude', 'claude-sonnet-4-6'],
      ['codex', 'gpt-5.4'],
    ] as const)(
      'CAN-9909: runs what a device sends to a new chat on %s in order, the next one while the first works and another once the chat is free',
      async (defaultAgent, defaultModel) => {
        setRemoteChatSendDeps({
          host: {
            prepareModel: (send) => Promise.resolve(send),
            terminalDriven: () => Promise.resolve(false),
            stopsBackgroundWork: () => Promise.resolve(false),
          },
        });
        await withDevice(
          {
            mainHosts: true,
            offersServed: false,
            defaultAgent,
            defaultModel,
            tab: { providerType: undefined },
          },
          async (window, device) => {
            const ids = ['first', 'while-busy', 'when-free'].map(
              (name) => `${currentId}-${name}`,
            );
            const sendNext = async (userMessageId = ''): Promise<void> =>
              expect(
                await press(window, device, message({ userMessageId })),
              ).toBe('applied');
            const started = (count: number): Promise<void> =>
              eventually(async () => {
                expect(await window.messages()).toMatchObject({ waiting: [] });
                expect(runs(window)).toEqual(
                  ids
                    .slice(0, count)
                    .map((messageId) => ({ messageId, by: 'daemon' })),
                );
              });
            const reaches = (status: string): Promise<void> =>
              eventually(async () => {
                const { runtimeByChatId } = await window.repository.getState(
                  ORDINARY,
                  { chatIds: [CHAT_ID] },
                );
                expect(runtimeByChatId[CHAT_ID]?.status).toBe(status);
              });
            await sendNext(ids[0]);
            await started(1);
            await reaches('streaming');
            await sendNext(ids[1]);
            expect((await window.messages()).waiting).toHaveLength(1);
            expect(runs(window)).toHaveLength(1);
            window.endDaemonTurn(ids[0] ?? '');
            await started(2);
            window.endDaemonTurn(ids[1] ?? '');
            await reaches('completed');
            await sendNext(ids[2]);
            await started(3);
          },
        );
      },
      30_000,
    );

    it.each([
      ["this computer's own window", false, 'claude'],
      ["this computer's own window, naming no agent,", false, undefined],
      ["a device's full window", true, 'claude'],
    ] as const)(
      'CAN-9909: runs the first message typed in %s in a new chat with no saved agent or model',
      async (_from, paired, executionHarness) => {
        const { registerChatHandlers } = await import('../../ipc/chat');
        await withDevice(
          {
            mainHosts: true,
            offersServed: false,
            defaultAgent: 'claude',
            defaultModel: 'claude-sonnet-4-6',
            tab: { providerType: undefined, approvalMode: 'full-access' },
          },
          async (window, device) => {
            jest
              .spyOn(refusals, 'assertBackgroundServiceReachable')
              .mockResolvedValue(undefined);
            jest
              .spyOn(modelDefaults, 'answerDaemonModelDefault')
              .mockResolvedValue({
                status: 'model.default',
                selection: { provider: 'claude', model: 'claude-sonnet-4-6' },
              });
            const runtime = getDesktopCanopyRuntime();
            if (!runtime) throw new Error('Expected the runtime');
            registerChatHandlers(
              {
                getMainWindow: () => null,
                getAppAdvisorWindow: () => null,
              } as never,
              {
                dispatcher: runtime,
                resolveCaller: () => (paired ? device.caller : WINDOW_CALLER),
              } as never,
            );
            const handler = jest
              .mocked(ipcRegistration.registerIpcHandler)
              .mock.calls.findLast(
                ([channel]) => channel === IPC_CHANNELS.chatSendMessage,
              )?.[1];
            if (!handler) throw new Error('No handler for a typed message');
            const own = { id: 42, isDestroyed: (): boolean => false };
            await expect(
              Reflect.apply(handler, undefined, [
                { sender: paired ? device.sender : own },
                {
                  ...ORDINARY,
                  chatId: CHAT_ID,
                  userMessageId: currentId,
                  text: 'Fix the build.',
                  approvalMode: 'full-access',
                  deferredToolsAllowed: true,
                  executionHarness,
                  composerOwner:
                    getWorkspaceContextService().identityGeneration(),
                },
              ]),
            ).resolves.toEqual({ disposition: 'dispatched' });
            await eventually(async () =>
              expect(await window.attempt(currentId)).toMatchObject({
                state: expect.stringMatching(
                  /^(accepted|rejected)$/,
                ) as unknown,
              }),
            );
            expect(await window.attempt(currentId)).toMatchObject({
              state: 'accepted',
            });
            expect(runs(window)).toEqual(ranOnce());
            const [params] = window.params(SEND) as object[];
            expect(params && 'mainHosted' in params).toBe(paired);
          },
        );
      },
      30_000,
    );

    it('CAN-9909: starts in core-daemon once, in a Full access Codex chat that also denies a command, and keeps the deny for its turn', async () => {
      const tab: Partial<PersistedChatTab> = {
        ...CODEX,
        approvalMode: 'full-access',
        sessionApprovalRules: [rule('allow'), rule('deny')],
      };
      await withDevice({ ...PICKED, tab }, async (window, device) => {
        expect(await press(window, device)).toBe('applied');
        expect(runs(window)).toEqual(ranOnce());
        expect(window.params(SEND)).toMatchObject([
          { launchIntent: { approval: { mode: 'full-access' } } },
        ]);
        expect(await window.attempt(currentId)).toMatchObject({
          deviceStart: 'message',
          state: 'accepted',
        });
        const { tabsFile } = await window.repository.getState(ORDINARY, {
          chatIds: [CHAT_ID],
        });
        expect(tabsFile.tabs[0]?.sessionApprovalRules).toMatchObject([
          { id: 'rule-allow' },
          { id: 'rule-deny' },
        ]);
        expect(inMain).toEqual([]);
      });
    });

    it('routes a paired Cowork message once to the chosen host (worker)', async () => {
      setUp(true, {
        folderAway: () => Promise.resolve(false),
        onChatsAgent: (send) => Promise.resolve(send),
      });
      jest.spyOn(workspaceRegistry, 'isCoworkWorkspace').mockReturnValue(true);
      await withDevice(
        { mainHosts: true, tab: CODEX },
        async (window, device) => {
          window.on(
            SETTINGS,
            async (params, real) => ({
              ...CoreChatHostedTurnSettingsGetResultSchema.parse(
                await real(params),
              ),
              coworkTurnHost: 'worker',
            }),
            Infinity,
          );
          expect(await press(window, device)).toBe('applied');
          expect(runs(window)).toEqual(ranOnce());
          expect(inMain).toEqual([]);
        },
      );
    });

    it.each<
      [string, typeof COWORK, Partial<PersistedChatTab>, string, boolean]
    >([
      [
        'refuses it, and saves nothing, in the home scope',
        COWORK,
        CODEX,
        COWORK_WORKSPACE_FILE_ROOT_ID,
        false,
      ],
      [
        'refuses it, and saves nothing, on Auto while the Claude set-up check gives no answer',
        COWORK_FOLDER,
        { ...CODEX, modelSelectionMode: 'auto' },
        COWORK_WORKSPACE_FILE_ROOT_ID,
        false,
      ],
      [
        'runs it once in a folder of its own',
        COWORK_FOLDER,
        CODEX,
        'root-a',
        true,
      ],
    ])(
      "answers a device's message to a Codex Cowork chat with what core-daemon does: %s",
      async (_what, scope, tab, rootId, started) => {
        setRemoteChatSendDeps({
          host: {
            prepareModel: (send) => Promise.resolve(send),
            onChatsAgent: (send) => Promise.resolve(send),
            terminalDriven: () => Promise.resolve(false),
            stopsBackgroundWork: () => Promise.resolve(false),
            folderAway: () => Promise.resolve(false),
          },
        });
        jest
          .spyOn(workspaceRegistry, 'isCoworkWorkspace')
          .mockReturnValue(true);
        await withDevice(
          {
            mainHosts: true,
            offersServed: false,
            tab,
            prepare: (dataRoot) =>
              seedWorkspace(dataRoot, COWORK_FOLDER, 'cowork'),
          },
          async (window, device) => {
            jest
              .spyOn(turnRuns, 'findWorkerRoot')
              .mockResolvedValue({ id: rootId, path: '' });
            expect(await press(window, device)).toBe(
              started ? 'applied' : `rejected: ${UNRUN_MESSAGE}`,
            );
            expect(await window.messages()).toEqual({
              inChat: started ? [currentId] : [],
              waiting: [],
            });
            expect(runs(window)).toEqual(started ? ranOnce() : []);
            const { messages } = await window.repository.page(scope, CHAT_ID);
            expect(messages.map(({ id }) => id)).not.toContain(
              unsentPromptErrorId(currentId),
            );
            if (!started) expect(await window.attempt(currentId)).toEqual({});
          },
          { scope },
        );
      },
    );

    it('CAN-9909: hands a paired Cowork message on Auto to core-daemon, which chooses the model', async () => {
      setUp(true, {
        folderAway: () => Promise.resolve(false),
        onChatsAgent: (send) => Promise.resolve(send),
      });
      jest.spyOn(workspaceRegistry, 'isCoworkWorkspace').mockReturnValue(true);
      await withDevice(
        { mainHosts: true, tab: { ...CODEX, modelSelectionMode: 'auto' } },
        async (window, device) => {
          const asked: unknown[] = [];
          window.on(
            SETTINGS,
            async (params, real) => {
              asked.push(Reflect.get(Object(params), 'coworkTurn'));
              return {
                ...CoreChatHostedTurnSettingsGetResultSchema.parse(
                  await real(params),
                ),
                coworkTurnHost: 'worker',
              };
            },
            Infinity,
          );
          await press(window, device);
          expect(asked).toContainEqual({
            agent: 'codex',
            automatic: true,
            leavesOwedHistory: true,
            claudeFolder: null,
          });
          expect(window.params(SEND)[0]).toMatchObject({
            messageId: currentId,
            launchIntent: { modelSelectionMode: 'auto' },
          });
          expect(inMain).toEqual([]);
        },
      );
    });

    it.each([
      ['starts', 'in core-daemon', false],
      ["doesn't start", 'while its folder is missing', true],
    ])('%s a message to a Cowork chat %s', async (_starts, _where, away) => {
      const onChatsAgent = jest.fn((send: ChatSendMessageRequest) =>
        Promise.resolve(send),
      );
      setUp(true, { folderAway: () => Promise.resolve(away), onChatsAgent });
      jest.spyOn(workspaceRegistry, 'isCoworkWorkspace').mockReturnValue(true);
      await withDevice(ON_CODEX, async (window, device) => {
        expect(await press(window, device)).toBe(
          away ? `rejected: ${REMOTE_SEND_FOLDER_REASON}` : 'applied',
        );
        expect(onChatsAgent).toHaveBeenCalledTimes(1);
        expect(runs(window)).toEqual(away ? [] : ranOnce());
        expect(inMain).toEqual([]);
      });
    });

    it.each<
      [
        string,
        Partial<PersistedChatTab>,
        Partial<ChatSendMessageRequest>,
        object,
      ]
    >([
      [
        'AI Credits',
        { aiCreditsRouting: CREDITS },
        { subscriptionBillingOverride: true },
        { kind: 'ai_credits', scope: 'persistent', activatedAt: 1 },
      ],
      [
        'the subscription',
        { subscriptionBillingOverride: true },
        { aiCreditsRouting: CREDITS, subscriptionBillingOverride: false },
        { kind: 'subscription' },
      ],
    ])(
      'is paid with %s when the chat holds that, whatever the request names',
      async (_payer, held, named, choice) => {
        setUp(undefined, {
          withStoredSendSettings: async (send) => ({
            ...(await storedSendSettings.withStoredSendSettings(send)),
            ...named,
          }),
        });
        await withDevice(
          { ...PICKED, tab: { ...CLAUDE, ...held } },
          async (window, device) => {
            expect(await press(window, device)).toBe('applied');
            expect(window.params(SEND)).toMatchObject([
              { launchIntent: { billing: { from: 'composer', choice } } },
            ]);
            expect(runs(window)).toEqual(ranOnce());
          },
        );
      },
    );

    it('saves nothing when what the chat pays with can no longer be read', async () => {
      let readable = true;
      setUp(undefined, {
        bridge: (canCommit) => {
          readable = false;
          return initiatingBridge(canCommit);
        },
      });
      await withDevice(
        { ...PICKED, tab: { ...CLAUDE, subscriptionBillingOverride: true } },
        async (window, device) => {
          window.on(
            SETTINGS,
            async (params, real) => {
              const read = CoreChatHostedTurnSettingsGetResultSchema.parse(
                await real(params),
              );
              if (readable || !read.chat) return read;
              const { subscriptionBillingOverride: _choice, ...settings } =
                read.chat.settings;
              void _choice;
              return {
                ...read,
                chat: {
                  ...read.chat,
                  settings,
                  unreadable: ['subscriptionBillingOverride'],
                },
              };
            },
            Infinity,
          );
          expect(await press(window, device)).toMatch(/^rejected: /);
          expect(readable).toBe(false);
          expect((await window.messages()).inChat).toEqual([]);
          expect(window.params(SEND)).toEqual([]);
        },
      );
    });

    it('runs for a phone, which never says that it knows Persistent effort', async () => {
      await withDevice(ON_CODEX, async (window) => {
        const phone = await pair(DEVICE, false, true);
        expect(await press(window, phone)).toBe('applied');
        expect(runs(window)).toEqual(ranOnce());
        phone.close();
      });
    });

    it("runs a plain message of another computer's window, and saves nothing of one that names a file or a setting", async () => {
      await withDevice(
        ON_CODEX,
        async (window, device) => {
          for (const extra of [
            { fileReferences: [MENTION] },
            { planMode: true },
          ])
            expect(await press(window, device, message(extra))).toBe(
              `rejected: ${REMOTE_SEND_FIELD_REASON}`,
            );
          expect((await window.messages()).inChat).toEqual([]);
          expect(await press(window, device)).toBe('applied');
          expect(runs(window)).toEqual(ranOnce());
        },
        { oneWindow: true },
      );
    });

    it('saves the settings a message names before it starts, and starts nothing when they are not saved', async () => {
      await withDevice({ ...PICKED, tab: CLAUDE }, async (window, device) => {
        const save = jest.spyOn(pairedSettings, 'sendHeldPairedSettings');
        save.mockImplementation(({ commandId }) =>
          Promise.resolve({ commandId, revision: 0, outcome: 'rejected' }),
        );
        const planned = message({ planMode: true });
        expect(await press(window, device, planned)).toMatch(/^rejected: /);
        expect((await window.messages()).inChat).toEqual([]);
        save.mockImplementation(async ({ commandId }) => {
          expect(window.params(SEND)).toEqual([]);
          await window.change({ planMode: true });
          return { commandId, revision: 0, outcome: 'applied' };
        });
        expect(await press(window, device, planned)).toBe('applied');
        expect(window.params(SEND)).toMatchObject([
          { launchIntent: { mode: { planMode: true } } },
        ]);
        expect(runs(window)).toEqual(ranOnce());
      });
    });

    it('changes no setting for a message that a lock taken meanwhile refuses', async () => {
      const LOCKED = 'This worktree is being split.';
      const locks = [null, LOCKED];
      setUp(undefined, { splitLocked: () => locks.shift() ?? null });
      await withDevice({ ...PICKED, tab: CLAUDE }, async (window, device) => {
        const save = jest.spyOn(pairedSettings, 'sendHeldPairedSettings');
        save.mockImplementation(async ({ commandId }) => {
          await window.change({ planMode: true });
          return { commandId, revision: 0, outcome: 'applied' };
        });
        const chat = async (): Promise<unknown> =>
          (await window.repository.getState(ORDINARY, { chatIds: [CHAT_ID] }))
            .tabsFile.tabs[0];
        const before = await chat();
        const planned = message({ planMode: true });
        expect(await press(window, device, planned)).toBe(
          `rejected: ${LOCKED}`,
        );
        expect(locks).toEqual([]);
        expect(save).not.toHaveBeenCalled();
        expect(await chat()).toEqual(before);
        expect(window.params(SEND)).toEqual([]);
        expect(await press(window, device, planned)).toBe('applied');
        expect(save).toHaveBeenCalledTimes(1);
        expect(runs(window)).toEqual(ranOnce());
      });
    });

    it.each(LOSSES)(
      'saves nothing when the pairing %s before the save',
      async (_how, lose, reason) => {
        await withDevice(ON_CODEX, async (window, device) => {
          window.daemon.beforePairingCheck = (): void => lose(device);
          expect(await press(window, device)).toBe(`rejected: ${reason}`);
          expect(await window.messages()).toEqual({ inChat: [], waiting: [] });
          expect(window.params(LAUNCH)).toEqual([]);
          expect(runs(window)).toEqual([]);
        });
      },
    );

    it.each(LOSSES)(
      'starts nothing and shows the message as not run when the pairing %s after the save, also for a repeat',
      async (_how, lose) => {
        await withDevice(ON_CODEX, async (window, device) => {
          window.on(
            LAUNCH,
            first(() => {
              window.daemon.beforePairingCheck = (): void => lose(device);
            }),
          );
          expect(await press(window, device)).toMatch(/^rejected: /);
          expect((await window.messages()).inChat).toEqual([currentId]);
          expect(await showsNotRun(window)).toBe(true);
          expect(await window.attempt(currentId)).toMatchObject({
            deviceStart: 'message',
            state: 'rejected',
          });
          const again = await pair();
          expect(await press(window, again)).toMatch(/^rejected: /);
          expect(runs(window)).toEqual([]);
          again.close();
        });
      },
    );

    it('ends a saved message whose app is gone before the start, and a repeat from a new session starts nothing', async () => {
      await withDevice(
        { ...ON_CODEX, deviceStartLimitMs: 200 },
        async (window, device) => {
          window.on(
            LAUNCH,
            () => Promise.reject(new Error('The app quit.')),
            Infinity,
          );
          expect(await press(window, device)).toContain(
            REMOTE_SEND_UNCONFIRMED_REASON,
          );
          expect((await window.messages()).inChat).toEqual([currentId]);
          await eventually(async () =>
            expect(await showsNotRun(window)).toBe(true),
          );
          window.on(LAUNCH);
          const again = await pair();
          expect(await press(window, again)).toMatch(/^rejected: /);
          expect(runs(window)).toEqual([]);
          again.close();
        },
      );
    });

    it('refuses a device that core-daemon lists for other projects, before the save and before the start', async () => {
      let projects: readonly string[] | undefined = ['another-project'];
      let readable = true;
      const setup: Setup = {
        ...ON_CODEX,
        deviceProjects: () => {
          if (!readable) throw new Error("The list can't be read.");
          return projects;
        },
      };
      await withDevice(setup, async (window, device) => {
        expect(await press(window, device)).toBe(
          `rejected: ${DEVICE_START_PROJECT_REFUSED}`,
        );
        readable = false;
        expect(await press(window, device)).toBe(
          `rejected: ${DEVICE_START_UNCONFIRMED}`,
        );
        expect((await window.messages()).inChat).toEqual([]);
        readable = true;
        projects = [ORDINARY.projectId];
        window.on(
          LAUNCH,
          first(() => {
            projects = [];
          }),
        );
        expect(await press(window, device)).toMatch(/^rejected: /);
        expect(await showsNotRun(window)).toBe(true);
        expect(runs(window)).toEqual([]);
        projects = [ORDINARY.projectId];
        expect(
          await press(window, device, message({ userMessageId: 'next' })),
        ).toBe('applied');
        expect(runs(window)).toEqual([{ messageId: 'next', by: 'daemon' }]);
      });
    });

    it('shows a message as not run when its start is refused, and says so again for a repeat', async () => {
      await withDevice(ON_CODEX, async (window, device) => {
        window.daemon.blocked = true;
        expect(await press(window, device)).toMatch(/^rejected: /);
        expect(await showsNotRun(window)).toBe(true);
        window.daemon.blocked = false;
        expect(await press(window, device)).toMatch(/^rejected: /);
        expect(runs(window)).toEqual([]);
      });
    });

    it.each<[string, object, RegExp]>([
      [
        'may have reached the chat when another request holds its key',
        {},
        new RegExp(REMOTE_SEND_UNCONFIRMED_REASON),
      ],
      [
        'was not sent when the refusal names its reason',
        {
          code: 'core.chat.turn.launch.refused',
          details: { reason: 'not_admitted' },
        },
        /^rejected: /,
      ],
    ])(
      'CAN-9909: says that a message %s, and starts nothing',
      async (_what, named, told) => {
        await withDevice(ON_CODEX, async (window, device) => {
          window.on(SEND, () =>
            Promise.reject(
              new CanopyOperationError({
                kind: 'conflict',
                message: 'This idempotency key was used with other parameters.',
                retry: { kind: 'never' },
                ...named,
              }),
            ),
          );
          expect(await press(window, device)).toMatch(told);
          expect(runs(window)).toEqual([]);
        });
      },
    );

    it.each([
      ['save', SEND],
      ['start', LAUNCH],
    ])(
      'is one turn when it is sent twice, also after nobody confirmed its %s',
      async (_step, operation) => {
        await withDevice(ON_CODEX, async (window, device) => {
          window.on(operation, lostReply, Infinity);
          expect(await press(window, device)).toContain(
            REMOTE_SEND_UNCONFIRMED_REASON,
          );
          window.on(operation);
          const answers = await Promise.all([
            press(window, device),
            press(window, device),
          ]);
          expect(answers).toEqual([
            expect.stringMatching(/applied$/),
            expect.stringMatching(/applied$/),
          ]);
          expect(await press(window, device)).toBe('already_applied');
          expect(runs(window)).toEqual(ranOnce());
          expect((await window.messages()).inChat).toEqual([currentId]);
        });
      },
    );
  });
}
