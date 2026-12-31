import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import type * as ChatStore from '../../../renderer/src/stores/chatStore';
import { JSDOM } from 'jsdom';
import { buildHandoffSummaryInput } from '@canopy/agent-transcript';
import { toPlanRecord, toTrackedPlan } from '@canopy/core-runtime/plans';
import { REMOTE_CHAT_SETTINGS_FIELDS } from '@canopy/desktop-shared/node/agent-host-route/remote-chat-settings';
import {
  CODEX_MODELS,
  IPC_CHANNELS,
  getModelDisplayName,
  initCodexModels,
  type ChatCommand,
  type ChatCommandExecutionOptions,
  type ChatCommandRequest,
  type ChatCommandResult,
  type ChatSendMessageRequest,
  type ChatTabSettingsPatch,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_HOSTED_TURN_SETTING_FIELDS,
  CORE_CHAT_TURN_LAUNCH_ACTIVE_PLAN_REVISION,
  CORE_CHAT_TURN_LAUNCH_STAGED_FILES_REVISION,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { isOneWindowModesPatch } from '@canopy/protocol/remote-control/channels';
import * as botGate from '../../bots/gate';
import * as turnRuns from '../../agent-runs/turn-runs';
import * as guardFeed from '../../agent-secrets/daemon-guard-feed';
import * as creditsRouting from '../../agents/ai-credits-routing';
import * as userCredentials from '../../agents/user-supplied-credential';
import * as chatStateIpc from '../../ipc/chat-state';
import * as ipcRegister from '../../ipc/register';
import { updateTrackedPlanForIpc } from '../../ipc/plans';
import * as chatTabsReader from '../../lib/chat-tabs-reader';
import * as planPersistence from '../../lib/plan-persistence';
import * as approvals from '../../lib/chat-turn-approval-authority';
import { routeChatHandoffSummaryToDaemon } from '../../lib/daemon-chat-handoff-summary-route';
import * as planFile from '../../lib/plan-system-instructions';
import { UNRUN_MESSAGE } from '../../lib/unrun-message-refusal';
import * as worktreeResolution from '../../lib/resolve-worktree';
import * as workspaceRegistry from '../../lib/workspace-registry';
import * as daemonPipelineOwner from '../../pipelines/daemon-pipeline-owner';
import * as bridgeWindow from '../../remote-control/host/bridge-window';
import { dispatchHostedChatCommandOnDesktop } from '../../remote-control/host/hosted-chat-desktop';
import * as remoteChatCreate from '../../remote-control/host/remote-chat-create';
import * as chatService from '../../services/chat-service';
import {
  daemonPairedMessage,
  daemonPlanSend,
  pairedMessageRoutedToDaemon,
  planOnDaemon,
} from '../../services/plan-daemon-send';
import * as planHostedSend from '../../services/plan-hosted-send';
import {
  createChatCommandDispatchOptions,
  dispatchTrustedChatCommand,
} from '../core-chat-command-adapter';
import { DAEMON_CHAT_LIFECYCLE_ROUTED_PATCH_FIELDS } from '../daemon-chat-lifecycle-route';
import { isDaemonRoutableChatWriteCaller } from '../daemon-routable-caller';
import { remoteBridgeCaller } from '../desktop-ipc-caller';
import { getActiveDesktopRuntime } from '../desktop-runtime';
import { setDesktopCanopyRuntime } from '../desktop-runtime-access';
import * as summaryAccess from '../electron-daemon-chat-handoff-summary-access';
import { getElectronDaemonHealth } from '../electron-daemon-health';
import {
  setRemoteChatSendDeps,
  setRemoteChatSendModelPreparer,
  REMOTE_SEND_BUSY_REASON,
  REMOTE_SEND_FIELD_REASON,
  REMOTE_SEND_GRANT_REASON,
  REMOTE_SEND_HOSTED_REASON,
  REMOTE_SEND_NOT_RUN_REASON,
  REMOTE_SEND_REVOKED_REASON,
  REMOTE_SEND_TERMINAL_REASON,
  REMOTE_SEND_UNCONFIRMED_REASON,
  type RemoteSendHost,
} from '../remote-chat-command-send';
import {
  REMOTE_SETTINGS_FIELD_REASON,
  REMOTE_SETTINGS_GRANT_REASON,
  REMOTE_SETTINGS_REVOKED_REASON,
} from '../remote-chat-settings-dispatch';
import {
  REMOTE_STOP_CALLER,
  REMOTE_STOP_GRANT_REASON,
  REMOTE_STOP_REVOKED_REASON,
  oneWindowSkipsDaemonStop,
  remoteStopCaller,
} from '../remote-chat-stop';
import {
  REMOTE_SWITCH_GRANT_REASON,
  REMOTE_SWITCH_REVOKED_REASON,
  dispatchRemoteHarnessSwitch,
} from '../remote-harness-switch-dispatch';
import { RETIRED_CODE_REVIEW_CHAT_MESSAGE } from '@canopy/protocol/retired-chat-scopes';
import {
  CHAT,
  COWORK,
  REPO,
  REVIEW,
  WINDOW,
  cloneInThisRealm,
  hostedAttribution,
  hostedSendsReachDaemon,
  daemonChatHooks,
  posix,
  withDaemonChats,
  type ChatScope,
  type DaemonChats,
  type DaemonTurnWorker,
} from './daemon-chat-harness';
import { randomUUID } from 'node:crypto';
import { unsentPromptErrorId } from '@canopy/agent-transcript/lib/turn-boundary';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  beginWorktreeGitSetup,
  claimWorktreeGitSetup,
} from '../../lib/worktree-git-setup';
import { resetChatDriversForTests } from '../../remote-control/host/chat-drivers';
import * as hostedBridge from '../daemon-chat-main-hosted-bridge';
import { refused } from '../daemon-chat-main-hosted-bridge';
import * as offerWire from '../daemon-chat-main-hosted-offer-wire';
import { createMainHostedPeer } from '../daemon-chat-main-hosted-peer';
import * as hostedTurnSettings from '../daemon-chat-hosted-turn-settings';
import * as chatTitles from '../daemon-chat-initial-title';
import {
  closeMainHostedTurn,
  installMainHostedTurnDaemonClient,
  mainHostedTurnFor,
  resetMainHostedTurnsForTests,
  type MainHostedTurnTarget,
} from '../daemon-chat-provider-event-route';
import {
  REPLAY_PROBE_ROOT_ID,
  resetDaemonLaunchesForTests,
} from '../daemon-chat-send-launch';
import * as daemonSession from '../daemon-chat-session';
import * as turnCapabilities from '../daemon-turn-capabilities';
import { desktopChatReader } from '../desktop-runtime-identity';
import { PAIRED_SEND_NOT_RUN_REASON } from '../paired-send-answer';

interface RemoteAsk {
  readonly from: 'paired' | 'one_window' | 'hosted' | 'channel';
  readonly pairing?: { paired: boolean } | null;
  readonly grants?: CanopyCallerDescriptor['grants'];
  readonly elsewhere?: Partial<ChatScope>;
  readonly olderCodexEffort?: true;
}

const OTHER_COMPUTER = { controllerDeviceId: 'other-computer', bridgeId: 7 };

function remote(
  {
    from,
    pairing = { paired: true },
    grants,
    elsewhere,
    olderCodexEffort,
  }: RemoteAsk,
  commandId: string,
  command: ChatCommand,
): Promise<ChatCommandResult> {
  const runtime = getActiveDesktopRuntime();
  const port = runtime.daemonChatStatePort;
  if (!port) throw new Error('Expected the chat command port');
  const outside = from === 'hosted' || from === 'channel';
  const patches = command.type === 'chat.patch_tab_settings';
  const canCommit = (): boolean => pairing?.paired === true;
  const executionOptions: ChatCommandExecutionOptions = {
    remoteInput: true,
    ...(pairing !== null && {
      canCommitSend: canCommit,
      canCommitCreate: canCommit,
      canCommitSettings: canCommit,
    }),
    ...((!outside || (from === 'hosted' && patches)) && {
      remoteController: true,
    }),
    ...(from === 'one_window' && { oneWindowController: true }),
    ...(olderCodexEffort && { legacyCodexEffort: true }),
  };
  const bridge = remoteBridgeCaller(
    OTHER_COMPUTER,
    grants ??
      (outside ? ['core.chat.write'] : ['core.chat.read', 'core.chat.write']),
  );
  return dispatchTrustedChatCommand(
    {
      schemaVersion: 1,
      commandId,
      ...REPO,
      ...elsewhere,
      ...(outside && { origin: 'portal' }),
      command,
    },
    {
      ...createChatCommandDispatchOptions(
        port,
        runtime,
        outside
          ? { ...bridge, clientInstanceId: 'hosted-session:agent' }
          : bridge,
      ),
      daemonOnly: true,
      ...(command.type === 'chat.send_message' &&
        command.fileReferences && {
          pairedMentions: {
            denied: () => null,
            refusal: () => Promise.resolve(null),
          },
        }),
      ...(from === 'one_window' &&
        patches &&
        isOneWindowModesPatch(command.patch) && { throughSettingsHost: true }),
      executionOptions,
    },
  );
}

const patch = (fields: ChatTabSettingsPatch): ChatCommand => ({
  type: 'chat.patch_tab_settings',
  tabId: CHAT,
  patch: fields,
});

const rejected = (reason: string): object => ({ outcome: 'rejected', reason });

const windowApi = (known: object = {}): object =>
  new Proxy(() => undefined, {
    get: (_target, key): unknown =>
      typeof key !== 'string' || key === 'then'
        ? undefined
        : key in known
          ? Reflect.get(known, key)
          : windowApi(),
    apply: (): unknown => Promise.resolve(undefined),
  });

async function inOwnWindow(
  { dispatch, plans, runtime }: DaemonChats,
  run: (answers: readonly ChatCommandResult[]) => Promise<void>,
  olderHost?: (command: ChatCommand) => void,
  scope = REPO,
): Promise<void> {
  const answers: ChatCommandResult[] = [];
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost/',
  });
  const added: string[] = [];
  for (const key of Object.getOwnPropertyNames(dom.window)) {
    if (key in globalThis) continue;
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: Reflect.get(dom.window, key),
    });
    added.push(key);
  }
  const chat = {
    getState: async (): Promise<unknown> =>
      (
        await runtime.queryChatStateForLegacyIpc(
          {
            scope: {
              workspaceId: scope.projectId,
              worktreeId: scope.worktreeId,
            },
          },
          { caller: { ...WINDOW, grants: ['core.chat.read'] } },
        )
      ).legacyResult,
    command: async ({
      commandId,
      command,
    }: ChatCommandRequest): Promise<ChatCommandResult> => {
      olderHost?.(command);
      const answer = await (olderHost
        ? remote({ from: 'paired' }, commandId, command)
        : dispatch(scope, commandId, command));
      answers.push(answer);
      return answer;
    },
  };
  const identity = {
    context: { kind: 'personal' },
    organizations: [],
    revision: 0,
    identityGeneration: 1,
  };
  Reflect.set(
    dom.window,
    'api',
    windowApi({
      chat: windowApi(chat),
      remoteControl: windowApi({
        getContext: () => ({ mode: olderHost ? 'remote' : 'local' }),
      }),
      workspaceContext: windowApi({ get: () => Promise.resolve(identity) }),
    }),
  );
  Reflect.set(dom.window, 'canopyCore', {
    invoke: async (request: {
      readonly method: string;
      readonly params: { readonly scope: ChatScope; readonly planId: string };
    }): Promise<unknown> => {
      if (request.method !== 'core.plan.update')
        return { ok: true, value: { plans: [] } };
      const { scope, ...update } = request.params;
      const plan = toTrackedPlan(await plans.update({ ...scope, ...update }));
      return { ok: true, value: { plan: plan && toPlanRecord(plan) } };
    },
  });
  try {
    setDesktopCanopyRuntime(runtime);
    await run(answers);
  } finally {
    setDesktopCanopyRuntime(null);
    for (const key of added) Reflect.deleteProperty(globalThis, key);
    dom.window.close();
  }
}

function connectToDaemon({ daemon, dataRoot, runtime }: DaemonChats): void {
  setDesktopCanopyRuntime(runtime);
  jest.spyOn(daemonSession, 'openDaemonChatSession').mockImplementation(
    (clientInstanceId) =>
      Promise.resolve({
        query: (operation: string, params: unknown) =>
          daemon(operation, params, clientInstanceId),
        instruction: (operation: string, params: unknown) =>
          daemon(operation, params, clientInstanceId),
        manifest: {
          schemaRevisions: new Map([
            [
              'core.chat.turn.launch',
              CORE_CHAT_TURN_LAUNCH_ACTIVE_PLAN_REVISION,
            ],
          ]),
        },
        runtime: { agentCustody: 'desktop' },
      }) as never,
  );
  jest
    .spyOn(turnCapabilities, 'capabilitiesForDaemonTurn')
    .mockResolvedValue({ skills: [], plugins: [], unprepared: [] });
  jest
    .spyOn(creditsRouting, 'resolveAiCreditsRoutingOverride')
    .mockResolvedValue(null);
  jest
    .spyOn(userCredentials, 'hasUserSuppliedProviderCredential')
    .mockReturnValue(false);
  jest.spyOn(userCredentials, 'holdsClaudeSignInToken').mockReturnValue(false);
  jest
    .spyOn(turnRuns, 'findWorkerRoot')
    .mockResolvedValue({ id: 'root' } as never);
  jest
    .spyOn(worktreeResolution, 'resolveWorktreeCwd')
    .mockReturnValue(dataRoot);
  jest.spyOn(chatTitles, 'scheduleDaemonChatTitle').mockReturnValue(undefined);
}

type SendCommand = Extract<ChatCommand, { type: 'chat.send_message' }>;
const PLAN_REQUEST = 'request-1';
const APPROVE_PLAN: ChatCommand = {
  type: 'chat.patch_tab_settings',
  tabId: CHAT,
  patch: {
    pendingPlanExit: null,
    pendingPlanExitRequestId: null,
    planMode: false,
    trackedPlanReviewStatus: 'approved',
  },
  expectedPendingPlanExitRequestId: PLAN_REQUEST,
};
const NOTES = {
  displayPath: 'notes.md',
  absolutePath: '/repo/notes.md',
  repoName: 'Repo',
};
const PLAN_AGENTS = {
  claude: { providerType: 'claude', model: 'claude-opus-4-6' },
  codex: { providerType: 'codex', model: 'gpt-5.3-codex' },
} as const;

function planRunner(): {
  readonly bindTurn: jest.MockedFunction<DaemonTurnWorker['bindTurn']>;
} {
  return {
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
  };
}

const savePlan = (
  { plans }: DaemonChats,
  agent: keyof typeof PLAN_AGENTS,
  scope = REPO,
): Promise<unknown> =>
  plans.create({
    ...scope,
    id: 'plan-1',
    source: agent,
    content: 'Do it.',
    reviewStatus: 'pending',
  });

async function planWaits(
  chats: DaemonChats,
  agent: keyof typeof PLAN_AGENTS,
  scope = REPO,
  fields: Partial<PersistedChatTab> = {},
): Promise<void> {
  const { seed, storedSettings, tab } = chats;
  connectToDaemon(chats);
  jest
    .spyOn(approvals, 'resolveCommittedChatApprovalMode')
    .mockResolvedValue('ask');
  jest
    .spyOn(planFile, 'buildPlanFileSystemInstruction')
    .mockResolvedValue(null);
  jest
    .spyOn(hostedTurnSettings, 'readHostedTurnSettings')
    .mockImplementation(storedSettings);
  jest
    .spyOn(chatTabsReader, 'readChatTabsFile')
    .mockImplementation(async () => {
      const saved = await tab(scope);
      return { version: 1, activeTabId: CHAT, tabs: saved ? [saved] : [] };
    });
  await seed(scope, {
    ...PLAN_AGENTS[agent],
    planMode: true,
    pendingPlanExit: { source: agent, plan: 'Do it.' },
    pendingPlanExitRequestId: PLAN_REQUEST,
    trackedPlanId: 'plan-1',
    trackedPlanSource: agent,
    trackedPlanReviewStatus: 'pending',
    latestRevisionNumber: 1,
    ...fields,
  });
}

const UNTRACKED: Partial<PersistedChatTab> = {
  trackedPlanId: undefined,
  trackedPlanSource: undefined,
  trackedPlanReviewStatus: undefined,
  latestRevisionNumber: undefined,
};

function recordOnDaemon({ plans }: DaemonChats): void {
  jest
    .spyOn(planPersistence, 'updateTrackedPlan')
    .mockImplementation(async (request) =>
      toTrackedPlan(await plans.update(request)),
    );
}

const onceApproved = (
  chats: DaemonChats,
  act: () => Promise<unknown>,
): DaemonChats => {
  let approved = false;
  return {
    ...chats,
    plans: {
      ...chats.plans,
      update: async (request) => {
        const plan = await chats.plans.update(request);
        if (!approved && request.reviewStatus === 'approved') {
          approved = true;
          await act();
        }
        return plan;
      },
    },
  };
};

const recordStatus = async ({ plans }: DaemonChats): Promise<unknown> =>
  (await plans.get(REPO, 'plan-1'))?.reviewStatus;

const DEVICE_MESSAGE = `plan-implementation-${PLAN_REQUEST}`;

function planStart(
  fields: Partial<SendCommand> = {},
  revisionNumber = 1,
): SendCommand {
  const userMessageId = DEVICE_MESSAGE;
  return {
    type: 'chat.send_message',
    chatId: CHAT,
    userMessageId,
    text: 'Approved',
    trackedPlanImplementation: {
      planId: 'plan-1',
      revisionNumber,
      userMessageId,
      startedAt: '2026-12-28T00:00:00.000Z',
    },
    ...fields,
  };
}

async function pairedDeviceStarts({ daemon }: DaemonChats): Promise<void> {
  jest.mocked(planHostedSend.pairedPlanStartRefusal).mockRestore();
  setRemoteChatSendModelPreparer((send) => Promise.resolve(send));
  const { desktopPeer } = await import('../daemon-chat-main-hosted-peer');
  jest.spyOn(desktopPeer, 'connect').mockResolvedValue({
    instruction: (operation: string, params: unknown) =>
      daemon(operation, params),
  });
  jest.spyOn(hostedBridge, 'initiatingBridge').mockResolvedValue({
    ...OTHER_COMPUTER,
    ownerInstance: '00000000-0000-4000-8000-000000000304',
  });
}

async function approveFromDevice({ plans }: DaemonChats): Promise<void> {
  await expect(
    remote({ from: 'paired' }, `approve-${randomUUID()}`, APPROVE_PLAN),
  ).resolves.toMatchObject({ outcome: 'applied' });
  await plans.update({ ...REPO, planId: 'plan-1', reviewStatus: 'approved' });
}

async function saveSecret(
  { dataRoot }: DaemonChats,
  scope = REPO,
): Promise<() => unknown> {
  const folder = join(dataRoot, 'agent-secrets');
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, 'chat-secrets.json'),
    JSON.stringify({
      version: 1,
      chats: [{ scope: { ...scope, chatId: CHAT }, secrets: { TOKEN: {} } }],
    }),
  );
  return () => rm(folder, { recursive: true });
}

async function expectPlanStillWaits(
  { tab }: DaemonChats,
  scope = REPO,
): Promise<void> {
  const saved = await tab(scope);
  expect(saved).toMatchObject({
    planMode: true,
    pendingPlanExitRequestId: PLAN_REQUEST,
    trackedPlanReviewStatus: 'pending',
    messages: [],
  });
  expect(saved?.trackedPlanImplementation ?? null).toBeNull();
}

async function expectPlanRan(
  { tab }: DaemonChats,
  { bindTurn }: ReturnType<typeof planRunner>,
): Promise<void> {
  expect(bindTurn).toHaveBeenCalledTimes(1);
  const userMessageId = bindTurn.mock.calls[0]?.[0].turnId;
  const saved = await tab();
  expect(saved).toMatchObject({
    planMode: false,
    trackedPlanReviewStatus: 'approved',
    trackedPlanImplementation: { planId: 'plan-1', userMessageId },
  });
  expect(saved?.messages.map(({ id }) => id)).toEqual([userMessageId]);
}

async function windowSavesPlan(
  answers: readonly ChatCommandResult[],
): Promise<void> {
  while (answers.length === 0)
    await new Promise((resolve) => setTimeout(resolve, 10));
}

async function approvingInWindow(
  chats: DaemonChats,
  run: (
    approve: () => Promise<void>,
    answers: readonly ChatCommandResult[],
    store: typeof ChatStore.useChatStore,
  ) => Promise<void>,
  olderHost?: (command: ChatCommand) => void,
  scope = REPO,
): Promise<void> {
  const approving = async (
    answers: readonly ChatCommandResult[],
  ): Promise<void> => {
    const { useChatStore } =
      await import('../../../renderer/src/stores/chatStore');
    const { projectId, worktreeId } = scope;
    const before = useChatStore.getState();
    useChatStore.setState({
      ensureModelDefaultsLoaded: () => Promise.resolve(before.modelDefaults),
    });
    try {
      await expect(
        before.hydrateChatScopeRevisioned(projectId, worktreeId),
      ).resolves.toBe('installed');
      await run(
        () => useChatStore.getState().approvePlanExit(PLAN_REQUEST),
        answers,
        useChatStore,
      );
    } finally {
      before.releaseChatScopeRevisioned(projectId, worktreeId);
      useChatStore.setState(before);
    }
  };
  await inOwnWindow(chats, approving, olderHost, scope);
}

function registerSettings(): void {
  const auto = patch({ modelSelectionMode: 'auto' });
  const thinking = patch({ modelConfig: { thinkingLevel: 'high' } });
  const planned: ChatCommand = {
    type: 'chat.set_scheduled_send_draft',
    chatId: CHAT,
    draft: { runAt: '2099-01-01T09:00:00.000Z' },
  };
  beforeEach(() => {
    jest
      .spyOn(daemonPipelineOwner, 'ensureDaemonPipelineOwnerSettlement')
      .mockResolvedValue();
    jest
      .spyOn(planHostedSend, 'pairedPlanStartRefusal')
      .mockResolvedValue(undefined);
    jest.doMock('../../integration/claude-terminal-session-service', () => ({
      getClaudeTerminalSessionService: (): object => ({
        runsLiveTerminal: () => false,
      }),
    }));
  });
  afterEach(() => {
    setDesktopCanopyRuntime(null);
    setRemoteChatSendModelPreparer(null);
    resetDaemonLaunchesForTests();
    jest.dontMock('../../integration/claude-terminal-session-service');
    jest.restoreAllMocks();
  });

  it('refuses each caller every setting outside its list, a new one too', async () => {
    await withDaemonChats(async ({ seed, sent, state }) => {
      await seed();
      const before = await state();
      for (const from of [
        'paired',
        'one_window',
        'hosted',
        'channel',
      ] as const) {
        const allowed = REMOTE_CHAT_SETTINGS_FIELDS[from];
        const refused = [
          ...DAEMON_CHAT_LIFECYCLE_ROUTED_PATCH_FIELDS,
          'someNewSetting',
        ].filter((field) => !allowed.includes(field));
        expect(refused.length).toBeGreaterThan(1);
        for (const field of refused) {
          const named: ChatTabSettingsPatch = {};
          for (const each of [allowed[0] ?? 'pinned', field])
            Reflect.set(named, each, true);
          await expect(
            remote({ from }, `refused-${from}-${field}`, patch(named)),
          ).resolves.toMatchObject(rejected(REMOTE_SETTINGS_FIELD_REASON));
        }
      }
      expect(sent).not.toHaveBeenCalled();
      expect(await state()).toEqual(before);
    });
  });

  it.each(['paired', 'hosted'] as const)(
    'saves a change from a %s caller only with its grant and pairing, up to the commit',
    async (from) => {
      await withDaemonChats(async (chats) => {
        const { atLastCheck, mainCommand, seed, sent, state, tab } = chats;
        await seed();
        const before = await state();
        const saved = await tab();
        const commands =
          from === 'paired' ? [auto, thinking, planned] : [auto, thinking];
        for (const [index, command] of commands.entries()) {
          const ask = (
            label: string,
            options: Omit<RemoteAsk, 'from'> = {},
          ): Promise<ChatCommandResult> =>
            remote({ from, ...options }, `${label}-${String(index)}`, command);
          sent.mockClear();
          await expect(
            ask('grant', { grants: ['core.chat.read'] }),
          ).resolves.toMatchObject(rejected(REMOTE_SETTINGS_GRANT_REASON));
          for (const [label, pairing] of [
            ['ended', { paired: false }],
            ['unchecked', null],
          ] as const)
            await expect(ask(label, { pairing })).resolves.toMatchObject(
              rejected(REMOTE_SETTINGS_REVOKED_REASON),
            );
          expect(sent).not.toHaveBeenCalled();
          const pairing = { paired: true };
          const ends = (): void => {
            pairing.paired = false;
          };
          atLastCheck.mockImplementationOnce(ends);
          await expect(ask('last-check', { pairing })).resolves.toMatchObject(
            rejected(REMOTE_SETTINGS_REVOKED_REASON),
          );
          expect(sent).not.toHaveBeenCalled();
          pairing.paired = true;
          sent.mockImplementationOnce(ends);
          await expect(ask('commit', { pairing })).resolves.toMatchObject(
            rejected(REMOTE_SETTINGS_REVOKED_REASON),
          );
          expect(sent).toHaveBeenCalledTimes(1);
          const answer = await ask('elsewhere', {
            elsewhere: { worktreeId: '00000000-0000-4000-8000-00000000ffff' },
          }).catch(() => ({ outcome: 'threw' }));
          expect(['not_found', 'rejected', 'threw']).toContain(answer.outcome);
        }
        expect(await state()).toEqual(before);
        expect(await tab()).toEqual(saved);
        await expect(
          remote({ from }, 'allowed', thinking),
        ).resolves.toMatchObject({ outcome: 'applied' });
        expect(await tab()).toMatchObject({
          modelConfig: { thinkingLevel: 'high' },
        });
        expect(mainCommand).not.toHaveBeenCalled();
      });
    },
  );

  it('approves a waiting plan only from a paired computer, only the request and revision it saw', async () => {
    const approve = (request?: string): ChatCommand => ({
      type: 'chat.patch_tab_settings',
      tabId: CHAT,
      patch: {
        pendingPlanExit: null,
        pendingPlanExitRequestId: null,
        planMode: false,
        proposalMode: 'optional',
        trackedPlanReviewStatus: 'approved',
        hasOutstandingProposal: false,
      },
      ...(request !== undefined && {
        expectedPendingPlanExitRequestId: request,
      }),
    });
    const waiting = async ({ plans, seed }: DaemonChats): Promise<void> => {
      await plans.create({
        ...REPO,
        id: 'plan-1',
        source: 'claude',
        content: 'Do it.',
        reviewStatus: 'pending',
      });
      await seed(REPO, {
        planMode: true,
        pendingPlanExit: { planContent: 'Do it.', source: 'claude' },
        pendingPlanExitRequestId: 'request-1',
        trackedPlanId: 'plan-1',
        trackedPlanReviewStatus: 'pending',
        latestRevisionNumber: 1,
        hasOutstandingProposal: true,
      });
    };
    await withDaemonChats(async (chats) => {
      const { sent, state, tab } = chats;
      await waiting(chats);
      const before = await state();
      await expect(
        remote({ from: 'hosted' }, 'hosted', approve('request-1')),
      ).resolves.toMatchObject(rejected(REMOTE_SETTINGS_FIELD_REASON));
      await expect(
        remote(
          { from: 'paired', pairing: { paired: false } },
          'unpaired',
          approve('request-1'),
        ),
      ).resolves.toMatchObject(rejected(REMOTE_SETTINGS_REVOKED_REASON));
      expect(sent).not.toHaveBeenCalled();
      await expect(
        remote({ from: 'paired' }, 'stale', approve('request-0')),
      ).resolves.toMatchObject({ outcome: 'conflict' });
      await expect(
        remote({ from: 'paired' }, 'unguarded', approve()),
      ).resolves.toMatchObject({ outcome: 'rejected' });
      expect(await state()).toEqual(before);
      await expect(
        remote({ from: 'paired' }, 'approve', approve('request-1')),
      ).resolves.toMatchObject({ outcome: 'applied' });
      expect(await tab()).toMatchObject({
        planMode: false,
        trackedPlanReviewStatus: 'approved',
      });
    });
    await withDaemonChats(async (chats) => {
      const { plans, state } = chats;
      await waiting(chats);
      await plans.update({
        ...REPO,
        planId: 'plan-1',
        content: 'Do something else.',
      });
      const before = await state();
      await expect(
        remote({ from: 'paired' }, 'changed', approve('request-1')),
      ).resolves.toMatchObject({ outcome: 'rejected' });
      expect(await state()).toEqual(before);
    });
  });

  it("refuses a paired device's approval with the review still open, however its command arrives", async () => {
    const caller = remoteBridgeCaller(
      { controllerDeviceId: 'paired-device', bridgeId: 7 },
      ['core.chat.read', 'core.chat.write'],
    );
    const inApp = jest.spyOn(chatService, 'dispatchLocalWorktreeChatMessage');
    const worker = planRunner();
    const approveBoth = async (chats: DaemonChats): Promise<void> => {
      await planWaits(chats, 'claude');
      const canCommitSettings = (): boolean => true;
      for (const [index, executionOptions] of [
        { remoteController: true as const, canCommitSettings },
        { canCommitSettings },
      ].entries()) {
        await expect(
          chats.dispatch(
            REPO,
            `paired-approval-${String(index)}`,
            APPROVE_PLAN,
            { caller, executionOptions },
          ),
        ).resolves.toMatchObject(
          rejected('Approve this plan on the computer running the chat.'),
        );
        await expectPlanStillWaits(chats);
      }
      expect(worker.bindTurn).not.toHaveBeenCalled();
      await savePlan(chats, 'claude');
      await approvingInWindow(chats, async (approve, answers) => {
        await approve();
        expect(
          answers.filter(({ outcome }) => !outcome.endsWith('applied')),
        ).toEqual([]);
        await expectPlanRan(chats, worker);
        expect(inApp).not.toHaveBeenCalled();
      });
    };
    await withDaemonChats(approveBoth, undefined, worker);
  }, 120_000);

  it('keeps a plan open that core-daemon cannot run now, and runs it once it can', async () => {
    const worker = planRunner();
    await withDaemonChats(
      async (chats) => {
        await savePlan(chats, 'codex');
        await planWaits(chats, 'codex');
        const forgetSecret = await saveSecret(chats);
        await approvingInWindow(chats, async (approve, answers) => {
          await windowSavesPlan(answers);
          await approve();
          await expectPlanStillWaits(chats);
          const refused = (): readonly ChatCommandResult[] =>
            answers.filter(({ outcome }) => !outcome.endsWith('applied'));
          expect(refused()).toMatchObject([rejected(UNRUN_MESSAGE)]);
          expect(worker.bindTurn).not.toHaveBeenCalled();
          await forgetSecret();
          await approve();
          expect(refused()).toHaveLength(1);
          await expectPlanRan(chats, worker);
        });
      },
      undefined,
      worker,
    );
  }, 120_000);

  it('keeps a plan open that a paired device approves while core-daemon cannot run it', async () => {
    jest.mocked(planHostedSend.pairedPlanStartRefusal).mockRestore();
    await withDaemonChats(async (chats) => {
      await savePlan(chats, 'codex');
      await planWaits(chats, 'codex');
      const approve = (label: string): Promise<ChatCommandResult> =>
        remote({ from: 'paired' }, label, APPROVE_PLAN);
      const forgetSecret = await saveSecret(chats);
      const answer = await approve('while-saved');
      await expectPlanStillWaits(chats);
      expect(answer).toMatchObject(rejected(UNRUN_MESSAGE));
      await forgetSecret();
      await expect(approve('forgotten')).resolves.toMatchObject({
        outcome: 'applied',
      });
      expect(await chats.tab()).toMatchObject({
        planMode: false,
        trackedPlanReviewStatus: 'approved',
      });
    });
  }, 120_000);

  it('approves a plan of a paired device in a Cowork chat only once core-daemon runs that chat', async () => {
    jest.mocked(planHostedSend.pairedPlanStartRefusal).mockRestore();
    jest
      .spyOn(workspaceRegistry, 'isCoworkWorkspace')
      .mockImplementation((id) => id === COWORK.projectId);
    await withDaemonChats(async (chats) => {
      await savePlan(chats, 'codex', COWORK);
      await planWaits(chats, 'codex', COWORK);
      let coworkTurnHost: 'main' | 'worker' = 'main';
      jest
        .mocked(hostedTurnSettings.readHostedTurnSettings)
        .mockImplementation(async (...asked) => ({
          ...(await chats.storedSettings(...asked)),
          coworkTurnHost,
        }));
      const approve = (label: string): Promise<ChatCommandResult> =>
        remote({ from: 'paired', elsewhere: COWORK }, label, APPROVE_PLAN);
      const answer = await approve('in-app');
      await expectPlanStillWaits(chats, COWORK);
      expect(answer).toMatchObject(rejected(UNRUN_MESSAGE));
      coworkTurnHost = 'worker';
      await expect(approve('in-core-daemon')).resolves.toMatchObject({
        outcome: 'applied',
      });
      expect(await chats.tab(COWORK)).toMatchObject({
        planMode: false,
        trackedPlanReviewStatus: 'approved',
      });
    });
  }, 120_000);

  it('keeps the review of an unsaved plan open while core-daemon cannot run it', async () => {
    await withDaemonChats(async (chats) => {
      await planWaits(chats, 'codex', REPO, UNTRACKED);
      const forgetSecret = await saveSecret(chats);
      await approvingInWindow(chats, async (approve, answers, store) => {
        const sendMessage = jest.fn(() => Promise.resolve());
        store.setState({ sendMessage });
        await approve();
        expect(await chats.tab()).toMatchObject({
          planMode: true,
          pendingPlanExitRequestId: PLAN_REQUEST,
        });
        expect(answers).toMatchObject([rejected(UNRUN_MESSAGE)]);
        expect(sendMessage).not.toHaveBeenCalled();
        await forgetSecret();
        await approve();
        expect((await chats.tab())?.planMode).toBe(false);
        expect(sendMessage).toHaveBeenCalledTimes(1);
      });
    });
  }, 120_000);

  it('asks an older computer to approve an unsaved plan in words it knows', async () => {
    const known = new Set([
      'type',
      'tabId',
      'patch',
      'expectedPendingPlanExitRequestId',
      'expectedTrackedPlanRevision',
      'expectedPluginSelections',
      'basedOnChatPlugins',
    ]);
    const unknown: string[] = [];
    await withDaemonChats(async (chats) => {
      await planWaits(chats, 'claude', REPO, UNTRACKED);
      await approvingInWindow(
        chats,
        async (approve, answers) => {
          await approve();
          expect(unknown).toEqual([]);
          expect(answers).toMatchObject([
            rejected('Approve this plan on the computer running the chat.'),
          ]);
          expect(await chats.tab()).toMatchObject({
            planMode: true,
            pendingPlanExitRequestId: PLAN_REQUEST,
          });
        },
        (command) => {
          unknown.push(
            ...Object.keys(command).filter((key) => !known.has(key)),
          );
          if (unknown.length > 0) throw new Error('Unexpected field.');
        },
      );
    });
  }, 120_000);

  it.each([
    ['deny', 'project', REPO],
    ['approve', 'project', REPO],
    ['deny', 'Cowork', COWORK],
    ['approve', 'Cowork', COWORK],
  ] as const)(
    'still closes the review of an unsaved plan in a chat on Auto: %s (%s)',
    async (act, _where, scope) => {
      jest
        .spyOn(workspaceRegistry, 'isCoworkWorkspace')
        .mockImplementation((id) => id === COWORK.projectId);
      await withDaemonChats(async (chats) => {
        await planWaits(chats, 'codex', scope, {
          ...UNTRACKED,
          modelSelectionMode: 'auto',
        });
        const asked: unknown[] = [];
        jest
          .mocked(hostedTurnSettings.readHostedTurnSettings)
          .mockImplementation(async (target, options) => {
            asked.push(options?.coworkTurn);
            return {
              ...(await chats.storedSettings(target)),
              ...(scope === COWORK && { coworkTurnHost: 'worker' as const }),
            };
          });
        if (act === 'deny') await saveSecret(chats, scope);
        await approvingInWindow(
          chats,
          async (approve, answers, store) => {
            store.setState({ sendMessage: () => Promise.resolve() });
            await (act === 'deny'
              ? store.getState().denyPlanExit(PLAN_REQUEST)
              : approve());
            expect(answers).toMatchObject([{ outcome: 'applied' }]);
            expect(
              (await chats.tab(scope))?.pendingPlanExit ?? null,
            ).toBeNull();
            if (act === 'approve' && scope === COWORK)
              expect(asked).toContainEqual({ agent: 'codex', automatic: true });
          },
          undefined,
          scope,
        );
      });
    },
    120_000,
  );

  it.each([
    ['project', REPO],
    ['Cowork', COWORK],
  ] as const)(
    'lets no paired device close the review of an unsaved plan in a %s chat',
    async (_where, scope) => {
      jest.mocked(planHostedSend.pairedPlanStartRefusal).mockRestore();
      await withDaemonChats(async (chats) => {
        await planWaits(chats, 'claude', scope, UNTRACKED);
        await expect(
          remote({ from: 'paired', elsewhere: scope }, 'unsaved', APPROVE_PLAN),
        ).resolves.toMatchObject({ outcome: 'rejected' });
        expect(await chats.tab(scope)).toMatchObject({
          planMode: true,
          pendingPlanExitRequestId: PLAN_REQUEST,
        });
      });
    },
    120_000,
  );

  it('approves a plan from its own view only when core-daemon can run it, and takes the approval back when its start is refused', async () => {
    await withDaemonChats(async (chats) => {
      await savePlan(chats, 'codex');
      await planWaits(chats, 'codex');
      recordOnDaemon(chats);
      const implement = (): Promise<unknown> =>
        updateTrackedPlanForIpc(
          {
            instruction: async (
              _name: string,
              { scope, ...update }: { scope: ChatScope; planId: string },
            ) => ({
              plan: toPlanRecord(
                toTrackedPlan(
                  await chats.plans.update({ ...scope, ...update }),
                ) as never,
              ),
            }),
          } as never,
          WINDOW,
          {
            ...REPO,
            planId: 'plan-1',
            chatId: CHAT,
            reviewStatus: 'approved',
            initiationSource: 'user',
          } as never,
        );
      const forgetSecret = await saveSecret(chats);
      await expect(implement()).rejects.toThrow(UNRUN_MESSAGE);
      expect(await recordStatus(chats)).toBe('pending');
      await forgetSecret();
      await implement();
      expect(await recordStatus(chats)).toBe('approved');
      await saveSecret(chats);
      await expect(
        chats.dispatch(REPO, 'implement', planStart()),
      ).resolves.toMatchObject({ outcome: 'conflict', reason: UNRUN_MESSAGE });
      expect(await recordStatus(chats)).toBe('pending');
      await expectPlanStillWaits(chats);
    });
  }, 120_000);

  it('opens the review again when a window approved a plan that can no longer start', async () => {
    const worker = planRunner();
    await withDaemonChats(
      async (chats) => {
        await savePlan(chats, 'claude');
        await planWaits(chats, 'claude');
        recordOnDaemon(chats);
        const ownKey = jest
          .spyOn(userCredentials, 'hasUserSuppliedProviderCredential')
          .mockReturnValue(false);
        const payerChanges = onceApproved(chats, () => {
          ownKey.mockReturnValue(true);
          return Promise.resolve();
        });
        await approvingInWindow(
          payerChanges,
          async (approve, answers, store) => {
            await approve();
            await expectPlanStillWaits(chats);
            expect(await recordStatus(chats)).toBe('pending');
            expect(answers).toMatchObject([
              { outcome: 'applied' },
              { outcome: 'conflict' },
            ]);
            expect(worker.bindTurn).not.toHaveBeenCalled();
            ownKey.mockReturnValue(false);
            const { projectId, worktreeId } = REPO;
            store.getState().releaseChatScopeRevisioned(projectId, worktreeId);
            await store
              .getState()
              .hydrateChatScopeRevisioned(projectId, worktreeId);
            await approve();
            await expectPlanRan(chats, worker);
          },
        );
      },
      undefined,
      worker,
    );
  }, 120_000);

  it('keeps the refusal and the approval as they are when an older core-daemon cannot open a review again', async () => {
    await withDaemonChats(async (chats) => {
      await savePlan(chats, 'codex');
      await planWaits(chats, 'codex');
      await pairedDeviceStarts(chats);
      const { daemon } = chats;
      const older: DaemonChats['daemon'] = (operation, params, client) =>
        JSON.stringify(params).includes('chat.reopen_plan_review')
          ? Promise.reject(
              new CanopyClientError({
                kind: 'invalid_argument',
                message: 'Invalid discriminator value',
                retry: { kind: 'never' },
              }),
            )
          : daemon(operation, params, client);
      connectToDaemon({ ...chats, daemon: older });
      await approveFromDevice(chats);
      await saveSecret(chats);
      await expect(
        remote({ from: 'paired' }, 'older', planStart()),
      ).resolves.toMatchObject({ outcome: 'rejected' });
      expect((await chats.tab())?.trackedPlanReviewStatus).toBe('approved');
      expect(await recordStatus(chats)).toBe('approved');
    });
  }, 120_000);

  it('opens the review again when a device approved a plan that can no longer start, and runs it later', async () => {
    const worker = planRunner();
    await withDaemonChats(
      async (chats) => {
        await savePlan(chats, 'codex');
        await planWaits(chats, 'codex');
        recordOnDaemon(chats);
        await pairedDeviceStarts(chats);
        await approveFromDevice(chats);
        const forgetSecret = await saveSecret(chats);
        const start = (label: string): Promise<ChatCommandResult> =>
          remote({ from: 'paired' }, label, planStart());
        await expect(start('refused')).resolves.toMatchObject({
          outcome: 'rejected',
        });
        await expectPlanStillWaits(chats);
        expect(await recordStatus(chats)).toBe('pending');
        await forgetSecret();
        await approveFromDevice(chats);
        await expect(start('runs')).resolves.toMatchObject({
          outcome: 'applied',
        });
        await expectPlanRan(chats, worker);
      },
      undefined,
      worker,
      'paired',
    );
  }, 120_000);

  it('lets a person here, but no paired device, start a plan in a Codex chat whose saved secret core-daemon hides', async () => {
    const worker = planRunner();
    jest.spyOn(guardFeed, 'daemonHidesSavedSecrets').mockResolvedValue(true);
    await withDaemonChats(
      async (chats) => {
        await savePlan(chats, 'codex');
        await planWaits(chats, 'codex');
        recordOnDaemon(chats);
        await pairedDeviceStarts(chats);
        await approveFromDevice(chats);
        await saveSecret(chats);
        await expect(
          remote({ from: 'paired' }, 'start', planStart()),
        ).resolves.toMatchObject({ outcome: 'rejected' });
        await expectPlanStillWaits(chats);
        expect(await recordStatus(chats)).toBe('pending');
        await expect(
          remote({ from: 'paired' }, 'approve', APPROVE_PLAN),
        ).resolves.toMatchObject(rejected(UNRUN_MESSAGE));
        await expectPlanStillWaits(chats);
        expect(worker.bindTurn).not.toHaveBeenCalled();
        await approvingInWindow(chats, async (approve, answers) => {
          await windowSavesPlan(answers);
          await approve();
          await expectPlanRan(chats, worker);
        });
      },
      undefined,
      worker,
      'paired',
    );
  }, 120_000);

  it.each(['device', 'window'] as const)(
    'opens the review again when core-daemon refuses the start of a %s after the save, because of a saved secret',
    async (approver) => {
      const worker = planRunner();
      let secretSaved = false;
      await withDaemonChats(
        async (chats) => {
          await savePlan(chats, 'codex');
          await planWaits(chats, 'codex');
          recordOnDaemon(chats);
          await pairedDeviceStarts(chats);
          const saves = onceApproved(chats, () => {
            secretSaved = true;
            return Promise.resolve();
          });
          if (approver === 'device') {
            await approveFromDevice(saves);
            await expect(
              remote({ from: 'paired' }, 'start', planStart()),
            ).resolves.toMatchObject({ outcome: 'rejected' });
          } else
            await approvingInWindow(saves, async (approve, answers) => {
              await windowSavesPlan(answers);
              await approve();
              expect(answers.map(({ outcome }) => outcome)).toContain(
                'conflict',
              );
            });
          expect(worker.bindTurn).not.toHaveBeenCalled();
          expect(await chats.tab()).toMatchObject({
            planMode: true,
            pendingPlanExitRequestId: PLAN_REQUEST,
            trackedPlanReviewStatus: 'pending',
          });
          expect(await recordStatus(chats)).toBe('pending');
          secretSaved = false;
          connectToDaemon(chats);
          await approveFromDevice(chats);
          const start = planStart(
            {},
            (await chats.tab())?.latestRevisionNumber,
          );
          await expect(
            remote({ from: 'paired' }, 'again', start),
          ).resolves.toMatchObject({
            outcome: 'applied',
            messageId: DEVICE_MESSAGE,
          });
          await expect(
            remote({ from: 'paired' }, 'repeated', start),
          ).resolves.toMatchObject({ outcome: 'already_applied' });
          expect(worker.bindTurn).toHaveBeenCalledTimes(1);
        },
        undefined,
        worker,
        'paired',
        ({ attemptRef }) =>
          Promise.resolve({
            attemptRef,
            current: secretSaved ? 'present' : 'absent',
            allChats: 'absent',
            files: 'absent',
            ambient: 'absent',
            ...(approver === 'device' &&
              secretSaved && { guarded: true, commandsGetValues: true }),
          }),
      );
    },
    120_000,
  );

  it.each<
    [
      string,
      Partial<SendCommand>,
      Pick<RemoteAsk, 'olderCodexEffort'>,
      string | undefined,
    ]
  >([
    [
      'settings the chat has not saved',
      { modelConfig: { thinkingLevel: 'low' } },
      {},
      'low',
    ],
    ['a file', { fileReferences: [NOTES] }, {}, undefined],
    [
      'the effort levels of an older app',
      {},
      { olderCodexEffort: true },
      undefined,
    ],
  ])(
    'runs a plan whose paired start comes with %s',
    async (_what, fields, sender, thinkingLevel) => {
      const worker = planRunner();
      await withDaemonChats(
        async (chats) => {
          await savePlan(chats, 'codex');
          await planWaits(chats, 'codex');
          await pairedDeviceStarts(chats);
          await approveFromDevice(chats);
          await expect(
            remote({ from: 'paired', ...sender }, 'start', planStart(fields)),
          ).resolves.toMatchObject({ outcome: 'applied' });
          await expectPlanRan(chats, worker);
          expect((await chats.tab())?.modelConfig?.thinkingLevel).toBe(
            thinkingLevel,
          );
          if (fields.fileReferences)
            expect(JSON.stringify(worker.bindTurn.mock.calls)).toContain(
              'notes.md',
            );
        },
        undefined,
        worker,
        'paired',
      );
    },
    120_000,
  );

  it.each([
    ['a gateway', { modelGatewayRouted: true }, 'model_gateway'],
    ['an account proxy', { accountProxyRouted: true }, 'account_proxy'],
  ] as const)(
    'takes a plan and a paired message that %s pays for, and names the payer of the start',
    async (_payer, route, displayed) => {
      await withDaemonChats(async (chats) => {
        await planWaits(chats, 'claude');
        jest
          .spyOn(creditsRouting, 'resolveAiCreditsRoutingOverride')
          .mockResolvedValue({
            provider: 'claude',
            model: PLAN_AGENTS.claude.model,
            env: {},
            ...route,
          });
        const send: ChatSendMessageRequest = {
          ...REPO,
          ...PLAN_AGENTS.claude,
          chatId: CHAT,
          userMessageId: 'paid',
          text: 'Go on',
          planMode: false,
          deferredToolsAllowed: true,
          initiationSource: 'user',
        };
        const plan = await planOnDaemon(send);
        const message = await pairedMessageRoutedToDaemon({
          ...send,
          remoteInput: true,
        });
        if (!message) throw new Error('Expected core-daemon to take it');
        for (const prepared of [
          await daemonPlanSend(plan, 'plan-1'),
          await daemonPairedMessage(message),
        ])
          expect(prepared.billing).toMatchObject({
            displayed,
            choice: { kind: 'default' },
          });
        await chats.patch({ subscriptionBillingOverride: true });
        for (const prepared of [
          await daemonPlanSend(plan, 'plan-1'),
          await daemonPairedMessage(message),
        ])
          expect(prepared.billing).toMatchObject({
            choice: { kind: 'subscription' },
          });
        jest
          .spyOn(userCredentials, 'hasUserSuppliedProviderCredential')
          .mockReturnValue(true);
        jest
          .spyOn(creditsRouting, 'resolveAiCreditsRoutingOverride')
          .mockResolvedValue(null);
        await expect(planOnDaemon(send)).rejects.toThrow(
          /^Your own API key cannot pay/,
        );
        await expect(
          pairedMessageRoutedToDaemon({ ...send, remoteInput: true }),
        ).resolves.toBeUndefined();
      });
    },
    120_000,
  );

  it('runs an approved plan that AI Credits pay for', async () => {
    const worker = planRunner();
    await withDaemonChats(
      async (chats) => {
        await savePlan(chats, 'claude');
        await planWaits(chats, 'claude');
        jest
          .spyOn(creditsRouting, 'resolveAiCreditsRoutingOverride')
          .mockResolvedValue({
            provider: 'claude',
            model: PLAN_AGENTS.claude.model,
            env: {},
          });
        await approvingInWindow(chats, async (approve, answers) => {
          await approve();
          expect(answers).toMatchObject([
            { outcome: 'applied' },
            { outcome: 'applied' },
          ]);
          await expectPlanRan(chats, worker);
          expect(worker.bindTurn.mock.calls[0]?.[0]).toMatchObject({
            providerId: 'claude',
          });
        });
      },
      undefined,
      worker,
    );
  }, 120_000);

  it('sends a Stop only for a device with its grant and pairing, and a one-window one only for the turn it names', () => {
    const bridge = (
      ...grants: CanopyCallerDescriptor['grants']
    ): CanopyCallerDescriptor => remoteBridgeCaller(OTHER_COMPUTER, grants);
    const caller = bridge('core.chat.read', 'core.chat.write');
    expect(remoteStopCaller(caller, () => true)).toBe(REMOTE_STOP_CALLER);
    expect(isDaemonRoutableChatWriteCaller(REMOTE_STOP_CALLER)).toBe(true);
    for (const canCommit of [(): boolean => false, undefined])
      expect(() => remoteStopCaller(caller, canCommit)).toThrow(
        REMOTE_STOP_REVOKED_REASON,
      );
    expect(() =>
      remoteStopCaller(bridge('core.chat.read'), () => true),
    ).toThrow(REMOTE_STOP_GRANT_REASON);
    expect(oneWindowSkipsDaemonStop(true, undefined)).toBe(true);
    expect(oneWindowSkipsDaemonStop(true, 'message-1')).toBe(false);
  });
}

function registerPortalCreate(): void {
  const NEW = 'portal-chat';
  const SEED = {
    providerType: 'codex',
    model: 'gpt-5.3-codex',
    defaultStampModel: 'gpt-5.3-codex',
  } as const;
  const create = (
    pairing: { readonly paired: boolean },
    commandId: string,
  ): Promise<ChatCommandResult> => {
    hostedSendsReachDaemon();
    return dispatchHostedChatCommandOnDesktop(
      {
        schemaVersion: 1,
        commandId,
        ...REPO,
        command: { type: 'chat.create_tab', tabId: NEW, planMode: true },
      },
      hostedAttribution(pairing),
    );
  };
  beforeEach(() => {
    jest
      .spyOn(remoteChatCreate, 'resolveRemoteCreateTabSeed')
      .mockResolvedValue({
        ...SEED,
        title: 'Not from the agent',
        approvalMode: 'full',
        interfaceMode: 'claude-code',
      } as never);
    jest
      .spyOn(remoteChatCreate, 'remoteCreateTabModelRefusal')
      .mockResolvedValue(null);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('creates one chat after a lost answer, on the seed of this computer and with no wider access', async () => {
    await withDaemonChats(async (chats) => {
      const { loseAnswers, mainCommand, seed, sent, state, tab } = chats;
      await seed();
      loseAnswers(1);
      await expect(create({ paired: true }, 'create')).rejects.toBeDefined();
      await expect(create({ paired: true }, 'create')).resolves.toMatchObject({
        outcome: 'already_applied',
        entityId: NEW,
      });
      expect((await state()).ids).toEqual([CHAT, NEW]);
      const saved = await tab(REPO, NEW);
      expect(saved).toMatchObject({ ...SEED, planMode: true });
      expect(saved?.approvalMode).not.toBe('full');
      expect(saved).not.toHaveProperty('interfaceMode');
      expect(Object.keys(sent.mock.calls[0]?.[0].action ?? {}).sort()).toEqual([
        'pairedCreateGuardId',
        'planMode',
        'tabId',
        'type',
      ]);
      expect(mainCommand).not.toHaveBeenCalled();
    });
  });

  it('creates nothing once its session lost its pairing, before the create or while core-daemon prepares it', async () => {
    await withDaemonChats(async ({ seed, sent, state }) => {
      await seed();
      const revoked = rejected(
        'The paired session no longer authorizes this chat creation.',
      );
      const pairing = { paired: false };
      await expect(create(pairing, 'before')).resolves.toMatchObject(revoked);
      expect(sent).not.toHaveBeenCalled();
      pairing.paired = true;
      sent.mockImplementationOnce(() => {
        pairing.paired = false;
      });
      await expect(create(pairing, 'during')).resolves.toMatchObject(revoked);
      expect((await state()).ids).toEqual([CHAT]);
    });
  });

  it('refuses an agent’s own create, archive, restore and answer that skip those checks', async () => {
    await withDaemonChats(async ({ seed, sent, state }) => {
      await seed();
      const commands: ChatCommand[] = [
        { type: 'chat.create_tab', tabId: NEW, ...SEED },
        { type: 'chat.archive_tab', tabId: CHAT },
        { type: 'chat.restore_archive', archiveEntryId: CHAT },
        {
          type: 'chat.answer_question',
          chatId: CHAT,
          questionId: 'question-1',
          answers: [],
        },
      ];
      for (const command of commands)
        await expect(
          remote({ from: 'hosted' }, `raw-${command.type}`, command),
        ).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
      expect(sent).not.toHaveBeenCalled();
      expect((await state()).ids).toEqual([CHAT]);
    });
  });
}

function registerContinuing(): void {
  cloneInThisRealm();
  const NEXT = 'next';
  const SUMMARY = 'The parser is fixed; the docs are left.';
  const THEIRS = 'What the other computer says happened.';
  const CALLER: CanopyCallerDescriptor = {
    principalId: 'remote-device:laptop',
    clientInstanceId: 'remote-bridge:7',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['core.chat.read', 'core.chat.write'],
  };
  const SOURCE: Partial<PersistedChatTab> = {
    providerType: 'claude',
    executionHarness: 'claude',
    model: 'claude-opus-4-6',
    planMode: true,
    deferredToolsAllowed: false,
    sdkSessionId: '11111111-2222-4333-8444-555555555555',
    pluginSelections: {
      collectionIds: ['tools'],
      skillRefs: [],
      pluginRefs: [],
    },
    messages: [
      {
        id: 'u1',
        role: 'user',
        timestamp: 1,
        blocks: [{ type: 'text', text: 'Fix the parser.' }],
      },
      {
        id: 'a1',
        role: 'assistant',
        timestamp: 2,
        blocks: [{ type: 'text', text: 'Fixed.' }],
      },
    ],
  };
  const pairing = { paired: true, oneWindow: false };
  let listed: Parameters<typeof initCodexModels>[0];
  let unregister: (() => void) | undefined;
  let handler: ((event: IpcMainInvokeEvent, value: unknown) => unknown) | null;

  const send = async (
    commandId: string,
    destination: Record<string, unknown> = {},
  ): Promise<ChatCommandResult> => {
    if (!handler) throw new Error('chat:command is not registered');
    const event = { sender: { id: 7 } } as unknown as IpcMainInvokeEvent;
    return (await handler(event, {
      schemaVersion: 1,
      commandId,
      ...REPO,
      command: {
        type: 'chat.fork_tab',
        sourceTabId: CHAT,
        targetTabId: NEXT,
        atMessageId: 'a1',
        cloneMode: 'continuation',
        destinationTab: {
          id: NEXT,
          title: 'Codex: Fix the parser',
          messages: [],
          createdAt: '2026-12-21T01:00:00.000Z',
          model: 'gpt-5.4',
          providerType: 'codex',
          executionHarness: 'codex',
          pluginSelections: SOURCE.pluginSelections,
          pendingSystemInstructions: [{ id: 'handoff-1', text: THEIRS }],
          forkedFrom: {
            ...REPO,
            chatId: CHAT,
            atMessageId: 'a1',
            continuedFromProvider: 'claude',
          },
          ...destination,
        },
      },
    })) as ChatCommandResult;
  };
  const fromPairedComputer = (
    run: (chats: DaemonChats) => Promise<void>,
  ): Promise<void> =>
    withDaemonChats(async (chats) => {
      await chats.seed(REPO, SOURCE);
      setDesktopCanopyRuntime(chats.runtime);
      const port = chats.runtime.daemonChatStatePort;
      if (!port) throw new Error('Expected the daemon chat state port');
      unregister = chatStateIpc.registerChatStateHandlers(port, () => [], {
        dispatcher: chats.runtime,
        resolveCaller: () => CALLER,
      });
      jest
        .spyOn(summaryAccess, 'generateChatHandoffSummaryInDaemon')
        .mockImplementation(async () => ({
          summary: SUMMARY,
          resolvedConversationText: buildHandoffSummaryInput(
            (await chats.tab())?.messages ?? [],
          ),
        }));
      await routeChatHandoffSummaryToDaemon({
        request: {
          ...REPO,
          chatId: CHAT,
          conversationText: THEIRS,
          kind: 'continue-on-other-harness',
        },
        kind: 'continue-on-other-harness',
        stillPaired: () => pairing.paired,
      });
      await run(chats);
    });

  beforeEach(() => {
    Object.assign(pairing, { paired: true, oneWindow: false });
    handler = null;
    listed = CODEX_MODELS.map((id) => ({
      id,
      label: getModelDisplayName(id),
    }));
    initCodexModels([{ id: 'gpt-5.4', label: 'GPT 5.4' }]);
    jest
      .spyOn(ipcRegister, 'registerIpcHandler')
      .mockImplementation((channel, registered) => {
        if (channel === IPC_CHANNELS.chatCommand) handler = registered;
      });
    jest
      .spyOn(bridgeWindow, 'remoteBridgeCommitGuard')
      .mockReturnValue(() => pairing.paired);
    jest
      .spyOn(bridgeWindow, 'remoteBridgeIsOneWindow')
      .mockImplementation(() => pairing.oneWindow);
    jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false);
    jest.spyOn(botGate, 'isBotsExperimentEnabled').mockReturnValue(true);
    jest
      .spyOn(daemonPipelineOwner, 'ensureDaemonPipelineOwnerSettlement')
      .mockResolvedValue();
  });
  afterEach(() => {
    unregister?.();
    unregister = undefined;
    setDesktopCanopyRuntime(null);
    initCodexModels(listed);
    jest.restoreAllMocks();
  });

  it('uses the summary and rights this computer has, and nothing the other computer claims', async () => {
    await fromPairedComputer(async ({ sent, tab }) => {
      await expect(
        send('mode', { approvalMode: 'full-access' }),
      ).rejects.toThrow('approvalMode');
      expect(sent).not.toHaveBeenCalled();
      await expect(
        send('continue', {
          sdkSessionId: '99999999-2222-4333-8444-555555555555',
          selectedRepoId: 'another-repo',
          deferredToolsAllowed: true,
          planMode: false,
          pluginSelections: {
            collectionIds: ['tools', 'not-the-sources'],
            skillRefs: [],
            pluginRefs: [],
          },
        }),
      ).resolves.toMatchObject({ outcome: 'applied', entityId: NEXT });
      const next = await tab(REPO, NEXT);
      expect(next).toMatchObject({
        approvalMode: 'ask',
        planMode: true,
        deferredToolsAllowed: false,
        pluginSelections: { collectionIds: ['tools'] },
      });
      expect(next?.messages.map(({ id }) => id)).toEqual(['u1', 'a1']);
      const text = JSON.stringify([next, sent.mock.calls]);
      expect(text).toContain(SUMMARY);
      for (const theirs of [THEIRS, '99999999-', 'another-repo'])
        expect(text).not.toContain(theirs);
    });
  });

  it('continues nothing once the pairing ended, also while core-daemon builds the copy, and one chat after a lost answer', async () => {
    await fromPairedComputer(async (chats) => {
      const { atLastCheck, loseAnswers, sent, state } = chats;
      const revoked = rejected(REMOTE_SWITCH_REVOKED_REASON);
      const ends = (): void => {
        pairing.paired = false;
      };
      pairing.paired = false;
      await expect(send('before')).resolves.toMatchObject(revoked);
      pairing.paired = true;
      atLastCheck.mockImplementationOnce(ends);
      await expect(send('between')).resolves.toMatchObject(revoked);
      expect(sent).not.toHaveBeenCalled();
      pairing.paired = true;
      sent.mockImplementationOnce(ends);
      await expect(send('during')).resolves.toMatchObject(revoked);
      expect((await state()).ids).toEqual([CHAT]);
      pairing.paired = true;
      loseAnswers(2);
      await expect(send('lost')).rejects.toThrow();
      await expect(send('lost')).resolves.toMatchObject({
        outcome: 'already_applied',
      });
      expect((await state()).ids).toEqual([CHAT, NEXT]);
    });
  });

  it('refuses a one-window session, and a caller without its grant or pairing check', async () => {
    await fromPairedComputer(async ({ sent, state }) => {
      pairing.oneWindow = true;
      await expect(send('one-window')).rejects.toThrow();
      expect(sent).not.toHaveBeenCalled();
      expect((await state()).ids).toEqual([CHAT]);
    });
    const dispatch = jest.fn();
    const answer = (
      caller: CanopyCallerDescriptor,
      canCommitCreate?: () => boolean,
    ): Promise<ChatCommandResult> =>
      dispatchRemoteHarnessSwitch(
        {
          schemaVersion: 1,
          commandId: 'c',
          ...REPO,
          command: {
            type: 'chat.fork_tab',
            sourceTabId: CHAT,
            targetTabId: NEXT,
            cloneMode: 'continuation',
          },
        },
        {
          caller,
          executionOptions: {
            remoteController: true,
            ...(canCommitCreate && { canCommitCreate }),
          },
          port: {
            getState: () => Promise.reject(new Error('Never read.')),
          } as never,
          instruction: () => Promise.reject(new Error('Never sent.')),
        },
        dispatch,
      );
    await expect(
      answer({ ...CALLER, grants: ['core.chat.read'] }, () => true),
    ).resolves.toMatchObject({ reason: REMOTE_SWITCH_GRANT_REASON });
    await expect(answer(CALLER)).resolves.toMatchObject({
      reason: REMOTE_SWITCH_REVOKED_REASON,
    });
    expect(dispatch).not.toHaveBeenCalled();
  });
}

type WireParams = Record<string, unknown>;

type SendFields = Partial<Extract<ChatCommand, { type: 'chat.send_message' }>>;

type DaemonClient = NonNullable<
  Parameters<typeof installMainHostedTurnDaemonClient>[0]
>;

interface Attempt {
  ref: string;
  generation: number;
  state: 'admitted' | 'accepted' | 'ended' | 'stopped';
  bridge: string;
  runId?: string;
  heldBy?: number;
  failedInChat?: true;
  evicted?: true;
}

class AttemptLedger {
  readonly attempts = new Map<string, Attempt>();
  transcriptFails = false;
  withdrawals = 0;
  runs = 0;
  appRun = 1;
  questionOpen = true;
  loseRespondReplies = 0;
  private answeredBy: string | undefined;
  onStaged: () => Promise<void> = () => Promise.resolve();
  private generation = 0;

  bridge(): object {
    return { bridged: true, bridgeId: this.appRun };
  }

  seed(messageId: string, fields: Partial<Attempt>): void {
    this.attempts.set(messageId, {
      ...this.minted(JSON.stringify(this.bridge())),
      ...fields,
    });
  }

  transcript(): { readonly id: string }[] {
    if (this.transcriptFails) throw new Error('The transcript is gone.');
    return [...this.attempts].flatMap(([id, { failedInChat, state }]) =>
      failedInChat
        ? [{ id }, { id: unsentPromptErrorId(id) }]
        : state === 'accepted' || state === 'ended'
          ? [{ id }]
          : [],
    );
  }

  readonly instruction = async (
    name: string,
    params: WireParams,
  ): Promise<unknown> => {
    switch (name) {
      case 'core.chat.message.send':
        return this.send(params);
      case 'core.chat.question.respond':
        return this.respond(params);
      case 'core.chat.turn.launch':
        return this.launch(params);
      case 'core.chat.turn.cancel':
        return this.withdraw(params);
      case 'core.chat.turn.endInProcess':
        for (const attempt of this.attempts.values())
          if (attempt.runId === params.turnRunId) attempt.state = 'ended';
        return { disposition: 'ended' };
      default:
        return { outcome: 'applied' };
    }
  };

  private minted(bridge: string): Attempt {
    this.generation += 1;
    return {
      ref: randomUUID(),
      generation: this.generation,
      state: 'admitted',
      bridge,
    };
  }

  private async send(params: WireParams): Promise<unknown> {
    const messageId = String(params.messageId);
    const bridge = JSON.stringify(params.remoteBridge ?? null);
    const known = this.attempts.get(messageId);
    const answer = { commandId: params.commandId, messageId, revision: 1 };
    if (known?.evicted) return { ...answer, outcome: 'already_applied' };
    if (known?.failedInChat)
      return {
        ...answer,
        outcome: 'already_applied',
        turnDispatch: 'failed',
        reason: 'The agent turn could not be started.',
      };
    const again =
      known !== undefined &&
      known.state !== 'stopped' &&
      (known.state !== 'admitted' || known.bridge === bridge);
    const attempt = again ? known : this.minted(bridge);
    this.attempts.set(messageId, attempt);
    if (!again) await this.onStaged();
    return {
      ...answer,
      outcome: again ? 'already_applied' : 'applied',
      launchReceipt: {
        attemptRef: attempt.ref,
        admissionGeneration: attempt.generation,
      },
    };
  }

  private async respond(params: WireParams): Promise<unknown> {
    const { commandId, scope } = params.agentAnswer as {
      commandId: string;
      scope: Record<string, string>;
    };
    const messageId = `answer-${commandId}`;
    const summary = {
      chatId: params.chatId,
      ...scope,
      title: 'Chat',
      state: 'running',
      createdAt: '2026-12-22T00:00:00.000Z',
      updatedAt: '2026-12-22T00:00:00.000Z',
      revision: 0,
    };
    if (!this.questionOpen && this.answeredBy === messageId) return summary;
    if (!this.questionOpen)
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.chat.question.invalidState',
        message: 'The question is already settled.',
        details: { reason: 'question_not_open' },
        retry: { kind: 'never' },
      });
    if (params.launchIntent === undefined)
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'This answer needs the chat read again first.',
        details: { reason: 'execution_uncomposed' },
        retry: { kind: 'never' },
      });
    const { outcome, launchReceipt } = (await this.send({
      commandId,
      messageId,
    })) as { outcome: string; launchReceipt?: unknown };
    if (this.loseRespondReplies > 0) {
      this.loseRespondReplies -= 1;
      throw new CanopyOutcomeUnknownError();
    }
    return {
      ...summary,
      answerSend: { messageId, outcome, queued: false, launchReceipt },
    };
  }

  private launch(params: WireParams): unknown {
    const messageId = String(params.messageId);
    const { attemptRef } = params.receipt as { attemptRef: string };
    const attempt = this.attempts.get(messageId);
    if (attempt?.ref !== attemptRef) throw refused('generation_superseded');
    const { runId, state } = attempt;
    if (
      Reflect.get(Object(params.intent), 'cwdRootId') === REPLAY_PROBE_ROOT_ID
    )
      throw refused(runId === undefined ? 'not_admitted' : 'intent_changed');
    const binding = {
      attemptRef,
      admissionGeneration: attempt.generation,
      durableRevision: 1,
    };
    if (runId !== undefined) {
      if (state === 'accepted' && attempt.heldBy !== this.appRun)
        throw refused('peer_required');
      return {
        ...binding,
        turnRunId: runId,
        disposition: state === 'accepted' ? 'main_hosted' : 'accepted',
      };
    }
    if (state === 'stopped') throw refused('stopped_before_handoff');
    if (messageId.startsWith('answer-')) {
      if (!this.questionOpen) throw refused('host_unavailable');
      this.questionOpen = false;
      this.answeredBy = messageId;
    }
    this.runs += 1;
    const turnRunId = `run-${String(this.runs)}`;
    Object.assign(attempt, {
      state: 'accepted',
      runId: turnRunId,
      heldBy: this.appRun,
    });
    return { ...binding, turnRunId, disposition: 'main_hosted' };
  }

  private withdraw(params: WireParams): unknown {
    this.withdrawals += 1;
    const { messageId, attemptRef } = params.attempt as {
      messageId: string;
      attemptRef: string;
    };
    const attempt = this.attempts.get(messageId);
    if (attempt?.ref !== attemptRef || attempt.state !== 'admitted')
      return { attemptStop: 'already_settled' };
    attempt.state = 'stopped';
    return { attemptStop: 'stopped' };
  }
}

const OUTSIDE = {
  kind: 'external_agent',
  connectionId: '0b9f3c2e-7d41-4c55-9a7e-2f1e6d8b4a10',
  clientName: 'Portal agent',
  verified: true,
  userId: '5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f',
} as const;

const SAVED = {
  model: 'gpt-5.3-codex',
  providerType: 'codex',
  executionHarness: 'codex',
} as const;

const TARGET = { ...REPO, chatId: CHAT };

function registerMessages(): void {
  let testNumber = 0;
  let daemon: AttemptLedger;
  let client: DaemonClient;
  let prepared: { request: ChatSendMessageRequest; bridged: boolean }[];
  let opened: ChatSendMessageRequest[];
  let calls: string[];
  let ingested: unknown[];
  let settled: unknown[];
  let started: boolean;
  let hooks: {
    splitLocked: () => string | null | Promise<string | null>;
    terminal: boolean;
    beforeClaim: () => Promise<void>;
    agentPaired: (connectionId: string) => boolean;
  };
  let runners: Promise<void>[];
  const setups: (() => void)[] = [];

  const messageId = (n = 1): string =>
    `message-${String(testNumber)}-${String(n)}`;
  const send = (fields: SendFields = {}): ChatCommand => ({
    type: 'chat.send_message',
    chatId: CHAT,
    userMessageId: messageId(),
    text: 'Hello from the other computer.',
    ...fields,
  });
  const press = (
    commandId: string,
    fields?: SendFields,
    ask: RemoteAsk = { from: 'paired' },
  ): Promise<ChatCommandResult> => remote(ask, commandId, send(fields));
  const restartApp = (): void => {
    resetMainHostedTurnsForTests();
    daemon.appRun += 1;
    installMainHostedTurnDaemonClient(client);
  };
  const pendingSetup = (): ReturnType<typeof beginWorktreeGitSetup> => {
    const { projectId, worktreeId } = REPO;
    const end = beginWorktreeGitSetup(projectId, worktreeId);
    setups.push(() => {
      end('ready');
      void claimWorktreeGitSetup(projectId, worktreeId);
    });
    return end;
  };
  const until = async (check: () => boolean): Promise<void> => {
    for (let tries = 0; tries < 500 && !check(); tries += 1)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(check()).toBe(true);
  };
  const isOver = (id = messageId()): boolean =>
    mainHostedTurnFor(TARGET, id) === undefined;
  const inChat = (run: (chats: DaemonChats) => Promise<void>): Promise<void> =>
    withDaemonChats(async (chats) => {
      const { runtime } = chats;
      const query: (...args: unknown[]) => Promise<unknown> =
        runtime.query.bind(runtime) as never;
      jest.spyOn(runtime, 'query').mockImplementation((async (
        ...args: unknown[]
      ): Promise<unknown> =>
        args[0] === 'core.chat.transcript.page'
          ? {
              messages: daemon.transcript(),
              totalMessages: 0,
              transcriptRevision: 1,
            }
          : query(...args)) as never);
      await chats.seed(REPO, SAVED);
      await run(chats);
    });

  const host: Partial<RemoteSendHost> = {
    runsInMain: () => Promise.resolve(true),
    routedToDaemon: () => Promise.resolve(undefined),
    splitLocked: () => hooks.splitLocked(),
    terminalDriven: () => Promise.resolve(hooks.terminal),
    folderAway: () => Promise.resolve(false),
    withStoredSendSettings: (sent) => Promise.resolve(sent),
    prepareModel: (sent) => Promise.resolve(sent),
    bridge: () => Promise.resolve(daemon.bridge() as never),
    sessionEnded: () => Promise.resolve(false),
    agentPaired: ({ connectionId }) =>
      Promise.resolve(hooks.agentPaired(connectionId)),
    prepare: async (request, options, bridge) => {
      prepared.push({ request, bridged: bridge !== undefined });
      const { prepareMainHostedDispatch } =
        await import('../../services/chat-service');
      return prepareMainHostedDispatch(request, options, bridge);
    },
    run: (dispatch) => {
      const turn = (async (): Promise<void> => {
        try {
          if (!(await dispatch.openMainHosted())) return;
          await hooks.beforeClaim();
          await dispatch.claimMainHosted('instructions');
          started = true;
          dispatch.onTurnAccepted();
        } catch (error) {
          await closeMainHostedTurn(dispatch.mainHosted, 'withdrawn').catch(
            () => undefined,
          );
          throw error;
        }
      })();
      runners.push(turn);
      return turn;
    },
  };

  beforeEach(() => {
    testNumber += 1;
    const test = testNumber;
    daemon = new AttemptLedger();
    prepared = [];
    opened = [];
    calls = [];
    ingested = [];
    settled = [];
    started = false;
    runners = [];
    hooks = {
      splitLocked: (): null => null,
      terminal: false,
      beforeClaim: (): Promise<void> => Promise.resolve(),
      agentPaired: (): boolean => false,
    };
    jest
      .spyOn(offerWire, 'takesMainHostedOffers', 'get')
      .mockReturnValue(false);
    const wires = new Map<
      MainHostedTurnTarget,
      ReturnType<typeof createMainHostedPeer>
    >();
    const wire = (
      target: MainHostedTurnTarget,
    ): ReturnType<typeof createMainHostedPeer> => {
      const known = wires.get(target);
      if (known) return known;
      const peer = createMainHostedPeer(
        target,
        {
          connect: () =>
            Promise.resolve({
              instruction: daemon.instruction,
              manifest: {
                schemaRevisions: new Map([
                  [
                    'core.chat.turn.launch',
                    CORE_CHAT_TURN_LAUNCH_STAGED_FILES_REVISION,
                  ],
                ]),
              },
            } as never),
          intent: () =>
            Promise.resolve({
              model: {
                selectedModelId: SAVED.model,
                thinkingLevel: 'high',
                speed: null,
                contextWindow: null,
              },
              approval: { mode: 'ask' },
            } as never),
          servesAgentSenders: () => Promise.resolve(true),
        },
        new AbortController().signal,
      );
      wires.set(target, peer);
      return peer;
    };
    const made: DaemonClient = {
      open: (target, request, meta) => {
        calls.push('open');
        opened.push(request);
        return wire(target).open(target, request, meta);
      },
      claim: (target, fields, meta) => {
        calls.push('claim');
        return wire(target).claim(target, fields, meta);
      },
      ingest: (_target, frame) => {
        calls.push('ingest');
        ingested.push(frame);
        return Promise.resolve({ outcome: 'applied' as const });
      },
      settle: (target, end, meta) => {
        if (test !== testNumber)
          return Promise.resolve({ disposition: 'ended' as const });
        calls.push('settle');
        settled.push(end);
        return wire(target).settle(target, end, meta);
      },
      deliverInput: () => Promise.resolve({ outcome: 'accepted' as const }),
      terminalInput: () => Promise.resolve({ outcome: 'not-applied' as const }),
    };
    client = made;
    installMainHostedTurnDaemonClient(client);
    const readSettings: typeof hostedTurnSettings.readHostedTurnSettings = () =>
      Promise.resolve({
        status: 'read',
        stored: {
          providerType: SAVED.providerType,
          modelConfig: { thinkingLevel: 'high' },
          sdkSessionId: 'session-1',
        },
        answered: CORE_CHAT_HOSTED_TURN_SETTING_FIELDS,
        unreadable: [],
      });
    setRemoteChatSendDeps({ host, readSettings });
    jest
      .spyOn(hostedTurnSettings, 'readHostedTurnSettings')
      .mockImplementation(readSettings);
  });
  afterEach(async () => {
    for (const end of setups.splice(0)) end();
    await Promise.race([
      Promise.allSettled(runners),
      new Promise((resolve) => setTimeout(resolve, 1_000)),
    ]);
    setRemoteChatSendDeps(null);
    resetMainHostedTurnsForTests();
    resetChatDriversForTests();
    jest.restoreAllMocks();
  });

  it.each<[string, RemoteAsk, SendFields, boolean]>([
    ['a paired computer', { from: 'paired' }, {}, true],
    ['a one-window computer', { from: 'one_window' }, {}, true],
    ['an outside agent', { from: 'hosted' }, { agentSent: OUTSIDE }, false],
  ])(
    'runs a message of %s once on the saved model, marked as another device’s',
    async (_who, ask, fields, bridged) => {
      await inChat(async () => {
        await expect(press('send', fields, ask)).resolves.toMatchObject({
          outcome: 'applied',
          messageId: messageId(),
        });
        await until(() => started);
        expect(prepared).toMatchObject([
          {
            bridged,
            request: {
              ...TARGET,
              ...SAVED,
              ...fields,
              userMessageId: messageId(),
              remoteInput: true,
              initiationSource: 'user',
            },
          },
        ]);
        expect(prepared[0]?.request).not.toHaveProperty('sdkSessionId');
        await expect(press('send-again', fields, ask)).resolves.toMatchObject({
          outcome: 'already_applied',
        });
        expect(opened).toHaveLength(1);
        expect(daemon.runs).toBe(1);
      });
    },
  );

  it('refuses a message without its grant or pairing, or with a field its sender may not set', async () => {
    let checks = 0;
    const between = {
      get paired(): boolean {
        checks += 1;
        return checks === 1;
      },
    };
    const forged: SendFields = {
      agentSent: {
        sender: {
          kind: 'project',
          projectType: 'code',
          projectId: 'p',
          taskId: 't',
          chatId: 'c',
        },
        chatTitle: 'Planner',
        projectLabel: 'P',
      } as never,
    };
    const hidden: SendFields = {
      hiddenContext: { kind: 'agent-sender-context', text: 'y' } as never,
    };
    const files: SendFields = { attachmentPaths: ['/elsewhere/file.txt'] };
    const outside: SendFields = { agentSent: OUTSIDE };
    const paired: readonly SendFields[] = [
      { model: 'gpt-5.4' },
      { providerType: 'claude' },
      { modelSelectionMode: 'auto' },
      outside,
      forged,
      hidden,
      {
        attachmentPromptContexts: [
          { attachmentPath: '/elsewhere/file.txt', promptKind: 'image' },
        ] as never,
      },
    ];
    const refusals: readonly (readonly [RemoteAsk, SendFields, string])[] = [
      [
        { from: 'paired', grants: ['core.chat.read'] },
        {},
        REMOTE_SEND_GRANT_REASON,
      ],
      ...[{ paired: false }, between, null].map(
        (pairing) =>
          [
            { from: 'one_window', pairing },
            {},
            REMOTE_SEND_REVOKED_REASON,
          ] as const,
      ),
      ...paired.map(
        (fields) =>
          [{ from: 'paired' }, fields, REMOTE_SEND_FIELD_REASON] as const,
      ),
      [{ from: 'one_window' }, { planMode: false }, REMOTE_SEND_FIELD_REASON],
      [{ from: 'one_window' }, files, REMOTE_SEND_FIELD_REASON],
      [{ from: 'hosted' }, {}, REMOTE_SEND_HOSTED_REASON],
      ...[forged, { ...outside, ...hidden }, { ...outside, ...files }].map(
        (fields) =>
          [{ from: 'channel' }, fields, REMOTE_SEND_FIELD_REASON] as const,
      ),
    ];
    await inChat(async ({ state }) => {
      const before = await state();
      for (const [index, [ask, fields, reason]] of refusals.entries()) {
        const answer = await press(`refused-${String(index)}`, fields, ask);
        expect({ index, ...answer }).toMatchObject({
          index,
          outcome: 'rejected',
          reason,
        });
      }
      expect(prepared).toEqual([]);
      expect(await state()).toEqual(before);
    });
  });

  it('refuses a message into an old code review chat with the reason, and saves nothing (CAN-3166)', async () => {
    await inChat(async ({ seed, state }) => {
      await seed(REVIEW, SAVED);
      const before = await state(REVIEW);
      await expect(
        press('review', {}, { from: 'paired', elsewhere: REVIEW }),
      ).resolves.toMatchObject({
        outcome: 'rejected',
        reason: RETIRED_CODE_REVIEW_CHAT_MESSAGE,
      });
      expect(prepared).toEqual([]);
      expect(await state(REVIEW)).toEqual(before);
    });
  });

  it('opens nothing when the pairing ends during the last check, and withdraws a saved message before its claim', async () => {
    const pairing = { paired: true };
    await inChat(async () => {
      hooks.splitLocked = (): string | null => {
        if (prepared.length > 0) pairing.paired = false;
        return null;
      };
      await expect(
        press('unpaired', {}, { from: 'paired', pairing }),
      ).resolves.toMatchObject({
        outcome: 'rejected',
        reason: REMOTE_SEND_REVOKED_REASON,
      });
      expect(opened).toEqual([]);
      hooks.splitLocked = (): null => null;
      pairing.paired = true;
      const endSetup = pendingSetup();
      const id = messageId(2);
      await expect(
        press(
          'unpaired-later',
          { userMessageId: id, agentSent: OUTSIDE as never },
          { from: 'hosted', pairing },
        ),
      ).resolves.toMatchObject({ outcome: 'applied' });
      pairing.paired = false;
      endSetup('ready');
      await until(() => isOver(id));
      expect(calls).toEqual(['open', 'settle']);
      expect(settled).toEqual([{ outcome: 'withdrawn' }]);
      expect(started).toBe(false);
      expect(daemon.runs).toBe(0);
    });
  });

  it.each([
    ['stays in the chat as failed while the agent is paired', true],
    ['is withdrawn once the agent was removed', false],
  ])(
    'CAN-9905: a saved message of an outside agent whose session ends during setup %s',
    async (_end, agentPaired) => {
      const pairing = { paired: true };
      const asked: string[] = [];
      hooks.agentPaired = (connectionId): boolean => {
        asked.push(connectionId);
        return agentPaired;
      };
      const outside: SendFields = { agentSent: OUTSIDE };
      await inChat(async () => {
        const endSetup = pendingSetup();
        await expect(
          press('session-ended', outside, { from: 'hosted', pairing }),
        ).resolves.toMatchObject({ outcome: 'applied' });
        pairing.paired = false;
        endSetup('ready');
        await until(() => settled.length > 0 && isOver());
        expect(asked).toEqual([OUTSIDE.connectionId]);
        expect(ingested).toEqual(
          agentPaired
            ? [
                expect.objectContaining({
                  data: { type: 'error', error: REMOTE_SEND_NOT_RUN_REASON },
                }),
              ]
            : [],
        );
        expect(settled).toEqual([
          agentPaired
            ? {
                turnRunId: 'run-1',
                outcome: 'failed',
                promptNotHandedOver: true,
              }
            : { outcome: 'withdrawn' },
        ]);
        expect(started).toBe(false);
      });
    },
  );

  it('sends one of two messages, and one turn for a message pressed twice', async () => {
    await inChat(async () => {
      const endSetup = pendingSetup();
      await expect(press('first')).resolves.toMatchObject({
        outcome: 'applied',
      });
      await expect(
        press('second', { userMessageId: messageId(2) }),
      ).resolves.toMatchObject({
        outcome: 'rejected',
        reason: REMOTE_SEND_BUSY_REASON,
      });
      endSetup('ready');
      await until(() => started);
      const again = await Promise.all([press('again-1'), press('again-2')]);
      expect(again.map(({ outcome }) => outcome)).toEqual([
        'already_applied',
        'already_applied',
      ]);
      expect(opened).toHaveLength(1);
      expect(daemon.runs).toBe(1);
    });
  });

  it('answers a message sent again after a restart by what became of it, and runs it once', async () => {
    await inChat(async () => {
      hooks.beforeClaim = (): Promise<void> =>
        new Promise<void>(() => undefined);
      await expect(press('first')).resolves.toMatchObject({
        outcome: 'applied',
      });
      expect(daemon.runs).toBe(0);
      restartApp();
      hooks.beforeClaim = (): Promise<void> => Promise.resolve();
      await expect(press('never-ran')).resolves.toMatchObject({
        outcome: 'applied',
      });
      await until(() => started);
      restartApp();
      await expect(press('ran')).resolves.toMatchObject({
        outcome: 'already_applied',
      });
      expect(daemon.runs).toBe(1);

      restartApp();
      daemon.seed(messageId(2), { state: 'stopped', failedInChat: true });
      await expect(
        press('failed', { userMessageId: messageId(2) }),
      ).resolves.toMatchObject({
        outcome: 'rejected',
        reason: PAIRED_SEND_NOT_RUN_REASON,
      });
      daemon.seed(messageId(3), { state: 'ended', evicted: true });
      daemon.transcriptFails = true;
      await expect(
        press('unreadable', { userMessageId: messageId(3) }),
      ).rejects.toThrow(REMOTE_SEND_UNCONFIRMED_REASON);
      expect(daemon.runs).toBe(1);
    });
  });

  it('withdraws a message stopped before its claim, and ends a failed one without naming a path', async () => {
    await inChat(async () => {
      let goOn = (): void => undefined;
      hooks.beforeClaim = (): Promise<void> =>
        new Promise((resolve) => {
          goOn = resolve;
        });
      await press('stopped');
      const { stopMainHostedSend } =
        await import('../../services/chat-service');
      await expect(stopMainHostedSend(TARGET)).resolves.toBe(true);
      goOn();
      await until(() => isOver());
      expect(settled).toEqual([{ outcome: 'cancelled' }]);
      expect(daemon.runs).toBe(0);
    });
    calls = [];
    settled = [];
    await inChat(async () => {
      hooks.beforeClaim = (): Promise<never> =>
        Promise.reject(new Error('/home/someone/secret path'));
      await expect(
        press('failed', { userMessageId: messageId(2) }),
      ).resolves.toMatchObject({ outcome: 'applied' });
      await until(() => settled.length > 0);
      expect(ingested).toEqual([
        expect.objectContaining({
          data: { type: 'error', error: REMOTE_SEND_NOT_RUN_REASON },
        }),
      ]);
      expect(settled).toEqual([
        { turnRunId: 'run-1', outcome: 'failed', promptNotHandedOver: true },
      ]);
      expect(started).toBe(false);
    });
  });

  it('saves nothing in a chat whose Claude terminal runs, or that a pull request split holds', async () => {
    await inChat(async ({ state }) => {
      const before = await state();
      hooks.terminal = true;
      await expect(press('terminal')).resolves.toMatchObject({
        outcome: 'rejected',
        reason: REMOTE_SEND_TERMINAL_REASON,
      });
      hooks.terminal = false;
      hooks.splitLocked = (): string | null =>
        prepared.length > 0 ? 'Split in progress.' : null;
      await expect(press('split')).resolves.toMatchObject({
        outcome: 'rejected',
        reason: 'Split in progress.',
      });
      expect(opened).toEqual([]);
      expect(await state()).toEqual(before);
    });
  });

  it('starts nothing when the app stops before the settings of a message are saved, and never saves them over a newer choice', async () => {
    await inChat(async ({ patch, tab }) => {
      await patch({ planMode: true });
      let staged = false;
      let hangUp: (error: Error) => void = () => undefined;
      daemon.onStaged = (): Promise<never> => {
        staged = true;
        return new Promise((_resolve, reject) => {
          hangUp = reject;
        });
      };
      const first = press('stopped', { planMode: false });
      await until(() => staged);
      restartApp();
      hangUp(new Error('The app stopped.'));
      await first.catch(() => undefined);
      expect(daemon.runs).toBe(0);
      expect((await tab())?.planMode).toBe(true);

      daemon.onStaged = (): Promise<void> => Promise.resolve();
      await expect(press('again', { planMode: false })).resolves.toMatchObject({
        outcome: 'applied',
      });
      await until(() => started);
      expect((await tab())?.planMode).toBe(false);
      expect(opened.at(-1)).toMatchObject({ planMode: false });

      await patch({ planMode: true });
      restartApp();
      await press('later', { planMode: false }).catch(() => undefined);
      expect((await tab())?.planMode).toBe(true);
      expect(daemon.runs).toBe(1);
    });
  });

  it('sends an agent’s answer to a question once after a lost reply, and leaves it open once unpaired', async () => {
    const question = {
      requestId: 'question-1',
      chatId: CHAT,
      delivery: 'async' as const,
      questions: [
        {
          id: '0',
          question: 'Which branch?',
          options: ['main', 'develop'],
          multiSelect: false,
          allowOther: true,
        },
      ],
    };
    const pairing = { paired: true };
    await inChat(async ({ commit, runtime }) => {
      await commit(REPO, [
        { type: 'pending_question.upserted', question: question },
      ]);
      const { respondDaemonChatQuestionAsAgent } =
        await import('../daemon-chat-live-turns-route');
      const answer = (n: number): Promise<unknown> =>
        respondDaemonChatQuestionAsAgent(
          {
            scope: REPO,
            chatId: CHAT,
            questionId: question.requestId,
            answers: [
              {
                questionId: '0',
                question: 'Which branch?',
                selectedOptions: ['develop'],
              },
            ],
            commandId: `answer-${messageId(n)}`,
            agentSent: OUTSIDE,
            canCommit: () => pairing.paired,
            send: ({ commandId, command }) =>
              remote({ from: 'hosted', pairing }, commandId, command),
          },
          {
            route: () => 'daemon',
            platform: () => 'linux',
            session: () =>
              Promise.resolve({
                manifest: {
                  schemaRevisions: new Map([['core.chat.question.respond', 3]]),
                },
                query: (name: 'core.chat.snapshot.get', params: never) =>
                  runtime.query(name, params, {
                    caller: desktopChatReader('chat-state-port'),
                  }),
                instruction: daemon.instruction,
              } as never),
          },
        );
      hooks.beforeClaim = (): Promise<void> => {
        pairing.paired = false;
        return Promise.resolve();
      };
      await expect(answer(1)).resolves.toEqual({
        status: 'invalid',
        message: REMOTE_SEND_REVOKED_REASON,
      });
      await until(() => daemon.withdrawals === 1);
      expect(daemon.questionOpen).toBe(true);
      expect(daemon.runs).toBe(0);

      pairing.paired = true;
      hooks.beforeClaim = (): Promise<void> => Promise.resolve();
      daemon.loseRespondReplies = 1;
      await expect(answer(2)).resolves.toEqual({ status: 'unavailable' });
      expect(daemon.questionOpen).toBe(true);
      await expect(answer(2)).resolves.toMatchObject({
        status: expect.stringMatching(/^(applied|already_settled)$/) as string,
      });
      expect(daemon.runs).toBe(1);
    });
  });
}

export function registerRemoteChatSettingsRouteSuite(): void {
  posix('another caller’s chat changes while core-daemon owns chats', () => {
    daemonChatHooks();
    describe('settings, plans and Stop', registerSettings);
    describe('a new chat of a Portal agent', registerPortalCreate);
    describe('continuing on another harness', registerContinuing);
    describe('messages', registerMessages);
  });
}
