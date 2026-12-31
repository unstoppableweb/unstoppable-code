import type {
  ChatSendMessageRequest,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import { agentSessionRuntime } from '@canopy/core-runtime/node/agent/session';
import { buildUserMessage } from '@canopy/core-runtime/node/chat/state/services/chat-user-prompt-record';
import { getStoppedTurnResumeService } from '@canopy/core-runtime/node/chat/state/services/stopped-turn-resume-service';
import { endUntilSaved } from '../../../../../core-daemon/src/__tests__/end-until-saved';
import {
  turnStartedAs,
  type TurnStartedAs,
} from '../../../../../core-daemon/src/__tests__/turn-started-as';
import { chatTurnSource } from '../../../../../core-daemon/src/chat-turn-source';
import { automationDispatchRequestFields } from '../../agent-messaging/automation-dispatch';
import * as bots from '../../bots/gate';
import {
  AgentChatSendAttempt,
  runAgentChatSendAttempt,
} from '../../canopy-runtime/agent-chat-send-attempt';
import { setChatLifecycleDaemonProbe } from '../../canopy-runtime/core-chat-command-adapter';
import { setDaemonAutomationRunSend } from '../../canopy-runtime/daemon-automation-run-send';
import * as offerWire from '../../canopy-runtime/daemon-chat-main-hosted-offer-wire';
import { desktopPeer } from '../../canopy-runtime/daemon-chat-main-hosted-peer';
import {
  openMainHostedTurn,
  resetMainHostedTurnsForTests,
  type MainHostedTurn,
} from '../../canopy-runtime/daemon-chat-provider-event-route';
import * as scopeRoute from '../../canopy-runtime/daemon-chat-scope-route';
import { buildLaunchIntent } from '../../canopy-runtime/daemon-chat-send-launch';
import { setDesktopCanopyRuntime } from '../../canopy-runtime/desktop-runtime-access';
import {
  boundTurn,
  featureCaller,
  WINDOW_CALLER,
  withHostSendHarness,
  type Harness,
} from '../../canopy-runtime/__tests__/daemon-host-send-payer-suite';
import { dispatchAgentResourceAction } from '../../canopy-tools/resource-actions';
import * as terminals from '../../integration/claude-terminal-session-service';
import { handleResumeUsageLimitedChats } from '../../ipc/usage-limited-chats';
import * as banner from '../../lib/chat-usage-limit-cleanup';
import * as projectOwner from '../../lib/project-owner';
import * as resumeReads from '../../lib/resume-chat-reads';
import { buildTrustedAutoResume } from '../../lib/trusted-auto-resume';
import * as registry from '../../lib/usage-limited-chats-registry';
import { buildAutomationInfoMessage } from '../../services/automation-info-message';
import * as queues from '../../services/chat-queue-service';
import * as chats from '../../services/chat-service';
import * as gate from '../../services/chat-state-construction-gate';
import * as hostChat from '../../services/main-hosted-host-chat';
import * as servedChats from '../../services/served-chat-dispatch';
import {
  offerHostedResume,
  resumableHostedTurn,
  resumeHostedTurn,
} from '../../services/stopped-hosted-turn';
import * as automations from '../service';
import { AUTOMATION_TURN_SCHEDULE_ERROR } from '../schedule-mutation-policy';
import {
  automationWaited,
  inHarness,
  personWaited,
} from './wake-schedule-rule-suite';

const PROJECT = 'ws-s29a-queue';
const WORKTREE = '00000000-0000-4000-8000-000000002901';
const CHAT = 'chat-host-send';
const TARGET = { projectId: PROJECT, worktreeId: WORKTREE, chatId: CHAT };
const NOW = Date.parse('2026-12-11T15:00:00.000Z');
const CASE_LIMIT_MS = 90_000;
const PAGE = 500;

const SCHEDULED = '5b0f5f0e-6d3c-5f5e-8c0a-0d6d3a1f9a10';
const AGENT_SCHEDULED = 'automation-run-7';
const PERSON = 'm-person';
const AUTOMATIONS = 'm-automations';
const USAGE_RESUME = {
  trusted: { feature: 'usage-resume', initiator: 'local' },
} as const;

const request = (
  userMessageId: string,
  extra: Partial<ChatSendMessageRequest> = {},
): ChatSendMessageRequest => ({
  ...TARGET,
  userMessageId,
  text: `Prompt ${userMessageId}`,
  providerType: 'codex',
  model: 'gpt-5.3-codex',
  approvalMode: 'ask',
  ...extra,
});

const typed = (userMessageId: string): ChatSendMessageRequest =>
  request(userMessageId, {
    initiationSource: 'user',
    deferredToolsAllowed: false,
  });

function saved(
  sent: ChatSendMessageRequest,
  at = NOW,
): readonly PersistedChatMessage[] {
  const notice = buildAutomationInfoMessage(sent, sent.userMessageId, [], at);
  return [...(notice ? [notice] : []), buildUserMessage(sent, at + 1)];
}

const SCHEDULED_TASK = saved(
  request(SCHEDULED, {
    initiationSource: 'automation',
    automationName: 'Morning report',
  }),
);
const AGENTS_MESSAGE = saved(
  request(AGENT_SCHEDULED, {
    initiationSource: 'automation',
    automationName: 'Follow up',
    agentSent: {
      sender: {
        kind: 'project',
        projectType: 'code',
        projectId: 'ws-sender',
        taskId: 'task-sender',
        chatId: 'chat-sender',
      },
      chatTitle: 'Sender chat',
      projectLabel: 'Sender project',
    },
  }),
);
const PERSONS_MESSAGE = saved(typed(PERSON));
const PERSONS_RETRY = saved(
  request(PERSON, { initiationSource: 'automation' }),
);

const WORKFLOW_STEP = {
  kind: 'pipeline',
  executionId: 'execution-1',
  pipelineId: 'pipeline-1',
  stepId: 'send',
} as const;

const automationsSend = (named: boolean): ChatSendMessageRequest => {
  const sender = {
    ...WORKFLOW_STEP,
    ...(named && { automationId: 'schedule-1' }),
  };
  return request(AUTOMATIONS, {
    initiationSource: 'user',
    agentSent: {
      sender,
      chatTitle: 'Morning report',
      projectLabel: 'Workflow run',
    },
    agentSenderProvenance: {
      version: 1,
      capturedAt: '2026-12-11T14:00:00.000Z',
      acceptedInputId: AUTOMATIONS,
      sender,
      owner: { kind: 'personal' },
      ...(!named && { automationContinuation: true }),
    },
    hiddenContext: { kind: 'agent-sender-context', text: 'From the workflow' },
    ...(named &&
      automationDispatchRequestFields({
        version: 1,
        automationName: 'Morning report',
        presentation: 'background',
        executionContext: 'personal',
      })),
  });
};

const savedMessages = async ({
  stored,
}: Pick<Harness, 'stored'>): Promise<readonly PersistedChatMessage[]> => {
  const { tabsFile } = JSON.parse((await stored()).all) as {
    tabsFile: {
      tabs: readonly {
        id: string;
        messages: readonly PersistedChatMessage[];
      }[];
    };
  };
  return tabsFile.tabs.find(({ id }) => id === CHAT)?.messages ?? [];
};

function hostTurnsInTheApp({
  leased,
  schemaRevisions,
  worktree,
}: Harness): void {
  jest.spyOn(offerWire, 'takesMainHostedOffers', 'get').mockReturnValue(true);
  jest.spyOn(desktopPeer, 'connect').mockResolvedValue({
    manifest: { schemaRevisions },
    instruction: leased,
  });
  jest.spyOn(desktopPeer, 'intent').mockImplementation((sent) =>
    buildLaunchIntent(
      sent,
      { workspaceId: PROJECT, worktreeId: WORKTREE },
      {
        findWorkerRoot: () => Promise.resolve({ id: 'root-a' }),
        resolveCwd: () => worktree,
        approvalRevision: () => 0,
      },
    ),
  );
}

function resumesRunInTheApp(harness: Harness): {
  readonly sent: ChatSendMessageRequest[];
  readonly started: Promise<void>[];
} {
  jest.spyOn(hostChat, 'readHostSendChat').mockResolvedValue({
    tab: { id: CHAT, providerType: 'codex' } as never,
    options: {
      providerType: 'codex',
      model: 'gpt-5.3-codex',
      approvalMode: 'ask',
    },
  });
  jest
    .spyOn(hostChat, 'readMainHostedChatTail')
    .mockImplementation(() => savedMessages(harness));
  const sent: ChatSendMessageRequest[] = [];
  const started: Promise<void>[] = [];
  jest
    .spyOn(chats, 'dispatchLocalWorktreeChatMessage')
    .mockImplementation(async (resume, _pairing, _remote, _now, feature) => {
      sent.push(resume);
      const start = async (): Promise<void> => {
        const turn = openMainHostedTurn({
          ...TARGET,
          userMessageId: resume.userMessageId,
        });
        await turn.open(resume, false, feature);
        await turn.claim();
      };
      const starting = start();
      started.push(starting);
      await starting;
    });
  return { sent, started };
}

async function pressResume(
  harness: Harness,
  interrupted: string,
  context?: Parameters<typeof handleResumeUsageLimitedChats>[2],
): Promise<string> {
  hostTurnsInTheApp(harness);
  jest.spyOn(gate, 'isChatStateConstructionAdmitted').mockReturnValue(false);
  jest.spyOn(servedChats, 'mainSendsIntoServedChats').mockReturnValue(true);
  jest.spyOn(resumeReads, 'expiredResumeSession').mockResolvedValue(undefined);
  jest.spyOn(resumeReads, 'daemonResumeChatBusy').mockResolvedValue(false);
  jest.spyOn(registry, 'clearUsageLimitedChat').mockResolvedValue(undefined);
  jest
    .spyOn(banner, 'clearPersistedUsageLimitBanner')
    .mockResolvedValue(undefined);
  jest.spyOn(registry, 'readUsageLimitedChats').mockResolvedValue([
    {
      ...TARGET,
      provider: 'codex',
      detectedAt: Date.now() + 1_000,
      resumeReason: 'usage_limit',
      interruptedUserMessageId: interrupted,
      workspaceName: 'Workspace',
      chatTitle: 'Host send chat',
    },
  ]);
  const { sent } = resumesRunInTheApp(harness);
  const failures: unknown[] = [];
  const result = await handleResumeUsageLimitedChats(
    { targets: [TARGET] },
    () => null,
    context,
    undefined,
    (error) => failures.push(error),
  );
  expect(failures).toEqual([]);
  expect(result).toMatchObject({ resumedCount: 1, failedTargets: [] });
  expect(sent).toHaveLength(1);
  expect(sent[0]?.autoResume?.resumesUserMessageId).toBe(interrupted);
  return sent[0]?.userMessageId ?? '';
}

const QUESTION = {
  requestId: 'q-running',
  chatId: CHAT,
  delivery: 'async',
  questions: [
    {
      id: '0',
      question: 'Which branch?',
      options: ['main', 'next'],
      multiSelect: false,
      allowOther: true,
    },
  ],
  answers: [
    { questionId: '0', question: 'Which branch?', selectedOptions: ['next'] },
  ],
  answeredAt: NOW,
  answerUserMessageId: 'm-added',
} as const;

async function personAddsTo(
  { patchTab, repository, stored }: Harness,
  turn: MainHostedTurn,
  answers: boolean,
): Promise<void> {
  if (answers)
    await repository.transact(
      { projectId: PROJECT, worktreeId: WORKTREE },
      [{ type: 'pending_question.upserted', question: QUESTION as never }],
      { source: 'automation', chatIds: [CHAT] },
    );
  const attempt = {
    id: 'added-attempt',
    generation: 'added-generation',
    provider: 'codex',
  } as const;
  const text = answers ? 'Which branch?\nnext' : 'Also check the tests';
  await patchTab({
    inputDelivery: {
      version: 1,
      epoch: 0,
      rows: [
        {
          id: 'm-added',
          revision: 1,
          createdAt: NOW,
          text,
          settingsKey: 'settings',
          state: 'pending',
          currentAttemptId: attempt.id,
          attempts: [
            {
              ...attempt,
              createdAt: NOW,
              admittedAt: NOW,
              rootUserMessageId: turn.target.userMessageId,
            },
          ],
          payload: {
            ...typed('m-added'),
            text,
            ...(answers && { asyncQuestionId: QUESTION.requestId }),
          },
        },
      ],
    },
  });
  turn.inputs.bind(
    { isDisposed: () => false } as never,
    { settle: () => undefined },
    () => Promise.resolve(),
  );
  await expect(
    turn.forward({
      data: {
        type: 'canopy_input_delivery',
        provider: attempt.provider,
        generation: attempt.generation,
        attemptId: attempt.id,
        phase: 'picked-up',
        userMessageId: 'm-added',
      },
      mutationId: 'added-picked-up',
    }),
  ).resolves.toMatchObject({ outcome: 'applied' });
  const added = (await savedMessages({ stored })).at(-1);
  expect(added).toMatchObject({
    id: 'm-added',
    role: 'user',
    userMessageSource: 'human',
    blocks: [
      {
        type: 'text',
        steering: {
          startsTurn: false,
          rootUserMessageId: turn.target.userMessageId,
        },
        ...(answers && {
          asyncQuestionAnswer: {
            requestId: QUESTION.requestId,
            startsTurn: false,
          },
        }),
      },
    ],
  });
}

async function stopsAndResumes(
  harness: Harness,
  { target: { userMessageId } }: MainHostedTurn,
): Promise<string> {
  const session = jest
    .spyOn(agentSessionRuntime(), 'getSession')
    .mockReturnValue({ getProviderSessionId: () => 'thread-1' } as never);
  const resumable = resumableHostedTurn(TARGET);
  session.mockRestore();
  await expect(chats.stopMainHostedSend(TARGET)).resolves.toBe(true);
  expect(offerHostedResume(resumable)).toEqual({
    resumableTurn: { userMessageId },
  });
  await expect(runningTurns(harness)).resolves.toEqual([]);
  const { sent, started } = resumesRunInTheApp(harness);
  const result = await resumeHostedTurn({ ...TARGET, userMessageId });
  await Promise.all(started);
  expect(result).toEqual({ disposition: 'dispatched' });
  expect(sent).toEqual([
    expect.objectContaining({
      initiationSource: 'user',
      resumesInterruptedTurn: true,
    }),
  ]);
  expect(sent[0]).not.toHaveProperty('autoResume');
  return sent[0]?.userMessageId ?? '';
}

const resumeOf = (
  messages: readonly PersistedChatMessage[],
  interrupted: string,
  userMessageId: string,
): ChatSendMessageRequest => {
  const { text, autoResume } = buildTrustedAutoResume(
    { messages: [...messages], providerType: 'codex' },
    'usage_limit',
    NOW + 60_000,
    interrupted,
  );
  return request(userMessageId, {
    text,
    autoResume,
    resumesInterruptedTurn: true,
    initiationSource: 'automation',
  });
};

async function runningTurns({ call }: Harness): Promise<readonly unknown[]> {
  const answer = (await call(
    'core.chat.queue.snapshot.get',
    {
      scope: { workspaceId: PROJECT, worktreeId: WORKTREE },
      runningTurnsOnly: true,
    },
    true,
  )) as { readonly runningTurns?: readonly unknown[] };
  return answer.runningTurns ?? [];
}

async function endTurn(harness: Harness, messageId: string): Promise<void> {
  harness.finish(messageId);
  for (let tries = 0; (await runningTurns(harness)).length > 0; tries += 1) {
    if (tries === 500) throw new Error(`Expected ${messageId} to end`);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}

async function changesSchedules(
  harness: Harness,
  running: string,
): Promise<boolean> {
  const query = (name: string, params: unknown): Promise<unknown> =>
    harness.call(name, params, true);
  await expect(runningTurns(harness)).resolves.toEqual([
    expect.objectContaining({ chatId: CHAT, userMessageId: running }),
  ]);
  setDesktopCanopyRuntime({ query } as never);
  jest.spyOn(bots, 'isBotsExperimentEnabled').mockReturnValue(true);
  jest.spyOn(queues, 'isMainChatQueueAdmitted').mockReturnValue(false);
  jest.spyOn(scopeRoute, 'daemonServesChatScope').mockReturnValue(true);
  jest
    .spyOn(terminals, 'getClaudeTerminalSessionService')
    .mockReturnValue({ runningAutomationTurn: () => false } as never);
  jest
    .spyOn(projectOwner, 'resolveProjectSavedOwner')
    .mockResolvedValue({ kind: 'none' });
  const remove = jest.fn(() =>
    Promise.resolve({ ok: false, error: 'Activity not found.' }),
  );
  jest.spyOn(automations, 'getAutomationsService').mockReturnValue({
    list: () => Promise.resolve({ activities: [], recentRuns: [] }),
    delete: remove,
  } as never);
  const response = await dispatchAgentResourceAction(
    { type: 'automation.delete', id: 'schedule-1' },
    { ...TARGET, cwd: '/tree', getWindow: () => null },
  );
  const refused =
    !response.ok &&
    response.error?.message === AUTOMATION_TURN_SCHEDULE_ERROR.message;
  expect(remove).toHaveBeenCalledTimes(refused ? 0 : 1);
  return !refused;
}

async function runInCoreDaemon(
  harness: Harness,
  messageId: string,
): Promise<void> {
  await harness.automation(
    request(messageId, { initiationSource: 'automation' }),
  );
  await boundTurn(harness.binds, messageId);
  await endTurn(harness, messageId);
}

async function stopAndResume(
  harness: Harness,
  userMessageId: string,
): Promise<void> {
  const { binds, call, attempt, patchTab } = harness;
  const { turnRunId } = await boundTurn(binds, userMessageId);
  await patchTab({ lastAcceptedUserMessageId: userMessageId });
  const { attemptRef, admissionGeneration } = (await attempt(
    userMessageId,
  )) as {
    readonly attemptRef: string;
    readonly admissionGeneration: number;
  };
  const scope = { workspaceId: PROJECT, worktreeId: WORKTREE };
  await expect(
    call(
      'core.chat.turn.cancel',
      {
        chatId: CHAT,
        reason: 'user',
        attempt: {
          scope,
          messageId: userMessageId,
          eventNamespace: 'initial',
          attemptRef,
          admissionGeneration,
          turnRunId,
          stopRequestId: `stop-${userMessageId}`,
        },
      },
      true,
    ),
  ).resolves.toMatchObject({
    attemptStop: 'stopped',
    resumableTurn: { userMessageId },
  });
  await expect(
    call('core.chat.turn.resume', { scope, chatId: CHAT, userMessageId }, true),
  ).resolves.toMatchObject({ disposition: 'dispatched' });
  expect(binds.map(([{ turnId }]) => turnId)).toEqual([
    userMessageId,
    userMessageId,
  ]);
}

async function stopsAtTheLimitInTheApp(
  harness: Harness,
  sent: ChatSendMessageRequest,
): Promise<void> {
  hostTurnsInTheApp(harness);
  const { userMessageId } = sent;
  const { turnRunId } = await runAgentChatSendAttempt(
    new AgentChatSendAttempt(userMessageId),
    async () => {
      const turn = openMainHostedTurn({ ...TARGET, userMessageId });
      await turn.open(sent);
      return turn.claim({
        automationLineage: { executionContext: 'personal' },
      });
    },
  );
  await expect(
    endUntilSaved(() =>
      harness.leased('core.chat.turn.endInProcess', {
        scope: { projectId: PROJECT, worktreeId: WORKTREE },
        chatId: CHAT,
        turnRunId,
        outcome: 'failed',
        _meta: { idempotencyKey: `end-${userMessageId}` },
      }),
    ),
  ).resolves.toMatchObject({
    disposition: expect.stringMatching(/^(?:ended|already_settled)$/) as string,
  });
  await expect(runningTurns(harness)).resolves.toEqual([]);
  resetMainHostedTurnsForTests();
}

function resetCase(): void {
  jest.restoreAllMocks();
  setDaemonAutomationRunSend(undefined);
  setChatLifecycleDaemonProbe(null);
  setDesktopCanopyRuntime(null);
  resetMainHostedTurnsForTests();
  getStoppedTurnResumeService().resetForTests();
}

function registerAddedInputCases(): void {
  describe('CAN-9910: a person adds to a turn the app runs, stops it and resumes it, with the Bots experiment on', () => {
    afterEach(resetCase);

    it.each([
      ['a message', false],
      ['the answer to a question', true],
    ] as const)(
      "refuses a schedule change after %s in an automation's turn",
      (_name, answers) =>
        inHarness(async (harness) => {
          const turn = await automationWaited(harness, 'm-waited');
          await personAddsTo(harness, turn, answers);
          const resume = await stopsAndResumes(harness, turn);
          expect(await changesSchedules(harness, resume)).toBe(false);
        }),
      CASE_LIMIT_MS,
    );

    it.each([
      ['a message', false],
      ['the answer to a question', true],
    ] as const)(
      "still allows it after %s in a person's own turn",
      (_name, answers) =>
        inHarness(async (harness) => {
          const turn = await personWaited(harness, 'm-typed');
          await personAddsTo(harness, turn, answers);
          const resume = await stopsAndResumes(harness, turn);
          expect(await changesSchedules(harness, resume)).toBe(true);
        }),
      CASE_LIMIT_MS,
    );
  });
}

const longAnswer = (): readonly PersistedChatMessage[] =>
  Array.from({ length: PAGE + 20 }, (_, index): PersistedChatMessage => ({
    id: `answer-${index}`,
    role: 'assistant',
    timestamp: NOW + 2 + index,
    blocks: [{ type: 'text', text: `Step ${index}` }],
  }));

function registerKeptStarterCases(): void {
  describe('CAN-9908: a person stops a turn core-daemon runs and presses Resume', () => {
    afterEach(resetCase);

    const HOOKS = 'm-hook';
    const startedAs = (
      { repository, dataRoot, worktree }: Harness,
      messageId: string,
    ): Promise<TurnStartedAs> =>
      turnStartedAs(
        repository,
        { dataRoot, worktree },
        { workspaceId: PROJECT, worktreeId: WORKTREE, chatId: CHAT },
        messageId,
      );
    const NOT_A_PERSONS = {
      startedBy: 'other',
      toldToApp: 'other',
      outsideFile: 'refused',
    } as const;
    const schedule = (harness: Harness): Promise<unknown> =>
      harness.automation(
        request(SCHEDULED, { initiationSource: 'automation' }),
      );

    it.each<
      [
        string,
        string,
        (harness: Harness) => Promise<unknown>,
        TurnStartedAs,
        'short' | 'long',
      ]
    >([
      [
        "a hook's turn",
        HOOKS,
        ({ route }): Promise<unknown> =>
          route(request(HOOKS, { initiationSource: 'hook' }), {
            caller: featureCaller('hook-chat'),
            trusted: { feature: 'hook-chat', initiator: 'local' },
          }),
        { ...NOT_A_PERSONS, starter: 'outside_event' },
        'short',
      ],
      [
        "a schedule's turn",
        SCHEDULED,
        schedule,
        { ...NOT_A_PERSONS, starter: 'unknown' },
        'short',
      ],
      [
        "a schedule's turn too long to keep its start notice loaded",
        SCHEDULED,
        schedule,
        { ...NOT_A_PERSONS, starter: 'unknown' },
        'long',
      ],
      [
        "a person's own turn",
        PERSON,
        ({ route }): Promise<unknown> =>
          route(typed(PERSON), { caller: WINDOW_CALLER }),
        {
          startedBy: 'person',
          toldToApp: 'person',
          starter: 'ordinary',
          outsideFile: 'asks the person',
        },
        'short',
      ],
    ])(
      '%s counts as started by the same one after the Resume',
      async (_name, messageId, start, expected, length) => {
        await withHostSendHarness(
          async (harness) => {
            await start(harness);
            await boundTurn(harness.binds, messageId);
            const first = await startedAs(harness, messageId);
            if (length === 'long') await harness.save(longAnswer());
            await stopAndResume(harness, messageId);
            if (length === 'long')
              await expect(
                harness.message(`${messageId}-automation-info`),
              ).resolves.toBeNull();
            const resumed = await startedAs(harness, messageId);
            expect({ first, resumed }).toEqual({
              first: expected,
              resumed: expected,
            });
          },
          { stoppable: true },
        );
      },
      CASE_LIMIT_MS,
    );
  });
}

function registerStoppedTurnCases(): void {
  describe('CAN-9910: a person stops a turn core-daemon runs and resumes it, with the Bots experiment on', () => {
    afterEach(resetCase);

    it(
      "refuses a schedule change in an automation's turn",
      async () => {
        await withHostSendHarness(
          async (harness) => {
            await harness.automation(
              request(SCHEDULED, { initiationSource: 'automation' }),
            );
            await stopAndResume(harness, SCHEDULED);
            expect(await changesSchedules(harness, SCHEDULED)).toBe(false);
          },
          { stoppable: true },
        );
      },
      CASE_LIMIT_MS,
    );

    it(
      "refuses it in the turn that resumed an automation's turn after a usage limit",
      async () => {
        await withHostSendHarness(
          async (harness) => {
            await harness.save(SCHEDULED_TASK);
            await harness.route(
              resumeOf(SCHEDULED_TASK, SCHEDULED, 'm-resume'),
              USAGE_RESUME,
            );
            await stopAndResume(harness, 'm-resume');
            expect(await changesSchedules(harness, 'm-resume')).toBe(false);
          },
          { stoppable: true },
        );
      },
      CASE_LIMIT_MS,
    );

    it(
      "still allows it in a person's own turn",
      async () => {
        await withHostSendHarness(
          async (harness) => {
            await harness.route(typed(PERSON), { caller: WINDOW_CALLER });
            await stopAndResume(harness, PERSON);
            expect(await changesSchedules(harness, PERSON)).toBe(true);
          },
          { stoppable: true },
        );
      },
      CASE_LIMIT_MS,
    );
  });
}

export function registerResumeScheduleRuleSuite({
  sendsPersonsSchedule,
}: {
  readonly sendsPersonsSchedule: (harness: Harness) => Promise<string>;
}): void {
  registerStoppedTurnCases();
  registerKeptStarterCases();
  registerAddedInputCases();

  describe('CAN-9910: a person presses Resume after a usage limit, with the Bots experiment on', () => {
    afterEach(resetCase);

    it.each([
      ['a scheduled task, known by its start notice only', SCHEDULED_TASK],
      ['a message an agent scheduled', AGENTS_MESSAGE],
    ] as const)(
      'refuses a schedule change in the resumed turn of %s',
      async (_name, messages) => {
        await withHostSendHarness(
          async (harness) => {
            await harness.save(messages);
            const resume = await pressResume(
              harness,
              messages.at(-1)?.id ?? '',
            );
            expect(await changesSchedules(harness, resume)).toBe(false);
          },
          { mainHosted: true },
        );
      },
      CASE_LIMIT_MS,
    );

    it.each([
      ['', false],
      [', also after core-daemon restarted', true],
    ] as const)(
      'refuses it for a scheduled task core-daemon ran itself%s',
      async (_name, restarts) => {
        await withHostSendHarness(
          async (harness) => {
            await runInCoreDaemon(harness, SCHEDULED);
            if (restarts) await harness.restart();
            const resume = await pressResume(harness, SCHEDULED);
            expect(await changesSchedules(harness, resume)).toBe(false);
          },
          { mainHosted: true },
        );
      },
      CASE_LIMIT_MS,
    );

    it(
      "refuses it for a person's schedule whose workflow's message core-daemon ran itself",
      async () => {
        await withHostSendHarness(
          async (harness) => {
            const sent = await sendsPersonsSchedule(harness);
            await boundTurn(harness.binds, sent);
            await endTurn(harness, sent);
            jest.restoreAllMocks();
            const resume = await pressResume(harness, sent);
            expect(await changesSchedules(harness, resume)).toBe(false);
          },
          { mainHosted: true },
        );
      },
      CASE_LIMIT_MS,
    );

    it.each([
      ['', false],
      [', also after core-daemon restarted', true],
    ] as const)(
      'refuses it for a scheduled message sent into this chat%s',
      async (_name, restarts) => {
        await withHostSendHarness(
          async (harness) => {
            await stopsAtTheLimitInTheApp(harness, automationsSend(true));
            expect(await savedMessages(harness)).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  id: `${AUTOMATIONS}-automation-info`,
                }),
                expect.objectContaining({
                  id: AUTOMATIONS,
                  agentSent: expect.objectContaining({
                    sender: { ...WORKFLOW_STEP, automationId: 'schedule-1' },
                  }) as unknown,
                }),
              ]),
            );
            if (restarts) await harness.restart();
            const resume = await pressResume(harness, AUTOMATIONS);
            expect(await changesSchedules(harness, resume)).toBe(false);
          },
          { mainHosted: true },
        );
      },
      CASE_LIMIT_MS,
    );

    it(
      "refuses it for a workflow step that goes on with an automation's run and has no start notice",
      async () => {
        await withHostSendHarness(
          async (harness) => {
            await stopsAtTheLimitInTheApp(harness, automationsSend(false));
            const ids = (await savedMessages(harness)).map(({ id }) => id);
            expect(ids).toContain(AUTOMATIONS);
            expect(ids).not.toContain(`${AUTOMATIONS}-automation-info`);
            const resume = await pressResume(harness, AUTOMATIONS);
            expect(await changesSchedules(harness, resume)).toBe(false);
          },
          { mainHosted: true },
        );
      },
      CASE_LIMIT_MS,
    );

    it(
      'refuses it when the start notice is further back than one page of the chat',
      async () => {
        await withHostSendHarness(
          async (harness) => {
            await harness.save(SCHEDULED_TASK);
            await harness.save(longAnswer());
            const notice = SCHEDULED_TASK[0]?.id ?? '';
            await expect(harness.message(notice)).resolves.toBeNull();
            const resume = await pressResume(harness, SCHEDULED);
            expect(await changesSchedules(harness, resume)).toBe(false);
          },
          { mainHosted: true },
        );
      },
      CASE_LIMIT_MS,
    );

    it(
      'refuses it when the resumed turn reached a limit too, and is resumed again',
      async () => {
        await withHostSendHarness(
          async (harness) => {
            const { save, route, binds } = harness;
            await save(SCHEDULED_TASK);
            await route(
              resumeOf(SCHEDULED_TASK, SCHEDULED, 'm-resume'),
              USAGE_RESUME,
            );
            await boundTurn(binds, 'm-resume');
            await endTurn(harness, 'm-resume');
            const again = await pressResume(harness, 'm-resume');
            expect(await changesSchedules(harness, again)).toBe(false);
          },
          { mainHosted: true },
        );
      },
      CASE_LIMIT_MS,
    );

    it(
      'refuses it when core-daemon runs a Resume that waited in the queue while the app was closed',
      async () => {
        await withHostSendHarness(async (harness) => {
          const {
            save,
            route,
            binds,
            stored,
            finish,
            launchQueued,
            leaveWaitingResume,
          } = harness;
          await route(
            request('m-first', { resumesInterruptedTurn: true }),
            USAGE_RESUME,
          );
          await boundTurn(binds, 'm-first');
          await save(SCHEDULED_TASK);
          await expect(
            leaveWaitingResume(() =>
              route(resumeOf(SCHEDULED_TASK, SCHEDULED, 'm-resume'), {
                ...USAGE_RESUME,
                afterSend: () => {
                  throw new Error('The app quit.');
                },
              }),
            ),
          ).rejects.toThrow('The app quit.');
          expect((await stored()).queued).toEqual(['m-resume']);
          finish('m-first');
          await launchQueued('m-resume');
          await boundTurn(binds, 'm-resume');
          expect(await changesSchedules(harness, 'm-resume')).toBe(false);
        });
      },
      CASE_LIMIT_MS,
    );

    it.each([
      ["a person's own message", PERSONS_MESSAGE],
      [
        "a person's message the app sent again, whose start notice names no automation",
        PERSONS_RETRY,
      ],
    ] as const)(
      'still lets the resumed turn of %s change schedules',
      async (_name, messages) => {
        await withHostSendHarness(
          async (harness) => {
            await harness.save(messages);
            const resume = await pressResume(harness, PERSON);
            expect(await changesSchedules(harness, resume)).toBe(true);
          },
          { mainHosted: true },
        );
      },
      CASE_LIMIT_MS,
    );

    it(
      'still lets a new message a person types after an automation turn change schedules',
      async () => {
        await withHostSendHarness(
          async (harness) => {
            const { route, binds } = harness;
            await runInCoreDaemon(harness, SCHEDULED);
            await route(typed('m-typed'), { caller: WINDOW_CALLER });
            await boundTurn(binds, 'm-typed');
            expect(await changesSchedules(harness, 'm-typed')).toBe(true);
          },
          { mainHosted: true },
        );
      },
      CASE_LIMIT_MS,
    );

    it(
      "still refuses it when a schedule resumes a person's message",
      async () => {
        await withHostSendHarness(
          async (harness) => {
            await harness.save(PERSONS_MESSAGE);
            const resume = await pressResume(harness, PERSON, {
              scheduledInputId: 'automation-run-9',
              scheduleId: 'schedule-1',
            });
            expect(await changesSchedules(harness, resume)).toBe(false);
          },
          { mainHosted: true },
        );
      },
      CASE_LIMIT_MS,
    );

    it("keeps a resumed automation turn's record as a continuation", () => {
      const resumed = buildUserMessage(
        resumeOf(SCHEDULED_TASK, SCHEDULED, 'm-resume'),
        NOW + 2,
      );
      expect(chatTurnSource(resumed, { automationRun: true })).toEqual({
        initiationSource: 'automation',
        turnSource: 'continuation',
      });
      expect(
        chatTurnSource(SCHEDULED_TASK.at(-1), { automationRun: true }),
      ).toEqual({ initiationSource: 'automation', turnSource: 'agent' });
    });
  });
}
