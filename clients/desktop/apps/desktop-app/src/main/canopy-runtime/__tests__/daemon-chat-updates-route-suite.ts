import * as TurnOutcome from '../../services/daemon-chat-turn-outcome';
import * as SendLaunch from '../daemon-chat-send-launch';
import { tmpdir } from 'node:os';
import * as ProviderEventRoute from '../daemon-chat-provider-event-route';
import { serveAgentSends } from '../../services/agent-chat-daemon-send';
import * as GatewayModels from '@canopy/execution-engine/lib/gateway-model-availability';
import {
  mkdtemp,
  rm,
  mkdir,
  readdir,
  readFile,
  symlink,
  writeFile,
} from 'node:fs/promises';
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
import * as MainLogging from '../../lib/main-process-logging';
import * as BotRollout from '../../bots/bot-modes-rollout';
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
import * as AgentSecrets from '@canopy/core-runtime/node/agent/secrets';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { evaluateApproval } from '@canopy/desktop-shared/lib/approval-engine';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  type CoreChatCopilotTurn,
  CANOPY_OVERLOAD_MESSAGE,
  CORE_CHAT_PERSONAL_TURN_REVISION,
  CORE_CHAT_HOSTED_TURN_ARCHIVED_REVISION,
  CORE_CHAT_MESSAGE_SEND_AUTOMATION_DISPATCH_REVISION,
  CORE_CHAT_MESSAGE_SEND_CLAUDE_LOGIN_REVISION,
  CORE_CHAT_MESSAGE_SEND_LIMITED_TURNS_REVISION,
  CORE_CHAT_MESSAGE_SEND_PROJECT_STARTERS_REVISION,
  CORE_CHAT_MESSAGE_SEND_QUEUED_SETUP_REVISION,
  CORE_CHAT_TURN_CANCEL_SCHEMA_REVISION,
  CORE_CHAT_TURN_LAUNCH_AGENT_QUEUE_REVISION,
  CORE_CHAT_TURN_LAUNCH_AGENT_TURN_REVISION,
  CORE_CHAT_TURN_LAUNCH_PROMPT_WRITTEN_REVISION,
  CoreChatSnapshotGetResultSchema,
  CoreChatTurnLaunchParamsSchema,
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
import * as ProjectOwner from '../../lib/project-owner';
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
import { readDaemonSenderApprovals } from '../../services/agent-chat-admission-reads';
import { connectAgentSendRoute } from '../../services/agent-send-route';
import {
  noteAgentSend,
  resetUnconfirmedAgentSendsForTests,
  settleLeftAgentSends,
} from '../../services/unconfirmed-agent-sends';
import {
  SERVICE_BUSY_SEND_MESSAGE,
  resetMaybeSavedSendsForTests,
} from '../service-overload-repeat';
import * as UnstartedSend from '../unstarted-send';
import { runLiveSendStep } from '../../pipelines/live-send-steps';
import * as AutomationTurns from '../../services/automation-chat-turns';
import { ChatSendCommitRefusedError } from '../../services/chat-dispatch-authorization';
import type { ChatServiceOptions } from '../../services/chat-service';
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
import { REPLAY_PROBE_ROOT_ID } from '../daemon-chat-send-launch';
import * as DaemonChatSession from '../daemon-chat-session';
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
import * as ConfigPaths from '../../pipelines/config-paths';
import * as BridgeWindow from '../../remote-control/host/bridge-window';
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

function actAsDispatcher(runtime: DaemonChats['runtime']): void {
  runtime.daemonChatStatePort = getChatStateCommandPort() ?? undefined;
  jest
    .spyOn(DesktopRuntime, 'getActiveDesktopRuntime')
    .mockReturnValue(runtime);
}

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

  it("opens a file of a Bot's own folder, by its root alone", async () => {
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
    actAsDispatcher(runtime);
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

  it('never tells an agent that its message started because it is in the chat, when nobody can say so', async () => {
    await withDaemonChats(async (chats) => {
      await chats.seed();
      const lookup = await import('../daemon-chat-message-lookup');
      const { dispatchAgentChatSend } =
        await import('../../agent-messaging/send-orchestration');
      jest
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
      } finally {
        jest.restoreAllMocks();
      }
    });
  });

  it.each([
    ['nobody is on record as its maker', undefined, 'full-access'],
    ['an agent made it', 'an agent', 'full-access'],
    ['a person made it', 'a person', 'full-access'],
    ['it was deleted since', 'gone', 'full-access'],
    ['a Bot on Autopilot made it', 'autopilot', 'full-access'],
    ['a Bot below Autopilot made it', 'asks-first', 'ask'],
  ] as const)(
    'opens the chat of a scheduled workflow with Full access picked for it, when %s (CAN-11493)',
    async (_what, by, opens) => {
      await withDaemonChats(async (chats) => {
        const byBot = by === 'autopilot' || by === 'asks-first';
        if (byBot) {
          const { DEFAULT_BOT_MODE_GATE_DEPS: gate } =
            await import('../../app-advisor/bot-mode-gate');
          jest.spyOn(gate, 'isEnabled').mockReturnValue(true);
          jest.spyOn(gate, 'resolveActingBot').mockResolvedValue('app_advisor');
          jest
            .spyOn(gate, 'readContext')
            .mockResolvedValue({ kind: 'personal' });
          jest.spyOn(gate, 'readMode').mockResolvedValue({
            mode: by,
            source: 'bot',
            cappedByOrg: false,
            orgMaxMode: null,
          });
        }
        const { notePersonCreated } =
          await import('../../automations/schedule-person-author');
        const at = '2026-12-28T09:00:00.000Z';
        const schedule = {
          version: 1,
          id: 'schedule-1',
          name: 'Hourly',
          enabled: true,
          schedule: {
            kind: 'cron',
            expression: '0 * * * *',
            timezone: 'local',
          },
          action: {
            type: 'worktree_pipeline',
            target: { kind: 'global' },
            pipelineId: 'pipeline-1',
          },
          ...(by === 'an agent' && {
            agentAuthor: { chat: { ...REPO, chatId: CHAT }, recordedAt: at },
          }),
          ...(byBot && {
            agentAuthor: {
              chat: {
                projectId: 'app-advisor',
                worktreeId: 'bot-task',
                chatId: 'bot-chat',
              },
              recordedAt: at,
            },
          }),
          createdAt: at,
          updatedAt: at,
          failureCount: 0,
        } as unknown as ScheduledActivity;
        if (by === 'a person')
          notePersonCreated(schedule, { personEditor: true });
        await scheduleFileReads(() =>
          Promise.resolve({
            activities: by === 'gone' ? [] : [schedule],
            recentRuns: [],
          }),
        );
        try {
          await agentToolsReach(chats, new Error('No message is sent.'));
          const { dispatchAgentChatCreation } =
            await import('../../agent-messaging/creation-orchestration');
          await dispatchAgentChatCreation(
            {
              type: 'projects.create_task_chat',
              projectId: REPO.projectId,
              taskId: REPO.worktreeId,
            },
            {
              caller: {
                ...STEP,
                source: {
                  ...STEP.source,
                  automation: {
                    automationId: 'schedule-1',
                    automationName: 'Hourly',
                  },
                },
              } as TrustedSendCaller,
              newChatSeed: { approvalMode: 'full-access' },
              fixedIds: {
                commandId: 'step-send',
                userMessageId: 'step-message',
                tabId: 'step-chat',
                createTabCommandId: 'step-create',
              },
            },
          );
          await expect(chats.tab(REPO, 'step-chat')).resolves.toMatchObject({
            approvalMode: opens,
          });
        } finally {
          jest.restoreAllMocks();
        }
      });
    },
  );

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
          instructions: '',
          pluginSelections: only(),
          createdAt: '2026-12-26T00:00:00.000Z',
          updatedAt: '2026-12-26T00:00:00.000Z',
          available: true,
        },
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

async function keepSchedules(
  ...activities: readonly ScheduledActivity[]
): Promise<void> {
  const { getAutomationsService } = await import('../../automations/service');
  getAutomationsService()['noteStart']('execution-1', false);
  await scheduleFileReads(() =>
    Promise.resolve({ activities, recentRuns: [] }),
  );
}

async function scheduleFileReads(
  read: () => Promise<object>,
): Promise<jest.SpyInstance> {
  const { getAutomationsService } = await import('../../automations/service');
  return jest
    .spyOn(Object(getAutomationsService()), 'ensureFile')
    .mockImplementation(read);
}

async function keepScheduleOfPerson(): Promise<void> {
  const { notePersonCreated } =
    await import('../../automations/schedule-person-author');
  const at = '2026-12-26T09:00:00.000Z';
  const schedule: ScheduledActivity = {
    version: 1,
    id: 'schedule-1',
    name: 'Nightly triage',
    enabled: true,
    schedule: { kind: 'one_time', runAt: at, timezone: 'local' },
    action: {
      type: 'worktree_session_prompt',
      workspaceId: REPO.projectId,
      worktreeId: REPO.worktreeId,
      chatId: NEW_CHAT,
      prompt: 'Check the build.',
      inputMode: 'typed',
      purpose: 'scheduled_send',
    },
    createdAt: at,
    updatedAt: at,
    failureCount: 0,
  };
  notePersonCreated(schedule, { personEditor: true });
  await keepSchedules(schedule);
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
  beforeEach(async () => {
    await keepSchedules();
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
    jest.spyOn(gate, 'isChatStateConstructionAdmitted').mockReturnValue(false);
    actAsDispatcher(runtime);
    jest.spyOn(projects, 'requireAuthorizedProject').mockResolvedValue({
      item: {
        type: 'single-repo',
        id: REPO.projectId,
        name: 'Project',
        repoPath: '/repo',
        color: '#6B7280',
        worktrees: [],
        collapsed: false,
        order: 0,
      },
      projectId: REPO.projectId,
      type: 'code',
      purpose: 'project',
      name: 'Project',
      displayName: 'Project',
      incarnation: 'project-1',
      isDefault: false,
      owner: { kind: 'personal' },
      readiness: 'ready',
      synthetic: false,
      inventoryAuthority: 'ok',
    });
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
          executionHarness: undefined,
          reuse: {
            kind: 'chat',
            messageCount: 0,
            interfaceMode: undefined,
            model: undefined,
            defaultStampModel: undefined,
            harness: undefined,
          },
        })),
      };
    });
    jest
      .spyOn(targets, 'readTaskTabs')
      .mockResolvedValue([{ chatId: NEW_CHAT, kind: 'chat', readOnly: false }]);
    jest.spyOn(steps, 'resolveTask').mockResolvedValue({
      target: {
        kind: 'project',
        projectId: REPO.projectId,
        taskId: REPO.worktreeId,
        workspaceType: 'single-repo',
      },
      scope: null,
    });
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
    const sentParams: Record<string, unknown>[] = [];
    let sendRevision: number =
      CORE_CHAT_MESSAGE_SEND_AUTOMATION_DISPATCH_REVISION;
    let daemonSends = 0;
    let asks = 0;
    let losesLaunches = 0;
    let losesCancels = false;
    const lostCancels = new Set<unknown>();
    let onLaunch: () => object | Promise<object> = () => ({
      disposition: 'accepted',
    });
    let revision: number = CORE_CHAT_TURN_LAUNCH_AGENT_TURN_REVISION;
    let settingsRevision: number = CORE_CHAT_PERSONAL_TURN_REVISION;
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
    let overloads: number[] = [];
    let onOverloaded: () => void = () => undefined;
    const overloaded = (delayMs: number): CanopyClientError =>
      new CanopyClientError({
        kind: 'resource_exhausted',
        message: CANOPY_OVERLOAD_MESSAGE,
        retry: { kind: 'same_idempotency_key', delayMs },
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
      if (operation === 'core.chat.turn.cancel' && losesCancels) {
        lostCancels.add(Reflect.get(Object(params.attempt), 'messageId'));
        throw lost();
      }
      if (operation === 'core.chat.message.send') {
        asks += 1;
        sentParams.push(params);
        const delayMs = overloads.shift();
        if (delayMs !== undefined) {
          onOverloaded();
          throw overloaded(delayMs);
        }
      }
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
      sentParams.length = 0;
      overloads = [];
      onOverloaded = (): void => undefined;
      sendRevision = CORE_CHAT_MESSAGE_SEND_AUTOMATION_DISPATCH_REVISION;
      daemonSends = 0;
      asks = 0;
      losesLaunches = 0;
      losesCancels = false;
      lostCancels.clear();
      onLaunch = (): object => ({ disposition: 'accepted' });
      revision = CORE_CHAT_TURN_LAUNCH_AGENT_TURN_REVISION;
      settingsRevision = CORE_CHAT_PERSONAL_TURN_REVISION;
      settles = 2;
      realStarts = false;
      onStart = (start): Promise<unknown> => start();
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
      const session = (): Promise<never> =>
        Promise.resolve({
          instruction,
          query: main().chats.daemon,
          manifest: {
            schemaRevisions: new Map([
              ['core.chat.turn.launch', revision],
              ['core.chat.message.send', sendRevision],
              ['core.chat.turn.cancel', CORE_CHAT_TURN_CANCEL_SCHEMA_REVISION],
              ...Object.entries(WORKER_AGENT_HOST_REQUEST_SCHEMA_REVISIONS),
              ['core.chat.hostedTurnSettings.get', settingsRevision],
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
      resetMaybeSavedSendsForTests();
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
      'takes a message to a Codex chat that kept its terminal mode only once that terminal is %s',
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

    const daemonPick = async (
      chat: PersistedChatTab | undefined,
      request: Partial<ChatSendMessageRequest> = {},
    ): Promise<unknown> => {
      if (!chat) throw new Error('Expected the chat');
      const { agentSendForDaemon } =
        await import('../../services/agent-chat-daemon-send');
      const { agentSent, agentSenderProvenance, hiddenContext } = message();
      return agentSendForDaemon(
        {
          ...REPO,
          chatId: NEW_CHAT,
          userMessageId: 'm-1',
          text: 'Message m-1',
          deferredToolsAllowed: true,
          agentSent,
          agentSenderProvenance,
          hiddenContext,
          ...request,
        },
        chat,
      );
    };
    const completingWorker = (): {
      bindTurn: jest.MockedFunction<DaemonTurnWorker['bindTurn']>;
    } => ({
      bindTurn: jest.fn((...[run]: Parameters<DaemonTurnWorker['bindTurn']>) =>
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

    const projects = [
      ['cursor', 'cursor-default'],
      ['copilot', 'copilot:gpt-test'],
      ['opencode', 'opencode:fixture%2Fmodel'],
      ['antigravity', 'antigravity:gemini-4-neon'],
    ] as const;
    it.each(projects)(
      'saves and starts a message to a %s chat once in core-daemon',
      async (agent, model) => {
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
            expect((await tab(REPO, NEW_CHAT))?.messages).toMatchObject([
              { id: 'm-1', agentSent: { sender: AGENT } },
            ]);
          },
          { providerType: agent, executionHarness: agent, model },
        );
      },
    );

    it.each(projects)(
      "goes to core-daemon on %s only while the chat's organization can be read and allows the model",
      async (agent, model) => {
        const ORG = 'org:11111111-1111-4111-8111-111111111111';
        const fields = {
          providerType: agent,
          executionHarness: agent,
          model,
        } as const;
        const blocked = jest
          .spyOn(ModelPolicy, 'isModelBlockedByStoredPolicy')
          .mockResolvedValue(false);
        const project = jest.spyOn(
          BackgroundContext,
          'resolveBackgroundWorkspaceContext',
        );
        await inToolsOffChat(
          async ({ commit, tab }) => {
            const goes = async (): Promise<unknown> =>
              daemonPick(await tab(REPO, NEW_CHAT), fields);
            const ownedBy = (executionContext: string): Promise<void> =>
              commit(REPO, [
                {
                  type: 'tab.metadata_patched',
                  tabId: NEW_CHAT,
                  patch: { executionContext },
                },
              ]);
            const allowed = { userMessageId: 'm-1' };
            await expect(goes()).resolves.toMatchObject(allowed);
            project.mockResolvedValue(ORG);
            blocked.mockResolvedValue(true);
            await expect(goes()).resolves.toBe('agent_message_owner');
            project.mockRejectedValue(new Error('Unreadable.'));
            await expect(goes()).resolves.toBe('agent_message_owner');
            project.mockResolvedValue('personal');
            const facts = jest
              .spyOn(AuthorizationFacts, 'readChatAuthorizationFacts')
              .mockResolvedValue(undefined);
            await expect(goes()).resolves.toBe('agent_message_owner');
            facts.mockRestore();
            await ownedBy(ORG);
            await expect(goes()).resolves.toBe('agent_message_owner');
            blocked.mockResolvedValue(false);
            await expect(goes()).resolves.toMatchObject(allowed);
            expect(blocked).toHaveBeenLastCalledWith(model, {
              kind: 'organization',
              organizationId: ORG.slice('org:'.length),
            });
            await ownedBy('org:lost');
            await expect(goes()).resolves.toBe('agent_message_owner');
          },
          { ...fields, deferredToolsAllowed: true },
        );
      },
    );

    it('keeps a message to a Copilot chat that owes the earlier messages in the app while core-daemon does not bring them or cannot run Copilot', async () => {
      const copilot = {
        providerType: 'copilot',
        executionHarness: 'copilot',
        model: 'copilot:gpt-test',
      } as const;
      await inToolsOffChat(
        async ({ tab }) => {
          const chat = await tab(REPO, NEW_CHAT);
          await expect(daemonPick(chat, copilot)).resolves.toBe('copilot');
          bringsCopilotHistory = true;
          await expect(daemonPick(chat, copilot)).resolves.not.toBe('copilot');
          copilotTurn = COPILOT_ELSEWHERE;
          await expect(daemonPick(chat, copilot)).resolves.toBe('copilot');
        },
        {
          ...copilot,
          deferredToolsAllowed: true,
          providerSwitchSeedPending: true,
        },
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

    it.each([
      ['a Bot is behind it', ['app_advisor']],
      ['nobody says whether a Bot is behind it', undefined],
    ])('keeps a message in main while %s', async (_who, botModeOrigins) => {
      await inToolsOffChat(async () => {
        const { agentSenderProvenance, ...sent } = message();
        if (!agentSenderProvenance) throw new Error('Expected a sender');
        const { botModeOrigins: _none, ...sender } = agentSenderProvenance;
        void _none;
        const named = { ...sender, ...(botModeOrigins && { botModeOrigins }) };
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
        const reason: unknown = expect.stringContaining('did not start');
        for (const starts of [1, 2]) {
          await expect(
            send('send-1', message(), { onAgentSendAccepted }),
          ).resolves.toMatchObject({ outcome: 'rejected', reason });
          expect(launches).toHaveLength(starts);
        }
        expect(await messages()).toEqual(['m-1']);
        expect(onAgentSendAccepted).not.toHaveBeenCalled();
        expect(main().requests).toEqual([]);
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

    it.each(['claude', null] as const)(
      'leaves the choice of a model to core-daemon when its chat names none (agent: %s)',
      async (agent) => {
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
            deferredToolsAllowed: true,
          },
        );
      },
    );

    it('saves nothing when background work of the app starts just before the save', async () => {
      await inToolsOffChat(async () => {
        const preparing = jest.spyOn(AgentChatSendAttempt.prototype, 'prepare');
        jest
          .spyOn(AgentSession, 'chatHasNativeBackgroundWork')
          .mockImplementation(() => preparing.mock.calls.length > 0);
        const reason: unknown = expect.stringContaining('background work');
        await expect(send('send-1', message())).resolves.toMatchObject({
          outcome: 'rejected',
          reason,
        });
        expect(daemonSends).toBe(0);
        expect(await messages()).toEqual([]);
        expect(main().requests).toEqual([]);
      });
    });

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

    const NOT_ALLOWED =
      "This message asked for more access than its chat allows, so it wasn't sent.";
    const onFullAccess = (): void => {
      jest
        .spyOn(ApprovalRuleSources, 'resolvePersistedApprovalMode')
        .mockImplementation((_project, _task, mode) =>
          Promise.resolve(mode ?? 'ask'),
        );
      jest
        .spyOn(ApprovalAuthority, 'resolveCommittedChatApprovalMode')
        .mockResolvedValue('full-access');
    };
    const narrowAtSave = (chats: DaemonChats, then?: () => void): void => {
      const { daemon } = chats;
      jest
        .spyOn(chats, 'daemon')
        .mockImplementation(async (operation, ...asked) => {
          if (operation === 'core.chat.message.send') {
            await chats.commit(REPO, [
              {
                type: 'tab.metadata_patched',
                tabId: NEW_CHAT,
                patch: { approvalMode: 'ask' },
              },
            ]);
            then?.();
          }
          return daemon(operation, ...asked);
        });
    };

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

    it('tells an agent that nothing was sent when its chat got stricter right before the save', async () => {
      onFullAccess();
      await inToolsOffChat(
        async (chats) => {
          narrowAtSave(chats);
          await expect(send('send-1', message())).resolves.toMatchObject({
            outcome: 'rejected',
            reason: NOT_ALLOWED,
          });
          expect(asks).toBe(1);
          expect(await messages()).toEqual([]);
          expect(launches).toEqual([]);
          expect(await notes()).toEqual([]);
        },
        { approvalMode: 'full-access' },
      );
    });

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

      it('runs in main while nobody can say who set it up, and the next message of an agent goes to core-daemon', async () => {
        const { getAutomationsService } =
          await import('../../automations/service');
        jest
          .spyOn(getAutomationsService(), 'allActivities')
          .mockResolvedValue([]);
        await inToolsOffChat(
          async () => {
            await expect(send('send-1', automated())).resolves.toMatchObject({
              outcome: 'applied',
            });
            expect(main().requests).toMatchObject([{ automationDispatch }]);
            expect(main().runs).toEqual(['m-1']);
            expect(launches).toEqual([]);
            await send('send-2', message('m-2'));
            expect(main().runs).toEqual(['m-1']);
            expect(launches).toMatchObject([{ messageId: 'm-2' }]);
          },
          { deferredToolsAllowed: true },
        );
      });

      const asRequest = (): Partial<ChatSendMessageRequest> => {
        const { agentSent, agentSenderProvenance, hiddenContext } = automated();
        return {
          providerType: 'codex',
          model: 'gpt-5.4',
          agentSent,
          agentSenderProvenance,
          hiddenContext,
          automationDispatch,
        };
      };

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
        await keepScheduleOfPerson();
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
          revision = CORE_CHAT_TURN_LAUNCH_AGENT_QUEUE_REVISION;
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
              expect(saves[0]).not.toHaveProperty('mayQueueAgentSend');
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
        'never moves to main when the link is lost while its schedule is read (core-daemon answers: %s)',
        async (answers) => {
          await proveAuthor();
          await inToolsOffChat(
            async () => {
              if (!answers)
                serveAgentSends(() =>
                  Promise.reject(new Error('The background service is gone.')),
                );
              const read = await scheduleFileReads(() => {
                serveAgentSends(undefined);
                return Promise.reject(
                  new Error('The workflow service is unavailable.'),
                );
              });
              const outcome = await send('send-1', allowed()).then(
                (result) => result.outcome,
                () => 'failed',
              );
              expect(read).toHaveBeenCalled();
              expect(main().requests).toEqual([]);
              expect(main().runs).toEqual([]);
              if (answers) {
                expect(outcome).toBe('applied');
                expect(launches).toMatchObject([
                  { messageId: 'm-1', intent: { approval: { mode: 'ask' } } },
                ]);
              } else {
                expect(outcome).not.toBe('applied');
                expect(launches).toEqual([]);
              }
            },
            { approvalMode: 'full-access', deferredToolsAllowed: true },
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

      it('is not tried again when its chat got stricter while another turn runs', async () => {
        await proveAuthor();
        onFullAccess();
        const pausesMs = [...AutomationTurns.AUTOMATION_CHAT_WAIT.pausesMs];
        AutomationTurns.AUTOMATION_CHAT_WAIT.pausesMs = [5];
        let another = false;
        jest
          .spyOn(ProviderEventRoute, 'runningMainHostedTurn')
          .mockImplementation(() => {
            const running = another;
            another = false;
            return running
              ? ({ target: { userMessageId: 'm-other' } } as never)
              : undefined;
          });
        try {
          await inToolsOffChat(
            async (chats) => {
              narrowAtSave(chats, () => {
                another = true;
              });
              await expect(
                send(
                  'send-1',
                  allowed({
                    turnOverride: { version: 1, approvalMode: 'full-access' },
                  }),
                ),
              ).resolves.toMatchObject({
                outcome: 'rejected',
                reason: NOT_ALLOWED,
              });
              expect(asks).toBe(1);
              expect(await messages()).toEqual([]);
              expect(launches).toEqual([]);
            },
            { deferredToolsAllowed: true, approvalMode: 'full-access' },
          );
        } finally {
          AutomationTurns.AUTOMATION_CHAT_WAIT.pausesMs = pausesMs;
        }
      });

      it.each([
        ['of an automation', allowed()],
        ['an agent scheduled', scheduled('schedule-1')],
      ])(
        'keeps the message %s in the app while core-daemon is too old to take its details',
        async (_whose, sent) => {
          await proveAuthor();
          sendRevision = CORE_CHAT_MESSAGE_SEND_CLAUDE_LOGIN_REVISION;
          await inToolsOffChat(
            async () => {
              await expect(send('send-1', sent)).resolves.toMatchObject({
                outcome: 'applied',
              });
              expect(asks).toBe(0);
              expect(launches).toEqual([]);
              expect(main().runs).toEqual(['m-1']);
              const { automationDispatch: dispatch } = sent;
              expect(main().requests).toMatchObject([
                {
                  automationDispatch: dispatch,
                  ...(dispatch?.packageOverlay && {
                    packageOverlay: dispatch.packageOverlay,
                  }),
                },
              ]);
            },
            { deferredToolsAllowed: true },
          );
        },
      );

      describe('an agent scheduled, once it is due', () => {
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
          asks = false,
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
              asks,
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
            await expect(send('send-0', scheduled())).rejects.toThrow();
            expect(saves).toEqual([]);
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

        it.each([
          { bot: 'below Autopilot', asks: true, mode: 'ask' },
          { bot: 'on Autopilot', asks: false, mode: 'full-access' },
        ])(
          'runs in $mode in a Full access Claude chat when a Bot $bot runs it now and its record names no Bots',
          async ({ asks: limited, mode }) => {
            sendRevision = CORE_CHAT_MESSAGE_SEND_PROJECT_STARTERS_REVISION;
            jest
              .spyOn(ApprovalRuleSources, 'resolvePersistedApprovalMode')
              .mockResolvedValue('full-access');
            jest
              .spyOn(ApprovalAuthority, 'resolveCommittedChatApprovalMode')
              .mockResolvedValue('full-access');
            if (!agentSenderProvenance) throw new Error('Expected a sender');
            const { botModeOrigins: _none, ...unnamed } = agentSenderProvenance;
            void _none;
            await inChat(
              async () => {
                await expect(
                  due(
                    {
                      agentSenderProvenance: unnamed,
                      botModeOrigins: ['bot_00000000000000000000000001'],
                    },
                    'personal',
                    limited,
                  ),
                ).resolves.toEqual({ chatId: NEW_CHAT });
                expect(launches).toMatchObject([
                  { messageId: DUE, intent: { approval: { mode } } },
                ]);
                expect(main().requests).toEqual([]);
              },
              {
                approvalMode: 'full-access',
                providerType: 'claude',
                executionHarness: 'claude',
                model: 'claude-opus-5-6',
              },
              {
                ...STORED,
                agentScheduledSend: {
                  ...STORED.agentScheduledSend,
                  provenance: unnamed,
                },
              },
            );
          },
        );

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
            'on Persistent effort',
            {},
            { modelConfig: { thinkingLevel: 'persistent' } },
            asIs,
          ],
          ['with files', { attachmentPaths: ['/tmp/report.md'] }, {}, asIs],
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

        const OF_A_PERSON = {
          id: 'schedule-1',
          action: STORED.action,
          workflowProvenance: {
            events: [
              {
                change: 'created',
                actor: { kind: 'person' },
                via: 'desktop',
                at: '2026-12-26T09:00:00.000Z',
              },
            ],
          },
        };
        const PLANS = [[STORED], [], [OF_A_PERSON]] as const;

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
            for (const activities of PLANS)
              await inChat(
                async () => {
                  await scheduleFileReads(() =>
                    Promise.resolve({ activities, recentRuns: [] }),
                  );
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

      it("checks a schedule's message for the agent of the default when its chat names no model", async () => {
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
        'leaves the app when it pays with %s as its chat does, and stays when only it does',
        async (_name, choice) => {
          await proveAuthor();
          await inToolsOffChat(
            async ({ tab }) => {
              const chat = await tab(REPO, NEW_CHAT);
              if (!chat) throw new Error('Expected the chat');
              const request = { ...asRequest(), ...choice };
              await expect(daemonPick(chat, request)).resolves.toBe(
                'billing_choice',
              );
              const sent = await daemonPick({ ...chat, ...choice }, request);
              expect(sent).toMatchObject({ userMessageId: 'm-1' });
              for (const field of Object.keys(choice))
                expect(sent).not.toHaveProperty(field);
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
          'CAN-3166: goes to core-daemon with its Bot named, while that Bot %s',
          async (_name, mode) => {
            gatedAt(mode);
            const ranInApp = await sendFrom(
              [BOT_AUTHOR],
              CORE_CHAT_MESSAGE_SEND_PROJECT_STARTERS_REVISION,
            );
            expect(ranInApp).toEqual([]);
            expect(saves).toHaveLength(1);
            expect(saves[0]?.agentSend).toMatchObject({
              provenance: { botModeOrigins: [BOT_AUTHOR] },
            });
          },
        );

        it.each(
          (['codex', 'cursor', 'opencode'] as const).flatMap((agent) =>
            [[BOT_AUTHOR], undefined].map((who) => [agent, who] as const),
          ),
        )(
          'CAN-3166: goes to core-daemon on %s and says only who is recorded (%j)',
          async (agent, who) => {
            const ranInApp = await sendFrom(
              who,
              CORE_CHAT_MESSAGE_SEND_PROJECT_STARTERS_REVISION,
              agent,
            );
            expect(ranInApp).toEqual([]);
            expect(saves).toHaveLength(1);
            const provenance: unknown = Reflect.get(
              Object(saves[0]?.agentSend),
              'provenance',
            );
            expect(Reflect.get(Object(provenance), 'botModeOrigins')).toEqual(
              who,
            );
          },
        );

        it.each([{ who: [BOT_AUTHOR] }, { who: undefined }])(
          'stays in the app on Google, and says why ($who)',
          async ({ who }) => {
            const info = jest.spyOn(MainLogging, 'logMainProcessInfo');
            const ranInApp = await sendFrom(
              who,
              CORE_CHAT_MESSAGE_SEND_PROJECT_STARTERS_REVISION,
              'antigravity',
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
          [
            string,
            BotModeOrigins | undefined,
            number,
            keyof typeof AGENT_MODELS,
            Parameters<typeof gatedAt>[0]?,
          ]
        >([
          [
            'its Bot is on Autopilot',
            [BOT_AUTHOR],
            CORE_CHAT_MESSAGE_SEND_LIMITED_TURNS_REVISION,
            'claude',
            'autopilot',
          ],
          [
            'its Bot may still wake itself, though only on Read-only',
            [BOT_AUTHOR],
            CORE_CHAT_MESSAGE_SEND_LIMITED_TURNS_REVISION,
            'claude',
            'read-only',
          ],
          [
            'its Bot has a mode nobody can read',
            [BOT_AUTHOR],
            CORE_CHAT_MESSAGE_SEND_LIMITED_TURNS_REVISION,
            'claude',
            new Error('The Bot is gone.'),
          ],
          ...(['codex', 'cursor', 'opencode', 'antigravity'] as const).flatMap(
            (agent) =>
              [[BOT_AUTHOR], undefined].map(
                (
                  who,
                ): [
                  string,
                  BotModeOrigins | undefined,
                  number,
                  keyof typeof AGENT_MODELS,
                ] => [
                  `core-daemon does not check the calls of ${agent} (${who ? 'a Bot' : 'unproven'})`,
                  who,
                  CORE_CHAT_MESSAGE_SEND_LIMITED_TURNS_REVISION,
                  agent,
                ],
              ),
          ),
          [
            'core-daemon cannot limit a Bot yet',
            [BOT_AUTHOR],
            CORE_CHAT_MESSAGE_SEND_AUTOMATION_DISPATCH_REVISION,
            'claude',
          ],
          [
            'core-daemon cannot limit an unproven author yet',
            undefined,
            CORE_CHAT_MESSAGE_SEND_AUTOMATION_DISPATCH_REVISION,
            'claude',
          ],
          [
            'core-daemon has no project starter check yet',
            undefined,
            CORE_CHAT_MESSAGE_SEND_PROJECT_STARTERS_REVISION - 1,
            'codex',
          ],
          [
            'its empty list proves nothing',
            [],
            CORE_CHAT_MESSAGE_SEND_LIMITED_TURNS_REVISION,
            'claude',
          ],
        ])(
          'stays in the app while %s',
          async (...[, who, serves, agent, mode]) => {
            if (mode) gatedAt(mode);
            const ranInApp = await sendFrom(who, serves, agent);
            expect(asks).toBe(0);
            expect(saves).toEqual([]);
            expect(launches).toEqual([]);
            expect(ranInApp).toEqual(['m-1']);
          },
        );
      });

      const COPILOT = {
        providerType: 'copilot',
        executionHarness: 'copilot',
        model: 'copilot:gpt-test',
      } as const;
      it.each<[string, Partial<ChatSendMessageRequest>]>([
        ['copilot', COPILOT],
        ...projects.flatMap(
          ([agent, model]): [string, Partial<ChatSendMessageRequest>][] => {
            const chat = {
              providerType: agent,
              executionHarness: agent,
              model,
            };
            const owned = {
              ...automationDispatch,
              executionContext: 'org:11111111-1111-4111-8111-111111111111',
            };
            return [
              ['automation_owner', chat],
              ['automation_owner', { ...chat, automationDispatch: owned }],
            ];
          },
        ),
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
        await inToolsOffChat(
          async ({ tab }) => {
            const chat = await tab(REPO, NEW_CHAT);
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
              daemonPick(chat, { ...asRequest(), ...change }),
            ).resolves.toBe(reason);
          },
          { deferredToolsAllowed: true },
        );
      });

      it.each([
        ['claude', 'claude-opus-5-6'],
        ['codex', 'gpt-5.4'],
        ['cursor', 'cursor-default'],
        ['opencode', 'opencode:fixture%2Fmodel'],
        ['antigravity', 'antigravity:gemini-4-neon'],
      ] as const)(
        'stays in the app on %s while a secret is saved',
        async (agent, model) => {
          jest
            .spyOn(AgentSecrets, 'readChatSecretPresence')
            .mockResolvedValue({ ...NO_SECRETS, allChats: 'present' });
          await proveAuthor();
          await inToolsOffChat(
            async () => {
              await expect(send('send-1', automated())).resolves.toMatchObject({
                outcome: 'applied',
              });
              expect(saves).toEqual([]);
              expect(launches).toEqual([]);
              expect(main().runs).toEqual(['m-1']);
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

      it('stays in the app in Cowork while a secret is saved', async () => {
        jest
          .spyOn(AgentSecrets, 'readChatSecretPresence')
          .mockResolvedValue({ ...NO_SECRETS, allChats: 'present' });
        const [settings, automations, workspaces] = await Promise.all([
          import('../../lib/stored-send-settings'),
          import('../../automations/automation-chat-send'),
          import('../../lib/workspace-registry'),
        ]);
        jest
          .spyOn(settings, 'appSendKeptBy')
          .mockResolvedValue('other_chat_kind');
        jest
          .spyOn(automations, 'savedSecretsKeepInApp')
          .mockResolvedValue('secrets_present');
        await inToolsOffChat(
          async ({ tab }) => {
            const chat = await tab(REPO, NEW_CHAT);
            jest.spyOn(workspaces, 'isCoworkWorkspace').mockReturnValue(true);
            await expect(
              daemonPick(chat, {
                providerType: 'claude',
                model: 'claude-opus-5-6',
                automationDispatch,
              }),
            ).resolves.toBe('secrets');
          },
          { deferredToolsAllowed: true },
        );
      });
    });

    const SCHEDULE_BOT = `bot_${'0'.repeat(26)}` as const;
    it.each([
      ['a Bot', [SCHEDULE_BOT], false, [SCHEDULE_BOT]],
      ['nobody, though no author says so', [], false, undefined],
      ['nobody, as its author says', [], true, []],
      ['nobody it can name', undefined, false, undefined],
    ] as const)(
      'an automation with %s behind it is told to core-daemon that way in Cowork',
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
      type Hides = boolean | 'unanswered' | 'not on Copilot';
      const sendWhileSecretSaved = async (
        agent: keyof typeof MODELS,
        botModeOrigins: readonly (typeof BOT)[] | undefined,
        hides: Hides,
        saved: Partial<AgentSecrets.ChatSecretPresence>,
      ): Promise<{ inCoreDaemon: unknown[]; inApp: string[] }> => {
        sendRevision = CORE_CHAT_MESSAGE_SEND_PROJECT_STARTERS_REVISION;
        hidesCopilotSecrets = hides !== 'not on Copilot';
        jest
          .spyOn(AgentSecrets, 'readChatSecretPresence')
          .mockResolvedValue({ ...NO_SECRETS, ...saved });
        const guardFeed = await import('../../agent-secrets/daemon-guard-feed');
        jest
          .spyOn(guardFeed, 'daemonHidesSavedSecrets')
          .mockImplementation(() =>
            hides === 'unanswered'
              ? Promise.reject(new Error('No answer.'))
              : Promise.resolve(hides !== false),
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
          },
        );
        expect(saves).toHaveLength(launches.length);
        return { inCoreDaemon: launches.map((each) => each.messageId), inApp };
      };

      it.each(['claude', 'copilot'] as const)(
        'never leaves the app on %s while nobody can tell whether one is saved',
        async (agent) => {
          hidesCopilotSecrets = true;
          jest
            .spyOn(AgentSecrets, 'readChatSecretPresence')
            .mockResolvedValue({ ...NO_SECRETS, allChats: 'unknown' });
          const guardFeed =
            await import('../../agent-secrets/daemon-guard-feed');
          jest
            .spyOn(guardFeed, 'daemonHidesSavedSecrets')
            .mockResolvedValue(true);
          const chat = {
            providerType: agent,
            executionHarness: agent,
            model: MODELS[agent],
          };
          await inToolsOffChat(
            async ({ tab }) => {
              await expect(
                daemonPick(await tab(REPO, NEW_CHAT), chat),
              ).resolves.toBe('secrets');
            },
            { ...chat, deferredToolsAllowed: true },
          );
        },
      );

      it.each<
        [keyof typeof MODELS, string, readonly (typeof BOT)[] | undefined]
      >([
        ...AGENTS.map(
          (agent): [keyof typeof MODELS, string, readonly (typeof BOT)[]] => [
            agent,
            'a Bot',
            [BOT],
          ],
        ),
        ['claude', 'nobody it can name', undefined],
        ['claude', 'no Bot', []],
      ])(
        'runs in core-daemon on %s, which hides the secret, with %s behind it',
        async (agent, _who, botModeOrigins) => {
          await expect(
            sendWhileSecretSaved(agent, botModeOrigins, true, {
              allChats: 'present',
            }),
          ).resolves.toEqual({ inCoreDaemon: ['m-1'], inApp: [] });
        },
      );

      it.each<
        [
          string,
          keyof typeof MODELS,
          readonly (typeof BOT)[] | undefined,
          Hides,
          AgentSecrets.SecretPresence,
        ]
      >([
        [
          'core-daemon does not hide the secret',
          'claude',
          [BOT],
          false,
          'present',
        ],
        [
          'core-daemon cannot say if it hides it',
          'claude',
          [BOT],
          'unanswered',
          'present',
        ],
        [
          'nobody can tell whether one is saved',
          'claude',
          undefined,
          true,
          'unknown',
        ],
        [
          'core-daemon does not hide it on Copilot',
          'copilot',
          [],
          false,
          'present',
        ],
        [
          'core-daemon is too old to hide it on Copilot',
          'copilot',
          [],
          'not on Copilot',
          'present',
        ],
        [
          'nobody can tell whether one is saved for Copilot',
          'copilot',
          [],
          true,
          'unknown',
        ],
      ])(
        'stays in the app when %s',
        async (_why, agent, botModeOrigins, hides, allChats) => {
          await expect(
            sendWhileSecretSaved(agent, botModeOrigins, hides, { allChats }),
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

    const LEFT_IN_MAIN: [string, () => void, Partial<PersistedChatTab>?][] = [
      [
        'it is paid for with an own key',
        (): void => {
          jest
            .spyOn(DaemonOwner, 'unservedTurnBilling')
            .mockResolvedValue('own_key');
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
        'background work runs in its reusable session',
        (): void => {
          jest
            .spyOn(AgentSession, 'chatHasNativeBackgroundWork')
            .mockReturnValue(true);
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
        'it has plugins while its tools are off',
        (): void => undefined,
        { pluginSelections: only('collection'), deferredToolsAllowed: false },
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
        'core-daemon is too old for these turns',
        (): void => {
          revision = CORE_CHAT_TURN_LAUNCH_AGENT_TURN_REVISION - 1;
        },
      ],
      [
        'the default plugins apply to it while its tools are off',
        (): void => {
          jest
            .spyOn(GlobalPluginOverlay, 'resolveEffectiveChatPluginSelections')
            .mockResolvedValue(only('collection'));
        },
        { deferredToolsAllowed: false },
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
        'no trusted connection takes it',
        (): void => {
          serveAgentSends(undefined);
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
      LEFT_IN_MAIN.flatMap(([why, arrange, fields]) =>
        (fields?.deferredToolsAllowed === undefined
          ? [true, false]
          : [fields.deferredToolsAllowed]
        ).map((tools) => ({ why, arrange, fields, tools })),
      ),
    )(
      'runs it in main, whole and once, while $why (tools on: $tools)',
      ({ arrange, fields, tools }) =>
        runsInMain(arrange, { ...fields, deferredToolsAllowed: tools }),
    );

    it.each([
      [true, false],
      [true, true],
      [false, true],
    ])(
      'runs a message once in core-daemon, with its sender and with the Plan mode (%s) and tools (%s) of its chat',
      async (planMode, deferredToolsAllowed) => {
        const worker = completingWorker();
        realStarts = true;
        await inToolsOffChat(
          async ({ tab }) => {
            for (const commandId of ['send-1', 'send-1'])
              await expect(send(commandId, message())).resolves.toMatchObject({
                outcome: 'applied',
                messageId: 'm-1',
              });
            expect(main().requests).toEqual([]);
            expect(saves).toHaveLength(1);
            expect((await tab(REPO, NEW_CHAT))?.messages).toMatchObject([
              {
                id: 'm-1',
                userMessageSource: 'agent',
                agentSent: { sender: AGENT },
              },
            ]);
            expect(worker.bindTurn).toHaveBeenCalledTimes(1);
            const turn = worker.bindTurn.mock.calls[0]?.[0];
            expect(turn).toMatchObject({
              turnId: 'm-1',
              launch: {
                mode: { planMode },
                capabilities: { deferredToolsAllowed },
              },
            });
            expect(turn?.launch?.prompt.blocks).toEqual(
              expect.arrayContaining([
                { type: 'text', text: 'From the sender' },
                { type: 'text', text: 'Message m-1' },
              ]),
            );
          },
          { planMode, deferredToolsAllowed },
          worker,
        );
      },
    );

    const THIS_WINDOW = 1;
    const COMPUTER = 7;
    const ONE_WINDOW = 8;
    const runningWorker = (): {
      bindTurn: jest.MockedFunction<DaemonTurnWorker['bindTurn']>;
      revoked: jest.Mock;
      finish: (turnId: string) => void;
    } => {
      const revoked = jest.fn();
      const ends = new Map<string, () => void>();
      return {
        revoked,
        finish: (turnId) => ends.get(turnId)?.(),
        bindTurn: jest.fn(
          (...[run]: Parameters<DaemonTurnWorker['bindTurn']>) => {
            let end = (): void => undefined;
            const result = new Promise<{
              turnRunId: string;
              status: 'cancelled' | 'completed';
              eventCount: number;
            }>((resolve) => {
              const endAs = (status: 'cancelled' | 'completed'): void =>
                resolve({ turnRunId: run.turnRunId, status, eventCount: 1 });
              end = (): void => endAs('cancelled');
              ends.set(run.turnId, () => endAs('completed'));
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
          resolveCaller: ({ sender }: { sender: { id: number } }) =>
            sender.id === THIS_WINDOW
              ? WINDOW
              : {
                  ...PHONE,
                  clientInstanceId: `remote-bridge:${String(sender.id)}`,
                },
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

    describe('while another turn runs there', () => {
      const BUSY =
        'This chat is busy with another turn. Send the message again when its turn ends.';
      const TASK = {
        scope: { workspaceId: REPO.projectId, worktreeId: REPO.worktreeId },
      };
      type Busy = DaemonChats & {
        readonly worker: ReturnType<typeof runningWorker>;
      };
      const rows = async (): Promise<
        readonly { entryId: string; userMessageId: string }[]
      > => {
        const { runtimeByChatId } = CoreChatSnapshotGetResultSchema.parse(
          await main().chats.daemon('core.chat.snapshot.get', {
            ...TASK,
            chatId: NEW_CHAT,
          }),
        );
        return (runtimeByChatId[NEW_CHAT]?.queuedInputs ?? []).map(
          ({ queueId, inputId }) => ({
            entryId: queueId,
            userMessageId: inputId,
          }),
        );
      };
      const readsReceipts = (): void => {
        jest
          .spyOn(DesktopRuntime, 'getActiveDesktopRuntimeIfAccepting')
          .mockReturnValue(main().chats.runtime);
      };
      const ran = async (
        { worker }: Pick<Busy, 'worker'>,
        ...turns: string[]
      ): Promise<void> => {
        for (
          let waits = 0;
          worker.bindTurn.mock.calls.length < turns.length && waits < 250;
          waits += 1
        )
          await new Promise((resolve) => setTimeout(resolve, 20));
        expect(
          worker.bindTurn.mock.calls.map(([{ turnId }]) => turnId),
        ).toEqual(turns);
      };
      const inBusyChat = (
        run: (chats: Busy) => Promise<void>,
        fields: ChatTabMetadataPatch = {},
      ): Promise<void> => {
        const worker = runningWorker();
        realStarts = true;
        return inToolsOffChat(
          async (chats) => {
            await expect(send('send-0', message('m-0'))).resolves.toMatchObject(
              { outcome: 'applied' },
            );
            launches.length = 0;
            sentParams.length = 0;
            main().requests.length = 0;
            await run({ ...chats, worker });
            expect(main().requests).toEqual([]);
          },
          fields,
          worker,
        );
      };
      const isQueued = (
        onAgentSendAccepted: jest.Mock,
        queuedMessageId: string | undefined,
      ): void => {
        expect(queuedMessageId).toEqual(expect.any(String));
        expect(onAgentSendAccepted.mock.calls).toEqual([
          [
            expect.objectContaining({
              acceptedInputId: 'm-1',
              disposition: 'queued',
              queuedMessageId,
            }),
          ],
        ]);
      };

      beforeEach(() => {
        revision = CORE_CHAT_TURN_LAUNCH_AGENT_QUEUE_REVISION;
        jest.spyOn(health, 'observe').mockReturnValue(undefined);
        jest.spyOn(health, 'noteFallback').mockReturnValue(undefined);
      });

      it('is queued with its id, waits through a restart of the app, and runs once in its turn', async () => {
        await inBusyChat(async (chats) => {
          const onAgentSendAccepted = jest.fn();
          const ends = jest.spyOn(UnstartedSend, 'endUnstartedSend');
          await expect(
            send('send-1', message(), { onAgentSendAccepted }),
          ).resolves.toMatchObject({ outcome: 'applied', messageId: 'm-1' });
          const [row] = await rows();
          isQueued(onAgentSendAccepted, row?.entryId);
          expect(launches).toEqual([]);
          expect(await notes()).toEqual([]);
          expect(await messages()).toEqual(['m-0']);

          await forgetSends();
          resetUnconfirmedAgentSendsForTests();
          await settleLeftAgentSends();
          const again = jest.fn();
          await send('send-1', message(), { onAgentSendAccepted: again });
          isQueued(again, row?.entryId);
          expect(await rows()).toEqual([row]);
          expect(ends).not.toHaveBeenCalled();

          chats.worker.finish('m-0');
          await ran(chats, 'm-0', 'm-1');
          expect((await chats.tab(REPO, NEW_CHAT))?.messages).toMatchObject([
            { id: 'm-0' },
            { id: 'm-1', agentSent: { sender: AGENT } },
          ]);
          expect(await rows()).toEqual([]);
        });
      });

      it('is queued in a project chat in plan mode, and runs once in its turn, still in plan mode', async () => {
        await inBusyChat(
          async (chats) => {
            const onAgentSendAccepted = jest.fn();
            await expect(
              send('send-1', message(), { onAgentSendAccepted }),
            ).resolves.toMatchObject({ outcome: 'applied', messageId: 'm-1' });
            isQueued(onAgentSendAccepted, (await rows())[0]?.entryId);
            expect(sentParams).toMatchObject([
              { launchIntent: { mode: { planMode: null } } },
            ]);
            chats.worker.finish('m-0');
            await ran(chats, 'm-0', 'm-1');
            expect(chats.worker.bindTurn.mock.calls[1]?.[0]).toMatchObject({
              launch: { mode: { planMode: true } },
            });
            expect(await rows()).toEqual([]);
          },
          { planMode: true },
        );
      });

      it('runs in its turn after its sender archived its own chat, checked against the approvals saved with that chat', async () => {
        await inBusyChat(async (chats) => {
          const from = {
            ...AGENT,
            projectId: REPO.projectId,
            taskId: REPO.worktreeId,
          };
          const denied: ApprovalRule = {
            id: 'deny-push',
            behavior: 'deny',
            target: { kind: 'command', pattern: 'git push' },
            createdAt: '2026-12-20T00:00:00.000Z',
            origin: 'prompt',
          };
          await chats.seed(REPO, {
            id: from.chatId,
            approvalMode: 'full-access',
            sessionApprovalRules: [denied],
          });
          const onAgentSendAccepted = jest.fn();
          await expect(
            send(
              'send-1',
              message('m-1', {
                agentSent: {
                  sender: from,
                  chatTitle: 'Sender chat',
                  projectLabel: 'Sender project',
                },
                agentSenderProvenance: {
                  version: 1,
                  capturedAt: '2026-12-22T09:00:00.000Z',
                  acceptedInputId: 'm-1',
                  botModeOrigins: [],
                  sender: from,
                  owner: { kind: 'personal' },
                },
              }),
              { onAgentSendAccepted },
            ),
          ).resolves.toMatchObject({ outcome: 'applied', messageId: 'm-1' });
          isQueued(onAgentSendAccepted, (await rows())[0]?.entryId);

          await expect(
            chats.daemon('core.chat.archive', {
              ...REPO,
              commandId: 'archive-sender',
              action: { type: 'chat.archive_tab', tabId: from.chatId },
              _meta: { idempotencyKey: 'archive-sender' },
            }),
          ).resolves.toMatchObject({ outcome: 'applied' });
          expect(await chats.state(REPO)).toMatchObject({
            ids: [NEW_CHAT],
            archived: [from.chatId],
          });

          settingsRevision = CORE_CHAT_HOSTED_TURN_ARCHIVED_REVISION;
          const checkedAgainst: unknown[] = [];
          jest
            .spyOn(SenderContext, 'revalidateAgentSenderRequest')
            .mockImplementation(async ({ agentSenderProvenance: saved }) => {
              if (saved?.sender.kind !== 'project')
                throw new Error('Expected the project chat that sent it');
              const { projectId, taskId, chatId } = saved.sender;
              checkedAgainst.push(
                await readDaemonSenderApprovals({
                  projectId,
                  worktreeId: taskId,
                  chatId,
                }),
              );
            });
          chats.worker.finish('m-0');
          await ran(chats, 'm-0', 'm-1');
          expect(checkedAgainst[0]).toMatchObject({
            approvalMode: 'full-access',
            sessionApprovalRules: [{ id: denied.id, behavior: 'deny' }],
          });
          expect(await rows()).toEqual([]);
        });
      });

      const STARTED_CHAT = {
        agentSendSetup: { version: 1, startedChat: true },
      } as const;

      it.each([
        ['launch', CORE_CHAT_TURN_LAUNCH_AGENT_QUEUE_REVISION - 1, 'it', {}],
        [
          'send',
          CORE_CHAT_MESSAGE_SEND_QUEUED_SETUP_REVISION - 1,
          'the first message of a new task',
          STARTED_CHAT,
        ],
      ] as const)(
        'is refused as busy by core-daemon at %s revision %i, which is never asked to queue %s',
        async (operation, older, _what, sentWith) => {
          await inBusyChat(async () => {
            if (operation === 'launch') revision = older;
            else sendRevision = older;
            await expect(
              send('send-1', message('m-1', sentWith)),
            ).resolves.toMatchObject({
              outcome: 'rejected',
              reason: BUSY,
            });
            expect(sentParams).toHaveLength(1);
            expect(sentParams[0]).not.toHaveProperty('mayQueueAgentSend');
            expect(await rows()).toEqual([]);
            expect(await messages()).toEqual(['m-0']);
            expect(await notes()).toEqual([]);
          });
        },
      );

      it('is queued as the first message of a new task, and its sender is checked again with its new task', async () => {
        await inBusyChat(async (chats) => {
          sendRevision = CORE_CHAT_MESSAGE_SEND_QUEUED_SETUP_REVISION;
          const onAgentSendAccepted = jest.fn();
          await expect(
            send('send-1', message('m-1', STARTED_CHAT), {
              onAgentSendAccepted,
            }),
          ).resolves.toMatchObject({ outcome: 'applied' });
          const saved = await rows();
          isQueued(onAgentSendAccepted, saved[0]?.entryId);
          await forgetSends();
          const again = jest.fn();
          await send('send-1', message(), { onAgentSendAccepted: again });
          isQueued(again, saved[0]?.entryId);
          expect(await rows()).toEqual(saved);
          jest
            .spyOn(SenderContext, 'revalidateAgentSenderRequest')
            .mockImplementation((request) =>
              request.agentSendSetup?.startedChat
                ? Promise.resolve()
                : Promise.reject(
                    new SenderContext.AgentSenderContextError(
                      'authorization_conflict',
                      'The new task is outside the folder of its sender.',
                    ),
                  ),
            );
          chats.worker.finish('m-0');
          await ran(chats, 'm-0', 'm-1');
          expect(await rows()).toEqual([]);
        });
      });

      const LIMITS = CORE_CHAT_MESSAGE_SEND_QUEUED_SETUP_REVISION;
      const TOO_OLD = CORE_CHAT_MESSAGE_SEND_PROJECT_STARTERS_REVISION - 1;
      const BOTS: BotModeOrigins = ['bot_01k0000000000000000000000a'];
      it.each<
        [
          string,
          BotModeOrigins | undefined,
          number,
          AgentSecrets.SecretPresence,
          boolean,
          boolean,
        ]
      >([
        [
          'a Bot limits, once core-daemon can',
          BOTS,
          LIMITS,
          'absent',
          false,
          true,
        ],
        [
          'nobody recorded, once core-daemon can limit it',
          undefined,
          LIMITS,
          'absent',
          false,
          true,
        ],
        [
          'a Bot limits, which core-daemon cannot yet',
          BOTS,
          TOO_OLD,
          'absent',
          false,
          false,
        ],
        [
          'nobody recorded, which core-daemon cannot limit yet',
          undefined,
          TOO_OLD,
          'absent',
          false,
          false,
        ],
        [
          'a Bot limits, from whom core-daemon hides the saved secret',
          BOTS,
          LIMITS,
          'present',
          true,
          true,
        ],
        [
          'a Bot limits, from whom core-daemon does not hide the saved secret',
          BOTS,
          LIMITS,
          'present',
          false,
          false,
        ],
        [
          'a Bot limits, while nobody can tell whether a secret is saved',
          BOTS,
          LIMITS,
          'unknown',
          true,
          false,
        ],
      ])(
        'is queued only where its sender stays limited and saved secrets stay hidden: from a sender %s',
        async (_who, botModeOrigins, serves, secret, hides, queued) => {
          const guardFeed =
            await import('../../agent-secrets/daemon-guard-feed');
          await inBusyChat(
            async () => {
              sendRevision = serves;
              jest
                .spyOn(AgentSecrets, 'readChatSecretPresence')
                .mockResolvedValue({ ...NO_SECRETS, allChats: secret });
              jest
                .spyOn(guardFeed, 'daemonHidesSavedSecrets')
                .mockResolvedValue(hides);
              const limited = message();
              const { agentSenderProvenance: provenance } = limited;
              if (!provenance) throw new Error('Expected its sender');
              const { botModeOrigins: _none, ...sender } = provenance;
              void _none;
              const onAgentSendAccepted = jest.fn();
              await expect(
                send(
                  'send-1',
                  {
                    ...limited,
                    agentSenderProvenance: {
                      ...sender,
                      ...(botModeOrigins && { botModeOrigins }),
                    },
                  },
                  { onAgentSendAccepted },
                ),
              ).resolves.toMatchObject(
                queued
                  ? { outcome: 'applied' }
                  : { outcome: 'rejected', reason: BUSY },
              );
              const saved = await rows();
              expect(saved).toHaveLength(queued ? 1 : 0);
              if (queued) isQueued(onAgentSendAccepted, saved[0]?.entryId);
              else {
                expect(onAgentSendAccepted).not.toHaveBeenCalled();
                expect(sentParams).toEqual([]);
                main().requests.length = 0;
              }
              expect(launches).toEqual([]);
              expect(await messages()).toEqual(['m-0']);
            },
            {
              providerType: 'claude',
              executionHarness: 'claude',
              model: 'claude-opus-4-8',
              deferredToolsAllowed: true,
            },
          );
        },
      );

      const SOON = 100;
      const PAST_THE_LIMIT = 60_000;
      it('is refused as busy while 16 others wait, and nothing of it is saved', async () => {
        await inBusyChat(async () => {
          const waiting = Array.from({ length: 16 }, (_, at) => `w-${at}`);
          for (const id of waiting)
            await expect(
              send(`send-${id}`, message(id)),
            ).resolves.toMatchObject({ outcome: 'applied' });
          await expect(send('send-1', message())).resolves.toMatchObject({
            outcome: 'rejected',
            reason: BUSY,
          });
          expect(
            (await rows()).map(({ userMessageId }) => userMessageId),
          ).toEqual(waiting);
        });
      }, 60_000);

      it.each([
        ['is too busy to take it at first', false, SOON],
        ['takes it, loses the answer and stays too busy', true, PAST_THE_LIMIT],
      ])(
        'is queued once under one message ID, and runs once, when core-daemon %s',
        async (_how, losesAnswer, delayMs) => {
          await inBusyChat(async (chats) => {
            readsReceipts();
            if (losesAnswer) {
              main().losesSends = 1;
              main().onLost = (): void => {
                overloads = [delayMs];
              };
            } else overloads = [delayMs];
            const onAgentSendAccepted = jest.fn();
            await expect(
              send('send-1', message(), { onAgentSendAccepted }),
            ).resolves.toMatchObject({ messageId: 'm-1' });
            const saved = await rows();
            expect(saved).toMatchObject([{ userMessageId: 'm-1' }]);
            isQueued(onAgentSendAccepted, saved[0]?.entryId);
            expect(
              sentParams.filter(
                ({ commandId, messageId }) =>
                  commandId !== 'send-1' || messageId !== 'm-1',
              ),
            ).toEqual([]);
            expect(launches).toEqual([]);
            expect(await notes()).toEqual([]);
            chats.worker.finish('m-0');
            await ran(chats, 'm-0', 'm-1');
          });
        },
      );

      it.each([
        [
          'named by its one row after a restart of the app',
          { refusedRead: false, queued: true },
        ],
        [
          'refused as busy after a restart of the app when the look-up is refused too',
          { refusedRead: true, queued: false },
        ],
      ])(
        'when it is sent again while core-daemon is too busy to take it, is %s',
        async (_answer, { refusedRead, queued }) => {
          await inBusyChat(async ({ runtime }) => {
            readsReceipts();
            await send('send-1', message());
            const saved = await rows();
            await forgetSends();
            resetUnconfirmedAgentSendsForTests();
            resetMaybeSavedSendsForTests();
            overloads = [PAST_THE_LIMIT, PAST_THE_LIMIT];
            if (refusedRead)
              onOverloaded = (): void =>
                void jest
                  .spyOn(runtime, 'query')
                  .mockRejectedValueOnce(overloaded(SOON));
            const again = jest.fn();
            await expect(
              send('send-1', message(), { onAgentSendAccepted: again }),
            ).resolves.toMatchObject(
              queued
                ? { messageId: 'm-1' }
                : { outcome: 'rejected', reason: SERVICE_BUSY_SEND_MESSAGE },
            );
            if (queued) isQueued(again, saved[0]?.entryId);
            else expect(again).not.toHaveBeenCalled();
            expect(saved).toHaveLength(1);
            expect(await rows()).toEqual(saved);
          });
        },
      );

      it('could not be confirmed while both answers are lost and nobody can read the chat', async () => {
        await inBusyChat(async ({ runtime }) => {
          readsReceipts();
          const reads = jest.spyOn(runtime, 'query');
          main().losesSends = 2;
          main().onLost = (): void => {
            reads.mockReset().mockRejectedValue(lost());
          };
          const onAgentSendAccepted = jest.fn();
          await expect(
            send('send-1', message(), { onAgentSendAccepted }),
          ).rejects.toBeInstanceOf(AgentTurnUnconfirmedError);
          expect(reads).toHaveBeenCalled();
          expect(onAgentSendAccepted).not.toHaveBeenCalled();
        });
      });

      it('is ended and reported as not started when its start is parked, but its save never said that it is queued', async () => {
        onLaunch = (): object => ({
          disposition: 'parked',
          queueEntryId: 'row-1',
          blockingTurnId: 'turn-0',
          queueRevision: 1,
        });
        await inToolsOffChat(async () => {
          const onAgentSendAccepted = jest.fn();
          const reason: unknown = expect.stringContaining('did not start');
          await expect(
            send('send-1', message(), { onAgentSendAccepted }),
          ).resolves.toMatchObject({ outcome: 'rejected', reason });
          expect(launches).toMatchObject([{ messageId: 'm-1' }]);
          expect(onAgentSendAccepted).not.toHaveBeenCalled();
          expect(await rows()).toEqual([]);
        });
      });

      it.each<[string, string, number, boolean, boolean]>([
        [
          'is queued and still runs after a Stop on the chat',
          'any turn',
          0,
          false,
          true,
        ],
        [
          'is queued and still runs after a Stop on the chat between its two tries',
          'any turn',
          1,
          false,
          true,
        ],
        ['is withdrawn by a Stop on it', 'm-1', 0, false, false],
        [
          'stays queued when a Stop on it cannot reach core-daemon',
          'm-1',
          0,
          true,
          true,
        ],
      ])(
        '%s while it is being saved',
        async (_what, stopped, losses, unreachable, stays) => {
          await inBusyChat(async (chats) => {
            readsReceipts();
            const stop = stopFromDevice();
            let pressed: Promise<unknown> | undefined;
            const press = (): void => {
              pressed ??= stop(
                THIS_WINDOW,
                stopped === 'm-1' ? stopped : undefined,
              );
              losesCancels = unreachable;
            };
            main().losesSends = losses;
            if (losses > 0) main().onLost = press;
            else onSaved = press;
            const onAgentSendAccepted = jest.fn();
            const sent = await send('send-1', message(), {
              onAgentSendAccepted,
            });
            await expect(pressed).resolves.toEqual(
              stopped === 'm-1' ? { outcome: 'turn_not_active' } : {},
            );
            expect([...lostCancels]).toEqual(unreachable ? ['m-1'] : []);
            expect(launches).toEqual([]);
            if (!stays) {
              expect(sent).toMatchObject({
                outcome: 'rejected',
                reason: 'Message withdrawn.',
              });
              expect(onAgentSendAccepted).not.toHaveBeenCalled();
              expect(sentParams).toHaveLength(1);
              expect(await rows()).toEqual([]);
              expect(await messages()).toEqual(['m-0']);
              expect(chats.worker.revoked).not.toHaveBeenCalled();
              return;
            }
            const calls: readonly (readonly unknown[])[] =
              onAgentSendAccepted.mock.calls;
            const accepted = calls[0]?.[0];
            const id: unknown = Reflect.get(
              Object(accepted),
              'queuedMessageId',
            );
            isQueued(
              onAgentSendAccepted,
              typeof id === 'string' ? id : undefined,
            );
            if (unreachable)
              expect(await rows()).toEqual([
                { entryId: id, userMessageId: 'm-1' },
              ]);
            else await ran(chats, 'm-0', 'm-1');
          });
        },
      );

      it.each([
        [
          'ends unsent, with the reason in the chat, once its sender is refused',
          new SenderContext.AgentSenderContextError(
            'not_found',
            'The sender chat is not available.',
          ),
          false,
        ],
        [
          'keeps waiting while its sender cannot be checked',
          new SenderContext.AgentSenderContextError(
            'owner_context_unavailable',
            'The sender project owner could not be verified.',
          ),
          true,
        ],
      ])('%s', async (_what, error, waits) => {
        await inBusyChat(async (chats) => {
          await expect(send('send-1', message())).resolves.toMatchObject({
            outcome: 'applied',
          });
          const saved = await rows();
          const checks = jest
            .spyOn(SenderContext, 'revalidateAgentSenderRequest')
            .mockRejectedValue(error);
          checks.mockClear();
          jest
            .spyOn(ProjectOwner, 'isMissingProjectTarget')
            .mockResolvedValue(false);
          chats.worker.finish('m-0');
          for (
            let tries = 0;
            (checks.mock.calls.length === 0 ||
              (!waits && (await rows()).length > 0)) &&
            tries < 250;
            tries += 1
          )
            await new Promise((resolve) => setTimeout(resolve, 20));
          expect(checks.mock.calls[0]?.[0]).toMatchObject({
            ...REPO,
            chatId: NEW_CHAT,
            userMessageId: 'm-1',
            agentSenderProvenance: { sender: AGENT },
          });
          expect(await rows()).toEqual(waits ? saved : []);
          await ran(chats, 'm-0');
          const shown = JSON.stringify(await chats.tab(REPO, NEW_CHAT));
          expect(shown.includes(error.message)).toBe(!waits);
        });
      });

      it.each([
        ['that queues it', 'queue' as const, ''],
        ['that steers it', 'steer' as const, 'missing_capability'],
      ])(
        'succeeds as queued for a workflow step %s, and keeps its place',
        async (_how, mode, reason) => {
          await inBusyChat(async (chats) => {
            await standInForTheTask(chats);
            await send('send-0a', message('m-0a'));
            const parsed = parseSendAgentMessageInputs({
              project_id: REPO.projectId,
              task_id: REPO.worktreeId,
              chat_id: NEW_CHAT,
              text: 'Check the build.',
              mode,
            });
            if (!parsed.ok) throw new Error(parsed.message);
            const {
              text,
              pluginCollectionId: _plugins,
              ...rest
            } = parsed.value;
            void _plugins;
            if (text.kind !== 'inline')
              throw new Error('Expected its own text');
            const { runSendAgentMessageHostAction } =
              await import('../../pipelines/host-send-agent-message');
            const discovery =
              await import('../../project-discovery/runtime-state');
            jest
              .spyOn(discovery, 'isMessageQueued')
              .mockImplementation(async (_project, _task, _chat, id) =>
                (await rows()).some(({ entryId }) => entryId === id),
              );
            const result = await runSendAgentMessageHostAction(
              { ...rest, text: text.text },
              {
                executionId: 'execution-1',
                pipelineId: 'flow',
                pipelineName: 'Nightly triage',
                jobId: 'job',
                stepId: 'step',
                attempt: 0,
                iteration: 0,
                idempotencyKey: 'execution-1-send',
                executionContext: 'personal',
                initiator: { kind: 'user' },
                botModeOrigins: [],
              },
              { assertTargetOwner: () => Promise.resolve() },
              new AbortController().signal,
              {
                deadlineAt: Date.now() + 60_000,
                artifactsDir: join(chats.dataRoot, 'artifacts', 'execution-1'),
                registerTimeoutFinalizer: () => undefined,
              },
            );
            const [first, second] = await rows();
            expect(first?.userMessageId).toBe('m-0a');
            expect(result).toMatchObject({
              status: 'success',
              outputs: {
                state: 'queued',
                message_id: second?.userMessageId,
                queued_message_id: second?.entryId,
                steer_unavailable_reason: reason,
              },
            });
          });
        },
      );
    });

    describe("a paired device's Stop after the save and before the start", () => {
      it.each([
        [
          'before the start',
          'a paired computer that names it',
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
          const worker = completingWorker();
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
    });

    describe('where the start is asked for anyway', () => {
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
              expect(worker.revoked.mock.calls).toEqual(started ? [[ID]] : []);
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
              expect(worker.revoked.mock.calls).toEqual(started ? [[ID]] : []);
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
              expect(worker.revoked.mock.calls).toEqual(started ? [[ID]] : []);
              expect(await messages()).toEqual([ID]);
            },
            {},
            worker,
            true,
          );
        },
      );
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
  });

  describe('sent by an automation', () => {
    const SCHEDULE = 'schedule-1';
    const STEP = {
      kind: 'pipeline',
      executionId: 'execution-1',
      pipelineId: 'pipeline-1',
      stepId: 'send',
      automationId: SCHEDULE,
    } as const;
    const TIMER: unknown = expect.stringMatching(/:timer$/u);
    type Dispatch = NonNullable<SendCommand['automationDispatch']>;
    const sentByAutomation = (
      sender = STEP,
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
    const pausesMs = [...AutomationTurns.AUTOMATION_CHAT_WAIT.pausesMs];
    beforeEach(() => {
      AutomationTurns.AUTOMATION_CHAT_WAIT.pausesMs = [5];
    });
    afterEach(() => {
      AutomationTurns.AUTOMATION_CHAT_WAIT.pausesMs = pausesMs;
    });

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
            jest
              .spyOn(TurnOutcome.electronDaemonTurnReads, 'holdsMessage')
              .mockResolvedValue(false);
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

    it.each([
      ['takes', undefined, 'success', {}],
      ['refuses', REFUSED, 'failure', { state: 'not_sent' }],
      ['leaves without an answer', LOST, 'failure', { state: 'unconfirmed' }],
    ] as const)(
      "a person's scheduled message that core-daemon %s is reported as such, and the app does not send it",
      async (_how, fails, status, outputs) => {
        await inNewChat(
          async (chats) => {
            await standInForTheTask(chats);
            const { sent, asked } = await sentAsSchedule(
              chats,
              'by_person',
              fails,
            );
            expect(sent).toMatchObject({ status, outputs });
            expect(asked).toMatchObject([
              {
                chatId: NEW_CHAT,
                text: 'Check the build.',
                initiationSource: 'automation',
                nativeAutomationScheduleId: SCHEDULE,
                botModeOrigins: [],
              },
            ]);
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
      },
    );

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
          expect((await messages())?.length).toBe(2);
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
        await keepScheduleOfPerson();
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
            [
              string,
              string,
              (chats: DaemonChats) => Promise<unknown>,
              object,
              { readonly scopedCaller?: true }?,
            ]
          >([
            [
              "a paired browser's message known only by its saved mark",
              'm-typed',
              (chats): Promise<void> => typeInChat(chats),
              {},
              { scopedCaller: true },
            ],
            [
              "another agent's message",
              'm-1',
              (): Promise<unknown> => send('send-1', message()),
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
            async (...[, messageId, arrive, marks, laterMarks]) => {
              await inRuledChat(async (chats) => {
                await arrive(chats);
                if (messageId === 'm-1') await cutOff(chats, messageId);
                const request = await pressResume(chats, 'resume-1', messageId);
                if (laterMarks) await typeInChat(chats, laterMarks);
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
        await keepScheduleOfPerson();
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
