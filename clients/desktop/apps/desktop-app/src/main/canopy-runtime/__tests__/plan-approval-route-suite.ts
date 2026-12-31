import { UNRUN_MESSAGE } from '../../lib/unrun-message-refusal';
import {
  daemonPlanSend,
  startPairedPlanOnDaemon,
} from '../../services/plan-daemon-send';
import { PlanSendAttempt, runPlanSendAttempt } from '../plan-send-attempt';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { planExploreFilePathUnder } from '@canopy/core-runtime/node/plans/plan-file-sync';
import { TURN_MODEL_POLICY_BLOCKED_MESSAGE } from '@canopy/core-runtime/node/agent/turn-model-policy';
import {
  createPlanEngine,
  trackedPlansFileUnder,
} from '@canopy/core-runtime/node/plans';
import type {
  ChatCommand,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { daemonChatPlanApprovals } from '../../../../../core-daemon/src/chat-plan-approvals';
import * as chatRefusals from '../../lib/chat-send-refusals';
import * as paths from '../../lib/paths';
import * as planFile from '../../lib/plan-system-instructions';
import * as storedSends from '../../lib/stored-send-settings';
import { getWorkspaceContextService } from '../../lib/workspace-context-service';
import * as workspaceRegistry from '../../lib/workspace-registry';
import * as creditsRouting from '../../agents/ai-credits-routing';
import * as userCredentials from '../../agents/user-supplied-credential';
import * as globalPlugins from '../../plugins/global-plugin-overlay';
import { createCoreChatSettingsHost } from '../../services/chat-settings-host';
import { PICKED_ROUTE } from '../chat-send-route-facts';
import { setCoreChatSettingsHost } from '../core-chat-command-adapter';
import * as daemonAccess from '../electron-daemon-access';
import * as daemonOwner from '../electron-daemon-owner';
import * as pairedSettings from '../paired-settings-guard';
import {
  REMOTE_SEND_REVOKED_REASON,
  setRemoteChatSendDeps,
} from '../remote-chat-command-send';
import {
  CHAT_ID,
  LAUNCH,
  lostReply,
  ORDINARY,
  SETTINGS,
  settingsHold,
  OWN_KEY,
  TRACKER,
  WINDOW_CALLER,
  withWindow,
  type Scope,
  type Setup,
  type Window,
} from './async-question-answer-route-suite';
import { seedWorkspace } from './daemon-chat-after-commit-suite';
import { pair, type Device } from './paired-question-answer-route-suite';

const COWORK_FOLDER: Scope = {
  projectId: 'cowork-folder-plan',
  worktreeId: '00000000-0000-4000-8000-000000003166',
};
const SEND = 'core.chat.message.send';
const PLAN = { planId: 'plan-1', revisionNumber: 1 };
const REQUEST = 'review-1';
const BUSY = 'The plan implementation target is unavailable or busy.';
const POINTER = {
  id: 'plan-file-location:plan-1',
  text: 'The plan is a file.',
};
const PLANNED: Partial<PersistedChatTab> = {
  providerType: 'codex',
  model: 'gpt-5.3-codex',
  approvalMode: 'ask',
  planMode: true,
  pendingPlanExit: { source: 'codex', plan: 'Do it.' },
  pendingPlanExitRequestId: REQUEST,
  trackedPlanId: PLAN.planId,
  trackedPlanSource: 'codex',
  trackedPlanReviewStatus: 'pending',
  latestRevisionNumber: PLAN.revisionNumber,
};
const ROUTES = [
  ['core-daemon', { tab: { deferredToolsAllowed: false } }, 'daemon'],
  [
    'core-daemon with tools enabled',
    { tab: { deferredToolsAllowed: true } },
    'daemon',
  ],
  ['core-daemon, with its tools on,', { mainHosts: true }, 'daemon'],
] as const;
const IN_DAEMON: Setup = ROUTES[0][1];

const approve: ChatCommand = {
  type: 'chat.patch_tab_settings',
  tabId: CHAT_ID,
  patch: {
    pendingPlanExit: null,
    pendingPlanExitRequestId: null,
    planMode: false,
    trackedPlanReviewStatus: 'approved',
  },
  expectedPendingPlanExitRequestId: REQUEST,
  expectedTrackedPlanRevision: PLAN,
};
const start = (
  userMessageId = 'plan-turn-1',
  approval = false,
): ChatCommand => ({
  type: 'chat.send_message',
  chatId: CHAT_ID,
  userMessageId,
  text: 'Approved',
  ...(approval && { planReviewApproval: { ...PLAN, requestId: REQUEST } }),
  trackedPlanImplementation: {
    ...PLAN,
    userMessageId,
    startedAt: '2026-12-26T00:00:00.000Z',
  },
});

interface PlanWindow extends Window {
  readonly tab: () => Promise<PersistedChatTab>;
  readonly updatePlan: (change: object) => Promise<void>;
  readonly pressFrom: (device: Device, command: ChatCommand) => Promise<string>;
}

async function withPlan(
  { tab, ...setup }: Setup,
  run: (window: PlanWindow) => Promise<void>,
  scope: Scope = ORDINARY,
): Promise<void> {
  let plans: ReturnType<typeof createPlanEngine> | undefined;
  const engine = (): NonNullable<typeof plans> => {
    if (!plans) throw new Error('Expected the plan store');
    return plans;
  };
  const source = tab?.trackedPlanSource ?? 'codex';
  await withWindow(
    scope,
    {
      ...setup,
      tab: { ...PLANNED, ...tab },
      prepare: async (dataRoot) => {
        await setup.prepare?.(dataRoot);
        plans = createPlanEngine({
          statePath: ({ projectId, worktreeId }) =>
            trackedPlansFileUnder(dataRoot, projectId, worktreeId),
        });
        await plans.create({
          ...scope,
          id: PLAN.planId,
          source,
          content: 'Do it.',
          reviewStatus: 'pending',
        } as never);
        const file = planExploreFilePathUnder(dataRoot, {
          ...scope,
          planId: PLAN.planId,
        });
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, 'Do it.');
      },
      planApprovals: (dataRoot) =>
        daemonChatPlanApprovals({
          dataRoot,
          caller: WINDOW_CALLER,
          dispatcher: () =>
            ({
              instruction: async (
                _name: string,
                params: { planId: string; reviewStatus: 'approved' },
              ) => ({
                plan: await engine().update({
                  ...scope,
                  planId: params.planId,
                  reviewStatus: params.reviewStatus,
                }),
              }),
            }) as never,
        }),
    },
    async (window) => {
      const readTab = async (): Promise<PersistedChatTab> => {
        const { tabsFile } = await window.repository.getState(scope, {
          chatIds: [CHAT_ID],
        });
        const found = tabsFile.tabs.find(({ id }) => id === CHAT_ID);
        if (!found) throw new Error('Expected the chat');
        return found;
      };
      setCoreChatSettingsHost(
        createCoreChatSettingsHost({
          withChatSettingsLock: (_target, work) => work(),
          readTab,
          effects: {
            planMode: () => Promise.resolve(),
            thinkingLevel: () => Promise.resolve(),
            speed: () => Promise.resolve(),
          },
          changeModel: () => Promise.reject(new Error('Unexpected change')),
          applyModel: () => Promise.resolve(),
        }),
      );
      await run({
        ...window,
        press: (command, commandId) =>
          window.press(command, commandId, {
            composerOwner: getWorkspaceContextService().identityGeneration(),
          }),
        tab: readTab,
        pressFrom: ({ sender }, command) =>
          window.press(command, undefined, { from: sender }),
        updatePlan: async (change) => {
          await engine().update({
            ...scope,
            planId: PLAN.planId,
            ...change,
          });
        },
      });
    },
  ).finally(() => setCoreChatSettingsHost(null));
}

const approveBoth = async (window: PlanWindow): Promise<void> => {
  expect(await window.press(approve)).toBe('applied');
  await window.updatePlan({ reviewStatus: 'approved' });
};
const runs = ({ sent }: Window): object[] =>
  sent.map(({ messageId, by }) => ({ messageId, by }));
const intents = (window: Window): Record<string, never>[] =>
  window
    .params(SEND)
    .map((params) => Reflect.get(params as object, 'launchIntent') as never);

function pickDaemon(): void {
  jest
    .spyOn(storedSends, 'withStoredSendSettings')
    .mockImplementation((send) =>
      Promise.resolve({ ...send, [PICKED_ROUTE]: 'daemon' }),
    );
  jest.spyOn(storedSends, 'assertDaemonCanRun').mockResolvedValue();
}

export function registerPlanApprovalRouteSuite(): void {
  describe('a plan this computer approves starts its turn where its chat runs (CAN-3166)', () => {
    beforeEach(() => {
      jest
        .spyOn(workspaceRegistry, 'getWorkspaceType')
        .mockImplementation((id) =>
          id === COWORK_FOLDER.projectId ? 'cowork' : 'single-repo',
        );
      jest
        .spyOn(workspaceRegistry, 'isCoworkWorkspace')
        .mockImplementation((id) => id === COWORK_FOLDER.projectId);
      jest
        .spyOn(planFile, 'buildPlanFileSystemInstruction')
        .mockResolvedValue(POINTER);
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
      jest
        .spyOn(daemonOwner, 'chatTurnPayer')
        .mockResolvedValue('subscription');
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it.each(['paired', 'revoked', 'lost window'])(
      'starts an approved plan from a paired device only with current authority: %s',
      async (state) => {
        let checks = 0;
        const pairedPlan = {
          paired: (): boolean => ++checks === 1 || state !== 'revoked',
          fullWindow: (): boolean => false,
        };
        await withPlan({ ...IN_DAEMON, pairedPlan }, async (window) => {
          await approveBoth(window);
          const command = start();
          if (
            command.type !== 'chat.send_message' ||
            !command.trackedPlanImplementation
          )
            throw new Error('Expected the approved plan');
          const attempt = new PlanSendAttempt(
            command.userMessageId,
            { trackedPlanImplementation: command.trackedPlanImplementation },
            state === 'lost window',
          );
          const send = await daemonPlanSend(
            {
              ...ORDINARY,
              chatId: CHAT_ID,
              userMessageId: command.userMessageId,
              text: command.text,
              model: 'gpt-5.3-codex',
              providerType: 'codex',
              deferredToolsAllowed: false,
              planMode: false,
              [PICKED_ROUTE]: 'daemon',
            },
            PLAN.planId,
          );
          const press = runPlanSendAttempt(attempt, () =>
            startPairedPlanOnDaemon(send, attempt, {
              bridge: {
                controllerDeviceId: 'phone-1',
                bridgeId: 7,
                ownerInstance: '00000000-0000-4000-8000-000000000304',
              },
              canCommit: () => true,
              beforeSave: () => Promise.resolve(),
            }),
          );
          if (state !== 'paired') {
            await expect(press).rejects.toThrow();
            expect(runs(window)).toEqual([]);
            expect(
              (await window.tab()).trackedPlanImplementation ?? null,
            ).toBeNull();
            return;
          }
          await press;
          expect(runs(window)).toEqual([
            { messageId: 'plan-turn-1', by: 'daemon' },
          ]);
          expect((await window.tab()).messages).toContainEqual(
            expect.objectContaining({ id: 'plan-turn-1', remoteInput: true }),
          );
          expect((await window.tab()).trackedPlanImplementation).toMatchObject(
            PLAN,
          );
          expect(checks).toBeGreaterThan(1);
        });
      },
    );

    describe('CAN-9909: from a paired device', () => {
      const MENTION = {
        displayPath: 'docs/release-notes.md',
        absolutePath: '/repo/docs/release-notes.md',
        repoName: 'Repo',
      };
      const inMain = jest.fn(() =>
        Promise.resolve({ disposition: 'dispatched' as const }),
      );
      let paired = true;
      let count = 0;
      let messageId = '';
      beforeEach(() => {
        paired = true;
        messageId = `device-plan-${(count += 1)}`;
        inMain.mockClear();
        setRemoteChatSendDeps({
          host: {
            runsInMain: () => Promise.resolve(true),
            prepareModel: (send) => Promise.resolve(send),
            onChatsAgent: (send) => Promise.resolve(send),
            terminalDriven: () => Promise.resolve(false),
            stopsBackgroundWork: () => Promise.resolve(false),
            folderAway: () => Promise.resolve(false),
            prepare: inMain,
          },
        });
      });
      afterEach(() => setRemoteChatSendDeps(null));

      const withApproved = (
        setup: Setup,
        run: (window: PlanWindow, device: Device) => Promise<void>,
        scope?: Scope,
      ): Promise<void> =>
        withPlan(
          {
            mainHosts: true,
            takesFiles: true,
            pairedPlan: { paired: () => paired, fullWindow: () => false },
            ...setup,
          },
          async (window) => {
            if (scope) pickDaemon();
            await approveBoth(window);
            const device = await pair();
            try {
              await run(window, device);
            } finally {
              device.close();
            }
          },
          scope,
        );
      const inCowork: Setup = {
        prepare: (dataRoot) => seedWorkspace(dataRoot, COWORK_FOLDER, 'cowork'),
      };
      const attached: string[] = [];
      const withAttachment: Setup = {
        prepare: async (dataRoot) => {
          const folder = join(dataRoot, 'attachments');
          jest
            .spyOn(paths, 'getWorktreeAttachmentsDir')
            .mockReturnValue(folder);
          const file = join(folder, 'plan-notes.txt');
          await writeFile(file, 'Notes for the plan.');
          attached.splice(0, attached.length, file);
        },
      };
      const saveSettings = (
        window: PlanWindow,
        outcome: 'applied' | 'rejected',
      ): jest.SpyInstance =>
        jest
          .spyOn(pairedSettings, 'sendHeldPairedSettings')
          .mockImplementation(async ({ commandId }) => {
            expect(window.params(SEND)).toEqual([]);
            if (outcome === 'applied')
              await window.change({ thinkingLevel: 'low' });
            return { commandId, revision: 0, outcome };
          });

      it.each<[string, Setup, Scope | undefined, Partial<ChatCommand>, object]>(
        [
          [
            'with a mentioned file',
            {},
            undefined,
            { fileReferences: [MENTION] },
            { hostAttachments: { fileReferences: [MENTION] } },
          ],
          [
            'with an attached file',
            withAttachment,
            undefined,
            { attachmentPaths: attached },
            { hostAttachments: { attachmentPaths: attached } },
          ],
          [
            'with a setting it saves first',
            {},
            undefined,
            { modelConfig: { thinkingLevel: 'low' } },
            { launchIntent: { model: { thinkingLevel: 'low' } } },
          ],
          ['in Cowork', inCowork, COWORK_FOLDER, {}, {}],
          [
            'in Cowork on Auto, on the model of the chat',
            { ...inCowork, tab: { modelSelectionMode: 'auto' } },
            COWORK_FOLDER,
            {},
            { launchIntent: { model: { selectedModelId: PLANNED.model } } },
          ],
        ],
      )(
        'starts an approved plan in core-daemon %s',
        async (_with, setup, scope, extra, sent) => {
          await withApproved(
            setup,
            async (window, device) => {
              const save = saveSettings(window, 'applied');
              const command = { ...start(messageId), ...extra } as ChatCommand;
              expect(await window.pressFrom(device, command)).toBe('applied');
              expect(save).toHaveBeenCalledTimes(
                'modelConfig' in extra ? 1 : 0,
              );
              expect(runs(window)).toEqual([{ messageId, by: 'daemon' }]);
              expect(window.params(SEND)).toMatchObject([
                { trackedPlanImplementation: PLAN, ...sent },
              ]);
              expect(intents(window)[0]).not.toHaveProperty(
                'modelSelectionMode',
              );
              expect(inMain).not.toHaveBeenCalled();
              expect(await window.pressFrom(device, command)).toBe(
                'already_applied',
              );
              expect(runs(window)).toHaveLength(1);
            },
            scope,
          );
        },
      );

      it('starts nothing when the setting is not saved, or the device lost access before or after it was', async () => {
        const command = {
          ...start(messageId),
          modelConfig: { thinkingLevel: 'low' },
        } as ChatCommand;
        await withApproved({}, async (window, device) => {
          saveSettings(window, 'rejected');
          expect(await window.pressFrom(device, command)).toMatch(
            /^rejected: /,
          );
          const save = saveSettings(window, 'applied');
          save.mockImplementation(({ commandId }: { commandId: string }) => {
            device.unpair();
            paired = false;
            return Promise.resolve({
              commandId,
              revision: 0,
              outcome: 'applied',
            });
          });
          expect(await window.pressFrom(device, command)).toBe(
            `rejected: ${REMOTE_SEND_REVOKED_REASON}`,
          );
          save.mockClear();
          expect(await window.pressFrom(device, command)).toBe(
            `rejected: ${REMOTE_SEND_REVOKED_REASON}`,
          );
          expect(save).not.toHaveBeenCalled();
          expect(window.params(SEND)).toEqual([]);
          expect(runs(window)).toEqual([]);
          expect((await window.messages()).inChat).toEqual([]);
          expect(inMain).not.toHaveBeenCalled();
        });
      });
    });

    it('keeps the review open when the daemon lacks a required tool', async () => {
      await withPlan(
        { mainHosts: true, codexMisses: 'load_more_tools' },
        async (window) => {
          expect(await window.press(approve)).toBe(
            'rejected: ' + UNRUN_MESSAGE,
          );
          expect(await window.press(start())).toBe(
            'conflict: ' + UNRUN_MESSAGE,
          );
          expect(runs(window)).toEqual([]);
          expect(window.params(SEND)).toEqual([]);
          expect((await window.messages()).inChat).toEqual([]);
          expect((await window.tab()).trackedPlanReviewStatus).toBe('pending');
          expect(
            (await window.tab()).trackedPlanImplementation ?? null,
          ).toBeNull();
        },
      );
    });

    it.each(ROUTES)(
      '%s runs it once, out of plan mode and in the approval mode of the chat, however often it is pressed',
      async (_route, setup, by) => {
        await withPlan(setup, async (window) => {
          await approveBoth(window);
          const press = (): Promise<string> => window.press(start(), 'press-1');
          const answers = await Promise.all([press(), press()]);
          expect(answers).toEqual([
            expect.stringMatching(/applied$/),
            expect.stringMatching(/applied$/),
          ]);
          expect(await window.press(start(), 'press-2')).toBe(
            'already_applied',
          );
          expect(runs(window)).toEqual([{ messageId: 'plan-turn-1', by }]);
          expect((await window.messages()).inChat).toEqual(['plan-turn-1']);
          const saved = await window.tab();
          expect(saved.planMode).not.toBe(true);
          expect(saved).toMatchObject({
            trackedPlanReviewStatus: 'approved',
            trackedPlanImplementation: {
              ...PLAN,
              userMessageId: 'plan-turn-1',
            },
          });
          expect(intents(window)[0]).toMatchObject({
            approval: { mode: 'ask' },
            mode: { planMode: false },
          });
        });
      },
    );

    it.each([
      ['hold one core-daemon keeps from Codex', OWN_KEY],
      ['cannot be read', undefined],
    ] as const)(
      'never runs in core-daemon while variables of the Settings %s',
      async (_which, variables) => {
        await withPlan(IN_DAEMON, async (window) => {
          settingsHold(variables);
          expect(await window.press(approve)).toMatch(
            /environment variables from your Settings/,
          );
          expect((await window.tab()).trackedPlanReviewStatus).toBe('pending');
          settingsHold([]);
          await approveBoth(window);
          settingsHold(variables);
          expect(await window.press(start())).toMatch(
            /environment variables from your Settings/,
          );
          expect(runs(window)).toEqual([]);
          expect(window.params(SEND)).toEqual([]);
        });
      },
    );

    it.each([
      ['hold one core-daemon keeps from Codex', OWN_KEY],
      ['cannot be read', undefined],
    ] as const)(
      'keeps an approved plan unstarted when the app alone has the variables and they %s',
      async (_which, variables) => {
        await withPlan({ ...IN_DAEMON, mainHosts: true }, async (window) => {
          settingsHold(variables);
          expect(await window.press(approve)).toMatch(
            variables
              ? UNRUN_MESSAGE
              : /environment variables from your Settings/,
          );
          expect((await window.tab()).trackedPlanReviewStatus).toBe('pending');
          expect(runs(window)).toEqual([]);
          expect(window.params(SEND)).toEqual([]);
          settingsHold([]);
          await approveBoth(window);
          settingsHold(OWN_KEY);
          expect(await window.press(start())).toBe(
            'conflict: ' + UNRUN_MESSAGE,
          );
          expect(runs(window)).toEqual([]);
          expect((await window.messages()).inChat).toEqual([]);
          expect(
            (await window.tab()).trackedPlanImplementation ?? null,
          ).toBeNull();
          settingsHold([]);
          expect(await window.press(start('plan-turn-2'))).toMatch(/applied$/);
          expect(runs(window)).toEqual([
            { messageId: 'plan-turn-2', by: 'daemon' },
          ]);
        });
      },
    );

    it('runs in core-daemon with variables of the Settings that core-daemon gives its agent', async () => {
      await withPlan(IN_DAEMON, async (window) => {
        settingsHold(TRACKER);
        await approveBoth(window);
        expect(await window.press(start())).toMatch(/applied$/);
        expect(runs(window)).toEqual([
          { messageId: 'plan-turn-1', by: 'daemon' },
        ]);
      });
    });

    it.each([SEND, LAUNCH])(
      'core-daemon runs it once when the answer to %s is lost',
      async (operation) => {
        await withPlan(IN_DAEMON, async (window) => {
          await approveBoth(window);
          window.on(operation, lostReply);
          expect(await window.press(start())).toMatch(/applied$/);
          expect(runs(window)).toEqual([
            { messageId: 'plan-turn-1', by: 'daemon' },
          ]);
        });
      },
    );

    it('never says nothing was sent when the launch reply is lost and the chat then cannot be read', async () => {
      await withPlan(IN_DAEMON, async (window) => {
        await approveBoth(window);
        let reads = 0;
        window.on(LAUNCH, async (params, real) => {
          await real(params);
          window.on(
            SETTINGS,
            () => {
              reads += 1;
              throw new Error('The connection closed.');
            },
            100,
          );
          throw new Error('The connection closed.');
        });
        expect(await window.press(start())).toBe('unknown');
        expect(reads).toBeGreaterThan(0);
        expect(runs(window)).toEqual([
          { messageId: 'plan-turn-1', by: 'daemon' },
        ]);
      });
    });

    it('still shows what core-daemon answers when it is asked again', async () => {
      await withPlan(IN_DAEMON, async (window) => {
        await approveBoth(window);
        window.on(LAUNCH, () => {
          window.daemon.blocked = true;
          throw new Error('The connection closed.');
        });
        expect(await window.press(start())).toBe(
          `conflict: ${TURN_MODEL_POLICY_BLOCKED_MESSAGE}`,
        );
        expect(runs(window)).toEqual([]);
        expect((await window.tab()).trackedPlanImplementation ?? null).toBe(
          null,
        );
      });
    });

    it('core-daemon does not run it again after a restart', async () => {
      await withPlan(IN_DAEMON, async (window) => {
        await approveBoth(window);
        expect(await window.press(start())).toBe('applied');
        await window.restartDaemon();
        await window.press(start(), 'after-restart');
        expect(runs(window)).toHaveLength(1);
        expect((await window.messages()).inChat).toEqual(['plan-turn-1']);
      });
    });

    it('asks core-daemon for the right to name a plan only for a plan', async () => {
      await withPlan(IN_DAEMON, async (window) => {
        await approveBoth(window);
        const opened = jest.spyOn(
          daemonAccess.getElectronDaemonConnections(),
          'get',
        );
        const grants = (): unknown[] =>
          opened.mock.calls.flatMap(([caller]) =>
            caller.clientInstanceId === 'electron-main:chat-messaging' &&
            caller.grants.includes('core.chat.agentSend')
              ? [caller]
              : [],
          );
        const { electronDaemonChatMessagingWrites } =
          await import('../daemon-chat-messaging-route');
        const plain = {
          scope: {
            workspaceId: ORDINARY.projectId,
            worktreeId: ORDINARY.worktreeId,
          },
          commandId: 'typed-command',
          _meta: { idempotencyKey: 'typed-command' },
          chatId: CHAT_ID,
          messageId: 'typed-1',
          text: 'Hello',
        };
        const attempt = {
          markReached: jest.fn(),
          markDispatched: jest.fn(),
        } as never;
        await electronDaemonChatMessagingWrites.send(plain, attempt);
        expect(opened).toHaveBeenCalled();
        expect(grants()).toEqual([]);
        await expect(
          electronDaemonChatMessagingWrites.send(
            {
              ...plain,
              commandId: 'plan-command',
              _meta: { idempotencyKey: 'plan-command' },
              messageId: 'plan-turn-1',
              trackedPlanImplementation: {
                ...PLAN,
                userMessageId: 'plan-turn-1',
                startedAt: '2026-12-26T00:00:00.000Z',
              },
            },
            attempt,
          ),
        ).resolves.toMatchObject({ outcome: expect.any(String) as string });
        expect(grants()).toHaveLength(1);
      });
    });

    it('keeps the review open while core-daemon runs a turn of the chat', async () => {
      await withPlan(IN_DAEMON, async (window) => {
        await window.seed({
          type: 'runtime.patched',
          chatId: CHAT_ID,
          runtime: { status: 'streaming', queuedMessageIds: [] },
        });
        expect(await window.press(approve)).toBe(`rejected: ${BUSY}`);
        expect(await window.tab()).toMatchObject({
          planMode: true,
          pendingPlanExitRequestId: REQUEST,
          trackedPlanReviewStatus: 'pending',
        });
        expect(runs(window)).toEqual([]);
      });
    });

    it('starts nothing when the plan changed after it was approved', async () => {
      await withPlan(IN_DAEMON, async (window) => {
        await approveBoth(window);
        await window.updatePlan({ content: 'Do something else.' });
        expect(await window.press(start())).toBe(
          'conflict: The saved plan changed. Request a new proposal before implementing it.',
        );
        expect(runs(window)).toEqual([]);
        expect((await window.messages()).inChat).toEqual([]);
      });
    });

    it('names who pays and every note the chat owes its agent', async () => {
      const owed = { id: 'moved', text: 'The folder moved.' };
      await withPlan(
        {
          tab: {
            ...IN_DAEMON.tab,
            pendingSystemInstructions: [owed, POINTER],
          },
        },
        async (window) => {
          await approveBoth(window);
          expect(await window.press(start())).toBe('applied');
          expect(intents(window)[0]).toMatchObject({
            billing: {
              from: 'composer',
              displayed: 'subscription',
              choice: { kind: 'default' },
            },
          });
          const [params] = window.params(SEND) as {
            pendingSystemInstructionIds?: string[];
          }[];
          expect(
            [...(params?.pendingSystemInstructionIds ?? [])].sort(),
          ).toEqual([owed.id, POINTER.id].sort());
        },
      );
    });

    it('refuses a chat that picks its model itself before the plan is approved', async () => {
      await withPlan(
        { tab: { ...IN_DAEMON.tab, modelSelectionMode: 'auto' } },
        async (window) => {
          pickDaemon();
          expect(await window.press(approve)).toBe(
            'rejected: Chats that choose their model automatically cannot start a plan on the background service yet. Choose a model, then try again.',
          );
          expect(await window.tab()).toMatchObject({
            planMode: true,
            trackedPlanReviewStatus: 'pending',
          });
        },
      );
    });

    it.each([
      ['own_key', 'Your own API key'],
      ['app_token', 'The Claude sign-in token this app was started with'],
    ] as const)(
      'refuses what core-daemon cannot be paid with before the plan is approved: %s',
      async (unserved, payer) => {
        await withPlan(IN_DAEMON, async (window) => {
          pickDaemon();
          jest
            .spyOn(daemonOwner, 'unservedTurnBilling')
            .mockResolvedValue(unserved);
          expect(await window.press(approve)).toBe(
            `rejected: ${payer} cannot pay for a plan on the background service yet. Choose another provider for this chat, then try again.`,
          );
          expect((await window.tab()).trackedPlanReviewStatus).toBe('pending');
        });
      },
    );

    it.each([
      ['the payer could not be confirmed', false],
      ['the check itself fails', true],
    ])(
      'CAN-9911: refuses a plan before it is approved when %s',
      async (_what, fails) => {
        await withPlan(IN_DAEMON, async (window) => {
          pickDaemon();
          const check = jest.spyOn(daemonOwner, 'unservedTurnBilling');
          if (fails) check.mockRejectedValue(new Error('The Agent is unread.'));
          else check.mockResolvedValue('billed_route');
          expect(await window.press(approve)).toMatch(
            /^rejected: Couldn't check what would pay for this plan/,
          );
          expect((await window.tab()).trackedPlanReviewStatus).toBe('pending');
        });
      },
    );

    it.each([
      [
        'AI Credits pay by the choice of the chat, while the app leaves them off',
        {
          aiCreditsRouting: {
            active: true,
            scope: 'persistent' as const,
            activatedAt: 1,
          },
        },
        false,
        /^rejected: Couldn't check what would pay for this plan/,
      ],
      [
        'the chat chose the subscription, while the app has AI Credits on',
        { subscriptionBillingOverride: true },
        true,
        /^rejected: The Claude sign-in token this app was started with/,
      ],
    ] as const)(
      'refuses the plan before it is approved while no core-daemon says that it can use the payer: %s',
      async (_name, chosen, creditsOn, refusal) => {
        await withPlan(
          {
            ...IN_DAEMON,
            tab: {
              ...IN_DAEMON.tab,
              providerType: 'claude',
              model: 'claude-opus-4-6',
              pendingPlanExit: { source: 'claude', plan: 'Do it.' },
              trackedPlanSource: 'claude',
              ...chosen,
            },
          },
          async (window) => {
            pickDaemon();
            jest.mocked(daemonOwner.unservedTurnBilling).mockRestore();
            jest
              .spyOn(userCredentials, 'hasUserSuppliedProviderCredential')
              .mockReturnValue(false);
            jest
              .spyOn(userCredentials, 'holdsClaudeSignInToken')
              .mockReturnValue(true);
            jest
              .spyOn(creditsRouting, 'resolveAiCreditsRoutingOverride')
              .mockImplementation((model, _harness, chat, _route, options) =>
                Promise.resolve(
                  !options?.subscriptionBillingOverride &&
                    (creditsOn || chat?.active)
                    ? { provider: 'claude', model: model ?? '', env: {} }
                    : null,
                ),
              );
            const answer = await window.press(approve);
            expect(answer).toMatch(refusal);
            expect((await window.tab()).trackedPlanReviewStatus).toBe(
              'pending',
            );
          },
        );
      },
    );

    it('approves an OpenCode plan and saves its message in one step, and gives the review back when no turn starts', async () => {
      await withPlan(
        {
          tab: {
            ...IN_DAEMON.tab,
            providerType: 'opencode',
            model: undefined,
            pendingPlanExit: { source: 'opencode', plan: 'Do it.' },
            trackedPlanSource: 'opencode',
          },
        },
        async (window) => {
          pickDaemon();
          const review = {
            planMode: true,
            pendingPlanExitRequestId: REQUEST,
            trackedPlanReviewStatus: 'pending',
          };
          window.daemon.blocked = true;
          let atLaunch: PersistedChatTab | undefined;
          window.on(LAUNCH, async (params, real) => {
            atLaunch = await window.tab();
            return real(params);
          });
          const answer = await window.press(start('plan-turn-1', true));
          expect(answer).toMatch(/^conflict: /);
          expect(atLaunch).toMatchObject({
            planMode: false,
            trackedPlanReviewStatus: 'approved',
            trackedPlanImplementation: { userMessageId: 'plan-turn-1' },
          });
          expect(runs(window)).toEqual([]);
          expect(await window.tab()).toMatchObject(review);
        },
      );
    });

    it.each([
      ['a chosen model', {}],
      ['Auto', { modelSelectionMode: 'auto' }],
    ] as const)(
      'runs in core-daemon for a Cowork folder on %s once the picker sends the chat there, on the model of the chat',
      async (_on, choice) => {
        await withPlan(
          {
            ...IN_DAEMON,
            tab: { deferredToolsAllowed: false, ...choice },
            prepare: (dataRoot) =>
              seedWorkspace(dataRoot, COWORK_FOLDER, 'cowork'),
          },
          async (window) => {
            pickDaemon();
            await approveBoth(window);
            expect(await window.press(start())).toBe('applied');
            expect(runs(window)).toEqual([
              { messageId: 'plan-turn-1', by: 'daemon' },
            ]);
            expect(intents(window)[0]).toMatchObject({
              model: { selectedModelId: PLANNED.model },
            });
            expect(intents(window)[0]).not.toHaveProperty('modelSelectionMode');
            expect(await window.tab()).toMatchObject({
              model: PLANNED.model,
              ...choice,
            });
          },
          COWORK_FOLDER,
        );
      },
    );

    it('leaves no route note behind when the app keeps the plan', async () => {
      await withPlan({ mainHosts: true }, async (window) => {
        await approveBoth(window);
        await window.press(start());
        expect(
          chatRefusals.routeNoteOf({
            ...ORDINARY,
            chatId: CHAT_ID,
            userMessageId: 'plan-turn-1',
          }),
        ).toBeUndefined();
      });
    });
  });
}
