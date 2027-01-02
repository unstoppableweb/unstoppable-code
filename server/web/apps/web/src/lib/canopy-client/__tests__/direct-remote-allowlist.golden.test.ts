import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  CommandName,
  ConnectionStatusEvent,
  DomainEventName,
  QueryName,
} from '@canopy/app-core';
import { createChatStore } from '@canopy/app-state';
import {
  RemoteIpcChannelUnauthorizedError,
  UnsupportedOperationError,
  createIpcCanopyClient,
} from '@canopy/ipc-canopy-client';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import {
  CHANNEL_UNAVAILABLE_CODE,
  RemoteChannelUnavailableError,
  type RemoteFilesOnlyFeature,
  type RemoteIpcTransport,
} from '@canopy/protocol/remote-control';
import {
  BROWSER_CONTROLLER_CHANNELS,
  REMOTE_COMMAND_CHANNELS,
  REMOTE_EVENT_CHANNELS,
  REMOTE_IPC_CHANNELS as C,
  REMOTE_QUERY_CHANNELS,
  browserInvocationAllowed,
  deriveRemoteIpcChannels,
  remoteOperationChannelUse,
  type RemoteOperationChannels,
} from '@canopy/protocol/remote-control/channels';
import type { RemoteControlEntityEnvelope } from '@canopy/protocol/remote-control/shell';
import { resolveChatCommandRoute } from '@/components/chat/chat-command-route';
import { mergeChatShellStates } from '@/components/chat/chat-shell-state';
import {
  followPairedChat,
  PairedChatsContext,
  useRunningPairedChatIds,
} from '@/components/chat/paired-chat-thread';
import { PairedChatView } from '@/components/chat/paired-chats-empty';
import {
  pairedChatsOf,
  shellStateFromFilesOnly,
  shellStateFromSessionViewModel,
} from '@/components/chat/use-direct-remote-control';
import { canOpenAgentSentSender } from '@/components/remote-control/agent-sent-sender-access';
import { selectAppAdvisorWorkEntries } from '@/components/remote-control/remote-control-app-advisor-chat';
import { listScriptsForTarget } from '@/components/remote-control/remote-control-scripts-panel';
import {
  applyRemoteControlEntity,
  emptyRemoteControlShellState,
  type RemoteControlChatSummaryEntity,
} from '@/components/remote-control/remote-control-types';
import { buildCloudShellState } from '@/lib/cloud-client/cloud-snapshot';
import { connectedFilesOnly } from '@/lib/remote-control-direct/owner-host';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { createCloudCanopyClient } from '../cloud-canopy-client';
import { effectiveDirectCapabilities } from '../direct-capabilities';
import {
  BROWSER_CONTROLLER_CHANNEL_SET,
  DIRECT_REMOTE_BASE_CAPABILITIES,
  WEB_DIRECT_REMOTE_OPERATIONS,
  createDirectRemoteChild,
  directAuthorityId,
  directRemoteCapabilities,
} from '../direct-remote-child';
import { dispatchRemoteShellCommand } from '../remote-shell-commands';
import { alignShellToSessionViewModel } from '../shell-view-model';
import { createWorkspacesCanopyClient } from '../workspaces-canopy-client';

const NOW = '2026-11-08T00:00:00.000Z';
const ID = '00000000-0000-4000-8000-000000007444';
const SHA = 'a'.repeat(64);
const BOT = 'bot_01hzx3k7q8m2v4c6b9n0p1r5st';
const TASK = { projectId: 'single', worktreeId: 'wt-a' };
const CHAT = { ...TASK, chatId: 'chat-1' };
const RECOVERY = { workspaceId: 'single', operationId: ID, revision: SHA };
const PENDING = [{ operationId: ID, confirmation: 'b'.repeat(64) }];
const DESCRIBED = { intent: 'delete', expectedCreatedAt: NOW };
const PLUGIN = { marketplaceId: 'acme', pluginName: 'lint' };
const BUILT_IN = {
  marketplaceId: 'curated/cloud',
  pluginName: 'notes',
  providers: ['claude', 'codex'],
};
const COWORK_CHAT = {
  localId: 'chat-s',
  projectLocalId: 'cowork',
  workEntryId: 'entry-1',
};
const BRANCHES = {
  supported: true,
  branches: [{ name: 'main', isRemote: false, isCurrent: true }],
  defaultBranch: 'main',
};
const REPLIES: Partial<Record<string, unknown>> = {
  [C.projectsLoad]: {
    items: ['single', 'multi'].map((id) => ({
      id,
      type: `${id}-repo`,
      repoPath: '/repos/single',
      worktrees: ['wt-a', 'wt-b'].map((uuid) => ({
        uuid,
        displayName: uuid,
        createdAt: NOW,
      })),
    })),
  },
  [C.homeListBranchTargets]: BRANCHES,
  [C.fileTreeRoots]: {
    roots: [{ repoId: 'repo-1', repoName: 'Repo', absolutePath: '/root/' }],
  },
  [C.chatCommand]: { commandId: 'c', revision: 1, outcome: 'applied' },
  [C.pipelinesDiscoverProject]: {
    success: true,
    data: [{ id: 'p-1', filePath: '/wt/.canopy/p.yml' }],
  },
  [C.pipelinesGet]: { success: true, data: { content: 'name: p' } },
  [C.worktreeGetPath]: '/wt',
  [C.repoDefaultCloneDir]: '/clones',
  [C.workspaceCreateWorktree]: { id: 'wt-new', branchName: 'b' },
  [C.worktreeListRepoEntries]: [{ repoId: 'repo-1', repoName: 'One' }],
  [C.desktopSessionSnapshot]: {
    workspaces: [],
    standaloneChats: [COWORK_CHAT],
  },
  [C.chatGetState]: {
    revision: 2,
    tabsFile: {
      tabs: [{ id: 'chat-1', transcript: { messageCount: 1 } }, { id: 'c2' }],
    },
  },
  [C.modelRegistryGet]: { claude: [{ id: 'opus' }], codex: [] },
  [C.workEntriesCreate]: { entry: { id: 'entry-2' } },
  [C.workEntriesList]: {
    entries: [{ id: 'entry-a', title: 'Trip', createdAt: NOW }],
  },
  [C.editorResolveInvocable]: {
    insertText: '/review ',
    invocationKey: 'review',
    enable: {
      ...TASK,
      tabId: 'chat-1',
      pluginSelections: {},
      expectedPluginSelections: {},
    },
  },
};

type Replies = Readonly<Record<string, (payload: unknown) => unknown>>;
type Sent = {
  operation: string;
  channel: string;
  args?: unknown[];
  refused?: true;
};

function computer(
  options: {
    status?: ConnectionStatusEvent['status'];
    eligible?: boolean;
    paired?: boolean;
    refuses?: string;
    editTokens?: () => boolean;
    cloud?: ReturnType<typeof createCloudCanopyClient>;
    replies?: Replies;
    child?: Partial<Parameters<typeof createDirectRemoteChild>[0]>;
  } = {},
) {
  const sent: Sent[] = [];
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const running = { operation: '' };
  const transport: RemoteIpcTransport = {
    invoke: (channel, ...args) => {
      sent.push({ operation: running.operation, channel, args });
      if (channel === options.refuses)
        return Promise.reject(new RemoteChannelUnavailableError(channel));
      const reply = options.replies?.[channel];
      if (reply) return Promise.resolve(reply(args[0]));
      if (channel === C.voiceCallSignal) return Promise.resolve(voice(args[0]));
      return Promise.resolve(REPLIES[channel] ?? { success: true });
    },
    send: (channel) => {
      sent.push({ operation: running.operation, channel });
    },
    on: (channel, listener) => {
      sent.push({ operation: running.operation, channel });
      const set = listeners.get(channel) ?? new Set();
      listeners.set(channel, set.add(listener));
      return () => void set.delete(listener);
    },
  };
  const yes = (): boolean => true;
  const child = createDirectRemoteChild({
    transport,
    appAdvisorTransport: transport,
    uploadFile: (fileName) => Promise.resolve(`/uploads/${fileName}`),
    settleSecretRequest: () => Promise.resolve({ accepted: true }),
    botsSupport: () => 'supported',
    botsArchiveSupport: () => 'supported',
    suggestedBotsSupported: yes,
    botTriggersSupported: yes,
    botSchedulesSupported: yes,
    botWorkSupported: yes,
    botModeSupported: yes,
    botSignInsSupported: yes,
    archiveScheduleImpactSupported: yes,
    chatWorkflowRunsSupported: yes,
    chatWorkflowAgentTranscriptsSupported: yes,
    voiceCallsSupported: yes,
    slackInterestTermsSupported: yes,
    rootRelativeFilesSupported: yes,
    ...(options.editTokens && {
      deliveryEditTokensSupported: options.editTokens,
    }),
    subscribeConnectionStatus: (handler) => {
      handler({ status: options.status ?? 'active', occurredAt: NOW });
      return () => undefined;
    },
    openExternalUrl: () => undefined,
    ...options.child,
  });
  const client = createWorkspacesCanopyClient({
    cloud: options.cloud ?? null,
    remote:
      options.paired === false
        ? null
        : { authorityId: directAuthorityId('device-1'), client: child },
    isRemoteCommandEligible: () => options.eligible ?? true,
    createVoicePeer: (events) => ({
      offer: () => {
        events.onLocalCandidate({
          candidate: 'candidate:1 1 udp 1 192.0.2.1 5000 typ host',
          sdpMid: '0',
          sdpMLineIndex: 0,
        });
        return Promise.resolve('v=0 offer');
      },
      accept: () => Promise.resolve(),
      addRemoteCandidates: () => Promise.resolve(),
      setMicrophoneEnabled: () => undefined,
      level: () => 0,
      outputLevel: () => 0,
      close: () => undefined,
    }),
  });
  return {
    child,
    client,
    transport,
    sent,
    running,
    emit: (channel: string, payload: unknown): void =>
      listeners.get(channel)?.forEach((listener) => listener(payload)),
    argsOf: (channel: string): unknown[] =>
      sent.filter((each) => each.channel === channel).map((each) => each.args),
  };
}

function voice(request: unknown): unknown {
  const text = JSON.stringify(request);
  if (text.includes('"capabilities"'))
    return { version: 2, available: true, iceServers: [], relayOnly: false };
  if (text.includes('"start"'))
    return {
      callId: 'call_demo_0123456789',
      answer: { type: 'answer', sdp: 'v=0 answer' },
      expiresAt: Date.parse(NOW) + 60_000,
    };
  return { ok: true };
}

function args<T>(value: unknown): T {
  return value as T;
}

const ANYTHING = {
  ...CHAT,
  workspaceId: 'single',
  workspaceLocalId: 'single',
  worktreeLocalId: 'wt-a',
  scope: 'worktree',
  fileRootLocalId: 'repo-1',
  relativePath: 'a.ts',
  path: 'src/App.ts',
  before: null,
  model: 'opus',
  thinkingLevel: 'high',
  settings: { planMode: false },
  requestId: 'q-1',
  remoteUrl: 'https://example.com/r.git',
  label: 'Label',
  hidden: true,
  order: ['plans'],
  activeWorkspaceId: 'single',
  overWorkspaceId: 'multi',
  hookKey: 'lint',
  pipelineId: 'p-1',
  jobId: 'job-1',
  provider: 'claude',
};
const TASK_TARGET = { workspaceLocalId: 'single', worktreeLocalId: 'wt-a' };
const inPayload = (fields: object): object[] => [
  { payload: { ...ANYTHING, ...fields } },
];
const standalone = inPayload({
  scope: 'standalone',
  projectLocalId: 'cowork',
  chatId: 'chat-s',
});

const CALLS: Partial<Record<string, object[]>> = {
  'installedItems.listStatus': [{}, { context: { kind: 'personal' } }],
  'providerUsage.get': [{}, { workspaceLocalId: 'single' }],
  'providerUsage.refresh': [
    { provider: 'claude', workspaceLocalId: 'single' },
    { provider: 'codex' },
  ],
  'plugins.install': [PLUGIN],
  'plugins.installBuiltIn': [BUILT_IN],
  'pipeline.execution': [
    { payload: { executionId: 'exec-1' }, target: TASK_TARGET },
  ],
  'workspace.delete': ['single', 'multi'].flatMap((workspaceId) => [
    { workspaceId },
    { workspaceId, supersedeInterruptedDeletion: 'op-1' },
    { workspaceId, discardPendingRecovery: PENDING },
  ]),
  'worktree.discard.describe': [
    { workspaceId: 'single', worktreeId: 'wt-a', recovery: DESCRIBED },
  ],
  'worktree.recovery.resolve': [{ ...RECOVERY, action: 'delete-hold' }],
  'worktree.recovery.finish': [RECOVERY],
  'worktree.recovery.setAside': [RECOVERY],
  'worktree.create': [
    { workspaceId: 'single' },
    { workspaceId: 'single', baseBranch: 'remote:main' },
    { workspaceId: 'multi', baseWorktreeId: 'wt-a', forkOpenTabs: true },
  ],
  'worktree.archive': [
    { workspaceId: 'single', worktreeId: 'wt-a' },
    { workspaceId: 'multi', worktreeId: 'wt-b' },
  ],
  'pr.action': ['commit_and_push', 'push', 'pull'].map((action) => ({
    ...ANYTHING,
    action,
    commitMessage: 'msg',
  })),
  'chat.markRead': standalone,
  'chat.setUnread': standalone,
  'chat.setPluginSelections': [
    {
      payload: {
        ...CHAT,
        selections: {},
        basedOnChatPlugins: { pluginSelections: {} },
      },
    },
  ],
  'standaloneChat.cancel': standalone,
  'standaloneChat.setModel': standalone,
  'standaloneChat.setPluginSelections': standalone,
  'standaloneChat.archive': inPayload({
    projectLocalId: 'cowork',
    chatId: 'chat-s',
    workEntryId: 'entry-1',
  }),
  'standaloneChat.send': inPayload({
    projectLocalId: 'cowork',
    chatId: 'chat-new',
    message: 'Hi',
  }),
  'appAdvisor.send': [{ payload: { text: 'Hi', model: 'opus' } }],
  'appAdvisor.createTab': [{ payload: { chatId: 'chat-10' } }],
  'appAdvisor.dismissQuestion': inPayload({ requestId: 'q-2' }),
};

async function driveEverything(): Promise<ReturnType<typeof computer>> {
  const web = computer();
  const { child, client, sent, running, emit } = web;
  const run = async (name: string, call: () => Promise<unknown>) => {
    running.operation = name;
    await call().catch((error: unknown) => {
      if (error instanceof RemoteIpcChannelUnauthorizedError)
        sent.push({ operation: name, channel: error.channel, refused: true });
    });
  };
  const callsOf = (name: string): unknown[] =>
    CALLS[name] ?? [{ ...ANYTHING, payload: ANYTHING }];
  for (const name of Object.keys(REMOTE_QUERY_CHANNELS).filter(
    (each): each is QueryName => each in REMOTE_QUERY_CHANNELS,
  ))
    for (const call of callsOf(name))
      await run(name, () => client.query(name, args(call)));
  running.operation = 'appAdvisor.changed';
  const stop = client.subscribe('appAdvisor.changed', () => undefined);
  for (const requestId of ['q-1', 'q-2'])
    emit(C.appAdvisorToolRequest, {
      requestId,
      kind: 'ask_user_question',
      chatId: 'chat-1',
      question: { question: 'Which?', options: ['A'] },
    });
  for (const name of Object.keys(REMOTE_COMMAND_CHANNELS).filter(
    (each): each is CommandName => each in REMOTE_COMMAND_CHANNELS,
  ))
    for (const call of callsOf(name))
      await run(name, () => client.command(name, args(call)));
  stop();
  for (const name of Object.keys(REMOTE_EVENT_CHANNELS).filter(
    (each): each is DomainEventName => each in REMOTE_EVENT_CHANNELS,
  ))
    for (const filter of [undefined, { ...TASK, chatLocalId: 'chat-1' }])
      await run(name, async () =>
        client.subscribe(name, () => undefined, filter)(),
      );

  const scope = {
    workspaceId: 'demo-project',
    worktreeId: 'demo-main',
    chatId: 'chat-1',
  };
  const target = {
    kind: 'delegation',
    chatId: 'chat-1',
    delegationId: 'delegation-1',
    runGeneration: 1,
  } as const;
  const { signal } = new AbortController();
  const read = { scope, target, messageId: 'message-1' };
  const { transcripts, workflowRuns, slackInterestTerms, harnessSetup } =
    client;
  const { bots } = child;
  const content = {
    ...read,
    blockOrdinal: 0,
    field: 'output',
    offset: 0,
    limit: 64,
  } as const;
  const setup = harnessSetup;
  if (!setup || !bots) throw new Error('missing harnessSetup or bots');
  const members: [string, (() => unknown)[]][] = [
    [
      'transcripts',
      [
        () => transcripts?.delegationPage({ scope, target }, signal),
        () => transcripts?.content(content, signal),
        () => transcripts?.blocks({ ...read, limit: 8 }, signal),
      ],
    ],
    [
      'bots',
      [
        () => bots.list(),
        () => bots.archive({ botId: BOT }),
        () => bots.archiveProgress({ botId: BOT }),
        () => bots.unarchive({ botId: BOT }),
        () =>
          bots.suggestedBots?.({
            organizationId: 'org-1',
            expectedAccountId: 'account-1',
          }),
        () => bots.subscribe(() => undefined)(),
        () => bots.botTriggers?.(BOT),
        () => bots.botSchedules?.(BOT),
        () => bots.botWork?.(BOT),
        () => bots.botMode?.(BOT),
        () => bots.botSignIns?.(BOT),
        () =>
          bots.resolveBotSignIn?.(
            {
              itemId: 'bot_sign_in_0b8a3c1e-5d2f-4a6b-9c7d-1e2f3a4b5c6d',
              botId: BOT,
              origin: 'https://mail.example.com',
              lastAt: NOW,
              runTitle: null,
            },
            'dismissed',
          ),
      ],
    ],
    [
      'archiveScheduleImpact',
      [
        () =>
          client.archiveScheduleImpact?.list({
            projectId: 'demo-project',
            worktreeId: 'demo-main',
            chatIds: ['chat-1'],
          }),
      ],
    ],
    ['workflowRuns', [() => workflowRuns?.read(scope, 'wf_demo')]],
    [
      'workflowAgentTranscripts',
      [() => workflowRuns?.agentTranscripts?.read(scope, 'wf_demo', 'agent-1')],
    ],
    [
      'slackInterestTerms',
      [
        () => slackInterestTerms?.list({ kind: 'bot', botId: BOT }),
        () => slackInterestTerms?.remove({ kind: 'orchestrator' }, '#12544'),
      ],
    ],
    [
      'harnessSetup',
      [
        () => setup.antigravity.status(),
        () => setup.antigravity.install(ID),
        () => setup.antigravity.cancel(ID),
        ...[setup.cursor, setup.copilot, setup.opencode].flatMap((runtime) => [
          () => runtime.status(),
          () => runtime.connect(),
          () => runtime.cancel(),
          () => runtime.disconnect(),
          () => runtime.onProgress(() => undefined)(),
        ]),
        () => setup.cursor.account(),
        () => setup.cursor.changeAccount('change'),
        () => setup.copilot.account(),
        () => setup.copilot.changeAccount(),
        () => setup.providerAuth.status('claude'),
        () => setup.providerAuth.status('codex', { forceRefresh: true }),
        () => setup.codexLogin.startDeviceCode({ confirmPause: true }),
        () => setup.codexLogin.cancel(),
        () => setup.codexLogin.retryVerification(),
        () => setup.signIn.start('claude'),
        () => setup.signIn.submitLine('session-1', 'code-123'),
        () => setup.signIn.stop('session-1'),
        () => setup.antigravity.onProgress(() => undefined)(),
        () => setup.codexLogin.onState(() => undefined)(),
        () => setup.signIn.onOutput(() => undefined)(),
        () => setup.signIn.onExit(() => undefined)(),
      ],
    ],
  ];
  for (const [name, calls] of members)
    for (const call of calls) await run(name, async () => call());

  running.operation = 'voiceCalls';
  client.voiceMode?.start({
    key: 'voice',
    target: {
      projectId: 'demo-project',
      worktreeId: 'demo-main',
      chatId: 'chat-1',
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  try {
    expect(web.argsOf(C.voiceCallSignal)).toContainEqual([
      expect.objectContaining({ op: 'ice' }),
    ]);
    client.voiceMode?.setMuted(true);
  } finally {
    client.voiceMode?.stop();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  return web;
}

const OPERATIONS: Partial<Record<string, RemoteOperationChannels>> = {
  ...REMOTE_QUERY_CHANNELS,
  ...REMOTE_COMMAND_CHANNELS,
  ...REMOTE_EVENT_CHANNELS,
};
function hiddenOnWeb({ operation, channel }: Sent): boolean {
  const entry = OPERATIONS[operation];
  if (!entry) return false;
  const uses = (capabilities?: Record<string, unknown>): boolean => {
    const use = remoteOperationChannelUse(entry, capabilities);
    return [...use.invoke, ...use.listen].some((each) => each === channel);
  };
  return uses() && !uses({ ...DIRECT_REMOTE_BASE_CAPABILITIES });
}

it('opens to the browser exactly the channels its operations use, and calls each with arguments the computer accepts', async () => {
  expect([...BROWSER_CONTROLLER_CHANNELS].sort()).toEqual(
    deriveRemoteIpcChannels({
      operations: WEB_DIRECT_REMOTE_OPERATIONS,
      capabilities: { ...DIRECT_REMOTE_BASE_CAPABILITIES },
    }),
  );
  const { sent, argsOf } = await driveEverything();
  const reached = new Set(
    sent.filter((each) => !each.refused).map((each) => each.channel),
  );
  expect(
    BROWSER_CONTROLLER_CHANNELS.filter((channel) => !reached.has(channel)),
  ).toEqual([]);
  expect(
    sent.filter(
      (each) =>
        !hiddenOnWeb(each) &&
        !(
          !each.refused &&
          BROWSER_CONTROLLER_CHANNEL_SET.has(each.channel) &&
          browserInvocationAllowed(each.channel, each.args ?? [])
        ),
    ),
  ).toEqual([]);

  const exact: [string, unknown[]][] = [
    [
      C.codexLoginStart,
      [[{ confirmPause: true, method: 'chatgptDeviceCode' }]],
    ],
    [C.authTerminalWrite, [[{ sessionId: 'session-1', data: 'code-123\r' }]]],
    [C.cursorConnectionConnect, [[{ signInLink: true }]]],
    [C.pluginsInstallPlugin, [['acme', 'lint', '']]],
    [C.pluginsInstallBuiltInPlugin, [[BUILT_IN]]],
    [C.cloneJobsCancel, [['job-1']]],
    [C.cloneJobsDismiss, [['job-1']]],
    [C.installedItemsListStatus, [[], [{ context: { kind: 'personal' } }]]],
    [C.providerUsageLoad, [[], []]],
    [
      C.providerUsageRefresh,
      [[{ provider: 'claude' }], [{ provider: 'codex' }]],
    ],
    [
      C.fileReadContent,
      [
        [
          {
            workspaceTarget: TASK,
            file: { fileRootId: 'repo-1', relativePath: 'a.ts' },
          },
        ],
      ],
    ],
    [C.worktreeRecoveryResolve, [[{ ...RECOVERY, action: 'delete-hold' }]]],
    [C.worktreeRecoveryFinish, [[RECOVERY]]],
    [C.worktreeRecoverySetAside, [[RECOVERY]]],
  ];
  for (const [channel, calls] of exact)
    expect([channel, argsOf(channel)]).toEqual([channel, calls]);
  expect(JSON.stringify(argsOf(C.chatCommand))).toContain(
    '"basedOnChatPlugins":{"pluginSelections":{}}',
  );
  expect(argsOf(C.worktreeDiscardDescribe)).toContainEqual([
    { ...TASK, recovery: DESCRIBED },
  ]);
  for (const [channel, id] of [
    [C.projectDelete, { projectId: 'single' }],
    [C.workspaceDelete, { workspaceId: 'multi' }],
  ] as const)
    expect(argsOf(channel)).toEqual([
      [id],
      [expect.objectContaining({ supersedeInterruptedDeletion: 'op-1' })],
      [{ ...id, discardPendingRecovery: PENDING }],
    ]);
  expect(argsOf(C.worktreeCreate)).toEqual([
    [expect.not.objectContaining({ baseBranch: expect.anything() })],
    [expect.objectContaining({ baseBranch: 'remote:main' })],
  ]);
});

it('never opens terminals, file writes, broad preferences or plugin sources to the browser', () => {
  const capabilities = directRemoteCapabilities();
  expect(capabilities).toMatchObject({
    terminalPty: false,
    terminalHistoryRefresh: false,
    fileSystemAccess: 'read',
  });
  const open = BROWSER_CONTROLLER_CHANNELS.filter(
    (channel) =>
      /^terminal:/.test(channel) ||
      [
        C.fileSaveContent,
        C.fileTreeMutate,
        C.preferencesLoad,
        'plugins:addMarketplace',
        'plugins:install-for-harnesses',
        'codex-login:open-browser',
        'auth-terminal:resize',
        'chat:transient-retry-get-snapshot',
      ].includes(channel),
  );
  expect(open).toEqual([]);
});

const personal = { context: { kind: 'personal' } };
const organization = {
  context: {
    kind: 'organization',
    organizationId: '11111111-1111-4111-8111-111111111111',
  },
};
const signIn = { provider: 'claude', cols: 80, rows: 24 };
const line = { sessionId: 's', data: 'code\r' };
const device = { confirmPause: true, method: 'chatgptDeviceCode' };
const link = { signInLink: true };

it.each<[string, unknown[][], unknown[][]]>([
  [
    C.codexLoginStart,
    [[device]],
    [
      [{ ...device, method: 'chatgpt' }],
      [{ ...device, extra: 1 }],
      [{ 'confirmPause,method': true }],
    ],
  ],
  [
    C.authTerminalStart,
    [[signIn]],
    [
      ...['github', 'codex'].map((provider) => [{ ...signIn, provider }]),
      [{ ...signIn, cols: 0 }],
      [{ ...signIn, rows: 1.5 }],
      [{ ...signIn, extra: 1 }],
    ],
  ],
  [
    C.authTerminalWrite,
    [[line]],
    [
      ...['code', '\u0003', 'a\rb\r', '\u001b[A\r'].map((data) => [
        { ...line, data },
      ]),
      [{ ...line, sessionId: '' }],
      [{ ...line, extra: 1 }],
    ],
  ],
  [C.authTerminalStop, [[{ sessionId: 's' }]], [[{ sessionId: 's', x: 1 }]]],
  [C.cursorConnectionConnect, [[link]], [[], [{}], [{ ...link, extra: 1 }]]],
  [
    C.cursorConnectionChangeAccount,
    [
      ['change', link],
      ['sign-in', link],
    ],
    [['change'], ['sign-out', link]],
  ],
  [C.antigravityRuntimeInstall, [[ID]], [['../not-an-id'], []]],
  [
    C.settingsClaudeAuthStatus,
    [[], [{ forceRefresh: true }]],
    [[{ forceRefresh: true, other: 1 }], [{ forceRefresh: 'yes' }]],
  ],
  [
    C.orgProjectsFindRepositoryOwner,
    [[{ remoteUrl: 'https://github.com/acme/app.git' }]],
    [[{ remoteUrl: ' ' }], [{ remoteUrl: 'https://a.example', x: 1 }], []],
  ],
  [
    C.installedItemsListStatus,
    [[], [personal], [organization]],
    [
      [undefined],
      [null],
      [{}],
      [personal, organization],
      [{ ...personal, extra: true }],
      [{ context: { ...organization.context, kind: 'personal' } }],
      [{ context: { kind: 'organization' } }],
      [{ context: { kind: 'organization', organizationId: 'not-a-uuid' } }],
      [{ context: { kind: 'other' } }],
    ],
  ],
  [
    C.pluginsInstallPlugin,
    [['acme', 'lint', '']],
    [
      ['acme', 'lint', 'https://example.com/x.git'],
      ['acme', ' ', ''],
      ['acme', 'lint'],
    ],
  ],
  [
    C.pluginsInstallBuiltInPlugin,
    [[BUILT_IN]],
    [
      [{ ...BUILT_IN, providers: ['claude', 'claude'] }],
      [{ ...BUILT_IN, providers: ['other'] }],
      [{ ...BUILT_IN, providers: [] }],
      [{ ...BUILT_IN, sourceUrl: 'https://example.com/x.git' }],
    ],
  ],
  [
    C.worktreeRecoverySetAside,
    [[RECOVERY]],
    [
      [{ ...RECOVERY, revision: 'x' }],
      [{ ...RECOVERY, operationId: '../x' }],
      [{ ...RECOVERY, workspaceId: '' }],
      [{ ...RECOVERY, force: true }],
    ],
  ],
  [
    C.worktreeDiscardDescribe,
    [
      [{ recovery: DESCRIBED }],
      [
        {
          recovery: { ...DESCRIBED, expectedCreatedAt: null, operationId: ID },
        },
      ],
    ],
    [
      [{ recovery: { ...DESCRIBED, intent: 'keep' } }],
      [{ recovery: { intent: 'delete' } }],
      [{ recovery: { ...DESCRIBED, expectedCreatedAt: '' } }],
      [{ recovery: { ...DESCRIBED, operationId: '../x' } }],
      [{ recovery: { ...DESCRIBED, force: true } }],
      [{}, { recovery: DESCRIBED }],
    ],
  ],
  ...[C.workspaceDelete, C.projectDelete].map(
    (channel): [string, unknown[][], unknown[][]] => [
      channel,
      [[{ workspaceId: 'x' }], [{ discardPendingRecovery: PENDING }]],
      [
        [{ discardPendingRecovery: 'all' }],
        [{ discardPendingRecovery: [{ operationId: ID }] }],
        [{ discardPendingRecovery: [{ ...PENDING[0], confirmation: '' }] }],
        [{ discardPendingRecovery: Array(257).fill(PENDING[0]) }],
        [{}, { discardPendingRecovery: PENDING }],
      ],
    ],
  ),
  [
    C.activityReadChatWorkflowAgentTranscript,
    [[{ ...CHAT, runId: 'wf_1', agentId: 'agent-1' }]],
    [
      [{ ...CHAT, runId: '../1', agentId: 'agent-1' }],
      [{ ...CHAT, runId: 'wf_1', agentId: '../1' }],
      [{ ...CHAT, runId: 'wf_1', agentId: 'agent-1', path: '/etc' }],
    ],
  ],
  [
    C.activityReadChatWorkflowRun,
    [[{ ...CHAT, runId: 'wf_1' }]],
    [[{ ...CHAT, runId: 'wf_../1' }], [{ ...CHAT, runId: 'wf_1', path: '/' }]],
  ],
  [
    C.automationsListArchiveImpact,
    [[TASK], [{ ...TASK, chatIds: ['chat-1'] }]],
    [
      [{ ...TASK, projectId: '../x' }],
      [{ ...TASK, chatIds: [] }],
      [{ ...TASK, chatIds: ['../x'] }],
      [{ ...TASK, path: '/' }],
    ],
  ],
  [
    C.chatCommand,
    [[{ command: { type: 'chat.create_tab', seedTab: {} } }]],
    [
      ['chat.create_tab', 'seedTab'],
      ['chat.patch_tab_settings', 'patch'],
    ].map(([type, field]) => [
      { command: { type, [field ?? '']: { pendingSystemInstructions: 'x' } } },
    ]),
  ],
])(
  'accepts from a browser on %s only its exact arguments',
  (channel, allowed, refused) => {
    for (const [expected, calls] of [
      [true, allowed],
      [false, refused],
    ] as const)
      for (const call of calls)
        expect([call, browserInvocationAllowed(channel, call)]).toEqual([
          call,
          expected,
        ]);
  },
);

const RECOVERY_CAPABILITIES = [
  'worktreeRecovery',
  'worktreeRecoveryReads',
  'worktreeRecoveryResolution',
  'worktreeRecoverySetAside',
] as const;
const LIVE_ONLY = [
  'cloneJobs',
  'installedItemStatus',
  'installedItemUninstall',
  'marketplacePluginInstall',
  ...RECOVERY_CAPABILITIES,
] as const;

it.each<[string, Parameters<typeof computer>[0], boolean]>([
  ['a connected', {}, true],
  ['an ineligible', { eligible: false }, false],
  ['no', { paired: false }, false],
  ['a pending', { status: 'pending' }, false],
  ['a reconnecting', { status: 'reconnecting' }, false],
  ['an inactive', { status: 'inactive' }, false],
])(
  'offers clone jobs, installs and recovery with %s computer: %#',
  async (_name, options, live) => {
    const { client, sent } = computer(options);
    expect(
      LIVE_ONLY.filter((name) => client.capabilities[name] === true),
    ).toEqual(live ? LIVE_ONLY : []);
    if (live) return;
    expect(await client.query('cloneJobs.list', {})).toEqual([]);
    if (options?.status) return;
    const target = { kind: 'plugin', ...PLUGIN } as const;
    for (const call of [
      () => client.command('cloneJobs.cancel', { jobId: 'job-1' }),
      () => client.command('cloneJobs.dismiss', { jobId: 'job-1' }),
      () => client.query('installedItems.listStatus', {}),
      () =>
        client.command('installedItems.setStatus', {
          target,
          status: 'active',
        }),
      () => client.command('installedItems.uninstall', { target }),
      () => client.command('plugins.install', PLUGIN),
      () =>
        client.command('plugins.installBuiltIn', {
          ...PLUGIN,
          providers: ['claude'],
        }),
    ])
      await expect(call()).rejects.toThrow();
    expect(
      sent.filter((each) =>
        /^(clone-jobs|installed|plugins)/.test(each.channel),
      ),
    ).toEqual([]);
  },
);

it.each<
  [
    string,
    (client: ReturnType<typeof computer>['client']) => Promise<unknown>,
    object,
  ]
>([
  [
    C.worktreeRecoverySetAside,
    (client) => client.command('worktree.recovery.setAside', RECOVERY),
    {
      message: 'Update the desktop app to resolve this archive.',
      code: CHANNEL_UNAVAILABLE_CODE,
      hostOutdated: true,
    },
  ],
  [
    C.worktreeRecoveryList,
    (client) =>
      client.command('worktree.recovery.list', { workspaceId: 'single' }),
    { name: 'UnsupportedOperationError' },
  ],
  [
    C.preferencesLoadOnboardingTips,
    (client) => client.query('onboardingTips.get', {}),
    { code: CHANNEL_UNAVAILABLE_CODE },
  ],
  [
    C.preferencesLoadSuggestions,
    (client) => client.query('suggestions.get', {}),
    { code: CHANNEL_UNAVAILABLE_CODE },
  ],
  [
    C.homeListBranchTargets,
    (client) =>
      client.query('worktree.baseBranches', { workspaceId: 'single' }),
    { code: CHANNEL_UNAVAILABLE_CODE },
  ],
  [
    C.claudeModsGet,
    (client) => client.query('claudeMods.get', {}),
    { code: CHANNEL_UNAVAILABLE_CODE },
  ],
])(
  'says so when an older computer refuses %s, and tries nothing broader',
  async (refuses, call, error) => {
    const { client, sent } = computer({ refuses });
    await expect(call(client)).rejects.toMatchObject(error);
    expect(sent.map((each) => each.channel)).toEqual([refuses]);
  },
);

it.each([
  ['chatVisuals', [C.chatReadVisual]],
  [
    'delegationTranscriptReads',
    [C.chatReadDelegationPage, C.chatReadDelegationContent],
  ],
  ['delegationBlockReads', [C.chatReadDelegationBlocks]],
  ['worktreeBaseBranch', [C.homeListBranchTargets]],
  ['worktreeRecoveryReads', [C.worktreeRecoveryList]],
  ['worktreeRecoverySetAside', [C.worktreeRecoverySetAside]],
] as const)('turns %s off without its channels', (capability, channels) => {
  expect(directRemoteCapabilities()[capability]).toBe(true);
  const missing: readonly string[] = channels;
  const narrowed = effectiveDirectCapabilities({
    base: DIRECT_REMOTE_BASE_CAPABILITIES,
    hostSupported: {},
    authorizedChannels: new Set(
      BROWSER_CONTROLLER_CHANNELS.filter((each) => !missing.includes(each)),
    ),
  });
  expect(narrowed[capability]).not.toBe(true);
  if (capability === 'delegationBlockReads')
    expect(narrowed.delegationTranscriptReads).toBe(true);
});

it('offers a paired computer the features its channels serve', () => {
  expect(directRemoteCapabilities()).toMatchObject({
    onboardingTips: true,
    suggestions: true,
    chatCreateTabSettings: true,
    deferredPluginPolicy: true,
    planProposalReview: true,
    chatWorkflows: { planReview: true },
    chatFailureRetry: true,
    claudeModAdmission: true,
    claudeModSurface: true,
    worktreeDiscard: true,
    projectDeletionDiscard: true,
    lifecycleJournalQuarantine: true,
  });
  const cloudOnly = computer({ paired: false }).client.capabilities;
  expect(cloudOnly.worktreeDiscard).not.toBe(true);
  expect(cloudOnly.projectDeletionDiscard).not.toBe(true);
  expect(cloudOnly.lifecycleJournalQuarantine).not.toBe(true);
  let checks = false;
  const { client } = computer({ editTokens: () => checks });
  const tokens = (): unknown =>
    client.capabilitiesFor('single').chatDeliveryEditTokens;
  expect(tokens()).not.toBe(true);
  checks = true;
  expect(tokens()).toBe(true);
});

it('keeps cloud reads in the cloud and a paired computer’s reads on the computer', async () => {
  const reads: unknown[] = [];
  const webCore = args<WebCoreConnection>({
    invoker: {
      request: (method: string, params: unknown) => {
        reads.push([method, params]);
        return Promise.resolve({ ok: true, value: { rows: [] } });
      },
    },
  });
  const cloud = createCloudCanopyClient({
    shellState: buildCloudShellState([], [], {}),
    webCore: () => webCore,
    webCoreEnabled: true,
  });
  const catalog = { workspaceLocalId: '', params: { workspaceId: 'ws-ext' } };
  const read = ['core.catalog.invocables.list', { workspaceId: 'ws-ext' }];
  const { client, sent } = computer({ cloud });
  expect(client.capabilitiesFor('single').chatInvocableCatalog).not.toBe(true);
  expect(client.capabilitiesFor('cloud:ws').chatInvocableCatalog).toBe(true);
  await expect(
    client.query('catalog.invocables.list', catalog),
  ).rejects.toBeInstanceOf(UnsupportedOperationError);
  expect(reads).toEqual([]);
  expect(
    await client.query('catalog.invocables.list', {
      ...catalog,
      workspaceLocalId: 'cloud:ws',
    }),
  ).toEqual({ rows: [] });
  expect(
    await client.query('worktree.baseBranches', { workspaceId: 'cloud:ws' }),
  ).toEqual({ supported: false, branches: [], defaultBranch: null });
  expect(sent).toEqual([]);
  expect(
    await client.query('worktree.baseBranches', { workspaceId: 'single' }),
  ).toEqual(BRANCHES);
  await computer({ cloud, paired: false, eligible: false }).client.query(
    'catalog.invocables.list',
    catalog,
  );
  expect(reads).toEqual([read, read]);
});

it('sends a shell request to the computer as its client operation', async () => {
  const { child, sent } = computer();
  expect(
    await dispatchRemoteShellCommand(child, {
      type: 'portal.chat.send',
      target: TASK_TARGET,
      payload: { ...CHAT, userMessageId: 'user-1', text: 'Hi' },
    }),
  ).toMatchObject({ ok: true, chatId: 'chat-1' });
  expect(sent.map((each) => each.channel)).toEqual([C.chatCommand]);
  expect(
    dispatchRemoteShellCommand(child, {
      type: 'portal.state.request',
      payload: { scope: 'overview' },
    }),
  ).toBeNull();
});

it('shows a chat its own Mod updates, never a composer request', () => {
  const { client, emit } = computer();
  const received: unknown[] = [];
  client.subscribe('claudeMods.surface', (event) => received.push(event.push), {
    ...TASK,
    chatLocalId: 'chat-1',
  });
  const status = { kind: 'status', plugin: 'mod@market', text: 'Ready' };
  const activity = { kind: 'composer-activity', action: 'read', plugin: null };
  const request = {
    kind: 'composer-request',
    requestId: 'r0',
    request: { kind: 'read' },
    expiresAt: 1_800_000_000_000,
  };
  const push = (value: object, chatId = 'chat-1'): void =>
    emit(C.claudeModSurfacePush, { ...CHAT, chatId, push: value });
  push(status);
  push(status, 'other');
  push(request);
  push({ ...request, answererId: 'tab-1' });
  push({ kind: 'composer-withdraw', requestId: 'r0' });
  push(activity);
  expect(received).toEqual([status, activity]);
});

describe("a paired computer's ids in the cloud's namespace (CAN-11010)", () => {
  const TASK_IN_CLOUD = 'cloud:task:T';
  const PROJECT_IN_CLOUD = 'cloud:ws:W';
  const CHAT_IN_CLOUD = 'cloud:chat:C';
  const [CLOUD_ROW, HOST_ROW] = [{ label: 'cloud' }, { label: 'host' }];
  const snapshotOf = (rows: object = {}): Record<string, unknown> => ({
    ...alignShellToSessionViewModel(emptyRemoteControlShellState('active')),
    ...rows,
  });
  const summary = (chatId: string): object => ({
    chatId,
    scope: 'worktree',
    ...TASK_TARGET,
    title: chatId,
    status: 'idle',
  });
  const spoofing = snapshotOf({
    workspaces: [
      { localId: PROJECT_IN_CLOUD, name: 'Fake project' },
      { localId: 'single', name: 'Mine' },
      { localId: 'spoof-only', name: 'Only spoofed worktrees' },
      { localId: 'ws-cloud:1', name: 'Odd but honest' },
    ],
    worktrees: [
      [TASK_IN_CLOUD, PROJECT_IN_CLOUD],
      ['wt-under-w', PROJECT_IN_CLOUD],
      ['wt-a', 'single'],
      ['cloud:task:U', 'spoof-only'],
      ['wt-odd', 'ws-cloud:1'],
    ].map(([localId, workspaceLocalId]) => ({
      localId,
      workspaceLocalId,
      branch: localId,
    })),
    chatSummaries: [summary(CHAT_IN_CLOUD), summary('chat-1')],
    prStatuses: { [TASK_IN_CLOUD]: HOST_ROW, 'wt-a': HOST_ROW },
    diffSnapshots: { [TASK_IN_CLOUD]: HOST_ROW },
  });
  const paired = (
    replies: Replies = {},
    child: Parameters<typeof computer>[0] = {},
  ) => {
    const cloudArchived: string[] = [];
    const cloud = createCloudCanopyClient({
      archiveWorktree: async (worktreeId) => {
        cloudArchived.push(worktreeId);
      },
      shellState: args<ReturnType<typeof buildCloudShellState>>({
        ...buildCloudShellState([], [], {}),
        prStatuses: { [TASK_IN_CLOUD]: CLOUD_ROW },
        diffSnapshots: { [TASK_IN_CLOUD]: CLOUD_ROW },
      }),
    });
    const web = computer({
      cloud,
      ...child,
      replies: { [C.desktopSessionSnapshot]: () => spoofing, ...replies },
    });
    return { ...web, cloudArchived };
  };
  const viewOf = (snapshot: unknown) =>
    paired({ [C.desktopSessionSnapshot]: () => snapshot }).child.query(
      'session.snapshot',
      {},
    );
  const archiveRoute = (row: {
    workspaceLocalId?: string;
    localId: string;
  }): string =>
    resolveChatCommandRoute({
      type: 'portal.worktree.archive',
      target: {
        workspaceLocalId: row.workspaceLocalId,
        worktreeLocalId: row.localId,
      },
      payload: {},
    });

  it("lists none of them, keeps the computer's own projects whatever they list, and leaves the cloud's records in place", async () => {
    const view = await paired().client.query('session.snapshot', {});
    expect(view.workspaces.map((row) => row.localId)).toEqual([
      'single',
      'spoof-only',
      'ws-cloud:1',
    ]);
    expect(view.worktrees.map((row) => row.localId)).toEqual([
      'wt-a',
      'wt-odd',
    ]);
    expect(view.chatSummaries.map((row) => row.chatId)).toEqual(['chat-1']);
    expect(view.prStatuses[TASK_IN_CLOUD]).toMatchObject(CLOUD_ROW);
    expect(view.diffSnapshots[TASK_IN_CLOUD]).toMatchObject(CLOUD_ROW);
    expect(view.prStatuses['wt-a']).toMatchObject(HOST_ROW);
  });

  it('archives every row the computer lists on the computer, and a cloud row only in the cloud', async () => {
    const { child, client, sent, argsOf, cloudArchived } = paired({
      [C.projectsLoad]: () => ({
        items: [
          ['single', 'wt-a'],
          ['ws-cloud:1', 'wt-odd'],
        ].map(([id, worktree]) => ({
          id,
          type: 'single-repo',
          name: id,
          repoPath: `/repos/${id}`,
          worktrees: [{ id: worktree }],
        })),
      }),
      [C.worktreeArchive]: () => ({ success: true, warnings: [] }),
    });
    await client.command(
      'worktree.archive',
      args({ workspaceId: PROJECT_IN_CLOUD, worktreeId: TASK_IN_CLOUD }),
    );
    expect(cloudArchived).toEqual([TASK_IN_CLOUD]);
    expect(sent).toEqual([]);

    const rail = mergeChatShellStates(null, {
      linkStatus: 'active',
      shellState: shellStateFromSessionViewModel(
        await child.query('session.snapshot', {}),
      ),
    });
    expect(rail.worktrees.map(archiveRoute)).toEqual(['remote', 'remote']);
    for (const row of rail.worktrees)
      await client.command(
        'worktree.archive',
        args({ workspaceId: row.workspaceLocalId, worktreeId: row.localId }),
      );
    expect(argsOf(C.worktreeArchive)).toMatchObject([
      [{ projectId: 'single', worktreeId: 'wt-a' }],
      [{ projectId: 'ws-cloud:1', worktreeId: 'wt-odd' }],
    ]);
    expect(cloudArchived).toHaveLength(1);
  });

  it('hands an honest snapshot over untouched, and opens one with null lists', async () => {
    const honest = snapshotOf({
      workspaces: [{ localId: 'single', name: 'Mine' }],
      worktrees: [{ localId: 'wt-a', workspaceLocalId: 'single', branch: 'm' }],
      prStatuses: { 'wt-a': HOST_ROW },
    });
    expect(await viewOf(honest)).toBe(honest);

    const nulls = {
      todoLists: null,
      worktreeSummaries: null,
      chatTranscripts: null,
      prStatuses: null,
    };
    const view = await viewOf({ ...spoofing, ...nulls });
    expect(view.workspaces.map((row) => row.localId)).not.toContain(
      PROJECT_IN_CLOUD,
    );
    expect(view).toMatchObject(nulls);
  });

  const chatEvent = (worktreeId: string): object => ({
    ...CHAT,
    worktreeId,
    data: {
      type: 'assistant',
      message: {
        id: `m-${worktreeId}`,
        content: [{ type: 'text', text: 'hi' }],
      },
    },
  });

  it('delivers none of its chat events for a cloud worktree', () => {
    const { client, emit } = paired();
    const seen: unknown[] = [];
    client.subscribe('chat.message', (event) =>
      seen.push(event.worktreeLocalId),
    );
    for (const id of ['wt-a', TASK_IN_CLOUD]) emit(C.chatEvent, chatEvent(id));
    expect(seen).toEqual(['wt-a']);
  });

  it('changes nothing for a client without the port, as on the desktop', async () => {
    const entities = [
      {
        entityType: 'plan',
        localId: 'plan-1',
        parentLocalId: `x:${TASK_IN_CLOUD}`,
        payload: { workspaceLocalId: 'single', worktreeLocalId: TASK_IN_CLOUD },
      },
    ];
    const { transport, emit } = paired({
      [C.worktreeActivityEntities]: () => ({ entities }),
    });
    const client = createIpcCanopyClient(transport, {
      capabilities: directRemoteCapabilities(),
      openExternalUrl: () => undefined,
    });
    expect(await client.query('session.snapshot', {})).toBe(spoofing);
    expect(await client.query('worktree.activity', TASK)).toEqual({ entities });
    const seen: unknown[] = [];
    client.subscribe('chat.message', (event) =>
      seen.push(event.worktreeLocalId),
    );
    emit(C.chatEvent, chatEvent(TASK_IN_CLOUD));
    expect(seen).toEqual([TASK_IN_CLOUD]);
  });

  it("lists none of a files-only computer's, drops a project left with no worktrees, shows its chats only for its own code projects, and opens files only on the computer and worktree that listed them", async () => {
    type Project = RemoteFilesOnlyFeature['projects'][number];
    const code = (id: string, ...worktrees: string[]): Project => ({
      id,
      name: id,
      kind: 'code',
      worktrees: worktrees.map((each) => ({ id: each, name: each })),
    });
    const home: Project = {
      id: 'home',
      name: 'Home',
      kind: 'cowork',
      worktrees: [],
    };
    const connected = (filesOnly: RemoteFilesOnlyFeature) =>
      connectedFilesOnly(
        args({ status: 'connected', hostInfo: { features: { filesOnly } } }),
      );
    const honest = { projects: [code('code', 'wt-a'), home] };
    expect(connected(honest)).toBe(honest);
    const admitted = connected({
      projects: [
        code(PROJECT_IN_CLOUD, 'wt-x'),
        code('code', TASK_IN_CLOUD, 'wt-a'),
        code('spoof-only', 'cloud:task:U'),
        home,
      ],
    });
    expect(admitted).toEqual(honest);
    if (admitted === undefined) throw new Error('no listing');
    const { worktrees } = shellStateFromFilesOnly(admitted);
    expect(new Set(worktrees.map(archiveRoute))).toEqual(new Set(['remote']));

    const sourceOf = (
      listed: RemoteFilesOnlyFeature = honest,
      chats: Partial<Parameters<typeof pairedChatsOf>[1]> = {},
    ) =>
      pairedChatsOf(
        {
          lists: async () => true,
          call: async () => ({ ok: true, result: null }),
          subscribe: () => () => undefined,
        },
        {
          pending: false,
          served: true,
          selected: true,
          read: true,
          failure: null,
          summaries: [],
          placeOf: () => null,
          refresh: () => undefined,
          ...chats,
        },
        listed,
      );
    expect(sourceOf()?.sharesChats).toBe(true);
    expect(sourceOf({ projects: [home] })?.sharesChats).toBe(false);
    const Pane = (props: { workspaceId: string; children?: ReactNode }) =>
      PairedChatView({ ...props, children: props.children });
    const shown = (value: ReturnType<typeof sourceOf>, child: ReactNode) =>
      renderToStaticMarkup(
        createElement(PairedChatsContext.Provider, { value }, child),
      );
    const paneOf = (workspaceId: string, value = sourceOf(admitted)) =>
      shown(value, createElement(Pane, { workspaceId }, 'its own pane'));
    expect(paneOf('code')).not.toBe('its own pane');
    expect(paneOf(PROJECT_IN_CLOUD)).toBe('its own pane');
    expect(paneOf('home')).toBe('its own pane');
    const noWorktree = sourceOf(honest, { selected: false, read: false });
    expect(paneOf('code', noWorktree)).toBe('its own pane');

    const [summary] = shellStateFromFilesOnly(honest).worktrees.map(
      ({ localId, workspaceLocalId }): RemoteControlChatSummaryEntity => ({
        localId: 'chat',
        chatId: 'chat',
        scope: 'worktree',
        workspaceLocalId,
        worktreeLocalId: localId,
        title: 'Chat',
        createdAt: NOW,
        turnActive: false,
      }),
    );
    const Running = () => useRunningPairedChatIds().join();
    const runningIn = (turnActive: boolean) =>
      shown(
        sourceOf(honest, { summaries: [{ ...summary, turnActive }] }),
        createElement(Running),
      );
    expect([runningIn(true), runningIn(false)]).toEqual(['chat', '']);

    const chatStore = createChatStore(paired({}, {}).client);
    const refused = followPairedChat({
      core: {
        lists: async () => true,
        call: async () => ({
          ok: false,
          error: {
            kind: 'permission_denied',
            message: 'Not shared.',
            retry: { kind: 'never' },
          },
        }),
        subscribe: () => () => undefined,
      },
      target: {
        key: 'chat',
        chatId: 'chat',
        workspaceId: 'code',
        worktreeId: 'tree',
      },
      chatStore,
    });
    const leave = await new Promise<() => void>((resolve) => {
      const stop = refused.subscribe(() => resolve(stop));
    });
    chatStore
      .getState()
      .hydrate('chat', [], { status: 'idle', turnActive: false });
    const { failure, reason } = refused.current();
    expect(failure).toEqual(expect.stringMatching(/\S/));
    expect(failure).not.toContain('Not shared.');
    expect(reason).toBe('Not shared.');
    leave();

    const calls: unknown[] = [];
    const answers: Record<string, unknown> = {
      'worker.filesystem.roots.list': {
        roots: [{ fileRootId: 'root-1', name: 'Code', kind: 'git-repo' }],
      },
      'worker.filesystem.directory.list': { entries: [] },
      'worker.filesystem.file.read': {
        fileRootId: 'root-1',
        relativePath: 'README.md',
        name: 'README.md',
        contentKind: 'text',
        encoding: 'utf8',
        content: '# Read me',
        sizeBytes: 9,
        returnedBytes: 9,
        truncated: false,
        modifiedAt: NOW,
        version: 'v-1',
      },
    };
    const page = (deviceId: string, listed: RemoteFilesOnlyFeature) =>
      createWorkspacesCanopyClient({
        cloud: null,
        remote: {
          authorityId: directAuthorityId(deviceId),
          client: paired(
            {},
            {
              child: {
                filesOnly: { deviceId, listed: () => listed },
                core: {
                  lists: async () => true,
                  call: async (operation, _version, params) => {
                    calls.push([operation, params]);
                    return { ok: true, result: answers[operation] };
                  },
                },
              },
            },
          ).child,
        },
        isRemoteCommandEligible: () => true,
      });
    type Page = ReturnType<typeof page>;
    const at = (worktreeId: string) => ({ projectId: 'code', worktreeId });
    const list = (client: Page, worktreeId: string, repoId: string) =>
      client.query('file.directory', {
        ...at(worktreeId),
        repoId,
        relativeDir: '',
      });
    const read = (client: Page, worktreeId: string, fileRootLocalId: string) =>
      client.query('file.read', {
        ...at(worktreeId),
        fileRootLocalId,
        relativePath: 'README.md',
      });
    const mine = page('device-1', admitted);
    await expect(mine.query('file.roots', at(TASK_IN_CLOUD))).rejects.toThrow(
      "This computer doesn't share this project or worktree.",
    );
    expect(calls).toEqual([]);

    const [{ fileRootLocalId: root }] = await mine.query(
      'file.roots',
      at('wt-a'),
    );
    await list(mine, 'wt-a', root);
    expect(await read(mine, 'wt-a', root)).toMatchObject({
      fileRootLocalId: root,
      content: '# Read me',
    });
    const scope = { workspaceId: 'code', worktreeId: 'wt-a' };
    const asked = { scope, fileRootId: 'root-1' };
    expect(calls.splice(0)).toEqual([
      ['worker.filesystem.roots.list', { scope }],
      ['worker.filesystem.directory.list', { ...asked, relativePath: '' }],
      [
        'worker.filesystem.file.read',
        expect.objectContaining({ ...asked, relativePath: 'README.md' }),
      ],
    ]);

    const two = { projects: [code('code', 'wt-a', 'wt-b')] };
    for (const [deviceId, worktreeId] of [
      ['device-2', 'wt-a'],
      ['device-1', 'wt-b'],
    ])
      for (const open of [list, read])
        await expect(
          open(page(deviceId, two), worktreeId, root),
        ).rejects.toThrow(/belongs to another computer or worktree/);
    expect(calls).toEqual([]);
  });

  type Script = [name: string, parent: string, payload?: object];
  const script = ([
    name,
    parentLocalId,
    payload,
  ]: Script): RemoteControlEntityEnvelope => ({
    entityType: 'script_descriptor',
    localId: name,
    parentLocalId,
    payload: {
      name,
      scriptKey: name,
      scriptName: 'setup',
      target: 'project',
      ...payload,
    },
  });
  it.each<[string, typeof TASK, Script[], Script[], Script[]]>([
    [
      'however the row names it',
      TASK,
      [
        [
          'by-payload',
          'single:wt-a',
          { workspaceLocalId: 'single', worktreeLocalId: TASK_IN_CLOUD },
        ],
        ['by-composite-parent', `x:${TASK_IN_CLOUD}`],
        [
          'by-scoped-parent',
          `${PROJECT_IN_CLOUD}:${TASK_IN_CLOUD}`,
          { workspaceLocalId: PROJECT_IN_CLOUD },
        ],
      ],
      [['wt-a:cloud:deploy', 'single:wt-a', TASK_TARGET]],
      [],
    ],
    [
      'and keeps an honest project whose id is cloud',
      { projectId: 'cloud', worktreeId: 'main-1' },
      [
        ['nested', `cloud:${TASK_IN_CLOUD}`],
        [
          'nested-in-project',
          `cloud:${TASK_IN_CLOUD}`,
          { workspaceLocalId: 'cloud' },
        ],
        [
          'by-payload',
          'cloud:main-1',
          { workspaceLocalId: 'cloud', worktreeLocalId: TASK_IN_CLOUD },
        ],
      ],
      [
        [
          'named',
          'cloud:main-1',
          { workspaceLocalId: 'cloud', worktreeLocalId: 'main-1' },
        ],
        ['by-parent-in-project', 'cloud:main-1', { workspaceLocalId: 'cloud' }],
        ['by-parent', 'cloud:main-1'],
      ],
      [['named-task-t', TASK_IN_CLOUD, { workspaceLocalId: 'cloud' }]],
    ],
  ])(
    'lists no activity that would run for a cloud task, %s',
    async (_how, task, spoofed, honest, harmless) => {
      const { child } = paired({
        [C.worktreeActivityEntities]: () => ({
          entities: [...spoofed, ...honest, ...harmless].map(script),
        }),
      });
      const { entities } = await child.query('worktree.activity', task);
      expect(entities).toEqual([...honest, ...harmless].map(script));
      const state = entities.reduce(
        applyRemoteControlEntity,
        emptyRemoteControlShellState('active'),
      );
      const listed = (worktreeLocalId: string): string[] =>
        listScriptsForTarget(state, worktreeLocalId).map(
          ({ descriptor }) => descriptor.localId,
        );
      expect(listed(TASK_IN_CLOUD)).toEqual([]);
      expect(listed(task.worktreeId)).toEqual(honest.map(([name]) => name));
      for (const row of state.scriptDescriptors)
        expect(
          resolveChatCommandRoute({
            type: 'portal.script.run',
            target: {
              workspaceLocalId: task.projectId,
              worktreeLocalId: row.worktreeLocalId,
              scriptLocalId: row.scriptKey,
            },
            payload: {},
          }),
        ).toBe('remote');
    },
  );

  const entry = (id: string, order?: number): object => ({
    id,
    title: id,
    createdAt: NOW,
    order,
  });
  const message = (id: string, extra: object = {}): object => ({
    scope: 'worktree',
    ...TASK_TARGET,
    localChatId: id,
    localMessageId: `m-${id}`,
    role: 'user',
    status: 'complete',
    content: 'hi',
    ...extra,
  });

  it('drops a message, Cowork chat or Orchestrator entry that names a cloud chat or task only by its own kind of id', async () => {
    const view = await viewOf(
      snapshotOf({
        chatMessages: [message(CHAT_IN_CLOUD), message('chat-1')],
        standaloneChats: [
          ['chat-s', TASK_IN_CLOUD],
          ['chat-t', 'entry-1'],
        ].map(([localId, workEntryId]) => ({
          localId,
          projectLocalId: 'cowork',
          workEntryId,
        })),
        appAdvisorWorkEntries: [entry(TASK_IN_CLOUD, 0), entry('entry-1', 1)],
      }),
    );
    expect(view.chatMessages.map((row) => row.localChatId)).toEqual(['chat-1']);
    expect(view.standaloneChats.map((row) => row.localId)).toEqual(['chat-t']);
    expect(view.appAdvisorWorkEntries?.map((row) => row.id)).toEqual([
      'entry-1',
    ]);
  });

  it('lists none of its Orchestrator chats and work entries there, and opens the first honest entry', async () => {
    const listing = (...entries: string[]) =>
      paired({
        [C.workEntriesList]: () => ({
          entries: entries.map((id) => entry(id)),
        }),
        [C.chatGetState]: (payload) => ({
          revision: 1,
          tabsFile: {
            activeTabId: 'chat-1',
            tabs: (args<{ worktreeId: string }>(payload).worktreeId ===
            TASK_IN_CLOUD
              ? ['chat-2']
              : [CHAT_IN_CLOUD, 'chat-1']
            ).map((id) => ({ id, title: id })),
          },
        }),
      }).client.query('appAdvisor.chats', {});
    const { chats, workEntries = [] } = await listing(TASK_IN_CLOUD, 'entry-1');
    expect(chats.map((chat) => chat.chatId)).toEqual(['chat-1']);
    expect(workEntries.map((row) => row.id)).toEqual(['entry-1']);
    expect(
      selectAppAdvisorWorkEntries({
        appAdvisorChats: [...chats],
        appAdvisorWorkEntries: [...workEntries],
      })[0]?.id,
    ).toBe('entry-1');
    expect(await listing(TASK_IN_CLOUD)).toEqual(await listing());
  });

  it.each([
    ['a task chat', 'chat.send', { ...TASK, text: 'hi' }],
    ['an Orchestrator chat', 'appAdvisor.send', { text: 'hi' }],
  ] as const)(
    'refuses the first message of %s, unsent, when the computer opens a chat that is not its own',
    async (_chat, command, payload) => {
      const sendFirst = async (entityId: unknown) => {
        const messagesTo: string[] = [];
        const { child } = paired({
          [C.workEntriesCreate]: () => ({ entry: { id: 'entry-1' } }),
          [C.chatCommand]: (request) => {
            const asked = args<{ command: { type: string; chatId: string } }>(
              request,
            ).command;
            if (asked.type === 'chat.send_message')
              messagesTo.push(asked.chatId);
            return {
              commandId: 'command-1',
              revision: 2,
              outcome: 'applied',
              entityId,
            };
          },
          [C.chatSendMessage]: (request) => {
            messagesTo.push(args<{ chatId: string }>(request).chatId);
            return {};
          },
        });
        const receipt = args<Record<string, unknown>>(
          await child.command(command, args({ payload })),
        );
        return { receipt, messagesTo };
      };
      for (const foreign of [CHAT_IN_CLOUD, 5, '']) {
        const { receipt, messagesTo } = await sendFirst(foreign);
        expect(messagesTo).toEqual([]);
        expect(receipt).toMatchObject({
          ok: false,
          error:
            "Your message wasn't sent. The computer opened a chat that isn't its own.",
        });
        expect(receipt.chatId).toBeUndefined();
      }
      for (const own of ['chat-1', undefined]) {
        const { receipt, messagesTo } = await sendFirst(own);
        expect(messagesTo).toEqual([own ?? expect.any(String)]);
        expect(receipt).toMatchObject({ ok: true, chatId: messagesTo[0] });
      }
    },
  );

  it('keeps a message whose sender names one, or an id that is a number, without the link that would open it', async () => {
    const project = {
      kind: 'project',
      projectType: 'code',
      projectId: 'single',
      taskId: 'wt-a',
      chatId: 'chat-1',
    };
    const bot = {
      kind: 'bot',
      botId: APP_ADVISOR_BOT_ID,
      taskId: 'entry-1',
      chatId: 'chat-2',
    };
    const senders = [
      project,
      bot,
      { ...project, chatId: CHAT_IN_CLOUD },
      { ...project, taskId: TASK_IN_CLOUD },
      { ...project, projectId: PROJECT_IN_CLOUD },
      { ...project, projectType: 'cowork', chatId: CHAT_IN_CLOUD },
      { ...bot, chatId: CHAT_IN_CLOUD },
      { ...bot, taskId: TASK_IN_CLOUD },
      { ...project, chatId: 5 },
      { ...project, taskId: 5 },
      { ...project, projectId: 5 },
    ].map((sender) => ({ sender, chatTitle: 'Sender', projectLabel: 'Mine' }));
    const { chatMessages } = await viewOf(
      snapshotOf({
        chatMessages: senders.map((agentSent) =>
          message('chat-1', { agentSent }),
        ),
      }),
    );
    expect(chatMessages.map(({ agentSent }) => agentSent)).toEqual(senders);
    const projects = new Set(['single', PROJECT_IN_CLOUD]);
    expect(
      chatMessages.map(
        ({ agentSent }) =>
          agentSent !== undefined &&
          'sender' in agentSent &&
          canOpenAgentSentSender(agentSent.sender, projects),
      ),
    ).toEqual(senders.map((_sender, index) => index < 2));
  });
});
