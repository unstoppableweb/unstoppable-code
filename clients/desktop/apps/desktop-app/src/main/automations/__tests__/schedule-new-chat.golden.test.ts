import type * as StartedServiceModule from '../../canopy-runtime/__tests__/message-login-started-service';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { agentSecretsDirUnder } from '@canopy/core-runtime/node/agent/secrets';
import {
  launchedTurnState,
  readLaunchAttempts,
  readRecordedReply,
} from '@canopy/core-runtime/node/chat/reply-wait';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { DEFAULT_PREFERENCES } from '@canopy/desktop-shared/node/preferences/defaults';
import type {
  ChatCommandResult,
  ChatSendMessageRequest,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import {
  chatSendCommandId,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import * as senderContext from '../../agent-messaging/sender-context';
import {
  openClaudeAmbientSecretEnv,
  resetAmbientSecretEnvForTests,
} from '../../agent-secrets/ambient-env';
import {
  ChatSecretStore,
  getChatSecretStore,
  setChatSecretStoreForTests,
} from '../../agent-secrets/chat-secret-store';
import { resetDesktopExecutionSecretsForTests } from '../../execution-secrets/owner';
import { createDaemonSecretGuard } from '../../../../../core-daemon/src/agent-secret-guard';
import { daemonSecretHiding } from '../../../../../core-daemon/src/agent-secret-turn-guard';
import {
  chatTurnStarter,
  requestStarter,
} from '../../../../../core-daemon/src/chat-turn-starter';
import * as guardFeed from '../../agent-secrets/daemon-guard-feed';
import * as models from '../../agents/agent-default-model';
import * as committed from '../../lib/committed-chat-scope';
import * as unstarted from '../../canopy-runtime/unstarted-send';
import * as owners from '../../agents/work-owner';
import * as canopyRoute from '../../canopy-runtime/daemon-automation-run-send';
import { PICKED_ROUTE } from '../../canopy-runtime/chat-send-route-facts';
import { AgentChatSendAttempt } from '../../canopy-runtime/agent-chat-send-attempt';
import * as commands from '../../canopy-runtime/core-chat-command-adapter';
import { routeChatLifecycleInstructions } from '../../canopy-runtime/daemon-chat-lifecycle-instructions-route';
import {
  chatLifecycleRoutesToDaemon,
  lifecycleClientOf,
} from '../../canopy-runtime/daemon-chat-lifecycle-route';
import { typedChatDaemonError } from '../../canopy-runtime/daemon-chat-session';
import * as messageLookup from '../../canopy-runtime/daemon-chat-message-lookup';
import { daemonChatSnapshot } from '../../canopy-runtime/daemon-chat-view';
import * as desktopRuntime from '../../canopy-runtime/desktop-runtime';
import * as daemonOwner from '../../canopy-runtime/electron-daemon-owner';
import {
  boundTurn,
  request,
  withHostSendHarness,
  type Harness,
} from '../../canopy-runtime/__tests__/daemon-host-send-payer-suite';
import * as chatState from '../../ipc/chat-state';
import * as autoArchive from '../../lib/auto-archive';
import { assertUntouchedAutomationWorktree } from '../../lib/failed-automation-worktree';
import * as worktreeRows from '../../lib/workspace-persistence';
import * as approvals from '../../lib/approval-mode-resolution';
import * as prompts from '../../lib/configured-prompt-resolution';
import * as policy from '../../lib/model-policy-state';
import * as paths from '../../lib/paths';
import * as preferences from '../../lib/preferences-store';
import * as billing from '../../lib/send-billing-refusal';
import * as settings from '../../lib/stored-send-settings';
import { buildTrustedAutoResume } from '../../lib/trusted-auto-resume';
import { UNRUN_MESSAGE } from '../../lib/unrun-message-refusal';
import * as registry from '../../lib/usage-limited-chats-registry';
import * as plugins from '../../plugins/global-plugin-overlay';
import * as hostTasks from '../../pipelines/host-task-resolution';
import { runWaitForAgentReplyHostAction } from '../../pipelines/host-wait-for-agent-reply';
import * as chatTarget from '../../project-discovery/chat-target';
import * as turnReply from '../../project-discovery/reads/turn-reply';
import * as tasks from '../../project-discovery/runtime-state';
import { ChatSendCommitRefusedError } from '../../services/chat-dispatch-authorization';
import * as chats from '../../services/chat-service';
import * as gate from '../../services/chat-state-construction-gate';
import {
  SCHEDULE_SEND_CHECKS,
  scheduleMessageOf,
  sendScheduleMessageInCoreDaemon,
  type ScheduleMessageOutcome,
} from '../../services/schedule-message-daemon-send';
import * as turnEnds from '../../services/daemon-chat-turn-ends';
import * as outcomes from '../../services/daemon-chat-turn-outcome';
import * as reads from '../../services/session-chat-scope-reads';
import {
  isNewChatRemoved,
  isRefusedFirstMessage,
  startAutomationChatInCoreDaemon,
} from '../automation-new-chat-send';
import { automationSendIds } from '../automation-send';
import { saveScheduleChatSettings } from '../schedule-chat-settings';
import { interruptedSends } from '../interrupted-sends';
import { registerCoworkBotScheduleSuite } from './cowork-bot-schedule-suite';
import { registerWakeScheduleRuleSuite } from './wake-schedule-rule-suite';
import { notePersonCreated } from '../schedule-person-author';
import { AutomationsService, getAutomationsService } from '../service';
import { registerResumeScheduleRuleSuite } from './resume-schedule-rule-suite';
import { registerScheduleLeftBehindCases } from './schedule-left-behind-suite';
import { registerScheduleUndoHoldSuite } from './schedule-undo-hold-suite';

jest.mock('../../canopy-runtime/daemon-message-login', () =>
  jest
    .requireActual<typeof StartedServiceModule>(
      '../../canopy-runtime/__tests__/message-login-started-service',
    )
    .messageLoginWithStartedService(
      jest.requireActual('../../canopy-runtime/daemon-message-login'),
    ),
);

const PROJECT = 'ws-s29a-queue';
const WORKTREE = '00000000-0000-4000-8000-000000002901';
const OPEN_CHAT = 'chat-host-send';
const LOAD_LIMIT_MS = 180_000;
const RUN = { runId: 'run-1', inNewWorktree: false };
const REQUEST: Omit<
  Parameters<typeof startAutomationChatInCoreDaemon>[0],
  'userMessageId'
> = {
  projectId: PROJECT,
  worktreeId: WORKTREE,
  text: 'Write the report',
  providerType: 'codex',
  model: 'gpt-6-luna',
  deferredToolsAllowed: false,
  initiationSource: 'automation',
  automationName: 'Morning report',
  nativeAutomationScheduleId: 'schedule-1',
  approvalMode: 'ask',
  preserveActiveTab: true,
  botModeOrigins: [],
};
const ORDINARY = { botModeOrigins: [], authorStarterRecorded: true };
const PLAIN = {
  pluginsInUse: undefined,
  changesChatSettings: false,
  authorStarterRecorded: ORDINARY.authorStarterRecorded,
};
const HELD = new ChatSendCommitRefusedError('This schedule is on hold.');
const lost = (): never => {
  throw new CanopyOutcomeUnknownError();
};

interface Sent {
  readonly chatId: string;
  readonly userMessageId: string;
}

function routeTo(
  picked: 'main' | 'daemon',
  secrets?: 'secrets_present' | 'secrets_unread',
): {
  main: jest.SpiedFunction<typeof chats.sendWorktreeChatMessage>;
} {
  jest.spyOn(gate, 'isChatStateConstructionAdmitted').mockReturnValue(false);
  jest
    .spyOn(settings, 'withStoredSendSettings')
    .mockImplementation((send) =>
      Promise.resolve({ ...send, [PICKED_ROUTE]: picked }),
    );
  jest.spyOn(canopyRoute, 'savedSecretsKeepInMain').mockResolvedValue(secrets);
  jest.spyOn(canopyRoute, 'daemonServesAutomationRuns').mockResolvedValue(true);
  jest.spyOn(canopyRoute, 'daemonServesLimitedTurns').mockResolvedValue(true);
  jest.spyOn(daemonOwner, 'unservedTurnBilling').mockResolvedValue(undefined);
  jest.spyOn(policy, 'isModelBlockedByStoredPolicy').mockResolvedValue(false);
  jest.spyOn(billing, 'resolveSendBillingRefusal').mockResolvedValue(null);
  jest.spyOn(owners, 'prepareSessionWorkOwner').mockReturnValue({
    owner: Promise.resolve({ kind: 'personal' }),
    commit: () => true,
  });
  jest
    .spyOn(chats, 'assertWorktreeChatSendNotSplitLocked')
    .mockReturnValue({ projectId: PROJECT, worktreeId: WORKTREE });
  jest
    .spyOn(reads, 'readSessionChatScope')
    .mockResolvedValue({ tabsFile: { tabs: [] } } as never);
  jest
    .spyOn(approvals, 'resolvePersistedApprovalMode')
    .mockResolvedValue('ask');
  jest.spyOn(registry, 'clearUsageLimitedChat').mockResolvedValue(undefined);
  jest
    .spyOn(plugins, 'resolveBackgroundChatPluginSelections')
    .mockImplementation((local) => Promise.resolve(local));
  return {
    main: jest
      .spyOn(chats, 'sendWorktreeChatMessage')
      .mockResolvedValue({ ok: true, chatId: 'main-chat' }),
  };
}

function throughDaemon(
  { call, automation }: Harness,
  hooks: {
    readonly onCreated?: (params: unknown) => void | Promise<void>;
    readonly afterSend?: () => void;
    readonly beforeSend?: () => void;
    readonly beforeLaunch?: () => Promise<unknown>;
    readonly beforeDiscard?: () => void;
  } = {},
): void {
  const inMain = (): Promise<never> =>
    Promise.reject(new Error('Main must not change this chat.'));
  const lifecycle = routeChatLifecycleInstructions(
    {
      'core.chat.create': inMain,
      'core.chat.update': inMain,
      'core.chat.archive': inMain,
      'core.chat.delete': inMain,
      'core.chat.fork': inMain,
    },
    (_scope, work) => work(),
    {
      route: () => 'daemon',
      platform: () => 'win32',
      workspaceType: () => 'single-repo',
      onChatsChanged: () => undefined,
      daemon: {
        write: async (routed, attempt) => {
          attempt.markReached();
          attempt.markDispatched();
          if (routed.operation === 'core.chat.delete') hooks.beforeDiscard?.();
          const result = await call(
            routed.operation,
            routed.params,
            true,
            lifecycleClientOf(routed),
          );
          if (routed.operation === 'core.chat.create')
            await hooks.onCreated?.(routed.params);
          return result as never;
        },
      },
    },
  );
  commands.setChatLifecycleDaemonProbe(
    chatLifecycleRoutesToDaemon({
      route: () => 'daemon',
      platform: () => 'win32',
      workspaceType: () => 'single-repo',
    }),
  );
  const port = {} as never;
  jest.spyOn(chatState, 'getChatStateCommandPort').mockReturnValue(port);
  jest
    .spyOn(desktopRuntime, 'getActiveDesktopRuntime')
    .mockReturnValue({} as never);
  jest
    .spyOn(commands, 'createChatCommandDispatchOptions')
    .mockImplementation((_port, _dispatcher, caller) => ({
      port,
      daemonOnly: true,
      caller,
      instruction: (name, params, options): Promise<unknown> =>
        lifecycle[name as 'core.chat.create'](params, {
          requestId: options.metadata.idempotencyKey,
          caller: options.caller,
          metadata: options.metadata,
          signal: new AbortController().signal,
        }),
    }));
  canopyRoute.setDaemonAutomationRunSend(async (send) => {
    hooks.beforeSend?.();
    await automation(send.request, {
      beforeCommit: send.beforeCommit,
      savedApprovalMode: 'ask',
      afterSend: hooks.afterSend,
      beforeLaunch: hooks.beforeLaunch,
      watch: send.watch,
    });
  });
}

type SendParams = Parameters<
  Parameters<typeof canopyRoute.createDaemonAutomationRunSend>[0]['send']
>[0];

function sendWith(
  { worktree }: Harness,
  send: Parameters<typeof canopyRoute.createDaemonAutomationRunSend>[0]['send'],
): void {
  canopyRoute.setDaemonAutomationRunSend(
    canopyRoute.createDaemonAutomationRunSend({
      hasRuntime: () => true,
      send,
      findWorkerRoot: () => Promise.resolve({ id: 'root-a' }),
      resolveCwd: () => worktree,
      approvalRevision: () => 0,
      route: () => 'daemon',
      platform: () => 'win32',
      servesBilling: () => Promise.resolve(false),
    }),
  );
}

const start = async (
  run: typeof RUN = RUN,
  beforeCommit?: () => void,
  starter: {
    readonly botModeOrigins?: (typeof REQUEST)['botModeOrigins'];
    readonly authorStarterRecorded: boolean;
  } = ORDINARY,
): Promise<Sent | undefined> => {
  const { botModeOrigins, authorStarterRecorded } = starter;
  const ids = automationSendIds(run.runId, 'create', 'codex');
  const { userMessageId } = ids;
  const sent = await startAutomationChatInCoreDaemon(
    {
      ...REQUEST,
      botModeOrigins,
      userMessageId,
      nativeAutomationRunInputId: userMessageId,
    },
    { executionContext: 'personal', beforeCommit },
    { ...PLAIN, authorStarterRecorded },
    {
      chatId: ids.tabId,
      createCommandId: ids.createTabCommandId,
      inNewWorktree: run.inNewWorktree,
    },
  );
  return sent && { chatId: sent.chatId, userMessageId };
};

async function started(run?: typeof RUN): Promise<Sent> {
  const sent = await start(run);
  if (!sent) throw new Error('Expected the chat to start in core-daemon.');
  return sent;
}

async function tabs({ stored }: Harness): Promise<{
  readonly active: string;
  readonly ids: readonly string[];
}> {
  const { tabsFile } = JSON.parse((await stored()).all) as {
    tabsFile: { activeTabId: string; tabs: readonly { id: string }[] };
  };
  return {
    active: tabsFile.activeTabId,
    ids: tabsFile.tabs.map(({ id }) => id),
  };
}

async function messages({ call }: Harness, chatId: string): Promise<string[]> {
  const page = (await call(
    'core.chat.transcript.page',
    { scope: { workspaceId: PROJECT, worktreeId: WORKTREE, chatId } },
    true,
  )) as { readonly messages: readonly { readonly id: string }[] };
  return page.messages.flatMap(({ id }) =>
    id.startsWith('daemon-turn-timer-') ? [] : [id],
  );
}

async function failure(sent: Promise<unknown>): Promise<unknown> {
  return sent.then(
    () => {
      throw new Error('Expected the send to fail.');
    },
    (error: unknown) => error,
  );
}

const newWorktreeHolds = (chatId?: string): void => {
  jest.spyOn(tasks, 'readTaskChatTargets').mockResolvedValue({
    tabCount: chatId === undefined ? 0 : 1,
    targets:
      chatId === undefined
        ? []
        : [
            {
              chatId,
              title: 'New chat',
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
            },
          ],
  });
};

async function holdInCoreDaemon({ dataRoot }: Harness): Promise<void> {
  await writeFile(
    join(dataRoot, 'automation-rollback-holds.json'),
    JSON.stringify({
      version: 1,
      entries: [{ scheduleId: 'schedule-1', pipelineIds: [] }],
    }),
  );
}

async function closeOpenChat({ call }: Harness): Promise<void> {
  await call(
    'core.chat.delete',
    {
      projectId: PROJECT,
      worktreeId: WORKTREE,
      commandId: 'close-open-chat',
      action: {
        type: 'chat.close_tab',
        tabId: OPEN_CHAT,
        mode: 'discard_empty',
      },
      _meta: { idempotencyKey: 'close-open-chat' },
    },
    true,
  );
}

async function removeWorktree({ call }: Harness): Promise<unknown> {
  const createdAt = '2026-12-26T00:00:00.000Z';
  const snapshot = daemonChatSnapshot(
    (await call(
      'core.chat.snapshot.get',
      { scope: { workspaceId: PROJECT, worktreeId: WORKTREE } },
      true,
    )) as never,
  );
  jest.spyOn(worktreeRows, 'readWorkspaceWorktreesDetailed').mockResolvedValue({
    authority: 'ok',
    worktrees: [
      {
        uuid: WORKTREE,
        displayName: 'scheduled',
        createdAt,
        creation: { checkouts: [] },
      },
    ],
  } as never);
  jest.spyOn(autoArchive, 'isAutoArchiveRuntimeBusy').mockResolvedValue(false);
  jest
    .spyOn(desktopRuntime, 'getActiveDesktopRuntimeIfAccepting')
    .mockReturnValue({
      queryChatStateForLegacyIpc: () =>
        Promise.resolve({ legacyResult: { ...snapshot, queue: [] } }),
    } as never);
  return assertUntouchedAutomationWorktree(
    {
      workspaceId: PROJECT,
      worktreeId: WORKTREE,
      expectedCreatedAt: createdAt,
      checkoutStartCommits: new Map(),
    },
    'single-repo',
  );
}

const NEW_WORKTREE_RUN = { ...RUN, inNewWorktree: true };
const KEPT = 'Cannot rule out personal work in the scheduled worktree.';

function registerRemovalCases(): void {
  it.each(['the message', 'the schedule'])(
    'a new worktree nobody opened can be removed after core-daemon or a hold refuses %s',
    async (refused) => {
      routeTo('daemon');
      newWorktreeHolds();
      await withHostSendHarness(async (harness) => {
        throughDaemon(harness);
        await closeOpenChat(harness);
        await holdInCoreDaemon(harness);
        const error = await failure(
          start(NEW_WORKTREE_RUN, () => {
            if (refused === 'the schedule') throw HELD;
          }),
        );
        expect(isRefusedFirstMessage(error)).toBe(true);
        expect((await tabs(harness)).ids).toEqual([]);
        await expect(removeWorktree(harness)).resolves.toBeInstanceOf(Function);
      });
    },
  );

  it.each([
    ['can be removed when its message was lost before it was saved', false],
    ['stays when its message was saved and only the answer was lost', true],
  ])('a new worktree nobody opened %s', async (_name, saved) => {
    routeTo('daemon');
    newWorktreeHolds();
    await withHostSendHarness(async (harness) => {
      throughDaemon(
        harness,
        saved ? { afterSend: lost } : { beforeSend: lost },
      );
      await closeOpenChat(harness);
      const error = await failure(start(NEW_WORKTREE_RUN));
      expect(error).toBeInstanceOf(CanopyOutcomeUnknownError);
      expect(isRefusedFirstMessage(error)).toBe(false);
      expect(isNewChatRemoved(error)).toBe(!saved);
      expect((await tabs(harness)).ids).toHaveLength(saved ? 1 : 0);
      const removal = expect(removeWorktree(harness));
      if (saved) await removal.rejects.toThrow(KEPT);
      else await removal.resolves.toBeInstanceOf(Function);
    });
  });

  it.each(['the message', 'the schedule'])(
    'a new worktree a window has open keeps an empty chat and stays when %s is refused',
    async (refused) => {
      routeTo('daemon');
      newWorktreeHolds(OPEN_CHAT);
      await withHostSendHarness(async (harness) => {
        throughDaemon(harness);
        await holdInCoreDaemon(harness);
        const error = await failure(
          start(NEW_WORKTREE_RUN, () => {
            if (refused === 'the schedule') throw HELD;
          }),
        );
        expect(isRefusedFirstMessage(error)).toBe(true);
        const { ids } = await tabs(harness);
        expect(ids).toHaveLength(1);
        expect(ids[0] === OPEN_CHAT).toBe(refused === 'the schedule');
        await expect(removeWorktree(harness)).rejects.toThrow(KEPT);
      });
    },
  );
}

function registerNewChatCases(): void {
  it.each([
    ['its author has no recorded starter', [], false, 'unknown'],
    ['no list of Bots came with it', undefined, true, 'unknown'],
    ['the list that came with it cannot be read', 'floor', true, 'unknown'],
    ['a Bot started it', ['bot_01aaaaaaaaaaaaaaaaaaaaaaaa'], true, 'bot'],
  ] as const)(
    'starts one turn in a new chat in core-daemon with only the recorded Bots when %s',
    async (_name, botModeOrigins, authorStarterRecorded, starter) => {
      const { main } = routeTo('daemon');
      await withHostSendHarness(async (harness) => {
        throughDaemon(harness);
        const { tabId, userMessageId } = automationSendIds(
          RUN.runId,
          'create',
          'codex',
        );
        await expect(
          start(RUN, undefined, { botModeOrigins, authorStarterRecorded }),
        ).resolves.toEqual({ chatId: tabId, userMessageId });
        const turn = await boundTurn(harness.binds, userMessageId);
        expect(turn.scope.chatId).toBe(tabId);
        expect(harness.binds).toHaveLength(1);
        const { tabsFile } = await harness.repository.getState(
          { projectId: PROJECT, worktreeId: WORKTREE },
          { chatIds: [tabId] },
        );
        expect(tabsFile.tabs.map(({ id }) => id)).toEqual([OPEN_CHAT, tabId]);
        const tab = tabsFile.tabs.find(({ id }) => id === tabId);
        const saved = tab?.messages.find(({ id }) => id === userMessageId);
        expect(saved?.role).toBe('user');
        expect(saved?.botModeOrigins).toEqual(
          authorStarterRecorded ? botModeOrigins : undefined,
        );
        expect(chatTurnStarter(tab, userMessageId)).toBe(starter);
        expect(main).not.toHaveBeenCalled();
      });
    },
  );

  it('a create whose answer is lost stays unknown when its second try is refused', async () => {
    routeTo('daemon');
    await withHostSendHarness(async (harness) => {
      let held = false;
      throughDaemon(harness, {
        onCreated: () => {
          held = true;
          lost();
        },
      });
      const error = await failure(
        start(RUN, () => {
          if (held) throw HELD;
        }),
      );
      expect(error).toBeInstanceOf(CanopyOutcomeUnknownError);
      expect(isRefusedFirstMessage(error)).toBe(false);
      expect((await tabs(harness)).ids).toEqual([OPEN_CHAT]);
      expect(harness.binds).toEqual([]);
    });
  });

  it('a run whose create is never answered fails, starts nothing and leaves no empty chat', async () => {
    const { main } = routeTo('daemon');
    await withHostSendHarness(async (harness) => {
      throughDaemon(harness, { onCreated: lost });
      const error = await failure(start());
      expect(isRefusedFirstMessage(error)).toBe(false);
      expect((await tabs(harness)).ids).toEqual([OPEN_CHAT]);
      expect([harness.binds, main.mock.calls]).toEqual([[], []]);
    });
  });

  it('a first message lost before it was saved leaves no empty chat, also when the first answer to the clean-up is lost', async () => {
    const { main } = routeTo('daemon');
    await withHostSendHarness(async (harness) => {
      let discards = 0;
      throughDaemon(harness, {
        beforeSend: lost,
        beforeDiscard: () => {
          discards += 1;
          if (discards === 1) lost();
        },
      });
      const error = await failure(start());
      expect(isRefusedFirstMessage(error)).toBe(false);
      expect((await tabs(harness)).ids).toEqual([OPEN_CHAT]);
      expect([harness.binds, main.mock.calls]).toEqual([[], []]);
    });
  });

  it('a create, a message and a second try that arrive after the clean-up make no chat and run nothing', async () => {
    const { main } = routeTo('daemon');
    await withHostSendHarness(async (harness) => {
      const creates: unknown[] = [];
      const late: SendParams[] = [];
      throughDaemon(harness, {
        onCreated: (params) => {
          creates.push(params);
        },
      });
      sendWith(harness, (params) => {
        late.push(params);
        return Promise.reject(new CanopyOutcomeUnknownError());
      });
      await failure(start());
      expect((await tabs(harness)).ids).toEqual([OPEN_CHAT]);
      expect(late.length).toBeGreaterThan(1);
      const cleaned = await harness.revision();
      await harness.call('core.chat.create', creates[0], true);
      for (const params of late)
        await expect(
          harness.call('core.chat.message.send', params, true),
        ).resolves.toMatchObject({ outcome: 'not_found' });
      throughDaemon(harness);
      await failure(start());
      expect(await harness.revision()).toBe(cleaned);
      expect((await tabs(harness)).ids).toEqual([OPEN_CHAT]);
      expect([harness.binds, main.mock.calls]).toEqual([[], []]);
    });
  });

  it('a message whose answer is lost once is saved once and starts one turn', async () => {
    routeTo('daemon');
    await withHostSendHarness(async (harness) => {
      let answers = 0;
      throughDaemon(harness, {
        afterSend: () => {
          answers += 1;
          if (answers === 1) lost();
        },
      });
      const sent = await started();
      await boundTurn(harness.binds, sent.userMessageId);
      expect(answers).toBeGreaterThan(1);
      expect(harness.binds).toHaveLength(1);
      await expect(messages(harness, sent.chatId)).resolves.toHaveLength(2);
      expect((await tabs(harness)).ids).toEqual([OPEN_CHAT, sent.chatId]);
    });
  });

  it('creates the chat behind the open one and starts its turn there, and the same run sent again adds no chat, message or turn', async () => {
    const { main } = routeTo('daemon');
    await withHostSendHarness(async (harness) => {
      throughDaemon(harness);
      await harness.call(
        'core.chat.update',
        {
          projectId: PROJECT,
          worktreeId: WORKTREE,
          commandId: 'activate',
          action: { type: 'chat.activate_tab', tabId: OPEN_CHAT },
          _meta: { idempotencyKey: 'activate' },
        },
        true,
      );
      const sent = await started();
      const turn = await boundTurn(harness.binds, sent.userMessageId);
      expect(turn.scope).toMatchObject({ chatId: sent.chatId });
      const saved = await messages(harness, sent.chatId);
      expect(saved).toEqual([
        `${sent.userMessageId}-automation-info`,
        sent.userMessageId,
      ]);
      await expect(tabs(harness)).resolves.toEqual({
        active: OPEN_CHAT,
        ids: [OPEN_CHAT, sent.chatId],
      });
      await expect(start()).resolves.toEqual(sent);
      await expect(messages(harness, sent.chatId)).resolves.toEqual(saved);
      expect((await tabs(harness)).ids).toEqual([OPEN_CHAT, sent.chatId]);
      expect(harness.binds).toHaveLength(1);
      expect(main).not.toHaveBeenCalled();
    });
  });

  it('a run in plan mode saves plan mode with its new chat and starts its turn with it, never through the app', async () => {
    const { main } = routeTo('daemon');
    await withHostSendHarness(async (harness) => {
      throughDaemon(harness);
      const ids = automationSendIds(RUN.runId, 'create', 'codex');
      const { userMessageId } = ids;
      await expect(
        startAutomationChatInCoreDaemon(
          {
            ...REQUEST,
            planMode: true,
            userMessageId,
            nativeAutomationRunInputId: userMessageId,
          },
          { executionContext: 'personal' },
          PLAIN,
          {
            chatId: ids.tabId,
            createCommandId: ids.createTabCommandId,
            inNewWorktree: false,
          },
        ),
      ).resolves.toEqual({ chatId: ids.tabId });
      const turn = await boundTurn(harness.binds, userMessageId);
      expect(turn.launch?.mode).toMatchObject({ planMode: true });
      const { tabsFile } = JSON.parse((await harness.stored()).all) as {
        tabsFile: { tabs: readonly { id: string; planMode?: boolean }[] };
      };
      expect(tabsFile.tabs.find(({ id }) => id === ids.tabId)?.planMode).toBe(
        true,
      );
      expect(main).not.toHaveBeenCalled();
    });
  });

  it('settings of a schedule are saved in its chat by core-daemon, once when the same run saves them again', async () => {
    routeTo('daemon');
    await withHostSendHarness(async (harness) => {
      throughDaemon(harness);
      const save = (): Promise<void> =>
        saveScheduleChatSettings(
          {
            projectId: PROJECT,
            worktreeId: WORKTREE,
            chatId: OPEN_CHAT,
            userMessageId: 'automation-run-1',
          },
          { planMode: true },
        );
      await save();
      const saved = await harness.revision();
      await save();
      expect(await harness.revision()).toBe(saved);
      const { tabsFile } = JSON.parse((await harness.stored()).all) as {
        tabsFile: { tabs: readonly { id: string; planMode?: boolean }[] };
      };
      expect(tabsFile.tabs.find(({ id }) => id === OPEN_CHAT)?.planMode).toBe(
        true,
      );
    });
  });

  it('a schedule never changes the settings of a Bot chat here', async () => {
    await expect(
      saveScheduleChatSettings(
        {
          projectId: 'app-advisor',
          worktreeId: WORKTREE,
          chatId: OPEN_CHAT,
          userMessageId: 'automation-run-1',
        },
        { planMode: true },
      ),
    ).rejects.toThrow("A schedule cannot change a Bot chat's settings here.");
  });

  it('the model of a schedule is saved in its chat by core-daemon, together with its other settings', async () => {
    routeTo('daemon');
    await withHostSendHarness(async (harness) => {
      throughDaemon(harness);
      const save = (runId: string, model: string): Promise<void> =>
        saveScheduleChatSettings(
          {
            projectId: PROJECT,
            worktreeId: WORKTREE,
            chatId: OPEN_CHAT,
            userMessageId: runId,
          },
          { model, providerType: 'codex', planMode: true },
        );
      const saved = async (): Promise<unknown> => {
        const { tabsFile } = JSON.parse((await harness.stored()).all) as {
          tabsFile: { tabs: readonly { id: string }[] };
        };
        return tabsFile.tabs.find(({ id }) => id === OPEN_CHAT);
      };
      await save('automation-run-1', 'gpt-5.3-codex');
      await expect(saved()).resolves.toMatchObject({
        model: 'gpt-5.3-codex',
        providerType: 'codex',
        planMode: true,
      });
      await save('automation-run-2', 'gpt-6-luna');
      const revision = await harness.revision();
      await save('automation-run-2', 'gpt-6-luna');
      expect(await harness.revision()).toBe(revision);
      await expect(saved()).resolves.toMatchObject({
        model: 'gpt-6-luna',
        modelExplicitlyChosen: true,
        planMode: true,
      });
    });
  });

  it('a run cut off between the create and the message leaves the one chat a second try fills', async () => {
    routeTo('daemon');
    await withHostSendHarness(async (harness) => {
      let creates = 0;
      throughDaemon(harness, {
        beforeDiscard: () => {
          if (creates <= 2) lost();
        },
        onCreated: () => {
          creates += 1;
          if (creates <= 2) lost();
        },
      });
      const error = await failure(start());
      expect(isRefusedFirstMessage(error)).toBe(false);
      const [, made, ...others] = (await tabs(harness)).ids;
      expect([others, harness.binds]).toEqual([[], []]);
      const sent = await started();
      expect(sent.chatId).toBe(made);
      expect((await tabs(harness)).ids).toEqual([OPEN_CHAT, made]);
      await boundTurn(harness.binds, sent.userMessageId);
      expect(harness.binds).toHaveLength(1);
    });
  });

  it("a new worktree's empty starter chat gives way to the run's chat", async () => {
    routeTo('daemon');
    newWorktreeHolds(OPEN_CHAT);
    await withHostSendHarness(async (harness) => {
      throughDaemon(harness);
      const sent = await started({ ...RUN, inNewWorktree: true });
      await boundTurn(harness.binds, sent.userMessageId);
      await expect(tabs(harness)).resolves.toEqual({
        active: sent.chatId,
        ids: [sent.chatId],
      });
    });
  });

  it('a held schedule creates no chat, and one held after the create sends nothing and takes the empty chat away', async () => {
    routeTo('daemon');
    await withHostSendHarness(async (harness) => {
      let held = true;
      throughDaemon(harness, {
        onCreated: () => {
          held = true;
        },
      });
      const guard = (): void => {
        if (held) throw HELD;
      };
      const before = await harness.revision();
      await expect(failure(start(RUN, guard))).resolves.toBe(HELD);
      expect(await harness.revision()).toBe(before);
      held = false;
      const late = failure(start({ ...RUN, runId: 'run-2' }, guard));
      await expect(late).resolves.toBe(HELD);
      expect((await tabs(harness)).ids).toEqual([OPEN_CHAT]);
      expect(harness.binds).toEqual([]);
    });
  });

  it('a first message the background service refuses is reported as refused and leaves no empty chat', async () => {
    const { main } = routeTo('daemon');
    await withHostSendHarness(async (harness) => {
      throughDaemon(harness);
      await holdInCoreDaemon(harness);
      const error = await failure(start());
      expect(error).toMatchObject({
        payload: { details: { reason: 'schedule_held' } },
      });
      expect(isRefusedFirstMessage(error)).toBe(true);
      expect((await tabs(harness)).ids).toEqual([OPEN_CHAT]);
      expect([harness.binds, main.mock.calls]).toEqual([[], []]);
    });
  });

  it('a connection that may not send for the app is refused before a save, and its empty chat goes', async () => {
    const { main } = routeTo('daemon');
    await withHostSendHarness(async (harness) => {
      throughDaemon(harness);
      sendWith(
        harness,
        (params) =>
          harness
            .call('core.chat.message.send', params, false)
            .catch((error: { payload: CanopyErrorPayload }) => {
              throw typedChatDaemonError(new CanopyClientError(error.payload));
            }) as never,
      );
      const error = await failure(start());
      expect(error).toMatchObject({
        payload: { details: { reason: 'host_send_untrusted' } },
      });
      expect(isRefusedFirstMessage(error)).toBe(true);
      expect((await tabs(harness)).ids).toEqual([OPEN_CHAT]);
      expect([harness.binds, main.mock.calls]).toEqual([[], []]);
    });
  });

  it('a first message whose answer never comes is not called refused, and its chat stays', async () => {
    const { main } = routeTo('daemon');
    await withHostSendHarness(async (harness) => {
      throughDaemon(harness, { afterSend: lost });
      const error = await failure(start());
      expect(isRefusedFirstMessage(error)).toBe(false);
      const [, chatId = ''] = (await tabs(harness)).ids;
      await expect(messages(harness, chatId)).resolves.toHaveLength(2);
      expect(main).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['the route is the app', 'main', undefined],
    ['a secret is saved', 'daemon', 'secrets_present'],
    ['saved secrets cannot be read', 'daemon', 'secrets_unread'],
  ] as const)(
    'creates and sends nothing when the app keeps the chat: %s',
    async (_name, picked, secrets) => {
      const { main } = routeTo(picked, secrets);
      jest.spyOn(guardFeed, 'daemonHidesSavedSecrets').mockResolvedValue(false);
      const create = jest.spyOn(commands, 'dispatchTrustedChatCommand');
      await expect(start()).resolves.toBeUndefined();
      expect([create.mock.calls, main.mock.calls]).toEqual([[], []]);
    },
  );

  it('CAN-3166: starts its new Codex chat while a secret is saved, once core-daemon hides the values', async () => {
    const { main } = routeTo('daemon', 'secrets_present');
    const hides = jest
      .spyOn(guardFeed, 'daemonHidesSavedSecrets')
      .mockResolvedValue(false);
    await withHostSendHarness(async (harness) => {
      throughDaemon(harness);
      await expect(start()).resolves.toBeUndefined();
      expect((await tabs(harness)).ids).toEqual([OPEN_CHAT]);
      hides.mockResolvedValue(true);
      const { chatId, userMessageId } = await started();
      await boundTurn(harness.binds, userMessageId);
      expect((await tabs(harness)).ids).toEqual([OPEN_CHAT, chatId]);
      expect(harness.binds).toHaveLength(1);
      expect(main).not.toHaveBeenCalled();
    });
  });

  it('a run cut off by a restart is settled in the chat it made, when its worktree is known', () => {
    const { tabId, userMessageId } = automationSendIds(
      RUN.runId,
      'create',
      undefined,
    );
    const cutOff = (existingWorktreeId?: string): unknown =>
      interruptedSends(
        {
          activities: [
            {
              id: 'schedule-1',
              action: {
                type: 'worktree_prompt',
                workspaceId: PROJECT,
                prompt: 'Write the report',
                purpose: 'scheduled_task',
                ...(existingWorktreeId && { existingWorktreeId }),
              },
            },
          ],
          recentRuns: [
            {
              id: RUN.runId,
              activityId: 'schedule-1',
              status: 'failure',
              recovered: true,
              startedAt: '2026-12-26T00:00:00.000Z',
            } as never,
          ],
        },
        Date.parse('2026-12-26T01:00:00.000Z'),
      );
    expect(cutOff(WORKTREE)).toEqual([
      {
        projectId: PROJECT,
        worktreeId: WORKTREE,
        chatId: tabId,
        userMessageId,
      },
    ]);
    expect(cutOff()).toEqual([]);
  });
}

const STEP_MESSAGE = 'step-message-1';

function stepMessage(
  dispatch: Record<string, unknown> = {},
  provenance: Record<string, unknown> = {},
): ChatSendMessageRequest {
  const sender = {
    kind: 'pipeline',
    executionId: 'execution-1',
    pipelineId: 'workflow-1',
    stepId: 'send',
    automationId: 'schedule-1',
  };
  return {
    projectId: PROJECT,
    worktreeId: WORKTREE,
    chatId: OPEN_CHAT,
    userMessageId: STEP_MESSAGE,
    text: 'Write the report',
    providerType: 'codex',
    model: 'gpt-6-luna',
    deferredToolsAllowed: false,
    initiationSource: 'automation',
    automationName: 'Morning report',
    turnOverride: { version: 1 },
    agentSent: { sender, chatTitle: 'Morning report', projectLabel: 'Send' },
    agentSenderProvenance: {
      version: 1,
      capturedAt: '2026-12-26T09:00:00.000Z',
      acceptedInputId: STEP_MESSAGE,
      sender,
      owner: { kind: 'personal' },
      botModeOrigins: [],
      ...provenance,
    },
    hiddenContext: { kind: 'agent-sender-context', text: 'From a workflow.' },
    automationDispatch: {
      version: 1,
      automationName: 'Morning report',
      presentation: 'background',
      executionContext: 'personal',
      ...dispatch,
    },
  } as never;
}

function personsSchedule(): ScheduledActivity {
  const at = '2026-12-26T00:00:00.000Z';
  const schedule: ScheduledActivity = {
    version: 1,
    id: 'schedule-1',
    name: 'Morning report',
    enabled: true,
    schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
    action: {
      type: 'worktree_pipeline',
      target: { kind: 'global' },
      pipelineId: 'workflow-1',
      pipelineSource: 'user',
      pipelineName: 'Morning report',
      inputs: { text: 'Write the report' },
    },
    createdAt: at,
    updatedAt: at,
    failureCount: 0,
  };
  notePersonCreated(schedule, { personEditor: true });
  return schedule;
}

async function deliver(
  attempt = new AgentChatSendAttempt(STEP_MESSAGE),
): Promise<{
  readonly attempt: AgentChatSendAttempt;
  readonly outcome?: ScheduleMessageOutcome;
  readonly error?: unknown;
}> {
  const message = stepMessage();
  const own = scheduleMessageOf(message);
  if (!own) throw new Error("Expected the schedule's own message.");
  try {
    const outcome = await sendScheduleMessageInCoreDaemon(
      message,
      own,
      {} as never,
      attempt,
      false,
    );
    return { attempt, outcome };
  } catch (error) {
    return { attempt, error };
  }
}

const inChat = async (harness: Harness): Promise<string[]> =>
  (await messages(harness, OPEN_CHAT)).filter((id) =>
    id.startsWith(STEP_MESSAGE),
  );

function chatIsRead(harness: Harness): void {
  jest
    .spyOn(messageLookup, 'findDaemonChatMessage')
    .mockImplementation(async (_target, id) =>
      (await inChat(harness)).includes(id) ? { kind: 'saved' } : undefined,
    );
  jest
    .spyOn(committed, 'readCommittedChatTurns')
    .mockImplementation(async () => {
      const attempt = await harness.attempt(STEP_MESSAGE);
      const { tabsFile } = JSON.parse((await harness.stored()).all) as {
        tabsFile: unknown;
      };
      return {
        tabsFile,
        launchAttempts: attempt ? [attempt] : [],
      } as never;
    });
  jest
    .spyOn(outcomes.electronDaemonTurnReads, 'transcript')
    .mockImplementation(async (_scope, chatId) => {
      const { tabsFile } = JSON.parse((await harness.stored()).all) as {
        tabsFile: { tabs: readonly { id: string; messages: never }[] };
      };
      return tabsFile.tabs.find(({ id }) => id === chatId)?.messages ?? [];
    });
  jest
    .spyOn(outcomes.electronDaemonTurnReads, 'holdsMessage')
    .mockImplementation(async (_scope, chatId, messageId) =>
      (await messages(harness, chatId)).includes(messageId),
    );
  jest
    .spyOn(unstarted, 'endUnstartedSend')
    .mockImplementation(async ({ chatId, userMessageId }) => {
      const answer = (await harness.leased('core.chat.send.supersede', {
        scope: { workspaceId: PROJECT, worktreeId: WORKTREE },
        chatId,
        commandId: chatSendCommandId(chatId, userMessageId, (input) =>
          createHash('sha256').update(input).digest('hex'),
        ),
        endUnstarted: { messageId: userMessageId },
      })) as { readonly unstarted?: unstarted.UnstartedSendEnd };
      return answer.unstarted ?? 'never_saved';
    });
}

function schedulesAre(...schedules: ScheduledActivity[]): void {
  jest
    .spyOn(senderContext, 'revalidateAgentSenderRequest')
    .mockResolvedValue(undefined);
  jest
    .spyOn(getAutomationsService(), 'allActivities')
    .mockResolvedValue(schedules);
}

const SAVED = [`${STEP_MESSAGE}-automation-info`, STEP_MESSAGE];

interface ReplyStep {
  readonly answer: (
    signal?: AbortSignal,
  ) => ReturnType<typeof runWaitForAgentReplyHostAction>;
  readonly pinned: () => Promise<unknown>;
  readonly chatChanged: () => void;
  readonly close: () => Promise<void>;
}

async function replyStepOf(harness: Harness): Promise<ReplyStep> {
  const scope = { projectId: PROJECT, worktreeId: WORKTREE };
  const target = { ...scope, chatId: OPEN_CHAT };
  const artifactsDir = await mkdtemp(join(tmpdir(), 'canopy-reply-step-'));
  const committedTurns = async (): ReturnType<
    typeof committed.readCommittedChatTurns
  > => {
    const { tabsFile, runtimeByChatId } = await harness.repository.getState(
      scope,
      { chatIds: [OPEN_CHAT] },
    );
    return {
      revision: await harness.revision(),
      tabsFile,
      runtimeByChatId,
      archivedTabs: [],
      ...readLaunchAttempts(
        await harness.repository.getTurnLaunchAttempts(scope),
      ),
    };
  };
  jest
    .spyOn(outcomes.electronDaemonTurnReads, 'committed')
    .mockImplementation(committedTurns);
  const listeners = new Set<() => void>();
  jest
    .spyOn(turnEnds, 'onDaemonChatScopeChanged')
    .mockImplementation((_scope, listener) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    });
  jest.spyOn(hostTasks, 'resolveTask').mockResolvedValue({
    target: {
      kind: 'project',
      projectId: PROJECT,
      taskId: WORKTREE,
      workspaceType: 'single-repo',
    },
    scope: null,
  });
  jest.spyOn(chatTarget, 'resolveAuthorizedChatRead').mockResolvedValue({
    scope: { workspaceId: PROJECT, worktreeId: WORKTREE, chatId: OPEN_CHAT },
  } as unknown as chatTarget.AuthorizedChatRead);
  jest
    .spyOn(turnReply, 'readTurnReply')
    .mockImplementation((_address, turnId) =>
      readRecordedReply(
        harness.repository,
        target,
        turnId,
        new AbortController().signal,
        async () => {
          const state = await committedTurns();
          const tab = state?.tabsFile.tabs.find(({ id }) => id === OPEN_CHAT);
          return (
            state !== null &&
            tab !== undefined &&
            launchedTurnState(state, tab, turnId, Date.now) === 'ended'
          );
        },
      ),
    );
  return {
    answer: (signal = new AbortController().signal) =>
      runWaitForAgentReplyHostAction(
        {
          chat: {
            kind: 'project',
            projectId: PROJECT,
            taskId: WORKTREE,
            chatId: OPEN_CHAT,
          },
          messageId: STEP_MESSAGE,
          replyTimeoutMinutes: 0.25,
        },
        {
          executionId: 'execution-1',
          jobId: 'chat',
          stepId: 'reply',
          attempt: 1,
          iteration: 0,
          idempotencyKey: 'reply-step',
        },
        { assertTargetOwner: () => Promise.resolve() },
        signal,
        {
          deadlineAt: Date.now() + 10 * 60_000,
          artifactsDir,
          registerTimeoutFinalizer: () => undefined,
        },
      ),
    pinned: async () =>
      JSON.parse(
        await readFile(join(artifactsDir, 'binding.json'), 'utf8').catch(
          () => 'null',
        ),
      ) as unknown,
    chatChanged: () => {
      for (const listener of listeners) listener();
    },
    close: () => rm(artifactsDir, { recursive: true, force: true }),
  };
}

async function untilTrue(check: () => Promise<boolean>): Promise<void> {
  for (let tries = 0; tries < 500; tries += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for the chat');
}

const readSavedSecrets = canopyRoute.savedSecretsKeepInMain;

const FULL_ACCESS_CHAT = {
  projectId: PROJECT,
  worktreeId: WORKTREE,
  chatId: 'full-access-chat',
};

async function besideFullAccessChat(
  run: (folder: string, valuesPath: string, root: string) => Promise<void>,
  secret?: Record<string, string>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'canopy-schedule-secrets-'));
  const secrets = agentSecretsDirUnder(root);
  jest.spyOn(paths, 'getDataDir').mockReturnValue(root);
  jest
    .spyOn(paths, 'getAgentSecretAmbientEnvDir')
    .mockReturnValue(join(secrets, 'ambient'));
  jest
    .spyOn(canopyRoute, 'savedSecretsKeepInMain')
    .mockImplementation(readSavedSecrets);
  const store = new ChatSecretStore({
    filePath: (): string => join(secrets, 'chat-secrets.json'),
    auditFilePath: (): string => join(secrets, 'audit.jsonl'),
    encryption: {
      available: (): boolean => secret !== undefined,
      encrypt: (text): Buffer => Buffer.from(text),
      decrypt: (ciphertext): string => ciphertext.toString(),
    },
  });
  setChatSecretStoreForTests(store);
  resetDesktopExecutionSecretsForTests();
  try {
    if (secret) await store.put(FULL_ACCESS_CHAT, secret);
    const open = await openClaudeAmbientSecretEnv({
      scope: FULL_ACCESS_CHAT,
      getApprovalMode: () => 'full-access',
      platform: 'linux',
    });
    if (!open) throw new Error('Expected an open Full access session.');
    await run(dirname(open.valuesPath), open.valuesPath, root);
    await open.dispose();
  } finally {
    setChatSecretStoreForTests(null);
    resetAmbientSecretEnvForTests();
    await rm(root, { recursive: true, force: true });
  }
}

function registerFullAccessCases(): void {
  it('CAN-9908: core-daemon gets a scheduled message while a Full access chat without a secret is open in the app', async () => {
    routeTo('daemon');
    schedulesAre(personsSchedule());
    const daemon = jest.fn(() => Promise.resolve());
    canopyRoute.setDaemonAutomationRunSend(daemon);
    jest
      .spyOn(messageLookup, 'findDaemonChatMessage')
      .mockResolvedValue(undefined);
    await besideFullAccessChat(async (folder) => {
      await expect(deliver()).resolves.toMatchObject({ outcome: 'sent' });
      expect(daemon).toHaveBeenCalledTimes(1);
      jest.spyOn(guardFeed, 'daemonHidesSavedSecrets').mockResolvedValue(false);
      await writeFile(join(folder, 'values.sh'), "export KEY='value'\n");
      await expect(deliver()).resolves.toMatchObject({ outcome: 'app' });
      expect(daemon).toHaveBeenCalledTimes(1);
    });
  });

  it("CAN-3166: beside a Full access chat that has a secret, a scheduled message is sent only when core-daemon hides it, which covers what the chat's file holds", async () => {
    const value = 'sk-beside-full-access-0001';
    routeTo('daemon');
    schedulesAre(personsSchedule());
    const daemon = jest.fn(() => Promise.resolve());
    canopyRoute.setDaemonAutomationRunSend(daemon);
    jest
      .spyOn(messageLookup, 'findDaemonChatMessage')
      .mockResolvedValue(undefined);
    await besideFullAccessChat(
      async (_folder, valuesPath, root) => {
        const written = await readFile(valuesPath, 'utf8');
        expect(written).toContain(value);
        const guard = createDaemonSecretGuard(root);
        guard.sync(
          {
            epoch: '55555555-5555-4555-8555-555555555555',
            ...(await getChatSecretStore().guardState()),
          },
          'app',
        );
        const shown = daemonSecretHiding(
          { guard, app: {} as never },
          { projectId: PROJECT, worktreeId: WORKTREE, chatId: OPEN_CHAT },
          root,
        )(written)?.value;
        expect(shown).toContain('STRIPE_SECRET_KEY');
        expect(shown).not.toContain(value);

        const hides = jest
          .spyOn(guardFeed, 'daemonHidesSavedSecrets')
          .mockResolvedValue(false);
        await expect(deliver()).resolves.toMatchObject({ outcome: 'app' });
        expect(daemon).not.toHaveBeenCalled();
        hides.mockResolvedValue(true);
        await expect(deliver()).resolves.toMatchObject({ outcome: 'sent' });
        expect(daemon).toHaveBeenCalledTimes(1);
      },
      { STRIPE_SECRET_KEY: value },
    );
  });

  it('CAN-9908: an open Full access chat without a secret counts as no saved secret, and any other file beside it does', async () => {
    await besideFullAccessChat(async (folder) => {
      const read = (): ReturnType<typeof readSavedSecrets> =>
        readSavedSecrets({
          projectId: PROJECT,
          worktreeId: WORKTREE,
          chatId: OPEN_CHAT,
        });
      await expect(read()).resolves.toBeUndefined();
      await writeFile(join(dirname(folder), 'left-behind'), '');
      await expect(read()).resolves.toBe('secrets_present');
    });
  });
}

function registerWorkflowMessageCases(): void {
  it("a person's own message from its schedule's workflow is saved once with its notice, and core-daemon runs it as a turn no Bot started", async () => {
    const { main } = routeTo('daemon');
    schedulesAre(personsSchedule());
    await withHostSendHarness(async (harness) => {
      throughDaemon(harness);
      chatIsRead(harness);
      const { attempt, outcome } = await deliver();
      expect(outcome).toBe('sent');
      await boundTurn(harness.binds, STEP_MESSAGE);
      expect(attempt.reached).toBe('saved');
      await expect(inChat(harness)).resolves.toEqual(SAVED);
      await expect(harness.starter(STEP_MESSAGE)).resolves.toBe('ordinary');
      expect(main).not.toHaveBeenCalled();
      await expect(deliver()).resolves.toMatchObject({
        outcome: 'already_there',
      });
      await expect(inChat(harness)).resolves.toEqual(SAVED);
      expect(harness.binds).toHaveLength(1);
    });
  });

  it("CAN-3166: a schedule's run that paused while its message was cut off gets the reply of the turn that resumed it", async () => {
    routeTo('daemon');
    schedulesAre(personsSchedule());
    await withHostSendHarness(
      async (harness) => {
        throughDaemon(harness);
        chatIsRead(harness);
        const step = await replyStepOf(harness);
        const stateOf = async (id: string): Promise<unknown> =>
          ((await harness.attempt(id)) as { state?: unknown } | undefined)
            ?.state;
        const savedTab = async (): Promise<
          Parameters<typeof buildTrustedAutoResume>[0]
        > => {
          const { tabsFile } = await harness.repository.getState(
            { projectId: PROJECT, worktreeId: WORKTREE },
            { chatIds: [OPEN_CHAT] },
          );
          const tab = tabsFile.tabs.find(({ id }) => id === OPEN_CHAT);
          if (!tab) throw new Error('Expected the chat');
          return tab;
        };
        try {
          await expect(deliver()).resolves.toMatchObject({ outcome: 'sent' });
          await boundTurn(harness.binds, STEP_MESSAGE);
          await untilTrue(
            async () => (await stateOf(STEP_MESSAGE)) === 'accepted',
          );
          const pause = new AbortController();
          const paused = step.answer(pause.signal).catch(() => 'paused');
          await untilTrue(async () => (await step.pinned()) !== null);
          await expect(step.pinned()).resolves.toEqual({
            chatId: OPEN_CHAT,
            messageId: STEP_MESSAGE,
            turnId: STEP_MESSAGE,
          });
          pause.abort();
          await expect(paused).resolves.toBe('paused');
          await harness.restart();
          await harness.call(
            'core.chat.snapshot.get',
            { scope: { workspaceId: PROJECT, worktreeId: WORKTREE } },
            true,
          );
          expect((await savedTab()).interruptedTurns).toEqual({
            [STEP_MESSAGE]: {},
          });
          const reply = step.answer();
          const { text, autoResume } = buildTrustedAutoResume(
            await savedTab(),
            'app_shutdown',
          );
          expect(autoResume.resumesUserMessageId).toBe(STEP_MESSAGE);
          await harness.route(
            request('m-resume', {
              text,
              autoResume,
              approvalMode: 'ask',
              resumesInterruptedTurn: true,
            }),
            { trusted: { feature: 'usage-resume', initiator: 'local' } },
          );
          await boundTurn(harness.binds, 'm-resume');
          await harness.emit('m-resume', [
            {
              threadId: 'thread-1',
              turnId: 'turn-1',
              type: 'item.completed',
              item: {
                id: 'reply-1',
                type: 'agent_message',
                text: 'The report is ready.',
              },
            },
            {
              threadId: 'thread-1',
              turnId: 'turn-1',
              type: 'turn.completed',
              usage: {
                input_tokens: 1,
                cached_input_tokens: 0,
                output_tokens: 1,
              },
            },
          ]);
          harness.finish('m-resume');
          await untilTrue(async () => (await stateOf('m-resume')) === 'ended');
          step.chatChanged();
          await expect(reply).resolves.toMatchObject({
            status: 'success',
            outputs: {
              reply_state: 'completed',
              turn_id: STEP_MESSAGE,
              reply_text: 'The report is ready.',
            },
          });
        } finally {
          await step.close();
        }
      },
      { savesRunEnds: true },
    );
  }, 60_000);

  it('a message whose answer is lost once is saved once and runs once', async () => {
    routeTo('daemon');
    schedulesAre(personsSchedule());
    await withHostSendHarness(async (harness) => {
      let answers = 0;
      throughDaemon(harness, {
        afterSend: () => {
          answers += 1;
          if (answers === 1) lost();
        },
      });
      chatIsRead(harness);
      const { attempt, outcome } = await deliver();
      expect([outcome, attempt.reached]).toEqual(['sent', 'saved']);
      await boundTurn(harness.binds, STEP_MESSAGE);
      expect(answers).toBeGreaterThan(1);
      await expect(inChat(harness)).resolves.toEqual(SAVED);
      expect(harness.binds).toHaveLength(1);
    });
  });

  it('a message whose answer never comes is not called unsent, and a run that goes on after a restart adds no second copy', async () => {
    routeTo('daemon');
    schedulesAre(personsSchedule());
    await withHostSendHarness(async (harness) => {
      throughDaemon(harness, { afterSend: lost });
      chatIsRead(harness);
      const { attempt, error } = await deliver();
      expect(error).toBeDefined();
      expect([attempt.reached, attempt.neverSaved]).toEqual(['saved', false]);
      throughDaemon(harness);
      const again = await deliver();
      expect([again.outcome, again.attempt.reached]).toEqual([
        undefined,
        'saved',
      ]);
      await expect(inChat(harness)).resolves.toEqual(SAVED);
      expect(harness.binds).toEqual([]);
    });
  });

  it.each([
    ['only the app restarted', false],
    ['core-daemon restarted too', true],
  ])(
    'a message that was saved while its turn never started is no successful send after %s, and stays in its chat to go on from',
    async (_name, restarts) => {
      routeTo('daemon');
      schedulesAre(personsSchedule());
      await withHostSendHarness(async (harness) => {
        throughDaemon(harness, {
          beforeLaunch: () => Promise.reject(new Error('The app is gone.')),
        });
        chatIsRead(harness);
        await deliver();
        await expect(inChat(harness)).resolves.toEqual(SAVED);
        if (restarts) await harness.restart();
        throughDaemon(harness);
        for (const schedules of [[personsSchedule()], []]) {
          schedulesAre(...schedules);
          const { attempt, outcome, error } = await deliver();
          expect([outcome, attempt.reached]).toEqual([undefined, 'saved']);
          expect(error).toBeInstanceOf(Error);
          expect(attempt.neverSaved).toBe(false);
        }
        await expect(inChat(harness)).resolves.toEqual(SAVED);
        const { all } = await harness.stored();
        expect(all.split('"text":"Write the report"')).toHaveLength(2);
        expect(all).toContain(`"interruptedTurns":{"${STEP_MESSAGE}":`);
        expect(harness.binds).toEqual([]);
      });
    },
  );

  const IN_THE_APP = {
    host: 'electron_main',
    launchRequestId: 'launch-1',
    intentDigest: 'digest-1',
    turnRunId: 'turn-1',
  };

  it.each<[string, readonly object[], ScheduleMessageOutcome | undefined]>([
    [
      'began and was cut off later',
      [{ state: 'ended', outcome: 'interrupted', acceptedRevision: 3 }],
      'already_there',
    ],
    ['runs', [{ state: 'accepted', acceptedRevision: 3 }], 'already_there'],
    ['ended', [{ state: 'ended', outcome: 'completed' }], 'already_there'],
    ['was refused', [{ state: 'rejected' }], undefined],
    [
      'was cut off before the agent had it',
      [{ state: 'ended', outcome: 'interrupted' }],
      undefined,
    ],
    ['was taken up and never got further', [{ state: 'claimed' }], undefined],
    [
      'failed before the agent had it',
      [{ state: 'ended', outcome: 'failed' }],
      undefined,
    ],
    [
      'the app took up and could not hand to its agent',
      [
        {
          state: 'ended',
          outcome: 'failed',
          acceptedRevision: 3,
          promptNotHandedOver: true,
          claim: IN_THE_APP,
        },
      ],
      undefined,
    ],
    [
      'the app took up while its agent never answered',
      [{ state: 'accepted', acceptedRevision: 3, claim: IN_THE_APP }],
      undefined,
    ],
    [
      'the app ran until it failed',
      [
        {
          state: 'ended',
          outcome: 'failed',
          acceptedRevision: 3,
          promptAcceptedKey: 'launch-1',
          claim: IN_THE_APP,
        },
      ],
      'already_there',
    ],
    [
      'began before a later try was refused',
      [
        { state: 'rejected', admissionGeneration: 2 },
        { state: 'ended', outcome: 'failed', acceptedRevision: 3 },
      ],
      'already_there',
    ],
    ['left no record', [], undefined],
  ])(
    'a message found in its chat counts as sent only when its turn began: one that %s',
    async (_name, records, expected) => {
      routeTo('daemon');
      schedulesAre(personsSchedule());
      const daemon = jest.fn(() => Promise.resolve());
      canopyRoute.setDaemonAutomationRunSend(daemon);
      jest
        .spyOn(messageLookup, 'findDaemonChatMessage')
        .mockResolvedValue({ kind: 'saved' });
      jest.spyOn(unstarted, 'endUnstartedSend').mockResolvedValue('unchanged');
      jest
        .spyOn(outcomes.electronDaemonTurnReads, 'transcript')
        .mockResolvedValue([]);
      jest.spyOn(committed, 'readCommittedChatTurns').mockResolvedValue({
        tabsFile: { tabs: [] },
        launchAttempts: records.map((record) => ({
          chatId: OPEN_CHAT,
          messageId: STEP_MESSAGE,
          admissionGeneration: 1,
          ...record,
        })),
      } as never);
      const { attempt, outcome } = await deliver();
      expect(outcome).toBe(expected);
      expect(attempt.reached).toBe(expected ? 'main' : 'saved');
      expect(daemon).not.toHaveBeenCalled();
    },
  );

  it('a message whose turn is just starting is reported only once its agent has it', async () => {
    routeTo('daemon');
    schedulesAre(personsSchedule());
    jest
      .spyOn(messageLookup, 'findDaemonChatMessage')
      .mockResolvedValue({ kind: 'saved' });
    jest.spyOn(unstarted, 'endUnstartedSend').mockResolvedValue('unchanged');
    jest
      .spyOn(outcomes.electronDaemonTurnReads, 'transcript')
      .mockResolvedValue([]);
    const turns = (record: object): never =>
      ({
        tabsFile: { tabs: [] },
        launchAttempts: [
          {
            chatId: OPEN_CHAT,
            messageId: STEP_MESSAGE,
            admissionGeneration: 1,
            ...record,
          },
        ],
      }) as never;
    const read = jest
      .spyOn(committed, 'readCommittedChatTurns')
      .mockResolvedValueOnce(turns({ state: 'claimed' }))
      .mockResolvedValue(turns({ state: 'accepted', acceptedRevision: 3 }));
    const { outcome } = await deliver();
    expect(outcome).toBe('already_there');
    expect(read).toHaveBeenCalledTimes(2);
  });

  const row = (
    id: string,
    role: 'user' | 'assistant' | 'system',
    blocks: readonly object[] = [{ type: 'text', text: id }],
  ): object => ({ id, role, timestamp: 1, blocks });
  const PROMPT = row(STEP_MESSAGE, 'user');
  const ENDED = (outcome: string): object => ({
    turnEnds: { [STEP_MESSAGE]: { outcome, endedAt: 2 } },
  });

  it.each<
    [
      string,
      object,
      readonly object[] | Error,
      ScheduleMessageOutcome | undefined,
    ]
  >([
    [
      'the chat holds its reply',
      {},
      [PROMPT, row('a', 'assistant')],
      'already_there',
    ],
    [
      'the chat holds its reply and later turns',
      {},
      [PROMPT, row('a', 'assistant'), row('p', 'user'), row('b', 'assistant')],
      'already_there',
    ],
    [
      'its completed end is saved',
      ENDED('completed'),
      [PROMPT],
      'already_there',
    ],
    [
      'core-daemon noted that the agent took it',
      { lastAcceptedUserMessageId: STEP_MESSAGE },
      [PROMPT],
      'already_there',
    ],
    [
      'only a notice says that it failed',
      ENDED('failed'),
      [
        PROMPT,
        row('e', 'system'),
        row('t', 'system', [{ type: 'turn_timer', startedAt: 1 }]),
      ],
      undefined,
    ],
    [
      'it was cancelled without a reply',
      ENDED('cancelled'),
      [PROMPT],
      undefined,
    ],
    [
      'only a later message has a reply',
      {},
      [PROMPT, row('p', 'user'), row('b', 'assistant')],
      undefined,
    ],
    ['nothing followed it', {}, [PROMPT], undefined],
    ['the chat cannot be read', {}, new Error('away'), undefined],
  ])(
    'once the launch record is gone, the chat says whether the turn of a message began: %s',
    async (_name, tab, messagesInChat, expected) => {
      routeTo('daemon');
      schedulesAre(personsSchedule());
      const daemon = jest.fn(() => Promise.resolve());
      canopyRoute.setDaemonAutomationRunSend(daemon);
      jest
        .spyOn(messageLookup, 'findDaemonChatMessage')
        .mockResolvedValue({ kind: 'saved' });
      jest.spyOn(unstarted, 'endUnstartedSend').mockResolvedValue('unchanged');
      jest.spyOn(committed, 'readCommittedChatTurns').mockResolvedValue({
        tabsFile: { tabs: [{ id: OPEN_CHAT, ...tab }] },
        launchAttempts: [],
        attemptsDropped: true,
      } as never);
      const transcript = jest.spyOn(
        outcomes.electronDaemonTurnReads,
        'transcript',
      );
      if (messagesInChat instanceof Error)
        transcript.mockRejectedValue(messagesInChat);
      else transcript.mockResolvedValue(messagesInChat as never);
      const { attempt, outcome } = await deliver();
      expect(outcome).toBe(expected);
      expect(attempt.reached).toBe(expected ? 'main' : 'saved');
      expect(daemon).not.toHaveBeenCalled();
    },
  );

  it('a message that waits in the queue counts as sent and names its place there', async () => {
    routeTo('daemon');
    schedulesAre(personsSchedule());
    const daemon = jest.fn<Promise<void>, [canopyRoute.AutomationRunSend]>(
      ({ watch }) => {
        watch?.asked({} as never);
        watch?.answered({
          outcome: 'applied',
          revision: 1,
          queued: true,
        } as never);
        return Promise.resolve();
      },
    );
    canopyRoute.setDaemonAutomationRunSend(daemon);
    const found = jest
      .spyOn(messageLookup, 'findDaemonChatMessage')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue({ kind: 'queued', queuedMessageId: 'row-1' });
    for (const expected of ['sent', 'already_there']) {
      const { attempt, outcome } = await deliver();
      expect(outcome).toBe(expected);
      expect(attempt.acceptance).toMatchObject({
        disposition: 'queued',
        queuedMessageId: 'row-1',
      });
    }
    expect(daemon).toHaveBeenCalledTimes(1);
    expect(found).toHaveBeenCalled();
  });

  it.each<
    [
      string,
      readonly (messageLookup.AcceptedChatMessage | Error | undefined)[],
      object | undefined,
    ]
  >([
    [
      'is read a moment later',
      [new Error('away'), { kind: 'queued', queuedMessageId: 'row-1' }],
      { disposition: 'queued', queuedMessageId: 'row-1' },
    ],
    ['cannot be read', [new Error('away')], undefined],
    ['is gone before it ran', [undefined], undefined],
  ])(
    'a message core-daemon queued is never called started while its place %s',
    async (_name, answers, expected) => {
      routeTo('daemon');
      schedulesAre(personsSchedule());
      canopyRoute.setDaemonAutomationRunSend(({ watch }) => {
        watch?.asked({} as never);
        watch?.answered({
          outcome: 'applied',
          revision: 1,
          queued: true,
        } as never);
        return Promise.resolve();
      });
      const last = answers[answers.length - 1];
      const queue = [undefined, ...answers];
      jest
        .spyOn(messageLookup, 'findDaemonChatMessage')
        .mockImplementation(() => {
          const answer = queue.length > 0 ? queue.shift() : last;
          return answer instanceof Error
            ? Promise.reject(answer)
            : Promise.resolve(answer);
        });
      const { attempt, outcome, error } = await deliver();
      expect(outcome).toBe(expected && 'sent');
      expect(attempt.neverSaved).toBe(false);
      if (expected) expect(attempt.acceptance).toMatchObject(expected);
      else
        expect(error).toMatchObject({
          name: 'AgentTurnUnconfirmedError',
          message: expect.stringContaining('could not be confirmed') as string,
        });
    },
  );

  it('a message core-daemon refuses is certainly not sent', async () => {
    routeTo('daemon');
    schedulesAre(personsSchedule());
    await withHostSendHarness(async (harness) => {
      throughDaemon(harness);
      chatIsRead(harness);
      await holdInCoreDaemon(harness);
      const { attempt, error } = await deliver();
      expect(error).toMatchObject({
        message: 'This schedule is on hold, so its message was not sent.',
      });
      expect([attempt.reached, attempt.neverSaved]).toEqual(['refused', true]);
      await expect(inChat(harness)).resolves.toEqual([]);
    });
  });

  it('a chat that changed its owner since the message was written gets nothing', async () => {
    routeTo('daemon');
    schedulesAre(personsSchedule());
    const moved = new Error('This chat has another owner now.');
    jest
      .spyOn(senderContext, 'revalidateAgentSenderRequest')
      .mockRejectedValue(moved);
    await withHostSendHarness(async (harness) => {
      throughDaemon(harness);
      chatIsRead(harness);
      const { attempt, error } = await deliver();
      expect(error).toBe(moved);
      expect(attempt.neverSaved).toBe(true);
      await expect(inChat(harness)).resolves.toEqual([]);
    });
  });

  it('a run that ends before its message leaves sends nothing', async () => {
    routeTo('daemon');
    schedulesAre(personsSchedule());
    await withHostSendHarness(async (harness) => {
      throughDaemon(harness);
      chatIsRead(harness);
      const { attempt, error } = await deliver(
        new AgentChatSendAttempt(STEP_MESSAGE, {
          assertCurrent: (): void => {
            throw HELD;
          },
        }),
      );
      expect(error).toBe(HELD);
      expect([attempt.reached, attempt.neverSaved]).toEqual(['main', true]);
      await expect(inChat(harness)).resolves.toEqual([]);
    });
  });

  it.each<[string, () => ScheduledActivity[]]>([
    [
      'was saved before its author was',
      (): ScheduledActivity[] => {
        const schedule = personsSchedule();
        delete schedule.personAuthor;
        return [schedule];
      },
    ],
    [
      'was changed by something that left the old proof behind',
      (): ScheduledActivity[] => [
        {
          ...personsSchedule(),
          schedule: {
            kind: 'cron',
            expression: '0 3 * * *',
            timezone: 'local',
          },
        },
      ],
    ],
    [
      'has an agent as its author',
      (): ScheduledActivity[] => [
        {
          ...personsSchedule(),
          agentAuthor: {
            chat: AUTHOR.chat,
            recordedAt: AUTHOR.recordedAt,
            botModeOrigins: [],
          },
        },
      ],
    ],
    ['is gone', (): ScheduledActivity[] => []],
  ])(
    'the app sends the message of a schedule that %s',
    async (_name, schedules) => {
      routeTo('daemon');
      schedulesAre(...schedules());
      const daemon = jest.fn(() => Promise.resolve());
      canopyRoute.setDaemonAutomationRunSend(daemon);
      jest
        .spyOn(messageLookup, 'findDaemonChatMessage')
        .mockResolvedValue(undefined);
      await expect(deliver()).resolves.toMatchObject({ outcome: 'app' });
      expect(daemon).not.toHaveBeenCalled();
    },
  );

  it.each<[string, ScheduleMessageOutcome, () => void]>([
    [
      'cannot be read',
      'app',
      (): void => {
        jest
          .spyOn(messageLookup, 'findDaemonChatMessage')
          .mockRejectedValue(new Error('away'));
      },
    ],
    [
      'cannot be checked for a turn',
      'app',
      (): void => {
        jest
          .spyOn(reads, 'readSessionChatScope')
          .mockRejectedValue(new Error('away'));
      },
    ],
    [
      'runs a turn',
      'busy',
      (): void => {
        jest.spyOn(reads, 'readSessionChatScope').mockResolvedValue({
          tabsFile: { tabs: [] },
          daemon: {
            runtimeByChatId: { [OPEN_CHAT]: { status: 'streaming' } },
            queue: [],
          },
        } as never);
      },
    ],
    [
      'has a message waiting',
      'busy',
      (): void => {
        jest.spyOn(reads, 'readSessionChatScope').mockResolvedValue({
          tabsFile: { tabs: [] },
          daemon: {
            runtimeByChatId: {},
            queue: [{ chatId: OPEN_CHAT, queue: [{ id: 'other' }] }],
          },
        } as never);
      },
    ],
  ])(
    'asks core-daemon for nothing while the chat %s',
    async (_name, outcome, given) => {
      routeTo('daemon');
      schedulesAre(personsSchedule());
      const daemon = jest.fn(() => Promise.resolve());
      canopyRoute.setDaemonAutomationRunSend(daemon);
      jest
        .spyOn(messageLookup, 'findDaemonChatMessage')
        .mockResolvedValue(undefined);
      given();
      await expect(deliver()).resolves.toMatchObject({ outcome });
      expect(daemon).not.toHaveBeenCalled();
    },
  );

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['has no Bot list', {}, { botModeOrigins: undefined }],
    ['names a Bot', {}, { botModeOrigins: ['app_advisor'] }],
    ['goes back to an agent', {}, { agentOrigin: AUTHOR.chat }],
    ['may republish an artifact', { artifactRepublishAutomationId: 'x' }, {}],
    ['may write to a connection', { sharedConnectionWrites: { a: ['b'] } }, {}],
    ['brings a package', { packageOverlay: {} }, {}],
  ])('a message that %s stays in the app', (_name, dispatch, provenance) => {
    expect(
      scheduleMessageOf(stepMessage(dispatch, provenance)),
    ).toBeUndefined();
    expect(scheduleMessageOf(stepMessage())).toMatchObject({
      scheduleId: 'schedule-1',
    });
  });

  it('a Stop of a message core-daemon starts itself is left to core-daemon', () => {
    const attempt = new AgentChatSendAttempt(STEP_MESSAGE);
    attempt.watch.asked({} as never);
    expect(attempt.stoppable).toBe(false);
  });

  it('a chat that is busy for another account makes the message wait', () => {
    const attempt = new AgentChatSendAttempt(STEP_MESSAGE);
    attempt.watch.asked({} as never);
    attempt.watch.failed(
      new CanopyOperationError({
        kind: 'failed_precondition',
        message: 'This chat is busy.',
        details: { reason: 'automation_owner_differs', effects: 'none' },
        retry: { kind: 'never' },
      }),
    );
    expect([attempt.busy, attempt.neverSaved]).toEqual([true, true]);
  });
}

const AUTHOR = {
  chat: {
    projectId: PROJECT,
    worktreeId: WORKTREE,
    chatId: OPEN_CHAT,
  },
  recordedAt: '2026-12-26T00:00:00.000Z',
  botModeOrigins: [],
  starterRecorded: true,
};
const UNLISTED_AUTHOR = { chat: AUTHOR.chat, recordedAt: AUTHOR.recordedAt };

type Privates = Record<string, (...args: unknown[]) => unknown>;

function scheduleService(
  {
    author: agentAuthor,
  }: {
    readonly author:
      | Omit<typeof AUTHOR, 'botModeOrigins' | 'starterRecorded'>
      | undefined;
  } = { author: AUTHOR },
): {
  readonly service: AutomationsService;
  readonly activityOf: (existingWorktreeId?: string) => ScheduledActivity;
  readonly run: (existingWorktreeId?: string) => Promise<unknown>;
  readonly disposed: jest.Mock;
  readonly create: jest.SpiedFunction<
    typeof commands.dispatchTrustedChatCommand
  >;
} {
  newWorktreeHolds('starter');
  jest.spyOn(chatState, 'getChatStateCommandPort').mockReturnValue({} as never);
  jest
    .spyOn(desktopRuntime, 'getActiveDesktopRuntime')
    .mockReturnValue({} as never);
  const create = jest
    .spyOn(commands, 'dispatchTrustedChatCommand')
    .mockImplementation(({ commandId, command }) =>
      Promise.resolve({
        commandId,
        revision: 1,
        outcome: 'applied',
        ...('tabId' in command && { entityId: command.tabId }),
      }),
    );
  jest
    .spyOn(preferences, 'readPreferencesFile')
    .mockResolvedValue(DEFAULT_PREFERENCES);
  jest.spyOn(models, 'assertAgentModelAdmission').mockResolvedValue(undefined);
  jest
    .spyOn(prompts, 'resolveConfiguredPrompt')
    .mockResolvedValue({ prompt: 'Write the report' });
  const service = new AutomationsService();
  service.configure({
    getMainWindow: () => null,
    ensureAppAdvisorWindow: () =>
      Promise.resolve({ open: false, focused: false }),
    sendAppAdvisorWindowCommand: () => undefined,
  });
  const disposed = jest.fn(() => Promise.resolve());
  const privates = service as unknown as Privates;
  Object.assign(privates, {
    ensureFile: () => Promise.resolve({ activities: [], recentRuns: [] }),
    isActivityHeldFailClosed: () => false,
    nativeDispatchCommitGuard: () => jest.fn(),
    assertTargetCompatibility: () => Promise.resolve(),
    authorizePromptPlugins: () => Promise.resolve(),
    resolveExistingWorktreeTarget: () => Promise.resolve(WORKTREE),
    createReadyWorktree: () =>
      Promise.resolve({
        id: WORKTREE,
        createdAt: '2026-12-26T00:00:00.000Z',
        workspaceType: 'single-repo',
        checkoutStartCommits: new Map(),
      }),
    readyWorktreeHoldsNoMessages: () => Promise.resolve(true),
    disposeFailedReadyWorktree: disposed,
  });
  const activityOf = (existingWorktreeId?: string): ScheduledActivity =>
    ({
      id: 'schedule-1',
      name: 'Morning report',
      enabled: true,
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
      failureCount: 0,
      schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
      agentAuthor,
      action: {
        type: 'worktree_prompt',
        workspaceId: PROJECT,
        prompt: 'Write the report',
        purpose: 'scheduled_task',
        model: 'gpt-6-luna',
        approvalMode: 'ask',
        ...(existingWorktreeId && { existingWorktreeId }),
      },
    }) as never;
  const run = (existingWorktreeId?: string): Promise<unknown> =>
    service['executeAction'](
      activityOf(existingWorktreeId),
      undefined,
      true,
      RUN.runId,
    );
  return { service, activityOf, run, disposed, create };
}

async function failedRun(
  error: Error,
  {
    cleanUp,
    existingWorktreeId,
  }: {
    readonly cleanUp?: () => ChatCommandResult['outcome'];
    readonly existingWorktreeId?: string;
  } = {},
): Promise<{
  readonly thrown: unknown;
  readonly disposed: jest.Mock;
  readonly cleanUps: number;
}> {
  routeTo('daemon');
  canopyRoute.setDaemonAutomationRunSend(({ beforeCommit }) => {
    beforeCommit?.();
    return Promise.reject(error);
  });
  const { run, disposed, create } = scheduleService();
  let cleanUps = 0;
  if (cleanUp) {
    newWorktreeHolds();
    create.mockImplementation(({ commandId, command }) => {
      const closes = command.type === 'chat.close_tab';
      if (closes) cleanUps += 1;
      return Promise.resolve().then(() => ({
        commandId,
        revision: 1,
        outcome: closes ? cleanUp() : 'applied',
        ...('tabId' in command && { entityId: command.tabId }),
      }));
    });
  }
  const thrown = await failure(run(existingWorktreeId));
  return { thrown, disposed, cleanUps };
}

registerWakeScheduleRuleSuite();
registerCoworkBotScheduleSuite();

describe('a schedule that starts a new chat (CAN-3166)', () => {
  const checks = { ...SCHEDULE_SEND_CHECKS };
  beforeEach(() => {
    SCHEDULE_SEND_CHECKS.startPausesMs = [1, 1];
    SCHEDULE_SEND_CHECKS.queuePausesMs = [1, 1];
  });
  beforeAll(async () => {
    await import('../../agent-messaging/send-orchestration');
    await withHostSendHarness(() => Promise.resolve());
  }, LOAD_LIMIT_MS);

  afterEach(() => {
    Object.assign(SCHEDULE_SEND_CHECKS, checks);
    jest.restoreAllMocks();
    canopyRoute.setDaemonAutomationRunSend(undefined);
    commands.setChatLifecycleDaemonProbe(null);
  });

  registerNewChatCases();
  registerRemovalCases();
  registerWorkflowMessageCases();
  registerFullAccessCases();
  registerScheduleLeftBehindCases({
    target: {
      projectId: PROJECT,
      worktreeId: WORKTREE,
      openChat: OPEN_CHAT,
      runId: RUN.runId,
    },
    routeTo,
    throughDaemon,
    newWorktreeHolds,
    closeOpenChat,
    removeWorktree,
    chatIds: async (harness) => (await tabs(harness)).ids,
    scheduleService,
  });

  it('a refused first message removes the worktree made for the run', async () => {
    const { canopyCapabilityUnavailableError } =
      await import('@canopy/core-runtime/runtime/errors');
    const refused = canopyCapabilityUnavailableError('Not here.');
    const { thrown, disposed } = await failedRun(refused);
    expect(thrown).toBe(refused);
    expect(disposed).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['has no recorded author', undefined, WORKTREE],
    ['has an author without a list', UNLISTED_AUTHOR, WORKTREE],
    ['has no recorded author, in a new worktree', undefined, undefined],
  ])(
    'the schedule itself: a run that %s starts a new chat in core-daemon without claiming a starter',
    async (_name, author, existingWorktreeId) => {
      const { main } = routeTo('daemon');
      const daemon = jest.fn<Promise<void>, [canopyRoute.AutomationRunSend]>(
        () => Promise.resolve(),
      );
      canopyRoute.setDaemonAutomationRunSend(daemon);
      const { run, create } = scheduleService({ author });
      await run(existingWorktreeId);
      expect(create.mock.calls.map(([{ command }]) => command.type)).toEqual(
        existingWorktreeId
          ? ['chat.create_tab']
          : ['chat.close_tab', 'chat.create_tab'],
      );
      expect(daemon).toHaveBeenCalledTimes(1);
      const request = daemon.mock.calls[0]?.[0].request;
      expect(request).toMatchObject({ initiationSource: 'automation' });
      expect(request).not.toHaveProperty('botModeOrigins');
      expect(requestStarter(request)).toBe('unknown');
      expect(main).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['nobody is on record as its maker', false],
    ['a person made it', true],
  ])(
    'the schedule itself: a chat it starts without a workflow opens in the mode picked for it, when %s',
    async (_who, byPerson) => {
      const { main } = routeTo('daemon');
      canopyRoute.setDaemonAutomationRunSend(() => Promise.resolve());
      const { service, activityOf, create } = scheduleService({
        author: undefined,
      });
      const activity = activityOf(WORKTREE);
      Object.assign(activity.action, { approvalMode: 'full-access' });
      if (byPerson) notePersonCreated(activity, { personEditor: true });
      Object.assign(service, {
        ensureFile: () =>
          Promise.resolve({ activities: [activity], recentRuns: [] }),
      });
      await service['executeAction'](activity, undefined, true, RUN.runId);
      const calls = JSON.stringify([main.mock.calls, create.mock.calls]);
      const modes = [...calls.matchAll(/"approvalMode":"([^"]+)"/g)].map(
        ([, mode]) => mode,
      );
      expect(new Set(modes)).toEqual(new Set(['full-access']));
    },
  );

  it('the schedule itself: a run whose author saved an empty list starts in core-daemon', async () => {
    const { main } = routeTo('daemon');
    const daemon = jest.fn(() => Promise.resolve());
    canopyRoute.setDaemonAutomationRunSend(daemon);
    const { run, create } = scheduleService();
    await run(WORKTREE);
    expect(daemon).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(main).not.toHaveBeenCalled();
  });

  it('the schedule itself: a run core-daemon no longer takes after the create fails and says why', async () => {
    const { main } = routeTo('daemon');
    const daemon = jest.fn();
    canopyRoute.setDaemonAutomationRunSend(daemon);
    const { run, create } = scheduleService();
    main.mockRestore();
    jest
      .spyOn(settings, 'withStoredSendSettings')
      .mockImplementationOnce((send) =>
        Promise.resolve({ ...send, [PICKED_ROUTE]: 'daemon' }),
      )
      .mockImplementation((send) =>
        Promise.resolve({ ...send, [PICKED_ROUTE]: 'main' }),
      );
    jest
      .spyOn(settings, 'storedRouteFacts')
      .mockImplementation((send) =>
        Promise.resolve({ ...send, [PICKED_ROUTE]: 'main' }),
      );
    await expect(run(WORKTREE)).rejects.toThrow(UNRUN_MESSAGE);
    expect(create).toHaveBeenCalledTimes(2);
    expect(daemon).not.toHaveBeenCalled();
  });

  it('an unknown outcome keeps the worktree made for the run', async () => {
    const unknown = new CanopyOutcomeUnknownError();
    const { thrown, disposed } = await failedRun(unknown);
    expect(thrown).toBe(unknown);
    expect(disposed).not.toHaveBeenCalled();
  });

  it.each([
    ['goes when the clean-up removed its chat', 'applied', 1],
    ['goes when a repeat says its chat is removed', 'already_applied', 1],
    ['stays when the clean-up is refused', 'rejected', 0],
    ['stays when the clean-up finds no chat', 'not_found', 0],
    ['stays when the clean-up is never answered', undefined, 0],
  ] as const)(
    'after an unknown outcome the worktree made for the run %s',
    async (_name, outcome, removals) => {
      const unknown = new CanopyOutcomeUnknownError();
      const { thrown, disposed, cleanUps } = await failedRun(unknown, {
        cleanUp: () => outcome ?? lost(),
      });
      expect(thrown).toBe(unknown);
      expect(cleanUps).toBe(outcome === undefined ? 2 : 1);
      expect(disposed).toHaveBeenCalledTimes(removals);
    },
  );

  it('a worktree the schedule reuses stays when the clean-up removed the chat', async () => {
    const unknown = new CanopyOutcomeUnknownError();
    const { thrown, disposed, cleanUps } = await failedRun(unknown, {
      cleanUp: () => 'applied',
      existingWorktreeId: WORKTREE,
    });
    expect(thrown).toBe(unknown);
    expect(cleanUps).toBe(1);
    expect(disposed).not.toHaveBeenCalled();
  });
});

registerScheduleUndoHoldSuite();

registerResumeScheduleRuleSuite({
  sendsPersonsSchedule: async (harness) => {
    const { main } = routeTo('daemon');
    schedulesAre(personsSchedule());
    throughDaemon(harness);
    chatIsRead(harness);
    await expect(deliver()).resolves.toMatchObject({ outcome: 'sent' });
    expect(main).not.toHaveBeenCalled();
    return STEP_MESSAGE;
  },
});
