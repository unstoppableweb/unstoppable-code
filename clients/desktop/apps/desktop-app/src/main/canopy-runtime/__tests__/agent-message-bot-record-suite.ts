import { randomUUID } from 'node:crypto';
import { buildUserMessage } from '@canopy/core-runtime/node/chat/state/services/chat-user-prompt-record';
import { messageOrigins } from '@canopy/core-runtime/node/chat/state/services/chat-input-bot-origins';
import type {
  AgentScheduledSend,
  ChatSendMessageRequest,
} from '@canopy/desktop-shared/types';
import type { BotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import {
  APP_ADVISOR_BOT_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import {
  CORE_QUERY_DEFINITIONS,
  CoreChatMessageSendAgentSendSchema,
  type WorkerAgentAppToolRunRequest,
} from '@canopy/protocol/canopy-core';
import { runScheduleThroughService } from '../../automations/__tests__/scheduled-run-through-service';
import {
  HOST_SEND_CHAT,
  withHostSendHarness,
  type Harness,
} from './daemon-host-send-payer-suite';

const { chatId: CHAT_C, ...PLACE } = HOST_SEND_CHAT;
const CHAT_B = 'chat-b';
const FROM = { ...PLACE, chatId: CHAT_B };
const TO = {
  projectId: PLACE.projectId,
  taskId: PLACE.worktreeId,
  chatId: CHAT_C,
};
const BOT = 'bot_00000000000000000000000001';
const TITLE = 'Sender chat';
const SEND = {
  type: 'projects.send_message',
  ...TO,
  text: 'Look at this',
} as const;
const WAKE_UP = { watcherDeliveryId: 'd', watcherFired: { kind: 'ci' } };

type Starter = 'unknown' | 'ordinary' | 'bot';
type Reader =
  | 'the app runs'
  | 'the app stores'
  | 'the app stores as a message'
  | 'core-daemon runs';
type Route = 'direct' | 'scheduled';

const typed = (
  extra: Partial<ChatSendMessageRequest>,
): ChatSendMessageRequest => ({
  ...FROM,
  userMessageId: 'b-start',
  text: 'Check the build',
  ...extra,
});

const STEP = {
  executionId: 'execution-1',
  pipelineId: 'pipeline-1',
  stepId: 'send',
  pipelineName: 'Report',
  owner: { kind: 'personal' },
} as const;

async function workflow(
  botModeOrigins: BotModeOrigins | undefined,
): Promise<ChatSendMessageRequest> {
  const { buildPipelineSenderRequest } =
    await import('../../agent-messaging/sender-context');
  return typed(
    await buildPipelineSenderRequest(
      {
        ...STEP,
        botModeOrigins,
      },
      'b-start',
      PLACE.projectId,
    ),
  );
}

const STARTS: Readonly<
  Record<
    string,
    { readonly starter: Starter; request(): Promise<ChatSendMessageRequest> }
  >
> = {
  'a workflow that saved nothing': {
    starter: 'unknown',
    request: () => workflow(undefined),
  },
  'a hook': {
    starter: 'unknown',
    request: () => Promise.resolve(typed({ initiationSource: 'hook' })),
  },
  'a schedule an agent ran now without proof': {
    starter: 'unknown',
    request: () =>
      Promise.resolve(
        typed({
          initiationSource: 'automation',
          botModeOriginsUnrecorded: true,
        }),
      ),
  },
  'a watcher that saved nothing': {
    starter: 'unknown',
    request: () => Promise.resolve(typed(WAKE_UP)),
  },
  'a workflow that saved an empty list': {
    starter: 'ordinary',
    request: () => workflow([]),
  },
  'a person': {
    starter: 'ordinary',
    request: () => Promise.resolve(typed({ initiationSource: 'user' })),
  },
};

const LIST: Readonly<Record<Starter, BotModeOrigins | undefined>> = {
  unknown: undefined,
  ordinary: [],
  bot: [BOT],
};

let spies: { mockRestore(): void }[] = [];

function answer(
  module: object,
  answers: Readonly<Record<string, unknown>>,
): void {
  for (const [name, value] of Object.entries(answers))
    spies.push(
      jest
        .spyOn(module as Record<string, () => unknown>, name)
        .mockImplementation(() => value),
    );
}

async function setTheScene(modesOn: boolean): Promise<void> {
  const [
    rollout,
    owners,
    targets,
    worktrees,
    chats,
    sidebar,
    folders,
    policy,
    discovery,
    port,
  ] = await Promise.all([
    import('../../bots/bot-modes-rollout'),
    import('../../lib/project-owner'),
    import('../../services/background-execution-context'),
    import('../../lib/workspace-persistence'),
    import('../../services/session-chat-scope-reads'),
    import('../../lib/sidebar-items'),
    import('../../lib/cowork-folder-guard'),
    import('../../automations/schedule-mutation-policy'),
    import('../../project-discovery/chat-target'),
    import('../../ipc/chat-state'),
  ]);
  answer(rollout, { isBotModesEnabled: modesOn });
  answer(owners, {
    resolveProjectSavedOwner: Promise.resolve({ kind: 'personal' }),
  });
  answer(targets, {
    resolveBackgroundWorkspaceTarget: Promise.resolve({
      workspaceType: 'single-repo',
    }),
  });
  answer(worktrees, {
    readWorkspaceWorktreesDetailed: Promise.resolve({
      authority: 'ok',
      worktrees: [{ uuid: PLACE.worktreeId }],
    }),
  });
  answer(chats, {
    readSessionChatScope: Promise.resolve({
      tabsFile: { tabs: [{ id: CHAT_B, title: TITLE }] },
    }),
  });
  answer(sidebar, {
    readWorkspaceIndexEntry: Promise.resolve({ name: 'Project' }),
  });
  answer(folders, { assertCoworkChatRootPresent: Promise.resolve() });
  answer(policy, {
    refusesAutomationTurnScheduleMutation: Promise.resolve(false),
  });
  answer(discovery, {
    resolveAuthorizedChatTarget: Promise.resolve({
      address: TO,
      projectType: 'code',
      scope: {
        workspaceId: PLACE.projectId,
        worktreeId: PLACE.worktreeId,
        chatId: CHAT_C,
      },
      title: 'Target chat',
      acceptsInput: true,
    }),
  });
  answer(port, { getChatStateCommandPort: {} });
}

async function runTurn(
  { repository, call }: Harness,
  started: ChatSendMessageRequest,
  reader: Reader,
): Promise<void> {
  const [gate, hosted, state, access] = await Promise.all([
    import('../../services/chat-state-construction-gate'),
    import('../daemon-chat-provider-event-route'),
    import('../../services/chat-state-service'),
    import('../desktop-runtime-access'),
  ]);
  const tab = {
    id: CHAT_B,
    title: TITLE,
    createdAt: '2026-12-26T00:00:00.000Z',
    providerType: 'claude',
    messages: [buildUserMessage(started, 1)],
  };
  await repository.transact(
    PLACE,
    [{ type: 'tab.created', tab: tab as never }],
    { source: 'automation', chatIds: [CHAT_B] },
  );
  const row = {
    id: started.userMessageId,
    state: 'picked-up',
    payload: started,
    attempts: [],
  };
  const runs = reader === 'the app runs';
  answer(gate, {
    isChatStateConstructionAdmitted: !runs && reader !== 'core-daemon runs',
  });
  answer(hosted, {
    mainHostedTurnInputs: reader === 'core-daemon runs' ? undefined : [started],
  });
  answer(state, {
    getChatStateService: {
      getTurnState: (): undefined => undefined,
      getChatTabAndRuntime: (): Promise<object> =>
        Promise.resolve({
          tab: {
            ...tab,
            ...(reader === 'the app stores' && {
              inputDelivery: { version: 1, epoch: 0, rows: [row] },
            }),
          },
          runtime: {
            activeTurn: { userMessageId: started.userMessageId, startedAt: 1 },
          },
        }),
    },
  });
  answer(access, {
    getDesktopCanopyRuntime: {
      query: async (
        name: 'core.chat.snapshot.get' | 'core.chat.transcript.page',
        params: object,
      ): Promise<unknown> =>
        CORE_QUERY_DEFINITIONS[name].result.parse(
          await call(name, params, true),
        ),
    },
  });
}

async function messageFrom(
  send: (ready: Error) => Promise<void>,
): Promise<ChatSendMessageRequest> {
  const senders = await import('../../agent-messaging/sender-context');
  const ready = new Error('The message is ready to leave.');
  let sent: ChatSendMessageRequest | undefined;
  const last = jest
    .spyOn(senders, 'revalidateAgentSenderRequest')
    .mockImplementation((request) => {
      sent = request;
      return Promise.reject(ready);
    });
  spies.push(last);
  await send(ready);
  if (!sent) throw new Error('Expected a message to the other chat');
  return sent;
}

async function sendDirectly(): Promise<ChatSendMessageRequest> {
  const { dispatchAgentChatSend } =
    await import('../../agent-messaging/send-orchestration');
  return messageFrom((ready) =>
    expect(
      dispatchAgentChatSend(SEND, {
        caller: { kind: 'project_root', source: FROM },
      }),
    ).rejects.toBe(ready),
  );
}

async function sendWithTool(
  messageId: string,
  told: Partial<WorkerAgentAppToolRunRequest>,
): Promise<ChatSendMessageRequest> {
  const [
    { DAEMON_APP_TOOL_FAILED, runAppToolForDaemonTurn },
    { createDesktopProjectBotPort },
    { windowAgentInterfacePort },
    { daemonChatTurnOrigins },
  ] = await Promise.all([
    import('../daemon-app-tools'),
    import('../../agent-actions/desktop-project-bot-port'),
    import('../../agent-host-adapters/window-agent-interface-port'),
    import('../../bots/bot-mode-origins'),
  ]);
  const unexpected = (): Promise<never> =>
    Promise.reject(new Error('unexpected'));
  const actions = createDesktopProjectBotPort(() =>
    Promise.resolve({
      agentMessageAdmission: () =>
        Promise.resolve({
          check: (): undefined => undefined,
          refusal: (): undefined => undefined,
        }),
      agentChatStartAdmission: unexpected,
      agentChatStartPrecheck: unexpected,
      agentStartedChatMessageAdmission: unexpected,
    }),
  );
  const request: WorkerAgentAppToolRunRequest = {
    kind: 'owner.appTool.run',
    ...FROM,
    messageId,
    toolUseId: 'toolu_1',
    cwd: '/wt',
    approvalMode: 'ask',
    startedBy: 'other',
    tool: 'dispatch_action',
    input: { action: SEND },
    ...told,
  };
  return messageFrom((ready) => {
    let thrown: unknown;
    return expect(
      runAppToolForDaemonTurn(request, new AbortController().signal, {
        runningTurn: () => Promise.resolve(messageId),
        chatOrigins: daemonChatTurnOrigins,
        projectType: () => 'single-repo',
        readAuthority: () =>
          Promise.resolve({
            approvalMode: 'ask',
            chatApprovalMode: 'ask',
            sessionApprovalRules: [],
          }),
        interfacePort: () =>
          Promise.resolve(windowAgentInterfacePort(() => null)),
        runEditorTool: unexpected,
        execute: async (_tool, _input, host) => {
          const answered = await actions
            .dispatch(SEND, {
              host,
              scope: {
                workspaceId: FROM.projectId,
                worktreeId: FROM.worktreeId,
                chatId: FROM.chatId,
              },
            })
            .catch((error: unknown) => {
              thrown = error;
              throw error;
            });
          return { text: JSON.stringify(answered) };
        },
      }),
    )
      .rejects.toThrow(DAEMON_APP_TOOL_FAILED)
      .then(() => expect(thrown).toBe(ready));
  });
}

async function schedule(): Promise<AgentScheduledSend> {
  const service = await import('../../automations/service');
  const { dispatchAgentChatSchedule } =
    await import('../../agent-messaging/schedule-orchestration');
  let saved: AgentScheduledSend | undefined;
  answer(service, {
    getAutomationsService: {
      create: (
        _request: unknown,
        trusted: { agentScheduledSend: AgentScheduledSend },
      ): Promise<unknown> => {
        saved = structuredClone(trusted.agentScheduledSend);
        return Promise.resolve({
          ok: true,
          activity: { id: 'schedule-1', name: 'Later', createdAt: 'now' },
        });
      },
    },
  });
  await dispatchAgentChatSchedule(
    {
      type: 'projects.schedule_message',
      ...TO,
      text: 'Look at this',
      runAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
    { caller: { kind: 'project_root', source: FROM } },
  );
  if (!saved) throw new Error('Expected a saved message');
  return saved;
}

async function sendWhenDue(
  agentScheduledSend: AgentScheduledSend,
): Promise<ChatSendMessageRequest> {
  const { inApp, inCoreDaemon } = await runScheduleThroughService({
    agentScheduledSend,
  });
  expect(inCoreDaemon).toEqual([]);
  const [sent] = inApp;
  if (!sent) throw new Error('Expected the scheduled message');
  return sent;
}

async function arrives(
  { call, message, starter }: Harness,
  { userMessageId, ...sent }: ChatSendMessageRequest,
  expected: Starter,
): Promise<void> {
  const list = LIST[expected];
  expect(sent.agentSenderProvenance?.botModeOrigins).toEqual(list);
  const commandId = randomUUID();
  await expect(
    call(
      'core.chat.message.send',
      {
        scope: { workspaceId: PLACE.projectId, worktreeId: PLACE.worktreeId },
        commandId,
        chatId: CHAT_C,
        messageId: userMessageId,
        text: sent.text,
        _meta: { idempotencyKey: commandId },
        agentSend: CoreChatMessageSendAgentSendSchema.parse({
          version: 1,
          agentSent: sent.agentSent,
          provenance: sent.agentSenderProvenance,
          hiddenContext: sent.hiddenContext,
        }),
      },
      true,
    ),
  ).resolves.toMatchObject({ outcome: 'applied' });
  const row = await message(userMessageId);
  if (!row) throw new Error('Expected the message in its chat');
  expect(row.botModeOrigins).toEqual(list);
  expect(messageOrigins(row as never)).toEqual(list ?? []);
  await expect(starter(userMessageId)).resolves.toBe(expected);
}

export function registerAgentMessageBotRecordSuite(): void {
  describe('a chat an agent messages from a turn nobody recorded Bots for', () => {
    afterEach(() => {
      for (const spy of spies) spy.mockRestore();
      spies = [];
    });

    it('declines a scheduled workflow with an unreadable list before sending to a project chat', async () => {
      await setTheScene(true);
      const [senders, commands, { dispatchAgentChatSend }] = await Promise.all([
        import('../../agent-messaging/sender-context'),
        import('../core-chat-command-adapter'),
        import('../../agent-messaging/send-orchestration'),
      ]);
      const build = jest.spyOn(senders, 'buildPipelineSenderRequest');
      const dispatch = jest.spyOn(commands, 'dispatchTrustedChatCommand');
      spies.push(build, dispatch);
      await expect(
        dispatchAgentChatSend(SEND, {
          caller: {
            kind: 'pipeline',
            source: {
              ...STEP,
              automation: {
                automationId: 'schedule-1',
                automationName: 'Morning report',
              },
              botModeOrigins: 'floor',
            },
          },
        }),
      ).rejects.toMatchObject({ code: 'not_found' });
      expect(build).toHaveBeenCalledTimes(1);
      await expect(build.mock.results[0]?.value).rejects.toMatchObject({
        code: 'authorization_conflict',
      });
      expect(dispatch).not.toHaveBeenCalled();
    });

    const turns = (
      route: Route,
      readers: readonly Reader[],
    ): [string, Reader, string, Route][] =>
      Object.keys(STARTS).flatMap((start) =>
        readers.flatMap((reader) =>
          ['off', 'on'].map((modes): [string, Reader, string, Route] => [
            start,
            reader,
            modes,
            route,
          ]),
        ),
      );

    it.each([
      ...turns('direct', [
        'the app runs',
        'the app stores',
        'the app stores as a message',
      ]),
      ...turns('scheduled', ['the app runs']),
    ])(
      'a turn of %s that %s, with Bot modes %s: a %s message',
      async (start, reader, modes, route) => {
        const found = STARTS[start];
        if (!found) throw new Error(`No turn of ${start}`);
        await setTheScene(modes === 'on');
        await withHostSendHarness(async (harness) => {
          await runTurn(harness, await found.request(), reader);
          await arrives(
            harness,
            route === 'direct'
              ? await sendDirectly()
              : await sendWhenDue(await schedule()),
            found.starter,
          );
        });
      },
    );

    it.each<
      [
        string,
        Partial<ChatSendMessageRequest>,
        Partial<WorkerAgentAppToolRunRequest>,
        Starter,
      ]
    >([
      [
        'nobody but the person',
        { ...WAKE_UP, botModeOrigins: [] },
        { botModeOrigins: [] },
        'ordinary',
      ],
      [
        'a Bot',
        { ...WAKE_UP, botModeOrigins: [BOT] },
        { origins: { kind: 'set', origins: [BOT] } },
        'bot',
      ],
      ['nobody it can name', WAKE_UP, { starterUnrecorded: true }, 'unknown'],
      [
        'an email',
        {
          watcherFired: { kind: 'bot-trigger:v1:gmail:live' },
          botModeOrigins: 'floor',
        },
        {},
        'unknown',
      ],
    ])(
      'a wake-up core-daemon runs, with %s behind it, messages another chat with its own tool, and the message says so there',
      async (_who, wakeUp, told, expected) => {
        await setTheScene(false);
        await withHostSendHarness(async (harness) => {
          const started = typed(wakeUp);
          await runTurn(harness, started, 'core-daemon runs');
          await arrives(
            harness,
            await sendWithTool(started.userMessageId, told),
            expected,
          );
        });
      },
    );

    it.each<[string, Starter, BotModeOrigins, boolean]>([
      ['an empty list from before the mark', 'unknown', [], false],
      ['a Bot from before the mark', 'bot', [BOT], false],
      ['an empty list someone checked', 'ordinary', [], true],
    ])(
      'a message scheduled earlier with %s starts its turn as %s',
      async (_name, expected, botModeOrigins, checked) => {
        await setTheScene(false);
        await withHostSendHarness(async (harness) => {
          await runTurn(
            harness,
            typed({ initiationSource: 'user' }),
            'the app runs',
          );
          const { botModeOriginsChecked, ...saved } = await schedule();
          expect(botModeOriginsChecked).toBe(true);
          await arrives(
            harness,
            await sendWhenDue({
              ...saved,
              provenance: { ...saved.provenance, botModeOrigins },
              ...(checked && { botModeOriginsChecked }),
            }),
            expected,
          );
        });
      },
    );

    it.each<[string, BotModeOrigins | undefined]>([
      ['nothing', undefined],
      ['an empty list', []],
    ])(
      "a Bot's own message, which alone can wait for a free slot, names its Bot when %s was saved",
      async (_name, held) => {
        await setTheScene(true);
        const entries = await import('../../lib/cowork-work-entries');
        answer(entries, {
          listWorkEntryIds: Promise.resolve([PLACE.worktreeId]),
          resolveWorkEntryForChat: Promise.resolve({
            entryId: PLACE.worktreeId,
            archivedInEntryId: null,
          }),
        });
        const { buildAgentSenderRequest } =
          await import('../../agent-messaging/sender-context');
        await expect(
          buildAgentSenderRequest(
            { ...FROM, projectId: projectIdForBotId(BOT) },
            'held-message',
            PLACE.projectId,
            held,
          ),
        ).resolves.toMatchObject({
          agentSenderProvenance: { botModeOrigins: [BOT] },
        });
      },
    );

    it.each<[string, BotId, string, boolean, string | undefined]>([
      ['the default Bot', APP_ADVISOR_BOT_ID, 'Orchestrator', true, undefined],
      [
        'the default Bot under its former name',
        APP_ADVISOR_BOT_ID,
        'App Advisor',
        true,
        undefined,
      ],
      [
        'the default Bot, renamed',
        APP_ADVISOR_BOT_ID,
        'Juniper',
        true,
        'Juniper',
      ],
      [
        'the default Bot, renamed, with Bots off',
        APP_ADVISOR_BOT_ID,
        'Juniper',
        false,
        undefined,
      ],
      ['a Bot the person made', BOT, 'Release', true, 'Release'],
    ])(
      'a message from %s carries the name to show',
      async (_name, botId, stored, botsOn, botName) => {
        await setTheScene(false);
        const [entries, gate, store] = await Promise.all([
          import('../../lib/cowork-work-entries'),
          import('../../bots/gate'),
          import('../../bots/store-runtime'),
        ]);
        answer(entries, {
          listWorkEntryIds: Promise.resolve([PLACE.worktreeId]),
          resolveWorkEntryForChat: Promise.resolve({
            entryId: PLACE.worktreeId,
            archivedInEntryId: null,
          }),
        });
        answer(gate, { isBotsExperimentEnabled: botsOn });
        answer(store, {
          getBotRegistryStore: {},
          readBotRegistryLoadState: Promise.resolve({
            status: 'loaded',
            record: { botId, name: stored },
          }),
        });
        const { agentOriginChatLabel, buildAgentSenderRequest } =
          await import('../../agent-messaging/sender-context');
        const source = { ...FROM, projectId: projectIdForBotId(botId) };
        const { agentSent } = await buildAgentSenderRequest(
          source,
          'named-message',
          PLACE.projectId,
          undefined,
        );
        expect(agentSent).toMatchObject({ projectLabel: 'Orchestrator' });
        expect(agentSent).toHaveProperty('chatTitle', TITLE);
        expect(agentSent?.botName).toBe(botName);
        await expect(agentOriginChatLabel(source)).resolves.toBe(
          `“${TITLE}” in ${botName ?? 'Orchestrator'}`,
        );
      },
    );
  });
}
