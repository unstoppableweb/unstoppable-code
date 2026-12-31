import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CHAT_AUTOMATION_JOB,
  chatAutomationToPipeline,
} from '@canopy/desktop-shared/lib/chat-automation-conversion';
import type {
  ChatCommand,
  ChatTabPluginSelections,
  ChatUpdatePluginsRequest,
  ChatCommandExecutionOptions,
  ChatCommandResult,
  ChatSendMessageRequest,
  ChatTabMetadataPatch,
  ApprovalRule,
  PersistedChatTab,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
} from '@canopy/protocol/chat-targets';
import type {
  BotModeOrigins,
  StoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import type * as DaemonPlanListModule from '../../../../../core-daemon/src/chat-host-plan-review-list';
import type { DispatchChatCommandOptions } from '../core-chat-command-adapter';
import { pluginPatchOnStored } from '../daemon-chat-window-plugins';
import { admittedLifecycle } from '../daemon-chat-lifecycle-route';
import { DEFAULT_BOT_MODE_GATE_DEPS } from '../../app-advisor/bot-mode-gate';
import * as BotRollout from '../../bots/bot-modes-rollout';
import * as MainLogging from '../../lib/main-process-logging';
import * as BackgroundContext from '../../services/background-execution-context';
import * as AuthorizationFacts from '../../services/chat-authorization-facts';
import { updateDaemonChatPlugins } from '../daemon-chat-sessions-route';
import { remoteBridgeCaller } from '../desktop-ipc-caller';
import {
  CHAT,
  COWORK,
  MULTI,
  PRIMARY,
  REPO,
  REVIEW,
  WINDOW,
  daemonChatHooks,
  posix,
  withDaemonChats,
  type ChatScope,
  type DaemonChats,
  type DaemonTurnWorker,
} from './daemon-chat-harness';
import * as AgentSession from '@canopy/core-runtime/node/agent/session';
import * as GatewayModels from '@canopy/execution-engine/lib/gateway-model-availability';
import * as AgentSecrets from '@canopy/core-runtime/node/agent/secrets';
import { TOOLS_ON_GAPS } from '@canopy/core-runtime/node/agent/tools-on-turns';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { evaluateApproval } from '@canopy/desktop-shared/lib/approval-engine';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_CHAT_PERSONAL_TURN_REVISION,
  CORE_CHAT_MESSAGE_SEND_AUTOMATION_DISPATCH_REVISION,
  CORE_CHAT_MESSAGE_SEND_CLAUDE_LOGIN_REVISION,
  CORE_CHAT_MESSAGE_SEND_LIMITED_TURNS_REVISION,
  CORE_CHAT_MESSAGE_SEND_PROJECT_STARTERS_REVISION,
  CORE_CHAT_TURN_LAUNCH_AGENT_TURN_REVISION,
  CORE_CHAT_TURN_LAUNCH_PROMPT_WRITTEN_REVISION,
  CoreChatTurnLaunchParamsSchema,
  type CoreChatCopilotTurn,
  WORKER_AGENT_HOST_REQUEST_SCHEMA_REVISIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { TrustedSendCaller } from '../../agent-messaging/send-orchestration';
import { parseSendAgentMessageInputs } from '@canopy/execution-engine/pipelines/host-send-agent-message';
import type {
  PipelineHostActionControls,
  PipelineHostActionResult,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import {
  attemptsInChat,
  getScheduledMessagesForChat,
  withoutAttempts,
  type ScheduledQueuedMessage,
} from '../../../renderer/src/lib/worktreeSessionPromptAutomations';
import * as SenderContext from '../../agent-messaging/sender-context';
import * as TurnRuns from '../../agent-runs/turn-runs';
import * as ApprovalRuleSources from '../../approvals/approval-rule-sources';
import { getChatStateCommandPort } from '../../ipc/chat-state';
import * as ChatTabsReader from '../../lib/chat-tabs-reader';
import * as ApprovalAuthority from '../../lib/chat-turn-approval-authority';
import * as CommittedChatScope from '../../lib/committed-chat-scope';
import * as ModelPolicy from '../../lib/model-policy-state';
import * as ResolveWorktree from '../../lib/resolve-worktree';
import * as TurnSessionReuse from '../../lib/turn-session-reuse';
import {
  beginWorktreeGitSetup,
  endWorktreeGitSetup,
} from '../../lib/worktree-git-setup';
import * as GlobalPluginOverlay from '../../plugins/global-plugin-overlay';
import {
  getUnconfirmedAgentSendsFilePath,
  installDesktopWorktreeRowSource,
} from '../../lib/paths';
import { serveAgentSends } from '../../services/agent-chat-daemon-send';
import { connectAgentSendRoute } from '../../services/agent-send-route';
import {
  noteAgentSend,
  resetUnconfirmedAgentSendsForTests,
  settleLeftAgentSends,
} from '../../services/unconfirmed-agent-sends';
import * as UnstartedSend from '../unstarted-send';
import { runLiveSendStep } from '../../pipelines/live-send-steps';
import { AUTOMATION_CHAT_WAIT } from '../../services/automation-chat-turns';
import { ChatSendCommitRefusedError } from '../../services/chat-dispatch-authorization';
import type { ChatServiceOptions } from '../../services/chat-service';
import * as TurnOutcome from '../../services/daemon-chat-turn-outcome';
import * as MainHostedHostChat from '../../services/main-hosted-host-chat';
import {
  AgentChatSendAttempt,
  AgentTurnUnconfirmedError,
  pendingAgentSendIn,
  runAgentChatSendAttempt,
  stopPendingAgentSend,
} from '../agent-chat-send-attempt';
import {
  SENT_UNATTENDED,
  type ChatSendRouteFacts,
} from '../chat-send-route-facts';
import { readDaemonTurnAuthority } from '../daemon-app-tool-approvals';
import { runAsVerifiedAgentSend } from '../daemon-host-send-trust';
import * as InitialTitle from '../daemon-chat-initial-title';
import { refused } from '../daemon-chat-main-hosted-bridge';
import {
  createMainHostedPeer,
  desktopPeer,
  type MainHostedPeer,
} from '../daemon-chat-main-hosted-peer';
import {
  endDaemonSendWaits,
  REPLAY_PROBE_ROOT_ID,
} from '../daemon-chat-send-launch';
import * as DaemonChatSession from '../daemon-chat-session';
import * as SendLaunch from '../daemon-chat-send-launch';
import * as MessageLookup from '../daemon-chat-message-lookup';
import * as DesktopRuntime from '../desktop-runtime';
import * as HostedSettings from '../daemon-chat-hosted-turn-settings';
import * as DaemonOwner from '../electron-daemon-owner';
import * as DaemonHealth from '../electron-daemon-health';
import { DaemonDiagnosticsOutbox } from '../daemon-observability-diagnostics-route';
import * as SettingsVariables from '../settings-agent-variables';
import * as TurnCapabilities from '../daemon-turn-capabilities';
import { REMOTE_SEND_FIELD_REASON } from '../remote-chat-command-send';
import { registerClaudeForkToolAnswersSuite } from './claude-fork-tool-answers-suite';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { registerChatHandlers } from '../../ipc/chat';
import * as IpcRegister from '../../ipc/register';
import * as CodexAvailability from '../../codex/codex-executable-availability';
import * as PluginService from '../../plugins/plugin-service';
import * as ConfigPaths from '../../pipelines/config-paths';
import * as BridgeWindow from '../../remote-control/host/bridge-window';
import type * as ChatService from '../../services/chat-service';
import type * as AgentScheduleSend from '../../automations/agent-schedule-send';
import type * as AgentModelStore from '../../agents/agent-model-store';
import type { AgentModelDefinition } from '@canopy/execution-engine/types/agent-models';
import {
  registerDaemonChatHarnessSwitchRouteSuite,
  USED_CHAT,
  wireContinue,
} from './daemon-chat-harness-switch-route-suite';

const RUN_AT = '2099-01-01T09:00:00.000Z';

const PHONE = {
  ...WINDOW,
  principalId: 'remote-device:phone',
  clientInstanceId: 'remote-bridge:7',
};

const NEXT = 'next';

const only = (...collectionIds: string[]): ChatTabPluginSelections => ({
  collectionIds,
  skillRefs: [],
  pluginRefs: [],
});

const patch = (
  fields: Extract<ChatCommand, { type: 'chat.patch_tab_settings' }>['patch'],
): ChatCommand => ({
  type: 'chat.patch_tab_settings',
  tabId: CHAT,
  patch: fields,
});

const setModel = (model: string): Record<string, unknown> => ({
  type: 'chat.set_model',
  tabId: CHAT,
  model,
  providerType: 'codex',
});

const createTab = (tabId: string): ChatCommand => ({
  type: 'chat.create_tab',
  tabId,
  title: 'New chat',
  providerType: 'codex',
  model: 'gpt-5.4',
  approvalMode: 'ask',
});

const savePlugins = (
  { daemon, storedSettings }: DaemonChats,
  request: Omit<
    ChatUpdatePluginsRequest,
    'projectId' | 'worktreeId' | 'chatId'
  >,
  remote = false,
): ReturnType<typeof updateDaemonChatPlugins> =>
  updateDaemonChatPlugins(
    { ...REPO, chatId: CHAT, ...request },
    {
      route: () => 'daemon',
      platform: () => 'linux',
      session: () => Promise.resolve({ instruction: daemon } as never),
      projectDefaultsChangedSince: () => Promise.resolve(null),
      updateTerminal: () => Promise.resolve(),
      storedSettings,
      remote,
    },
  );

const reload = (
  { runtime }: DaemonChats,
  caller = { ...WINDOW, grants: ['core.chat.read' as const] },
): ReturnType<DaemonChats['runtime']['queryChatStateForLegacyIpc']> =>
  runtime.queryChatStateForLegacyIpc(
    { scope: { workspaceId: REPO.projectId, worktreeId: REPO.worktreeId } },
    { caller },
  );

function registerSettings(): void {
  it('refuses an approval mode change main did not send, before core-daemon', async () => {
    await withDaemonChats(async (chats) => {
      const { direct, dispatch, seed, sent, tab, bot } = chats;
      for (const scope of [REPO, bot, REVIEW]) {
        await seed(scope);
        for (const approvalMode of ['auto', 'full-access', 'ask'])
          await expect(
            direct(scope, `raise-${approvalMode}`, {
              type: 'chat.set_approval_mode',
              tabId: CHAT,
              approvalMode,
            }),
          ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
        await expect(
          dispatch(
            scope,
            'raise-patch',
            patch({ approvalMode: 'full-access' } as never),
          ),
        ).rejects.toThrow();
        expect(await tab(scope)).toMatchObject({ approvalMode: 'ask' });
      }
      expect(sent).not.toHaveBeenCalled();
    });
  });

  it('never takes the settings only this computer may change from another one', () => {
    const routed = (
      fields: Record<string, unknown>,
      caller: typeof WINDOW,
      origin?: 'portal',
    ): boolean =>
      admittedLifecycle(
        'core.chat.update',
        {
          ...REPO,
          commandId: 'c',
          ...(origin && { origin }),
          action: {
            type: 'chat.patch_tab_settings',
            tabId: CHAT,
            patch: { pinned: true },
            ...fields,
          },
          _meta: { idempotencyKey: 'c' },
        },
        () => 'single-repo',
        caller,
      ) !== undefined;
    for (const fields of [
      { patch: { aiCreditsRouting: null } },
      { patch: { subscriptionBillingOverride: true } },
      { patch: { billingExplicitlyChosen: true } },
      { patch: { sharedRun: null } },
      { patch: { autoArchive: true } },
      { patch: { sdkSessionId: 'thread' } },
      { patch: { globalInstructionsSnapshot: 'x' } },
      { patch: { pendingSystemInstructions: null } },
      { patch: { pendingPlanExit: null } },
      { patch: { trackedPlanReviewStatus: 'approved' } },
      { patch: { scheduledSendDraft: { runAt: RUN_AT } } },
      { patch: { pendingRevertAttachmentPath: null } },
      { expectedPendingPlanExitRequestId: 'request-1' },
    ]) {
      expect(routed(fields, WINDOW)).toBe(true);
      expect(routed(fields, PHONE)).toBe(false);
      expect(routed(fields, WINDOW, 'portal')).toBe(false);
    }
  });

  it('saves a model change once after a lost answer, and none that main refuses', async () => {
    await withDaemonChats(async (chats) => {
      const { changeModel, direct, loseAnswers, seed, sent, state } = chats;
      await seed();
      const before = await state();
      changeModel.mockResolvedValueOnce({
        commandId: 'refused',
        revision: 0,
        outcome: 'rejected',
        reason: 'Refused by main.',
      });
      await expect(
        direct(REPO, 'refused', setModel('gpt-5.4')),
      ).resolves.toMatchObject({ outcome: 'rejected' });
      expect(sent).not.toHaveBeenCalled();
      expect(await state()).toEqual(before);

      loseAnswers(1);
      await expect(
        direct(REPO, 'model', setModel('gpt-5.4')),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      const saved = await state();
      await expect(
        direct(REPO, 'model', setModel('gpt-5.4')),
      ).resolves.toMatchObject({ outcome: 'already_applied' });
      expect(changeModel).toHaveBeenCalledTimes(2);
      expect(await state()).toEqual(saved);
      expect(await chats.tab()).toMatchObject({ model: 'gpt-5.4' });
    });
  });

  it('answers a save core-daemon never got as a failure, and a reused command ID as a conflict', async () => {
    await withDaemonChats(async (chats) => {
      const { direct, dispatch, loseRequests, mainCommand, seed, tab } = chats;
      await seed();
      loseRequests(1);
      await expect(
        dispatch(REPO, 'raise', {
          type: 'chat.set_approval_mode',
          tabId: CHAT,
          approvalMode: 'full-access',
        }),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(await tab()).toMatchObject({ approvalMode: 'ask' });
      const thinking = (thinkingLevel: string): Record<string, unknown> => ({
        type: 'chat.patch_tab_settings',
        tabId: CHAT,
        patch: { modelConfig: { thinkingLevel } },
      });
      await direct(REPO, 'used', thinking('high'));
      await expect(direct(REPO, 'used', thinking('low'))).rejects.toMatchObject(
        { payload: { kind: 'conflict' } },
      );
      expect(await tab()).toMatchObject({
        modelConfig: { thinkingLevel: 'high' },
      });
      expect(mainCommand).not.toHaveBeenCalled();
    });
  });

  it('refuses a repository outside the workspace, and keeps the folder of a started chat', async () => {
    await withDaemonChats(async (chats) => {
      const { commit, dispatch, seed, tab } = chats;
      await seed(MULTI);
      const pick = (
        selectedRepoId: string | null,
        id = `pick-${String(selectedRepoId)}`,
      ): ReturnType<DaemonChats['dispatch']> =>
        dispatch(MULTI, id, patch({ selectedRepoId }));
      await expect(pick('repo-web')).resolves.toMatchObject({
        outcome: 'applied',
      });
      await expect(pick('repo-other')).resolves.toMatchObject({
        outcome: 'rejected',
      });
      await commit(MULTI, [
        {
          type: 'message.upserted',
          chatId: CHAT,
          message: {
            id: 'first',
            role: 'user',
            timestamp: 1,
            blocks: [{ type: 'text', text: 'Hello.' }],
          },
        },
      ]);
      for (const repo of ['repo-api', null])
        await expect(pick(repo)).resolves.toMatchObject({
          outcome: 'rejected',
          reason: 'The folder of a chat that has started cannot change.',
        });
      expect(await tab(MULTI)).toMatchObject({ selectedRepoId: 'repo-web' });
    });
  });
}

function registerPlugins(): void {
  const STORED = {
    pluginSelections: only('secret-pick', 'secret-too'),
    disabledGlobalPluginSelections: { collectionIds: ['secret-off'] },
    inheritedPluginDefaultsVersion: 1 as const,
    deferredToolsAllowed: false,
  };

  it('tells no other reader the stored plugins, session or approval rules', async () => {
    await withDaemonChats(async (chats) => {
      await chats.seed(REPO, {
        ...STORED,
        sdkSessionId: 'secret-session',
        sessionApprovalRules: [
          {
            id: 'secret-rule',
            behavior: 'allow',
            target: { kind: 'command', pattern: 'git status' },
            createdAt: '2026-12-21T00:00:00.000Z',
            origin: 'prompt',
          },
        ],
      });
      const { legacyResult, canonicalResult } = await reload(chats);
      expect(legacyResult.tabsFile.tabs[0]).toMatchObject(STORED);
      const window = JSON.stringify(legacyResult);
      expect(window).not.toContain('secret-session');
      expect(window).not.toContain('secret-rule');
      expect(JSON.stringify(canonicalResult)).not.toMatch(
        /secret-(pick|too|off)/,
      );
      await expect(
        reload(
          chats,
          remoteBridgeCaller({ controllerDeviceId: 'phone', bridgeId: 7 }, [
            'core.chat.read',
          ]) as never,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      await expect(
        savePlugins(
          chats,
          { pluginSelections: only('new'), basedOnChatPlugins: {} },
          true,
        ),
      ).resolves.toEqual({ pluginSelections: only('new') });
      expect(await chats.tab()).toMatchObject({
        ...STORED,
        pluginSelections: {
          collectionIds: ['secret-pick', 'secret-too', 'new'],
        },
      });
    });
  });

  it("shows a waiting plan to this computer's window alone", async () => {
    await withDaemonChats(async (chats) => {
      const waiting = {
        pendingPlanExit: { source: 'claude' as const, plan: 'secret-plan' },
        pendingPlanExitRequestId: 'secret-request',
        trackedPlanId: 'plan-1',
        trackedPlanReviewStatus: 'pending' as const,
        latestRevisionNumber: 1,
      };
      await chats.seed(REPO, { planMode: true, ...waiting });
      const { legacyResult, canonicalResult } = await reload(chats);
      expect(legacyResult.tabsFile.tabs[0]).toMatchObject(waiting);
      expect(JSON.stringify(canonicalResult)).not.toContain('secret');
      const feature = await reload(chats, {
        ...WINDOW,
        clientInstanceId: 'desktop-main:chat-state-port',
        grants: ['core.chat.read' as const],
      });
      expect(JSON.stringify(feature)).not.toContain('secret');
    });
  });

  it('saves nothing over lists a caller did not start from, or nobody could read', async () => {
    await withDaemonChats(async (chats) => {
      const { direct, failStoredSettings, seed, sent, state, tab } = chats;
      await seed(REPO, STORED);
      const before = await state();
      for (const remote of [true, false])
        for (const pluginSelections of [only('new'), only()])
          await expect(
            savePlugins(
              chats,
              { pluginSelections, disabledGlobalPluginSelections: {} },
              remote,
            ),
          ).rejects.toThrow('nothing was saved');
      const save = (
        commandId: string,
        fields: Record<string, unknown>,
      ): Promise<unknown> =>
        direct(REPO, commandId, {
          type: 'chat.patch_tab_settings',
          tabId: CHAT,
          patch: fields,
        });
      const refused = {
        outcome: 'rejected',
        reason: expect.stringContaining('nothing was saved') as unknown,
      };
      await expect(
        save('replace', { pluginSelections: only('new') }),
      ).resolves.toMatchObject(refused);
      await expect(
        save('defaults-on', {
          disabledGlobalPluginSelections: { collectionIds: [] },
        }),
      ).resolves.toMatchObject(refused);
      failStoredSettings(true);
      await expect(
        save('unread', {
          pluginSelections: only('secret-pick', 'secret-too', 'new'),
        }),
      ).resolves.toMatchObject(refused);
      await expect(
        savePlugins(chats, {
          pluginSelections: only('new'),
          basedOnChatPlugins: STORED,
        }),
      ).rejects.toThrow('nothing was saved');
      expect(sent).not.toHaveBeenCalled();
      expect(await state()).toEqual(before);
      expect(await tab()).toMatchObject(STORED);
    });
  });

  it.each(['was saved', 'never was'])(
    'keeps a change made since when a plugin choice is sent again whose first save %s',
    async (first) => {
      await withDaemonChats(async (chats) => {
        const { direct, loseAnswers, loseRequests, patch: store, tab } = chats;
        await chats.seed(REPO, { pluginSelections: only('a') });
        const save = (): Promise<unknown> =>
          direct(REPO, 'add', {
            type: 'chat.patch_tab_settings',
            tabId: CHAT,
            patch: { pluginSelections: only('a', 'new') },
            basedOnChatPlugins: { pluginSelections: only('a') },
          });
        const saved = first === 'was saved';
        (saved ? loseAnswers : loseRequests)(1);
        await expect(save()).rejects.toThrow();
        await store({
          pluginSelections: only(...(saved ? ['a', 'new'] : ['a']), 'since'),
        });
        await expect(save()).resolves.toMatchObject({
          outcome: saved ? 'already_applied' : 'applied',
        });
        expect(
          [...((await tab())?.pluginSelections?.collectionIds ?? [])].sort(),
        ).toEqual(['a', 'new', 'since']);
      });
    },
  );

  it('keeps tools off, connector owners and sign-in routes that a caller could not know', async () => {
    const plan = (
      stored: object,
      wanted: object,
      basedOnChatPlugins: object,
    ): ReturnType<typeof pluginPatchOnStored> =>
      pluginPatchOnStored(
        COWORK,
        {
          type: 'chat.patch_tab_settings',
          tabId: CHAT,
          patch: wanted,
          basedOnChatPlugins,
        },
        () =>
          Promise.resolve({
            status: 'read',
            stored,
            answered: [
              'pluginSelections',
              'disabledGlobalPluginSelections',
              'deferredToolsAllowed',
            ],
            unreadable: [],
          } as never),
      );
    const every = (...collectionIds: string[]): object => ({
      ...only(...collectionIds),
      mcpServerRefs: [],
    });
    const both = { pluginSelections: every('a', 'b') };
    const off = { ...both, deferredToolsAllowed: false };
    const on = { ...both, deferredToolsAllowed: true };
    await expect(plan(off, on, both)).resolves.toEqual({ patch: off });
    await expect(plan(off, on, off)).resolves.toEqual({ patch: on });

    const ref = (pluginName: string): object => ({
      marketplaceId: 'market',
      pluginName,
    });
    const owned = (pluginName: string): object => ({
      ...ref(pluginName),
      owner: { type: 'organization', organizationId: 'org-1' },
    });
    const refs = (...pluginRefs: object[]): object => ({
      pluginSelections: { ...every(), pluginRefs },
    });
    const routed = (...pluginRefs: object[]): object => ({
      pluginSelections: {
        ...every(),
        pluginRefs,
        mcpHttpAuthPreferences: [
          {
            target: { kind: 'standalone', serverId: 's', configId: 'c' },
            handler: 'provider',
          },
        ],
      },
    });
    await expect(
      plan(
        routed(owned('a'), owned('b')),
        refs(ref('a'), ref('c')),
        refs(ref('a'), ref('b')),
      ),
    ).resolves.toEqual({ patch: routed(owned('a'), ref('c')) });
  });
}

function registerScopes(): void {
  it('never closes, archives or forks a Bot’s Primary chat, and ends nothing of it', async () => {
    await withDaemonChats(async ({ botHome, dispatch, hooks, seed, state }) => {
      await seed(botHome, { id: PRIMARY });
      await seed(botHome, { id: 'beside' });
      const commands: ChatCommand[] = [
        { type: 'chat.close_tab', tabId: PRIMARY, mode: 'archive' },
        { type: 'chat.archive_tab', tabId: PRIMARY },
        {
          type: 'chat.close_tabs',
          targets: [
            { tabId: 'beside', mode: 'archive' },
            { tabId: PRIMARY, mode: 'archive' },
          ],
        },
        {
          type: 'chat.fork_tab',
          sourceTabId: PRIMARY,
          targetTabId: 'forked',
        },
      ];
      for (const command of commands)
        await expect(
          dispatch(botHome, `primary-${command.type}`, command),
        ).resolves.toMatchObject({
          outcome: 'rejected',
          refusal: { code: 'primary_chat_protected' },
        });
      expect(hooks.prepareClose).not.toHaveBeenCalled();
      expect(hooks.revokeClosedChatSecrets).not.toHaveBeenCalled();
      expect([...(await state(botHome)).ids].sort()).toEqual([
        'beside',
        PRIMARY,
      ]);
    });
  });

  it('archives a chat with its history and restores it, and takes the secrets of each one it closes', async () => {
    await withDaemonChats(async (chats) => {
      const { bot, dispatch, hooks, mainCommand, seed, state, tab } = chats;
      for (const scope of [COWORK, bot, REVIEW]) {
        await seed(scope, USED_CHAT);
        await seed(scope, { id: 'other' });
        const target = { ...scope, chatId: CHAT };
        await expect(
          dispatch(scope, 'archive', {
            type: 'chat.archive_tab',
            tabId: CHAT,
          }),
        ).resolves.toMatchObject({ outcome: 'applied' });
        expect((await state(scope)).archived).toEqual([CHAT]);
        expect(hooks.revokeClosedChatSecrets).toHaveBeenLastCalledWith(target);
        expect(hooks.teardownClosedChat).toHaveBeenLastCalledWith(target, {
          keepSession: false,
          archived: true,
        });
        await expect(
          dispatch(scope, 'restore', {
            type: 'chat.restore_archive',
            archiveEntryId: CHAT,
          }),
        ).resolves.toMatchObject({ outcome: 'applied', entityId: CHAT });
        expect((await tab(scope))?.messages).toHaveLength(2);
      }
      hooks.revokeClosedChatSecrets.mockClear();
      await expect(
        dispatch(REVIEW, 'discard', {
          type: 'chat.close_tab',
          tabId: CHAT,
          mode: 'discard',
        }),
      ).resolves.toMatchObject({ outcome: 'applied' });
      expect(hooks.revokeClosedChatSecrets).toHaveBeenCalledTimes(1);
      expect(await state(REVIEW)).toMatchObject({
        ids: ['other'],
        archived: [],
      });
      expect(mainCommand).not.toHaveBeenCalled();
    });
  });

  it('creates, copies and restores nothing for a Bot, task or account that is gone', async () => {
    await withDaemonChats(async (chats) => {
      const { bot, daemon, dispatch, seed, sent, setBots, state } = chats;
      await seed(bot);
      const executionOptions = (
        allowed: boolean,
        refusal: string | null = null,
      ): DispatchChatCommandOptions['executionOptions'] => ({
        canCommitCreate: () => allowed,
        verifyCanCommitCreate: () => Promise.resolve(refusal),
      });
      for (const [id, options] of [
        ['signed-out', executionOptions(false)],
        ['archived', executionOptions(true, 'Bot is archived.')],
      ] as const)
        await expect(
          dispatch(bot, id, createTab('new'), { executionOptions: options }),
        ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      expect(sent).not.toHaveBeenCalled();
      const gone = async (scope: ChatScope, label: string): Promise<void> => {
        for (const [operation, action] of [
          ['core.chat.create', createTab('new')],
          ['core.chat.create', { type: 'chat.create_file_tab', tabId: 'f' }],
          ['core.chat.fork', wireContinue(scope)],
        ] as const) {
          const commandId = `${label}-${String(action.type)}`;
          await expect(
            daemon(operation, {
              ...scope,
              commandId,
              action,
              _meta: { idempotencyKey: commandId },
            }),
          ).resolves.toMatchObject({ outcome: 'rejected' });
        }
      };
      await gone({ ...bot, worktreeId: 'task-unknown' }, 'task');
      await gone(
        {
          projectId: APP_ADVISOR_PROJECT_ID,
          worktreeId: APP_ADVISOR_WORKTREE_ID,
        },
        'legacy',
      );
      await dispatch(bot, 'archive', {
        type: 'chat.archive_tab',
        tabId: CHAT,
      });
      await setBots(false);
      await gone(bot, 'off');
      await expect(
        dispatch(bot, 'restore', {
          type: 'chat.restore_archive',
          archiveEntryId: CHAT,
        }),
      ).resolves.toMatchObject({ outcome: 'rejected' });
      await setBots(true);
      expect(await state(bot)).toMatchObject({ ids: [], archived: [CHAT] });
    });
  });

  it("opens a file of a Bot's own folder, by its root alone (CAN-9910)", async () => {
    await withDaemonChats(async (chats) => {
      const { bot, botHome, daemon, dataRoot, seed, setBots, state, tab } =
        chats;
      const advisor: ChatScope = {
        projectId: APP_ADVISOR_PROJECT_ID,
        worktreeId: 'task-advisor',
      };
      const homeOf = (projectId: string): string =>
        join(dataRoot, 'app-workspaces', projectId, 'home');
      await mkdir(homeOf(advisor.projectId), { recursive: true });
      await writeFile(
        join(homeOf(advisor.projectId), '..', 'work-entries.json'),
        JSON.stringify({
          version: 1,
          entries: [
            { id: advisor.worktreeId, createdAt: '2026-12-21T00:00:00.000Z' },
          ],
        }),
        'utf8',
      );
      await seed(bot);
      await seed(botHome, { id: PRIMARY });
      await seed(advisor);
      const open = (
        scope: ChatScope,
        tabId: string,
        fileRootId: string,
        relativePath: string,
      ): Promise<unknown> =>
        daemon('core.chat.create', {
          ...scope,
          commandId: `open-${tabId}`,
          action: {
            type: 'chat.create_file_tab',
            tabId,
            fileRef: { fileRootId, relativePath },
          },
          _meta: { idempotencyKey: `open-${tabId}` },
        });
      await writeFile(join(dataRoot, 'outside.md'), 'Secret.', 'utf8');
      for (const [index, scope] of [bot, botHome, advisor].entries()) {
        const { projectId } = scope;
        const file = join(homeOf(projectId), 'notes.md');
        await writeFile(file, '# Notes', 'utf8');
        await expect(
          open(scope, `file-${String(index)}`, projectId, 'notes.md'),
        ).resolves.toMatchObject({ outcome: 'applied' });
        expect(await tab(scope, `file-${String(index)}`)).toMatchObject({
          kind: 'file',
          filePath: file,
        });
      }
      await symlink(
        join(dataRoot, 'outside.md'),
        join(homeOf(bot.projectId), 'linked.md'),
      );
      for (const [tabId, rootId, path] of [
        ['other-bot', advisor.projectId, 'notes.md'],
        ['no-root', 'workspace', 'notes.md'],
        ['linked', bot.projectId, 'linked.md'],
      ] as const)
        await expect(open(bot, tabId, rootId, path)).rejects.toThrow();
      await setBots(false);
      await expect(
        open(bot, 'bots-off', bot.projectId, 'notes.md'),
      ).resolves.toMatchObject({ outcome: 'rejected' });
      const { ids } = await state(bot);
      for (const tabId of ['other-bot', 'no-root', 'linked', 'bots-off'])
        expect(ids).not.toContain(tabId);
    });
  });

  it("checks a plan explore chat's and a Bot's own storage before it reads, and reads nothing when it is refused", async () => {
    let loaded: typeof DaemonPlanListModule | undefined;
    await jest.isolateModulesAsync(async () => {
      loaded =
        await import('../../../../../core-daemon/src/chat-host-plan-review-list');
    });
    const listOf = (
      confine: jest.Mock,
    ): {
      readonly list: (scope: Record<string, string>) => Promise<unknown>;
      readonly getState: jest.Mock;
    } => {
      if (!loaded) throw new Error('Expected the daemon plan list module');
      const getState = jest.fn(() =>
        Promise.resolve({
          tabsFile: {
            tabs: [
              {
                id: CHAT,
                kind: 'chat',
                title: CHAT,
                createdAt: '2026-12-22T00:00:00.000Z',
                messages: [],
                pendingPlanExit: { source: 'claude', plan: 'secret-plan' },
                pendingPlanExitRequestId: 'request-1',
              },
            ],
          },
        }),
      );
      const module = loaded.createDaemonChatPlanReviewListModule({
        getRepository: () => ({ getState }) as never,
        dataRoot: '/data',
        confine,
      });
      const handler = (
        module.handlers.queries as Record<
          string,
          (params: unknown, context: unknown) => Promise<unknown>
        >
      )['core.chat.planReview.list'];
      if (!handler) throw new Error('Expected the list handler');
      return {
        list: (scope): Promise<unknown> =>
          handler(
            { scope },
            {
              requestId: 'list',
              caller: {
                ...WINDOW,
                authorityId: 'daemon',
                grants: ['core.chat.read'],
              },
              metadata: {},
              signal: new AbortController().signal,
            },
          ),
        getState,
      };
    };
    for (const workspaceId of [
      'plan-explore-chat',
      'bot--01hzzzzzzzzzzzzzzzzzzzzzzz',
    ]) {
      const scope = { workspaceId, worktreeId: 'scope-1' };
      const confine = jest.fn(() => Promise.resolve());
      const listed = await listOf(confine).list(scope);
      expect(listed).toMatchObject({ plans: [{ chatId: CHAT }] });
      expect(JSON.stringify(listed)).not.toContain('secret-plan');
      expect(confine).toHaveBeenCalledWith('/data', scope);

      const escape = jest.fn(() =>
        Promise.reject(new Error('The chat storage escapes its root.')),
      );
      const refused = listOf(escape);
      await expect(refused.list(scope)).rejects.toBeDefined();
      expect(escape).toHaveBeenCalledWith('/data', scope);
      expect(refused.getState).not.toHaveBeenCalled();
    }
  });

  it('restricts a running turn before it saves a lower mode, and saves none the turn refuses', async () => {
    const seen: string[] = [];
    let refuses = false;
    let saved = (): Promise<unknown> => Promise.resolve(undefined);
    await withDaemonChats(
      async ({ bot, dispatch, seed, tab }) => {
        saved = async (): Promise<unknown> => (await tab(bot))?.approvalMode;
        await seed(bot);
        const set = (
          approvalMode: 'ask' | 'full-access',
          commandId: string = approvalMode,
        ): ReturnType<DaemonChats['dispatch']> =>
          dispatch(bot, commandId, {
            type: 'chat.set_approval_mode',
            tabId: CHAT,
            approvalMode,
          });
        await set('full-access');
        refuses = true;
        await expect(set('ask', 'refused')).rejects.toThrow();
        expect(await saved()).toBe('full-access');
        refuses = false;
        await expect(set('ask')).resolves.toMatchObject({
          outcome: 'applied',
        });
        expect(await saved()).toBe('ask');
        expect(seen).toEqual([
          'full-access while full-access is saved',
          'ask while full-access is saved',
          'ask while ask is saved',
        ]);
      },
      {
        setLiveApprovalMode: async ({ approvalMode, lowering }) => {
          if (refuses && lowering) throw new Error('The turn goes on.');
          seen.push(`${approvalMode} while ${String(await saved())} is saved`);
        },
      },
    );
  });

  it('sends no close, archive or fork by a paired computer or portal that skips its own checks', async () => {
    await withDaemonChats(async (chats) => {
      const { bot, daemon, direct, seed, sent, state } = chats;
      for (const scope of [COWORK, bot, REVIEW]) {
        await seed(scope);
        for (const [operation, action] of [
          ['core.chat.archive', { type: 'chat.archive_tab', tabId: CHAT }],
          [
            'core.chat.delete',
            { type: 'chat.close_tab', tabId: CHAT, mode: 'archive' },
          ],
          [
            'core.chat.fork',
            { type: 'chat.fork_tab', sourceTabId: CHAT, targetTabId: NEXT },
          ],
        ] as const) {
          await expect(
            direct(scope, `phone-${operation}`, action, PHONE, operation),
          ).rejects.toThrow();
          await expect(
            daemon(operation, {
              ...scope,
              commandId: `portal-${operation}`,
              origin: 'portal',
              action,
              _meta: { idempotencyKey: `portal-${operation}` },
            }),
          ).rejects.toMatchObject({
            payload: { details: { reason: 'origin_unserved' } },
          });
        }
        expect((await state(scope)).ids).toEqual([CHAT]);
      }
      expect(sent).not.toHaveBeenCalled();
    });
  });
}

type SendCommand = Extract<ChatCommand, { type: 'chat.send_message' }>;

const NEW_CHAT = 'new';

const CREATOR: CanopyCallerDescriptor = {
  ...WINDOW,
  clientInstanceId: 'agent-chat-creation',
  interfaceKind: 'mcp',
};

const SENDER = { ...CREATOR, clientInstanceId: 'agent-chat-send' };

const MESSAGING = 'electron-main:chat-messaging';

const AGENT = {
  kind: 'project',
  projectType: 'code',
  projectId: 'ws-sender',
  taskId: 'task-sender',
  chatId: 'chat-sender',
} as const;

const create = (tabId: string): ChatCommand => ({
  type: 'chat.create_tab',
  tabId,
  title: 'Agent chat',
  providerType: 'codex',
  model: 'gpt-5.4',
  approvalMode: 'ask',
});

const asAgent = (
  { dispatch }: DaemonChats,
  scope: ChatScope,
  commandId: string,
  command: ChatCommand,
  guards: ChatCommandExecutionOptions = {},
): Promise<ChatCommandResult> =>
  dispatch(scope, commandId, command, {
    caller: CREATOR,
    executionOptions: { preserveActiveTab: true, ...guards },
  });

function registerAgentChats(): void {
  it('creates one chat behind the active one after a lost answer, and refuses another under its command', async () => {
    await withDaemonChats(async (chats) => {
      await asAgent(chats, COWORK, 'open', create('open'));
      chats.loseAnswers(1);
      await expect(
        asAgent(chats, COWORK, 'new', create(NEW_CHAT)),
      ).rejects.toThrow();
      await expect(
        asAgent(chats, COWORK, 'new', create(NEW_CHAT)),
      ).resolves.toMatchObject({
        outcome: 'already_applied',
        entityId: NEW_CHAT,
      });
      await expect(
        asAgent(chats, COWORK, 'new', create('other')),
      ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
      expect(await chats.state(COWORK)).toMatchObject({
        active: 'open',
        ids: ['open', NEW_CHAT],
      });
      expect(chats.mainCommand).not.toHaveBeenCalled();
    });
  });

  it('saves nothing once a check of main refuses', async () => {
    await withDaemonChats(async (chats) => {
      await asAgent(chats, chats.bot, 'open', create('open'));
      const before = await chats.state(chats.bot);
      chats.sent.mockClear();
      const hold = new ChatSendCommitRefusedError('The automation is held.');
      const commands: ChatCommand[] = [
        create(NEW_CHAT),
        { type: 'chat.close_tab', tabId: 'open', mode: 'discard_empty' },
      ];
      for (const command of commands) {
        await expect(
          asAgent(chats, chats.bot, command.type, command, {
            beforeCommit: () => {
              throw hold;
            },
          }),
        ).rejects.toBe(hold);
        await expect(
          asAgent(chats, chats.bot, command.type, command, {
            canCommitCreate: () => false,
          }),
        ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      }
      expect(chats.sent).not.toHaveBeenCalled();
      expect(await chats.state(chats.bot)).toEqual(before);
    });
  });

  it('gives another caller nothing for claiming to be an agent', async () => {
    await withDaemonChats(async ({ daemon, dispatch, sent, state }) => {
      const unserved = { payload: { kind: 'capability_unavailable' } };
      await expect(
        dispatch(COWORK, 'paired', create('paired'), {
          executionOptions: {
            remoteController: true,
            preserveActiveTab: true,
            canCommitCreate: () => true,
          },
        }),
      ).rejects.toMatchObject(unserved);
      await expect(
        dispatch(COWORK, 'portal', create('portal'), {
          origin: 'portal',
          executionOptions: { preserveActiveTab: true },
        }),
      ).rejects.toMatchObject(unserved);
      expect(sent).not.toHaveBeenCalled();
      await expect(
        daemon(
          'core.chat.create',
          {
            ...COWORK,
            commandId: 'from-portal',
            origin: 'portal',
            action: create('from-portal'),
            _meta: { idempotencyKey: 'from-portal' },
          },
          'electron-main:agent-chat-creation',
        ),
      ).rejects.toMatchObject({
        payload: { details: { reason: 'origin_unserved' } },
      });
      expect((await state(COWORK)).ids).toEqual([]);
    });
  });

  async function agentToolsReach(
    { runtime, state }: DaemonChats,
    failure: Error,
  ): Promise<void> {
    const gate = await import('../../services/chat-state-construction-gate');
    const adapter = await import('../core-chat-command-adapter');
    const projects = await import('../../project-discovery/owner-policy');
    const tasks = await import('../../project-discovery/chats-list');
    const targets = await import('../../project-discovery/runtime-state');
    const seeds = await import('../../remote-control/host/remote-chat-create');
    const folders = await import('../../lib/cowork-folder-guard');
    const dispatchCommand = adapter.dispatchTrustedChatCommand;
    jest.spyOn(gate, 'isChatStateConstructionAdmitted').mockReturnValue(false);
    jest.spyOn(DesktopRuntime, 'getActiveDesktopRuntime').mockReturnValue({
      daemonChatStatePort: getChatStateCommandPort(),
      isShuttingDown: () => false,
      instruction: runtime.instruction.bind(runtime),
    } as unknown as DesktopRuntime.DesktopCanopyDispatcher);
    jest.spyOn(projects, 'requireAuthorizedProject').mockResolvedValue({
      projectId: REPO.projectId,
      type: 'single-repo',
      readiness: 'ready',
    } as never);
    jest
      .spyOn(tasks, 'listDiscoverableTaskIds')
      .mockResolvedValue([REPO.worktreeId]);
    jest.spyOn(targets, 'readTaskChatTargets').mockImplementation(async () => {
      const { ids } = await state(REPO);
      return {
        tabCount: ids.length,
        targets: ids.map((chatId) => ({
          chatId,
          title: 'Chat',
          acceptsInput: true,
          reuse: { kind: 'chat', messageCount: 0 },
        })),
      } as never;
    });
    jest
      .spyOn(seeds, 'resolveRemoteCreateTabSeed')
      .mockResolvedValue({ model: 'gpt-5.4', providerType: 'codex' });
    jest
      .spyOn(SenderContext, 'revalidateAgentSenderRequest')
      .mockResolvedValue(undefined);
    jest
      .spyOn(SenderContext, 'resolveAgentSenderIdentity')
      .mockResolvedValue({ kind: 'agent' } as never);
    jest
      .spyOn(SenderContext, 'sendingTurnBotModeOrigins')
      .mockResolvedValue([]);
    jest.spyOn(SenderContext, 'buildAgentSenderRequest').mockResolvedValue({});
    jest
      .spyOn(folders, 'assertCoworkChatRootPresent')
      .mockResolvedValue(undefined);
    jest
      .spyOn(adapter, 'dispatchTrustedChatCommand')
      .mockImplementation((request, options) =>
        request.command.type === 'chat.send_message'
          ? Promise.reject(failure)
          : dispatchCommand(request, options),
      );
  }

  const STEP: TrustedSendCaller = {
    kind: 'pipeline',
    source: {
      executionId: 'run-1',
      pipelineId: 'pipeline-1',
      stepId: 'send',
      pipelineName: 'Hourly',
      owner: { kind: 'personal' },
      botModeOrigins: undefined,
    },
  };

  it('never tells an agent that its message started because it is in the chat, when nobody can say so', async () => {
    await withDaemonChats(async (chats) => {
      await chats.seed();
      const lookup = await import('../daemon-chat-message-lookup');
      const { dispatchAgentChatSend } =
        await import('../../agent-messaging/send-orchestration');
      const inChat = jest
        .spyOn(lookup, 'findDaemonChatMessage')
        .mockResolvedValue({ kind: 'saved' } as never);
      const failure = new AgentTurnUnconfirmedError();
      try {
        await agentToolsReach(chats, failure);
        await expect(
          dispatchAgentChatSend(
            {
              type: 'projects.send_message',
              projectId: REPO.projectId,
              taskId: REPO.worktreeId,
              chatId: CHAT,
              text: 'Check the build',
            },
            {
              caller: STEP,
              fixedIds: { commandId: 'step-send', userMessageId: 'step-1' },
            },
          ),
        ).rejects.toBe(failure);
        expect(inChat).not.toHaveBeenCalled();
      } finally {
        jest.restoreAllMocks();
      }
    });
  });

  async function firstMessageFails(
    chats: DaemonChats,
    failure: Error,
  ): Promise<unknown> {
    await agentToolsReach(chats, failure);
    const { dispatchAgentChatCreation } =
      await import('../../agent-messaging/creation-orchestration');
    return dispatchAgentChatCreation(
      {
        type: 'projects.create_task_chat',
        projectId: REPO.projectId,
        taskId: REPO.worktreeId,
        initialMessage: 'Check the build',
      },
      {
        caller: STEP,
        newChatSeed: { approvalMode: 'ask' },
        fixedIds: {
          commandId: 'step-send',
          userMessageId: 'step-message',
          tabId: 'step-chat',
          createTabCommandId: 'step-create',
        },
      },
    );
  }

  it.each<[string, Error, readonly string[]]>([
    [
      'keeps the chat of a first message that may have arrived',
      new CanopyOutcomeUnknownError(),
      ['step-chat'],
    ],
    [
      'removes the empty chat of a first message that main refused',
      new ChatSendCommitRefusedError('The automation is held.'),
      [],
    ],
  ])('%s', async (_what, failure, ids) => {
    await withDaemonChats(async (chats) => {
      try {
        await expect(firstMessageFails(chats, failure)).rejects.toThrow();
      } finally {
        jest.restoreAllMocks();
      }
      expect((await chats.state(REPO)).ids).toEqual(ids);
    });
  });

  it.each([
    [
      "asks about the run owner's AI Credits, not the viewed account's, when a schedule's new chat has no model",
      true,
    ],
    [
      "refuses a schedule's new chat before it picks a model when the project left the run's organization",
      false,
    ],
  ])('%s', async (_what, inRunOrganization) => {
    await withDaemonChats(async (chats) => {
      const { linkedProjectViewedBy, PERSONAL, RUN_ORG } =
        await import('../../automations/__tests__/linked-project-owners');
      const lanes = await import('../../lib/default-model-lane-resolver');
      const routing = await import('../../agents/ai-credits-routing');
      const refusals = await import('../../lib/send-billing-refusal');
      const seeds =
        await import('../../remote-control/host/remote-chat-create');
      const { dispatchAgentChatCreation } =
        await import('../../agent-messaging/creation-orchestration');
      await agentToolsReach(chats, new Error('Nothing is sent.'));
      jest.mocked(seeds.resolveRemoteCreateTabSeed).mockRestore();
      const selection = jest
        .spyOn(lanes, 'resolveLaneAwareDefaultSelection')
        .mockResolvedValue({
          outcome: 'no-dispatchable-model',
          missing: 'billing-lane',
          lanesNeeded: ['codex-native'],
        } as never);
      const credits = jest
        .spyOn(routing, 'getAiCreditsRoutingContextWithStatus')
        .mockResolvedValue({
          context: { creditsEligibilityKnown: true, creditsEligible: false },
          degraded: false,
        } as never);
      const noted = jest.spyOn(refusals, 'noteSendCreditsRefusal');
      const linked = await linkedProjectViewedBy(REPO.projectId, PERSONAL, {
        linked: inRunOrganization,
      });
      try {
        await expect(
          dispatchAgentChatCreation(
            {
              type: 'projects.create_task_chat',
              projectId: REPO.projectId,
              taskId: REPO.worktreeId,
              initialMessage: 'Write the report',
            },
            {
              caller: {
                kind: 'pipeline',
                source: {
                  kind: 'automation',
                  automationId: 'schedule-1',
                  automationName: 'Morning report',
                  owner: RUN_ORG,
                  botModeOrigins: [],
                },
              },
              newChat: true,
              fixedIds: {
                commandId: 'run-send',
                userMessageId: 'run-message',
                tabId: 'run-chat',
                createTabCommandId: 'run-create',
              },
            },
          ),
        ).rejects.toThrow(
          inRunOrganization
            ? 'No model is available for a new chat.'
            : "This run's owner cannot be billed for the project.",
        );
        expect({
          chosenFor: selection.mock.calls.map(([, , scope]) => scope.workOwner),
          creditsOf: credits.mock.calls.map(([options]) =>
            typeof options === 'object' ? options.owner : undefined,
          ),
          noted: noted.mock.calls.map(([id, { billingOwner }]) => [
            id,
            billingOwner,
          ]),
        }).toEqual(
          inRunOrganization
            ? {
                chosenFor: [RUN_ORG],
                creditsOf: [RUN_ORG],
                noted: [['run-message', RUN_ORG]],
              }
            : { chosenFor: [], creditsOf: [], noted: [] },
        );
        expect((await chats.state(REPO)).ids).toEqual([]);
      } finally {
        linked.restore();
        jest.restoreAllMocks();
      }
    });
  });

  it.each([
    [
      "reads the default model for the run's owner when a schedule's new chat names only its interface",
      { interfaceMode: 'canopy' },
      true,
    ],
    [
      "reads the default model for the run's owner when a schedule's new chat uses an Agent without its own model",
      { model: 'agent_model_of_schedule' },
      true,
    ],
    [
      "refuses a schedule's new chat before it reads a default model when the project left the run's organization",
      { interfaceMode: 'canopy' },
      false,
    ],
  ] as const)('%s', async (_what, settings, inRunOrganization) => {
    await withDaemonChats(async (chats) => {
      const { contextOf, linkedProjectViewedBy, PERSONAL, RUN_ORG } =
        await import('../../automations/__tests__/linked-project-owners');
      const lanes = await import('../../lib/default-model-lane-resolver');
      const { initAgentModels } =
        await import('@canopy/execution-engine/model-catalog');
      const { AGENT_DEFAULT_BASE_MODEL } =
        await import('@canopy/protocol/agents');
      const { runSendAgentMessageHostAction } =
        await import('../../pipelines/host-send-agent-message');
      await agentToolsReach(chats, new Error('Nothing is sent.'));
      initAgentModels([
        {
          id: 'agent_model_of_schedule',
          name: 'Reporter',
          baseModel: AGENT_DEFAULT_BASE_MODEL,
          available: true,
        } as Parameters<typeof initAgentModels>[0][number],
      ]);
      const asked = new Error('Asked for a default model.');
      const defaults = [
        jest
          .spyOn(lanes, 'resolveOptionalLaneAwareDefaultSelection')
          .mockRejectedValue(asked),
        jest
          .spyOn(lanes, 'requireLaneAwareDefaultSelection')
          .mockRejectedValue(asked),
      ];
      const linked = await linkedProjectViewedBy(REPO.projectId, PERSONAL, {
        linked: inRunOrganization,
      });
      try {
        const sent = await runSendAgentMessageHostAction(
          {
            target: {
              kind: 'project',
              projectId: REPO.projectId,
              taskId: REPO.worktreeId,
            },
            text: 'Write the report',
            mode: 'queue',
            settings,
          },
          {
            executionId: 'run-1',
            pipelineId: 'pipeline-1',
            pipelineName: 'Morning report',
            jobId: 'job',
            stepId: 'send',
            attempt: 0,
            iteration: 0,
            idempotencyKey: 'run-1-send',
            executionContext: contextOf(RUN_ORG),
            initiator: {
              kind: 'automation',
              automationId: 'schedule-1',
              automationName: 'Morning report',
              background: true,
            },
            botModeOrigins: [],
          },
          { assertTargetOwner: () => Promise.resolve() },
          new AbortController().signal,
          {
            deadlineAt: Date.now() + 60_000,
            artifactsDir: join(chats.dataRoot, 'artifacts', 'run-1'),
            registerTimeoutFinalizer: () => undefined,
          },
        ).catch((error: unknown) => error);
        expect({
          sent,
          chosenFor: defaults.flatMap(({ mock }) =>
            mock.calls.map(([, , scope]) => scope.workOwner),
          ),
        }).toEqual({
          sent: expect.objectContaining({
            status: 'failure',
            error: inRunOrganization
              ? 'Asked for a default model.'
              : "This run's owner cannot be billed for the project.",
          }) as unknown,
          chosenFor: inRunOrganization ? [RUN_ORG] : [],
        });
        expect((await chats.state(REPO)).ids).toEqual([]);
      } finally {
        linked.restore();
        initAgentModels([]);
        jest.restoreAllMocks();
      }
    });
  });
}

const message = (
  userMessageId = 'm-1',
  extra: Partial<SendCommand> = {},
): SendCommand => ({
  type: 'chat.send_message',
  chatId: NEW_CHAT,
  userMessageId,
  text: `Message ${userMessageId}`,
  agentSent: {
    sender: AGENT,
    chatTitle: 'Sender chat',
    projectLabel: 'Sender project',
  },
  agentSenderProvenance: {
    version: 1,
    capturedAt: '2026-12-22T09:00:00.000Z',
    acceptedInputId: userMessageId,
    botModeOrigins: [],
    sender: AGENT,
    owner: { kind: 'personal' },
  },
  hiddenContext: { kind: 'agent-sender-context', text: 'From the sender' },
  ...extra,
});

class HostedMain {
  readonly requests: ChatSendMessageRequest[] = [];
  readonly runs: string[] = [];
  readonly asked: string[] = [];
  readonly claimsAsked: string[] = [];
  readonly turnRunIds: string[] = [];
  readonly modes: [string, unknown][] = [];
  claimsForReal = false;
  refusesClaims = false;
  failsToStart: string | undefined;
  losesClaims = 0;
  losesSends = 0;
  onConnect: () => void = () => undefined;
  onLost: () => void = () => undefined;

  private readonly claimed = new Set<string>();

  constructor(readonly chats: DaemonChats) {}

  private launch(params: Record<string, unknown>): object {
    const messageId = String(params.messageId);
    const held = this.claimed.has(messageId);
    if (
      Reflect.get(Object(params.intent), 'cwdRootId') === REPLAY_PROBE_ROOT_ID
    )
      throw held
        ? new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'core.chat.turn.launch.refused',
            message: 'This launch was already claimed.',
            details: {
              reason: 'intent_changed',
              claimState: 'accepted',
              promptAccepted: true,
            },
            retry: { kind: 'never' },
          })
        : refused('not_admitted');
    if (held) throw refused('receipt_spent');
    this.claimed.add(messageId);
    return {
      ...(params.receipt as object),
      disposition: 'main_hosted',
      turnRunId: `run-${messageId}`,
      durableRevision: 1,
    };
  }

  private async instruct(
    operation: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const answer = async (): Promise<unknown> =>
      this.chats.daemon(operation, params, MESSAGING);
    if (operation === 'core.chat.turn.launch') {
      if (
        Reflect.get(Object(params.intent), 'cwdRootId') !== REPLAY_PROBE_ROOT_ID
      )
        this.claimsAsked.push(String(params.messageId));
      if (this.refusesClaims && !params.inspect) throw refused('not_admitted');
      if (!this.claimsForReal) return this.launch(params);
      const claimed = await answer();
      const turnRunId: unknown = Reflect.get(Object(claimed), 'turnRunId');
      if (typeof turnRunId === 'string') {
        this.turnRunIds.push(turnRunId);
        const { approval } = params.intent as {
          approval: { mode: unknown };
        };
        this.modes.push([String(params.messageId), approval.mode]);
      }
      if (this.losesClaims === 0) return claimed;
      this.losesClaims -= 1;
      throw new CanopyClientError({
        kind: 'unavailable',
        message: 'The connection closed.',
        retry: { kind: 'same_idempotency_key' },
      });
    }
    if (operation !== 'core.chat.message.send') return answer();
    this.asked.push(String(params.messageId));
    const saved = await answer();
    if (this.losesSends === 0) return saved;
    this.losesSends -= 1;
    this.onLost();
    throw new CanopyClientError({
      kind: 'unavailable',
      message: 'The connection closed.',
      retry: { kind: 'same_idempotency_key' },
    });
  }

  readonly peer: MainHostedPeer = {
    connect: () => {
      this.onConnect();
      return Promise.resolve({
        instruction: (operation, params) => this.instruct(operation, params),
        manifest: {
          schemaRevisions: new Map([
            [
              'core.chat.turn.launch',
              CORE_CHAT_TURN_LAUNCH_PROMPT_WRITTEN_REVISION,
            ],
          ]),
        },
      });
    },
    intent: ({ model, approvalMode = 'ask' }) =>
      Promise.resolve({
        cwdRootId: 'root',
        model: {
          selectedModelId: model ?? null,
          thinkingLevel: null,
          speed: null,
          contextWindow: null,
        },
        approval: { mode: approvalMode, policyRevision: 7 },
      }),
  };

  readonly resume = async (request: ChatSendMessageRequest): Promise<void> => {
    const { projectId, worktreeId, chatId = '', userMessageId } = request;
    const target = { projectId, worktreeId, chatId, userMessageId };
    const peer = createMainHostedPeer(
      target,
      this.peer,
      new AbortController().signal,
    );
    await peer.open(target, request, {
      idempotencyKey: `open-${userMessageId}`,
      hostFeature: 'usage-resume',
    });
    await peer.claim(target, {}, { idempotencyKey: `claim-${userMessageId}` });
  };

  readonly send = async (
    request: ChatSendMessageRequest,
    options: ChatServiceOptions,
  ): Promise<{ ok: true; chatId: string }> => {
    this.requests.push(request);
    const { projectId, worktreeId, userMessageId } = request;
    const chatId = request.chatId ?? '';
    const target = { projectId, worktreeId, chatId, userMessageId };
    options.beforeCommit?.();
    const peer = createMainHostedPeer(
      target,
      this.peer,
      new AbortController().signal,
    );
    const { alreadyAccepted } = await peer
      .open(target, request, { idempotencyKey: `open-${userMessageId}` })
      .catch((error: unknown) => {
        if (error instanceof CanopyOperationError) throw error;
        throw new CanopyOperationError(
          {
            kind: 'unavailable',
            message: 'The desktop daemon is not reachable now.',
            retry: { kind: 'same_request', delayMs: 1000 },
          },
          error,
        );
      });
    if (alreadyAccepted) return { ok: true, chatId };
    options.beforeCommit?.();
    const executionContext = request.automationDispatch?.executionContext;
    await peer.claim(
      target,
      executionContext === undefined
        ? {}
        : { automationLineage: { executionContext } },
      { idempotencyKey: `claim-${userMessageId}` },
    );
    if (this.failsToStart !== undefined) throw new Error(this.failsToStart);
    this.runs.push(userMessageId);
    options.onTurnAccepted?.();
    return { ok: true, chatId };
  };
}

function registerAgentMessages(): void {
  let hosted: HostedMain | undefined;
  const main = (): HostedMain => {
    if (!hosted) throw new Error('No hosted send is expected.');
    return hosted;
  };
  const send = (
    commandId: string,
    command: SendCommand,
    executionOptions?: ChatCommandExecutionOptions,
    caller = SENDER,
  ): Promise<ChatCommandResult> =>
    main().chats.dispatch(REPO, commandId, command, {
      caller,
      ...(executionOptions && { executionOptions }),
    });
  const messages = async (): Promise<readonly string[] | undefined> =>
    (await main().chats.tab(REPO, NEW_CHAT))?.messages.map(({ id }) => id);
  const forgetSends = async (): Promise<void> => {
    const { resetAgentChatHostedSendsForTests } =
      await import('../../services/agent-chat-hosted-send');
    resetAgentChatHostedSendsForTests();
  };
  const inNewChat = (
    run: (chats: DaemonChats) => Promise<void>,
    worker?: DaemonTurnWorker,
    claimsForReal = false,
  ): Promise<void> =>
    withDaemonChats(
      async (chats) => {
        hosted = new HostedMain(chats);
        hosted.claimsForReal = claimsForReal;
        try {
          await asAgent(chats, REPO, 'create', create(NEW_CHAT));
          await run(chats);
        } finally {
          hosted = undefined;
          await forgetSends();
        }
      },
      undefined,
      worker,
      claimsForReal,
    );

  beforeAll(() => {
    jest.doMock('../../services/chat-service', () => ({
      getRegisteredAppAdvisorSurfaces: (): undefined => undefined,
      ExistingTabDispatchTargetNotFoundError: class extends Error {},
      buildExistingTabDispatchOptions: (): Promise<object> =>
        Promise.resolve({
          providerType: 'codex',
          executionHarness: 'codex',
          model: 'gpt-5.4',
        }),
      assertTerminalChatAcceptsSettings: (): Promise<void> => Promise.resolve(),
      sendWorktreeChatMessage: (
        ...args: Parameters<HostedMain['send']>
      ): ReturnType<HostedMain['send']> => main().send(...args),
    }));
  });
  beforeEach(() => {
    jest
      .spyOn(ChatTabsReader, 'readChatTabsFile')
      .mockImplementation(async () => {
        const { state, tab } = main().chats;
        const { ids } = await state(REPO);
        const tabs = await Promise.all(ids.map((id) => tab(REPO, id)));
        return {
          tabs: tabs.filter((each) => each !== undefined),
        } as Awaited<ReturnType<typeof ChatTabsReader.readChatTabsFile>>;
      });
    jest
      .spyOn(ApprovalRuleSources, 'resolvePersistedApprovalMode')
      .mockResolvedValue('ask');
    jest
      .spyOn(TurnSessionReuse, 'sendStopsBackgroundWork')
      .mockResolvedValue(false);
    jest
      .spyOn(SenderContext, 'withAgentSenderAuthority')
      .mockImplementation(async (_request, handoff) => {
        const result = await handoff();
        return result;
      });
    jest
      .spyOn(SenderContext, 'agentSendTargetReadiness')
      .mockResolvedValue('ready');
    jest
      .spyOn(desktopPeer, 'connect')
      .mockImplementation((signal) => main().peer.connect(signal));
    jest
      .spyOn(desktopPeer, 'intent')
      .mockImplementation((request) => main().peer.intent(request));
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(() => {
    jest.dontMock('../../services/chat-service');
  });

  it('saves a message once with its sender after a lost answer, held to the approvals of its chat', async () => {
    await inNewChat(async ({ tab }) => {
      const onAgentSendAccepted = jest.fn();
      main().losesSends = 1;
      await expect(
        send('send-1', message(), { onAgentSendAccepted }),
      ).resolves.toMatchObject({ outcome: 'applied', messageId: 'm-1' });
      expect(main().asked).toEqual(['m-1', 'm-1']);
      await expect(send('send-1', message())).resolves.toMatchObject({
        messageId: 'm-1',
      });
      expect(main().runs).toEqual(['m-1']);
      expect(onAgentSendAccepted).toHaveBeenCalledTimes(1);
      expect(main().requests[0]).toMatchObject({
        model: 'gpt-5.4',
        admittedApproval: { approvalMode: 'ask', sessionApprovalRules: [] },
      });
      expect((await tab(REPO, NEW_CHAT))?.messages).toMatchObject([
        { id: 'm-1', userMessageSource: 'agent', agentSent: { sender: AGENT } },
      ]);
    });
  });

  it('never calls a message sent, nor sends it again, when nobody can say after a restart', async () => {
    await inNewChat(async ({ daemon }) => {
      jest
        .spyOn(DesktopRuntime, 'getActiveDesktopRuntimeIfAccepting')
        .mockReturnValue({
          query: (operation: string, params: unknown) =>
            daemon(operation, params, MESSAGING),
        } as never);
      const onAgentSendAccepted = jest.fn();
      main().losesSends = 2;
      await expect(send('send-1', message())).rejects.toThrow();
      await forgetSends();
      const provenance = message().agentSenderProvenance;
      if (!provenance) throw new Error('Expected a sender');
      await expect(
        send(
          'send-1',
          message('m-1', {
            agentSenderProvenance: {
              ...provenance,
              capturedAt: '2026-12-22T09:00:01.000Z',
            },
          }),
          { onAgentSendAccepted },
        ),
      ).rejects.toThrow('could not be confirmed');
      expect(onAgentSendAccepted).not.toHaveBeenCalled();
      expect(main().runs).toEqual([]);
      expect(await messages()).toEqual(['m-1']);
    });
  });

  it('saves nothing while main holds the automation or Git setup failed, and says so only when nothing was saved', async () => {
    await inNewChat(async () => {
      const hold = new ChatSendCommitRefusedError('The automation is held.');
      let held = true;
      const beforeCommit = (): void => {
        if (held) throw hold;
      };
      await expect(send('send-1', message(), { beforeCommit })).rejects.toBe(
        hold,
      );
      held = false;
      main().onConnect = (): void => {
        held = true;
      };
      await expect(send('send-1', message(), { beforeCommit })).rejects.toBe(
        hold,
      );
      main().onConnect = (): void => undefined;
      const { projectId, worktreeId } = REPO;
      try {
        beginWorktreeGitSetup(projectId, worktreeId)('failed');
        await expect(
          send(
            'send-1',
            message('m-1', {
              agentSendSetup: { version: 1, startedChat: true },
            }),
          ),
        ).resolves.toMatchObject({ outcome: 'rejected' });
      } finally {
        endWorktreeGitSetup(projectId, worktreeId);
      }
      expect(await messages()).toEqual([]);

      held = false;
      main().losesSends = 1;
      main().onLost = (): void => {
        held = true;
      };
      await expect(
        send('send-2', message('m-2'), { beforeCommit }),
      ).rejects.toMatchObject({
        message: expect.stringContaining('could not be confirmed') as string,
        cause: hold,
      });
      expect(await messages()).toEqual(['m-2']);
      expect(main().runs).toEqual([]);
    });
  });

  it('does not repeat a message a Stop ended between its two tries', async () => {
    await inNewChat(async () => {
      const target = { ...REPO, chatId: NEW_CHAT };
      let stopped = false;
      main().losesSends = 1;
      main().onLost = (): void => {
        stopped =
          pendingAgentSendIn(target) === 'm-1' &&
          !stopPendingAgentSend(target, 'another') &&
          stopPendingAgentSend(target, 'm-1');
      };
      await expect(send('send-1', message())).rejects.toThrow(
        'The connection closed.',
      );
      expect(stopped).toBe(true);
      expect(main().asked).toEqual(['m-1']);
      expect(main().runs).toEqual([]);
    });
  });

  describe('to a chat core-daemon runs itself', () => {
    const NO_SECRETS = {
      current: 'absent',
      allChats: 'absent',
      files: 'absent',
      ambient: 'absent',
      currentAmbient: 'absent',
    } as const;
    const launches: Record<string, unknown>[] = [];
    const saves: Record<string, unknown>[] = [];
    let sendRevision: number =
      CORE_CHAT_MESSAGE_SEND_AUTOMATION_DISPATCH_REVISION;
    let daemonSends = 0;
    let asks = 0;
    let losesLaunches = 0;
    let onLaunch: () => object | Promise<object> = () => ({
      disposition: 'accepted',
    });
    let revision: number = CORE_CHAT_TURN_LAUNCH_AGENT_TURN_REVISION;
    let settles = 2;
    let realStarts = false;
    let onSaved: () => void = () => undefined;
    const { readHostedTurnSettings } = HostedSettings;
    const COPILOT_ELSEWHERE: CoreChatCopilotTurn = {
      kind: 'unavailable',
      reasons: ['sign_in_in_app'],
    };
    let copilotTurn: CoreChatCopilotTurn = { kind: 'available' };
    let bringsCopilotHistory = false;
    let hidesCopilotSecrets = false;
    let onStart = (start: () => Promise<unknown>): Promise<unknown> => start();
    let health: DaemonHealth.ElectronDaemonHealth;
    let disconnect: () => void = () => undefined;
    const lost = (): CanopyClientError =>
      new CanopyClientError({
        kind: 'unavailable',
        message: 'The connection closed.',
        retry: { kind: 'same_idempotency_key' },
      });
    const instruction = async (
      operation: string,
      params: Record<string, unknown>,
    ): Promise<unknown> => {
      if (operation === 'core.chat.turn.launch') {
        CoreChatTurnLaunchParamsSchema.parse(params);
        launches.push(params);
        if (realStarts)
          return onStart(() =>
            main().chats.daemon(operation, params, MESSAGING),
          );
        if (losesLaunches > 0) {
          losesLaunches -= 1;
          throw lost();
        }
        return {
          ...(params.receipt as object),
          ...(await onLaunch()),
          turnRunId: String(params.launchRequestId),
          durableRevision: 1,
        };
      }
      if (operation === 'core.chat.message.send') asks += 1;
      const answer = await main().chats.daemon(operation, params, MESSAGING);
      if (operation !== 'core.chat.message.send') return answer;
      daemonSends += 1;
      if (Reflect.get(Object(answer), 'outcome') === 'applied')
        saves.push(params);
      onSaved();
      if (main().losesSends === 0) return answer;
      main().losesSends -= 1;
      main().onLost();
      throw lost();
    };

    beforeEach(() => {
      launches.length = 0;
      saves.length = 0;
      sendRevision = CORE_CHAT_MESSAGE_SEND_AUTOMATION_DISPATCH_REVISION;
      daemonSends = 0;
      asks = 0;
      losesLaunches = 0;
      onLaunch = (): object => ({ disposition: 'accepted' });
      revision = CORE_CHAT_TURN_LAUNCH_AGENT_TURN_REVISION;
      settles = 2;
      realStarts = false;
      onSaved = (): void => undefined;
      copilotTurn = { kind: 'available' };
      bringsCopilotHistory = false;
      hidesCopilotSecrets = false;
      jest
        .spyOn(HostedSettings, 'readHostedTurnSettings')
        .mockImplementation(async (chat, options) => {
          const read = await readHostedTurnSettings(chat, options);
          return options?.checkCopilotTurn && read.status !== 'unread'
            ? {
                ...read,
                copilotTurn,
                ...(bringsCopilotHistory && { bringsCopilotHistory }),
                ...(hidesCopilotSecrets && { hidesCopilotSecrets }),
              }
            : read;
        });
      onStart = (start): Promise<unknown> => start();
      const session = (): Promise<never> =>
        Promise.resolve({
          instruction,
          query: main().chats.daemon,
          manifest: {
            schemaRevisions: new Map([
              ['core.chat.turn.launch', revision],
              ['core.chat.message.send', sendRevision],
              ...Object.entries(WORKER_AGENT_HOST_REQUEST_SCHEMA_REVISIONS),
              [
                'core.chat.hostedTurnSettings.get',
                CORE_CHAT_PERSONAL_TURN_REVISION,
              ],
              ['core.chat.send.supersede', settles],
            ]),
          },
        } as never);
      jest
        .spyOn(DaemonChatSession, 'openDaemonChatSession')
        .mockImplementation(session);
      jest
        .spyOn(DaemonDiagnosticsOutbox.prototype, 'flush')
        .mockResolvedValue(false);
      health = DaemonHealth.createElectronDaemonHealth({
        warn: () => undefined,
        info: () => undefined,
      });
      health.setConsumerEnabled('approval_rules', true);
      jest
        .spyOn(DaemonHealth, 'getElectronDaemonHealth')
        .mockReturnValue(health);
      disconnect = connectAgentSendRoute();
      jest
        .spyOn(SettingsVariables, 'variablesKeptBy')
        .mockResolvedValue(undefined);
      jest
        .spyOn(TurnCapabilities, 'capabilitiesForDaemonTurn')
        .mockResolvedValue({ skills: [], plugins: [], unprepared: [] });
      jest
        .spyOn(SenderContext, 'withAgentSenderAuthority')
        .mockImplementation(runAsVerifiedAgentSend);
      jest
        .spyOn(AgentSecrets, 'readChatSecretPresence')
        .mockResolvedValue(NO_SECRETS);
      jest
        .spyOn(SenderContext, 'revalidateAgentSenderRequest')
        .mockResolvedValue(undefined);
      jest
        .spyOn(TurnRuns, 'findWorkerRoot')
        .mockResolvedValue({ id: 'root' } as never);
      jest
        .spyOn(ResolveWorktree, 'resolveWorktreeCwd')
        .mockReturnValue('/repo');
      jest
        .spyOn(ApprovalAuthority, 'resolveCommittedChatApprovalMode')
        .mockResolvedValue('ask');
      jest
        .spyOn(DaemonOwner, 'unservedTurnBilling')
        .mockResolvedValue(undefined);
      jest
        .spyOn(GlobalPluginOverlay, 'resolveEffectiveChatPluginSelections')
        .mockResolvedValue(only());
      jest
        .spyOn(InitialTitle, 'scheduleDaemonChatTitle')
        .mockReturnValue(undefined);
      jest
        .spyOn(BackgroundContext, 'resolveBackgroundWorkspaceContext')
        .mockResolvedValue('personal');
    });

    afterEach(() => {
      disconnect();
      health.stop();
      resetUnconfirmedAgentSendsForTests();
    });

    const inToolsOffChat = (
      run: (chats: DaemonChats) => Promise<void>,
      fields: ChatTabMetadataPatch = {},
      worker?: DaemonTurnWorker,
      claimsForReal = false,
    ): Promise<void> =>
      inNewChat(
        async (chats) => {
          await chats.commit(REPO, [
            {
              type: 'tab.metadata_patched',
              tabId: NEW_CHAT,
              patch: { deferredToolsAllowed: false, ...fields },
            },
          ]);
          await run(chats);
        },
        worker,
        claimsForReal,
      );

    it('saves and starts it once with its sender, after a lost save, a restart of core-daemon and a lost start', async () => {
      await inToolsOffChat(async ({ tab, restart }) => {
        const onAgentSendAccepted = jest.fn();
        main().losesSends = 1;
        losesLaunches = 1;
        let restarted: Promise<void> | undefined;
        main().onLost = (): void => {
          restarted = restart();
        };
        jest
          .spyOn(SenderContext, 'withAgentSenderAuthority')
          .mockImplementation(async (request, handoff) => {
            await restarted;
            return runAsVerifiedAgentSend(request, handoff);
          });
        await expect(
          send('send-1', message(), { onAgentSendAccepted }),
        ).resolves.toMatchObject({ outcome: 'applied', messageId: 'm-1' });
        expect(main().requests).toEqual([]);
        expect(daemonSends).toBe(2);
        expect(launches).toHaveLength(2);
        expect(
          new Set(launches.map(({ launchRequestId }) => launchRequestId)).size,
        ).toBe(1);
        expect(launches[0]).toMatchObject({
          messageId: 'm-1',
          intent: {
            approval: { mode: 'ask' },
            billing: { from: 'no_composer', sender: 'agent-message' },
          },
        });
        expect(launches[0]?.host).toBeUndefined();
        expect(onAgentSendAccepted).toHaveBeenCalledTimes(1);
        expect((await tab(REPO, NEW_CHAT))?.messages).toMatchObject([
          { id: 'm-1', agentSent: { sender: AGENT } },
        ]);
      });
    });

    it.each([
      ['closed', undefined, 'applied'],
      ['open', 'idle', 'rejected'],
    ] as const)(
      'CAN-9909: takes a message to a Codex chat that kept its terminal mode only once that terminal is %s',
      async (_what, turnState, outcome) => {
        const [terminals, modes] = await Promise.all([
          import('../../integration/claude-terminal-session-service'),
          import('../../lib/claude-tui-chats'),
        ]);
        jest
          .spyOn(modes, 'getEffectiveClaudeChatInterfaceMode')
          .mockImplementation((mode) => mode ?? 'canopy');
        jest
          .spyOn(terminals, 'getClaudeTerminalSessionService')
          .mockReturnValue({
            getState: () => turnState && { turnState },
          } as never);
        await inToolsOffChat(
          async () => {
            await expect(send('send-1', message())).resolves.toMatchObject({
              outcome,
            });
            expect(main().requests).toEqual([]);
            expect(launches).toHaveLength(outcome === 'applied' ? 1 : 0);
            expect(await messages()).toEqual(
              outcome === 'applied' ? ['m-1'] : [],
            );
          },
          {
            providerType: 'codex',
            executionHarness: 'codex',
            model: 'gpt-5.4',
            interfaceMode: 'claude-code',
          },
        );
      },
    );

    it('saves with a message that its sender proved no Bot is behind it', async () => {
      await inToolsOffChat(async ({ tab }) => {
        await expect(send('send-1', message())).resolves.toMatchObject({
          outcome: 'applied',
        });
        expect(launches).toHaveLength(1);
        expect(main().requests).toEqual([]);
        const { chatTurnStarter } =
          await import('../../../../../core-daemon/src/chat-turn-starter');
        const chat = await tab(REPO, NEW_CHAT);
        expect(chat?.messages[0]?.botModeOrigins).toEqual([]);
        expect(chatTurnStarter(chat, 'm-1')).toBe('ordinary');
      });
    });

    const projects = [
      ['cursor', 'cursor-default'],
      ['copilot', 'copilot:gpt-test'],
      ['opencode', 'opencode:fixture%2Fmodel'],
      ['antigravity', 'antigravity:gemini-4-neon'],
    ] as const;
    const projectTurns = projects.flatMap(([agent, model]) =>
      [true, false].map((deferredToolsAllowed) => ({
        agent,
        model,
        deferredToolsAllowed,
      })),
    );
    it.each(projectTurns)(
      'saves and starts a message to a $agent chat in core-daemon, once with tools $deferredToolsAllowed',
      async ({ agent, model, deferredToolsAllowed }) => {
        await inToolsOffChat(
          async ({ tab }) => {
            await expect(send('send-1', message())).resolves.toMatchObject({
              outcome: 'applied',
            });
            expect(main().requests).toEqual([]);
            expect(daemonSends).toBe(1);
            expect(launches).toHaveLength(1);
            expect(launches[0]).toMatchObject({
              messageId: 'm-1',
              intent: {
                model: { selectedModelId: model },
                billing: { from: 'no_composer', sender: 'agent-message' },
              },
            });
            expect(launches[0]?.host).toBeUndefined();
            expect((await tab(REPO, NEW_CHAT))?.messages).toMatchObject([
              { id: 'm-1', agentSent: { sender: AGENT } },
            ]);
          },
          {
            providerType: agent,
            executionHarness: agent,
            model,
            deferredToolsAllowed,
          },
        );
      },
    );

    describe.each(projects)(
      "CAN-9910: an agent's message to a %s chat, which runs on a person's own sign-in",
      (agent, model) => {
        const ORG = 'org:11111111-1111-4111-8111-111111111111';
        const inChatOf = (
          run: (chats: DaemonChats) => Promise<void>,
          fields: Partial<PersistedChatTab>,
        ): Promise<void> => {
          return inToolsOffChat(run, {
            providerType: agent,
            executionHarness: agent,
            model,
            ...fields,
          });
        };
        const routeOf = async (
          fields: Partial<PersistedChatTab>,
        ): Promise<unknown> => {
          let picked: unknown;
          await inChatOf(async ({ tab }) => {
            const chat = await tab(REPO, NEW_CHAT);
            if (!chat) throw new Error('Expected the chat');
            const { agentSendForDaemon } =
              await import('../../services/agent-chat-daemon-send');
            const { agentSent, agentSenderProvenance, hiddenContext } =
              message();
            picked = await agentSendForDaemon(
              {
                ...REPO,
                chatId: NEW_CHAT,
                userMessageId: 'm-1',
                text: 'Message m-1',
                providerType: agent,
                executionHarness: agent,
                model,
                deferredToolsAllowed: fields.deferredToolsAllowed === true,
                agentSent,
                agentSenderProvenance,
                hiddenContext,
              },
              chat,
            );
          }, fields);
          return picked;
        };

        it.each([true, false])(
          "goes to core-daemon in an organization's chat unless its rules block the model or its owner can't be read (tools on: %s)",
          async (deferredToolsAllowed) => {
            const blocked = jest
              .spyOn(ModelPolicy, 'isModelBlockedByStoredPolicy')
              .mockResolvedValue(false);
            const chat = { deferredToolsAllowed, executionContext: ORG };
            await expect(routeOf(chat)).resolves.toMatchObject({
              userMessageId: 'm-1',
            });
            expect(blocked).toHaveBeenLastCalledWith(model, {
              kind: 'organization',
              organizationId: ORG.slice('org:'.length),
            });
            await expect(
              routeOf({ ...chat, executionContext: 'org:lost' }),
            ).resolves.toBe('agent_message_owner');
            blocked.mockResolvedValue(true);
            await expect(routeOf(chat)).resolves.toBe('agent_message_owner');
          },
        );

        it.each([true, false])(
          'goes to core-daemon when the chat is personal (tools on: %s)',
          async (deferredToolsAllowed) => {
            await inChatOf(
              async () => {
                await expect(send('send-1', message())).resolves.toMatchObject({
                  outcome: 'applied',
                });
                expect(main().requests).toEqual([]);
                expect(launches).toMatchObject([{ messageId: 'm-1' }]);
              },
              { deferredToolsAllowed, executionContext: 'personal' },
            );
          },
        );

        it.each([true, false])(
          'takes the owner of the project when the chat names none, and stays when nobody can say (tools on: %s)',
          async (deferredToolsAllowed) => {
            const project = jest.spyOn(
              BackgroundContext,
              'resolveBackgroundWorkspaceContext',
            );
            await expect(
              routeOf({ deferredToolsAllowed }),
            ).resolves.toMatchObject({ userMessageId: 'm-1' });
            project.mockResolvedValue(ORG);
            jest
              .spyOn(ModelPolicy, 'isModelBlockedByStoredPolicy')
              .mockResolvedValue(true);
            await expect(routeOf({ deferredToolsAllowed })).resolves.toBe(
              'agent_message_owner',
            );
            project.mockRejectedValue(new Error('Unreadable.'));
            await expect(routeOf({ deferredToolsAllowed })).resolves.toBe(
              'agent_message_owner',
            );
            project.mockResolvedValue('personal');
            jest
              .spyOn(AuthorizationFacts, 'readChatAuthorizationFacts')
              .mockResolvedValue(undefined);
            await expect(routeOf({ deferredToolsAllowed })).resolves.toBe(
              'agent_message_owner',
            );
          },
        );
      },
    );

    it.each([true, false])(
      'CAN-9909 runs a message to a Copilot chat in main while core-daemon cannot run Copilot (tools on: %s)',
      async (deferredToolsAllowed) => {
        await runsInMain(
          () => {
            copilotTurn = COPILOT_ELSEWHERE;
          },
          {
            providerType: 'copilot',
            executionHarness: 'copilot',
            model: 'copilot:gpt-test',
            deferredToolsAllowed,
          },
        );
      },
    );

    it('CAN-9909: keeps a message to a Copilot chat that owes the earlier messages in the app only while core-daemon does not bring them', async () => {
      const chatFields = {
        providerType: 'copilot',
        executionHarness: 'copilot',
        model: 'copilot:gpt-test',
        deferredToolsAllowed: true,
      } as const;
      await inToolsOffChat(
        async ({ tab }) => {
          const chat = await tab(REPO, NEW_CHAT);
          if (!chat) throw new Error('Expected the chat');
          const { agentSendForDaemon } =
            await import('../../services/agent-chat-daemon-send');
          const { agentSent, agentSenderProvenance, hiddenContext } = message();
          const goesTo = (): ReturnType<typeof agentSendForDaemon> =>
            agentSendForDaemon(
              {
                ...REPO,
                ...chatFields,
                chatId: NEW_CHAT,
                userMessageId: 'm-1',
                text: 'Message m-1',
                agentSent,
                agentSenderProvenance,
                hiddenContext,
              },
              chat,
            );
          await expect(goesTo()).resolves.toBe('copilot');
          bringsCopilotHistory = true;
          await expect(goesTo()).resolves.not.toBe('copilot');
        },
        { ...chatFields, providerSwitchSeedPending: true },
      );
    });

    it.each(projects)(
      'runs a message to a %s chat in main while the chat is set to AI Credits, which cannot pay for it',
      async (agent, model) => {
        await runsInMain(() => undefined, {
          providerType: agent,
          executionHarness: agent,
          model,
          aiCreditsRouting: {
            active: true,
            scope: 'persistent',
            activatedAt: 1,
          },
        });
      },
    );

    it.each(projectTurns)(
      'CAN-9912 keeps a stored organization context on the app route when its policy blocks $agent with tools $deferredToolsAllowed',
      async ({ agent, model, deferredToolsAllowed }) => {
        const { contextOf, RUN_ORG } =
          await import('../../automations/__tests__/linked-project-owners');
        const blocked = jest
          .spyOn(ModelPolicy, 'isModelBlockedByStoredPolicy')
          .mockResolvedValue(true);
        await runsInMain(() => undefined, {
          providerType: agent,
          executionHarness: agent,
          model,
          deferredToolsAllowed,
          executionContext: contextOf(RUN_ORG),
        });
        expect(blocked).toHaveBeenCalledWith(model, RUN_ORG);
      },
    );

    it('keeps a message in main, with the Bot it names, when a Bot is behind it', async () => {
      await inToolsOffChat(async () => {
        const { agentSenderProvenance, ...sent } = message();
        const named = {
          ...agentSenderProvenance,
          botModeOrigins: ['app_advisor'],
        };
        await expect(
          send('send-1', {
            ...sent,
            agentSenderProvenance: named,
          } as SendCommand),
        ).resolves.toMatchObject({ outcome: 'applied' });
        expect(main().requests).toMatchObject([
          { agentSenderProvenance: named },
        ]);
        expect(main().runs).toEqual(['m-1']);
        expect(daemonSends).toBe(0);
        expect(launches).toEqual([]);
      });
    });

    it('says that the turn did not start when core-daemon rejects it after the save, also when the same message is sent again', async () => {
      await inToolsOffChat(async () => {
        onLaunch = (): object => ({
          disposition: 'rejected',
          reason: 'host_unavailable',
        });
        const onAgentSendAccepted = jest.fn();
        for (const starts of [1, 2]) {
          await expect(
            send('send-1', message(), { onAgentSendAccepted }),
          ).resolves.toMatchObject({
            outcome: 'rejected',
            reason: expect.stringContaining('did not start') as string,
          });
          expect(launches).toHaveLength(starts);
        }
        expect(await messages()).toEqual(['m-1']);
        expect(onAgentSendAccepted).not.toHaveBeenCalled();
        expect(main().requests).toEqual([]);
      });
    });

    it('says that the turn did not start when a Stop came first', async () => {
      await inToolsOffChat(async () => {
        onLaunch = (): object => {
          endDaemonSendWaits({
            ...REPO,
            chatId: NEW_CHAT,
            expectedUserMessageId: 'm-1',
          });
          return { disposition: 'stopped', reason: 'stopped_before_handoff' };
        };
        const onAgentSendAccepted = jest.fn();
        await expect(
          send('send-1', message(), { onAgentSendAccepted }),
        ).resolves.toMatchObject({
          outcome: 'rejected',
          reason: expect.stringContaining('did not start') as string,
        });
        expect(onAgentSendAccepted).not.toHaveBeenCalled();
      });
    });

    it('never calls the message sent when nobody can say whether its turn started', async () => {
      await inToolsOffChat(async () => {
        losesLaunches = 99;
        settles = 1;
        const onAgentSendAccepted = jest.fn();
        await expect(
          send('send-1', message(), { onAgentSendAccepted }),
        ).rejects.toBeInstanceOf(AgentTurnUnconfirmedError);
        expect(
          new Set(launches.map(({ launchRequestId }) => launchRequestId)).size,
        ).toBe(1);
        expect(onAgentSendAccepted).not.toHaveBeenCalled();
      });
    });

    const notes = async (): Promise<string[]> => {
      const text = await readFile(getUnconfirmedAgentSendsFilePath(), 'utf8');
      expect(text).not.toContain('Message m-1');
      expect(text).not.toContain('Sender');
      return (JSON.parse(text) as { sends: { commandId: string }[] }).sends.map(
        ({ commandId }) => commandId,
      );
    };

    describe('after the app stopped in the middle of a send', () => {
      const SEND = {
        ...REPO,
        chatId: NEW_CHAT,
        userMessageId: 'm-1',
        commandId: 'send-1',
      };
      const saveOnly = async (): Promise<void> => {
        const { agentSent, agentSenderProvenance, hiddenContext, text } =
          message();
        await main().chats.daemon(
          'core.chat.message.send',
          {
            scope: { workspaceId: REPO.projectId, worktreeId: REPO.worktreeId },
            chatId: NEW_CHAT,
            messageId: 'm-1',
            commandId: 'send-1',
            text,
            agentSend: {
              version: 1,
              agentSent,
              provenance: agentSenderProvenance,
              hiddenContext,
            },
            _meta: { idempotencyKey: 'send-1' },
          },
          MESSAGING,
        );
      };
      const restartApp = (): Promise<void> => {
        resetUnconfirmedAgentSendsForTests();
        return settleLeftAgentSends();
      };

      it('offers Resume when the app stopped after the save and before the start, while core-daemon kept running', async () => {
        await inToolsOffChat(async ({ tab }) => {
          let endOldApp = (): void => undefined;
          const stopped = new Promise<object>((resolve) => {
            endOldApp = (): void =>
              resolve({ disposition: 'rejected', reason: 'host_unavailable' });
          });
          let sending: Promise<unknown> | undefined;
          await new Promise<void>((reached) => {
            onLaunch = (): Promise<object> => {
              reached();
              return stopped;
            };
            sending = send('send-1', message());
          });
          try {
            expect(await messages()).toEqual(['m-1']);
            expect(
              (await tab(REPO, NEW_CHAT))?.interruptedTurns?.['m-1'],
            ).toBeUndefined();
            await restartApp();
            expect(
              (await tab(REPO, NEW_CHAT))?.interruptedTurns,
            ).toHaveProperty('m-1');
            expect(await notes()).toEqual([]);
            expect(launches).toHaveLength(1);
          } finally {
            endOldApp();
            await sending;
          }
        });
      });

      it('offers Resume for a message saved but never started', async () => {
        await inToolsOffChat(async ({ tab }) => {
          await noteAgentSend(SEND);
          await saveOnly();
          await restartApp();
          expect((await tab(REPO, NEW_CHAT))?.interruptedTurns).toHaveProperty(
            'm-1',
          );
          expect(await notes()).toEqual([]);
        });
      });

      it('drops the note of a message that was never saved', async () => {
        await inToolsOffChat(async () => {
          await noteAgentSend(SEND);
          await restartApp();
          expect(await notes()).toEqual([]);
          expect(await messages()).toEqual([]);
        });
      });

      it('keeps the note while core-daemon is away, and settles it later', async () => {
        await inToolsOffChat(async ({ tab }) => {
          await noteAgentSend(SEND);
          await saveOnly();
          const away = jest
            .spyOn(UnstartedSend, 'endUnstartedSend')
            .mockRejectedValue(new Error('The background service is gone.'));
          await restartApp();
          expect(await notes()).toEqual(['send-1']);
          away.mockRestore();
          await restartApp();
          expect(await notes()).toEqual([]);
          expect((await tab(REPO, NEW_CHAT))?.interruptedTurns).toHaveProperty(
            'm-1',
          );
        });
      });

      it.each<[number, string, string[]]>([
        [8, 'gives up on', []],
        [6, 'keeps', ['send-1']],
      ])(
        'after every retry failed, a note of %i days ago: %s it',
        async (days, _what, left) => {
          const dataDir = await mkdtemp(join(tmpdir(), 'canopy-agent-notes-'));
          const previous = process.env.CANOPY_DATA_DIR;
          process.env.CANOPY_DATA_DIR = dataDir;
          const waits: (() => void)[] = [];
          const settling = jest
            .spyOn(UnstartedSend, 'endUnstartedSend')
            .mockRejectedValue(new Error('This chat cannot be settled.'));
          const timers = jest.spyOn(global, 'setTimeout').mockImplementation(((
            run: () => void,
          ) => {
            waits.push(run);
            return { unref: (): void => undefined };
          }) as never);
          const until = async (
            done: () => boolean | Promise<boolean>,
          ): Promise<void> => {
            for (let turn = 0; !(await done()); turn += 1) {
              if (turn > 20_000) throw new Error('Nothing happened.');
              await new Promise(setImmediate);
            }
          };
          try {
            const notedAt = new Date(Date.now() - days * 86_400_000);
            await writeFile(
              getUnconfirmedAgentSendsFilePath(),
              JSON.stringify({
                version: 1,
                sends: [{ ...SEND, notedAt: notedAt.toISOString() }],
              }),
              'utf8',
            );
            await restartApp();
            for (const pass of [2, 3, 4, 5]) {
              expect(waits).toHaveLength(pass - 1);
              expect(await notes()).toEqual(['send-1']);
              waits[pass - 2]?.();
              await until(() => settling.mock.calls.length === pass);
              await until(async () =>
                pass === 5 && left.length === 0
                  ? (await notes()).length === 0
                  : waits.length === pass,
              );
            }
            expect(await notes()).toEqual(left);
          } finally {
            timers.mockRestore();
            if (previous === undefined) delete process.env.CANOPY_DATA_DIR;
            else process.env.CANOPY_DATA_DIR = previous;
            await rm(dataDir, { recursive: true, force: true });
          }
        },
      );

      it('leaves a turn that did start alone', async () => {
        realStarts = true;
        const bindTurn = jest.fn(() =>
          Promise.resolve({
            consume: () => Promise.resolve('accepted' as const),
            revoke: () => ({ consumed: false }),
            result: new Promise<never>(() => undefined),
          }),
        );
        await inToolsOffChat(
          async ({ tab }) => {
            await expect(send('send-1', message())).resolves.toMatchObject({
              outcome: 'applied',
            });
            expect(await notes()).toEqual([]);
            await noteAgentSend(SEND);
            await restartApp();
            expect(await notes()).toEqual([]);
            const chat = await tab(REPO, NEW_CHAT);
            expect(chat?.interruptedTurns?.['m-1']).toBeUndefined();
            expect(chat?.unacceptedTurnEnds?.['m-1']).toBeUndefined();
          },
          {},
          { bindTurn },
        );
      });

      it('sets an unreadable list aside, and sends through main while no note can be written', async () => {
        await inToolsOffChat(async ({ dataRoot }) => {
          const path = getUnconfirmedAgentSendsFilePath();
          await writeFile(path, '{"version":1,"sends":[{', 'utf8');
          await restartApp();
          const kept = (await readdir(dataRoot)).filter((name) =>
            name.startsWith('unconfirmed-agent-sends.json.corrupt-'),
          );
          expect(kept).toHaveLength(1);
          await writeFile(path, '{"version":2,"sends":[]}', 'utf8');
          await expect(send('send-1', message())).resolves.toMatchObject({
            outcome: 'applied',
          });
          expect(main().runs).toEqual(['m-1']);
          expect(launches).toEqual([]);
          expect(await readFile(path, 'utf8')).toBe('{"version":2,"sends":[]}');
        });
      });
    });

    it('settles a message whose start core-daemon never got, so the chat can offer Resume', async () => {
      await inToolsOffChat(async ({ tab }) => {
        losesLaunches = 99;
        await expect(send('send-1', message())).resolves.toMatchObject({
          outcome: 'rejected',
          reason: expect.stringContaining('did not start') as string,
        });
        expect((await tab(REPO, NEW_CHAT))?.interruptedTurns).toHaveProperty(
          'm-1',
        );
      });
    });

    it('starts the turn through the real connection, hand-off and turn builder', async () => {
      const bindTurn = jest.fn(
        (...[run]: Parameters<DaemonTurnWorker['bindTurn']>) =>
          Promise.resolve({
            consume: () => Promise.resolve('accepted' as const),
            revoke: () => ({ consumed: false }),
            result: Promise.resolve({
              turnRunId: run.turnRunId,
              status: 'completed' as const,
              eventCount: 1,
            }),
          }),
      );
      realStarts = true;
      await inToolsOffChat(
        async () => {
          const onAgentSendAccepted = jest.fn();
          await expect(
            send('own-command', message(), { onAgentSendAccepted }),
          ).resolves.toMatchObject({ outcome: 'applied', messageId: 'm-1' });
          expect(onAgentSendAccepted).toHaveBeenCalledTimes(1);
          expect(launches).toHaveLength(1);
          expect(launches[0]?.revision).toBe(
            CORE_CHAT_TURN_LAUNCH_AGENT_TURN_REVISION,
          );
          expect(bindTurn).toHaveBeenCalledTimes(1);
          expect(bindTurn.mock.calls[0]?.[0].launch?.prompt.blocks).toEqual(
            expect.arrayContaining([
              { type: 'text', text: 'From the sender' },
              { type: 'text', text: 'Message m-1' },
            ]),
          );
          expect(main().requests).toEqual([]);
        },
        {},
        { bindTurn },
      );
    });

    const BASE_MODEL = 'opus[1m]';
    const MOVED_MODEL = 'sonnet';
    const LOST_MODEL = 'claude-gone@lost-gateway';
    const REVIEWS = { sourceId: 'mine', skillName: 'review' };
    const TRACKER = { serverId: 'tracker', configId: 'default' };
    const signsInWith = (
      handler: 'account' | 'provider',
    ): Pick<ChatTabPluginSelections, 'mcpHttpAuthPreferences'> => ({
      mcpHttpAuthPreferences: [
        { target: { kind: 'standalone', ...TRACKER }, handler },
      ],
    });
    const OWN_PICKS = { ...only('own'), ...signsInWith('account') };
    const AGENT_PICKS = {
      ...only(),
      skillRefs: [REVIEWS],
      mcpServerRefs: [TRACKER],
      ...signsInWith('provider'),
    };
    const BOTH_PICKS = {
      ...AGENT_PICKS,
      collectionIds: ['own'],
      ...signsInWith('account'),
    };
    const offerModels = async (
      claude: readonly string[],
      codex: readonly string[],
    ): Promise<void> => {
      const catalog = await import('@canopy/execution-engine/model-catalog');
      catalog.initClaudeModels(claude.map((id) => ({ id, label: id })));
      catalog.initCodexModels(codex.map((id) => ({ id, label: id })));
    };
    afterEach(() => offerModels([], []));
    const savedAgent = async (
      change: Partial<AgentModelDefinition> = {},
    ): Promise<jest.SpiedFunction<typeof AgentModelStore.getAgentModel>> => {
      await offerModels([BASE_MODEL, MOVED_MODEL, LOST_MODEL], ['gpt-5.4']);
      const store = await import('../../agents/agent-model-store');
      return jest.spyOn(store, 'getAgentModel').mockResolvedValue({
        id: 'agent_model_reviewer',
        name: 'Reviewer',
        baseModel: BASE_MODEL,
        instructions: 'Review it.',
        pluginSelections: AGENT_PICKS,
        createdAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:00:00.000Z',
        ...change,
      });
    };
    const ON_AGENT = {
      providerType: 'claude',
      executionHarness: 'claude',
      model: 'agent_model_reviewer',
      deferredToolsAllowed: true,
    } as const;
    const onlyServes = (
      model: string,
      picks: Partial<ChatTabPluginSelections>,
    ): void => {
      jest
        .spyOn(DaemonOwner, 'unservedTurnBilling')
        .mockImplementation((_provider, _chat, paid) =>
          Promise.resolve(paid === model ? undefined : 'billed_route'),
        );
      jest
        .spyOn(TurnCapabilities, 'capabilitiesForDaemonTurn')
        .mockImplementation(({ selections }) =>
          Promise.resolve().then(() => {
            expect(selections).toMatchObject(picks);
            return { skills: [], plugins: [], unprepared: [] };
          }),
        );
    };

    it.each<
      [
        string,
        Partial<PersistedChatTab>,
        string,
        Partial<ChatTabPluginSelections>,
      ]
    >([
      ['an Agent', {}, BASE_MODEL, { skillRefs: [REVIEWS] }],
      [
        "an Agent, in an organization's chat",
        { executionContext: 'org:11111111-1111-4111-8111-111111111111' },
        BASE_MODEL,
        { skillRefs: [REVIEWS] },
      ],
      [
        'an Agent moved to another model',
        { model: `${ON_AGENT.model}@${MOVED_MODEL}` },
        MOVED_MODEL,
        { skillRefs: [REVIEWS] },
      ],
      [
        'an Agent, with plugins of its own',
        { pluginSelections: OWN_PICKS },
        BASE_MODEL,
        BOTH_PICKS,
      ],
      [
        'a model, with plugins of its own',
        { model: BASE_MODEL, pluginSelections: only('own') },
        BASE_MODEL,
        only('own'),
      ],
    ])(
      'starts a message in core-daemon, paid for as the model that runs and with the plugins the turn gets, to a chat on %s',
      async (_what, fields, paidAs, picks) => {
        const chat = { ...ON_AGENT, executionContext: 'personal', ...fields };
        await savedAgent();
        onlyServes(paidAs, picks);
        await inToolsOffChat(async ({ tab }) => {
          await expect(send('send-1', message())).resolves.toMatchObject({
            outcome: 'applied',
            messageId: 'm-1',
          });
          expect(main().requests).toEqual([]);
          expect(launches).toMatchObject([
            {
              messageId: 'm-1',
              intent: { model: { selectedModelId: chat.model } },
            },
          ]);
          expect(launches[0]?.host).toBeUndefined();
          expect(await tab(REPO, NEW_CHAT)).toMatchObject({
            model: chat.model,
            ...fields,
            messages: [{ id: 'm-1', agentSent: { sender: AGENT } }],
          });
        }, chat);
      },
    );

    it.each<
      [
        string,
        Partial<AgentModelDefinition> | undefined,
        Partial<PersistedChatTab>,
      ]
    >([
      ['is gone', undefined, {}],
      ['runs on a model of another agent', { baseModel: 'gpt-5.4' }, {}],
      ['runs on a gateway model that is gone', { baseModel: LOST_MODEL }, {}],
      [
        "has plugins that aren't ready",
        { pluginSelections: { ...only(), bundleIds: ['bundle'] } },
        {},
      ],
      [
        'has plugins, while the tools of the chat are off',
        {},
        { deferredToolsAllowed: false },
      ],
    ])(
      'keeps a message to a chat on an Agent in the app when that Agent %s',
      async (_why, change, fields) => {
        const agents = await savedAgent(change);
        if (!change) agents.mockResolvedValue(null);
        await runsInMain(() => undefined, { ...ON_AGENT, ...fields });
      },
    );

    it.each([
      ['claude', true],
      ['claude', false],
      [null, true],
      [null, false],
    ] as const)(
      'leaves the choice of a model to core-daemon when its chat names none (agent: %s, tools on: %s)',
      async (agent, deferredToolsAllowed) => {
        const defaults = await import('../daemon-model-default');
        jest.spyOn(defaults, 'answerDaemonModelDefault').mockResolvedValue({
          status: 'model.default',
          selection: { provider: 'claude', model: BASE_MODEL },
        });
        await inToolsOffChat(
          async () => {
            await expect(send('send-1', message())).resolves.toMatchObject({
              outcome: 'applied',
            });
            expect(main().requests).toEqual([]);
            expect(launches).toMatchObject([
              {
                messageId: 'm-1',
                intent: {
                  model: { selectedModelId: null },
                  harness: { providerType: 'claude' },
                },
              },
            ]);
          },
          {
            providerType: agent,
            executionHarness: agent,
            model: null,
            deferredToolsAllowed,
          },
        );
      },
    );

    it.each([['codex', 'gpt-5.4'], ...projects] as const)(
      'saves nothing when background work of the app starts just before the save for %s',
      async (agent, model) => {
        await inToolsOffChat(
          async () => {
            const preparing = jest.spyOn(
              AgentChatSendAttempt.prototype,
              'prepare',
            );
            jest
              .spyOn(AgentSession, 'chatHasNativeBackgroundWork')
              .mockImplementation(() => preparing.mock.calls.length > 0);
            await expect(send('send-1', message())).resolves.toMatchObject({
              outcome: 'rejected',
              reason: expect.stringContaining('background work') as string,
            });
            expect(daemonSends).toBe(0);
            expect(await messages()).toEqual([]);
            expect(launches).toEqual([]);
            expect(main().requests).toEqual([]);
          },
          { providerType: agent, executionHarness: agent, model },
        );
      },
    );

    it('starts no saved message once its sender lost access to the chat', async () => {
      await inToolsOffChat(async () => {
        jest
          .spyOn(SenderContext, 'revalidateAgentSenderRequest')
          .mockRejectedValue(
            new SenderContext.AgentSenderContextError(
              'not_found',
              'The target chat is not available.',
            ),
          );
        await expect(send('send-1', message())).resolves.toMatchObject({
          outcome: 'rejected',
          reason: expect.stringContaining('did not start') as string,
        });
        expect(await messages()).toEqual(['m-1']);
        expect(launches).toEqual([]);
      });
    });

    it.each<[string, () => void, string, number]>([
      [
        'the trusted connection refuses it',
        (): void => undefined,
        'An agent-sent message is accepted only from the desktop app that checks its sender.',
        0,
      ],
      [
        'core-daemon refuses it, because the chat took another message',
        (): void =>
          serveAgentSends(() =>
            DaemonChatSession.openDaemonChatSession('electron-main:test', []),
          ),
        'The chat queue admitted other sends since they were read.',
        1,
      ],
    ])(
      'never sends a message that names what its chat admitted before, and leaves nothing behind: %s',
      async (_what, connect, reason, asked) => {
        await inToolsOffChat(async () => {
          connect();
          const route = SendLaunch.routeChatSendToDaemon;
          jest
            .spyOn(SendLaunch, 'routeChatSendToDaemon')
            .mockImplementation((request, deps) =>
              route(request, {
                ...deps,
                admittedSince: { userMessageIds: ['m-other'] },
              }),
            );
          const ended = jest.spyOn(UnstartedSend, 'endUnstartedSend');
          await expect(send('send-1', message())).resolves.toMatchObject({
            outcome: 'rejected',
            reason,
          });
          expect(asks).toBe(asked);
          expect(await messages()).toEqual([]);
          expect(launches).toEqual([]);
          expect(main().requests).toEqual([]);
          expect(ended).not.toHaveBeenCalled();
          expect(await notes()).toEqual([]);
        });
      },
    );

    describe("an automation's message, start notice included, while core-daemon takes agent messages", () => {
      const sender = { kind: 'pipeline', automationId: 'schedule-1' } as const;
      const automationDispatch: NonNullable<SendCommand['automationDispatch']> =
        {
          version: 1,
          automationName: 'Nightly triage',
          presentation: 'background',
          executionContext: 'personal',
          initiated: {
            origin: { kind: 'automation', sourceId: 'schedule-1' },
            presentation: 'focus',
          },
        };
      const automated = (): SendCommand =>
        message('m-1', {
          agentSent: {
            sender,
            chatTitle: 'Nightly triage',
            projectLabel: 'Workflow run',
          },
          agentSenderProvenance: {
            version: 1,
            capturedAt: '2026-12-26T09:00:00.000Z',
            acceptedInputId: 'm-1',
            botModeOrigins: [],
            sender,
            owner: { kind: 'personal' },
          },
          automationDispatch,
        });

      it.each([true, false])(
        'runs in main while nobody can say who set it up, and only the next message of an agent goes to core-daemon (tools on: %s)',
        async (deferredToolsAllowed) => {
          const { getAutomationsService } =
            await import('../../automations/service');
          const schedules = jest
            .spyOn(getAutomationsService(), 'allActivities')
            .mockResolvedValue([]);
          await inToolsOffChat(
            async () => {
              await expect(send('send-1', automated())).resolves.toMatchObject({
                outcome: 'applied',
              });
              expect(main().requests).toMatchObject([{ automationDispatch }]);
              expect(main().runs).toEqual(['m-1']);
              expect(daemonSends).toBe(0);
              expect(launches).toEqual([]);
              await expect(
                send('send-2', message('m-2')),
              ).resolves.toMatchObject({ outcome: 'applied' });
              expect(main().runs).toEqual(['m-1']);
              expect(launches).toMatchObject([{ messageId: 'm-2' }]);
              expect(schedules).toHaveBeenCalled();
            },
            { deferredToolsAllowed },
          );
        },
      );

      const REPUBLISHES: Partial<typeof automationDispatch> = {
        artifactRepublishAutomationId: 'schedule-1',
        sharedConnectionWrites: { linear: ['create_issue'] },
        packageOverlay: {
          packageDigest: 'digest-1',
          resources: [
            {
              virtualSourceId: 'package',
              resourceId: 'triage',
              provider: 'claude',
              rootPath: '/packages/triage',
              kind: 'standalone_skill',
              displayName: 'Triage',
              invocationKeys: ['triage'],
            },
          ],
        },
      };
      const allowed = (
        extra: Partial<SendCommand> = {},
        dispatch: Partial<typeof automationDispatch> = {},
      ): SendCommand => ({
        ...automated(),
        automationDispatch: {
          ...automationDispatch,
          ...REPUBLISHES,
          ...dispatch,
        },
        ...extra,
      });
      const proveAuthor = async (): Promise<void> => {
        const [{ getAutomationsService }, sends, payer] = await Promise.all([
          import('../../automations/service'),
          import('../../automations/automation-send'),
          import('../../services/automation-send-payer'),
        ]);
        jest
          .spyOn(getAutomationsService(), 'allActivities')
          .mockResolvedValue([{ id: 'schedule-1' }] as never);
        jest.spyOn(sends, 'isScheduleStarterProven').mockReturnValue(true);
        jest.spyOn(payer, 'assertAutomationPaid').mockResolvedValue(undefined);
        jest
          .spyOn(MessageLookup, 'findDaemonChatMessage')
          .mockImplementation(async (_target, id) =>
            (await messages())?.includes(id) ? { kind: 'saved' } : undefined,
          );
      };
      const NOTICE = 'm-1-automation-info';

      it.each([
        ['claude', 'claude-opus-5-6'],
        ['codex', 'gpt-5.4'],
        ['cursor', 'cursor-default'],
        ['opencode', 'opencode:fixture%2Fmodel'],
        ['antigravity', 'antigravity:gemini-4-neon'],
      ] as const)(
        'runs in core-daemon for %s with all its automation allows, and the app starts no turn',
        async (agent, model) => {
          await proveAuthor();
          await inToolsOffChat(
            async ({ tab }) => {
              const onAgentSendAccepted = jest.fn();
              await expect(
                send('send-1', allowed(), { onAgentSendAccepted }),
              ).resolves.toMatchObject({
                outcome: 'applied',
                messageId: 'm-1',
              });
              expect(main().requests).toEqual([]);
              expect(main().runs).toEqual([]);
              expect(onAgentSendAccepted).toHaveBeenCalledTimes(1);
              expect(launches).toMatchObject([{ messageId: 'm-1' }]);
              expect(launches[0]?.host).toBeUndefined();
              expect(saves).toHaveLength(1);
              expect(saves[0]?.agentSend).toMatchObject({
                provenance: { sender, botModeOrigins: [] },
                automationDispatch: { ...automationDispatch, ...REPUBLISHES },
              });
              expect(await tab(REPO, NEW_CHAT)).toMatchObject({
                executionContext: 'personal',
                messages: [
                  {
                    id: NOTICE,
                    role: 'system',
                    blocks: [
                      {
                        type: 'automation_info',
                        activityName: 'Nightly triage',
                      },
                    ],
                  },
                  { id: 'm-1', agentSent: { sender } },
                ],
              });
            },
            {
              providerType: agent,
              executionHarness: agent,
              model,
              deferredToolsAllowed: true,
            },
          );
        },
      );

      it.each([true, false])(
        'brings its own plugins instead of those of the chat (tools on: %s)',
        async (deferredToolsAllowed) => {
          await proveAuthor();
          await inToolsOffChat(
            async ({ tab }) => {
              await expect(
                send(
                  'send-1',
                  allowed({
                    turnOverride: { version: 1, pluginSelections: only('own') },
                  }),
                ),
              ).resolves.toMatchObject({ outcome: 'applied' });
              expect(main().runs).toEqual([]);
              expect(saves[0]?.agentSend).toMatchObject({
                automationDispatch: { pluginSelections: only('own') },
              });
              expect((await tab(REPO, NEW_CHAT))?.pluginSelections).toEqual(
                only('chat'),
              );
            },
            { deferredToolsAllowed, pluginSelections: only('chat') },
          );
        },
      );

      it('is paid for as the model that runs, and brings its own plugins and those of the Agent its chat is on', async () => {
        await proveAuthor();
        const payer = await import('../../services/automation-send-payer');
        jest
          .spyOn(payer, 'assertAutomationPaid')
          .mockImplementation(({ model }) =>
            model === BASE_MODEL
              ? Promise.resolve()
              : Promise.reject(new Error('Nobody pays for this model.')),
          );
        await savedAgent();
        onlyServes(BASE_MODEL, BOTH_PICKS);
        await inToolsOffChat(
          async () => {
            await expect(
              send(
                'send-1',
                allowed({
                  turnOverride: { version: 1, pluginSelections: OWN_PICKS },
                }),
              ),
            ).resolves.toMatchObject({ outcome: 'applied' });
            expect(main().runs).toEqual([]);
            expect(launches).toMatchObject([{ messageId: 'm-1' }]);
          },
          { ...ON_AGENT, pluginSelections: only('chat') },
        );
      });

      it('runs in core-daemon with the default plugins while the tools of its chat are off', async () => {
        await proveAuthor();
        jest
          .spyOn(GlobalPluginOverlay, 'resolveEffectiveChatPluginSelections')
          .mockResolvedValue(only('default'));
        await inToolsOffChat(async () => {
          await expect(send('send-1', allowed())).resolves.toMatchObject({
            outcome: 'applied',
          });
          expect(main().runs).toEqual([]);
          expect(launches).toHaveLength(1);
        });
      });

      it.each([
        ['full-access', 'auto', 'auto'],
        ['ask', 'auto', 'ask'],
      ] as const)(
        'that asks for %s runs in a chat on %s with %s',
        async (asked, saved, runs) => {
          await proveAuthor();
          jest
            .spyOn(ApprovalRuleSources, 'resolvePersistedApprovalMode')
            .mockImplementation((_project, _task, mode) =>
              Promise.resolve(mode ?? 'ask'),
            );
          jest
            .spyOn(ApprovalAuthority, 'resolveCommittedChatApprovalMode')
            .mockResolvedValue(saved);
          await inToolsOffChat(
            async () => {
              await expect(
                send(
                  'send-1',
                  allowed({
                    turnOverride: { version: 1, approvalMode: asked },
                  }),
                ),
              ).resolves.toMatchObject({ outcome: 'applied' });
              expect(main().runs).toEqual([]);
              expect(launches[0]).toMatchObject({
                intent: { approval: { mode: runs } },
              });
              expect(saves[0]?.agentSend).toMatchObject({
                automationDispatch: { ownApprovals: true },
              });
            },
            { deferredToolsAllowed: true, approvalMode: saved },
          );
        },
      );

      const scheduled = (scheduleId?: string): SendCommand => ({
        ...message(),
        automationDispatch: {
          version: 1,
          automationName: 'Check the build',
          presentation: 'background',
          executionContext: 'personal',
          ...(scheduleId && { scheduleId }),
        },
      });

      it.each([6, 7, 8, CORE_CHAT_MESSAGE_SEND_CLAUDE_LOGIN_REVISION])(
        'keeps the message an agent scheduled in the app while core-daemon is on revision %d',
        async (older) => {
          await proveAuthor();
          sendRevision = older;
          await inToolsOffChat(
            async () => {
              await expect(
                send('send-1', scheduled('schedule-1')),
              ).resolves.toMatchObject({ outcome: 'applied' });
              expect(asks).toBe(0);
              expect(saves).toEqual([]);
              expect(launches).toEqual([]);
              expect(main().runs).toEqual(['m-1']);
              expect(main().requests).toMatchObject([
                { automationDispatch: { scheduleId: 'schedule-1' } },
              ]);
            },
            { deferredToolsAllowed: true },
          );
        },
      );

      it('sends the message an agent scheduled with its schedule and its own sender, and the app starts no turn', async () => {
        await proveAuthor();
        await inToolsOffChat(
          async ({ savedSchedules }) => {
            savedSchedules.set('schedule-1', {
              id: 'schedule-1',
              action: {
                type: 'worktree_session_prompt',
                workspaceId: REPO.projectId,
                worktreeId: REPO.worktreeId,
                chatId: NEW_CHAT,
              },
              agentScheduledSend: {
                provenance: {
                  sender: AGENT,
                  owner: { kind: 'personal' },
                  botModeOrigins: [],
                },
                botModeOriginsChecked: true,
              },
            });
            await expect(send('send-0', scheduled())).rejects.toThrow();
            expect(saves).toEqual([]);
            await expect(
              send('send-1', scheduled('schedule-1')),
            ).resolves.toMatchObject({ outcome: 'applied' });
            expect(main().runs).toEqual([]);
            expect(saves).toHaveLength(1);
            expect(saves[0]?.agentSend).toMatchObject({
              provenance: { sender: AGENT },
              automationDispatch: { scheduleId: 'schedule-1' },
            });
          },
          { deferredToolsAllowed: true },
        );
      });

      describe('CAN-9909: once it is due', () => {
        const DUE = 'automation-run-1';
        type Send = typeof AgentScheduleSend.sendAgentScheduleInCoreDaemon;
        const { agentSent, agentSenderProvenance, hiddenContext } =
          message(DUE);
        const STORED = {
          id: 'schedule-1',
          action: {
            type: 'worktree_session_prompt',
            workspaceId: REPO.projectId,
            worktreeId: REPO.worktreeId,
            chatId: NEW_CHAT,
          },
          agentScheduledSend: {
            version: 1,
            agentSent,
            provenance: agentSenderProvenance,
            botModeOriginsChecked: true,
          },
        };
        const due = async (
          request: Partial<Parameters<Send>[0]> = {},
          savedContext = 'personal',
        ): ReturnType<Send> => {
          const { sendAgentScheduleInCoreDaemon } =
            await import('../../automations/agent-schedule-send');
          return sendAgentScheduleInCoreDaemon(
            {
              ...REPO,
              chatId: NEW_CHAT,
              userMessageId: DUE,
              text: 'Look at this',
              agentSent,
              agentSenderProvenance,
              hiddenContext,
              initiationSource: 'automation',
              nativeAutomationRunInputId: DUE,
              nativeAutomationScheduleId: 'schedule-1',
              automationName: 'Later',
              preserveActiveTab: true,
              ...request,
            },
            { executionContext: 'personal' },
            {
              pluginsInUse: undefined,
              changesChatSettings: false,
              authorStarterRecorded: false,
            },
            savedContext,
          );
        };
        const inChat = (
          run: () => Promise<void>,
          fields: Partial<PersistedChatTab> = {},
          stored: object | null = STORED,
        ): Promise<void> =>
          inToolsOffChat(
            async ({ savedSchedules }) => {
              const [{ getAutomationsService }, payer] = await Promise.all([
                import('../../automations/service'),
                import('../../services/automation-send-payer'),
              ]);
              jest
                .spyOn(getAutomationsService(), 'allActivities')
                .mockResolvedValue([STORED] as never);
              jest
                .spyOn(payer, 'assertAutomationPaid')
                .mockResolvedValue(undefined);
              jest
                .spyOn(MessageLookup, 'findDaemonChatMessage')
                .mockImplementation(async (_target, id) =>
                  (await messages())?.includes(id)
                    ? { kind: 'saved' }
                    : undefined,
                );
              if (stored) savedSchedules.set('schedule-1', stored);
              await run();
            },
            { deferredToolsAllowed: true, ...fields },
          );

        it('runs in core-daemon with its schedule and sender, once, also after a lost answer', async () => {
          await inChat(async () => {
            main().losesSends = 1;
            await expect(due()).resolves.toEqual({ chatId: NEW_CHAT });
            expect(saves).toHaveLength(1);
            expect(saves[0]?.agentSend).toMatchObject({
              provenance: { sender: AGENT, botModeOrigins: [] },
              automationDispatch: {
                scheduleId: 'schedule-1',
                automationName: 'Later',
                presentation: 'background',
                executionContext: 'personal',
              },
            });
            expect(launches).toMatchObject([{ messageId: DUE }]);
            expect(launches[0]?.host).toBeUndefined();
            expect((await messages())?.filter((id) => id === DUE)).toHaveLength(
              1,
            );
            expect(main().requests).toEqual([]);
            expect(main().runs).toEqual([]);
            expect(await notes()).toEqual([]);
          });
        });

        const asIs = (): void => undefined;
        it.each<
          [
            string,
            Partial<Parameters<Send>[0]>,
            Partial<PersistedChatTab>,
            () => void,
          ]
        >([
          [
            'while a secret is saved',
            {},
            {},
            (): void =>
              void jest
                .spyOn(AgentSecrets, 'readChatSecretPresence')
                .mockResolvedValue({ ...NO_SECRETS, allChats: 'present' }),
          ],
          [
            'while core-daemon is older',
            {},
            {},
            (): void => {
              sendRevision =
                CORE_CHAT_MESSAGE_SEND_AUTOMATION_DISPATCH_REVISION - 1;
            },
          ],
          ['in a chat on Auto', {}, { modelSelectionMode: 'auto' }, asIs],
          [
            'on Persistent effort',
            {},
            { modelConfig: { thinkingLevel: 'persistent' } },
            asIs,
          ],
          ['with files', { attachmentPaths: ['/tmp/report.md'] }, {}, asIs],
          [
            'with approvals of its own',
            { approvalMode: 'full-access' },
            {},
            asIs,
          ],
          [
            'that an agent nobody can place runs now',
            { botModeOriginsUnrecorded: true },
            {},
            asIs,
          ],
          [
            'that a Bot runs now',
            { botModeOrigins: ['bot_00000000000000000000000001'] },
            {},
            asIs,
          ],
        ])(
          'is handed back to the app before anything is saved: %s',
          async (_when, request, fields, given) => {
            await inChat(async () => {
              given();
              await expect(due(request)).resolves.toBeUndefined();
              expect(asks).toBe(0);
              expect(saves).toEqual([]);
              expect(launches).toEqual([]);
              expect(await messages()).toEqual([]);
              expect(main().requests).toEqual([]);
            }, fields);
          },
        );

        it('is handed back when it runs for another account than its schedule saved', async () => {
          await inChat(async () => {
            await expect(
              due({}, 'org:11111111-1111-4111-8111-111111111111'),
            ).resolves.toBeUndefined();
            expect(asks).toBe(0);
          });
        });

        it.each<[string, object | null]>([
          ['is gone', null],
          [
            'names another sender',
            {
              ...STORED,
              agentScheduledSend: {
                ...STORED.agentScheduledSend,
                provenance: {
                  ...agentSenderProvenance,
                  sender: { ...AGENT, chatId: 'someone-else' },
                },
              },
            },
          ],
        ])(
          'fails and is sent nowhere else when its saved schedule %s',
          async (_what, stored) => {
            await inChat(
              async () => {
                await expect(due()).rejects.toThrow(/saved schedule/);
                expect(await messages()).toEqual([]);
                expect(launches).toEqual([]);
                expect(main().requests).toEqual([]);
              },
              {},
              stored,
            );
          },
        );

        const BOT = 'bot_00000000000000000000000001';
        it.each<
          [string, Partial<Parameters<Send>[0]>, readonly string[] | undefined]
        >([
          ['nobody can place', { botModeOriginsUnrecorded: true }, undefined],
          ['a Bot started', { botModeOrigins: [BOT] }, [BOT]],
        ])(
          'runs on Claude with the limits of its starter when an agent that %s runs it now',
          async (_who, record, list) => {
            sendRevision = CORE_CHAT_MESSAGE_SEND_LIMITED_TURNS_REVISION;
            const checks = await import('../daemon-turn-tool-check');
            jest
              .spyOn(checks, 'losesFollowUpWorkInCoreDaemon')
              .mockResolvedValue(false);
            await inChat(
              async () => {
                await expect(due(record)).resolves.toEqual({
                  chatId: NEW_CHAT,
                });
                expect(saves).toHaveLength(1);
                const sent = saves[0]?.agentSend as
                  | { provenance: { botModeOrigins?: unknown } }
                  | undefined;
                expect(sent).toMatchObject({ provenance: { sender: AGENT } });
                expect(sent?.provenance.botModeOrigins).toEqual(list);
              },
              {
                providerType: 'claude',
                executionHarness: 'claude',
                model: 'claude-opus-5-6',
              },
            );
          },
        );
      });

      it.each([
        ['codex', undefined],
        ['cursor', { provider: 'codex', model: 'gpt-5.4' }],
      ] as const)(
        'leaves the choice of a model to core-daemon when its %s chat names none',
        async (providerType, selection) => {
          await proveAuthor();
          if (selection) {
            jest.replaceProperty(TOOLS_ON_GAPS, 'codex', { everyChat: [] });
            const defaults = await import('../daemon-model-default');
            jest
              .spyOn(defaults, 'answerDaemonModelDefault')
              .mockResolvedValue({ status: 'model.default', selection });
          }
          await inToolsOffChat(
            async ({ tab }) => {
              const chat = await tab(REPO, NEW_CHAT);
              if (!chat) throw new Error('Expected the chat');
              const { agentSendForDaemon } =
                await import('../../services/agent-chat-daemon-send');
              const { agentSent, agentSenderProvenance, hiddenContext } =
                automated();
              const picked = await agentSendForDaemon(
                {
                  ...REPO,
                  chatId: NEW_CHAT,
                  userMessageId: 'm-1',
                  text: 'Message m-1',
                  providerType,
                  deferredToolsAllowed: true,
                  agentSent,
                  agentSenderProvenance,
                  hiddenContext,
                  automationDispatch,
                },
                chat,
              );
              expect(picked).toMatchObject({
                userMessageId: 'm-1',
                providerType,
              });
              expect(picked).not.toHaveProperty('model');
            },
            {
              deferredToolsAllowed: true,
              ...(selection && {
                providerType,
                model: null,
                executionHarness: null,
              }),
            },
          );
        },
      );

      it("CAN-9909: checks a schedule's message for the agent of the default when its chat names no model", async () => {
        await proveAuthor();
        const defaults = await import('../daemon-model-default');
        jest.spyOn(defaults, 'answerDaemonModelDefault').mockResolvedValue({
          status: 'model.default',
          selection: { provider: 'claude', model: 'claude-opus-5-6' },
        });
        const checks = await import('../daemon-turn-tool-check');
        jest
          .spyOn(checks, 'losesFollowUpWorkInCoreDaemon')
          .mockResolvedValue(true);
        await inToolsOffChat(
          async ({ tab }) => {
            const chat = await tab(REPO, NEW_CHAT);
            if (!chat) throw new Error('Expected the chat');
            const { agentSendForDaemon } =
              await import('../../services/agent-chat-daemon-send');
            const { agentSent, agentSenderProvenance, hiddenContext } =
              automated();
            await expect(
              agentSendForDaemon(
                {
                  ...REPO,
                  chatId: NEW_CHAT,
                  userMessageId: 'm-1',
                  text: 'Message m-1',
                  providerType: 'cursor',
                  deferredToolsAllowed: true,
                  agentSent,
                  agentSenderProvenance,
                  hiddenContext,
                  automationDispatch,
                },
                chat,
              ),
            ).resolves.toBe('automation_follow_up_work');
          },
          {
            deferredToolsAllowed: true,
            providerType: 'cursor',
            model: null,
            executionHarness: null,
          },
        );
      });

      it('shows the start of a name that is too long, and runs', async () => {
        await proveAuthor();
        await inToolsOffChat(
          async () => {
            await expect(
              send('send-1', allowed({}, { automationName: 'n'.repeat(600) })),
            ).resolves.toMatchObject({ outcome: 'applied' });
            expect(main().runs).toEqual([]);
            expect(saves[0]?.agentSend).toMatchObject({
              automationDispatch: { automationName: 'n'.repeat(512) },
            });
          },
          { deferredToolsAllowed: true },
        );
      });

      it('keeps the agent that asked for the run, and holds the turn to the approvals of the chat', async () => {
        await proveAuthor();
        const agentOrigin = {
          projectId: 'sender-project',
          worktreeId: 'sender-task',
          chatId: 'sender-chat',
        };
        await inToolsOffChat(
          async () => {
            const asked = allowed();
            await expect(
              send('send-1', {
                ...asked,
                agentSenderProvenance: {
                  ...asked.agentSenderProvenance,
                  agentOrigin,
                } as SendCommand['agentSenderProvenance'],
              }),
            ).resolves.toMatchObject({ outcome: 'applied' });
            expect(main().runs).toEqual([]);
            expect(saves[0]?.agentSend).toMatchObject({
              provenance: { agentOrigin },
            });
            expect(launches[0]).toMatchObject({
              intent: { approval: { mode: 'ask' } },
            });
          },
          { deferredToolsAllowed: true },
        );
      });

      it('is saved and started once after a lost save, a restart of core-daemon and a lost start', async () => {
        await proveAuthor();
        await inToolsOffChat(
          async ({ restart }) => {
            main().losesSends = 1;
            losesLaunches = 1;
            let restarted: Promise<void> | undefined;
            main().onLost = (): void => {
              restarted = restart();
            };
            jest
              .spyOn(SenderContext, 'withAgentSenderAuthority')
              .mockImplementation(async (request, handoff) => {
                await restarted;
                return runAsVerifiedAgentSend(request, handoff);
              });
            await expect(send('send-1', allowed())).resolves.toMatchObject({
              outcome: 'applied',
            });
            expect(main().runs).toEqual([]);
            expect(daemonSends).toBe(2);
            expect(
              new Set(launches.map(({ launchRequestId }) => launchRequestId))
                .size,
            ).toBe(1);
            expect(await messages()).toEqual([NOTICE, 'm-1']);
          },
          { deferredToolsAllowed: true },
        );
      });

      it.each([
        ['had started', { state: 'accepted', acceptedRevision: 3 }, true],
        ['had not started', { state: 'admitted' }, false],
      ] as const)(
        'is not sent again by a step that runs again after the app restarted, when its turn %s',
        async (_what, launch, began) => {
          await proveAuthor();
          await inToolsOffChat(
            async () => {
              await send('send-1', allowed());
              await forgetSends();
              jest
                .spyOn(UnstartedSend, 'endUnstartedSend')
                .mockResolvedValue(began ? 'unchanged' : 'ended');
              jest
                .spyOn(CommittedChatScope, 'readCommittedChatTurns')
                .mockResolvedValue({
                  launchAttempts: [
                    {
                      chatId: NEW_CHAT,
                      messageId: 'm-1',
                      ...launch,
                      admissionGeneration: 1,
                    },
                  ],
                  tabsFile: { version: 1, tabs: [] },
                } as never);
              const again = send('send-1', allowed());
              if (began)
                await expect(again).resolves.toMatchObject({
                  outcome: 'applied',
                });
              else
                await expect(again).rejects.toThrow(
                  'The message is in the chat',
                );
              expect(saves).toHaveLength(1);
              expect(launches).toHaveLength(1);
              expect(main().runs).toEqual([]);
              expect(await messages()).toEqual([NOTICE, 'm-1']);
            },
            { deferredToolsAllowed: true },
          );
        },
      );

      it('starts nothing when its run ends after the save and before the start', async () => {
        await proveAuthor();
        const step = {
          kind: 'pipeline',
          executionId: 'execution-1',
          pipelineId: 'pipeline-1',
          stepId: 'send',
          automationId: 'schedule-1',
        } as const;
        await inToolsOffChat(
          async ({ tab }) => {
            const run = new AbortController();
            onSaved = (): void => run.abort();
            const asked = allowed(
              {
                agentSent: {
                  sender: step,
                  chatTitle: 'Nightly triage',
                  projectLabel: 'Workflow run',
                },
              },
              { initiated: undefined },
            );
            await expect(
              runLiveSendStep(step, run.signal, () =>
                send('send-1', {
                  ...asked,
                  agentSenderProvenance: {
                    ...asked.agentSenderProvenance,
                    sender: step,
                  } as SendCommand['agentSenderProvenance'],
                }),
              ),
            ).rejects.toThrow();
            expect(saves).toHaveLength(1);
            expect(launches).toEqual([]);
            expect(main().runs).toEqual([]);
            expect(
              (await tab(REPO, NEW_CHAT))?.interruptedTurns,
            ).toHaveProperty('m-1');
          },
          { deferredToolsAllowed: true },
        );
      });

      it('saves nothing when nobody can pay for it', async () => {
        await proveAuthor();
        const payer = await import('../../services/automation-send-payer');
        jest
          .spyOn(payer, 'assertAutomationPaid')
          .mockRejectedValue(new Error('This workspace is out of AI Credits.'));
        await inToolsOffChat(
          async () => {
            await expect(send('send-1', allowed())).resolves.toMatchObject({
              outcome: 'rejected',
              reason: 'This workspace is out of AI Credits.',
            });
            expect(saves).toEqual([]);
            expect(await messages()).toEqual([]);
            expect(main().runs).toEqual([]);
          },
          { deferredToolsAllowed: true },
        );
      });

      it.each([6, 7, 8, CORE_CHAT_MESSAGE_SEND_CLAUDE_LOGIN_REVISION])(
        'never sends its details to a core-daemon on revision %d, and runs in the app then',
        async (older) => {
          await proveAuthor();
          sendRevision = older;
          await inToolsOffChat(
            async () => {
              await expect(send('send-1', allowed())).resolves.toMatchObject({
                outcome: 'applied',
              });
              expect(saves).toEqual([]);
              expect(launches).toEqual([]);
              expect(main().runs).toEqual(['m-1']);
            },
            { deferredToolsAllowed: true },
          );
        },
      );

      it.each<[string, Partial<ChatSendMessageRequest>]>([
        ['its subscription', { subscriptionBillingOverride: true }],
        [
          'AI Credits',
          {
            aiCreditsRouting: {
              active: true,
              scope: 'persistent',
              activatedAt: 1,
            },
          },
        ],
      ])(
        'CAN-9909: leaves the app when it pays with %s as its chat does, and stays when only it does',
        async (_name, choice) => {
          await proveAuthor();
          await inToolsOffChat(
            async ({ tab }) => {
              const chat = await tab(REPO, NEW_CHAT);
              if (!chat) throw new Error('Expected the chat');
              const { agentSendForDaemon } =
                await import('../../services/agent-chat-daemon-send');
              const { agentSent, agentSenderProvenance, hiddenContext } =
                automated();
              const request: ChatSendMessageRequest = {
                ...REPO,
                chatId: NEW_CHAT,
                userMessageId: 'm-1',
                text: 'Message m-1',
                providerType: 'codex',
                deferredToolsAllowed: true,
                agentSent,
                agentSenderProvenance,
                hiddenContext,
                automationDispatch,
              };
              await expect(
                agentSendForDaemon({ ...request, ...choice }, chat),
              ).resolves.toBe('billing_choice');
              const sent = await agentSendForDaemon(
                { ...request, ...choice },
                { ...chat, ...choice },
              );
              expect(sent).toMatchObject({ userMessageId: 'm-1' });
              for (const field of Object.keys(choice))
                expect(sent).not.toHaveProperty(field);
              await expect(
                agentSendForDaemon(request, chat),
              ).resolves.toMatchObject({ userMessageId: 'm-1' });
            },
            { deferredToolsAllowed: true },
          );
        },
      );

      describe('from an author who is a Bot or was never proven', () => {
        const BOT_AUTHOR = `bot_${'0'.repeat(26)}` as const;
        const from = (botModeOrigins?: BotModeOrigins): SendCommand => {
          const { agentSenderProvenance, ...mine } = allowed();
          if (!agentSenderProvenance) throw new Error('Expected a sender');
          const { botModeOrigins: _none, ...provenance } =
            agentSenderProvenance;
          void _none;
          return {
            ...mine,
            agentSenderProvenance: {
              ...provenance,
              ...(botModeOrigins && { botModeOrigins }),
            },
          };
        };
        const AGENT_MODELS = {
          claude: 'claude-opus-5-6',
          codex: 'gpt-5.4',
          cursor: 'cursor-default',
          opencode: 'opencode:fixture%2Fmodel',
          antigravity: 'antigravity:gemini-4-neon',
        } as const;
        const sendFrom = async (
          who: BotModeOrigins | undefined,
          revision: number,
          agent: keyof typeof AGENT_MODELS = 'claude',
        ): Promise<readonly string[]> => {
          const ranInApp: string[] = [];
          await proveAuthor();
          const sends = await import('../../automations/automation-send');
          jest.spyOn(sends, 'isScheduleStarterProven').mockReturnValue(false);
          sendRevision = revision;
          await inToolsOffChat(
            async () => {
              await expect(send('send-1', from(who))).resolves.toMatchObject({
                outcome: 'applied',
              });
              ranInApp.push(...main().runs);
            },
            {
              providerType: agent,
              executionHarness: agent,
              model: AGENT_MODELS[agent],
              deferredToolsAllowed: true,
            },
          );
          return ranInApp;
        };

        const gatedAt = (mode: 'read-only' | 'autopilot' | Error): void => {
          jest.spyOn(BotRollout, 'isBotModesEnabled').mockReturnValue(true);
          jest
            .spyOn(BotRollout, 'isBotModesShellEnabled')
            .mockReturnValue(true);
          const deps = DEFAULT_BOT_MODE_GATE_DEPS;
          jest
            .spyOn(deps, 'resolveActingBot')
            .mockImplementation(() => Promise.resolve(BOT_AUTHOR));
          jest
            .spyOn(deps, 'readContext')
            .mockImplementation(() => Promise.resolve({ kind: 'personal' }));
          jest
            .spyOn(deps, 'readChatAccessMode')
            .mockImplementation(() => Promise.resolve(null));
          jest.spyOn(deps, 'readMode').mockImplementation(() =>
            mode instanceof Error
              ? Promise.reject(mode)
              : Promise.resolve({
                  mode,
                  source: 'built-in',
                  cappedByOrg: false,
                  orgMaxMode: null,
                }),
          );
        };

        it('runs on Claude in core-daemon, which is told that nobody proved the author', async () => {
          gatedAt('read-only');
          const ranInApp = await sendFrom(
            undefined,
            CORE_CHAT_MESSAGE_SEND_LIMITED_TURNS_REVISION,
          );
          expect(ranInApp).toEqual([]);
          expect(saves).toHaveLength(1);
          const { provenance } = Object(saves[0]?.agentSend) as {
            provenance: Record<string, unknown>;
          };
          expect(provenance.botModeOrigins).toBeUndefined();
        });

        it.each([
          ['is on Autopilot', 'autopilot'],
          ['may still wake itself, though only on Read-only', 'read-only'],
          ['has a mode nobody can read', new Error('The Bot is gone.')],
        ] as const)(
          'stays in the app, and says why, while its Bot %s',
          async (_name, mode) => {
            gatedAt(mode);
            const info = jest.spyOn(MainLogging, 'logMainProcessInfo');
            const ranInApp = await sendFrom(
              [BOT_AUTHOR],
              CORE_CHAT_MESSAGE_SEND_LIMITED_TURNS_REVISION,
            );
            expect(asks).toBe(0);
            expect(saves).toEqual([]);
            expect(launches).toEqual([]);
            expect(ranInApp).toEqual(['m-1']);
            expect(info).toHaveBeenCalledWith(
              expect.stringContaining('automation_follow_up_work'),
            );
          },
        );

        it.each(
          (['codex', 'cursor', 'opencode', 'antigravity'] as const).flatMap(
            (agent) =>
              [[BOT_AUTHOR], undefined].map((who) => [agent, who] as const),
          ),
        )(
          'stays in the app on %s, whose calls core-daemon does not check, and says why (%j)',
          async (agent, who) => {
            const info = jest.spyOn(MainLogging, 'logMainProcessInfo');
            const ranInApp = await sendFrom(
              who,
              CORE_CHAT_MESSAGE_SEND_LIMITED_TURNS_REVISION,
              agent,
            );
            expect(asks).toBe(0);
            expect(saves).toEqual([]);
            expect(launches).toEqual([]);
            expect(ranInApp).toEqual(['m-1']);
            expect(info).toHaveBeenCalledWith(
              expect.stringContaining('automation_starter'),
            );
          },
        );

        it.each<
          [string, BotModeOrigins | undefined, number, 'claude' | 'codex']
        >([
          [
            'core-daemon has no check yet',
            [BOT_AUTHOR],
            CORE_CHAT_MESSAGE_SEND_AUTOMATION_DISPATCH_REVISION,
            'claude',
          ],
          [
            'core-daemon has no check yet',
            undefined,
            CORE_CHAT_MESSAGE_SEND_AUTOMATION_DISPATCH_REVISION,
            'claude',
          ],
          [
            'its empty list proves nothing',
            [],
            CORE_CHAT_MESSAGE_SEND_LIMITED_TURNS_REVISION,
            'claude',
          ],
        ])(
          'stays in the app while %s (%j, revision %d, %s)',
          async (_name, who, revision, agent) => {
            const ranInApp = await sendFrom(who, revision, agent);
            expect(asks).toBe(0);
            expect(saves).toEqual([]);
            expect(launches).toEqual([]);
            expect(ranInApp).toEqual(['m-1']);
          },
        );
      });

      it.each<[string, Partial<ChatSendMessageRequest>]>([
        ['copilot', { providerType: 'copilot', executionHarness: 'copilot' }],
        ...(
          [
            ['cursor', 'cursor-default'],
            ['copilot', 'copilot:gpt-test'],
            ['opencode', 'opencode:fixture%2Fmodel'],
            ['antigravity', 'antigravity:gemini-4-neon'],
          ] as const
        ).flatMap(([agent, model]) => {
          const chat = { providerType: agent, executionHarness: agent, model };
          const owned = {
            ...automationDispatch,
            executionContext: 'org:11111111-1111-4111-8111-111111111111',
          };
          return [chat, { ...chat, automationDispatch: owned }].map(
            (change): [string, Partial<ChatSendMessageRequest>] => [
              'automation_owner',
              change,
            ],
          );
        }),
        [
          'automation_details',
          {
            automationDispatch: {
              ...automationDispatch,
              sharedConnectionWrites: { linear: ['w'.repeat(513)] },
            },
          },
        ],
      ])('stays in the app as %s', async (reason, change) => {
        if (reason === 'copilot') copilotTurn = COPILOT_ELSEWHERE;
        await proveAuthor();
        jest
          .spyOn(ApprovalRuleSources, 'resolvePersistedApprovalMode')
          .mockResolvedValue('ask');
        await inToolsOffChat(
          async ({ tab }) => {
            const chat = await tab(REPO, NEW_CHAT);
            if (!chat) throw new Error('Expected the chat');
            const { agentSendForDaemon } =
              await import('../../services/agent-chat-daemon-send');
            const { agentSent, agentSenderProvenance, hiddenContext } =
              automated();
            if (reason === 'automation_owner')
              jest
                .spyOn(ModelPolicy, 'isModelBlockedByStoredPolicy')
                .mockResolvedValue(true);
            if (reason === 'automation_owner' && !change.automationDispatch)
              jest
                .spyOn(AuthorizationFacts, 'readChatAuthorizationFacts')
                .mockResolvedValue({
                  executionContext: 'org:11111111-1111-4111-8111-111111111111',
                });
            await expect(
              agentSendForDaemon(
                {
                  ...REPO,
                  chatId: NEW_CHAT,
                  userMessageId: 'm-1',
                  text: 'Message m-1',
                  providerType: 'codex',
                  model: 'gpt-5.4',
                  deferredToolsAllowed: true,
                  agentSent,
                  agentSenderProvenance,
                  hiddenContext,
                  automationDispatch,
                  ...change,
                },
                chat,
              ),
            ).resolves.toBe(reason);
          },
          { deferredToolsAllowed: true },
        );
      });
    });

    it.each([
      ['claude', 'claude-opus-5-6'],
      ['codex', 'gpt-5.4'],
      ['cursor', 'cursor-default'],
      ['opencode', 'opencode:fixture%2Fmodel'],
      ['antigravity', 'antigravity:gemini-4-neon'],
    ] as const)(
      "CAN-9910: keeps an automation's message to a %s chat in the app while a secret is saved",
      async (agent, model) => {
        jest
          .spyOn(AgentSecrets, 'readChatSecretPresence')
          .mockResolvedValue({ ...NO_SECRETS, allChats: 'present' });
        const { getAutomationsService } =
          await import('../../automations/service');
        jest
          .spyOn(getAutomationsService(), 'allActivities')
          .mockResolvedValue([]);
        const info = jest.spyOn(MainLogging, 'logMainProcessInfo');
        const sender = {
          kind: 'pipeline',
          automationId: 'schedule-1',
        } as const;
        await inToolsOffChat(
          async () => {
            await expect(
              send(
                'send-1',
                message('m-1', {
                  agentSent: {
                    sender,
                    chatTitle: 'Nightly triage',
                    projectLabel: 'Workflow run',
                  },
                  agentSenderProvenance: {
                    version: 1,
                    capturedAt: '2026-12-26T09:00:00.000Z',
                    acceptedInputId: 'm-1',
                    botModeOrigins: [],
                    sender,
                    owner: { kind: 'personal' },
                  },
                  automationDispatch: {
                    version: 1,
                    automationName: 'Nightly triage',
                    presentation: 'background',
                    executionContext: 'personal',
                  },
                }),
              ),
            ).resolves.toMatchObject({ outcome: 'applied' });
            expect(saves).toEqual([]);
            expect(launches).toEqual([]);
            expect(main().runs).toEqual(['m-1']);
            expect(info).toHaveBeenCalledWith(
              expect.stringMatching(/runs in the app: secrets$/),
            );
          },
          {
            providerType: agent,
            executionHarness: agent,
            model,
            deferredToolsAllowed: true,
          },
        );
      },
    );

    const SCHEDULE_BOT = `bot_${'0'.repeat(26)}` as const;
    it.each([
      ['a Bot', [SCHEDULE_BOT], false, [SCHEDULE_BOT]],
      ['nobody, though no author says so', [], false, undefined],
      ['nobody, as its author says', [], true, []],
      ['nobody it can name', undefined, false, undefined],
    ] as const)(
      'CAN-9909: an automation with %s behind it is told to core-daemon that way in Cowork',
      async (_who, botModeOrigins, proven, told) => {
        const [settings, schedules, workspaces, agentSends] = await Promise.all(
          [
            import('../../lib/stored-send-settings'),
            import('../../services/schedule-message-daemon-send'),
            import('../../lib/workspace-registry'),
            import('../../services/agent-chat-daemon-send'),
          ],
        );
        jest.spyOn(schedules, 'isProvenNow').mockResolvedValue(proven);
        const kept = jest
          .spyOn(settings, 'appSendKeptBy')
          .mockResolvedValue('other_chat_kind');
        const authority = jest
          .spyOn(SenderContext, 'withAgentSenderAuthority')
          .mockResolvedValue(undefined);
        const sender = {
          kind: 'pipeline',
          automationId: 'schedule-1',
        } as const;
        await inToolsOffChat(
          async ({ tab }) => {
            const chat = await tab(REPO, NEW_CHAT);
            if (!chat) throw new Error('Expected the chat');
            jest.spyOn(workspaces, 'isCoworkWorkspace').mockReturnValue(true);
            const { hiddenContext } = message();
            const sent: ChatSendMessageRequest = {
              ...REPO,
              chatId: NEW_CHAT,
              userMessageId: 'm-1',
              text: 'Message m-1',
              providerType: 'claude',
              model: 'claude-opus-5-6',
              deferredToolsAllowed: true,
              agentSent: {
                sender,
                chatTitle: 'Nightly triage',
                projectLabel: 'Workflow run',
              },
              agentSenderProvenance: {
                version: 1,
                capturedAt: '2026-12-28T09:00:00.000Z',
                acceptedInputId: 'm-1',
                sender,
                owner: { kind: 'personal' },
                ...(botModeOrigins && { botModeOrigins: [...botModeOrigins] }),
              },
              hiddenContext,
              automationDispatch: {
                version: 1,
                automationName: 'Nightly triage',
                presentation: 'background',
                executionContext: 'personal',
              },
            };
            await expect(
              agentSends.agentSendForDaemon(sent, chat),
            ).resolves.toBe('other_chat_kind');
            expect(kept).toHaveBeenLastCalledWith(
              'schedule',
              expect.objectContaining({ botModeOrigins: told }),
            );
            const routed: ChatSendRouteFacts | undefined =
              kept.mock.lastCall?.[1];
            expect(routed?.[SENT_UNATTENDED]?.provenSchedule).toBe(
              proven ? true : undefined,
            );
            const starterUnread = botModeOrigins?.length === 0 && !proven;
            await agentSends.createAgentDaemonSend(
              sent,
              {
                ...sent,
                [SENT_UNATTENDED]: { ...(starterUnread && { starterUnread }) },
              },
              new AgentChatSendAttempt('m-1'),
              { commandId: 'send-1' },
            )();
            expect(
              authority.mock.lastCall?.[0].agentSenderProvenance
                ?.botModeOrigins,
            ).toEqual(told);
          },
          { deferredToolsAllowed: true },
        );
      },
    );

    it.each([
      [false, false, 'secrets', 0],
      [true, false, 'other_chat_kind', 0],
      [true, true, 'secrets', 1],
    ] as const)(
      'CAN-9909: while a secret is saved, a message in Cowork (%s) of an automation (%s) is kept in the app for: %s',
      async (inCowork, automated, reason, checks) => {
        jest
          .spyOn(AgentSecrets, 'readChatSecretPresence')
          .mockResolvedValue({ ...NO_SECRETS, allChats: 'present' });
        const [settings, automations, workspaces, { agentSendForDaemon }] =
          await Promise.all([
            import('../../lib/stored-send-settings'),
            import('../../automations/automation-chat-send'),
            import('../../lib/workspace-registry'),
            import('../../services/agent-chat-daemon-send'),
          ]);
        jest
          .spyOn(settings, 'appSendKeptBy')
          .mockResolvedValue('other_chat_kind');
        const kept = jest
          .spyOn(automations, 'savedSecretsKeepInApp')
          .mockResolvedValue('secrets_present');
        await inToolsOffChat(
          async ({ tab }) => {
            const chat = await tab(REPO, NEW_CHAT);
            if (!chat) throw new Error('Expected the chat');
            jest
              .spyOn(workspaces, 'isCoworkWorkspace')
              .mockReturnValue(inCowork);
            const { agentSent, agentSenderProvenance, hiddenContext } =
              message();
            await expect(
              agentSendForDaemon(
                {
                  ...REPO,
                  chatId: NEW_CHAT,
                  userMessageId: 'm-1',
                  text: 'Message m-1',
                  providerType: 'claude',
                  model: 'claude-opus-5-6',
                  deferredToolsAllowed: true,
                  agentSent,
                  agentSenderProvenance,
                  hiddenContext,
                  ...(automated && {
                    automationDispatch: {
                      version: 1 as const,
                      automationName: 'Nightly triage',
                      presentation: 'background' as const,
                      executionContext: 'personal',
                    },
                  }),
                },
                chat,
              ),
            ).resolves.toBe(reason);
            expect(kept).toHaveBeenCalledTimes(checks);
          },
          { deferredToolsAllowed: true },
        );
      },
    );

    it.each([
      ['present', true, true, 'other_chat_kind'],
      ['present', true, false, 'secrets'],
      ['present', false, true, 'secrets'],
      ['unknown', true, true, 'secrets'],
    ] as const)(
      'CAN-9909: a message of another agent to a Copilot project chat, with secrets %s, that core-daemon hides (%s, now: %s), is kept in the app for: %s',
      async (allChats, serves, hides, reason) => {
        jest
          .spyOn(AgentSecrets, 'readChatSecretPresence')
          .mockResolvedValue({ ...NO_SECRETS, allChats });
        const [settings, guardFeed, { agentSendForDaemon }] = await Promise.all(
          [
            import('../../lib/stored-send-settings'),
            import('../../agent-secrets/daemon-guard-feed'),
            import('../../services/agent-chat-daemon-send'),
          ],
        );
        jest
          .spyOn(settings, 'appSendKeptBy')
          .mockResolvedValue('other_chat_kind');
        jest
          .spyOn(guardFeed, 'daemonHidesSavedSecrets')
          .mockResolvedValue(hides);
        const chatFields = {
          providerType: 'copilot',
          executionHarness: 'copilot',
          model: 'copilot:gpt-test',
          deferredToolsAllowed: true,
        } as const;
        await inToolsOffChat(async ({ tab }) => {
          const chat = await tab(REPO, NEW_CHAT);
          if (!chat) throw new Error('Expected the chat');
          const read = await HostedSettings.readHostedTurnSettings({
            ...REPO,
            chatId: NEW_CHAT,
          });
          jest
            .spyOn(HostedSettings, 'readHostedTurnSettings')
            .mockResolvedValue({
              ...read,
              copilotTurn: { kind: 'available' },
              ...(serves && { hidesCopilotSecrets: true }),
            } as never);
          const { agentSent, agentSenderProvenance, hiddenContext } = message();
          await expect(
            agentSendForDaemon(
              {
                ...REPO,
                ...chatFields,
                chatId: NEW_CHAT,
                userMessageId: 'm-1',
                text: 'Message m-1',
                agentSent,
                agentSenderProvenance,
                hiddenContext,
              },
              chat,
            ),
          ).resolves.toBe(reason);
        }, chatFields);
      },
    );

    describe("another agent's message to a project chat while a secret is saved", () => {
      const BOT = `bot_${'0'.repeat(26)}` as const;
      const MODELS = {
        claude: 'claude-opus-5-6',
        codex: 'gpt-5.4',
        cursor: 'cursor-default',
        copilot: 'copilot:gpt-test',
        opencode: 'opencode:fixture%2Fmodel',
        antigravity: 'antigravity:gemini-4-neon',
      } as const;
      const AGENTS = [
        'claude',
        'codex',
        'cursor',
        'copilot',
        'opencode',
        'antigravity',
      ] as const;
      type Hides = boolean | 'unanswered';
      const sendWhileSecretSaved = async (
        agent: keyof typeof MODELS,
        botModeOrigins: readonly (typeof BOT)[] | undefined,
        hides: Hides,
        saved: Partial<AgentSecrets.ChatSecretPresence>,
        fields: ChatTabMetadataPatch = {},
      ): Promise<{ inCoreDaemon: unknown[]; inApp: string[] }> => {
        sendRevision = CORE_CHAT_MESSAGE_SEND_PROJECT_STARTERS_REVISION;
        hidesCopilotSecrets = true;
        jest
          .spyOn(AgentSecrets, 'readChatSecretPresence')
          .mockResolvedValue({ ...NO_SECRETS, ...saved });
        const guardFeed = await import('../../agent-secrets/daemon-guard-feed');
        jest
          .spyOn(guardFeed, 'daemonHidesSavedSecrets')
          .mockImplementation(() =>
            hides === 'unanswered'
              ? Promise.reject(new Error('No answer.'))
              : Promise.resolve(hides),
          );
        const { agentSenderProvenance } = message();
        if (!agentSenderProvenance) throw new Error('Expected a sender');
        const { botModeOrigins: _none, ...sender } = agentSenderProvenance;
        void _none;
        let inApp: string[] = [];
        await inToolsOffChat(
          async () => {
            await expect(
              send(
                'send-1',
                message('m-1', {
                  agentSenderProvenance: {
                    ...sender,
                    ...(botModeOrigins && {
                      botModeOrigins: [...botModeOrigins],
                    }),
                  },
                }),
              ),
            ).resolves.toMatchObject({ outcome: 'applied' });
            inApp = [...main().runs];
          },
          {
            providerType: agent,
            executionHarness: agent,
            model: MODELS[agent],
            deferredToolsAllowed: true,
            ...fields,
          },
        );
        expect(saves).toHaveLength(launches.length);
        return { inCoreDaemon: launches.map((each) => each.messageId), inApp };
      };

      it.each(
        AGENTS.flatMap((agent) => [
          [agent, 'a Bot', [BOT]] as const,
          [agent, 'nobody it can name', undefined] as const,
        ]),
      )(
        'runs in core-daemon on %s, which hides the secret, with %s behind it',
        async (agent, _who, botModeOrigins) => {
          await expect(
            sendWhileSecretSaved(agent, botModeOrigins, true, {
              allChats: 'present',
            }),
          ).resolves.toEqual({ inCoreDaemon: ['m-1'], inApp: [] });
        },
      );

      it.each([
        ['claude', 'a Bot', [BOT]],
        ['codex', 'nobody it can name', undefined],
      ] as const)(
        'runs in core-daemon from a %s chat in Plan mode, and leaves the mode to the chat, with %s behind it',
        async (agent, _who, botModeOrigins) => {
          await expect(
            sendWhileSecretSaved(
              agent,
              botModeOrigins,
              true,
              { allChats: 'present' },
              { planMode: true },
            ),
          ).resolves.toEqual({ inCoreDaemon: ['m-1'], inApp: [] });
          expect(launches).toMatchObject([
            { intent: { mode: { planMode: null } } },
          ]);
        },
      );

      it("runs in core-daemon on Codex in full access, whose commands would get the chat's own secret", async () => {
        jest
          .spyOn(ApprovalRuleSources, 'resolvePersistedApprovalMode')
          .mockResolvedValue('full-access');
        jest
          .spyOn(AgentSecrets, 'codexCommandsNeedApp')
          .mockResolvedValue(true);
        await expect(
          sendWhileSecretSaved(
            'codex',
            [BOT],
            true,
            { current: 'present' },
            { approvalMode: 'full-access' },
          ),
        ).resolves.toEqual({ inCoreDaemon: ['m-1'], inApp: [] });
      });

      it.each<
        [
          string,
          readonly (typeof BOT)[] | undefined,
          Hides,
          AgentSecrets.SecretPresence,
        ]
      >([
        ['core-daemon does not hide the secret', [BOT], false, 'present'],
        [
          'core-daemon cannot say if it hides it',
          [BOT],
          'unanswered',
          'present',
        ],
        ['nobody can tell whether one is saved', undefined, true, 'unknown'],
        ['no Bot is behind it', [], true, 'present'],
      ])(
        'stays in the app when %s',
        async (_why, botModeOrigins, hides, allChats) => {
          await expect(
            sendWhileSecretSaved('claude', botModeOrigins, hides, { allChats }),
          ).resolves.toEqual({ inCoreDaemon: [], inApp: ['m-1'] });
        },
      );
    });

    it('answers a refused send with its reason, and saves and starts nothing', async () => {
      await inToolsOffChat(async () => {
        jest
          .spyOn(SenderContext, 'withAgentSenderAuthority')
          .mockRejectedValue(
            new SenderContext.AgentSenderContextError(
              'not_found',
              'The target chat is not available.',
            ),
          );
        await expect(send('send-1', message())).rejects.toMatchObject({
          code: 'not_found',
        });
        expect(await messages()).toEqual([]);
        expect(launches).toEqual([]);
        expect(main().requests).toEqual([]);
      });
    });

    const LEFT_IN_MAIN: [string, () => void][] = [
      [
        'it is paid for with an own key',
        (): void => {
          jest
            .spyOn(DaemonOwner, 'unservedTurnBilling')
            .mockResolvedValue('own_key');
        },
      ],
      [
        'background work runs in its reusable session',
        (): void => {
          jest
            .spyOn(AgentSession, 'chatHasNativeBackgroundWork')
            .mockReturnValue(true);
        },
      ],
      [
        'a chat holds a saved secret',
        (): void => {
          jest.spyOn(AgentSecrets, 'readChatSecretPresence').mockResolvedValue({
            ...NO_SECRETS,
            allChats: 'present',
          });
        },
      ],
      [
        'nobody can tell whether a chat holds a secret',
        (): void => {
          jest
            .spyOn(AgentSecrets, 'readChatSecretPresence')
            .mockRejectedValue(new Error('The secrets file is locked.'));
        },
      ],
      [
        "its chat's plugins can't be read",
        (): void => {
          jest
            .spyOn(HostedSettings, 'readHostedTurnSettings')
            .mockImplementation(async (chat, options) => {
              const read = await readHostedTurnSettings(chat, options);
              return read.status === 'read'
                ? { ...read, unreadable: ['pluginSelections'] }
                : read;
            });
        },
      ],
      [
        "core-daemon's turns lack a piece every chat of its agent needs",
        (): void => {
          jest.replaceProperty(TOOLS_ON_GAPS, 'codex', {
            everyChat: ['delegation'],
          });
        },
      ],
      [
        "its agent needs a variable from the Settings that core-daemon can't give",
        (): void => {
          jest
            .spyOn(SettingsVariables, 'variablesKeptBy')
            .mockResolvedValue('settings_environment');
        },
      ],
      [
        'its gateway model is gone',
        (): void => {
          jest
            .spyOn(GatewayModels, 'hasLostGatewayRoute')
            .mockReturnValue(true);
        },
      ],
      [
        'nothing confirms that its gateway or credits can pay',
        (): void => {
          jest
            .spyOn(DaemonOwner, 'unservedTurnBilling')
            .mockResolvedValue('billed_route');
        },
      ],
      [
        'no trusted connection takes it',
        (): void => {
          serveAgentSends(undefined);
        },
      ],
      [
        "core-daemon announces today's host requests, but not these turns",
        (): void => {
          revision = CORE_CHAT_TURN_LAUNCH_AGENT_TURN_REVISION - 1;
        },
      ],
      ['core-daemon is away', (): void => health.observe({ kind: 'lost' })],
      ['the app is shutting down', (): void => disconnect()],
    ];

    const runsInMain = async (
      arrange: () => void,
      fields: Partial<PersistedChatTab>,
    ): Promise<void> => {
      await inToolsOffChat(async () => {
        arrange();
        await expect(send('send-1', message())).resolves.toMatchObject({
          outcome: 'applied',
        });
        expect(main().runs).toEqual(['m-1']);
        expect(main().requests).toMatchObject([
          { agentSenderProvenance: { sender: AGENT } },
        ]);
        expect(daemonSends).toBe(0);
        expect(launches).toEqual([]);
      }, fields);
    };

    it.each(
      LEFT_IN_MAIN.flatMap(([why, arrange]) =>
        [true, false].map((tools) => ({ why, arrange, tools })),
      ),
    )(
      'runs it in main, whole and once, while $why (tools on: $tools)',
      ({ arrange, tools }) =>
        runsInMain(arrange, { deferredToolsAllowed: tools }),
    );

    it.each<[string, () => void, Partial<PersistedChatTab>]>([
      [
        'it has plugins',
        (): void => undefined,
        { pluginSelections: only('collection') },
      ],
      [
        'the default plugins apply to it',
        (): void => {
          jest
            .spyOn(GlobalPluginOverlay, 'resolveEffectiveChatPluginSelections')
            .mockResolvedValue(only('collection'));
        },
        {},
      ],
    ])('runs it in main, whole and once, while %s', (_why, arrange, fields) =>
      runsInMain(arrange, fields),
    );

    it.each([false, true])(
      'CAN-3166: starts a message to a chat in Plan mode once in core-daemon, still in Plan mode and with the tools of the chat (tools on: %s)',
      async (deferredToolsAllowed) => {
        const bindTurn = jest.fn(
          (...[run]: Parameters<DaemonTurnWorker['bindTurn']>) =>
            Promise.resolve({
              consume: () => Promise.resolve('accepted' as const),
              revoke: () => ({ consumed: false }),
              result: Promise.resolve({
                turnRunId: run.turnRunId,
                status: 'completed' as const,
                eventCount: 1,
              }),
            }),
        );
        realStarts = true;
        await inToolsOffChat(
          async ({ tab }) => {
            for (const commandId of ['send-1', 'send-1'])
              await expect(send(commandId, message())).resolves.toMatchObject({
                outcome: 'applied',
                messageId: 'm-1',
              });
            expect(main().requests).toEqual([]);
            expect(main().runs).toEqual([]);
            expect(saves).toHaveLength(1);
            expect((await tab(REPO, NEW_CHAT))?.messages).toMatchObject([
              {
                id: 'm-1',
                userMessageSource: 'agent',
                agentSent: { sender: AGENT },
              },
            ]);
            expect(bindTurn).toHaveBeenCalledTimes(1);
            expect(bindTurn.mock.calls[0]?.[0]).toMatchObject({
              turnId: 'm-1',
              launch: {
                mode: { planMode: true },
                capabilities: { deferredToolsAllowed },
              },
            });
          },
          { planMode: true, deferredToolsAllowed },
          { bindTurn },
        );
      },
    );

    it.each([true, false])(
      'keeps a message in main while nobody says whether a Bot is behind it (tools on: %s)',
      async (deferredToolsAllowed) => {
        await inToolsOffChat(
          async () => {
            const unsaid = message();
            Reflect.deleteProperty(
              unsaid.agentSenderProvenance ?? {},
              'botModeOrigins',
            );
            expect(unsaid.agentSenderProvenance).toMatchObject({
              sender: AGENT,
            });
            expect(unsaid.agentSenderProvenance).not.toHaveProperty(
              'botModeOrigins',
            );
            await expect(send('send-1', unsaid)).resolves.toMatchObject({
              outcome: 'applied',
            });
            expect(main().runs).toEqual(['m-1']);
            expect(daemonSends).toBe(0);
            expect(launches).toEqual([]);
          },
          { deferredToolsAllowed },
        );
      },
    );

    it.each([
      ['full-access', ['allow', 'deny']],
      ['ask', ['allow']],
    ] as const)(
      'CAN-9909: starts a message to a Codex chat in %s that keeps rules of its own (%j) in core-daemon',
      async (approvalMode, behaviors) => {
        const bindTurn = jest.fn(
          (...[run]: Parameters<DaemonTurnWorker['bindTurn']>) =>
            Promise.resolve({
              consume: () => Promise.resolve('accepted' as const),
              revoke: () => ({ consumed: false }),
              result: Promise.resolve({
                turnRunId: run.turnRunId,
                status: 'completed' as const,
                eventCount: 1,
              }),
            }),
        );
        realStarts = true;
        await inToolsOffChat(
          async () => {
            jest
              .spyOn(ApprovalAuthority, 'resolveCommittedChatApprovalMode')
              .mockResolvedValue(approvalMode);
            await expect(send('send-1', message())).resolves.toMatchObject({
              outcome: 'applied',
              messageId: 'm-1',
            });
            expect(bindTurn).toHaveBeenCalledTimes(1);
            expect(bindTurn.mock.calls[0]?.[0]).toMatchObject({
              providerId: 'codex',
            });
            expect(main().requests).toEqual([]);
            expect(main().runs).toEqual([]);
          },
          {
            deferredToolsAllowed: true,
            approvalMode,
            sessionApprovalRules: behaviors.map((behavior) => ({
              id: `rule-${behavior}`,
              behavior,
              target: { kind: 'command', pattern: 'git push' },
              createdAt: '2026-12-28T00:00:00.000Z',
              origin: 'prompt',
            })),
          },
          { bindTurn },
        );
      },
    );

    it('starts a message to a chat with its tools on in core-daemon, tools included, once nothing on the list is left', async () => {
      const bindTurn = jest.fn(
        (...[run]: Parameters<DaemonTurnWorker['bindTurn']>) =>
          Promise.resolve({
            consume: () => Promise.resolve('accepted' as const),
            revoke: () => ({ consumed: false }),
            result: Promise.resolve({
              turnRunId: run.turnRunId,
              status: 'completed' as const,
              eventCount: 1,
            }),
          }),
      );
      realStarts = true;
      await inToolsOffChat(
        async () => {
          await expect(send('send-1', message())).resolves.toMatchObject({
            outcome: 'applied',
            messageId: 'm-1',
          });
          expect(bindTurn).toHaveBeenCalledTimes(1);
          expect(
            bindTurn.mock.calls[0]?.[0].launch?.capabilities,
          ).toMatchObject({ deferredToolsAllowed: true });
          expect(main().requests).toEqual([]);
        },
        { deferredToolsAllowed: true },
        { bindTurn },
      );
    });

    describe("a paired device's Stop after the save and before the start", () => {
      const COMPUTER = 7;
      const ONE_WINDOW = 8;
      const ownWorker = (): {
        bindTurn: jest.MockedFunction<DaemonTurnWorker['bindTurn']>;
      } => ({
        bindTurn: jest.fn(
          (...[run]: Parameters<DaemonTurnWorker['bindTurn']>) =>
            Promise.resolve({
              consume: () => Promise.resolve('accepted' as const),
              revoke: () => ({ consumed: false }),
              result: Promise.resolve({
                turnRunId: run.turnRunId,
                status: 'completed' as const,
                eventCount: 1,
              }),
            }),
        ),
      });
      const stops: unknown[] = [];
      beforeEach(() => {
        stops.length = 0;
      });
      const stopFromDevice = (
        healthStands = true,
      ): ((sender: number, named?: string) => Promise<unknown>) => {
        jest
          .spyOn(BridgeWindow, 'remoteBridgeCommitGuard')
          .mockImplementation(({ id }) =>
            id === COMPUTER || id === ONE_WINDOW
              ? (): boolean => true
              : undefined,
          );
        jest
          .spyOn(BridgeWindow, 'remoteBridgeIsOneWindow')
          .mockImplementation(({ id }) => id === ONE_WINDOW);
        jest
          .spyOn(DaemonChatSession, 'daemonChatRouteSession')
          .mockImplementation((_options, client) =>
            Promise.resolve({
              instruction: (operation: string, params: unknown) => {
                if (operation === 'core.chat.transientRetry.cancel')
                  stops.push(Reflect.get(Object(params), 'stop'));
                return main().chats.daemon(operation, params, client);
              },
              query: main().chats.daemon,
            } as never),
          );
        if (healthStands)
          jest.spyOn(health, 'observe').mockReturnValue(undefined);
        const registered = jest
          .spyOn(IpcRegister, 'registerIpcHandler')
          .mockReturnValue(undefined);
        registerChatHandlers(
          {
            getMainWindow: () => null,
            getAppAdvisorWindow: () => null,
          } as never,
          {
            resolveCaller: ({ sender }: { sender: { id: number } }) => ({
              ...PHONE,
              clientInstanceId: `remote-bridge:${String(sender.id)}`,
            }),
          } as never,
        );
        const cancel = registered.mock.calls.findLast(
          ([channel]) => channel === IPC_CHANNELS.chatCancel,
        )?.[1];
        if (!cancel) throw new Error('No handler for Stop');
        return async (id, named) => {
          const answer: unknown = await Reflect.apply(cancel, undefined, [
            { sender: { id, isDestroyed: (): boolean => false } },
            {
              ...REPO,
              chatId: NEW_CHAT,
              ...(named !== undefined && { expectedUserMessageId: named }),
            },
          ]);
          return answer;
        };
      };

      it.each([
        [
          'before the start',
          'a paired computer that names it',
          COMPUTER,
          'stopped-1',
        ],
        ['before the start', 'a one-window device', ONE_WINDOW, 'stopped-1'],
        [
          'before the start',
          'a computer that means the chat',
          COMPUTER,
          undefined,
        ],
        [
          'while the save is answered',
          'a computer that names it',
          COMPUTER,
          'stopped-1',
        ],
        [
          'while the save is answered',
          'a one-window device',
          ONE_WINDOW,
          'stopped-1',
        ],
        [
          'while the save is answered',
          'a computer that means the chat',
          COMPUTER,
          undefined,
        ],
        [
          'while the save is asked again',
          'a computer that means the chat',
          COMPUTER,
          undefined,
        ],
      ] as [string, string, number, string | undefined][])(
        'runs no turn and says so, %s, from %s',
        async (when, _who, sender, named) => {
          const worker = ownWorker();
          realStarts = true;
          await inToolsOffChat(
            async () => {
              const stop = stopFromDevice();
              let pressed: Promise<unknown> | undefined;
              if (when === 'before the start')
                jest
                  .spyOn(SenderContext, 'revalidateAgentSenderRequest')
                  .mockImplementationOnce(async () => {
                    pressed = stop(sender, named);
                    await pressed;
                  });
              else
                onSaved = (): void => {
                  pressed ??= stop(sender, named);
                };
              if (when === 'while the save is asked again')
                main().losesSends = 1;
              const onAgentSendAccepted = jest.fn();
              await expect(
                send('send-1', message('stopped-1'), { onAgentSendAccepted }),
              ).resolves.toMatchObject({
                outcome: 'rejected',
                reason: expect.stringContaining('did not start') as string,
              });
              await expect(pressed).resolves.toEqual(
                named === undefined ? {} : { outcome: 'stop_requested' },
              );
              expect(worker.bindTurn).not.toHaveBeenCalled();
              expect(onAgentSendAccepted).not.toHaveBeenCalled();
              expect(main().requests).toEqual([]);
              expect(await messages()).toEqual(['stopped-1']);
              await expect(
                send('send-2', message('after-stop-1')),
              ).resolves.toMatchObject({ outcome: 'applied' });
              expect(
                worker.bindTurn.mock.calls.map(([{ turnId }]) => turnId),
              ).toEqual(['after-stop-1']);
            },
            {},
            worker,
          );
        },
      );

      describe('where the start is asked for anyway', () => {
        const runningWorker = (): {
          bindTurn: jest.MockedFunction<DaemonTurnWorker['bindTurn']>;
          revoked: jest.Mock;
        } => {
          const revoked = jest.fn();
          return {
            revoked,
            bindTurn: jest.fn(
              (...[run]: Parameters<DaemonTurnWorker['bindTurn']>) => {
                let end = (): void => undefined;
                const result = new Promise<{
                  turnRunId: string;
                  status: 'cancelled';
                  eventCount: number;
                }>((resolve) => {
                  end = (): void =>
                    resolve({
                      turnRunId: run.turnRunId,
                      status: 'cancelled',
                      eventCount: 1,
                    });
                });
                return Promise.resolve({
                  consume: () => Promise.resolve('accepted' as const),
                  revoke: () => {
                    revoked(run.turnId);
                    end();
                    return { consumed: true };
                  },
                  result,
                });
              },
            ),
          };
        };
        const told = (sent: Promise<unknown>): Promise<string> =>
          sent.then(
            (answer) => JSON.stringify(answer),
            (error: unknown) => String(error),
          );

        it.each([
          ['never reached core-daemon', false, 'retry-1', undefined],
          [
            'started the turn, and its answer was lost',
            true,
            'retry-2',
            'retry-2',
          ],
        ] as const)(
          'stops it by its ID while a start that %s waits to be asked for again',
          async (_how, started, ID, named) => {
            const worker = runningWorker();
            realStarts = true;
            await inToolsOffChat(
              async () => {
                const stop = stopFromDevice();
                let pressed: Promise<unknown> | undefined;
                let startsAsked = 0;
                onStart = async (start): Promise<unknown> => {
                  startsAsked += 1;
                  if (startsAsked > 1) {
                    await pressed;
                    return start();
                  }
                  if (started) await start();
                  setImmediate(() => {
                    pressed = stop(COMPUTER, named);
                  });
                  throw lost();
                };
                const answer = await told(send('send-1', message(ID)));
                await expect(pressed).resolves.toEqual(
                  named === undefined ? {} : { outcome: 'stop_requested' },
                );
                expect(startsAsked).toBe(2);
                expect(main().requests).toEqual([]);
                expect(stops).toContainEqual({ expectedUserMessageId: ID });
                expect(worker.bindTurn).toHaveBeenCalledTimes(started ? 1 : 0);
                expect(worker.revoked.mock.calls).toEqual(
                  started ? [[ID]] : [],
                );
                if (started) expect(answer).not.toContain('did not start');
              },
              {},
              worker,
            );
          },
        );

        it.each([
          ['never started', false, 'replay-1', undefined],
          ['started', true, 'replay-2', 'replay-2'],
        ] as const)(
          'stops it by its ID while the app asks again after a restart, when the earlier app %s it',
          async (_how, started, ID, named) => {
            const worker = runningWorker();
            realStarts = true;
            await inToolsOffChat(
              async () => {
                const settling = jest
                  .spyOn(UnstartedSend, 'endUnstartedSend')
                  .mockRejectedValue(new Error('The app closed.'));
                onStart = async (start): Promise<unknown> => {
                  if (started) await start();
                  throw new Error('The app closed.');
                };
                await told(send('send-1', message(ID)));
                expect(worker.bindTurn).toHaveBeenCalledTimes(started ? 1 : 0);
                await forgetSends();
                resetUnconfirmedAgentSendsForTests();
                launches.length = 0;
                const stop = stopFromDevice();
                let pressed: Promise<unknown> | undefined;
                onSaved = (): void => {
                  pressed ??= stop(COMPUTER, named);
                };
                onStart = async (start): Promise<unknown> => {
                  await pressed;
                  settling.mockRestore();
                  return start();
                };
                const answer = await told(send('send-1', message(ID)));
                await expect(pressed).resolves.toEqual(
                  named === undefined ? {} : { outcome: 'stop_requested' },
                );
                expect(main().requests).toEqual([]);
                expect(stops).toContainEqual({ expectedUserMessageId: ID });
                expect(worker.bindTurn).toHaveBeenCalledTimes(started ? 1 : 0);
                expect(worker.revoked.mock.calls).toEqual(
                  started ? [[ID]] : [],
                );
                if (started) expect(answer).not.toContain('did not start');
              },
              {},
              worker,
            );
          },
        );

        it.each([
          ['never started', false, 'away-1'],
          ['started', true, 'away-2'],
        ] as const)(
          'runs nothing in the app when core-daemon is marked away after the Stop, and the app then repeats a message that %s',
          async (_how, started, ID) => {
            const worker = runningWorker();
            realStarts = true;
            await inToolsOffChat(
              async () => {
                const settling = jest
                  .spyOn(UnstartedSend, 'endUnstartedSend')
                  .mockRejectedValue(new Error('The app closed.'));
                onStart = async (start): Promise<unknown> => {
                  if (started) await start();
                  throw new Error('The app closed.');
                };
                await told(send('send-1', message(ID)));
                await forgetSends();
                resetUnconfirmedAgentSendsForTests();
                launches.length = 0;
                daemonSends = 0;
                const stop = stopFromDevice(false);
                const stopped = await stop(COMPUTER, ID);
                settling.mockRestore();
                health.observe({ kind: 'lost' });
                expect(health.getStatus().state).not.toBe('ok');
                await told(send('send-1', message(ID)));
                expect(
                  main().requests.map(({ userMessageId }) => userMessageId),
                ).toEqual([ID]);
                expect(main().runs).toEqual([]);
                expect(main().claimsAsked).toEqual([]);
                expect(stopped).toEqual({ outcome: 'stop_requested' });
                expect(stops).toEqual([{ expectedUserMessageId: ID }]);
                expect(daemonSends).toBe(0);
                expect(launches).toEqual([]);
                expect(worker.bindTurn).toHaveBeenCalledTimes(started ? 1 : 0);
                expect(worker.revoked.mock.calls).toEqual(
                  started ? [[ID]] : [],
                );
                expect(await messages()).toEqual([ID]);
              },
              {},
              worker,
              true,
            );
          },
        );
      });
    });

    describe('while the app was started with a sign-in token of its own', () => {
      const TOKEN = 'CLAUDE_CODE_OAUTH_TOKEN';
      const before = process.env[TOKEN];
      const CLAUDE_CHAT = {
        providerType: 'claude',
        executionHarness: 'claude',
        model: 'claude-sonnet-4-5',
      } as const;
      const CODEX_CHAT = {
        providerType: 'codex',
        executionHarness: 'codex',
        model: 'gpt-5.4',
      } as const;
      beforeEach(() => {
        jest.replaceProperty(process, 'env', {
          ...process.env,
          ANTHROPIC_API_KEY: '',
          ANTHROPIC_AUTH_TOKEN: '',
          ANTHROPIC_BASE_URL: '',
        });
      });
      afterEach(() => {
        if (before === undefined) delete process.env[TOKEN];
        else process.env[TOKEN] = before;
      });

      it.each([
        ['its token is set', 'a-test-token', false],
        ['its environment cannot be read', '', true],
      ])(
        'runs a message to a chat of that provider itself, once, when %s',
        async (_why, token, unreadable) => {
          process.env[TOKEN] = token;
          jest.mocked(DaemonOwner.unservedTurnBilling).mockRestore();
          if (unreadable)
            jest.spyOn(ConfigPaths, 'getEnhancedEnv').mockImplementation(() => {
              throw new Error('The environment cannot be read.');
            });
          await inToolsOffChat(async () => {
            await expect(send('send-1', message())).resolves.toMatchObject({
              outcome: 'applied',
            });
            expect(main().runs).toEqual(['m-1']);
            expect(daemonSends).toBe(0);
            expect(launches).toEqual([]);
          }, CLAUDE_CHAT);
        },
      );

      it.each([
        ['is empty', '', CLAUDE_CHAT],
        ['is only spaces', '   ', CLAUDE_CHAT],
        ['belongs to another provider', 'a-test-token', CODEX_CHAT],
      ])(
        'sends it to core-daemon when the token %s',
        async (_why, token, chat) => {
          process.env[TOKEN] = token;
          if (chat === CLAUDE_CHAT)
            jest.mocked(DaemonOwner.unservedTurnBilling).mockRestore();
          await inToolsOffChat(async () => {
            await expect(send('send-1', message())).resolves.toMatchObject({
              outcome: 'applied',
            });
            expect(main().requests).toEqual([]);
            expect(daemonSends).toBe(1);
            expect(launches).toHaveLength(1);
          }, chat);
        },
      );
    });

    it.each([true, false])(
      'is refused with nothing saved when Codex fails the check of its plugins (tools on: %s)',
      async (deferredToolsAllowed) => {
        const actual = jest.requireActual<typeof ChatService>(
          '../../services/chat-service',
        );
        jest.mocked(TurnCapabilities.capabilitiesForDaemonTurn).mockRestore();
        const asked = jest
          .spyOn(CodexAvailability, 'withOptionalCodex')
          .mockRejectedValue(
            new Error('Codex app-server exited (exit code 1)'),
          );
        jest
          .spyOn(PluginService, 'loadMarketplacesCacheOnly')
          .mockResolvedValue({
            success: true,
            data: {
              version: 2,
              lastRefreshed: '',
              marketplaces: [
                {
                  id: 'market',
                  name: 'market',
                  plugins: [{ name: 'lint', facets: { codex: {} } }],
                  providerStatus: { codex: {} },
                },
              ],
            },
          } as never);
        await inToolsOffChat(
          async () => {
            const sentInMain = jest
              .spyOn(main(), 'send')
              .mockImplementation(actual.sendWorktreeChatMessage);
            const onAgentSendAccepted = jest.fn();
            await expect(
              send('send-1', message(), { onAgentSendAccepted }),
            ).resolves.toMatchObject({
              outcome: 'rejected',
              reason: expect.stringContaining('Codex') as string,
            });
            expect(sentInMain).toHaveBeenCalledTimes(1);
            expect(asked).toHaveBeenCalled();
            expect(await messages()).toEqual([]);
            expect(daemonSends).toBe(0);
            expect(launches).toEqual([]);
            expect(onAgentSendAccepted).not.toHaveBeenCalled();
          },
          {
            deferredToolsAllowed,
            pluginSelections: {
              collectionIds: [],
              skillRefs: [],
              pluginRefs: [{ marketplaceId: 'market', pluginName: 'lint' }],
            },
          },
        );
      },
    );

    it('takes messages again once core-daemon is back', async () => {
      await inToolsOffChat(
        async () => {
          health.observe({ kind: 'lost' });
          await send('send-1', message());
          expect(main().runs).toEqual(['m-1']);
          expect(launches).toEqual([]);
          health.observe({ kind: 'reached' });
          await expect(send('send-2', message('m-2'))).resolves.toMatchObject({
            outcome: 'applied',
          });
          expect(main().runs).toEqual(['m-1']);
          expect(launches).toHaveLength(1);
        },
        { deferredToolsAllowed: true },
      );
    });
  });

  describe('CAN-9908: sent by an automation', () => {
    const SCHEDULE = 'schedule-1';
    const STEP = {
      kind: 'pipeline',
      executionId: 'execution-1',
      pipelineId: 'pipeline-1',
      stepId: 'send',
      automationId: SCHEDULE,
    } as const;
    const ON_ITS_OWN = { kind: 'pipeline', automationId: SCHEDULE } as const;
    const NOTICE = 'm-1-automation-info';
    const TIMER: unknown = expect.stringMatching(/:timer$/u);
    type Dispatch = NonNullable<SendCommand['automationDispatch']>;
    const sentByAutomation = (
      sender: typeof STEP | typeof ON_ITS_OWN = STEP,
      dispatch: Partial<Dispatch> = {},
      extra: Partial<SendCommand> = {},
      capturedAt = '2026-12-26T09:00:00.000Z',
    ): SendCommand =>
      message('m-1', {
        agentSent: {
          sender,
          chatTitle: 'Nightly triage',
          projectLabel: 'Workflow run',
        },
        agentSenderProvenance: {
          version: 1,
          capturedAt,
          acceptedInputId: 'm-1',
          sender,
          owner: { kind: 'personal' },
        },
        automationDispatch: {
          version: 1,
          automationName: 'Nightly triage',
          presentation: 'background',
          executionContext: 'personal',
          ...dispatch,
        },
        ...extra,
      });
    const whileRunning = <T>(
      run: () => Promise<T>,
      { signal } = new AbortController(),
    ): Promise<T> => runLiveSendStep(STEP, signal, run);
    const savedOnce = async (): Promise<void> => {
      expect(await main().chats.tab(REPO, NEW_CHAT)).toMatchObject({
        executionContext: 'personal',
        messages: [
          {
            id: NOTICE,
            role: 'system',
            blocks: [
              { type: 'automation_info', activityName: 'Nightly triage' },
            ],
          },
          {
            id: 'm-1',
            role: 'user',
            agentSent: { sender: { automationId: SCHEDULE } },
          },
        ],
      });
      expect((await messages())?.length).toBe(2);
    };
    const pausesMs = [...AUTOMATION_CHAT_WAIT.pausesMs];
    beforeEach(() => {
      AUTOMATION_CHAT_WAIT.pausesMs = [5];
    });
    afterEach(() => {
      AUTOMATION_CHAT_WAIT.pausesMs = pausesMs;
    });

    async function standInForTheTask({
      runtime,
      state,
    }: DaemonChats): Promise<void> {
      const [gate, projects, tasks, targets, steps, writes, plugins, accounts] =
        await Promise.all([
          import('../../services/chat-state-construction-gate'),
          import('../../project-discovery/owner-policy'),
          import('../../project-discovery/chats-list'),
          import('../../project-discovery/runtime-state'),
          import('../../pipelines/host-task-resolution'),
          import('../../automations/owned-pipeline-writes'),
          import('../../plugins/global-plugin-overlay'),
          import('../../automations/automation-account-preflight'),
        ]);
      const folders = await import('../../lib/cowork-folder-guard');
      const overrides = await import('../../agent-messaging/turn-override');
      jest
        .spyOn(gate, 'isChatStateConstructionAdmitted')
        .mockReturnValue(false);
      jest.spyOn(DesktopRuntime, 'getActiveDesktopRuntime').mockReturnValue({
        daemonChatStatePort: getChatStateCommandPort(),
        isShuttingDown: () => false,
        instruction: runtime.instruction.bind(runtime),
        query: runtime.query.bind(runtime),
      } as unknown as DesktopRuntime.DesktopCanopyDispatcher);
      jest.spyOn(projects, 'requireAuthorizedProject').mockResolvedValue({
        projectId: REPO.projectId,
        type: 'single-repo',
        readiness: 'ready',
      } as never);
      jest
        .spyOn(tasks, 'listDiscoverableTaskIds')
        .mockResolvedValue([REPO.worktreeId]);
      jest
        .spyOn(targets, 'readTaskChatTargets')
        .mockImplementation(async () => {
          const { ids } = await state(REPO);
          return {
            tabCount: ids.length,
            targets: ids.map((chatId) => ({
              chatId,
              title: 'Chat',
              acceptsInput: true,
              reuse: { kind: 'chat', messageCount: 0 },
            })),
          } as never;
        });
      jest
        .spyOn(targets, 'readTaskTabs')
        .mockResolvedValue([
          { chatId: NEW_CHAT, kind: 'chat', readOnly: false },
        ] as never);
      jest.spyOn(steps, 'resolveTask').mockResolvedValue({
        target: {
          kind: 'project',
          projectId: REPO.projectId,
          taskId: REPO.worktreeId,
          workspaceType: 'single-repo',
        },
        scope: null,
      } as never);
      jest
        .spyOn(writes, 'ownedPipelineSendSharedConnectionWrites')
        .mockResolvedValue(undefined);
      jest
        .spyOn(writes, 'ownedPipelineSendArtifactRepublishAutomationId')
        .mockResolvedValue(undefined);
      jest
        .spyOn(plugins, 'resolveBackgroundChatPluginSelections')
        .mockResolvedValue(undefined);
      jest
        .spyOn(accounts, 'assertAutomationAccountsReady')
        .mockResolvedValue(undefined);
      jest
        .spyOn(overrides, 'resolveChatTurnOverride')
        .mockResolvedValue({ version: 1 });
      jest
        .spyOn(folders, 'assertCoworkChatRootPresent')
        .mockResolvedValue(undefined);
      jest
        .spyOn(SenderContext, 'revalidateAgentSenderRequest')
        .mockResolvedValue(undefined);
    }

    const SAVED_ACTION = {
      type: 'worktree_session_prompt',
      workspaceId: REPO.projectId,
      worktreeId: REPO.worktreeId,
      chatId: NEW_CHAT,
      prompt: 'Check the build.',
      inputMode: 'typed',
      purpose: 'scheduled_send',
    } as const;

    async function listedAfter(
      sent: PipelineHostActionResult,
    ): Promise<ScheduledQueuedMessage[]> {
      const { failedChatSend, lastChatSendRunResult } =
        await import('../../automations/pipeline-run-chat-sends');
      const { status, outputs, chatSend } = sent;
      const error = sent.status === 'failure' ? sent.error : undefined;
      const state = {
        jobs: {
          [CHAT_AUTOMATION_JOB]: {
            steps: {
              [STEP.stepId]: {
                status,
                error,
                outputs,
                ...(chatSend && { chat_send: chatSend }),
              },
            },
          },
        },
        job_definitions: {
          [CHAT_AUTOMATION_JOB]: {
            steps: [{ id: STEP.stepId, uses: 'builtin/send-agent-message' }],
          },
        },
      } as unknown as ExecutionState;
      const result =
        lastChatSendRunResult(state) ?? failedChatSend(state)?.result;
      const at = '2026-12-26T09:00:00.000Z';
      return getScheduledMessagesForChat({
        activities: [
          {
            version: 1,
            id: SCHEDULE,
            name: 'Scheduled message',
            enabled: false,
            schedule: { kind: 'one_time', runAt: at, timezone: 'local' },
            action: SAVED_ACTION,
            createdAt: at,
            updatedAt: at,
            failureCount: 1,
            lastResult: {
              status: 'failure',
              completedAt: at,
              ...(error && { message: error }),
              ...(result && { result }),
            },
          },
        ],
        workspaceId: REPO.projectId,
        worktreeId: REPO.worktreeId,
        chatId: NEW_CHAT,
      });
    }

    async function runSavedSchedule(
      { dataRoot }: DaemonChats,
      background: boolean,
      run = 'execution-1',
      signal = new AbortController().signal,
      registerTimeoutFinalizer: PipelineHostActionControls['registerTimeoutFinalizer'] = () =>
        undefined,
      botModeOrigins?: StoredBotModeOrigins,
    ): Promise<PipelineHostActionResult> {
      const { pipeline, inputs } = chatAutomationToPipeline({
        name: 'Scheduled message',
        action: SAVED_ACTION,
      });
      const step = pipeline.jobs[CHAT_AUTOMATION_JOB]?.steps.find(
        ({ id }) => id === STEP.stepId,
      );
      const values = Object.fromEntries(
        Object.entries(step?.with ?? {}).map(([name, value]) => [
          name,
          String(value).replace(
            /\$\{\{ inputs\.(\w+) \}\}/gu,
            (_all, input: string) => inputs[input] ?? '',
          ),
        ]),
      );
      const parsed = parseSendAgentMessageInputs(values);
      if (!parsed.ok) throw new Error(parsed.message);
      const { text, pluginCollectionId: _plugins, ...rest } = parsed.value;
      void _plugins;
      if (text.kind !== 'inline') throw new Error('Expected its own text');
      const { runSendAgentMessageHostAction } =
        await import('../../pipelines/host-send-agent-message');
      return runSendAgentMessageHostAction(
        { ...rest, text: text.text },
        {
          executionId: run,
          pipelineId: STEP.pipelineId,
          pipelineName: 'Scheduled message',
          jobId: CHAT_AUTOMATION_JOB,
          stepId: STEP.stepId,
          attempt: 0,
          iteration: 0,
          idempotencyKey: `${run}-send`,
          executionContext: 'personal',
          initiator: {
            kind: 'automation',
            automationId: SCHEDULE,
            automationName: 'Scheduled message',
            ...(background && { background: true as const }),
          },
          ...(botModeOrigins !== undefined && { botModeOrigins }),
        },
        { assertTargetOwner: () => Promise.resolve() },
        signal,
        {
          deadlineAt: Date.now() + 60_000,
          artifactsDir: join(dataRoot, 'artifacts', run),
          registerTimeoutFinalizer,
        },
      );
    }

    const canReadTheChat = (readable: boolean): void => {
      jest
        .spyOn(MessageLookup, 'findDaemonChatMessage')
        .mockImplementation(async (_target, id) => {
          if (!readable) throw new Error('The chat cannot be read now.');
          return (await messages())?.includes(id)
            ? { kind: 'saved' }
            : undefined;
        });
    };

    it.each([
      ['that comes due', true],
      ['started with Run now', false],
    ])(
      'a scheduled message %s is saved and run once, with its notice, sender and owner',
      async (_how, background) => {
        await inNewChat(
          async (chats) => {
            await standInForTheTask(chats);
            const sent = await runSavedSchedule(chats, background);
            expect(
              sent.status === 'failure' ? sent.error : undefined,
            ).toBeUndefined();
            expect(sent.status).toBe('success');
            const [id] = main().runs;
            expect(sent.outputs).toMatchObject({
              chat_id: NEW_CHAT,
              message_id: id,
            });
            expect(main().asked).toEqual([id]);
            expect(await chats.tab(REPO, NEW_CHAT)).toMatchObject({
              executionContext: 'personal',
              messages: [
                {
                  id: `${String(id)}-automation-info`,
                  blocks: [
                    {
                      type: 'automation_info',
                      activityName: 'Scheduled message',
                    },
                  ],
                },
                {
                  id,
                  agentSent: {
                    sender: { kind: 'pipeline', automationId: SCHEDULE },
                  },
                },
              ],
            });
            await expect(
              runSavedSchedule(chats, background),
            ).resolves.toMatchObject({ status: 'success' });
            expect(main().runs).toEqual([id]);
          },
          undefined,
          true,
        );
      },
    );

    it.each<
      [string, StoredBotModeOrigins | undefined, string[] | undefined, string]
    >([
      ['with no record of who started it', undefined, undefined, 'unknown'],
      ['no Bot is behind', [], [], 'ordinary'],
      ['a Bot is behind', ['app_advisor'], ['app_advisor'], 'bot'],
    ])(
      'a scheduled message %s is saved with that answer, and its turn starts as such',
      async (_who, botModeOrigins, saved, starter) => {
        await inNewChat(
          async (chats) => {
            await standInForTheTask(chats);
            await expect(
              runSavedSchedule(
                chats,
                true,
                undefined,
                undefined,
                undefined,
                botModeOrigins,
              ),
            ).resolves.toMatchObject({ status: 'success' });
            const [id = ''] = main().runs;
            const { chatTurnStarter } =
              await import('../../../../../core-daemon/src/chat-turn-starter');
            const tab = await chats.tab(REPO, NEW_CHAT);
            const message = tab?.messages.find((each) => each.id === id);
            expect(message?.role).toBe('user');
            expect(message?.botModeOrigins).toEqual(saved);
            expect(chatTurnStarter(tab, id)).toBe(starter);
          },
          undefined,
          true,
        );
      },
    );

    it('a scheduled message that is in the chat is not listed as unsent when its turn did not start', async () => {
      await inNewChat(
        async (chats) => {
          await standInForTheTask(chats);
          main().failsToStart = 'The sign-in ended.';
          const sent = await runSavedSchedule(chats, true);
          const [id] = main().asked;
          expect(sent).toMatchObject({
            status: 'failure',
            error: expect.stringContaining('The sign-in ended.') as string,
            chatSend: { userMessageId: id, state: 'sent' },
          });
          expect(await messages()).toEqual([
            `${String(id)}-automation-info`,
            id,
          ]);
          await expect(listedAfter(sent)).resolves.toEqual([]);
          await expect(runSavedSchedule(chats, true)).resolves.toEqual(sent);
          expect(main().asked).toEqual([id]);
        },
        undefined,
        true,
      );
    });

    it('a scheduled message whose start got no answer may be in the chat, and is listed as such only until the chat shows it', async () => {
      await inNewChat(
        async (chats) => {
          await standInForTheTask(chats);
          canReadTheChat(false);
          main().losesClaims = 5;
          const sent = await runSavedSchedule(chats, true);
          const [id = ''] = main().asked;
          expect(sent).toMatchObject({
            status: 'failure',
            outputs: { state: 'unconfirmed', message_id: id },
          });
          const listed = await listedAfter(sent);
          expect(listed).toMatchObject([
            {
              text: 'Check the build.',
              unsent: {
                state: 'maybe_sent',
                reason: expect.stringContaining(
                  'could not be confirmed',
                ) as string,
                attemptedMessageId: id,
              },
            },
          ]);
          expect(withoutAttempts(listed, attemptsInChat(listed, []))).toBe(
            listed,
          );
          const shown = ((await messages()) ?? []).map((each) => ({
            id: each,
          }));
          expect(
            withoutAttempts(listed, attemptsInChat(listed, shown)),
          ).toEqual([]);
        },
        undefined,
        true,
      );
    });

    it.each([
      ['its agent took it', true],
      ['nothing shows that its turn began', false],
    ])(
      'a scheduled message whose start got no answer, and which the chat shows, counts as sent only when %s',
      async (_what, began) => {
        await inNewChat(
          async (chats) => {
            await standInForTheTask(chats);
            canReadTheChat(true);
            main().losesClaims = 5;
            jest
              .spyOn(UnstartedSend, 'endUnstartedSend')
              .mockResolvedValue('unchanged');
            jest
              .spyOn(CommittedChatScope, 'readCommittedChatTurns')
              .mockImplementation(() =>
                Promise.resolve({
                  tabsFile: {
                    tabs: [
                      {
                        id: NEW_CHAT,
                        ...(began && {
                          lastAcceptedUserMessageId: main().asked[0],
                        }),
                      },
                    ],
                  },
                  launchAttempts: [],
                } as never),
              );
            jest
              .spyOn(TurnOutcome.electronDaemonTurnReads, 'transcript')
              .mockResolvedValue([]);
            const sent = await runSavedSchedule(chats, true);
            const [id] = main().asked;
            expect(main().runs).toEqual([]);
            expect(sent).toMatchObject(
              began
                ? { status: 'success', outputs: { message_id: id } }
                : {
                    status: 'failure',
                    error: expect.stringContaining(
                      'its turn may not have started',
                    ) as string,
                    chatSend: { userMessageId: id, state: 'sent' },
                  },
            );
            await expect(runSavedSchedule(chats, true)).resolves.toEqual(sent);
            expect(main().asked.every((asked) => asked === id)).toBe(true);
          },
          undefined,
          true,
        );
      },
    );

    it('a scheduled message that was refused is listed as not sent, with the reason', async () => {
      await inNewChat(
        async (chats) => {
          await standInForTheTask(chats);
          main().refusesClaims = true;
          const sent = await runSavedSchedule(chats, true);
          expect(sent).toMatchObject({
            status: 'failure',
            outputs: { state: 'not_sent', message_id: '' },
          });
          expect(await messages()).toEqual([]);
          await expect(listedAfter(sent)).resolves.toMatchObject([
            {
              text: 'Check the build.',
              unsent: { state: 'not_sent', reason: 'The turn did not start.' },
            },
          ]);
        },
        undefined,
        true,
      );
    });

    it('a scheduled message that waited when the app closed is sent once when its run is resumed', async () => {
      await inNewChat(
        async (chats) => {
          await standInForTheTask(chats);
          await send('send-0', message('m-0'));
          const app = new AbortController();
          let timedOut: () => Promise<
            PipelineHostActionResult | undefined
          > = () => Promise.resolve(undefined);
          const waiting = runSavedSchedule(
            chats,
            true,
            'execution-1',
            app.signal,
            (finalize) => {
              timedOut = finalize;
            },
          );
          const closed = expect(waiting).rejects.toThrow();
          const pause = (): Promise<void> =>
            new Promise((resolve) => setTimeout(resolve, 5));
          while (main().asked.length < 3) await pause();
          app.abort();
          await closed;
          await expect(timedOut()).resolves.toMatchObject({
            status: 'failure',
            outputs: { state: 'not_sent' },
          });
          const journal = join(
            chats.dataRoot,
            'artifacts',
            'execution-1',
            'send.json',
          );
          const kept = async (): Promise<unknown> =>
            JSON.parse(await readFile(journal, 'utf8')) as unknown;
          while (Reflect.get(Object(await kept()), 'unsent') !== true)
            await pause();
          expect(await messages()).toEqual(['m-0']);
          await pause();
          await chats.daemon('core.chat.turn.endInProcess', {
            scope: REPO,
            chatId: NEW_CHAT,
            turnRunId: main().turnRunIds[0],
            outcome: 'completed',
            _meta: { idempotencyKey: 'end-m-0' },
          });
          await expect(runSavedSchedule(chats, true)).resolves.toMatchObject({
            status: 'success',
          });
          expect(main().runs).toHaveLength(2);
          expect(await messages()).toEqual([
            'm-0',
            TIMER,
            `${main().runs[1]}-automation-info`,
            main().runs[1],
          ]);
        },
        undefined,
        true,
      );
    });

    const LOST = new CanopyOutcomeUnknownError();
    const REFUSED = new CanopyOperationError({
      kind: 'failed_precondition',
      message: 'This schedule is on hold, so its message was not sent.',
      retry: { kind: 'never' },
    });
    async function sentAsSchedule(
      chats: DaemonChats,
      saved: 'by_person' | 'before_authors',
      fails?: Error,
    ): Promise<{
      readonly sent: PipelineHostActionResult;
      readonly asked: readonly unknown[];
    }> {
      const [{ getAutomationsService }, { notePersonCreated }, sends, reads] =
        await Promise.all([
          import('../../automations/service'),
          import('../../automations/schedule-person-author'),
          import('../../automations/automation-chat-send'),
          import('../../services/session-chat-scope-reads'),
        ]);
      const at = '2026-12-26T09:00:00.000Z';
      const schedule: ScheduledActivity = {
        version: 1,
        id: SCHEDULE,
        name: 'Scheduled message',
        enabled: true,
        schedule: { kind: 'one_time', runAt: at, timezone: 'local' },
        action: SAVED_ACTION,
        createdAt: at,
        updatedAt: at,
        failureCount: 0,
      };
      if (saved === 'by_person')
        notePersonCreated(schedule, { personEditor: true });
      jest
        .spyOn(getAutomationsService(), 'allActivities')
        .mockResolvedValue([schedule]);
      const lookup = jest
        .spyOn(MessageLookup, 'findDaemonChatMessage')
        .mockResolvedValue(undefined);
      if (fails)
        lookup
          .mockResolvedValueOnce(undefined)
          .mockRejectedValue(new Error('The chat cannot be read now.'));
      if (saved === 'by_person')
        jest
          .spyOn(reads, 'readSessionChatScope')
          .mockResolvedValue({ tabsFile: { version: 1, tabs: [] } } as never);
      const asked: unknown[] = [];
      jest
        .spyOn(sends, 'sendAutomationInCoreDaemon')
        .mockImplementation((request, { watch }) => {
          asked.push(request);
          watch?.asked({} as never);
          if (fails) {
            watch?.failed(fails);
            return Promise.reject(fails);
          }
          watch?.answered({ outcome: 'applied', revision: 1 } as never);
          return Promise.resolve({ chatId: NEW_CHAT });
        });
      const sent = await runSavedSchedule(
        chats,
        true,
        'execution-1',
        undefined,
        undefined,
        [],
      );
      return { sent, asked };
    }

    it("a person's scheduled message goes to core-daemon as its schedule's own, and the app runs no turn", async () => {
      await inNewChat(
        async (chats) => {
          await standInForTheTask(chats);
          const { sent, asked } = await sentAsSchedule(chats, 'by_person');
          expect(
            sent.status === 'failure' ? sent.error : undefined,
          ).toBeUndefined();
          expect(asked).toHaveLength(1);
          expect(asked[0]).toMatchObject({
            chatId: NEW_CHAT,
            text: 'Check the build.',
            initiationSource: 'automation',
            nativeAutomationScheduleId: SCHEDULE,
            botModeOrigins: [],
          });
          for (const field of [
            'agentSent',
            'agentSenderProvenance',
            'hiddenContext',
            'automationDispatch',
          ])
            expect(asked[0]).not.toHaveProperty(field);
          expect(main().asked).toEqual([]);
        },
        undefined,
        true,
      );
    });

    it('a schedule saved before its author was still sends its message through the app, once', async () => {
      await inNewChat(
        async (chats) => {
          await standInForTheTask(chats);
          const { sent, asked } = await sentAsSchedule(chats, 'before_authors');
          expect(sent.status).toBe('success');
          expect(asked).toEqual([]);
          expect(main().runs).toHaveLength(1);
        },
        undefined,
        true,
      );
    });

    it.each([
      ['refused', REFUSED, 'not_sent'],
      ['left without an answer', LOST, 'unconfirmed'],
    ] as const)(
      'a message core-daemon %s fails with that said, and the app does not send it again',
      async (_how, fails, state) => {
        await inNewChat(
          async (chats) => {
            await standInForTheTask(chats);
            const { sent, asked } = await sentAsSchedule(
              chats,
              'by_person',
              fails,
            );
            expect(sent).toMatchObject({
              status: 'failure',
              outputs: { state },
            });
            expect(asked).toHaveLength(1);
            expect(main().asked).toEqual([]);
          },
          undefined,
          true,
        );
      },
    );

    it('Run now on a schedule that failed before sends its message once', async () => {
      await inNewChat(
        async (chats) => {
          await standInForTheTask(chats);
          main().refusesClaims = true;
          await expect(
            runSavedSchedule(chats, true, 'execution-failed'),
          ).resolves.toMatchObject({
            status: 'failure',
            error: 'The turn did not start.',
          });
          expect(await messages()).toEqual([]);
          main().refusesClaims = false;
          await expect(
            runSavedSchedule(chats, false, 'execution-again'),
          ).resolves.toMatchObject({ status: 'success' });
          expect(main().runs).toHaveLength(1);
          expect(await messages()).toEqual([
            `${String(main().runs[0])}-automation-info`,
            main().runs[0],
          ]);
        },
        undefined,
        true,
      );
    });

    it.each([
      ['a workflow step', STEP],
      ['an automation that is no workflow', ON_ITS_OWN],
    ])(
      'takes the message of %s with everything its automation allows',
      async (_who, sender) => {
        await inNewChat(
          async () => {
            const onAgentSendAccepted = jest.fn();
            const packageOverlay = {
              packageDigest: 'digest',
              resources: [],
            } as unknown as Dispatch['packageOverlay'];
            main().losesSends = 1;
            await expect(
              whileRunning(() =>
                send(
                  'send-1',
                  sentByAutomation(
                    sender,
                    {
                      sharedConnectionWrites: { 'connection-1': ['create'] },
                      packageOverlay,
                    },
                    { inputMode: 'voice' },
                  ),
                  { onAgentSendAccepted, beforeCommit: () => undefined },
                ),
              ),
            ).resolves.toMatchObject({ outcome: 'applied', messageId: 'm-1' });
            expect(main().asked).toEqual(['m-1', 'm-1']);
            expect(main().runs).toEqual(['m-1']);
            expect(onAgentSendAccepted).toHaveBeenCalledTimes(1);
            expect(main().requests[0]).toMatchObject({
              initiationSource: 'automation',
              automationName: 'Nightly triage',
              automationDispatch: {
                sharedConnectionWrites: { 'connection-1': ['create'] },
              },
              packageOverlay,
            });
            await savedOnce();
          },
          undefined,
          true,
        );
      },
    );

    it('waits while the chat is busy, then is sent once', async () => {
      await inNewChat(
        async ({ daemon }) => {
          await send('send-0', message('m-0'));
          const waiting = whileRunning(() =>
            send('send-1', sentByAutomation()),
          );
          while (main().asked.filter((id) => id === 'm-1').length < 3)
            await new Promise((resolve) => setTimeout(resolve, 5));
          expect(await messages()).toEqual(['m-0']);
          await daemon('core.chat.turn.endInProcess', {
            scope: REPO,
            chatId: NEW_CHAT,
            turnRunId: main().turnRunIds[0],
            outcome: 'completed',
            _meta: { idempotencyKey: 'end-m-0' },
          });
          await expect(waiting).resolves.toMatchObject({ outcome: 'applied' });
          expect(main().runs).toEqual(['m-0', 'm-1']);
          expect(await messages()).toEqual(['m-0', TIMER, NOTICE, 'm-1']);
        },
        undefined,
        true,
      );
    });

    it('sends nothing once its run ended while it waited', async () => {
      await inNewChat(
        async () => {
          await send('send-0', message('m-0'));
          const run = new AbortController();
          const waiting = whileRunning(
            () => send('send-1', sentByAutomation()),
            run,
          );
          while (!main().asked.includes('m-1'))
            await new Promise((resolve) => setTimeout(resolve, 5));
          run.abort();
          await expect(waiting).resolves.toMatchObject({
            outcome: 'rejected',
            reason: expect.stringContaining('run ended first') as string,
          });
          expect(await messages()).toEqual(['m-0']);
        },
        undefined,
        true,
      );
    });

    it('is not sent twice by a step that runs again after a restart', async () => {
      await inNewChat(
        async ({ daemon }) => {
          jest
            .spyOn(DesktopRuntime, 'getActiveDesktopRuntimeIfAccepting')
            .mockReturnValue({
              query: (operation: string, params: unknown) =>
                daemon(operation, params, MESSAGING),
            } as never);
          await whileRunning(() => send('send-1', sentByAutomation()));
          await forgetSends();
          await expect(
            whileRunning(() =>
              send(
                'send-1',
                sentByAutomation(STEP, {}, {}, '2026-12-26T09:05:00.000Z'),
              ),
            ),
          ).rejects.toThrow('could not be confirmed');
          expect(main().runs).toEqual(['m-1']);
          await savedOnce();
        },
        undefined,
        true,
      );
    });

    it('never says it was sent while nothing is in the chat', async () => {
      await inNewChat(
        async () => {
          const onAgentSendAccepted = jest.fn();
          main().refusesClaims = true;
          await expect(
            whileRunning(() =>
              send('send-1', sentByAutomation(), { onAgentSendAccepted }),
            ),
          ).resolves.toMatchObject({
            outcome: 'rejected',
            reason: 'The turn did not start.',
          });
          expect(onAgentSendAccepted).not.toHaveBeenCalled();
          expect(await messages()).toEqual([]);
        },
        undefined,
        true,
      );
    });

    it('says it could not be confirmed when the answer to its start was lost', async () => {
      await inNewChat(
        async () => {
          main().losesClaims = 1;
          await expect(
            whileRunning(() => send('send-1', sentByAutomation())),
          ).rejects.toThrow('could not be confirmed');
          await savedOnce();
        },
        undefined,
        true,
      );
    });

    describe('cut off by a restart, then resumed', () => {
      type Mode = NonNullable<ChatSendMessageRequest['approvalMode']>;
      const setChatMode = async (
        { commit, tab }: DaemonChats,
        approvalMode: Mode,
      ): Promise<void> => {
        await commit(
          REPO,
          [
            {
              type: 'tab.metadata_patched',
              tabId: NEW_CHAT,
              patch: { approvalMode },
            },
          ],
          'renderer-command',
        );
        expect(await tab(REPO, NEW_CHAT)).toMatchObject({ approvalMode });
      };
      const BY_PERSON = {
        kind: 'pipeline',
        executionId: 'execution-1',
        pipelineId: 'pipeline-1',
        stepId: 'send',
      } as const;
      const askingFor = (approvalMode: Mode): Partial<SendCommand> => ({
        turnOverride: { version: 1, approvalMode },
      });
      const byAutomation = (mode: Mode): SendCommand =>
        sentByAutomation(STEP, {}, askingFor(mode));
      const byPersonOrHook = (mode: Mode): SendCommand =>
        message('m-1', {
          agentSent: {
            sender: BY_PERSON,
            chatTitle: 'Triage',
            projectLabel: 'Workflow run',
          },
          agentSenderProvenance: {
            version: 1,
            capturedAt: '2026-12-22T09:00:00.000Z',
            acceptedInputId: 'm-1',
            sender: BY_PERSON,
            owner: { kind: 'personal' },
          },
          ...askingFor(mode),
        });
      const cutOff = async (
        chats: DaemonChats,
        messageId: string,
      ): Promise<void> => {
        await chats.restart();
        expect((await chats.tab(REPO, NEW_CHAT))?.interruptedTurns).toEqual(
          expect.objectContaining({ [messageId]: {} }),
        );
      };
      const pressResume = async (
        chats: DaemonChats,
        userMessageId: string,
        resumesUserMessageId: string,
      ): Promise<ChatSendMessageRequest> => {
        const tab = await chats.tab(REPO, NEW_CHAT);
        const request: ChatSendMessageRequest = {
          ...REPO,
          chatId: NEW_CHAT,
          userMessageId,
          text: 'Message m-1',
          providerType: 'codex',
          executionHarness: 'codex',
          model: 'gpt-5.4',
          approvalMode: tab?.approvalMode,
          resumesInterruptedTurn: true,
          initiationSource: 'automation',
          autoResume: {
            reason: 'app_shutdown',
            resumesUserMessageId,
            resendsUserMessage: true,
          },
        };
        await main().resume(request);
        return request;
      };

      it.each([
        ['an automation started', byAutomation],
        ['a person or a hook started', byPersonOrHook],
      ])(
        'the message of a workflow step that %s runs no wider than its step asked for',
        async (_who, command) => {
          await inNewChat(
            async (chats) => {
              await setChatMode(chats, 'full-access');
              await expect(
                whileRunning(() => send('send-1', command('ask'))),
              ).resolves.toMatchObject({ outcome: 'applied' });
              expect(main().modes).toEqual([['m-1', 'ask']]);
              await cutOff(chats, 'm-1');
              await pressResume(chats, 'resume-1', 'm-1');
              expect(main().modes).toEqual([
                ['m-1', 'ask'],
                ['resume-1', 'ask'],
              ]);
            },
            undefined,
            true,
          );
        },
      );

      it('a Resume of that Resume is held to the same mode', async () => {
        await inNewChat(
          async (chats) => {
            await setChatMode(chats, 'full-access');
            await whileRunning(() => send('send-1', byAutomation('auto')));
            await cutOff(chats, 'm-1');
            await pressResume(chats, 'resume-1', 'm-1');
            await cutOff(chats, 'resume-1');
            await pressResume(chats, 'resume-2', 'resume-1');
            expect(main().modes).toEqual([
              ['m-1', 'auto'],
              ['resume-1', 'auto'],
              ['resume-2', 'auto'],
            ]);
          },
          undefined,
          true,
        );
      });

      describe('with rules added to its chat since', () => {
        const rule = (
          command: string,
          behavior: 'allow' | 'deny',
        ): ApprovalRule => ({
          id: `${behavior}-${command}`,
          behavior,
          target: { kind: 'command', pattern: command },
          createdAt: '2026-12-20T00:00:00.000Z',
          origin: 'prompt',
        });
        const setRules = (
          { commit }: DaemonChats,
          sessionApprovalRules: ApprovalRule[],
        ): Promise<void> =>
          commit(
            REPO,
            [
              {
                type: 'tab.metadata_patched',
                tabId: NEW_CHAT,
                patch: { sessionApprovalRules },
              },
            ],
            'renderer-command',
          );
        const changeRules = (chats: DaemonChats): Promise<void> =>
          setRules(chats, [
            rule('npm run build', 'allow'),
            rule('npm run deploy', 'allow'),
          ]);
        const answersOf = ({
          approvalMode: mode,
          sessionApprovalRules: session,
        }: ApprovalAuthority.ChatTurnApprovalAuthority): Record<
          string,
          string
        > =>
          Object.fromEntries(
            ['build', 'deploy', 'wipe'].map((script) => [
              script,
              evaluateApproval(
                { kind: 'command', command: `npm run ${script}` },
                { mode, rules: { session, project: [], global: [] } },
              ).outcome,
            ]),
          );
        const HELD = { build: 'allow', deploy: 'prompt', wipe: 'deny' };
        const NOW = { build: 'allow', deploy: 'allow', wipe: 'prompt' };
        const inApp = async (
          request: ChatSendMessageRequest,
        ): Promise<Record<string, string>> =>
          answersOf(
            await ApprovalAuthority.resolveChatTurnApprovalAuthority(request, {
              checkAdmission: false,
            }),
          );
        const inAppTools = async ({
          projectId,
          worktreeId,
          chatId,
          userMessageId,
        }: ChatSendMessageRequest): Promise<Record<string, string>> =>
          answersOf(
            await readDaemonTurnAuthority({
              projectId,
              worktreeId,
              chatId,
              userMessageId,
            }),
          );
        const typeInChat = (
          { commit }: DaemonChats,
          marks: { readonly scopedCaller?: true } = {},
        ): Promise<void> =>
          commit(REPO, [
            {
              type: 'message.upserted',
              chatId: NEW_CHAT,
              message: {
                id: 'm-typed',
                role: 'user',
                userMessageSource: 'human',
                timestamp: Date.now(),
                blocks: [{ type: 'text', text: 'Check the build.' }],
                ...marks,
              },
            },
            {
              type: 'tab.metadata_patched',
              tabId: NEW_CHAT,
              patch: { interruptedTurns: { 'm-typed': {} } },
            },
          ]);
        const inRuledChat = (
          run: (chats: DaemonChats) => Promise<void>,
        ): Promise<void> =>
          inNewChat(
            async (chats) => {
              resetResolvedCanopyDataDirForTests();
              const release = installDesktopWorktreeRowSource();
              jest
                .spyOn(MainHostedHostChat, 'readMainHostedChatPage')
                .mockImplementation(async () => ({
                  messages: (await chats.tab(REPO, NEW_CHAT))?.messages ?? [],
                }));
              try {
                await setRules(chats, [
                  rule('npm run build', 'allow'),
                  rule('npm run wipe', 'deny'),
                ]);
                await run(chats);
              } finally {
                release();
                resetResolvedCanopyDataDirForTests();
              }
            },
            undefined,
            true,
          );

        it("a turn the app runs for an agent's message still asks for what was allowed after it came, also when its Resume is resumed", async () => {
          await inRuledChat(async (chats) => {
            await send('send-1', message());
            await cutOff(chats, 'm-1');
            await changeRules(chats);
            const first = await pressResume(chats, 'resume-1', 'm-1');
            expect(await inApp(first)).toEqual(HELD);
            expect(await inAppTools(first)).toEqual(HELD);
            await cutOff(chats, 'resume-1');
            const again = await pressResume(chats, 'resume-2', 'resume-1');
            expect(await inApp(again)).toEqual(HELD);
          });
        });

        it.each([
          [
            'another agent asked for is held to the rules its chat had',
            {
              projectId: 'author',
              worktreeId: 'author-task',
              chatId: 'author-chat',
            },
            HELD,
          ],
          ['a person asked for uses the rules of now', undefined, NOW],
        ])(
          "a workflow's message that %s",
          async (_who, agentOrigin, answers) => {
            await inRuledChat(async (chats) => {
              const command = sentByAutomation();
              const { agentSenderProvenance: provenance } = command;
              if (!provenance) throw new Error('Expected a sender');
              await whileRunning(() =>
                send('send-1', {
                  ...command,
                  agentSenderProvenance: {
                    version: 1,
                    capturedAt: provenance.capturedAt,
                    acceptedInputId: provenance.acceptedInputId,
                    sender: STEP,
                    owner: { kind: 'personal' },
                    ...(agentOrigin && { agentOrigin }),
                  },
                }),
              );
              await cutOff(chats, 'm-1');
              await changeRules(chats);
              const request = await pressResume(chats, 'resume-1', 'm-1');
              expect(await inApp(request)).toEqual(answers);
            });
          },
        );

        it("a person's message uses the rules its chat has now", async () => {
          await inRuledChat(async (chats) => {
            await typeInChat(chats);
            await changeRules(chats);
            const request = await pressResume(chats, 'resume-1', 'm-typed');
            expect(await inApp(request)).toEqual(NOW);
            expect(await inAppTools(request)).toEqual(NOW);
          });
        });

        describe('when an older core-daemon saved the Resume without its limits', () => {
          type Attempt = NonNullable<
            Awaited<
              ReturnType<typeof CommittedChatScope.readCommittedChatTurns>
            >
          >['launchAttempts'][number];
          const forgetLimits = (
            droppedToo: readonly string[] = [],
            instead: (resume: Attempt) => Attempt[] = () => [],
          ): void => {
            const read = CommittedChatScope.readCommittedChatTurns;
            jest
              .spyOn(CommittedChatScope, 'readCommittedChatTurns')
              .mockImplementation(async (scope) => {
                const saved = await read(scope);
                if (!saved) return saved;
                const kept = saved.launchAttempts
                  .filter(({ messageId }) => !droppedToo.includes(messageId))
                  .map((attempt) =>
                    attempt.messageId.startsWith('resume-')
                      ? {
                          ...attempt,
                          agentSessionRules: undefined,
                          continuesAutomated: undefined,
                        }
                      : attempt,
                  );
                const resume = kept.find(({ messageId }) =>
                  messageId.startsWith('resume-'),
                );
                return {
                  ...saved,
                  launchAttempts: [...kept, ...(resume ? instead(resume) : [])],
                };
              });
          };
          const recordInAuto = (
            messageId: string,
            marks: Partial<Attempt> = {},
          ): void =>
            forgetLimits([messageId], (resume) => [
              {
                ...resume,
                attemptRef: `attempt-${messageId}`,
                messageId,
                intent: {
                  ...resume.intent,
                  approval: { mode: 'auto', policyRevision: 0 },
                },
                ...marks,
              },
            ]);
          const fullAccess = async (chats: DaemonChats): Promise<void> => {
            await setChatMode(chats, 'full-access');
            jest
              .spyOn(ApprovalRuleSources, 'resolvePersistedApprovalMode')
              .mockResolvedValue('full-access');
          };

          it("an agent's message is held to the rules and the mode it came with, also when its Resume is resumed", async () => {
            await inRuledChat(async (chats) => {
              await send('send-1', message());
              await cutOff(chats, 'm-1');
              await changeRules(chats);
              const first = await pressResume(chats, 'resume-1', 'm-1');
              await cutOff(chats, 'resume-1');
              const again = await pressResume(chats, 'resume-2', 'resume-1');
              await fullAccess(chats);
              forgetLimits();
              for (const request of [first, again])
                expect(
                  await inApp({ ...request, approvalMode: 'full-access' }),
                ).toEqual(HELD);
            });
          });

          it("an agent's message whose launch record is gone too asks for everything", async () => {
            await inRuledChat(async (chats) => {
              await send('send-1', message());
              await cutOff(chats, 'm-1');
              const request = await pressResume(chats, 'resume-1', 'm-1');
              await fullAccess(chats);
              forgetLimits(['m-1']);
              expect(
                await inApp({ ...request, approvalMode: 'full-access' }),
              ).toEqual({ build: 'prompt', deploy: 'prompt', wipe: 'deny' });
            });
          });

          it.each<
            [string, string, (chats: DaemonChats) => Promise<unknown>, object]
          >([
            [
              "another agent's message",
              'm-1',
              (): Promise<unknown> => send('send-1', message()),
              {},
            ],
            [
              "a workflow's message",
              'm-1',
              (): Promise<unknown> =>
                whileRunning(() => send('send-1', sentByAutomation())),
              {},
            ],
            [
              "a schedule's message",
              'm-typed',
              (chats): Promise<void> => typeInChat(chats),
              { automationRun: true },
            ],
            [
              "a paired browser's message known only by its record",
              'm-typed',
              (chats): Promise<void> => typeInChat(chats),
              { scoped: true },
            ],
            [
              "a schedule's message known only by its notice",
              'm-typed',
              async (chats): Promise<void> => {
                await chats.commit(REPO, [
                  {
                    type: 'message.upserted',
                    chatId: NEW_CHAT,
                    message: {
                      id: 'm-typed-automation-info',
                      role: 'system',
                      timestamp: Date.now(),
                      blocks: [
                        {
                          type: 'automation_info',
                          activityName: 'Nightly triage',
                          timestamp: Date.now(),
                        },
                      ],
                    },
                  },
                ]);
                await typeInChat(chats);
              },
              {},
            ],
          ])(
            '%s whose record names no sender gets the mode of that record and no saved rule',
            async (_whose, messageId, arrive, marks) => {
              await inRuledChat(async (chats) => {
                await arrive(chats);
                if (messageId === 'm-1') await cutOff(chats, messageId);
                const request = await pressResume(chats, 'resume-1', messageId);
                await fullAccess(chats);
                recordInAuto(messageId, marks);
                const { approvalMode, sessionApprovalRules } =
                  await ApprovalAuthority.resolveChatTurnApprovalAuthority(
                    { ...request, approvalMode: 'full-access' },
                    { checkAdmission: false },
                  );
                expect({
                  approvalMode,
                  rules: sessionApprovalRules.map(({ id }) => id),
                }).toEqual({
                  approvalMode: 'auto',
                  rules: ['deny-npm run wipe'],
                });
              });
            },
          );

          it("a paired browser's message known only by its saved mark gets the mode of its record and no saved rule", async () => {
            await inRuledChat(async (chats) => {
              await typeInChat(chats);
              const request = await pressResume(chats, 'resume-1', 'm-typed');
              await typeInChat(chats, { scopedCaller: true });
              await fullAccess(chats);
              recordInAuto('m-typed');
              const { approvalMode, sessionApprovalRules } =
                await ApprovalAuthority.resolveChatTurnApprovalAuthority(
                  { ...request, approvalMode: 'full-access' },
                  { checkAdmission: false },
                );
              expect({
                approvalMode,
                rules: sessionApprovalRules.map(({ id }) => id),
              }).toEqual({
                approvalMode: 'auto',
                rules: ['deny-npm run wipe'],
              });
            });
          });

          it("a person's message with such a record keeps the rules and the mode its chat has now", async () => {
            await inRuledChat(async (chats) => {
              await typeInChat(chats);
              await changeRules(chats);
              const request = await pressResume(chats, 'resume-1', 'm-typed');
              await fullAccess(chats);
              recordInAuto('m-typed');
              expect(
                await inApp({ ...request, approvalMode: 'full-access' }),
              ).toEqual({ build: 'allow', deploy: 'allow', wipe: 'allow' });
            });
          });

          it("a person's message, which has no launch record here, uses the rules and the mode its chat has now", async () => {
            await inRuledChat(async (chats) => {
              await typeInChat(chats);
              await changeRules(chats);
              const request = await pressResume(chats, 'resume-1', 'm-typed');
              forgetLimits();
              expect(await inApp(request)).toEqual(NOW);
              await fullAccess(chats);
              expect(
                await inApp({ ...request, approvalMode: 'full-access' }),
              ).toEqual({ build: 'allow', deploy: 'allow', wipe: 'allow' });
            });
          });
        });

        it('a Resume whose saved rules the app cannot read asks for everything', async () => {
          await inRuledChat(async (chats) => {
            await setChatMode(chats, 'full-access');
            jest
              .spyOn(ApprovalRuleSources, 'resolvePersistedApprovalMode')
              .mockResolvedValue('full-access');
            await send('send-1', message());
            await cutOff(chats, 'm-1');
            const request = await pressResume(chats, 'resume-1', 'm-1');
            jest
              .spyOn(CommittedChatScope, 'readCommittedChatTurns')
              .mockRejectedValue(new Error('The chat storage is gone.'));
            expect(await inApp(request)).toEqual({
              build: 'prompt',
              deploy: 'prompt',
              wipe: 'deny',
            });
          });
        });
      });

      it('a chat that was narrowed after the turn started stays narrower than the step asked for', async () => {
        await inNewChat(
          async (chats) => {
            await setChatMode(chats, 'full-access');
            await whileRunning(() => send('send-1', byAutomation('auto')));
            await setChatMode(chats, 'ask');
            await cutOff(chats, 'm-1');
            await pressResume(chats, 'resume-1', 'm-1');
            expect(main().modes).toEqual([
              ['m-1', 'auto'],
              ['resume-1', 'ask'],
            ]);
          },
          undefined,
          true,
        );
      });
    });

    it('gains nothing its sender may not have, and leaves no files behind unsaid', async () => {
      await inNewChat(async () => {
        const fromAgent = sentByAutomation();
        const { agentSenderProvenance: provenance } = fromAgent;
        const refusals: [SendCommand, object][] = [
          [
            {
              ...fromAgent,
              agentSenderProvenance: {
                ...provenance,
                agentOrigin: {
                  projectId: 'author',
                  worktreeId: 'author-task',
                  chatId: 'author-chat',
                },
              } as SendCommand['agentSenderProvenance'],
              turnOverride: { version: 1, approvalMode: 'full-access' },
            },
            { code: 'authorization_conflict' },
          ],
          [
            message('m-1', {
              automationDispatch: fromAgent.automationDispatch,
            }),
            { code: 'validation_failed' },
          ],
        ];
        for (const [command, refusal] of refusals)
          await expect(
            whileRunning(() => send('send-1', command)),
          ).rejects.toMatchObject(refusal);
        await expect(
          whileRunning(() =>
            send(
              'send-1',
              sentByAutomation(
                STEP,
                {},
                { attachmentPaths: ['/attachments/shot.png'] },
              ),
            ),
          ),
        ).resolves.toMatchObject({
          outcome: 'rejected',
          reason: expect.stringContaining('can’t send files') as string,
        });
        expect(main().asked).toEqual([]);
        expect(await messages()).toEqual([]);
      });
    });
  });

  it('gives another caller nothing for naming a sender', async () => {
    await inNewChat(async ({ dispatch }) => {
      const window = { ...SENDER, interfaceKind: 'desktop' as const };
      for (const caller of [
        WINDOW,
        window,
        { ...SENDER, authorityId: 'remote-authority' },
        CREATOR,
      ])
        await expect(
          send('claimed', message(), undefined, caller),
        ).rejects.toThrow();
      const rejected = {
        outcome: 'rejected',
        reason: REMOTE_SEND_FIELD_REASON,
      };
      await expect(
        send('phone', message(), undefined, {
          ...SENDER,
          principalId: 'remote-device:phone',
        }),
      ).resolves.toMatchObject(rejected);
      await expect(
        send('paired', message(), { remoteController: true }),
      ).resolves.toMatchObject(rejected);
      await expect(
        dispatch(REPO, 'portal', message(), {
          origin: 'portal',
          caller: SENDER,
        }),
      ).resolves.toMatchObject(rejected);
      const request = {
        ...message(),
        ...REPO,
        deferredToolsAllowed: true,
      } as unknown as ChatSendMessageRequest;
      await expect(main().send(request, {})).rejects.toMatchObject({
        payload: { details: { reason: 'host_state_unwired' } },
      });
      await expect(
        runAgentChatSendAttempt(new AgentChatSendAttempt('another'), () =>
          main().send(request, {}),
        ),
      ).rejects.toMatchObject({
        payload: { details: { reason: 'host_state_unwired' } },
      });
      expect(main().asked).toEqual([]);
      expect(await messages()).toEqual([]);
    });
  });
}

export function registerDaemonChatUpdatesRouteSuite(): void {
  posix('chats of this computer while core-daemon owns them', () => {
    daemonChatHooks();
    describe('settings', registerSettings);
    describe('plugins', registerPlugins);
    describe('Cowork, Bot and code review chats', registerScopes);
    describe('a new chat of an agent', registerAgentChats);
    describe('a message of an agent', registerAgentMessages);
  });
  registerDaemonChatHarnessSwitchRouteSuite();
  registerClaudeForkToolAnswersSuite();
}
