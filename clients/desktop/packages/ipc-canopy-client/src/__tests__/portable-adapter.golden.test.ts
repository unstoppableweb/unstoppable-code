import type {
  CanopyCapabilities,
  CommandMap,
  CommandName,
  DomainEventMap,
  DomainEventName,
  QueryMap,
  QueryName,
} from '@canopy/app-core';
import {
  FileReadRefusedError,
  FileSaveConflictError,
  OrganizationOperationFailure,
} from '@canopy/app-core';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { PIPELINE_CHANNELS } from '@canopy/desktop-shared/constants/ipc-channels';
import { PLUGINS_CHANNELS } from '@canopy/desktop-shared/constants/plugin-channels';
import { INSTALLED_ITEM_CHANNELS } from '@canopy/desktop-shared/types/installed-items';
import { getRemoteChannelDisposition } from '@canopy/desktop-shared/remote-control/channel-dispositions';
import { createAppError, toAppError } from '@canopy/protocol/app-errors';
import { IpcAppErrorRejection } from '@canopy/protocol/app-errors/ipc-rejection';
import {
  REMOTE_COMMAND_CHANNELS,
  REMOTE_EVENT_CHANNELS,
  REMOTE_IPC_CHANNELS as C,
  REMOTE_MEMBER_CHANNELS,
  REMOTE_QUERY_CHANNELS,
  deriveRemoteIpcChannels,
  remoteOperationChannelUse,
  type RemoteOperationChannels,
} from '@canopy/protocol/remote-control/channels';
import {
  ARGUMENTS_REFUSED_CODE,
  CHANNEL_UNAVAILABLE_CODE,
  RemoteArgumentsRefusedError,
  RemoteChannelUnavailableError,
  channelUnavailableMessage,
  type BrowserRemoteIpcTransport,
} from '@canopy/protocol/remote-control';
import type { RemoteBotSignInItem } from '@canopy/protocol/remote-control/bot-sign-ins';
import type { RemoteControlChatCancelPayload } from '@canopy/protocol/remote-control/shell';
import { SCRIPT_ACTIONS_CHANNELS } from '@canopy/protocol/script-actions';
import {
  ChatHistoryCursorError,
  RemoteIpcChannelUnauthorizedError,
  RemoteIpcMalformedReplyError,
  UnsupportedOperationError,
  capabilityLimitForChannels,
  createIpcCanopyClient,
  intersectCanopyCapabilities,
  type IpcCanopyClientPorts,
} from '../index';
import { WORKFLOW_RUN_READ_TIMEOUT_MS } from '../workflow-runs';

type Client = ReturnType<typeof createIpcCanopyClient>;
type Ports = Partial<IpcCanopyClientPorts>;
type Sent = readonly [string, ...unknown[]];
type Replies = Readonly<Record<string, unknown>>;

const NOW = '2026-11-08T00:00:00.000Z';
const HEX = 'a'.repeat(64);
const UUID = '12345678-1234-4234-8234-123456789abc';
const WORKTREE = { projectId: 'project-1', worktreeId: 'worktree-1' };
const CHAT = { ...WORKTREE, chatId: 'chat-1' };
const TARGET = {
  workspaceLocalId: 'project-1',
  worktreeLocalId: 'worktree-1',
};
const CAPABILITIES: CanopyCapabilities = {
  localExecution: true,
  terminalPty: true,
  fileSystemAccess: 'read-write',
  voice: false,
  settingsScope: 'full',
  pipelines: 'execute',
  routing: 'in-memory',
  overviewNotifications: true,
  worktreeRecovery: true,
  worktreeRecoveryResolution: true,
  worktreeRecoverySetAside: true,
  worktreeRecoveryReads: true,
};
const CONTEXT = {
  context: { kind: 'personal' },
  revision: 3,
  organizations: [],
};
const CATALOG = {
  context: 'personal',
  revision: 'r1',
  fetchedAt: NOW,
  stale: false,
  error: null,
  projects: [],
};
const SETUP = {
  projectId: 'org-project-1',
  instanceId: null,
  state: 'materializing',
  message: null,
  percent: 40,
  updatedAt: NOW,
};
const USAGE = {
  updatedAt: NOW,
  providers: [{ provider: 'claude', authState: 'authenticated', windows: [] }],
};
const PLAN = {
  id: 'plan-1',
  ...WORKTREE,
  source: 'claude',
  title: 'Plan',
  content: 'v2 body',
  reviewStatus: 'pending',
  updatedAt: NOW,
  latestRevisionNumber: 2,
  revisions: [
    {
      revisionNumber: 1,
      content: 'v1 body',
      source: 'claude',
      reviewStatus: 'approved',
      approvedAt: NOW,
    },
    {
      revisionNumber: 2,
      content: 'v2 body',
      source: 'claude',
      reviewStatus: 'pending',
    },
  ],
};
const PROJECTS = {
  items: [
    {
      id: 'single',
      type: 'single-repo',
      repoPath: '/repos/single',
      worktrees: [
        { uuid: 'wt-a', displayName: 'otter', createdAt: NOW },
        { uuid: 'wt-b', displayName: 'heron' },
      ],
    },
    {
      id: 'multi',
      type: 'multi-repo',
      worktrees: [
        { uuid: 'wt-a', displayName: 'otter' },
        { uuid: 'wt-b', displayName: 'heron' },
      ],
    },
    { id: 'cowork', type: 'cowork' },
  ],
};
const DIRECTORY = {
  entries: [{ name: 'src', relativePath: 'src', kind: 'directory' }],
};
const MODELS = {
  claude: [{ id: 'opus' }],
  codex: [{ id: 'gpt' }],
  ollama: [],
  agents: [
    { id: 'agent-x', baseModel: 'opus' },
    { id: 'agent_model_default', baseModel: 'default' },
  ],
  aliases: { latest: 'gpt' },
  aiGatewayModels: [{ id: 'gateway-only', recommendedHarness: 'claude' }],
};
const DEFAULTS: Replies = {
  [C.homeListBranchTargets]: {
    supported: true,
    branches: [],
    defaultBranch: null,
  },
  [C.projectsLoad]: PROJECTS,
  [C.modelRegistryGet]: MODELS,
  [C.fileTreeRoots]: {
    roots: [{ repoId: 'repo-1', repoName: 'Repo', absolutePath: '/root/' }],
  },
  [C.fileTreeDirectory]: DIRECTORY,
  [C.fileSaveContent]: { sizeBytes: 9, modifiedAtMs: 2_000 },
  [C.fileReadContent]: {
    kind: 'text',
    content: 'body',
    sizeBytes: 4,
    modifiedAtMs: 1_000,
    truncated: false,
  },
  [C.chatCommand]: { commandId: 'c', revision: 1, outcome: 'applied' },
  [C.trackedPlansGet]: PLAN,
  [C.trackedPlansUpdate]: PLAN,
  [C.workspaceContextGet]: CONTEXT,
  [C.workspaceContextSet]: CONTEXT,
  [C.orgProjectsList]: CATALOG,
  [C.orgProjectsRefresh]: CATALOG,
  [C.orgProjectsSetPreference]: CATALOG,
  [C.orgProjectsSetupStart]: SETUP,
  [C.orgProjectsFindRepositoryOwner]: { kind: 'none' },
  [C.personalOrganizationUpgradeList]: { projects: [] },
  [C.personalOrganizationUpgradeStatus]: null,
  [C.personalOrganizationUpgradeInviteStatus]: { status: 'not-found' },
  [C.chatCancel]: {},
  [C.workspaceLoadClaudeMd]: '# Instructions',
  [C.providerUsageLoad]: USAGE,
  [C.providerUsageRefresh]: USAGE,
  [C.scriptActionsReceipt]: { ok: true, value: null },
  [C.turnFeedbackRate]: { feedbackId: 'feedback-1' },
  [C.settingsLoadArtifactShareEmailPreference]: { available: false },
  [C.settingsSaveArtifactShareEmailPreference]: { enabled: true },
  [C.pipelinesDiscoverProject]: {
    success: true,
    data: [{ id: 'pipeline-1', filePath: '/wt/.canopy/p.yml' }],
  },
  [C.pipelinesGet]: { success: true, data: { content: 'name: p' } },
  [C.pipelinesExecute]: { success: true },
  [C.pipelinesCancelExecution]: { success: true },
  [C.pipelinesRetryExecution]: { success: true },
  [C.pipelinesRerunExecution]: { success: true },
  [C.worktreeGetPath]: '/wt',
  [C.worktreeCreate]: { id: 'wt-new', branchName: 'branch-new' },
  [C.workspaceCreateWorktree]: { id: 'wt-new', branchName: 'branch-new' },
  [C.worktreeListRepoEntries]: [
    { repoId: 'repo-1', repoName: 'One' },
    { repoId: 'repo-2', repoName: 'Two' },
  ],
};

interface Harness {
  readonly client: Client;
  readonly sent: Sent[];
  readonly deadlines: number[];
  readonly transport: BrowserRemoteIpcTransport;
  readonly listening: () => string[];
  readonly heard: Set<string>;
  readonly push: (channel: string, ...payload: unknown[]) => void;
}

function harness(replies: Replies = {}, ports: Ports = {}): Harness {
  const sent: Sent[] = [];
  const deadlines: number[] = [];
  const heard = new Set<string>();
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const invoke = (channel: string, ...args: unknown[]): Promise<unknown> =>
    new Promise((resolve) => {
      sent.push([channel, ...args]);
      const reply = channel in replies ? replies[channel] : DEFAULTS[channel];
      const value: unknown =
        typeof reply === 'function'
          ? Reflect.apply(reply, undefined, args)
          : reply;
      if (value instanceof Error) throw value;
      resolve(value);
    });
  const transport: BrowserRemoteIpcTransport = {
    invoke,
    invokeWithDeadline: (channel, args, deadline) => {
      deadlines.push(Math.round((deadline.expiresAt - Date.now()) / 1000));
      return invoke(channel, ...args).finally(() => deadline.onSettled?.());
    },
    send: (channel, ...args) => {
      sent.push([channel, ...args]);
    },
    on: (channel, listener) => {
      const set = listeners.get(channel) ?? new Set();
      listeners.set(channel, set.add(listener));
      heard.add(channel);
      return () => {
        set.delete(listener);
      };
    },
  };
  const client = createIpcCanopyClient(transport, {
    capabilities: CAPABILITIES,
    appAdvisorTransport: transport,
    uploadFile: (fileName) => Promise.resolve(`/uploads/${fileName}`),
    openExternalUrl: () => undefined,
    now: () => NOW,
    randomId: () => 'random-id',
    workspaceContext: () => ({ kind: 'personal' }),
    resolveLocalFileRoot: (rootId) =>
      rootId === 'archive'
        ? { repoId: 'archive', repoName: 'Archive', absolutePath: '/archive' }
        : undefined,
    ...ports,
  });
  return {
    client,
    sent,
    deadlines,
    transport,
    heard,
    listening: () =>
      [...listeners].flatMap(([channel, set]) =>
        Array.from(set, () => channel),
      ),
    push: (channel, ...payload) => {
      for (const listener of Array.from(listeners.get(channel) ?? []))
        listener(...payload);
    },
  };
}

const used = new Map<RemoteOperationChannels, Set<string>>();
function allowed(entry: RemoteOperationChannels, context: Harness): void {
  const use = remoteOperationChannelUse(entry);
  const channels = context.sent.map(([channel]) => channel);
  expect([...use.invoke]).toEqual(expect.arrayContaining(channels));
  expect([...use.listen]).toEqual(expect.arrayContaining([...context.heard]));
  const seen = used.get(entry) ?? new Set();
  used.set(entry, seen);
  for (const channel of [...channels, ...context.heard]) seen.add(channel);
}

interface Act {
  readonly channels: RemoteOperationChannels;
  readonly run: (client: Client) => Promise<unknown>;
}
const ask = <K extends QueryName>(name: K, args: QueryMap[K]['args']): Act => ({
  channels: REMOTE_QUERY_CHANNELS[name],
  run: (client) => client.query(name, args),
});
const tell = <K extends CommandName>(
  name: K,
  args: CommandMap[K]['args'],
): Act => ({
  channels: REMOTE_COMMAND_CHANNELS[name],
  run: (client) => client.command(name, args),
});

interface Outcome {
  readonly replies?: Replies;
  readonly ports?: Ports;
  readonly value?: unknown;
  readonly error?: RegExp | (new (...args: never[]) => Error);
  readonly before?: (context: Harness) => Promise<unknown>;
}
type Row = readonly [Act, readonly Sent[], Outcome?];
async function runs(
  act: Act,
  sent: readonly Sent[],
  { replies, ports, value, error, before }: Outcome = {},
): Promise<void> {
  const context = harness(replies, ports);
  await before?.(context);
  context.sent.length = 0;
  context.heard.clear();
  const outcome = act.run(context.client);
  if (error) await expect(outcome).rejects.toThrow(error);
  else if (value === undefined) await outcome;
  else expect(await outcome).toEqual(value);
  expect(context.sent).toEqual(sent);
  allowed(act.channels, context);
}

const once = (
  act: Act,
  sent: Sent,
  reply: unknown,
  outcome: Outcome = {},
): Row => [act, [sent], { replies: { [sent[0]]: reply }, ...outcome }];

async function each(rows: readonly Row[]): Promise<void> {
  for (const [act, sent, outcome] of rows) await runs(act, sent, outcome);
}

function untyped<T>(value: object): T;
function untyped(value: object): unknown {
  const copy: unknown = JSON.parse(JSON.stringify(value));
  return copy;
}
const opaque = <T>(label = 'payload'): T => untyped({ opaque: label });
const anyString: unknown = expect.any(String);
const anything: unknown = expect.anything();
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);
const has = (value: object): unknown => expect.objectContaining(value);

async function rejection(work: Promise<unknown>): Promise<unknown> {
  const [result] = await Promise.allSettled([work]);
  if (result.status !== 'rejected') throw new Error('Expected a rejection');
  return result.reason;
}
const accepted = (result?: object): unknown =>
  has({ ok: true, ...(result && { result: has(result) }) });
const refused = (error: RegExp): unknown =>
  has({ ok: false, error: matching(error) });
const without = (base: object, key: string): object =>
  Object.fromEntries(Object.entries(base).filter(([name]) => name !== key));

const change = (
  command: object,
  target: object = WORKTREE,
  extra: object = {},
): Sent => [
  C.chatCommand,
  { schemaVersion: 1, commandId: 'random-id', ...target, ...extra, command },
];
const settings = (tabId: string, patch: object, target?: object): Sent =>
  change({ type: 'chat.patch_tab_settings', tabId, patch }, target);
const refresh: Sent = [C.desktopSessionSnapshotInvalidate];
const unavailable = (channel: string): Error =>
  new RemoteChannelUnavailableError(channel);
const wrapped = (channel: string, message: string): Error =>
  new Error(`Error invoking remote method '${channel}': Error: ${message}`);

describe('what each request sends', () => {
  it('passes a request on unchanged, on its own channel', async () => {
    for (const [name, channel] of [
      ['worktree.baseBranches', C.homeListBranchTargets],
      ['delegation.lifetimeStatus', C.managedDelegationLifetimeStatus],
      ['repoRules.scan', C.repoRulesScan],
      ['repoRules.status', C.repoRulesStatus],
      ['repoRules.check', C.repoRulesCheck],
      ['repoRules.preview', C.repoRulesPreview],
      ['editorSetup.presence', C.editorSetupPresence],
      ['terminal.worktreeState.get', C.terminalLoadWorktreeState],
      ['session.snapshot', C.desktopSessionSnapshot],
      ['referencePreview.issue', C.referencePreviewIssue],
      ['referencePreview.issueKeys', C.referencePreviewIssueKeys],
      ['referencePreview.linearIssue', C.referencePreviewLinearIssue],
      ['referencePreview.githubOrigin', C.referencePreviewGitHubOrigin],
      ['referencePreview.github', C.referencePreviewGitHub],
      ['claudeMods.get', C.claudeModsGet],
    ] as const)
      await runs(ask(name, opaque()), [[channel, { opaque: 'payload' }]], {
        replies: { [channel]: { answered: name } },
        value: { answered: name },
      });
    for (const [name, channel] of [
      [
        'delegation.extendLifetimeLimit',
        C.managedDelegationExtendLifetimeLimit,
      ],
      ['repoRules.apply', C.repoRulesApply],
      ['sidebar.itemGroups.create', C.sidebarItemGroupsCreate],
      ['sidebar.itemGroups.update', C.sidebarItemGroupsUpdate],
      ['sidebar.itemGroups.ungroup', C.sidebarItemGroupsUngroup],
      ['sidebar.itemGroups.moveItem', C.sidebarItemGroupsMoveItem],
      ['sidebar.itemGroups.moveGroup', C.sidebarItemGroupsMoveGroup],
      ['terminal.spawn', C.terminalSpawn],
      ['terminal.attach', C.terminalAttach],
      ['terminal.write', C.terminalWrite],
      ['terminal.resize', C.terminalResize],
      ['terminal.kill', C.terminalKill],
      ['terminal.restore', C.terminalRestore],
      ['terminal.worktreeState.save', C.terminalSaveWorktreeState],
      ['chat.queue.cancel', C.chatQueueCancel],
      ['chat.queue.edit', C.chatQueueEdit],
      ['chat.queue.force', C.chatQueueForce],
      ['chat.queue.set_edit_lock', C.chatQueueSetEditLock],
      ['lifecycleJournal.quarantine', C.lifecycleJournalQuarantine],
      ['onboardingTips.update', C.preferencesUpdateOnboardingTips],
      ['suggestions.update', C.preferencesUpdateSuggestions],
      ['claudeMods.surfaceCommand', C.claudeModSurfaceCommand],
      ['claudeMods.update', C.claudeModsUpdate],
    ] as const)
      await runs(tell(name, opaque()), [[channel, { opaque: 'payload' }]], {
        replies: { [channel]: {} },
      });
    for (const [name, channel] of [
      ['workspace.reorder', C.workspaceReorder],
      ['worktree.reorder', C.worktreeReorder],
      ['workspace.claudeMd.save', C.workspaceSaveClaudeMd],
      ['workspace.scripts.save', C.workspaceMergeScripts],
    ] as const)
      await runs(tell(name, opaque()), [
        [channel, { opaque: 'payload' }],
        refresh,
      ]);
  });

  it('asks for a whole setting or list without arguments', async () => {
    for (const [name, channel, value] of [
      ['workspaceContext.get', C.workspaceContextGet, CONTEXT],
      [
        'personalOrganization.projects',
        C.personalOrganizationUpgradeList,
        { projects: [] },
      ],
      ['referencePreview.linearScope', C.referencePreviewLinearScope],
      ['referencePreview.linearTeams', C.referencePreviewLinearTeams],
      ['referencePreview.githubScope', C.referencePreviewGitHubScope],
      [
        'account.installUpdateEmails.get',
        C.settingsLoadInstallUpdateEmailPreference,
      ],
      [
        'account.artifactShareEmails.get',
        C.settingsLoadArtifactShareEmailPreference,
        { available: false },
      ],
    ] as const)
      await runs(ask(name, {}), [[channel]], { value });
    await runs(
      ask('providerUsage.get', { workspaceLocalId: 'project-1' }),
      [[C.providerUsageLoad]],
      { value: USAGE },
    );
    await runs(tell('lifecycleJournal.inspect', {}), [
      [C.lifecycleJournalInspect],
    ]);
    await runs(tell('sourceRepository.star', {}), [
      [C.settingsStarSourceRepository],
    ]);
    await runs(tell('session.end', {}), []);
  });

  it('names exactly what the person picked', async () => {
    const remoteUrl = 'https://github.com/acme/app.git';
    const context = { kind: 'personal' } as const;
    const email = { organizationId: 'org', email: 'a@example.com' };
    const project = { projectId: 'org-project-1' };
    const rating = { clientUserMessageId: 'm1', clientChatId: 'chat-1' };
    const reason = { clientUserMessageId: 'm1', reason: 'got-stuck' } as const;
    const row = { projectId: 'single', worktreeId: 'wt-a' };
    const step = { executionId: 'run-1', jobId: 'job', stepId: 'step' };
    const shell = { payload: { executionId: 'run-1' } };
    const plan = { ...WORKTREE, planId: 'plan-1' };
    const script = {
      target: 'workspace-repo',
      scriptName: 'dev',
      workspaceId: 'multi',
      worktreeId: 'wt-a',
      repoId: 'repo-1',
    } as const;
    const hook = { target: 'project', triggerName: 'pre', ...row } as const;
    const rows: readonly (readonly [Act, Sent, unknown?])[] = [
      [
        ask('turnFeedback.list', { clientChatId: 'chat-1' }),
        [C.turnFeedbackList, { clientChatId: 'chat-1' }],
      ],
      [
        ask('workspace.claudeMd.get', { workspaceId: 'multi' }),
        [C.workspaceLoadClaudeMd, { workspaceId: 'multi' }],
        '# Instructions',
      ],
      [
        ask('workspace.scripts.get', { workspaceId: 'multi' }),
        [C.workspaceReadScripts, { workspaceId: 'multi' }],
      ],
      [
        ask('organization.inviteStatus', email),
        [C.personalOrganizationUpgradeInviteStatus, email],
        { status: 'not-found' },
      ],
      [
        ask('orgProjects.findRepositoryOwner', { remoteUrl }),
        [C.orgProjectsFindRepositoryOwner, { remoteUrl }],
        { kind: 'none' },
      ],
      [
        ask('orgProjects.catalog', { context }),
        [C.orgProjectsList, { context }],
      ],
      [
        ask('orgProjects.catalog', {
          context,
          refresh: true,
          repositories: true,
        }),
        [C.orgProjectsRefresh, { context, force: true, repositories: true }],
      ],
      [
        ask('personalOrganization.operationStatus', { operationId: 'op-1' }),
        [C.personalOrganizationUpgradeStatus, { operationId: 'op-1' }],
        null,
      ],
      [
        ask('scriptActions.receipt', opaque()),
        [C.scriptActionsReceipt, { opaque: 'payload' }],
        null,
      ],
      [
        tell('workspaceContext.set', { context, expectedRevision: 3 }),
        [C.workspaceContextSet, { context, expectedRevision: 3 }],
      ],
      [
        tell('orgProjects.setPreference', {
          ...project,
          preference: 'DISMISSED',
        }),
        [
          C.orgProjectsSetPreference,
          { context, ...project, preference: 'DISMISSED' },
        ],
      ],
      [
        tell('orgProjects.setupStart', { ...project, destinationRoot: '/d' }),
        [C.orgProjectsSetupStart, { ...project, destinationRoot: '/d' }],
        SETUP,
      ],
      [
        tell('orgProjects.setupCancel', project),
        [C.orgProjectsSetupCancel, project],
      ],
      [
        tell('account.installUpdateEmails.set', { enabled: true }),
        [C.settingsSaveInstallUpdateEmailPreference, { enabled: true }],
      ],
      [
        tell('account.artifactShareEmails.set', { enabled: true }),
        [C.settingsSaveArtifactShareEmailPreference, { enabled: true }],
        { enabled: true },
      ],
      [
        tell('turnFeedback.rate', { ...rating, rating: 'up' }),
        [C.turnFeedbackRate, { ...rating, rating: 'up' }],
        { feedbackId: 'feedback-1' },
      ],
      [tell('turnFeedback.detail', reason), [C.turnFeedbackDetail, reason]],
      [
        tell('turnFeedback.clear', { clientUserMessageId: 'm1' }),
        [C.turnFeedbackClear, { clientUserMessageId: 'm1' }],
      ],
      [
        tell('providerUsage.refresh', {
          provider: 'claude',
          workspaceLocalId: 'project-1',
        }),
        [C.providerUsageRefresh, { provider: 'claude' }],
        USAGE,
      ],
      [
        tell('models.refresh', { workspaceLocalId: 'project-1' }),
        [C.modelRegistryGet, { probe: true, recheck: true }],
      ],
      [tell('cloneJobs.cancel', { jobId: 'j' }), [C.cloneJobsCancel, 'j']],
      [tell('cloneJobs.dismiss', { jobId: 'j' }), [C.cloneJobsDismiss, 'j']],
      [
        tell('pipeline.cancel', { executionId: 'run-1' }),
        [C.pipelinesCancelExecution, 'run-1'],
      ],
      [
        tell('pipeline.retry', shell),
        [C.pipelinesRetryExecution, 'run-1'],
        accepted(),
      ],
      [
        tell('pipeline.rerun', shell),
        [C.pipelinesRerunExecution, 'run-1'],
        accepted(),
      ],
      [tell('script.run', script), [C.scriptRun, script]],
      [
        tell('script.cancel', { ...WORKTREE, scriptKey: 'key' }),
        [C.scriptStop, { ...WORKTREE, scriptKey: 'key' }],
      ],
      [tell('hook.run', hook), [C.hookRun, hook]],
      [
        tell('hook.cancel', { ...WORKTREE, hookKey: 'key' }),
        [C.hookStop, { ...WORKTREE, hookKey: 'key' }],
      ],
      [
        tell('activity.stopBackgroundTask', { ...CHAT, taskId: 'task-1' }),
        [C.activityStopBgProcess, { ...CHAT, taskId: 'task-1' }],
      ],
      [
        tell('plan.delete', { payload: plan }),
        [C.trackedPlansDelete, plan],
        accepted(),
      ],
      [
        tell('plan.update', { ...plan, source: 'codex', hidden: false }),
        [C.trackedPlansUpdate, { ...plan, source: 'codex', hidden: false }],
      ],
      [
        tell('summary.refresh', { payload: WORKTREE }),
        [C.worktreeSummaryRefresh, WORKTREE],
        accepted(),
      ],
      [
        tell('pr.refresh', {
          workspaceLocalId: 'single',
          worktreeLocalId: 'wt-a',
        }),
        [C.githubRequestRefresh, row],
      ],
    ];
    for (const [act, sent, value] of rows) await runs(act, [sent], { value });
    await runs(
      tell('pipeline.requestLog', { payload: step, target: TARGET }),
      [[C.pipelinesReadStepLog, step, { format: 'lines' }]],
      {
        replies: {
          [C.pipelinesReadStepLog]: { success: true, data: ['line'] },
        },
        value: accepted({ log: ['line'] }),
      },
    );
  });

  it('files an organization choice under the organization on screen', async () => {
    const context = { kind: 'organization', organizationId: UUID } as const;
    const choice = { projectId: 'p', preference: 'DISMISSED' } as const;
    await runs(
      tell('orgProjects.setPreference', choice),
      [[C.orgProjectsSetPreference, { context, ...choice }]],
      { ports: { workspaceContext: () => context } },
    );
  });
});

describe('what is refused', () => {
  const scope = { scope: 'worktree', chatId: 'chat-1', ...TARGET } as const;
  const upload = {
    workspaceLocalId: 'project-1',
    chatId: 'chat-1',
    fileName: 'a.txt',
    mediaType: 'text/plain',
    bytes: new Uint8Array([1]),
    contentSha256: HEX,
  };

  it('refuses what this link cannot do before anything is sent', async () => {
    const foreign = { displayPath: 'a', referenceId: 'portal-ref' };
    const file = { ...WORKTREE, fileRootLocalId: 'repo-1', relativePath: 'a' };
    const pull = { workspaceLocalId: 'single', worktreeLocalId: 'wt-a' };
    const withdrawal = { ...CHAT, withdrawFirstMessage: true };
    const acts = [
      ask('catalog.invocables.list', {
        workspaceLocalId: 'project-1',
        params: { chatId: 'chat-1' },
      }),
      ask('diff.read', { workspaceId: 'project-1', worktreeId: 'worktree-1' }),
      ask('pipeline.execution', { payload: { executionId: 'run-1' } }),
      ask('editor.fileMentions', {
        payload: {
          ...WORKTREE,
          rebind: {
            sourceProjectId: 'p',
            sourceWorktreeId: 'w',
            fileReferences: [foreign],
          },
        },
      }),
      tell('chat.send', {
        payload: { ...CHAT, text: 'Hi', cloudAttachments: [opaque()] },
      }),
      tell('chat.send', {
        payload: { ...CHAT, text: 'Hi', fileReferences: [foreign] },
      }),
      tell('chat.setThinkingLevel', {
        payload: { ...CHAT, thinkingLevel: 'default' },
      }),
      tell('pipeline.run', {
        ...WORKTREE,
        pipelineId: 'pipeline-1',
        cwd: 'sub',
      }),
      tell('chat.cancel', { payload: withdrawal }),
      tell('pr.create', opaque()),
      ...(['push', 'pull'] as const).map((action) =>
        tell('pr.action', { ...pull, action, repoIds: ['repo-1'] }),
      ),
      tell('pr.action', { ...pull, action: 'create', title: 't', body: 'b' }),
      tell('pr.action', opaque()),
    ];
    for (const act of acts)
      await runs(act, [], { error: UnsupportedOperationError });
    const { client, sent } = harness({}, { uploadFile: undefined });
    for (const refusal of [
      client.command('chat.attachments.upload', upload),
      client.command('chat.secretRequest.settle', {
        workspaceLocalId: 'project-1',
        action: 'provide',
        requestId: UUID,
        values: { API_TOKEN: 'canary-value' },
        useHeld: [],
      }),
    ])
      await expect(refusal).rejects.toThrow(UnsupportedOperationError);
    expect(sent).toEqual([]);
    for (const [act, error] of [
      [
        ask('file.read', {
          ...file,
          fileRootLocalId: 'archive',
          relativePath: '../etc',
        }),
        /escapes the file root/,
      ],
      [
        ask('chat.history', { ...scope, before: 'portal:1' }),
        ChatHistoryCursorError,
      ],
      [
        tell('plan.update', { ...WORKTREE, planId: 'p', source: 'other' }),
        /Unknown plan source/,
      ],
      [
        tell('plan.update', {
          ...WORKTREE,
          planId: 'p',
          reviewStatus: 'other',
        }),
        /Unknown plan review status/,
      ],
      [
        tell('script.run', { target: 'project', scriptName: 'dev' }),
        /requires projectId and worktreeId/,
      ],
    ] as const)
      await runs(act, [], { error });
  });

  it('rejects a reply that is not what was asked for', async () => {
    const target = {
      kind: 'plugin',
      marketplaceId: 'acme',
      pluginName: 'lint',
    } as const;
    const names = { marketplaceId: 'acme', pluginName: 'lint' };
    const rows: readonly (readonly [Act, string, unknown])[] = [
      [
        tell('chat.cancelTurn', { payload: { ...CHAT, turnId: 'user-1' } }),
        C.chatCancel,
        {},
      ],
      [
        ask('worktree.activity', WORKTREE),
        C.worktreeActivityEntities,
        { entities: [{ entityType: 'workspace', localId: 'project-1' }] },
      ],
      [
        ask('appAdvisor.settings.get', {}),
        C.appAdvisorSettingsView,
        { model: 1 },
      ],
      [
        ask('account.artifactShareEmails.get', {}),
        C.settingsLoadArtifactShareEmailPreference,
        { available: true },
      ],
      [ask('cloneJobs.list', {}), C.cloneJobsList, { jobs: [] }],
      [
        ask('installedItems.listStatus', {}),
        C.installedItemsListStatus,
        { items: [{ target, status: 'active', extra: true }] },
      ],
      [ask('providerUsage.get', {}), C.providerUsageLoad, { providers: [] }],
      [
        tell('providerUsage.refresh', { provider: 'codex' }),
        C.providerUsageRefresh,
        undefined,
      ],
      [
        ask('orgProjects.findRepositoryOwner', { remoteUrl: 'https://x.test' }),
        C.orgProjectsFindRepositoryOwner,
        { kind: 'x' },
      ],
      [
        ask('orgProjects.catalog', { context: { kind: 'personal' } }),
        C.orgProjectsList,
        { context: 'personal' },
      ],
      [
        ask('workspaceContext.get', {}),
        C.workspaceContextGet,
        { revision: -1 },
      ],
      [
        tell('installedItems.setStatus', { target, status: 'active' }),
        C.installedItemsSetStatus,
        null,
      ],
      [
        tell('installedItems.uninstall', { target }),
        C.installedItemsUninstall,
        { success: true },
      ],
      [
        tell('plugins.install', names),
        C.pluginsInstallPlugin,
        { success: true, data: { ...names, sourcePath: '/Users/me/lint' } },
      ],
      [
        tell('plugins.installBuiltIn', { ...names, providers: ['claude'] }),
        C.pluginsInstallBuiltInPlugin,
        { success: 'yes' },
      ],
    ];
    for (const [act, channel, reply] of rows) {
      const context = harness({ [channel]: reply });
      await expect(act.run(context.client)).rejects.toThrow(
        RemoteIpcMalformedReplyError,
      );
      allowed(act.channels, context);
    }
    for (const [act, channel, reply] of [
      [
        ask('workEntries.archived', { payload: { projectLocalId: 'cowork' } }),
        C.workEntriesListArchived,
        { nextOffset: null },
      ],
      [
        tell('orgProjects.setupStart', { projectId: 'p' }),
        C.orgProjectsSetupStart,
        { state: 'weird' },
      ],
      [
        tell('personalOrganization.convertProjects', opaque()),
        C.personalOrganizationUpgradeConvert,
        undefined,
      ],
    ] as const)
      await runs(
        ...once(act, [channel, expect.anything()], reply, { error: Error }),
      );
    const scriptActions = [
      [ask('scriptActions.list', opaque()), C.scriptActionsList],
      ...(
        [
          ['scriptActions.rescan', C.scriptActionsRescan],
          ['scriptActions.review', C.scriptActionsReview],
          ['scriptActions.setShortcut', C.scriptActionsSetShortcut],
          ['scriptActions.setPinned', C.scriptActionsSetPinned],
          [
            'scriptActions.enableShellAliasScan',
            C.scriptActionsEnableShellAliasScan,
          ],
        ] as const
      ).map(([name, channel]) => [tell(name, opaque()), channel] as const),
    ] as const;
    for (const [act, channel] of scriptActions)
      for (const reply of [undefined, { ok: true }, { ok: false, error: {} }])
        await runs(
          ...once(act, [channel, { opaque: 'payload' }], reply, {
            error: /^Invalid script action response\.$/,
          }),
        );
  });

  it("gives the person the computer's own reason", async () => {
    const organization = { error: 'No access', code: 'forbidden', status: 403 };
    for (const [act, channel] of [
      [
        ask('organization.inviteStatus', { organizationId: 'o', email: 'e' }),
        C.personalOrganizationUpgradeInviteStatus,
      ],
      [
        tell('personalOrganization.upgrade', opaque()),
        C.personalOrganizationUpgradePromote,
      ],
      [
        tell('organization.invite', { organizationId: 'o', invite: opaque() }),
        C.personalOrganizationUpgradeInvite,
      ],
    ] as const)
      await runs(act, [[channel, expect.anything()]], {
        replies: { [channel]: organization },
        error: OrganizationOperationFailure,
      });
    for (const [act, channel, reply, error] of [
      [
        ask('repoRules.preview', opaque()),
        C.repoRulesPreview,
        wrapped(C.repoRulesPreview, 'Scan again'),
        /^Scan again$/,
      ],
      [
        tell('workspace.setArchiveRetention', {
          workspaceId: 'single',
          archiveRetentionDays: 9999,
        }),
        C.workspaceSetArchiveRetention,
        wrapped(C.workspaceSetArchiveRetention, 'Archive retention must be'),
        /^Archive retention must be$/,
      ],
      [
        tell('appAdvisor.settings.save', { autoArchiveDays: 0 }),
        C.appAdvisorSettingsPatch,
        { ok: false, code: 'invalid_payload', error: 'Invalid settings.' },
        /Invalid settings/,
      ],
    ] as const)
      await runs(act, [[channel, expect.anything()]], {
        replies: { [channel]: reply },
        error,
      });
    const gone = { code: 'not_found', message: 'Gone' };
    const { client } = harness({
      [C.scriptActionsList]: { ok: false, error: gone },
    });
    await expect(
      ask('scriptActions.list', opaque()).run(client),
    ).rejects.toMatchObject(gone);
    const carrier = new IpcAppErrorRejection(
      'Error: The worktree is busy',
      undefined,
      undefined,
    );
    await runs(
      ask('plan.get', { ...WORKTREE, planId: 'plan-1' }),
      [[C.trackedPlansGet, { ...WORKTREE, planId: 'plan-1' }]],
      {
        replies: {
          [C.trackedPlansGet]: new Error(
            `Error invoking remote method 'x': ${carrier.name}: ${carrier.message}`,
          ),
        },
        error:
          /^Error invoking remote method 'x': Error: The worktree is busy$/,
      },
    );
  });

  it('gives only the reason a project could not be deleted, and that the computer recorded it', async () => {
    const reason = "Couldn't delete this project.";
    const refusal = `WorkspaceDeletionRefusedError: ${reason}`;
    const discardPendingRecovery = [{ operationId: UUID, confirmation: HEX }];
    for (const [extra, refused] of [
      [{}, new Error(refusal)],
      [
        { discardPendingRecovery },
        Object.assign(new Error(refusal), { name: 'RpcRemoteError' }),
      ],
    ] as const)
      await runs(
        tell('workspace.delete', { workspaceId: 'single', ...extra }),
        [
          [C.projectsLoad],
          [C.projectDelete, { projectId: 'single', ...extra }],
        ],
        {
          replies: { [C.projectDelete]: refused },
          error: /^Couldn't delete this project\.$/,
        },
      );
    const carrier = new IpcAppErrorRejection(
      refusal,
      { ...createAppError('app.unexpected'), recordedBy: 'main' },
      undefined,
    );
    const { client } = harness({
      [C.projectDelete]: new Error(
        `Error invoking remote method 'project:delete': ${carrier.name}: ${carrier.message}`,
      ),
    });
    const shown = await rejection(
      tell('workspace.delete', { workspaceId: 'single' }).run(client),
    );
    expect(shown).toHaveProperty('message', reason);
    expect(toAppError(shown)?.recordedBy).toBe('main');
  });

  it('asks for a desktop update when an older computer refuses a request', async () => {
    const discardPendingRecovery = [{ operationId: UUID, confirmation: HEX }];
    const discard = / to discard this worktree\.$/;
    const blocked = / to discard the worktrees that block this deletion\.$/;
    const archive = / to resolve this archive\.$/;
    const review = / to review this record\.$/;
    const rows: readonly (readonly [Act, string, RegExp?])[] = [
      [ask('installedItems.listStatus', {}), C.installedItemsListStatus],
      ...(
        [
          ['installedItems.setStatus', C.installedItemsSetStatus],
          ['installedItems.uninstall', C.installedItemsUninstall],
          ['plugins.install', C.pluginsInstallPlugin],
          ['plugins.installBuiltIn', C.pluginsInstallBuiltInPlugin],
          ['workspace.setArchiveRetention', C.workspaceSetArchiveRetention],
          [
            'workspace.delete.discard.describe',
            C.workspaceDeleteDiscardDescribe,
            blocked,
          ],
          ['lifecycleJournal.inspect', C.lifecycleJournalInspect, review],
          ['lifecycleJournal.quarantine', C.lifecycleJournalQuarantine, review],
          ['worktree.recovery.resolve', C.worktreeRecoveryResolve, archive],
          ['worktree.recovery.finish', C.worktreeRecoveryFinish, archive],
          ['worktree.recovery.setAside', C.worktreeRecoverySetAside, archive],
          ['worktree.discard.describe', C.worktreeDiscardDescribe, discard],
          ['worktree.discard', C.worktreeDiscard, discard],
        ] as const
      ).map(
        ([name, channel, what]) =>
          [tell(name, opaque()), channel, what] as const,
      ),
      ...(
        [
          ['single', C.projectDelete],
          ['multi', C.workspaceDelete],
        ] as const
      ).map(
        ([workspaceId, channel]) =>
          [
            tell('workspace.delete', { workspaceId, discardPendingRecovery }),
            channel,
            blocked,
          ] as const,
      ),
    ];
    for (const [act, channel, what = /./] of rows) {
      const outcome = (reply: Error): Promise<unknown> =>
        rejection(act.run(harness({ [channel]: reply }).client));
      const message: unknown = expect.stringMatching(/^Update the desktop app/);
      const text = wrapped(channel, channelUnavailableMessage(channel));
      for (const reply of [
        unavailable(channel),
        ...(what === archive ? [text] : []),
      ]) {
        const error = await outcome(reply);
        expect(error).toMatchObject({ message });
        expect(error).toMatchObject({ message: matching(what) });
        if (what === archive)
          expect(error).toMatchObject({ hostOutdated: true });
        if (what === archive || what === discard)
          expect(error).toMatchObject({ code: CHANNEL_UNAVAILABLE_CODE });
      }
      const other = await outcome(new Error('This worktree is busy.'));
      expect(other).toMatchObject({ message: 'This worktree is busy.' });
      expect(other).not.toHaveProperty('hostOutdated');
    }
    await runs(
      tell('workspace.delete', { workspaceId: 'single' }),
      [[C.projectsLoad], [C.projectDelete, { projectId: 'single' }]],
      {
        replies: { [C.projectDelete]: unavailable(C.projectDelete) },
        error: /not available while controlling another computer/,
      },
    );
  });

  it('refuses every channel outside the allowlist before the link', async () => {
    const allowedChannels = new Set<string>([C.trackedPlansGet]);
    const run = { runId: 'wf_1', status: 'running', phases: [], agents: [] };
    const context = harness(
      { [C.activityReadChatWorkflowRun]: run },
      {
        authorizedChannels: allowedChannels,
        chatWorkflowRunsSupported: () => true,
      },
    );
    expect(
      await context.client.workflowRuns?.read(
        { workspaceId: 'project-1', worktreeId: 'w', chatId: 'chat-1' },
        'wf_1',
      ),
    ).toEqual({ kind: 'unsupported' });
    await expect(context.client.query('file.roots', WORKTREE)).rejects.toThrow(
      RemoteIpcChannelUnauthorizedError,
    );
    expect(() =>
      context.client.subscribe('chat.message', () => undefined),
    ).toThrow(RemoteIpcChannelUnauthorizedError);
    expect(context.sent).toEqual([]);
    expect(context.listening()).toEqual([]);
    const plan = { ...WORKTREE, planId: 'plan-1' };
    await context.client.query('plan.get', plan);
    expect(context.sent).toEqual([[C.trackedPlansGet, plan]]);
    allowedChannels.add(C.activityReadChatWorkflowRun);
    expect(
      await context.client.workflowRuns?.read(
        { workspaceId: 'project-1', worktreeId: 'w', chatId: 'chat-1' },
        'wf_1',
      ),
    ).toEqual({ kind: 'run', run });
    expect(context.sent).toHaveLength(2);
  });
});

const SELECTIONS = { collectionIds: [], skillRefs: [], pluginRefs: [] };
const readModels: Sent = [C.modelRegistryGet];
const readSnapshot: Sent = [C.desktopSessionSnapshot, {}];
const uploadNotes = ({ client }: Harness): Promise<unknown> =>
  client.command('chat.attachments.upload', {
    workspaceLocalId: 'project-1',
    chatId: 'chat-1',
    fileName: 'notes.txt',
    mediaType: 'text/plain',
    bytes: new Uint8Array([104, 105]),
    contentSha256: HEX,
  });
const UPLOADED = {
  attachmentId: 'direct-upload-1',
  filename: 'notes.txt',
  mediaType: 'text/plain',
  size: 2,
  contentSha256: HEX,
  storageKind: 'blob' as const,
  source: 'direct-upload',
};

describe('chats in a worktree', () => {
  it('sends a message with its settings and the files it uploaded', async () => {
    const message = { ...CHAT, userMessageId: 'user-1', text: 'Hello' };
    const send = (extra: object): Sent =>
      change({
        type: 'chat.send_message',
        chatId: 'chat-1',
        userMessageId: 'user-1',
        text: 'Hello',
        ...extra,
      });
    await each([
      [
        tell('chat.send', {
          payload: {
            ...message,
            planMode: true,
            thinkingLevel: 'high',
            inputMode: 'typed',
          },
        }),
        [
          send({
            modelConfig: { thinkingLevel: 'high' },
            planMode: true,
            inputMode: 'typed',
          }),
        ],
        { value: accepted({ userMessageId: 'user-1', outcome: 'applied' }) },
      ],
      [
        tell('chat.send', {
          payload: { ...message, cloudAttachments: [UPLOADED] },
        }),
        [send({ attachmentPaths: ['/uploads/notes.txt'] })],
        { before: uploadNotes, value: accepted() },
      ],
      [
        tell('chat.send', { payload: { ...WORKTREE, text: 'Hi' } }),
        [
          change({ type: 'chat.create_tab', tabId: 'random-id' }),
          change({
            type: 'chat.send_message',
            chatId: 'random-id',
            userMessageId: 'random-id',
            text: 'Hi',
          }),
        ],
        { value: has({ chatId: 'random-id' }) },
      ],
      [
        tell('chat.send', { payload: message }),
        [send({})],
        {
          replies: {
            [C.chatCommand]: {
              commandId: 'c',
              outcome: 'rejected',
              reason: 'The chat is busy.',
            },
          },
          value: refused(/busy/),
        },
      ],
    ]);
    const { client, sent } = harness();
    expect(await uploadNotes({ ...harness(), client })).toEqual(UPLOADED);
    await client.command('chat.attachments.delete', {
      workspaceLocalId: 'project-1',
      chatId: 'chat-1',
      attachmentId: 'attachment-1',
    });
    expect(sent).toEqual([]);
  });

  it('resolves a mentioned file to its path when the message is sent', async () => {
    const context = harness({
      [C.fileIndexGet]: {
        repos: [
          { repoId: 'repo-1', files: [{ relativePath: 'src/App.ts' }] },
          { repoId: 'repo-2', files: [] },
        ],
      },
    });
    const { client, sent } = context;
    const picked = await client.query('editor.fileMentions', {
      payload: { ...WORKTREE, query: 'app' },
    });
    const file = has({
      referenceId: 'direct-ref-1',
      repoId: 'repo-1',
      relativePath: 'src/App.ts',
      kind: 'file',
    });
    expect(picked).toEqual(accepted({ files: [file] }));
    const folder = await client.query('editor.fileMentions', {
      payload: {
        ...WORKTREE,
        selector: {
          repoId: 'repo-1',
          relativePath: 'docs',
          kind: 'directory',
        },
      },
    });
    expect(folder).toEqual(accepted({ files: [has({ kind: 'directory' })] }));
    const fileReferences = [
      { displayPath: 'src/App.ts', referenceId: 'direct-ref-1' },
    ];
    expect(
      await client.query('editor.fileMentions', {
        payload: {
          ...WORKTREE,
          rebind: {
            sourceProjectId: 'project-1',
            sourceWorktreeId: 'worktree-1',
            fileReferences,
          },
        },
      }),
    ).toEqual(accepted({ fileReferences }));
    allowed(REMOTE_QUERY_CHANNELS['editor.fileMentions'], context);
    sent.length = 0;
    await client.command('chat.send', {
      payload: { ...CHAT, userMessageId: 'u', text: 'Look', fileReferences },
    });
    expect(sent).toEqual([
      change({
        type: 'chat.send_message',
        chatId: 'chat-1',
        userMessageId: 'u',
        text: 'Look',
        fileReferences: [
          {
            displayPath: 'src/App.ts',
            absolutePath: '/root/src/App.ts',
            repoName: 'Repo',
            kind: 'file',
          },
        ],
      }),
    ]);
  });

  it('points a mentioned file at the new worktree, and keeps one from outside it', async () => {
    const created = { ...WORKTREE, worktreeId: 'worktree-2' };
    const repo = { repoId: 'repo-1', repoName: 'Repo' };
    const outside = { repoId: 'attachments', repoName: 'Attachments' };
    const { client, sent } = harness({
      [C.worktreeGetPath]: '/new',
      [C.fileTreeRoots]: ({ worktreeId }: typeof WORKTREE) => ({
        roots:
          worktreeId === created.worktreeId
            ? [{ ...repo, absolutePath: '/new/' }]
            : [
                { ...repo, absolutePath: '/root/' },
                { ...outside, absolutePath: '/attachments/' },
              ],
      }),
    });
    for (const [repoId, relativePath] of [
      ['repo-1', 'src/App.ts'],
      ['attachments', 'notes.md'],
    ] as const)
      await client.query('editor.fileMentions', {
        payload: {
          ...WORKTREE,
          selector: { repoId, relativePath, kind: 'file' },
        },
      });
    const app = {
      displayPath: 'src/App.ts',
      referenceId: 'direct-ref-1',
      textStart: 4,
    };
    const notes = { displayPath: 'notes.md', referenceId: 'direct-ref-2' };
    const fileReferences = [{ ...app, referenceId: 'direct-ref-3' }, notes];
    expect(
      await client.query('editor.fileMentions', {
        payload: {
          ...created,
          rebind: {
            sourceProjectId: WORKTREE.projectId,
            sourceWorktreeId: WORKTREE.worktreeId,
            fileReferences: [app, notes],
          },
        },
      }),
    ).toEqual(accepted({ fileReferences }));
    sent.length = 0;
    const text = 'See src/App.ts and notes.md';
    await client.command('chat.send', {
      payload: {
        ...CHAT,
        ...created,
        userMessageId: 'u',
        text,
        fileReferences,
      },
    });
    expect(sent).toEqual([
      change(
        {
          type: 'chat.send_message',
          chatId: 'chat-1',
          userMessageId: 'u',
          text,
          fileReferences: [
            {
              displayPath: 'src/App.ts',
              absolutePath: '/new/src/App.ts',
              repoName: 'Repo',
              kind: 'file',
              textStart: 4,
            },
            {
              displayPath: 'notes.md',
              absolutePath: '/attachments/notes.md',
              repoName: 'Attachments',
              kind: 'file',
            },
          ],
        },
        created,
      ),
    ]);
    await client.command('pipeline.run', {
      ...created,
      pipelineId: 'pipeline-1',
      eventName: 'task_ready',
      eventData: { task_ready: { task_text: text } },
      fileReferences,
    });
    const task_text = 'See src/App.ts and /attachments/notes.md';
    expect(sent.at(-1)).toEqual([
      C.pipelinesExecute,
      anyString,
      has({ eventData: { task_ready: { task_text } } }),
    ]);
  });

  it('stops a turn, and only the turn the person stopped', async () => {
    const withdrawal = (mode?: 'dismiss'): Act =>
      tell('chat.cancel', {
        payload: untyped<RemoteControlChatCancelPayload>({
          chatId: 'chat-1',
          withdrawFirstMessage: true,
          firstMessageWithdrawalMode: mode,
        }),
        target: TARGET,
      });
    await each([
      [
        tell('chat.cancel', { payload: CHAT }),
        [[C.chatCancel, CHAT]],
        { value: accepted() },
      ],
      [withdrawal(), [[C.chatCancel, CHAT]], { value: accepted() }],
      [withdrawal('dismiss'), [], { value: accepted() }],
      once(
        tell('chat.cancelTurn', { payload: { ...CHAT, turnId: 'user-1' } }),
        [C.chatCancel, { ...CHAT, expectedUserMessageId: 'user-1' }],
        { outcome: 'turn_not_active' },
        { value: accepted({ outcome: 'turn_not_active' }) },
      ),
    ]);
  });

  it('closes a tab by archiving it, or discarding it when empty', async () => {
    const close = tell('chat.closeTab', { payload: CHAT });
    const read: Sent = [C.chatGetState, WORKTREE];
    const state = (tabs: object[], extra: object = {}): Outcome => ({
      replies: { [C.chatGetState]: { tabsFile: { tabs }, ...extra } },
    });
    const closes = (command: object, extra: object = {}): Sent =>
      change(
        { type: 'chat.close_tab', tabId: 'chat-1', ...command },
        WORKTREE,
        extra,
      );
    await each([
      [
        close,
        [read, closes({ mode: 'archive' }, { expectedRevision: 4 })],
        state(
          [{ id: 'chat-1', transcript: { messageCount: 3 } }, { id: 'chat-2' }],
          { revision: 4, runtimeByChatId: {} },
        ),
      ],
      [
        close,
        [
          read,
          closes({ mode: 'discard_empty', replacementTabId: 'random-id' }),
        ],
        state([{ id: 'chat-1', messages: [] }]),
      ],
      [
        close,
        [read],
        {
          ...state([{ id: 'chat-1' }], {
            runtimeByChatId: { 'chat-1': { status: 'streaming' } },
          }),
          value: refused(/active/),
        },
      ],
      [close, [read], { ...state([]), value: accepted() }],
    ]);
  });

  it('picks a model with the provider that runs it', async () => {
    const asked: Sent = [
      C.desktopSessionSnapshot,
      { workspaceLocalId: 'project-1' },
    ];
    const set = (model: string, providerType: string, extra = {}): Sent =>
      change({
        type: 'chat.set_model',
        tabId: 'chat-1',
        model,
        providerType,
        ...extra,
      });
    const pick = (model: string, extra = {}): Act =>
      tell('chat.setModel', { payload: { ...CHAT, model, ...extra } });
    await each([
      [
        pick('gpt', { executionHarness: 'codex' }),
        [readModels, set('gpt', 'codex', { executionHarness: 'codex' })],
      ],
      [pick('agent-x'), [readModels, set('agent-x', 'claude')]],
      [
        pick('agent_model_default'),
        [readModels, asked, set('agent_model_default', 'codex')],
        {
          replies: {
            [C.desktopSessionSnapshot]: {
              availableModels: [
                {
                  id: 'agent_model_default',
                  provider: 'codex',
                  available: true,
                },
              ],
            },
          },
        },
      ],
      [
        pick('agent_model_default@gateway-only'),
        [readModels, set('agent_model_default@gateway-only', 'claude')],
      ],
      [
        tell('chat.createTab', { payload: CHAT }),
        [change({ type: 'chat.create_tab', tabId: 'chat-1' })],
        { value: accepted() },
      ],
      [
        tell('chat.createTab', {
          payload: { ...CHAT, model: 'opus', pluginSelections: SELECTIONS },
        }),
        [
          readModels,
          change({
            type: 'chat.create_tab',
            tabId: 'chat-1',
            model: 'opus',
            providerType: 'claude',
            pluginSelections: SELECTIONS,
          }),
        ],
      ],
      [
        tell('chat.createTab', { payload: { ...CHAT, model: 'missing' } }),
        [readModels],
        { value: refused(/isn't available/) },
      ],
    ]);
  });

  it('changes one setting, queued message or read mark at a time', async () => {
    const entry = { ...CHAT, entryId: 'entry-1' };
    const answers = [{ question: 'Allow?', selectedOptions: ['Allow'] }];
    const question = { chatId: 'chat-1', questionId: 'question-1' };
    const asked = { ...CHAT, requestId: 'question-1' };
    const move = { chatId: 'chat-1', queuedMessageId: 'entry-1' };
    await each([
      [
        tell('chat.setThinkingLevel', {
          payload: { ...CHAT, thinkingLevel: 'high' },
        }),
        [settings('chat-1', { modelConfig: { thinkingLevel: 'high' } })],
      ],
      [
        tell('chat.setPlanMode', { payload: { ...CHAT, planMode: true } }),
        [settings('chat-1', { planMode: true })],
      ],
      [
        tell('chat.setFastMode', { payload: { ...CHAT, fastMode: false } }),
        [settings('chat-1', { modelConfig: { fastMode: false } })],
      ],
      [
        tell('chat.setPluginSelections', {
          payload: {
            ...CHAT,
            selections: SELECTIONS,
            deferredToolsAllowed: false,
          },
        }),
        [
          settings('chat-1', {
            pluginSelections: SELECTIONS,
            deferredToolsAllowed: false,
          }),
        ],
      ],
      [
        tell('chat.answerQuestion', { payload: { ...asked, answers } }),
        [change({ type: 'chat.answer_question', ...question, answers })],
        { value: accepted() },
      ],
      [
        tell('chat.answerQuestion', { payload: { ...asked, answers: [] } }),
        [change({ type: 'chat.answer_question', ...question, answers: [] })],
        {
          replies: {
            [C.chatCommand]: { commandId: 'c', outcome: 'not_found' },
          },
          value: refused(/no longer available/),
        },
      ],
      [
        tell('chat.dismissQuestion', { payload: asked }),
        [change({ type: 'chat.dismiss_question', ...question })],
      ],
      [
        tell('chat.markRead', {
          payload: { scope: 'worktree', ...CHAT, lastMessageId: 'm1' },
        }),
        [change({ type: 'chat.mark_read', chatId: 'chat-1' })],
      ],
      [
        tell('chat.setUnread', {
          payload: { scope: 'worktree', ...CHAT, unread: true },
        }),
        [change({ type: 'chat.mark_unread', chatId: 'chat-1', manual: true })],
      ],
      ...['entry-2', null].map((beforeEntryId): Row => [
        tell('chat.queue.move', { ...entry, beforeEntryId }),
        [
          change({
            type: 'chat.move_queued_message',
            ...move,
            beforeQueuedMessageId: beforeEntryId,
          }),
        ],
      ]),
      [
        tell('chat.queue.steer', entry),
        [change({ type: 'chat.steer_queued_message', ...move })],
      ],
      [
        tell('chat.inputDelivery', {
          ...CHAT,
          rowId: 'row',
          rowRevision: 2,
          action: 'dismiss',
        }),
        [[C.chatCommand, has({ command: has({ rowId: 'row' }) })]],
      ],
    ]);
  });

  it('keeps the settings of a tab, and serves them back', async () => {
    const saved = {
      planMode: false,
      proposalMode: 'optional',
      thinkingLevel: 'medium',
    } as const;
    const tab = {
      chatId: 'chat-1',
      scope: 'worktree',
      ...TARGET,
      settings: saved,
    } as const;
    const { client, sent } = harness();
    const read = (): Promise<unknown> =>
      client.query('chat.getTabSettings', { chatId: 'chat-1' });
    expect(await read()).toBeNull();
    await client.command('chat.persistTabSettings', tab);
    expect(await read()).toEqual(saved);
    const [, stored] = settings('chat-1', {
      planMode: false,
      proposalMode: 'optional',
      modelConfig: { thinkingLevel: 'medium' },
    });
    expect(sent).toEqual([
      [C.chatCommand, { ...Object(stored), commandId: anyString }],
    ]);
    await each([
      [
        tell('chat.persistTabSettings', {
          chatId: 'chat-2',
          scope: 'standalone',
          workspaceLocalId: 'cowork',
          settings: saved,
        }),
        [[C.chatCommand, has({ projectId: 'cowork', worktreeId: 'entry-9' })]],
        {
          ports: {
            standaloneChatActiveWork: (): {
              chatProjectId: string;
              workEntryId: string;
            } => ({
              chatProjectId: 'cowork',
              workEntryId: 'entry-9',
            }),
          },
        },
      ],
      once(
        tell('chat.persistTabSettings', tab),
        [C.chatCommand, expect.anything()],
        { outcome: 'rejected', reason: 'Stale' },
        { error: /^Stale$/ },
      ),
    ]);
  });

  it('enables the plugin before inserting a command, only if nothing changed', async () => {
    const target = { kind: 'worktree', ...CHAT } as const;
    const item = { insertText: '/review ', invocationKey: 'plugin:review' };
    const pluginSelections = { ...SELECTIONS, pluginRefs: ['review'] };
    const enable = {
      ...WORKTREE,
      tabId: 'chat-1',
      pluginSelections,
      expectedPluginSelections: SELECTIONS,
    };
    const entry = { projectId: 'cowork', worktreeId: 'entry-1' };
    const resolve = tell('editor.resolveInvocable', {
      payload: { target, entryId: 'e1' },
    });
    const asked: Sent = [C.editorResolveInvocable, { target, entryId: 'e1' }];
    const patch = change({
      type: 'chat.patch_tab_settings',
      tabId: 'chat-1',
      patch: { pluginSelections },
      expectedPluginSelections: SELECTIONS,
    });
    const replies = { [C.editorResolveInvocable]: { ...item, enable } };
    await each([
      once(resolve, asked, item, { value: accepted(item) }),
      [
        resolve,
        [asked, patch],
        { replies, value: accepted({ ...item, pluginSelections }) },
      ],
      [
        resolve,
        [
          asked,
          change(
            {
              type: 'chat.patch_tab_settings',
              tabId: 'chat-s',
              patch: { pluginSelections },
              expectedPluginSelections: SELECTIONS,
            },
            entry,
          ),
        ],
        {
          replies: {
            [C.editorResolveInvocable]: {
              ...item,
              enable: { ...enable, ...entry, tabId: 'chat-s' },
            },
          },
        },
      ],
      [
        resolve,
        [asked, patch],
        {
          replies: {
            ...replies,
            [C.chatCommand]: { commandId: 'c', outcome: 'conflict' },
          },
          value: refused(/not applied/),
        },
      ],
    ]);
  });

  it("lists the composer's commands and plugins", async () => {
    const commands = [{ name: 'review', section: 'discovered' }];
    const menu = {
      commands,
      stale: false,
      skippedMods: [{ pluginId: 'mod@market', reason: 'not-admitted' }],
    };
    const catalog = { skills: [], plugins: [], mcpServers: [] };
    const target = { kind: 'worktree', ...CHAT } as const;
    await each([
      once(
        ask('editor.slashCommands', {
          payload: { ...WORKTREE, providerType: 'claude' },
        }),
        [C.editorListSlashCommands, { ...WORKTREE, providerType: 'claude' }],
        { commands },
        { value: accepted({ commands }) },
      ),
      once(
        ask('editor.invocables', { payload: { target } }),
        [C.editorListInvocables, { target }],
        { ...menu, rebuilding: false },
        { value: accepted(menu) },
      ),
      once(
        ask('editor.pluginCatalog', { payload: { ...WORKTREE } }),
        [C.pluginCatalogList, { projectId: 'project-1' }],
        { collections: [], ...catalog },
        { value: accepted({ skills: [], mcpServers: [] }) },
      ),
    ]);
  });
});

describe('approving a plan', () => {
  const approval = {
    requestId: 'request-1',
    planId: 'plan-1',
    revisionNumber: 2,
  };
  const pending = (extra: object = {}): Replies => ({
    [C.chatGetState]: {
      revision: 1,
      tabsFile: {
        tabs: [
          {
            id: 'chat-1',
            planMode: true,
            pendingPlanExit: { source: 'claude' },
            pendingPlanExitRequestId: 'request-1',
            trackedPlanId: 'plan-1',
            trackedPlanSource: 'claude',
            trackedPlanReviewStatus: 'pending',
            latestRevisionNumber: 2,
            ...extra,
          },
        ],
      },
      runtimeByChatId: {},
    },
    [C.trackedPlansUpdate]: { ...PLAN, reviewStatus: 'approved' },
  });
  const read: Sent = [C.chatGetState, WORKTREE];
  const decide = change({
    type: 'chat.patch_tab_settings',
    tabId: 'chat-1',
    patch: {
      pendingPlanExit: null,
      pendingPlanExitRequestId: null,
      planMode: false,
      proposalMode: 'optional',
      trackedPlanReviewStatus: 'approved',
      hasOutstandingProposal: false,
    },
    expectedPendingPlanExitRequestId: 'request-1',
  });
  const approve = (expectedSource = 'claude'): Sent => [
    C.trackedPlansUpdate,
    {
      ...WORKTREE,
      planId: 'plan-1',
      expectedRevision: 2,
      expectedSource,
      expectedReviewStatus: 'pending',
      chatId: 'chat-1',
      initiationSource: 'user',
      reviewStatus: 'approved',
      approvedAt: NOW,
      dismissedAt: null,
    },
  ];
  const start = (text: string, bound = {}): Sent => [
    C.chatCommand,
    has({
      command: has({
        type: 'chat.send_message',
        chatId: 'chat-1',
        text,
        trackedPlanImplementation: has({
          planId: 'plan-1',
          revisionNumber: 2,
          startedAt: NOW,
        }),
        ...bound,
      }),
    }),
  ];
  const resolve = (revisionNumber = 2): Act =>
    tell('chat.resolvePlanExit', {
      ...CHAT,
      approval: { ...approval, revisionNumber },
    });

  it('approves the plan that was read, then starts its turn', async () => {
    const codex = {
      pendingPlanExit: { source: 'codex' },
      trackedPlanSource: 'codex',
    };
    const value = { outcome: 'started' };
    await each([
      [
        resolve(),
        [read, decide, approve(), start('Approved')],
        { replies: pending(), value },
      ],
      [
        resolve(),
        [
          read,
          decide,
          approve('codex'),
          start('Approved. Implement the plan.'),
        ],
        { replies: pending(codex), value },
      ],
    ]);
  });

  it('starts nothing when the plan or the chat changed meanwhile', async () => {
    const carrier = (operationCode: string): Error => {
      const { name, message } = new IpcAppErrorRejection(
        'Error: The plan changed since it was read.',
        createAppError('app.unexpected', { detail: { operationCode } }),
        undefined,
      );
      return new Error(
        `Error invoking remote method '${C.trackedPlansUpdate}': ${name}: ${message}`,
      );
    };
    const advice = (status: string, retry: string): Error =>
      Object.assign(new Error('Something went wrong.'), {
        code: 'app.unexpected',
        operationFailure: { status, retry: { kind: retry } },
      });
    const conflict = { outcome: 'conflict' };
    const unstarted = { outcome: 'approved_not_started' };
    for (const [reply, value] of [
      [carrier('core.plan.revisionConflict'), conflict],
      [advice('conflict', 'after_refresh'), conflict],
      [carrier('core.plan.damagedState'), unstarted],
      [advice('conflict', 'never'), unstarted],
      [advice('unavailable', 'same_request'), unstarted],
      [new Error('The connection to the computer closed.'), unstarted],
      [PLAN, unstarted],
    ] as const)
      await runs(resolve(), [read, decide, approve()], {
        replies: { ...pending(), [C.trackedPlansUpdate]: reply },
        value,
      });
    await each([
      [resolve(1), [read], { replies: pending(), value: conflict }],
      [
        resolve(),
        [read, decide],
        {
          replies: {
            ...pending(),
            [C.chatCommand]: { commandId: 'c', outcome: 'conflict' },
          },
          value: conflict,
        },
      ],
      ...[
        {
          pendingPlanExit: { source: 'opencode' },
          trackedPlanSource: 'opencode',
        },
        { pendingPlanExit: {} },
      ].map((tab): Row => [
        resolve(),
        [read],
        { replies: pending(tab), value: { outcome: 'rejected' } },
      ]),
    ]);
  });

  it('binds the decision to the revision for a computer that checks it', async () => {
    const [, command] = decide;
    for (const announced of [true, false]) {
      const { client, sent } = harness(pending(), {
        planApprovalRevisionSupported: () => announced,
      });
      await resolve().run(client);
      const expectedTrackedPlanRevision = {
        planId: 'plan-1',
        revisionNumber: 2,
      };
      expect(sent[1]).toEqual(
        announced
          ? [
              C.chatCommand,
              has({ command: has({ expectedTrackedPlanRevision }) }),
            ]
          : [C.chatCommand, command],
      );
    }
  });

  it('keeps every plan write on the port of a host that has one', async () => {
    const writes: string[] = [];
    const done = (name: string) => (): Promise<never> => {
      writes.push(name);
      return Promise.resolve(opaque());
    };
    const { client, sent } = harness(pending(), {
      plans: {
        get: () => Promise.resolve(opaque()),
        update: done('update'),
        delete: done('delete'),
      },
    });
    const plan = { ...WORKTREE, planId: 'plan-1' };
    await client.command('plan.update', { ...plan, hidden: true });
    await client.command('plan.delete', { payload: plan });
    await resolve().run(client);
    expect(writes).toEqual(['update', 'delete', 'update']);
    const channels = sent.map(([channel]) => channel);
    expect(channels).not.toContain(C.trackedPlansUpdate);
    expect(channels).not.toContain(C.trackedPlansDelete);
  });
});

describe('retrying a turn that failed', () => {
  const turn = {
    ...CHAT,
    turnUserMessageId: 'user-1',
    noticeText: 'The provider is overloaded.',
  };
  const message = (id: string, role: string, text: string): object => ({
    id,
    role,
    timestamp: NOW,
    blocks: [{ type: 'text', text }],
  });
  const asked = {
    ...message('user-1', 'user', 'Fix the bug'),
    attachmentPaths: ['/tmp/a.png'],
  };
  const notice = message('notice-1', 'system', turn.noticeText);
  const worked = message('assistant-1', 'assistant', 'Working on it');
  const chat = (messages: object[], extra: object = {}): Replies => ({
    [C.chatGetState]: {
      revision: 1,
      tabsFile: { tabs: [{ id: 'chat-1' }] },
      runtimeByChatId: { 'chat-1': { status: 'idle' } },
    },
    [C.chatGetTranscriptPage]: { messages, transcriptRevision: 7, ...extra },
  });
  const busy = (runtime: object): Replies => ({
    [C.chatGetState]: {
      tabsFile: { tabs: [{ id: 'chat-1' }] },
      runtimeByChatId: { 'chat-1': runtime },
    },
  });
  const read: Sent = [C.chatGetState, WORKTREE];
  const page: Sent = [C.chatGetTranscriptPage, CHAT];
  const check = ask('chat.checkFailedTurnRetry', turn);
  const retry = tell('chat.retryFailedTurn', turn);

  it('offers a retry only for the last, idle turn it can see', async () => {
    const no = (reason: string): object => ({ available: false, reason });
    await each([
      [
        check,
        [read, page],
        {
          replies: chat([asked, notice]),
          value: { available: true, resendsUserMessage: true },
        },
      ],
      [
        check,
        [read],
        { replies: busy({ status: 'streaming' }), value: no('busy') },
      ],
      [
        check,
        [read, page],
        { replies: chat([asked]), value: no('not_current') },
      ],
      [
        check,
        [
          read,
          page,
          ...Array.from({ length: 7 }, (): Sent => [
            C.chatGetTranscriptPage,
            anything,
          ]),
        ],
        { replies: chat([notice], { before: 50 }), value: no('out_of_range') },
      ],
    ]);
  });

  it('sends the message again, or continues work already begun', async () => {
    const userMessageId: unknown = expect.stringMatching(
      /^failed-turn-retry-[0-9a-f]{32}$/,
    );
    const resend = (command: object): Sent => [
      C.chatCommand,
      has({ command: has({ userMessageId, ...command }) }),
    ];
    await each([
      [
        retry,
        [
          read,
          page,
          resend({ text: 'Fix the bug', attachmentPaths: ['/tmp/a.png'] }),
        ],
        {
          replies: chat([asked, notice]),
          value: has({ disposition: 'applied', userMessageId }),
        },
      ],
      [
        retry,
        [
          read,
          page,
          [
            C.chatCommand,
            has({
              command: {
                type: 'chat.send_message',
                chatId: 'chat-1',
                userMessageId,
                text: 'Continue',
              },
            }),
          ],
        ],
        {
          replies: {
            ...chat([asked, worked, notice]),
            [C.chatCommand]: { commandId: 'c', outcome: 'already_applied' },
          },
          value: has({ disposition: 'already_applied' }),
        },
      ],
      [
        retry,
        [read],
        {
          replies: busy({ queuedMessageIds: ['queued-1'] }),
          error: /can't be retried/,
        },
      ],
      [
        retry,
        [read, page, resend({})],
        {
          replies: {
            ...chat([asked, notice]),
            [C.chatCommand]: { outcome: 'conflict', reason: 'It changed.' },
          },
          error: /It changed/,
        },
      ],
    ]);
  });

  it('uses the same message id for the same retry, so it runs once', async () => {
    const ids = new Set<unknown>();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const { client, sent } = harness(chat([asked, notice]));
      const result = await client.command('chat.retryFailedTurn', turn);
      expect(result.userMessageId).toMatch(/^failed-turn-retry-[0-9a-f]{32}$/);
      expect(sent[2]).toEqual([
        C.chatCommand,
        has({
          command: has({
            type: 'chat.send_message',
            chatId: 'chat-1',
            userMessageId: result.userMessageId,
          }),
        }),
      ]);
      ids.add(result.userMessageId);
    }
    expect(ids.size).toBe(1);
  });
});

describe('chats outside a worktree', () => {
  const ENTRY = { projectId: 'cowork', worktreeId: 'entry-1' };
  const NEW_ENTRY = { projectId: 'cowork', worktreeId: 'entry-2' };
  const chat = { projectLocalId: 'cowork', chatId: 'chat-s' };
  const live = {
    [C.desktopSessionSnapshot]: {
      standaloneChats: [
        { localId: 'chat-s', projectLocalId: 'cowork', workEntryId: 'entry-1' },
      ],
    },
  };
  const none = {
    [C.desktopSessionSnapshot]: { standaloneChats: [] },
    [C.workEntriesCreate]: { entry: { id: 'entry-2' } },
  };
  const message = { ...chat, userMessageId: 'user-1', message: 'Hi' };
  const send = (command: object, target: object = ENTRY): Sent =>
    change(
      {
        type: 'chat.send_message',
        chatId: 'chat-s',
        userMessageId: 'user-1',
        text: 'Hi',
        ...command,
      },
      target,
    );

  it('finds the chat in its Work Entry', async () => {
    const mark = change({ type: 'chat.mark_read', chatId: 'chat-s' }, ENTRY);
    const scoped = { scope: 'standalone', ...chat } as const;
    const rows: readonly (readonly [Act, ...Sent[]])[] = [
      [
        tell('standaloneChat.send', {
          payload: { ...message, modelConfig: { fastMode: true } },
        }),
        send({ modelConfig: { fastMode: true } }),
      ],
      [
        tell('standaloneChat.send', {
          payload: { ...message, model: 'latest' },
        }),
        readModels,
        send({ model: 'latest', providerType: 'codex' }),
      ],
      [
        tell('standaloneChat.setModel', {
          payload: { ...chat, model: 'opus' },
        }),
        readModels,
        change(
          {
            type: 'chat.set_model',
            tabId: 'chat-s',
            model: 'opus',
            providerType: 'claude',
          },
          ENTRY,
        ),
      ],
      [
        tell('standaloneChat.setPluginSelections', {
          payload: { ...chat, selections: SELECTIONS },
        }),
        settings('chat-s', { pluginSelections: SELECTIONS }, ENTRY),
      ],
      [
        tell('standaloneChat.cancel', { payload: chat }),
        [C.chatCancel, { ...ENTRY, chatId: 'chat-s' }],
      ],
      [
        tell('chat.markRead', { payload: { ...scoped, lastMessageId: null } }),
        mark,
      ],
      [tell('chat.setUnread', { payload: { ...scoped, unread: false } }), mark],
    ];
    for (const [act, ...sent] of rows)
      await runs(act, [readSnapshot, ...sent], { replies: live });
    await each([
      [
        tell('standaloneChat.send', {
          payload: { ...message, cloudAttachments: [UPLOADED] },
        }),
        [],
        { error: UnsupportedOperationError },
      ],
      [
        tell('standaloneChat.send', {
          payload: { ...message, cloudAttachments: [UPLOADED] },
        }),
        [readSnapshot, send({ attachmentPaths: ['/uploads/notes.txt'] })],
        { before: uploadNotes, replies: live },
      ],
      [
        tell('chat.markRead', {
          payload: { ...scoped, chatId: 'gone', lastMessageId: null },
        }),
        [readSnapshot],
        { replies: live, value: refused(/no longer available/) },
      ],
    ]);
  });

  it('creates a chat once, with its Work Entry', async () => {
    const fresh = { projectLocalId: 'cowork', chatId: 'chat-new' };
    const tab = change(
      { type: 'chat.create_tab', tabId: 'chat-new' },
      NEW_ENTRY,
    );
    await each([
      [
        tell('standaloneChat.create', { payload: fresh }),
        [
          readSnapshot,
          [C.workEntriesCreate, { projectId: 'cowork' }],
          tab,
          refresh,
        ],
        { replies: none, value: accepted({ workEntryId: 'entry-2' }) },
      ],
      [
        tell('standaloneChat.create', { payload: chat }),
        [readSnapshot],
        { replies: live, value: accepted({ worktreeId: 'entry-1' }) },
      ],
      [
        tell('standaloneChat.send', {
          payload: { ...fresh, message: 'Hi', sidebarItemGroupId: 'group-1' },
        }),
        [
          readSnapshot,
          [
            C.workEntriesCreate,
            { projectId: 'cowork', sidebarItemGroupId: 'group-1' },
          ],
          tab,
          refresh,
          send({ chatId: 'chat-new', userMessageId: 'random-id' }, NEW_ENTRY),
        ],
        { replies: none },
      ],
    ]);
  });

  it('archives a chat once, whoever archived it first', async () => {
    const payload = { ...chat, workEntryId: 'entry-1' };
    const list: Sent = [
      C.workEntriesListArchived,
      { projectLocalId: 'cowork' },
    ];
    const remove: Sent = [
      C.workEntriesDelete,
      { projectId: 'cowork', entryId: 'entry-1', lockAfterArchive: true },
    ];
    const archived = {
      [C.workEntriesListArchived]: {
        items: [{ id: 'entry-1', title: 'Chat', state: 'archived' }],
        nextOffset: null,
      },
    };
    const already = accepted({ workEntryId: 'entry-1', alreadyArchived: true });
    const gone = refused(/no longer available/);
    const archive = tell('standaloneChat.archive', { payload });
    let reads = 0;
    const archivedMeanwhile = (): unknown =>
      (reads++ ? none : live)[C.desktopSessionSnapshot];
    await each([
      [
        archive,
        [readSnapshot, remove, refresh],
        {
          replies: { ...live, [C.workEntriesDelete]: {} },
          value: accepted(payload),
        },
      ],
      [
        archive,
        [readSnapshot, list],
        { replies: { ...none, ...archived }, value: already },
      ],
      [
        archive,
        [readSnapshot, remove, readSnapshot, list],
        {
          replies: {
            ...archived,
            [C.desktopSessionSnapshot]: archivedMeanwhile,
            [C.workEntriesDelete]: new Error('Unknown work entry entry-1'),
          },
          value: already,
        },
      ],
      [
        archive,
        [readSnapshot, remove, readSnapshot],
        {
          replies: {
            ...live,
            [C.workEntriesDelete]: wrapped(
              C.workEntriesDelete,
              'The Work Entry changed before deletion.',
            ),
          },
          value: refused(/^The Work Entry changed before deletion\.$/),
        },
      ],
      [
        archive,
        [readSnapshot, remove],
        {
          replies: {
            ...live,
            [C.workEntriesDelete]: unavailable(C.workEntriesDelete),
          },
          value: refused(/^Update the desktop app/),
        },
      ],
      [
        tell('standaloneChat.archive', {
          payload: { ...payload, workEntryId: 'entry-2' },
        }),
        [readSnapshot],
        { replies: live, value: gone },
      ],
      [
        tell('standaloneChat.archive', {
          payload: { ...payload, chatId: 'gone' },
        }),
        [readSnapshot, list],
        {
          replies: { ...live, [C.workEntriesListArchived]: { items: [] } },
          value: gone,
        },
      ],
    ]);
  });
});

describe('the Orchestrator and other Bots', () => {
  const BOT = 'bot_01hzx3k7q8m2v4c6b9n0p1r5st';
  const BOT_PROJECT = 'bot--01hzx3k7q8m2v4c6b9n0p1r5st';
  const ENTRY = { projectId: 'app-advisor', worktreeId: 'entry-a' };
  const HOME = { projectId: 'app-advisor', worktreeId: 'home' };
  const BOT_HOME = { projectId: BOT_PROJECT, worktreeId: 'home' };
  const bots: Ports = { botsSupport: () => 'supported' };
  const orchestrator = {
    botId: 'app_advisor',
    kind: 'default',
    name: 'Orchestrator',
  };
  const tab = (id: string, extra: object = {}): object => ({
    id,
    title: id,
    createdAt: NOW,
    ...extra,
  });
  const entryChats = {
    tabsFile: {
      activeTabId: 'adv-1',
      tabs: [
        tab('adv-1', {
          title: 'First',
          model: 'opus',
          providerType: 'claude',
          transcript: { messageCount: 2 },
        }),
        tab('adv-2'),
        tab('file-1', { kind: 'file' }),
      ],
    },
    runtimeByChatId: { 'adv-1': { status: 'streaming' } },
  };
  const host = (visible: object[], home: object[] = []): Replies => ({
    [C.botsList]: { bots: visible },
    [C.workEntriesList]: {
      entries: [
        {
          id: 'entry-a',
          title: 'Plan the trip',
          createdAt: NOW,
          lastMessageAt: NOW,
          unreadChats: [{ chatId: 'adv-2' }],
        },
      ],
    },
    [C.chatGetState]: (scope: { worktreeId: string }) =>
      scope.worktreeId === 'home'
        ? { tabsFile: { activeTabId: 'primary', tabs: home } }
        : entryChats,
    [C.chatSendMessage]: {},
  });
  const primary = tab('primary', { role: 'primary' });
  const plain = host([orchestrator]);
  const withPrimary = host(
    [{ ...orchestrator, primaryChatId: 'primary' }],
    [
      primary,
      tab('second'),
      tab('closed', { archivedAt: NOW }),
      tab('file', { kind: 'file' }),
    ],
  );
  const custom = host(
    [
      orchestrator,
      { botId: BOT, kind: 'custom', name: 'Scout', primaryChatId: 'primary' },
    ],
    [tab('demoted'), primary],
  );
  const listBots: Sent = [C.botsList];
  const listEntries = (projectId = 'app-advisor'): Sent => [
    C.workEntriesList,
    { projectId },
  ];
  const state = (scope: object): Sent => [C.chatGetState, scope];
  const find: readonly Sent[] = [listEntries(), state(ENTRY)];
  const findPrimary: readonly Sent[] = [...find, listBots, state(HOME)];
  const say = (scope: object, message: object): Sent => [
    C.chatSendMessage,
    { ...scope, userMessageId: 'u', text: 'Hi', ...message },
  ];
  const typed = { userMessageId: 'u', text: 'Hi' };

  it('lists the Primary chat, then the chats of each task', async () => {
    const chats = (...ids: string[]): object => ({
      chats: ids.map((chatId) => has({ chatId })),
    });
    await each([
      [
        ask('appAdvisor.chats', {}),
        find,
        {
          replies: plain,
          value: has({
            chats: [
              has({
                chatId: 'adv-1',
                title: 'First',
                workEntryId: 'entry-a',
                workEntryTitle: 'Plan the trip',
                active: true,
                turnActive: true,
                hasUnread: false,
                messageCount: 2,
                model: 'opus',
              }),
              has({ chatId: 'adv-2', active: false, hasUnread: true }),
            ],
          }),
        },
      ],
      [
        ask('appAdvisor.chats', {}),
        [listBots, listEntries(), state(HOME), state(ENTRY)],
        {
          ports: bots,
          replies: withPrimary,
          value: has({
            chats: [
              has({ chatId: 'primary', workEntryId: 'home', role: 'primary' }),
              has({ chatId: 'second', workEntryId: 'home' }),
              has({ chatId: 'adv-1' }),
              has({ chatId: 'adv-2' }),
            ],
            workEntries: [has({ id: 'entry-a' })],
          }),
        },
      ],
      [
        ask('appAdvisor.chats', {}),
        [listBots, ...find],
        { ports: bots, replies: plain, value: has(chats('adv-1', 'adv-2')) },
      ],
      [
        ask('appAdvisor.chats', { botId: BOT }),
        [
          listBots,
          listEntries(BOT_PROJECT),
          state(BOT_HOME),
          state({ projectId: BOT_PROJECT, worktreeId: 'entry-a' }),
        ],
        {
          ports: bots,
          replies: custom,
          value: has(chats('primary', 'adv-1', 'adv-2')),
        },
      ],
    ]);
    const { client } = harness({
      ...plain,
      [C.chatGetState]: { tabsFile: { tabs: [] } },
    });
    expect(await client.query('appAdvisor.chats', {})).toEqual(
      has({ chats: [], workEntries: [has({ id: 'entry-a' })] }),
    );
  });

  it('never reads or writes the Orchestrator for a Bot it cannot see', async () => {
    const chats = ask('appAdvisor.chats', { botId: BOT });
    const error = UnsupportedOperationError;
    await each([
      [chats, [listBots], { ports: bots, replies: plain, error }],
      ...(['unsupported', 'unknown'] as const).map((support): Row => [
        chats,
        [],
        { ports: { botsSupport: () => support }, replies: custom, error },
      ]),
      [
        ask('appAdvisor.settings.get', { botId: BOT }),
        [],
        { ports: bots, error },
      ],
      [
        tell('appAdvisor.settings.save', {
          botId: BOT,
          thinkingLevel: 'high',
        }),
        [],
        { ports: bots, error },
      ],
      [
        tell('appAdvisor.send', {
          payload: { botId: BOT, chatId: 'primary', ...typed },
        }),
        [listBots, listEntries(BOT_PROJECT)],
        {
          ports: bots,
          replies: { ...plain, [C.workEntriesList]: { entries: [] } },
          value: refused(/no longer available/),
        },
      ],
    ]);
  });

  it("sends in the chat's own scope", async () => {
    const send = (
      payload: CommandMap['appAdvisor.send']['args']['payload'],
    ): Act => tell('appAdvisor.send', { payload });
    const about = { contextProjectId: 'project-1' };
    await each([
      [
        send({ workEntryId: 'entry-a', chatId: 'adv-1', ...typed, ...about }),
        [say(ENTRY, { chatId: 'adv-1' })],
        { replies: plain, value: accepted({ userMessageId: 'u' }) },
      ],
      [
        send({ chatId: 'adv-2', ...typed }),
        [...find, say(ENTRY, { chatId: 'adv-2' })],
        { replies: plain },
      ],
      [
        send({ chatId: 'primary', ...typed }),
        [...findPrimary, say(HOME, { chatId: 'primary' })],
        { ports: bots, replies: withPrimary },
      ],
      [
        send({ botId: BOT, chatId: 'primary', ...typed, ...about }),
        [
          listBots,
          state(BOT_HOME),
          say(BOT_HOME, { chatId: 'primary', ...about }),
        ],
        { ports: bots, replies: custom, value: accepted() },
      ],
      [
        send({ text: 'Start', model: 'opus' }),
        [
          readModels,
          [C.workEntriesCreate, { projectId: 'app-advisor' }],
          change(
            { type: 'chat.create_tab', tabId: 'random-id' },
            { ...ENTRY, worktreeId: 'entry-new' },
          ),
          say(
            { ...ENTRY, worktreeId: 'entry-new' },
            {
              chatId: 'random-id',
              userMessageId: 'random-id',
              text: 'Start',
              model: 'opus',
              providerType: 'claude',
            },
          ),
        ],
        {
          replies: { [C.workEntriesCreate]: { entry: { id: 'entry-new' } } },
          value: has({ chatId: 'random-id' }),
        },
      ],
      [
        send({ workEntryId: 'entry-a', chatId: 'adv-1', ...typed }),
        [say(ENTRY, { chatId: 'adv-1' })],
        {
          replies: { [C.chatSendMessage]: { refusedAuthDependencies: {} } },
          value: refused(/Sign in/),
        },
      ],
      [
        send({ chatId: 'missing', ...typed }),
        find,
        { replies: plain, value: refused(/no longer available/) },
      ],
    ]);
  });

  it('stops, opens and sets up a chat in its own scope', async () => {
    const set = (tabId: string, model: string, scope: object): Sent =>
      change(
        { type: 'chat.set_model', tabId, model, providerType: 'codex' },
        scope,
      );
    await each([
      [
        tell('appAdvisor.cancel', { payload: { chatId: 'adv-1' } }),
        [...find, [C.chatCancel, { ...ENTRY, chatId: 'adv-1' }]],
        { replies: plain, value: accepted() },
      ],
      [
        tell('appAdvisor.cancel', { payload: { chatId: 'primary' } }),
        [...findPrimary, [C.chatCancel, { ...HOME, chatId: 'primary' }]],
        { ports: bots, replies: withPrimary, value: accepted() },
      ],
      [
        tell('appAdvisor.setModel', {
          payload: { chatId: 'adv-1', model: 'agent_model_default' },
        }),
        [
          ...find,
          readModels,
          [C.desktopSessionSnapshot, { workspaceLocalId: 'app-advisor' }],
          set('adv-1', 'agent_model_default', ENTRY),
        ],
        {
          replies: {
            ...plain,
            [C.desktopSessionSnapshot]: {
              availableModels: [
                {
                  id: 'agent_model_default',
                  provider: 'codex',
                  available: true,
                },
              ],
            },
          },
          value: accepted(),
        },
      ],
      [
        tell('appAdvisor.setModel', {
          payload: { chatId: 'primary', model: 'latest' },
        }),
        [...findPrimary, readModels, set('primary', 'latest', HOME)],
        { ports: bots, replies: withPrimary, value: accepted() },
      ],
      [
        tell('appAdvisor.createTab', {
          payload: { chatId: 'adv-3', workEntryId: 'entry-a' },
        }),
        [change({ type: 'chat.create_tab', tabId: 'adv-3' }, ENTRY)],
        { value: accepted({ workEntryId: 'entry-a' }) },
      ],
      [
        tell('appAdvisor.createTab', {
          payload: { chatId: 'adv-4', sidebarItemGroupId: 'group-1' },
        }),
        [
          [
            C.workEntriesCreate,
            { projectId: 'app-advisor', sidebarItemGroupId: 'group-1' },
          ],
          change(
            { type: 'chat.create_tab', tabId: 'adv-4' },
            { ...ENTRY, worktreeId: 'entry-new' },
          ),
        ],
        { replies: { [C.workEntriesCreate]: { entry: { id: 'entry-new' } } } },
      ],
      once(
        tell('watcher.delete', {
          payload: { watcherId: 'w-1', notifySubscriber: false },
        }),
        [
          C.appAdvisorWatcherDelete,
          { watcherId: 'w-1', notifySubscriber: false },
        ],
        { ok: false, error: 'It is firing.' },
        { value: refused(/firing/) },
      ),
      once(
        tell('appAdvisor.settings.save', {
          botId: 'app_advisor',
          instructions: { content: 'Edited', revision: 'loaded' },
        }),
        [
          C.appAdvisorSettingsPatch,
          { instructions: { content: 'Edited', revision: 'loaded' } },
        ],
        {
          ok: true,
          instructionsRevision: 'saved',
        },
        { value: 'saved' },
      ),
    ]);
    const view = {
      model: 'opus',
      thinkingLevel: 'medium',
      pluginSelections: SELECTIONS,
      instructions: '',
      archiveRetentionDays: null,
      autoArchiveDays: null,
      availableModels: [],
    };
    await runs(
      ask('appAdvisor.settings.get', {}),
      [[C.appAdvisorSettingsView]],
      {
        replies: { [C.appAdvisorSettingsView]: view },
        value: view,
      },
    );
  });

  it('answers a held question once, in the chat that asked it', async () => {
    const hold = ({ client, push }: Harness): Promise<void> => {
      client.subscribe('appAdvisor.changed', () => undefined);
      push(C.appAdvisorToolRequest, {
        requestId: 'req-1',
        kind: 'ask_user_question',
        chatId: 'adv-1',
        question: { question: 'Which city?', options: ['Paris', 'Rome'] },
      });
      return Promise.resolve();
    };
    const asked = { chatId: 'adv-1', requestId: 'req-1' };
    const answer = {
      question: 'Which city?',
      selectedOptions: [],
      freeformText: 'Lisbon',
    };
    const reply = tell('appAdvisor.answerQuestion', {
      payload: { ...asked, answers: [answer] },
    });
    const dismiss = tell('appAdvisor.dismissQuestion', { payload: asked });
    const settled = (result: object): Sent => [
      C.appAdvisorToolResponse,
      { requestId: 'req-1', originChatId: 'adv-1', ...result },
    ];
    const gone = { value: refused(/no longer waiting/) };
    await each([
      [
        reply,
        [settled({ ok: true, answer: has(answer) })],
        { before: hold, value: accepted() },
      ],
      [
        dismiss,
        [settled({ ok: false, error: has({ code: 'cancelled' }) })],
        { before: hold, value: accepted() },
      ],
      [reply, [], gone],
      [dismiss, [], gone],
    ]);
    const context = harness(plain);
    await hold(context);
    const questions = async (): Promise<unknown> =>
      (await context.client.query('appAdvisor.chats', {})).chats.map(
        ({ pendingQuestions }) => pendingQuestions?.length ?? 0,
      );
    expect(await questions()).toEqual([1, 0]);
    await reply.run(context.client);
    expect(await questions()).toEqual([0, 0]);
    expect(await dismiss.run(context.client)).toEqual(gone.value);
  });

  it('is refused before the link when the computer has no Orchestrator', async () => {
    const { client, sent } = harness({}, { appAdvisorTransport: undefined });
    for (const act of [
      ask('appAdvisor.chats', {}),
      tell('appAdvisor.send', { payload: { text: 'Hi' } }),
    ])
      await expect(act.run(client)).rejects.toThrow(UnsupportedOperationError);
    expect(sent).toEqual([]);
  });
});

describe('files', () => {
  const roots: Sent = [C.fileTreeRoots, WORKTREE];
  const file = { ...WORKTREE, fileRootLocalId: 'repo-1', relativePath: 'a.ts' };
  const preview = (reply: object): Outcome => ({
    replies: { [C.fileReadContent]: reply },
  });

  it('reads a file by its place under a root', async () => {
    const reads = (
      asked: string,
      relativePath: string,
      absolutePath?: string,
    ): readonly [Act, readonly Sent[]] => [
      ask('file.read', { ...file, relativePath: asked }),
      [
        roots,
        [
          C.fileReadContent,
          {
            ...(absolutePath && { absolutePath }),
            workspaceTarget: WORKTREE,
            file: { fileRootId: 'repo-1', relativePath },
          },
        ],
      ],
    ];
    const text = {
      kind: 'text',
      content: 'n',
      sizeBytes: 1,
      modifiedAtMs: 5_000,
      truncated: false,
    };
    await each([
      [
        ...reads('src/./App.ts', 'src/App.ts', '/root/src/App.ts'),
        {
          ...preview({
            ...text,
            canonical: {
              fileRootId: 'repo-1',
              sizeBytes: 1,
              version: 'v1',
              truncated: false,
              modifiedAt: NOW,
            },
          }),
          value: has({ content: 'n', version: 'v1', language: 'ts' }),
        },
      ],
      [...reads('odd\\name.ts', 'odd\\name.ts', '/root/odd\\name.ts')],
      [
        ...reads('src\\App.ts', 'src/App.ts', 'C:\\repo/src/App.ts'),
        {
          replies: {
            [C.fileTreeRoots]: {
              roots: [
                {
                  repoId: 'repo-1',
                  repoName: 'Repo',
                  absolutePath: 'C:\\repo',
                },
              ],
            },
          },
        },
      ],
      [
        ...reads('a.ts', 'a.ts'),
        { ports: { rootRelativeFilesSupported: (): boolean => true } },
      ],
      [
        ask('file.read', {
          ...file,
          fileRootLocalId: 'archive',
          relativePath: 'notes.md',
        }),
        [
          [
            C.fileReadContent,
            { absolutePath: '/archive/notes.md', workspaceTarget: WORKTREE },
          ],
        ],
        { ...preview(text), value: has({ version: '1:5000' }) },
      ],
      [
        ...reads('a.png', 'a.png', '/root/a.png'),
        { ...preview({ kind: 'image' }), error: /Binary files/ },
      ],
    ]);
  });

  it('changes a file, and never over a newer version of it', async () => {
    const at = (relativePath: string): object => ({
      repoId: 'repo-1',
      relativePath,
    });
    const mutate = (change: object): readonly Sent[] => [
      roots,
      [C.fileTreeMutate, { ...WORKTREE, ...change }],
    ];
    const save = tell('file.save', {
      ...file,
      content: 'new body',
      expectedModifiedAtMs: 1_000,
    });
    const saved: readonly Sent[] = [
      roots,
      [
        C.fileSaveContent,
        {
          ...WORKTREE,
          absolutePath: '/root/a.ts',
          content: 'new body',
          expectedModifiedAtMs: 1_000,
        },
      ],
    ];
    const trashed = mutate({
      operation: 'delete',
      target: at('a.ts'),
      useTrash: true,
    });
    await each([
      [save, saved, { value: has({ version: '9:2000' }) }],
      [
        save,
        saved,
        {
          replies: {
            [C.fileSaveContent]: new Error(
              `Error invoking remote method '${C.fileSaveContent}': FileSaveConflictError: Changed on disk`,
            ),
          },
          error: FileSaveConflictError,
        },
      ],
      [
        tell('file.create', file),
        mutate({ operation: 'create-file', target: at('a.ts') }),
        {
          value: { fileRootLocalId: 'repo-1', path: 'a.ts', kind: 'create' },
        },
      ],
      [
        tell('file.mkdir', { ...file, relativePath: 'dir' }),
        mutate({ operation: 'create-directory', target: at('dir') }),
        { value: has({ kind: 'mkdir' }) },
      ],
      [
        tell('file.rename', { ...file, toRelativePath: 'b.ts' }),
        mutate({
          operation: 'move',
          source: at('a.ts'),
          target: at('b.ts'),
          conflict: 'error',
        }),
      ],
      [tell('file.delete', file), trashed],
      [
        tell('file.delete', file),
        trashed,
        {
          replies: { [C.fileTreeMutate]: wrapped(C.fileTreeMutate, 'Busy') },
          error: /^Busy$/,
        },
      ],
    ]);
  });

  it('finds files, links and changes', async () => {
    const link = ask('file.resolveLink', { ...WORKTREE, href: 'src/App.ts' });
    const resolved: Sent = [
      C.fileReferenceResolve,
      {
        ...WORKTREE,
        baseFilePath: '',
        href: 'src/App.ts',
        mode: 'transcript',
      },
    ];
    const target = { workspaceId: 'project-1', worktreeId: 'worktree-1' };
    const diff = { source: 'uncommitted', truncated: false };
    await each([
      [
        ask('file.roots', WORKTREE),
        [roots],
        {
          value: [
            has({
              fileRootLocalId: 'repo-1',
              label: 'Repo',
              absolutePath: '/root/',
            }),
          ],
        },
      ],
      once(
        ask('file.index', {
          ...WORKTREE,
          fileRootLocalId: 'repo-1',
          q: 'app',
          limit: 10,
        }),
        [C.fileIndexGet, { ...WORKTREE, purpose: 'file-explorer' }],
        {
          repos: [
            {
              repoId: 'repo-1',
              files: [
                { relativePath: 'src/App.ts' },
                { relativePath: 'README.md' },
              ],
            },
          ],
        },
        { value: has({ paths: ['src/App.ts'], truncated: false }) },
      ),
      once(
        link,
        resolved,
        {
          canonical: {
            kind: 'file',
            fileRootId: 'repo-1',
            relativePath: 'src/App.ts',
          },
        },
        { value: { fileRootLocalId: 'repo-1', relativePath: 'src/App.ts' } },
      ),
      once(link, resolved, null, { value: null }),
      once(
        ask('diff.read', { ...target, path: 'a.ts', repoId: 'repo-1' }),
        [C.activityFileDiff, has({ filePath: 'a.ts', repoId: 'repo-1' })],
        {
          ...diff,
          filePath: 'a.ts',
          oldValue: 'one\ntwo\n',
          newValue: 'one\nthree\n',
          binary: false,
        },
        {
          value: has({
            patch:
              '--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n one\n-two\n+three\n',
            files: [has({ status: 'modified', insertions: 1, deletions: 1 })],
          }),
        },
      ),
      once(
        ask('diff.read', { ...target, path: 'a.png' }),
        [C.activityFileDiff, has({ filePath: 'a.png' })],
        {
          ...diff,
          filePath: 'a.png',
          oldValue: '',
          newValue: '',
          binary: true,
        },
        {
          value: {
            workspaceLocalId: 'project-1',
            worktreeLocalId: 'worktree-1',
            filePath: 'a.png',
            binary: true,
            files: [{ filePath: 'a.png', status: 'modified' }],
          },
        },
      ),
    ]);
  });

  it('lists a folder the way the computer announces it', async () => {
    const asked = { ...WORKTREE, repoId: 'repo-1', relativeDir: 'src' };
    const channel: Sent = [C.fileTreeDirectory, asked];
    const act = ask('file.directory', asked);
    const listed = has({
      entries: [{ name: 'src', path: 'src', type: 'directory' }],
    });
    const calls: unknown[][] = [];
    const core = (listsIt: boolean, answer?: object): Ports => ({
      core: {
        lists: () => Promise.resolve(listsIt),
        call: (...args) => {
          calls.push(args);
          return Promise.resolve({
            ok: true,
            result: {
              entries: [
                {
                  ...DIRECTORY.entries[0],
                  isIgnored: false,
                  isIndexExcluded: false,
                  isSymlink: false,
                  hasChildren: true,
                },
              ],
            },
            ...opaque<object>(),
            ...answer,
          });
        },
      },
    });
    const refusal = {
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'stale_clock',
        message: 'It was set on an earlier session clock.',
        retry: { kind: 'never' },
      },
    };
    await each([
      [act, [channel], { value: listed }],
      [act, [channel], { ports: core(false), value: listed }],
      [act, [], { ports: core(true), value: listed }],
      [act, [], { ports: core(true, refusal), error: /earlier session clock/ }],
    ]);
    const scope = { workspaceId: 'project-1', worktreeId: 'worktree-1' };
    const call = [
      'worker.filesystem.directory.list',
      1,
      { scope, fileRootId: 'repo-1', relativePath: 'src' },
      { deadlineMs: 30_000 },
    ];
    expect(calls).toEqual([call, call]);
  });

  it('asks a files-only computer only for what it shares', async () => {
    const calls: unknown[][] = [];
    const ports = (lists = true): Ports => ({
      filesOnly: () => ({
        projects: [
          {
            id: 'project-1',
            name: 'Project',
            worktrees: [{ id: 'worktree-1', name: 'main' }],
          },
          { id: 'notes', name: 'Notes', worktrees: [] },
          { id: 'plans', name: 'Plans', kind: 'cowork', worktrees: [] },
          { id: 'service', name: 'Service', kind: 'code', worktrees: [] },
        ],
      }),
      core: {
        lists: () => Promise.resolve(lists),
        call: (...args) => {
          calls.push(args);
          return Promise.resolve({
            ok: true,
            result: {
              entries: [],
              roots: [{ fileRootId: 'repo-1', name: 'Repo', kind: 'git-repo' }],
            },
          });
        },
      },
    });
    const rootsOf = (projectId: string, worktreeId = projectId): Act =>
      ask('file.roots', { projectId, worktreeId });
    const shared = has({
      fileRootLocalId: 'repo-1',
      rootKind: 'git-repo',
      absolutePath: '',
    });
    const value = [shared];
    const error = /doesn't share/;
    await each([
      [rootsOf('project-1', 'worktree-1'), [], { ports: ports(), value }],
      [rootsOf('notes'), [], { ports: ports(), value }],
      [rootsOf('plans'), [], { ports: ports(), value }],
      [
        ask('file.directory', {
          projectId: 'plans',
          worktreeId: 'plans',
          repoId: 'repo-1',
          relativeDir: 'src',
        }),
        [],
        { ports: ports(), value: has({ entries: [] }) },
      ],
      [rootsOf('service'), [], { ports: ports(), error }],
      [rootsOf('project-1', 'worktree-9'), [], { ports: ports(), error }],
      [rootsOf('project-1', 'worktree-1'), [], { ports: ports(false), error }],
    ]);
    expect(
      calls.map(([method, version]): readonly unknown[] => [method, version]),
    ).toEqual([
      ['worker.filesystem.roots.list', 1],
      ['worker.filesystem.roots.list', 1],
      ['worker.filesystem.roots.list', 1],
      ['worker.filesystem.directory.list', 1],
    ]);
    expect(calls.map(([, , payload]) => payload)).toEqual([
      { scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' } },
      { scope: { workspaceId: 'notes' } },
      { scope: { workspaceId: 'plans' } },
      {
        scope: { workspaceId: 'plans' },
        fileRootId: 'repo-1',
        relativePath: 'src',
      },
    ]);
  });

  it('reads a file of a files-only computer as text, or says why not', async () => {
    const saved = {
      fileRootId: 'repo-1',
      relativePath: 'a.ts',
      name: 'a.ts',
      contentKind: 'text',
      encoding: 'utf8',
      content: 'one',
      sizeBytes: 3,
      returnedBytes: 3,
      truncated: false,
      modifiedAt: '2026-12-01T10:00:00.000Z',
      version: 'v-1',
    };
    const calls: unknown[][] = [];
    const ports = (reply: object, lists = true): Ports => ({
      filesOnly: () => ({
        projects: [
          {
            id: 'project-1',
            name: 'Project',
            worktrees: [{ id: 'worktree-1', name: 'main' }],
          },
        ],
      }),
      core: {
        lists: () => Promise.resolve(lists),
        call: (...args) => {
          calls.push(args);
          return Promise.resolve({ ok: true, result: saved, ...reply });
        },
      },
    });
    const { client, sent } = harness({}, ports({}));
    expect(await client.query('file.read', file)).toEqual({
      ...TARGET,
      fileRootLocalId: 'repo-1',
      path: 'a.ts',
      content: 'one',
      language: 'ts',
      size: 3,
      version: 'v-1',
      truncated: false,
      modifiedAt: saved.modifiedAt,
    });
    expect(calls.splice(0)).toEqual([
      [
        'worker.filesystem.file.read',
        1,
        {
          scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
          fileRootId: 'repo-1',
          relativePath: 'a.ts',
          maxBytes: 5 * 1024 * 1024,
        },
        { deadlineMs: 30_000 },
      ],
    ]);
    const secret = 'This file may hold a secret, so it is not shown here.';
    const refused = (kind: string, retry: string): object => ({
      ok: false,
      error: { kind, message: secret, retry: { kind: retry } },
    });
    const why = async (
      reply: object,
      { lists = true, worktreeId = 'worktree-1' } = {},
    ): Promise<unknown> => {
      const other = harness({}, ports(reply, lists));
      const error = await rejection(
        other.client.query('file.read', { ...file, worktreeId }),
      );
      expect(other.sent).toEqual([]);
      if (!(error instanceof Error)) throw new Error('Expected a refusal');
      return [error instanceof FileReadRefusedError, error.message];
    };
    expect(await why(refused('permission_denied', 'never'))).toEqual([
      true,
      secret,
    ]);
    expect(await why(refused('unavailable', 'same_request'))).toEqual([
      false,
      secret,
    ]);
    expect(
      await why({
        result: { ...saved, contentKind: 'image', encoding: 'base64' },
      }),
    ).toEqual([false, 'Binary files cannot be read.']);
    expect(calls.splice(0)).toHaveLength(3);
    const unshared = [true, expect.stringContaining("doesn't share")];
    expect(await why({}, { worktreeId: 'worktree-9' })).toEqual(unshared);
    expect(await why({}, { lists: false })).toEqual(unshared);
    expect(calls).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("keeps a cloud entry's files on their own port", async () => {
    const seen: string[] = [];
    const serve = (name: string) => (): Promise<never> => {
      seen.push(name);
      return Promise.resolve(opaque(name));
    };
    const { client, sent } = harness(
      {},
      {
        scopedFiles: (worktreeId) =>
          worktreeId === 'cloud'
            ? {
                'file.read': serve('read'),
                'file.resolveLink': serve('link'),
                'file.roots': serve('roots'),
                'file.save': serve('save'),
              }
            : undefined,
      },
    );
    const scope = { projectId: 'project-1', worktreeId: 'cloud' };
    const cloud = { ...file, ...scope };
    expect(await client.query('file.read', cloud)).toEqual({ opaque: 'read' });
    await client.query('file.resolveLink', { ...scope, href: 'a.ts' });
    await client.query('file.roots', scope);
    await client.command('file.save', { ...cloud, content: 'a' });
    expect(seen).toEqual(['read', 'link', 'roots', 'save']);
    expect(sent).toEqual([]);
    await client.query('file.roots', WORKTREE);
    expect(sent).toEqual([roots]);
  });
});

describe('reading a chat, a plan and what runs in a worktree', () => {
  const said = (id: string, extra: object = {}): object => ({
    id,
    role: id.startsWith('user') ? 'user' : 'assistant',
    timestamp: 1,
    blocks: [{ type: 'text', text: id }],
    ...extra,
  });
  const page = (messages: object[], extra: object = {}): Outcome => ({
    replies: {
      [C.chatGetTranscriptPage]: {
        messages,
        transcriptRevision: 7,
        ...extra,
      },
    },
  });

  it('pages back through a chat at the revision it started from', async () => {
    const history = (before: string | null, extra = {}): Act =>
      ask('chat.history', {
        scope: 'worktree',
        chatId: 'chat-1',
        ...TARGET,
        before,
        ...extra,
      });
    const cursor = 'ipc-transcript-v1:40:7';
    const older: Sent = [
      C.chatGetTranscriptPage,
      { ...CHAT, before: 40, transcriptRevision: 7 },
    ];
    const reply = said('assistant-1', { silent: true, silentInput: 'person' });
    await each([
      [
        history(null),
        [[C.chatGetTranscriptPage, CHAT]],
        {
          ...page([said('user-1'), said('assistant-1')], { before: 40 }),
          value: has({
            segment: 'historical',
            nextCursor: cursor,
            messages: [
              has({ messageId: 'user-1' }),
              has({ messageId: 'assistant-1' }),
            ],
          }),
        },
      ],
      [
        history(cursor),
        [older],
        { ...page([]), value: has({ nextCursor: null }) },
      ],
      once(history(cursor), older, new Error('Reload the chat.'), {
        error: /Reload the chat/,
      }),
      [
        history(null, {
          scope: 'standalone',
          chatId: 'chat-2',
          workspaceLocalId: undefined,
          worktreeLocalId: 'entry-1',
        }),
        [
          [
            C.chatGetTranscriptPage,
            {
              projectId: 'standalone-chat',
              worktreeId: 'entry-1',
              chatId: 'chat-2',
            },
          ],
        ],
        page([]),
      ],
    ]);
    const context = harness(
      page([
        said('user-1', { contextProjectId: 'p' }),
        reply,
        said('user-2', { userMessageSource: 'watcher' }),
        said('assistant-2', { silent: true, silentInput: 'background' }),
        said('assistant-3'),
      ]).replies,
    );
    const { messages } = await context.client.query('chat.history', {
      scope: 'app_advisor',
      chatId: 'chat-1',
      ...TARGET,
      before: null,
    });
    expect(context.sent).toEqual([[C.chatGetTranscriptPage, CHAT]]);
    expect(messages).toEqual([
      has({ messageId: 'user-1', contextProjectId: 'p' }),
      has({ messageId: 'assistant-1', silent: true, silentInput: 'person' }),
      has({ messageId: 'user-2' }),
      has({
        messageId: 'assistant-2',
        silent: true,
        silentInput: 'background',
      }),
      has({ messageId: 'assistant-3' }),
    ]);
    for (const message of [messages[2], messages[4]]) {
      expect(message).not.toHaveProperty('silent');
      expect(message).not.toHaveProperty('silentInput');
    }
  });

  it('reads one range of a visual, and no more than was asked', async () => {
    const read = {
      ...CHAT,
      messageId: 'message-1',
      toolUseId: 'tool-1',
      reference: {
        version: 1,
        visualId: 'vis_00000000-0000-4000-8000-000000000000',
        artifactId: `sha256-v1-${HEX}`,
        byteLength: 4,
        sha256: HEX,
        mediaType: 'text/html',
        title: 'Visual',
        maxHeight: 400,
      },
      offset: 0,
      limit: 4,
      archivedContainerId: 'worktree-1',
    } as const;
    const range = {
      data: 'PHA+',
      offset: 0,
      length: 3,
      byteLength: 4,
      sha256: HEX,
    };
    const replies = { [C.chatReadVisual]: range };
    await each([
      once(
        ask('chat.readVisual', read),
        [C.chatReadVisual, read],
        { data: 'PHA+' },
        { error: RemoteIpcMalformedReplyError },
      ),
      [
        ask('chat.readVisual', read),
        [[C.chatReadVisual, read]],
        { replies, value: range },
      ],
      [
        ask('chat.readVisual', { ...read, limit: 2 }),
        [[C.chatReadVisual, { ...read, limit: 2 }]],
        { replies, error: RemoteIpcMalformedReplyError },
      ],
    ]);
  });

  it('reads a plan at its latest or a named revision', async () => {
    const plan = { ...WORKTREE, planId: 'plan-1' };
    const sent: readonly Sent[] = [[C.trackedPlansGet, plan]];
    await each([
      [
        ask('plan.get', plan),
        sent,
        { value: has({ content: 'v2 body', revisionNumber: 2 }) },
      ],
      [
        ask('plan.get', { ...plan, revisionNumber: 1 }),
        sent,
        { value: has({ content: 'v1 body', reviewStatus: 'approved' }) },
      ],
      [
        ask('plan.get', plan),
        sent,
        { replies: { [C.trackedPlansGet]: null }, error: /Plan not found/ },
      ],
    ]);
  });

  it("reads and changes a worktree's runs, logs and hooks", async () => {
    const run = { localId: 'run-1' };
    const entities = [
      { entityType: 'hook_run', localId: 'run-1', payload: { status: 'ok' } },
    ];
    const hook = { ...WORKTREE, hookKey: 'lint' };
    const paused = { ok: true, pausedHookKeys: ['lint'] };
    const pause = (
      name: 'hook.pause' | 'hook.resume',
      which: { hookKey: string } | { all: true },
    ): Row =>
      once(
        tell(name, { payload: { ...WORKTREE, ...which } }),
        [C.hookChangePause, { ...WORKTREE, kind: name.slice(5), ...which }],
        paused,
        { value: accepted({ pausedHookKeys: ['lint'] }) },
      );
    const execution = (value: unknown, reply: unknown): Row =>
      once(
        ask('pipeline.execution', {
          payload: { executionId: 'run-1' },
          target: TARGET,
        }),
        [
          C.pipelinesGetWorktreeExecution,
          { ...WORKTREE, executionId: 'run-1' },
        ],
        reply,
        { value },
      );
    await each([
      once(
        ask('worktree.activity', WORKTREE),
        [C.worktreeActivityEntities, WORKTREE],
        { entities },
        { value: has({ entities }) },
      ),
      once(
        ask('terminal.list', WORKTREE),
        [C.terminalList],
        [
          { id: 't1', ...WORKTREE },
          { id: 't2', projectId: 'project-1', worktreeId: 'other' },
        ],
        { value: [has({ id: 't1' })] },
      ),
      once(
        ask('pipeline.executions', { payload: { ...WORKTREE, limit: 1 } }),
        [C.pipelinesListWorktreeExecutions, WORKTREE],
        {
          runs: [run, { localId: 'run-2' }],
        },
        { value: accepted({ runs: [run], truncated: true }) },
      ),
      [
        ask('pipeline.executions', { payload: {} }),
        [],
        { value: refused(/worktree/) },
      ],
      execution(accepted(run), run),
      execution(refused(/no longer available/), null),
      once(
        ask('pipeline.get', {
          payload: { pipelineId: 'pipeline-1', ...WORKTREE },
        }),
        [C.pipelinesGetForWorktree, { pipelineId: 'pipeline-1', ...WORKTREE }],
        { definition: run },
        { value: accepted({ definition: run }) },
      ),
      once(
        ask('workEntries.archived', {
          payload: { projectLocalId: 'cowork', offset: 0 },
        }),
        [C.workEntriesListArchived, { projectLocalId: 'cowork', offset: 0 }],
        {
          items: [
            {
              id: 'entry-1',
              title: 'Old task',
              state: 'archived',
              archivedAt: NOW,
            },
          ],
          nextOffset: null,
        },
        { value: accepted({ items: [has({ id: 'entry-1' })] }) },
      ),
      once(
        tell('script.requestLog', {
          payload: { scriptKey: 'project:dev' },
          target: TARGET,
        }),
        [C.scriptReadRunLog, { ...WORKTREE, scriptKey: 'project:dev' }],
        { lines: ['ready'] },
        { value: accepted({ lines: ['ready'] }) },
      ),
      [
        tell('script.requestLog', { payload: { scriptKey: 'project:dev' } }),
        [],
        { value: refused(/Open this worktree again/) },
      ],
      pause('hook.pause', { hookKey: 'lint' }),
      pause('hook.resume', { all: true }),
      once(
        tell('hook.pause', { payload: hook }),
        [C.hookChangePause, { ...hook, kind: 'pause' }],
        {
          ok: false,
          code: 'not_found',
          error: 'Hook lint was not found.',
        },
        { value: refused(/not found/) },
      ),
      [
        tell('hook.resume', { payload: { ...hook, all: true } }),
        [],
        { value: refused(/exactly one/) },
      ],
    ]);
  });

  it('starts a pipeline from the file the computer has', async () => {
    const run = { ...WORKTREE, pipelineId: 'pipeline-1' };
    const pipelineFilePath = '/wt/.canopy/p.yml';
    const start = (extra: object = {}): readonly Sent[] => [
      [C.worktreeGetPath, WORKTREE],
      [C.pipelinesDiscoverProject, '/wt'],
      [
        C.pipelinesGet,
        { id: 'pipeline-1', cwd: '/wt', filePath: pipelineFilePath },
      ],
      [
        C.pipelinesExecute,
        'name: p',
        has({
          cwd: '/wt',
          pipelineFilePath,
          repoPath: '/wt',
          ...run,
          ...extra,
        }),
      ],
    ];
    const resume = tell('pipeline.resume', {
      payload: { executionId: 'run-1', pauseResponses: [opaque('answer')] },
    });
    const resumed: Sent = [
      C.pipelinesResume,
      'run-1',
      { pauseResponses: [{ opaque: 'answer' }] },
    ];
    const curated = { key: 'review', expectedContentHash: HEX };
    await each([
      [
        tell('pipeline.run', {
          ...run,
          inputs: { a: '1' },
          modelConfig: { speed: 'fast' },
          eventName: 'task_ready',
          eventData: { task_ready: { task_text: 'Fix it' } },
        }),
        start({
          inputs: { a: '1' },
          modelConfig: { speed: 'fast', fastMode: true },
          eventName: 'task_ready',
          eventData: { task_ready: { task_text: 'Fix it' } },
        }),
      ],
      [
        tell('pipeline.run', run),
        start(),
        {
          replies: { [C.pipelinesExecute]: { success: false, error: 'Busy' } },
          error: /^Busy$/,
        },
      ],
      once(resume, resumed, { success: true }, { value: accepted() }),
      once(
        resume,
        resumed,
        { success: false, error: 'Not paused.' },
        { value: refused(/Not paused/) },
      ),
      once(
        tell('pipeline.installCurated', { payload: curated }),
        [C.pipelinesCuratedImport, curated],
        {
          success: true,
          data: { id: 'pipeline-9' },
        },
        { value: accepted({ pipelineId: 'pipeline-9' }) },
      ),
    ]);
  });
});

describe('projects and worktrees', () => {
  const lacks = (key: keyof CanopyCapabilities): Ports => ({
    capabilities: { ...CAPABILITIES, [key]: undefined },
  });
  const load: Sent = [C.projectsLoad];
  const single = { workspaceId: 'single', worktreeId: 'wt-a' };
  const older = {
    [C.projectsLoad]: {
      items: [
        {
          id: 'single',
          type: 'single-repo',
          repoPath: '/repos/single',
          worktrees: [{ id: 'wt-a', createdAt: NOW }, { id: 'wt-b' }],
        },
        {
          id: 'multi',
          type: 'multi-repo',
          worktrees: [{ id: 'wt-a' }, { id: 'wt-b' }],
        },
      ],
    },
  };

  it('creates a project from a repository', async () => {
    const remoteUrl = 'https://example.com/r.git';
    const create = tell('workspace.create', {
      kind: 'remote-clone',
      remoteUrl,
    });
    const completed = { status: 'completed', workspaceId: 'new' };
    for (const [scan, value] of [
      ['op-1', { ...completed, scriptActionsOperationId: 'op-1' }],
      ['', completed],
    ] as const)
      await runs(
        create,
        [
          [C.repoDefaultCloneDir],
          [C.workspaceAddFromRemote, { remoteUrl, destinationDir: '/clones' }],
          refresh,
        ],
        {
          replies: {
            [C.repoDefaultCloneDir]: '/clones',
            [C.workspaceAddFromRemote]: {
              id: 'new',
              scriptActionsOperationId: scan,
            },
          },
          value,
        },
      );
  });

  it('sets up a shared project of several repositories', async () => {
    const context = harness();
    const shared = context.client.sharedMultiRepo;
    if (!shared) throw new Error('The client has no shared projects.');
    const malformed = await Promise.allSettled([
      shared.prepare(opaque()),
      shared.create(opaque()),
      shared.resume?.('key'),
      shared.getCreation('key'),
      shared.listCreations(),
    ]);
    for (const { status } of malformed) expect(status).toBe('rejected');
    await shared.catalog(UUID);
    await shared.cancelSetup(UUID, 'project-1');
    expect(context.sent).toEqual([
      [C.orgProjectsSharedMultiRepoPrepare, opaque()],
      [C.orgProjectsSharedMultiRepoCreate, opaque()],
      [C.orgProjectsSharedMultiRepoCreate, { creationKey: 'key' }],
      [C.orgProjectsSharedMultiRepoGetCreation, { creationKey: 'key' }],
      [C.orgProjectsSharedMultiRepoListCreations, { limit: 50 }],
      [
        C.orgProjectsRefresh,
        { context: { kind: 'organization', organizationId: UUID } },
      ],
      [C.orgProjectsSetupCancel, { projectId: 'project-1' }],
    ]);
    allowed(REMOTE_MEMBER_CHANNELS.sharedMultiRepo, context);
  });

  it('changes and deletes a project of either kind', async () => {
    const discardPendingRecovery = [{ operationId: UUID, confirmation: HEX }];
    const remove = (workspaceId: string, extra: object = {}): Act =>
      tell('workspace.delete', { workspaceId, ...extra });
    const rename = { workspaceId: 'single', name: 'Renamed' };
    const retain = { workspaceId: 'single', archiveRetentionDays: 14 };
    await each([
      [
        tell('workspace.update', rename),
        [[C.workspaceUpdateMetadata, rename], refresh],
      ],
      [
        tell('workspace.setArchiveRetention', retain),
        [[C.workspaceSetArchiveRetention, retain], refresh],
      ],
      [
        remove('single', { discardPendingRecovery }),
        [
          load,
          [C.projectDelete, { projectId: 'single', discardPendingRecovery }],
          refresh,
        ],
      ],
      [
        remove('multi', { supersedeInterruptedDeletion: 'op-1' }),
        [
          load,
          [
            C.workspaceDelete,
            { workspaceId: 'multi', supersedeInterruptedDeletion: 'op-1' },
          ],
          refresh,
        ],
      ],
      [remove('missing'), [load], { error: /Project missing not found/ }],
      [
        remove('single', { discardPendingRecovery }),
        [],
        {
          ports: lacks('worktreeRecoveryResolution'),
          error: /can't discard pending archive recovery/,
        },
      ],
      [
        tell('workspace.delete.discard.describe', { workspaceId: 'multi' }),
        [[C.workspaceDeleteDiscardDescribe, { workspaceId: 'multi' }]],
      ],
      [
        tell('activity.setSectionOrder', {
          workspaceLocalId: 'single',
          order: ['plans', 'unknown', 'summary'],
        }),
        [
          load,
          [
            C.projectsSave,
            [
              {
                ...PROJECTS.items[0],
                activitySectionOrder: ['plans', 'summary'],
              },
              PROJECTS.items[1],
              PROJECTS.items[2],
            ],
          ],
        ],
      ],
    ]);
  });

  it('creates a worktree and leaves its name to the host', async () => {
    const args = { workspaceId: 'single', baseBranch: 'local:feature' };
    const created = (names: object = {}): readonly Sent[] => [
      load,
      [
        C.worktreeCreate,
        {
          projectId: 'single',
          baseBranch: 'local:feature',
          ...names,
        },
      ],
      refresh,
    ];
    const value = {
      status: 'completed',
      worktreeId: 'wt-new',
      branchName: 'branch-new',
    };
    await each([
      ...[{}, older].map((replies): Row => [
        tell('worktree.create', args),
        created(),
        { replies, value },
      ]),
      [
        tell('worktree.create', { ...args, existingWorktreeIds: ['pending'] }),
        created({ existingWorktreeIds: ['pending'] }),
      ],
      [
        tell('worktree.create', { workspaceId: 'cowork' }),
        [load],
        { error: /cowork project/ },
      ],
    ]);
    const forks: unknown[] = [];
    for (const failure of [undefined, new Error('fork failed')])
      await runs(
        tell('worktree.create', {
          workspaceId: 'multi',
          baseWorktreeId: 'wt-a',
          forkOpenTabs: true,
        }),
        [
          load,
          [
            C.workspaceCreateWorktree,
            {
              workspaceId: 'multi',
              baseWorktreeId: 'wt-a',
            },
          ],
          refresh,
        ],
        {
          value,
          ports: {
            forkWorktreeState: (request) => {
              forks.push(request);
              return failure ? Promise.reject(failure) : Promise.resolve();
            },
          },
        },
      );
    expect(forks[0]).toEqual({
      projectId: 'multi',
      sourceWorktreeId: 'wt-a',
      destinationWorktreeId: 'wt-new',
    });
  });

  it('archives exactly the worktree that was picked', async () => {
    const recovery = { intent: 'archive', expectedCreatedAt: NOW } as const;
    const archived: readonly Sent[] = [
      load,
      [
        C.worktreeArchive,
        {
          projectId: 'single',
          worktreeId: 'wt-a',
          repoPath: '/repos/single',
          expectedCreatedAt: NOW,
        },
      ],
    ];
    const recovering = tell('worktree.archive', { ...single, recovery });
    const inWorkspace = (
      worktreeId: string,
      extra: object,
    ): readonly Sent[] => [
      load,
      [
        C.workspaceArchiveWorktree,
        has({
          workspaceId: 'multi',
          worktreeId,
          ...extra,
        }),
      ],
      refresh,
    ];
    const reviewed = {
      deleteBranch: false,
      expectedBranchName: 'confirmed-branch',
      deleteWithoutRetentionIfMissing: true,
    };
    const warnings = ['cleanup warning'];
    await each([
      ...[{}, older].map((replies): Row => [
        tell('worktree.archive', single),
        [...archived, refresh],
        { replies },
      ]),
      [
        tell('worktree.archive', { ...single, worktreeId: 'otter' }),
        [load],
        { error: /Worktree to archive was not found/ },
      ],
      [
        tell('worktree.archive', { workspaceId: 'multi', worktreeId: 'wt-b' }),
        inWorkspace('wt-b', {}),
      ],
      [
        tell('worktree.archive', {
          workspaceId: 'multi',
          worktreeId: 'removed',
          mode: 'delete',
          recovery: { intent: 'delete', expectedCreatedAt: NOW },
          ...reviewed,
        }),
        inWorkspace('removed', {
          expectedCreatedAt: NOW,
          lockAfterArchive: false,
          typedRefusal: true,
          ...reviewed,
        }),
        {
          replies: {
            [C.workspaceArchiveWorktree]: { success: true, warnings },
          },
          value: { status: 'completed', warnings },
        },
      ],
      ...(
        [
          [undefined, 'unconfirmed'],
          [new Error('Error invoking remote method'), 'transport-failed'],
        ] as const
      ).map(([reply, status]): Row => [
        recovering,
        [load, [C.worktreeArchive, has({ worktreeId: 'wt-a' })]],
        { replies: { [C.worktreeArchive]: reply }, value: { status } },
      ]),
      [
        tell('worktree.update', { ...single, label: 'Label', hidden: true }),
        [
          [
            C.worktreeSetLabel,
            { projectId: 'single', worktreeId: 'wt-a', label: 'Label' },
          ],
          [
            C.worktreeSetHidden,
            { projectId: 'single', worktreeId: 'wt-a', hidden: true },
          ],
          refresh,
        ],
      ],
      [tell('worktree.update', single), []],
    ]);
  });

  it('discards and recovers exactly what was reviewed', async () => {
    const recovery = { intent: 'delete', expectedCreatedAt: null } as const;
    const target = { projectId: 'single', worktreeId: 'wt-a' };
    const describeIt = (extra: object): Act =>
      tell('worktree.discard.describe', { ...single, ...extra });
    const record = { workspaceId: 'single', operationId: UUID, revision: HEX };
    const act = (name: 'finish' | 'setAside'): Act =>
      tell(`worktree.recovery.${name}`, record);
    const answered = (status: string, extra: object = {}): object => ({
      status,
      operationId: UUID,
      ...extra,
    });
    const moved = {
      check: 'unconfirmed',
      moved: {
        originalName: 'record.json',
        quarantinedName: 'set-aside.json',
        journalLocationLabel: '<data>/journal',
        quarantineLocationLabel: '<data>/quarantined',
      },
    };
    const aside = {
      check: 'unconfirmed',
      reservation: {
        quarantinedName: 'set-aside.json',
        quarantineLocationLabel: '<data>/quarantined',
      },
    };
    const settled: readonly (readonly [Act, string, object, object?])[] = [
      ...(['keep-worktree', 'release', 'delete-hold'] as const).map(
        (action): readonly [Act, string, object, object] => [
          tell('worktree.recovery.resolve', { ...record, action }),
          C.worktreeRecoveryResolve,
          answered('refused', { check: 'resolution-not-admitted' }),
          { action },
        ],
      ),
      [
        act('finish'),
        C.worktreeRecoveryFinish,
        answered('cleanup-pending', {
          cleanupRequired: true,
          gitCleanupPending: false,
        }),
      ],
      [
        act('setAside'),
        C.worktreeRecoverySetAside,
        answered('interrupted', aside),
      ],
      [
        act('setAside'),
        C.worktreeRecoverySetAside,
        answered('interrupted', moved),
      ],
    ];
    for (const [asked, channel, reply, extra] of settled)
      await runs(asked, [[channel, { ...record, ...extra }]], {
        replies: { [channel]: reply },
        value: has(reply),
      });
    const list = tell('worktree.recovery.list', { workspaceId: 'single' });
    const listed: Sent = [C.worktreeRecoveryList, { workspaceId: 'single' }];
    const confirmation = opaque<never>('confirmation');
    await each([
      [
        describeIt({ recovery }),
        [[C.worktreeDiscardDescribe, { ...target, recovery }]],
      ],
      [
        describeIt({ retainedArchives: true }),
        [[C.worktreeDiscardDescribe, { ...target, retainedArchives: true }]],
      ],
      [
        tell('worktree.discard', { ...single, confirmation }),
        [[C.worktreeDiscard, { ...target, confirmation }]],
      ],
      once(
        list,
        listed,
        { entries: [], check: 'ok' },
        {
          ports: lacks('worktreeRecoveryResolution'),
          value: { entries: [], check: 'ok' },
        },
      ),
      [
        list,
        [],
        {
          ports: lacks('worktreeRecoveryReads'),
          error: UnsupportedOperationError,
        },
      ],
      ...[
        unavailable(C.worktreeRecoveryList),
        wrapped(
          C.worktreeRecoveryList,
          channelUnavailableMessage(C.worktreeRecoveryList),
        ),
      ].map((reply): Row =>
        once(list, listed, reply, { error: UnsupportedOperationError }),
      ),
      once(list, listed, new Error('Not this desktop.'), {
        error: /^Not this desktop\.$/,
      }),
      ...(
        ['worktreeRecoverySetAside', 'worktreeRecoveryResolution'] as const
      ).map((key): Row => [
        act('setAside'),
        [],
        { ports: lacks(key), error: /Archive recovery is unavailable/ },
      ]),
    ]);
    const context = harness({}, lacks('worktreeRecovery'));
    await describeIt({ recovery }).run(context.client);
    expect(context.sent).toStrictEqual([[C.worktreeDiscardDescribe, target]]);
  });

  it('commits, pushes and pulls the repositories that were picked', async () => {
    const pull = { workspaceLocalId: 'single', worktreeLocalId: 'wt-a' };
    const target = { projectId: 'single', worktreeId: 'wt-a' };
    const commit = tell('pr.action', {
      ...pull,
      action: 'commit_and_push',
      commitMessage: 'msg',
      repoIds: ['repo-2'],
    });
    const committed: readonly Sent[] = [
      [C.worktreeListRepoEntries, target],
      [
        C.githubCommitAndPush,
        {
          ...target,
          messages: [{ repoId: 'repo-2', repoName: 'Two', message: 'msg' }],
          repoIds: ['repo-2'],
        },
      ],
    ];
    const failed = [{ repoName: 'Two', error: 'denied' }];
    const agent = [{ repoName: 'Two', kind: 'rebase_conflict' }];
    const result = (
      failedRepos: object[],
      agentResolutionRepos: object[],
    ): object => ({
      repos: [],
      skippedRepos: [],
      failedRepos,
      agentResolutionRepos,
    });
    const error = /did not complete for all repos: failed repos — Two: denied/;
    const pending = / — Two: denied \| repos pending agent .+ — Two \(rebase/;
    const pulls = tell('pr.action', { ...pull, action: 'pull' });
    await each([
      [
        commit,
        committed,
        { replies: { [C.githubCommitAndPush]: result([], []) } },
      ],
      [
        commit,
        committed,
        {
          replies: { [C.githubCommitAndPush]: result(failed, agent) },
          error: pending,
        },
      ],
      [
        tell('pr.action', { ...pull, action: 'push' }),
        [[C.githubPushOnly, target]],
      ],
      once(pulls, [C.githubPull, target], result([], agent)),
      once(pulls, [C.githubPull, target], result(failed, []), { error }),
    ]);
  });
});

describe('plugins, clones, secrets and preferences', () => {
  const target = {
    kind: 'plugin',
    marketplaceId: 'acme',
    pluginName: 'lint',
  } as const;
  const names = { marketplaceId: 'acme', pluginName: 'lint' };

  it('changes plugins only as the person saw them', async () => {
    const seen = {
      target,
      context: { kind: 'organization', organizationId: UUID },
      expectedWorkspaceRevision: 12,
      expectedAccountEpoch: 7,
    } as const;
    const snapshot = {
      items: [
        {
          target,
          status: 'active',
          removable: true,
          uninstallTarget: target,
          notices: [],
        },
      ],
    };
    const changed = { success: true, snapshot, removed: [target], errors: [] };
    const plugin = {
      name: 'lint',
      marketplaceId: 'acme',
      version: '1.0.0',
      providerSupport: { claude: 'native', codex: 'none' },
    };
    const builtIn = { ...names, providers: ['claude', 'codex'] } as const;
    const curated = { name: 'lint', marketplaceId: 'acme', curated: true };
    const outcomes = (claude: object): object => ({
      plugin: curated,
      providerOutcomes: {
        claude,
        codex: { installed: false, error: 'Codex is unavailable.' },
      },
    });
    const missing = { installed: false, error: 'Claude is unavailable.' };
    const { context } = seen;
    const rows: readonly (readonly [Act, Sent, unknown, Outcome])[] = [
      [
        ask('installedItems.listStatus', {}),
        [C.installedItemsListStatus],
        snapshot,
        { value: snapshot },
      ],
      [
        ask('installedItems.listStatus', { context }),
        [C.installedItemsListStatus, { context }],
        snapshot,
        { value: snapshot },
      ],
      [
        tell('installedItems.setStatus', { ...seen, status: 'disabled' }),
        [C.installedItemsSetStatus, { ...seen, status: 'disabled' }],
        { ...changed, requestedStatus: 'disabled' },
        { value: { ...changed, requestedStatus: 'disabled' } },
      ],
      [
        tell('installedItems.uninstall', seen),
        [C.installedItemsUninstall, seen],
        changed,
        { value: changed },
      ],
      [
        tell('installedItems.uninstall', { target }),
        [C.installedItemsUninstall, { target }],
        wrapped(C.installedItemsUninstall, 'It was not found.'),
        { error: /^It was not found\.$/ },
      ],
      [
        tell('plugins.install', names),
        [C.pluginsInstallPlugin, 'acme', 'lint', ''],
        { success: true, data: plugin },
        { value: plugin },
      ],
      [
        tell('plugins.install', names),
        [C.pluginsInstallPlugin, 'acme', 'lint', ''],
        { success: false, error: 'Wrong source.' },
        { error: /^Wrong source\.$/ },
      ],
      [
        tell('plugins.installBuiltIn', builtIn),
        [C.pluginsInstallBuiltInPlugin, builtIn],
        { success: true, data: outcomes({ installed: true }) },
        { value: outcomes({ installed: true }) },
      ],
      [
        tell('plugins.installBuiltIn', builtIn),
        [C.pluginsInstallBuiltInPlugin, builtIn],
        { success: false, error: 'It failed.', data: outcomes(missing) },
        { error: /^Claude is unavailable\.$/ },
      ],
    ];
    for (const [act, sent, reply, outcome] of rows)
      await runs(act, [sent], { replies: { [sent[0]]: reply }, ...outcome });
  });

  const clone = {
    id: 'job-1',
    repoName: 'canopy',
    workspaceName: 'canopy',
    status: 'running',
    error: null,
    background: true,
    cancellable: true,
  };
  const hostClone = {
    ...clone,
    remoteUrl: 'https://token@example.com/r.git',
    destinationPath: '/Users/someone/code/canopy',
    phase: 'receiving',
    phasePercent: 40,
    percent: 30,
    processedCount: 4,
    totalCount: 10,
    received: '1.00 MiB',
    throughput: '1.00 MiB/s',
    startedAt: 1,
    workspaceId: null,
  };

  it("never shows a clone's address or its folder", async () => {
    await runs(ask('cloneJobs.list', {}), [[C.cloneJobsList]], {
      replies: {
        [C.cloneJobsList]: [
          { ...hostClone, status: 'paused' },
          { ...hostClone, background: 'yes' },
          'not a job',
          hostClone,
        ],
      },
      value: [clone],
    });
    const context = harness();
    const { client, push } = context;
    const events: unknown[] = [];
    client.subscribe('cloneJobs.changed', (event) => events.push(event));
    for (const jobs of [[hostClone], { jobs: [] }, []])
      push(C.cloneJobsChanged, jobs);
    expect(events).toEqual([
      { jobs: [clone], occurredAt: NOW },
      { jobs: [], occurredAt: NOW },
    ]);
    allowed(REMOTE_EVENT_CHANNELS['cloneJobs.changed'], context);
  });

  it('gives secret values to the session, never to a channel', async () => {
    const answers: unknown[] = [];
    const { client, sent } = harness(
      {},
      {
        settleSecretRequest: (answer) => {
          answers.push(answer);
          return Promise.resolve({ accepted: true });
        },
      },
    );
    const provided = {
      action: 'provide' as const,
      requestId: UUID,
      values: { API_TOKEN: 'canary-value' },
      useHeld: ['DATABASE_URL'],
    };
    const declined = { action: 'decline', requestId: UUID } as const;
    for (const answer of [provided, declined])
      expect(
        await client.command('chat.secretRequest.settle', {
          workspaceLocalId: 'project-1',
          ...answer,
        }),
      ).toEqual({ accepted: true });
    expect(answers).toEqual([provided, declined]);
    expect(sent).toEqual([]);
  });

  it('reads tips and suggestions from the narrowest place it can', async () => {
    for (const [name, channel, value, older, missing] of [
      [
        'onboardingTips.get',
        C.preferencesLoadOnboardingTips,
        { dismissed: { 'worktree-chat': NOW } },
        { onboardingTipsDismissed: {} },
        /does not store onboarding tip dismissals/,
      ],
      [
        'suggestions.get',
        C.preferencesLoadSuggestions,
        { enabled: false, dismissed: { 'plan-mode-hint': NOW } },
        { suggestions: { enabled: true, dismissed: {} } },
        /does not store suggestion preferences/,
      ],
    ] as const) {
      const act = ask(name, {});
      const all: Sent = [C.preferencesLoad, undefined];
      const refusal = wrapped(channel, channelUnavailableMessage(channel));
      const fallback = (preferences: object, outcome: Outcome): Row => [
        act,
        [[channel], all],
        {
          replies: { [channel]: refusal, [C.preferencesLoad]: preferences },
          ...outcome,
        },
      ];
      const fails = (reply: unknown, outcome: Outcome): Row =>
        once(act, [channel], reply, { ...outcome });
      const narrow: CanopyCapabilities = {
        ...CAPABILITIES,
        settingsScope: 'api-keys-only',
      };
      await each([
        fails(value, { value }),
        fallback(older, { value: has({ dismissed: {} }) }),
        fallback({}, { error: missing }),
        fallback({ __error: 'broken' }, { error: /could not be loaded/ }),
        fails(refusal, {
          ports: { capabilities: narrow },
          error: /not available while controlling/,
        }),
        fails(new Error(channelUnavailableMessage(C.preferencesLoad)), {
          error: /not available while controlling/,
        }),
        fails(new Error('They could not be loaded.'), {
          error: /could not be loaded/,
        }),
        fails(
          { dismissed: 'x', enabled: 'x' },
          {
            error: RemoteIpcMalformedReplyError,
          },
        ),
      ]);
    }
  });
});

describe('what the computer announces', () => {
  type Push = readonly [string, unknown];
  function hears<K extends DomainEventName>(
    name: K,
    pushes: readonly Push[],
    expected: readonly unknown[],
    filter?: Parameters<Client['subscribe']>[2],
    ports: Ports = {},
  ): Harness {
    const context = harness({}, ports);
    const events: DomainEventMap[K][] = [];
    const stop = context.client.subscribe(
      name,
      (event) => events.push(event),
      filter,
    );
    const deliver = (): void =>
      pushes.forEach(([channel, payload]) => context.push(channel, payload));
    deliver();
    expect(events).toEqual(expected);
    allowed(REMOTE_EVENT_CHANNELS[name], context);
    const sent = context.sent.length;
    stop();
    expect(context.listening()).toEqual([]);
    deliver();
    expect(events).toHaveLength(expected.length);
    expect(context.sent).toHaveLength(sent);
    return context;
  }
  const event = (data: object, chatId = 'chat-1', extra = {}): Push => [
    C.chatEvent,
    { ...WORKTREE, chatId, data, ...extra },
  ];
  const says = (text: string): object => ({
    type: 'assistant',
    message: { id: 'msg-1', content: [{ type: 'text', text }] },
  });
  const chat = { chatLocalId: 'chat-1' };
  const occurredAt = NOW;

  it('announces a change only to the screen that shows it', () => {
    const elsewhere = { projectId: 'project-1', worktreeId: 'other' };
    const frame = {
      ...WORKTREE,
      terminalId: 't1',
      seq: 1,
      data: new Uint8Array([104, 105]),
    };
    const run = { project_id: 'project-1', worktree_id: 'worktree-1' };
    const reasons = (...names: string[]): unknown[] =>
      names.map((reason) => has({ reason }));
    hears(
      'worktree.activityChanged',
      [
        [C.pipelinesExecutionEvent, { executionId: 'run-1', state: run }],
        [C.trackedPlansUpdated, { ...WORKTREE, planId: 'p', change: 'remove' }],
        [C.hookStarted, { ...WORKTREE, hook: {} }],
        [C.hookComplete, { ...WORKTREE, hook: {}, result: {} }],
        [C.scriptStarted, { ...WORKTREE, script: {} }],
        [C.scriptComplete, { ...WORKTREE, script: {}, result: {} }],
        [C.worktreeSummaryUpdated, { ...WORKTREE, summary: {} }],
        [C.worktreeSummaryGenerating, { ...WORKTREE, generating: true }],
        [C.hookStarted, elsewhere],
        [
          C.pipelinesExecutionEvent,
          { executionId: 'run-2', state: { ...run, worktree_id: 'other' } },
        ],
        [C.pipelinesExecutionEvent, { executionId: 'run-3' }],
      ],
      [
        ...reasons('pipelines', 'plans', 'hooks', 'hooks', 'scripts'),
        ...reasons('scripts', 'summary', 'summary', 'pipelines'),
      ],
      WORKTREE,
    );
    hears(
      'terminal.output',
      [
        [C.terminalOutput, frame],
        [C.terminalOutput, { ...frame, data: 'text' }],
        [C.terminalOutput, { ...frame, ...elsewhere }],
      ],
      [frame],
      WORKTREE,
    );
    hears(
      'delegation.lifetimeChanged',
      [
        [C.managedDelegationLifetimeChanged, WORKTREE],
        [C.managedDelegationLifetimeChanged, elsewhere],
      ],
      [{ ...WORKTREE, occurredAt }],
      WORKTREE,
    );
    hears(
      'chat.message',
      [
        event(says('Hello')),
        event(says('Hidden'), 'chat-2'),
        event({
          type: 'codex',
          event: {
            type: 'item.updated',
            item: {
              id: 'item-1',
              type: 'command_execution',
              command: 'pnpm test',
              aggregated_output: 'a paired host withholds this',
              status: 'in_progress',
            },
          },
        }),
        [C.chatEvent, { malformed: true }],
      ],
      [
        has({
          scope: 'worktree',
          workspaceLocalId: 'project-1',
          chatId: 'chat-1',
          message: has({ text: 'Hello' }),
        }),
      ],
      chat,
    );
    hears(
      'chat.message',
      [event(says('Cowork'), 'chat-3', { projectId: 'cowork' })],
      [has({ scope: 'standalone', workspaceLocalId: 'cowork' })],
      undefined,
      { isCoworkChatTarget: (projectId) => projectId === 'cowork' },
    );
  });

  it('shows a gateway failure or a retry only on solid evidence', () => {
    const failure = {
      type: 'canopy_gateway_turn_failed',
      turnUserMessageId: 'user-1',
      gatewayOrganizationId: 'org-1',
      gatewayName: 'Bob',
      stage: 'before-dispatch',
      nothingSent: true,
      status: 400,
    };
    const shown = without(failure, 'type');
    const context = [
      event({ ...failure, apiKey: 'must not be shown' }),
      event({ ...failure, stage: 'gateway-response', status: 500 }),
      event({
        ...without(failure, 'status'),
        stage: 'gateway-response',
        nothingSent: false,
      }),
      event({ ...failure, stage: 'unknown', nothingSent: false }),
      event({ ...failure, parent_tool_use_id: 'tool-1' }),
      event({ ...failure, canopy_turn_user_message_id: 'another-turn' }),
      event(failure, 'chat-2'),
    ];
    hears(
      'chat.gatewayTurnFailed',
      context,
      [{ ...CHAT, ...shown, occurredAt, eventId: anyString }],
      chat,
    );
    const retry = {
      type: 'canopy_transient_retry_state',
      provider: 'claude',
      active: true,
      attempt: 1,
      maxAttempts: 3,
      nextRetryAt: 1_000,
      exhausted: false,
    };
    hears(
      'chat.transientRetry',
      [
        event(retry),
        event({ ...retry, active: 'yes' }),
        event(retry, 'chat-2'),
        event(says('Hello')),
      ],
      [has(without(without(retry, 'type'), 'provider'))],
      chat,
    );
  });

  it("delivers a Mod's controls as the computer checked them", () => {
    const mod = (push: object, chatId = 'chat-1'): Push => [
      C.claudeModSurfacePush,
      { ...WORKTREE, chatId, push },
    ];
    const pushes = [
      { kind: 'status', plugin: 'mod', text: 'Ready' },
      {
        kind: 'tree',
        site: 'band',
        instanceId: 'above-prompt',
        tree: {
          type: 'Box',
          direction: 'column',
          children: [
            {
              type: 'Button',
              key: 'press',
              label: 'Press me',
              variant: 'secondary',
              press: { plugin: 'mod', handle: 1 },
            },
          ],
        },
      },
      {
        kind: 'composer-request',
        requestId: 'request-1',
        request: { kind: 'read' },
        expiresAt: 1,
      },
    ];
    hears(
      'claudeMods.surface',
      [
        ...pushes.map((push) => mod(push)),
        mod({ kind: 'status', plugin: 'mod', text: 'Hidden' }, 'other'),
        mod({ kind: 'unknown' }),
      ],
      pushes.map((push) => ({
        ...WORKTREE,
        chatId: 'chat-1',
        push,
        occurredAt,
      })),
      { ...WORKTREE, ...chat },
    );
  });

  it('announces account, project and session changes', () => {
    const now = [{ occurredAt }];
    const exit = { terminalId: 't1', exitCode: 0, signal: null };
    const running = { terminalId: 't1', running: true, processName: null };
    hears(
      'workspace-context.changed',
      [
        [C.workspaceContextChanged, { ...CONTEXT, reason: 'switch' }],
        [C.workspaceContextChanged, { ...CONTEXT, reason: 'bogus' }],
      ],
      [{ occurredAt, state: CONTEXT, reason: 'switch' }],
    );
    hears(
      'org-projects.changed',
      [[C.orgProjectsChanged, CATALOG]],
      [{ occurredAt, context: { kind: 'personal' }, reason: 'catalog' }],
    );
    hears(
      'org-projects.setup-progress',
      [
        [C.orgProjectsSetupProgress, SETUP],
        [C.orgProjectsSetupProgress, { state: 'bad' }],
      ],
      [{ progress: SETUP, occurredAt }],
    );
    hears(
      'scriptActions.changed',
      [
        [C.scriptActionsChanged, WORKTREE],
        [C.scriptActionsChanged, { projectId: '../bad', worktreeId: 'x' }],
      ],
      [{ ...WORKTREE, occurredAt }],
    );
    hears(
      'terminal.exit',
      [[C.terminalExit, { ...WORKTREE, ...exit }]],
      [has({ ...exit, occurredAt })],
    );
    hears(
      'terminal.running-changed',
      [[C.terminalRunningChanged, { ...WORKTREE, ...running }]],
      [has(running)],
    );
    hears('connection.status', [], [{ status: 'active', occurredAt }]);
    hears(
      'session.snapshot-stale',
      [[C.desktopSessionSnapshotStale, undefined]],
      now,
    );
    hears(
      'installedItems.changed',
      [[C.installedItemsChanged, undefined]],
      now,
    );
    hears(
      'onboardingTips.changed',
      [[C.preferencesChanged, undefined]],
      now,
      undefined,
      { capabilities: { ...CAPABILITIES, onboardingTips: true } },
    );
  });

  it('keeps a question for its chat, and refuses a view it cannot show', () => {
    const question = {
      requestId: 'req-1',
      kind: 'ask_user_question',
      chatId: 'adv-1',
      question: { question: 'Which city?', options: ['Paris', 'Rome'] },
    };
    const { sent } = hears(
      'appAdvisor.changed',
      [
        [C.appAdvisorToolRequest, question],
        [C.appAdvisorToolRequest, question],
        [
          C.appAdvisorToolRequest,
          { requestId: 'req-2', kind: 'show_files', originChatTabId: 'adv-1' },
        ],
        [C.appAdvisorToolRequestCancelled, { requestId: 'req-1' }],
      ],
      [
        { reason: 'question', occurredAt },
        { reason: 'question', occurredAt },
      ],
    );
    expect(sent).toEqual([
      [C.appAdvisorWindowRendererReady],
      [
        C.appAdvisorToolResponse,
        has({
          requestId: 'req-2',
          ok: false,
          error: has({ code: 'unsupported_action' }),
        }),
      ],
    ]);
  });

  it('announces its own log reads and hook pauses in the same place', async () => {
    const { client, listening } = harness({
      [C.scriptReadRunLog]: { lines: [] },
      [C.hookChangePause]: { ok: true, pausedHookKeys: [] },
    });
    const reasons: unknown[] = [];
    const stop = client.subscribe(
      'worktree.activityChanged',
      ({ reason }) => reasons.push(reason),
      WORKTREE,
    );
    const pause = (worktreeId: string): Promise<unknown> =>
      client.command('hook.pause', {
        payload: { projectId: 'project-1', worktreeId, hookKey: 'lint' },
      });
    await client.command('script.requestLog', {
      payload: { ...WORKTREE, scriptKey: 'project:dev' },
    });
    await pause('worktree-1');
    await pause('other');
    stop();
    await pause('worktree-1');
    expect(reasons).toEqual(['scripts', 'hooks']);
    expect(listening()).toEqual([]);
  });

  it('shares one chat listener, and resets output only through the host', () => {
    for (const [decoded, count] of [
      [false, 1],
      [true, 0],
    ] as const) {
      const resets: string[] = [];
      const { client, push, listening, sent } = harness(
        {},
        {
          chatEventsDecoded: decoded,
          requestChatEventOutputReset: (epoch) => {
            resets.push(epoch);
            return Promise.resolve();
          },
        },
      );
      const heard: string[] = [];
      const stops = ['first', 'second'].map((name) =>
        client.subscribe('chat.message', () => heard.push(name)),
      );
      expect(listening()).toEqual([C.chatEvent]);
      push(...event(says('Hello')));
      expect(heard).toEqual(['first', 'second']);
      stops[0]?.();
      push(...event(says('Hello')));
      expect(heard).toEqual(['first', 'second', 'second']);
      stops[1]?.();
      expect(listening()).toEqual([]);
      expect(resets).toHaveLength(count);
      expect(sent).toEqual([]);
    }
  });
});

describe('what only some computers offer', () => {
  const scope = {
    workspaceId: 'project-1',
    worktreeId: 'worktree-1',
    chatId: 'chat-1',
  };
  const must = <T>(member: T | undefined): T => {
    if (member === undefined) throw new Error('The client has no such member.');
    return member;
  };
  const able = (key: string): Ports => ({
    capabilities: { ...CAPABILITIES, [key]: true },
  });

  it('has no member for what the computer never announced', () => {
    const plain = harness().client;
    for (const member of [
      plain.archiveScheduleImpact,
      plain.workflowRuns,
      plain.slackInterestTerms,
      plain.voiceCalls,
      plain.bots,
      plain.harnessSetup,
      plain.transcripts,
      harness({}, { slackInterestTermsSupported: () => true }).client
        .slackInterestTerms,
      harness({}, able('slackInterestTerms')).client.slackInterestTerms,
      harness({}, { voiceCallsSupported: () => true }).client.voiceCalls,
      harness({}, able('voiceCalls')).client.voiceCalls,
      harness({}, { chatWorkflowRunsSupported: () => true }).client.workflowRuns
        ?.agentTranscripts,
    ])
      expect(member).toBeUndefined();
  });

  it('offers a files-only computer no change to chats, projects or worktrees, and follows a computer that changes', async () => {
    const capabilities: CanopyCapabilities = {
      ...CAPABILITIES,
      chatAttachments: true,
      standaloneChatCreate: true,
      workspaceCreation: 'remote-clone',
      workspaceSettings: 'full',
      workspaceRemoval: 'delete',
      workspaceReordering: true,
      worktreeCreation: true,
      worktreeBranching: true,
      worktreeRemoval: 'archive',
      worktreeReordering: true,
      worktreePinning: true,
      itemGrouping: true,
      onboardingTips: true,
      harnessSetup: true,
      claudeModSurface: true,
    };
    const withheld = [
      'terminalPty',
      'chatSend',
      'chatTabCreation',
      'chatAttachments',
      'chatDeliveryEditTokens',
      'standaloneChatCreate',
      'workspaceCreation',
      'workspaceSettings',
      'workspaceRemoval',
      'workspaceReordering',
      'worktreeCreation',
      'worktreeBranching',
      'worktreeRemoval',
      'worktreeReordering',
      'worktreePinning',
      'itemGrouping',
      'onboardingTips',
      'harnessSetup',
    ];
    const shared: ReturnType<NonNullable<Ports['filesOnly']>> = {
      projects: [{ id: 'project-1', name: 'Project', worktrees: [] }],
    };
    for (const startsShared of [false, true]) {
      let filesOnly = startsShared ? shared : undefined;
      let editTokens = startsShared;
      const { client, sent, push } = harness(
        {},
        {
          capabilities,
          filesOnly: () => filesOnly,
          deliveryEditTokensSupported: () => editTokens,
        },
      );
      const offered = (): CanopyCapabilities | undefined =>
        client.capabilitiesFor?.('project-1');
      if (!startsShared) {
        expect(offered()).toEqual(capabilities);
        editTokens = true;
        expect(offered()).toEqual({
          ...capabilities,
          chatDeliveryEditTokens: true,
        });
        filesOnly = shared;
      }
      expect(offered()).toMatchObject({
        fileSystemAccess: 'read',
        pipelines: 'read-only',
        activitySectionIds: [],
        claudeModSurface: true,
        ...Object.fromEntries(withheld.map((name) => [name, false])),
      });
      expect(client.capabilities).toBe(offered());
      const tips: unknown[] = [];
      client.subscribe('onboardingTips.changed', (event) => tips.push(event));
      await expect(
        client.command('worktree.archive', {
          workspaceId: 'project-1',
          worktreeId: 'worktree-1',
        }),
      ).rejects.toThrow(UnsupportedOperationError);
      expect(sent).toEqual([]);
      filesOnly = undefined;
      push(C.preferencesChanged, undefined);
      expect(tips).toEqual([{ occurredAt: NOW }]);
      expect(offered()).toEqual({
        ...capabilities,
        chatDeliveryEditTokens: true,
      });
      expect(offered()).toBe(offered());
      expect(client.harnessSetup).toBeDefined();
    }
  });

  it('warns about the schedules an archive would stop', async () => {
    const schedule = {
      scheduleId: 'schedule-1',
      scheduleName: 'Hourly CI fix',
      workflowName: 'CI follow-up',
      kind: 'message',
      executionContext: 'personal',
    };
    let announced = false;
    let reply: unknown = [schedule];
    const context = harness(
      { [C.automationsListArchiveImpact]: () => reply },
      { archiveScheduleImpactSupported: () => announced },
    );
    const impact = must(context.client.archiveScheduleImpact);
    expect(impact.supports('project-1')).toBe(false);
    announced = true;
    expect(impact.supports('project-1')).toBe(true);
    const target = { ...WORKTREE, chatIds: ['chat-1'] };
    expect(await impact.list(target)).toEqual([schedule]);
    expect(context.sent).toEqual([[C.automationsListArchiveImpact, target]]);
    allowed(REMOTE_MEMBER_CHANNELS.archiveScheduleImpact, context);
    reply = [{ scheduleId: 1 }];
    await expect(impact.list(target)).rejects.toThrow();
  });

  it("reads a workflow run and its agents' lines", async () => {
    const run = { runId: 'wf_1', status: 'running', phases: [], agents: [] };
    let announced = false;
    let reply: unknown = { ...run, extra: 'dropped' };
    let lines: unknown = { lines: ['{"type":"user"}'], truncated: false };
    const context = harness(
      {
        [C.activityReadChatWorkflowRun]: () => reply,
        [C.activityReadChatWorkflowAgentTranscript]: () => lines,
      },
      {
        chatWorkflowRunsSupported: () => announced,
        chatWorkflowAgentTranscriptsSupported: () => announced,
      },
    );
    const runsMember = must(context.client.workflowRuns);
    const agents = must(runsMember.agentTranscripts);
    const read = (): Promise<unknown> => runsMember.read(scope, 'wf_1');
    const readAgent = (): Promise<unknown> =>
      agents.read(scope, 'wf_1', 'agent-1');
    const unsupported = { kind: 'unsupported' };
    expect([runsMember.supports(scope), agents.supports(scope)]).toEqual([
      false,
      false,
    ]);
    expect([await read(), await readAgent()]).toEqual([
      unsupported,
      unsupported,
    ]);
    expect(context.sent).toEqual([]);
    announced = true;
    expect(await read()).toEqual({ kind: 'run', run });
    expect(await readAgent()).toEqual({
      kind: 'transcript',
      lines: ['{"type":"user"}'],
    });
    const asked = { ...CHAT, runId: 'wf_1' };
    expect(context.sent).toEqual([
      [C.activityReadChatWorkflowRun, asked],
      [
        C.activityReadChatWorkflowAgentTranscript,
        { ...asked, agentId: 'agent-1' },
      ],
    ]);
    const seconds = WORKFLOW_RUN_READ_TIMEOUT_MS / 1000;
    expect(context.deadlines).toEqual([seconds, seconds]);
    const { workflowRuns, workflowAgentTranscripts } = REMOTE_MEMBER_CHANNELS;
    const { sent } = context;
    allowed(workflowRuns, { ...context, sent: sent.slice(0, 1) });
    allowed(workflowAgentTranscripts, { ...context, sent: sent.slice(1) });
    reply = { runId: 1 };
    expect(await read()).toEqual({ kind: 'run', run: null });
    for (const malformed of [{ lines: ['ok', 1] }, { lines: 'ok' }, null]) {
      lines = malformed;
      expect(await readAgent()).toEqual({ kind: 'failed' });
    }
    reply = unavailable(C.activityReadChatWorkflowRun);
    lines = unavailable(C.activityReadChatWorkflowAgentTranscript);
    expect([await read(), await readAgent()]).toEqual([
      unsupported,
      unsupported,
    ]);
  });

  it('asks for one workflow run once until the computer is done', async () => {
    const run = { runId: 'wf_1', status: 'running', phases: [], agents: [] };
    const answered = { kind: 'run', run };
    const failed = { kind: 'failed' };
    const context = harness({}, { chatWorkflowRunsSupported: () => true });
    const calls: {
      asked: unknown;
      answer: () => void;
      timeOut: () => void;
      settle: () => void;
    }[] = [];
    context.transport.invokeWithDeadline = (
      channel,
      args,
      deadline,
    ): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const settle = (): void => deadline.onSettled?.();
        calls.push({
          asked: [channel, ...args],
          settle,
          answer: () => {
            settle();
            resolve(run);
          },
          timeOut: () =>
            reject(Object.assign(new Error('late'), { code: 'timeout' })),
        });
      });
    const workflowRuns = must(context.client.workflowRuns);
    const both = [
      workflowRuns.read(scope, 'wf_1'),
      workflowRuns.read(scope, 'wf_1'),
    ];
    expect(calls).toHaveLength(1);
    calls[0]?.answer();
    expect(await Promise.all(both)).toEqual([answered, answered]);
    const late = workflowRuns.read(scope, 'wf_1');
    calls[1]?.timeOut();
    expect(await late).toEqual(failed);
    expect(await workflowRuns.read(scope, 'wf_1')).toEqual(failed);
    expect(calls).toHaveLength(2);
    const other = workflowRuns.read(scope, 'wf_2');
    expect(calls).toHaveLength(3);
    calls[2]?.timeOut();
    expect(await other).toEqual(failed);
    calls[2]?.settle();
    calls[1]?.settle();
    const next = workflowRuns.read(scope, 'wf_1');
    expect(calls.map(({ asked }) => asked)).toEqual(
      ['wf_1', 'wf_1', 'wf_2', 'wf_1'].map((runId) => [
        C.activityReadChatWorkflowRun,
        { ...CHAT, runId },
      ]),
    );
    calls[3]?.answer();
    expect(await next).toEqual(answered);

    const held: Array<(value: unknown) => void> = [];
    const plain = createIpcCanopyClient(
      {
        invoke: (): Promise<unknown> =>
          new Promise((resolve): void => {
            held.push(resolve);
          }),
        send: (): void => undefined,
        on: (): (() => void) => (): void => undefined,
      },
      {
        capabilities: CAPABILITIES,
        openExternalUrl: (): void => undefined,
        chatWorkflowRunsSupported: (): boolean => true,
      },
    );
    const independent = must(plain.workflowRuns);
    const first = independent.read(scope, 'wf_1');
    const second = independent.read(scope, 'wf_1');
    expect(held).toHaveLength(2);
    held[1]?.(run);
    expect(await second).toEqual(answered);
    const reopened = independent.read(scope, 'wf_1');
    expect(held).toHaveLength(3);
    held[2]?.(run);
    expect(await reopened).toEqual(answered);
    held[0]?.(run);
    expect(await first).toEqual(answered);
  });

  it("lists and removes an agent's Slack interests", async () => {
    const term = { text: '#12544', kind: 'id', origin: 'pullRequest' };
    let announced = false;
    let list: unknown = { state: 'terms', terms: [{ ...term, extra: 'x' }] };
    let removed: unknown = { outcome: 'removed' };
    const context = harness(
      {
        [C.slackInterestListTerms]: () => list,
        [C.slackInterestRemoveTerm]: () => removed,
      },
      {
        ...able('slackInterestTerms'),
        slackInterestTermsSupported: () => announced,
      },
    );
    const terms = must(context.client.slackInterestTerms);
    const agent = { kind: 'orchestrator' } as const;
    const unsupported = { kind: 'unsupported' };
    expect(terms.supports()).toBe(false);
    expect(await terms.list(agent)).toEqual(unsupported);
    expect(await terms.remove(agent, 'x')).toBe('unsupported');
    expect(context.sent).toEqual([]);
    announced = true;
    expect(await terms.list(agent)).toEqual({ kind: 'terms', terms: [term] });
    expect(await terms.remove(agent, 'Design bot')).toBe('removed');
    expect(context.sent).toEqual([
      [C.slackInterestListTerms, { agent }],
      [C.slackInterestRemoveTerm, { agent, text: 'Design bot' }],
    ]);
    allowed(REMOTE_MEMBER_CHANNELS.slackInterestTerms, context);
    removed = { outcome: 'added' };
    expect(await terms.remove(agent, '#12544')).toBe('failed');
    for (const [reply, value] of [
      [{ state: 'off' }, { kind: 'off', offered: false }],
      [
        { state: 'off', offered: true },
        { kind: 'off', offered: true },
      ],
      [
        { state: 'terms', terms: [{ ...term, origin: 'chat' }] },
        { kind: 'failed' },
      ],
      [unavailable(C.slackInterestListTerms), unsupported],
    ] as const) {
      list = reply;
      expect(await terms.list(agent)).toEqual(value);
    }
  });

  it('runs a voice call and hears only its own events', async () => {
    const callId = 'call_0123456789abcdef';
    const offer = { type: 'offer', sdp: 'v=0 offer' } as const;
    const replies: Record<string, unknown> = {
      capabilities: {
        version: 2,
        available: true,
        iceServers: [{ urls: ['turn:example.com'] }],
        relayOnly: false,
      },
      start: {
        callId,
        answer: { type: 'answer', sdp: 'v=0 answer' },
        expiresAt: 1_900_000_000_000,
      },
    };
    const context = harness(
      {
        [C.voiceCallSignal]: ({ op }: { op: string }) =>
          replies[op] ?? { ok: true },
      },
      { ...able('voiceCalls'), voiceCallsSupported: () => true },
    );
    const calls = must(context.client.voiceCalls);
    const events: unknown[] = [];
    const stop = calls.onEvent((heard) => events.push(heard));
    expect(calls.supported()).toBe(true);
    expect(await calls.capabilities()).toEqual(has({ available: true }));
    const start = { callId, offer, target: CHAT };
    expect(await calls.start(start)).toEqual(replies.start);
    const candidate = { candidate: 'candidate:1', sdpMid: '0' };
    await calls.addIce(callId, [candidate]);
    await calls.control(callId, 'mute');
    await calls.handoff(callId, 'handoff_0123456789', 'confirm');
    await calls.hangup(callId);
    expect(context.sent.map(([, signal]) => signal)).toEqual([
      { op: 'capabilities' },
      { op: 'start', ...start },
      { op: 'ice', callId, candidates: [candidate] },
      { op: 'control', callId, action: 'mute' },
      {
        op: 'handoff',
        callId,
        handoffId: 'handoff_0123456789',
        action: 'confirm',
      },
      { op: 'hangup', callId },
    ]);
    const state = { kind: 'state', callId, state: 'listening' };
    context.push(C.voiceCallEvent, state);
    context.push(C.voiceCallEvent, { ...state, callId: 'short' });
    stop();
    context.push(C.voiceCallEvent, state);
    expect(events).toEqual([state]);
    allowed(REMOTE_MEMBER_CHANNELS.voiceCalls, context);
    replies.start = { callId: 1 };
    await expect(calls.start(start)).rejects.toThrow();
  });

  it('reads delegate transcripts, and says why it cannot', async () => {
    const target = {
      kind: 'delegation',
      chatId: 'chat-1',
      delegationId: 'delegation-1',
      runGeneration: 1,
    } as const;
    const source = { source: undefined, scope, target };
    const wire = { ...CHAT, target };
    const page = { messages: [], totalMessages: 0, transcriptRevision: 3 };
    const range = { text: 'body', byteLength: 4 };
    const blocksPage = {
      projection: 'bounded-v1',
      messageId: 'message-1',
      firstBlockOrdinal: 0,
      entries: [],
      blockCount: 0,
      transcriptRevision: 3,
    };
    const ok = (value: unknown): object => ({ ok: true, value });
    const no = (kind: string): object => ({ ok: false, kind });
    const capabilities = {
      ...CAPABILITIES,
      delegationTranscriptReads: true,
      delegationBlockReads: true,
    };
    let reply: unknown = ok(page);
    let arrived = (): void => undefined;
    const context = harness(
      {
        [C.chatReadDelegationPage]: () => {
          arrived();
          return reply;
        },
        [C.chatReadDelegationContent]: ok(range),
        [C.chatReadDelegationBlocks]: ok(blocksPage),
      },
      { capabilities },
    );
    const reads = must(context.client.transcripts);
    const { signal } = new AbortController();
    const readPage = (abort = signal): Promise<unknown> =>
      reads.delegationPage({ ...source, cursor: 'next' }, abort);
    const content = {
      messageId: 'message-1',
      blockOrdinal: 2,
      field: 'output',
      fieldSource: 'logical',
      offset: 0,
      limit: 64,
    } as const;
    const blocks = { messageId: 'message-1', limit: 8 };
    expect(await readPage()).toEqual(ok(has({ transcriptRevision: 3 })));
    expect(await reads.content({ ...source, ...content }, signal)).toEqual(
      ok(range),
    );
    expect(await reads.blocks({ ...source, ...blocks }, signal)).toEqual(
      ok(has({ messageId: 'message-1' })),
    );
    const primary = { kind: 'primary', chatId: 'chat-1' } as const;
    expect(
      await reads.content({ ...source, ...content, target: primary }, signal),
    ).toEqual(no('unavailable'));
    expect(context.sent).toEqual([
      [C.chatReadDelegationPage, { ...wire, cursor: 'next' }],
      [C.chatReadDelegationContent, { ...wire, ...content }],
      [C.chatReadDelegationBlocks, { ...wire, ...blocks }],
    ]);
    allowed(REMOTE_MEMBER_CHANNELS.transcripts, context);
    for (const [answer, kind] of [
      [{ ok: false, reason: 'stale' }, 'stale'],
      [{ ok: false, reason: 'unavailable' }, 'unavailable'],
      [ok({ rows: 'no' }), 'failed'],
      [{ ok: 'yes' }, 'failed'],
      [new Error('transport dropped'), 'failed'],
      [unavailable(C.chatReadDelegationPage), 'unavailable'],
    ] as const) {
      reply = answer;
      expect(await readPage()).toEqual(no(kind));
    }
    const late = new AbortController();
    arrived = (): void => late.abort();
    reply = ok(page);
    expect(await readPage(late.signal)).toEqual(no('cancelled'));
    context.sent.length = 0;
    expect(await readPage(AbortSignal.abort())).toEqual(no('cancelled'));
    expect(context.sent).toEqual([]);
    const noBlocks = harness(
      {},
      { capabilities: { ...capabilities, delegationBlockReads: false } },
    );
    expect(
      await must(noBlocks.client.transcripts).blocks(
        { ...source, ...blocks },
        signal,
      ),
    ).toEqual(no('unavailable'));
    expect(noBlocks.sent).toEqual([]);
    const own = harness({}, { capabilities, transcripts: reads });
    expect(own.client.transcripts).toBe(reads);
  });
});

describe('Bots on the paired computer', () => {
  const botId = 'bot_01hzx3k7q8m2v4c6b9n0p1r5st';
  const bot = {
    botId,
    kind: 'custom',
    name: 'Scout',
    description: null,
    glyph: { kind: 'default' },
    pins: [],
    showInSidebar: true,
    pinnedToTop: false,
    primaryChatId: 'primary-1',
    primaryRevision: 1,
    createdAt: NOW,
    updatedAt: NOW,
    revision: 2,
    deletedAt: null,
  };
  const _meta = { idempotencyKey: 'key-1' };
  const signIn: RemoteBotSignInItem = {
    itemId: `bot_sign_in_${UUID}`,
    botId,
    origin: 'https://mail.example.com',
    lastAt: NOW,
    runTitle: 'Morning inbox sweep',
  };
  type BotsClient = NonNullable<Client['bots']>;
  const botsOf = ({ client }: Harness): BotsClient => {
    if (!client.bots) throw new Error('The client has no Bots.');
    return client.bots;
  };

  it('lists Bots and archives one only on a computer that can', async () => {
    let list = true;
    let archive: 'supported' | 'unsupported' | 'unknown' = 'unknown';
    const archived = { ...bot, archive: { state: 'archived', since: NOW } };
    const step = {
      kind: 'turns',
      status: 'stopping',
      found: 1,
      remaining: 1,
      reason: null,
    };
    let answer: object = { ok: true, bot: archived };
    const context = harness(
      {
        [C.botsList]: { bots: [{ ...bot, laterField: true }] },
        [C.botsArchive]: () => answer,
        [C.botsUnarchive]: () => answer,
        [C.botsArchiveProgress]: { steps: [step] },
      },
      {
        botsSupport: () => (list ? 'supported' : 'unsupported'),
        botsArchiveSupport: () => archive,
      },
    );
    const bots = botsOf(context);
    const unavailableNow = has({ ok: false, reason: 'unavailable' });
    const ready = (writable: boolean): object => ({
      status: 'ready',
      bots: [bot],
      writable,
    });
    for (const value of ['unknown', 'unsupported'] as const) {
      archive = value;
      expect(await bots.archive({ botId })).toEqual(unavailableNow);
      expect(await bots.unarchive({ botId })).toEqual(unavailableNow);
      expect(await bots.archiveProgress({ botId })).toEqual({
        status: 'unavailable',
      });
    }
    const patch = { pinnedToTop: true };
    expect(
      await bots.updatePlacement({ botId, expectedRevision: 2, patch, _meta }),
    ).toEqual(unavailableNow);
    expect(await bots.delete({ botId, expectedRevision: 2, _meta })).toEqual(
      unavailableNow,
    );
    expect(context.sent).toEqual([]);
    expect(await bots.list()).toStrictEqual(ready(false));
    expect(bots.servesPlacement).toBeUndefined();
    archive = 'supported';
    expect(await bots.list()).toStrictEqual(ready(true));
    let changes = 0;
    const stop = bots.subscribe(() => (changes += 1));
    expect(await bots.archiveProgress({ botId })).toEqual({
      status: 'running',
      steps: [step],
    });
    expect(await bots.archive({ botId })).toEqual(
      has({ ok: true, bot: has({ archive: has({ state: 'archived' }) }) }),
    );
    expect(changes).toBe(1);
    answer = { ok: false, reason: 'unknown_bot', message: 'Not shown.' };
    expect(await bots.unarchive({ botId })).toEqual({
      ...answer,
      message: null,
    });
    answer = { ok: false, reason: 'sharing_not_stopped', message: 'Still on.' };
    allowed(REMOTE_MEMBER_CHANNELS.bots, context);
    context.sent.length = 0;
    expect(await bots.archive({ botId, stopSharing: false })).toEqual(answer);
    expect(context.sent).toEqual([[C.botsArchive, { botId }]]);
    expect(changes).toBe(3);
    stop();
    list = false;
    context.sent.length = 0;
    expect(await bots.list()).toEqual({ status: 'unavailable' });
    expect(context.sent).toEqual([]);
  });

  it("reads a Bot's panels only while linked to a computer that has them", async () => {
    const triggers = {
      linear: null,
      github: {
        events: { ci_failed: true, pr_merged: false, review_requested: false },
      },
      webhook: { events: { call: true }, urlSet: true },
    };
    const row = {
      id: 'chat-1',
      name: 'Morning summary',
      kind: 'chat',
      schedule: { kind: 'cron', expression: '0 9 * * 1-5' },
      status: { kind: 'on' },
      nextRunAt: NOW,
      local: true,
      switchable: true,
    };
    const schedules = { status: 'ok', timeZone: 'Europe/Kyiv' };
    const work = {
      status: 'ok',
      items: [],
      checkIns: {
        enabled: true,
        offerDismissed: false,
        activeHours: { days: [1, 2], start: '09:00', end: '18:00' },
      },
    };
    const botMode = {
      mode: 'asks-first',
      source: 'bot',
      cappedByOrg: true,
      org: { name: 'Acme', known: true },
    };
    const suggested = { botId: UUID, name: 'Docs' };
    const request = { organizationId: 'org-1', expectedAccountId: 'a' };
    const off = { status: 'off' };
    const unsupported = { status: 'unsupported' };
    for (const panel of [
      {
        port: 'botTriggersSupported',
        read: (bots: BotsClient): unknown => bots.botTriggers?.(botId),
        sent: [C.botsTriggersRead, { botId }],
        reply: {
          status: 'ok',
          triggers: { ...triggers, webhook: { ...triggers.webhook, id: 'x' } },
        },
        value: has({ status: 'ok', triggers: has(triggers) }),
        unannounced: unsupported,
        others: [
          [off, off],
          [{ status: 'ok' }, null],
        ],
      },
      {
        port: 'botSchedulesSupported',
        read: (bots: BotsClient): unknown => bots.botSchedules?.(botId),
        sent: [C.botsSchedulesRead, { botId }],
        reply: { ...schedules, rows: [{ ...row, prompt: 'not shown' }] },
        value: { ...schedules, rows: [row] },
        unannounced: unsupported,
        others: [
          [off, off],
          [{ status: 'ok', rows: [] }, null],
          [{ ...schedules, rows: [{ ...row, kind: 'webhook' }] }, null],
        ],
      },
      {
        port: 'botWorkSupported',
        read: (bots: BotsClient): unknown => bots.botWork?.(botId),
        sent: [C.botWorkRead, { botId }],
        reply: work,
        value: work,
        unannounced: unsupported,
        others: [
          [off, null],
          [{ status: 'unreadable' }, null],
        ],
      },
      {
        port: 'botModeSupported',
        read: (bots: BotsClient): unknown => bots.botMode?.(botId),
        sent: [C.botModeRead, { botId }],
        reply: { status: 'ok', botMode: { ...botMode, orgMaxMode: 'ask' } },
        value: { status: 'ok', botMode },
        unannounced: unsupported,
        others: [
          [off, off],
          [{ status: 'ok' }, null],
          [
            { status: 'ok', botMode: { ...botMode, mode: 'full-access' } },
            null,
          ],
        ],
      },
      {
        port: 'botSignInsSupported',
        read: (bots: BotsClient): unknown => bots.botSignIns?.(botId),
        sent: [C.botSignInsRead, { botId }],
        reply: { status: 'ok', items: [signIn] },
        value: { status: 'ok', items: [signIn] },
        unannounced: unsupported,
        others: [
          [off, null],
          [{ status: 'unreadable' }, null],
          [
            { status: 'ok', items: [{ ...signIn, origin: 'file:///etc' }] },
            null,
          ],
        ],
      },
      {
        port: 'suggestedBotsSupported',
        read: (bots: BotsClient): unknown => bots.suggestedBots?.(request),
        sent: [C.organizationSuggestedBotsList, request],
        reply: { bots: [{ ...suggested, description: 'dropped' }] },
        value: [suggested],
        unannounced: null,
        others: [[{ bots: [{ name: 'No id' }] }, null]],
      },
    ] as const) {
      const [channel] = panel.sent;
      let announced = false;
      let status: 'active' | 'reconnecting' = 'reconnecting';
      let reply: unknown = panel.reply;
      const context = harness(
        { [channel]: () => reply },
        {
          botsSupport: () => 'supported',
          [panel.port]: () => announced,
          subscribeConnectionStatus: (handler) => {
            handler({ status, occurredAt: NOW });
            return (): void => undefined;
          },
        },
      );
      const bots = botsOf(context);
      expect(await panel.read(bots)).toBeNull();
      status = 'active';
      expect(await panel.read(bots)).toEqual(panel.unannounced);
      expect(context.sent).toEqual([]);
      announced = true;
      if (panel.port === 'botWorkSupported') {
        expect(bots).not.toHaveProperty('applyBotWork');
        expect(bots).not.toHaveProperty('setBotCheckIns');
      }
      expect(await panel.read(bots)).toEqual(panel.value);
      expect(context.sent).toEqual([panel.sent]);
      allowed(REMOTE_MEMBER_CHANNELS.bots, context);
      for (const [other, value] of [
        ...panel.others,
        [new Error('offline'), null],
      ] as const) {
        reply = other;
        expect(await panel.read(bots)).toEqual(value);
      }
    }
  });

  it('answers a sign-in a Bot waits for, only while linked to a computer that takes it', async () => {
    let announced = false;
    let status: 'active' | 'reconnecting' = 'reconnecting';
    let reply: unknown = { status: 'resolved' };
    const context = harness(
      { [C.botSignInsAnswer]: () => reply },
      {
        botsSupport: () => 'supported',
        botSignInsSupported: () => announced,
        subscribeConnectionStatus: (handler) => {
          handler({ status, occurredAt: NOW });
          return (): void => undefined;
        },
      },
    );
    const answer = (): unknown =>
      botsOf(context).resolveBotSignIn?.(signIn, 'done');
    expect(await answer()).toBe('failed');
    status = 'active';
    expect(await answer()).toBe('failed');
    expect(context.sent).toEqual([]);
    announced = true;
    expect(await answer()).toBe('resolved');
    expect(context.sent).toEqual([
      [
        C.botSignInsAnswer,
        { botId, itemId: signIn.itemId, resolution: 'done' },
      ],
    ]);
    allowed(REMOTE_MEMBER_CHANNELS.bots, context);
    for (const [other, value] of [
      [{ status: 'not_found' }, 'not_found'],
      [{ status: 'off' }, 'failed'],
      [{ status: 'refused' }, 'failed'],
      [{}, 'failed'],
      [new Error('offline'), 'failed'],
    ] as const) {
      reply = other;
      expect(await answer()).toBe(value);
    }
    const plain = botsOf(harness({}, { botsSupport: () => 'supported' }));
    for (const member of [
      'botSignIns',
      'resolveBotSignIn',
      'botWork',
      'botMode',
    ])
      expect(plain).not.toHaveProperty(member);
  });

  it('hears that the suggested Bots changed, and lists them again for nothing else', async () => {
    const context = harness(
      {},
      {
        botsSupport: () => 'supported',
        suggestedBotsSupported: () => true,
        subscribeConnectionStatus: () => (): void => undefined,
      },
    );
    let changes = 0;
    const stop = botsOf(context).subscribe(() => (changes += 1));
    context.push(C.organizationSuggestedBotsChanged);
    stop();
    context.push(C.organizationSuggestedBotsChanged);
    expect(changes).toBe(1);
    const stopSuggested = botsOf(context).subscribeSuggestedBots?.(
      () => (changes += 1),
    );
    context.push(C.botsChanged);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(changes).toBe(1);
    context.push(C.organizationSuggestedBotsChanged);
    expect(changes).toBe(2);
    stopSuggested?.();
    context.push(C.organizationSuggestedBotsChanged);
    expect(changes).toBe(2);
    allowed(REMOTE_MEMBER_CHANNELS.bots, context);
  });
});

describe('setting up agents on the paired computer', () => {
  const setupPorts = {
    capabilities: { ...CAPABILITIES, harnessSetup: true },
  };
  const installed = { supported: true, installed: true, version: '1.0.0' };
  const status = { ...installed, enabled: true, phase: 'connected' };
  const agy = {
    ...installed,
    phase: 'installed',
    managed: false,
    executable: '/bin/agy',
  };
  const login = {
    attemptId: 'attempt-1',
    phase: 'waiting',
    activeWorkCount: 0,
    method: 'chatgptDeviceCode',
    userCode: 'ABCD-1234',
    verificationUrl: 'https://auth.openai.com/codex/device',
  };
  const auth = {
    authenticated: true,
    accountLabel: 'person@example.com',
    detail: null,
    error: null,
  };
  const account = { host: 'github.com', login: 'person' };
  type Setup = NonNullable<Client['harnessSetup']>;
  const setupOf = ({ client }: Harness): Setup => {
    if (!client.harnessSetup) throw new Error('The client has no setup.');
    return client.harnessSetup;
  };

  it('installs, connects and signs in through the computer', async () => {
    type SetupRow = readonly [
      (setup: Setup) => Promise<unknown>,
      Sent,
      unknown?,
      unknown?,
    ];
    const rows: readonly SetupRow[] = [
      [
        ({ antigravity }) => antigravity.status(),
        [C.antigravityRuntimeStatus],
        { ...agy, future: 'dropped' },
        agy,
      ],
      [
        ({ antigravity }) => antigravity.install(UUID),
        [C.antigravityRuntimeInstall, UUID],
        agy,
      ],
      [
        ({ antigravity }) => antigravity.cancel(UUID),
        [C.antigravityRuntimeCancel, UUID],
      ],
      ...(['cursor', 'copilot', 'opencode'] as const).flatMap(
        (name): readonly SetupRow[] => [
          [
            (setup) => setup[name].status(),
            [C[`${name}ConnectionStatus`]],
            status,
          ],
          [
            (setup) => setup[name].connect(),
            [
              C[`${name}ConnectionConnect`],
              ...(name === 'cursor' ? [{ signInLink: true }] : []),
            ],
            name === 'cursor'
              ? { ...status, account: { email: 'person@example.com' } }
              : status,
            name === 'cursor'
              ? has({ account: { email: 'person@example.com' } })
              : undefined,
          ],
          [(setup) => setup[name].cancel(), [C[`${name}ConnectionCancel`]]],
          [
            (setup) => setup[name].disconnect(),
            [C[`${name}ConnectionDisconnect`]],
          ],
        ],
      ),
      [
        ({ cursor }) => cursor.account(),
        [C.cursorConnectionAccount],
        null,
        null,
      ],
      [
        ({ copilot }) => copilot.account(),
        [C.copilotConnectionAccount],
        account,
        account,
      ],
      [
        ({ cursor }) => cursor.changeAccount('sign-in'),
        [C.cursorConnectionChangeAccount, 'sign-in', { signInLink: true }],
        status,
      ],
      [
        ({ copilot }) => copilot.changeAccount(),
        [C.copilotConnectionChangeAccount],
        status,
      ],
      [
        ({ providerAuth }) => providerAuth.status('claude'),
        [C.settingsClaudeAuthStatus],
        { ...auth, authFingerprint: 'fp' },
        auth,
      ],
      [
        ({ providerAuth }) =>
          providerAuth.status('codex', { forceRefresh: true }),
        [C.settingsCodexAuthStatus, { forceRefresh: true }],
        auth,
      ],
      [
        ({ codexLogin }) => codexLogin.startDeviceCode({ confirmPause: false }),
        [
          C.codexLoginStart,
          { confirmPause: false, method: 'chatgptDeviceCode' },
        ],
        login,
        has({
          userCode: 'ABCD-1234',
          verificationUrl: login.verificationUrl,
        }),
      ],
      [({ codexLogin }) => codexLogin.cancel(), [C.codexLoginCancel], login],
      [
        ({ codexLogin }) => codexLogin.retryVerification(),
        [C.codexLoginRetryVerification],
        login,
      ],
      [
        ({ signIn }) => signIn.start('antigravity'),
        [C.authTerminalStart, { provider: 'antigravity', cols: 100, rows: 30 }],
        { sessionId: 'session-1' },
        { sessionId: 'session-1' },
      ],
      [
        ({ signIn }) => signIn.submitLine('session-1', '4/0AbCd'),
        [C.authTerminalWrite, { sessionId: 'session-1', data: '4/0AbCd\r' }],
      ],
      [
        ({ signIn }) => signIn.stop('session-1'),
        [C.authTerminalStop, { sessionId: 'session-1' }],
      ],
    ];
    for (const [run, sent, reply, value] of rows)
      await runs(
        {
          channels: REMOTE_MEMBER_CHANNELS.harnessSetup,
          run: (client) => run(setupOf({ ...harness(), client })),
        },
        [sent],
        { replies: { [sent[0]]: reply }, ports: setupPorts, value },
      );
  });

  it('follows each sign-in, without ever offering a page that is not a code', () => {
    const context = harness({}, setupPorts);
    const setup = setupOf(context);
    const heard: unknown[] = [];
    const stops = [
      setup.antigravity.onProgress(({ phase }) => heard.push(phase)),
      setup.cursor.onProgress(({ signInUrl }) => heard.push(signInUrl)),
      setup.copilot.onProgress(({ userCode }) => heard.push(userCode)),
      setup.opencode.onProgress(({ phase }) => heard.push(phase)),
      setup.codexLogin.onState(({ verificationUrl }) =>
        heard.push(verificationUrl),
      ),
      setup.signIn.onOutput(({ data }) => heard.push(data)),
      setup.signIn.onExit(({ exitCode }) => heard.push(exitCode)),
    ];
    const session = { sessionId: 'session-1' };
    const signInUrl = 'https://cursor.com/loginDeepControl';
    const browser = {
      ...login,
      method: 'chatgpt',
      verificationUrl: 'https://auth.openai.com/oauth/authorize?state=pkce',
    };
    const deliver = (): void => {
      for (const [channel, payload] of [
        [C.antigravityRuntimeProgress, { ...agy, phase: 'downloading' }],
        [C.cursorConnectionProgress, { ...status, signInUrl }],
        [C.copilotConnectionProgress, { ...status, userCode: 'WXYZ-0000' }],
        [C.opencodeConnectionProgress, { phase: 'connected' }],
        [C.codexLoginState, login],
        [C.codexLoginState, browser],
        [C.authTerminalOutput, { ...session, data: 'Open this link' }],
        [C.authTerminalExit, { ...session, exitCode: 0, signal: null }],
      ] as const)
        context.push(channel, payload);
    };
    deliver();
    stops.forEach((stop) => stop());
    deliver();
    expect(heard).toEqual([
      'downloading',
      signInUrl,
      'WXYZ-0000',
      login.verificationUrl,
      undefined,
      'Open this link',
      0,
    ]);
    allowed(REMOTE_MEMBER_CHANNELS.harnessSetup, context);
  });

  it('tells a value that was refused from a computer that is too old', async () => {
    const context = harness(
      {
        [C.authTerminalWrite]: new RemoteArgumentsRefusedError(
          C.authTerminalWrite,
        ),
        [C.cursorConnectionStatus]: unavailable(C.cursorConnectionStatus),
      },
      setupPorts,
    );
    const { signIn, cursor } = setupOf(context);
    for (const line of ['a\nb', 'a\u0003b'])
      await expect(signIn.submitLine('session-1', line)).rejects.toMatchObject({
        message: 'Paste the code on one line.',
        inputRefused: true,
      });
    expect(context.sent).toEqual([]);
    const refusal = await rejection(signIn.submitLine('session-1', '4/0AbCd'));
    expect(refusal).toMatchObject({ code: ARGUMENTS_REFUSED_CODE });
    expect(refusal).not.toHaveProperty('hostOutdated');
    await expect(cursor.status()).rejects.toMatchObject({
      message: matching(/^Update the desktop app/),
      code: CHANNEL_UNAVAILABLE_CODE,
    });
  });
});

describe('what a controller may do', () => {
  it('never offers more than the computer and the link both allow', () => {
    const base: CanopyCapabilities = {
      ...CAPABILITIES,
      scriptActions: true,
      worktreeRemoval: 'delete',
      chatWorkflows: { planMode: true, planReview: true },
    };
    expect(
      intersectCanopyCapabilities(
        base,
        {
          fileSystemAccess: 'read',
          worktreeRemoval: 'archive',
          chatWorkflows: { planReview: false },
          voice: true,
        },
        capabilityLimitForChannels(new Set([C.trackedPlansGet])),
      ),
    ).toMatchObject({
      fileSystemAccess: 'read',
      worktreeRemoval: 'archive',
      chatWorkflows: { planMode: true, planReview: false },
      scriptActions: false,
      terminalPty: false,
      voice: false,
    });
  });

  it('withdraws only what the allowed channels cannot serve', () => {
    const limit = (...channels: string[]): object =>
      capabilityLimitForChannels(new Set(channels));
    expect(limit(C.chatGetState)).toMatchObject({
      chatCreateTabSettings: false,
      deferredPluginPolicy: false,
    });
    expect(limit(C.chatGetState)).not.toHaveProperty('chatFailureRetry');
    expect(limit(C.chatCommand)).not.toHaveProperty('chatCreateTabSettings');
    expect(limit()).not.toHaveProperty('worktreeBranching');
  });

  it('is allowed no channel for what the computer does not offer', () => {
    const channels = (
      limits: Partial<CanopyCapabilities>,
      ...commands: CommandName[]
    ): readonly string[] =>
      deriveRemoteIpcChannels({
        capabilities: { ...CAPABILITIES, ...limits },
        ...(commands.length > 0 && { operations: { commands } }),
      });
    const withoutTerminals = channels({ terminalPty: false });
    expect(withoutTerminals).not.toContain(C.terminalWrite);
    expect(withoutTerminals).not.toContain(C.terminalOutput);
    expect(channels({ fileSystemAccess: 'read' }, 'file.save')).toEqual([]);
    expect(
      channels({ worktreeRemoval: 'archive' }, 'worktree.archive'),
    ).toEqual(
      [
        C.desktopSessionSnapshotInvalidate,
        C.projectsLoad,
        C.workspaceArchiveWorktree,
        C.worktreeArchive,
      ].sort(),
    );
  });

  it('is allowed for each operation only the channels the cases above use', () => {
    const unused = [
      REMOTE_QUERY_CHANNELS,
      REMOTE_COMMAND_CHANNELS,
      REMOTE_EVENT_CHANNELS,
      REMOTE_MEMBER_CHANNELS,
    ]
      .flatMap((table) => Object.entries<RemoteOperationChannels>(table))
      .flatMap(([name, entry]) => {
        const { invoke, listen } = remoteOperationChannelUse(entry);
        return [...invoke, ...listen].flatMap((channel) =>
          used.get(entry)?.has(channel) === true ? [] : [[name, channel]],
        );
      });
    expect(unused).toEqual([]);
  });

  it('uses the channels of the computer it controls, never its private ones', () => {
    const names = {
      ...IPC_CHANNELS,
      installedItemsListStatus: INSTALLED_ITEM_CHANNELS.LIST_STATUS,
      installedItemsSetStatus: INSTALLED_ITEM_CHANNELS.SET_STATUS,
      installedItemsUninstall: INSTALLED_ITEM_CHANNELS.UNINSTALL,
      installedItemsChanged: INSTALLED_ITEM_CHANNELS.CHANGED,
      pluginsInstallPlugin: PLUGINS_CHANNELS.INSTALL_PLUGIN,
      pluginsInstallBuiltInPlugin: PLUGINS_CHANNELS.INSTALL_BUILT_IN_PLUGIN,
      pipelinesDiscoverProject: PIPELINE_CHANNELS.DISCOVER_PROJECT,
      pipelinesGet: PIPELINE_CHANNELS.GET,
      pipelinesExecute: PIPELINE_CHANNELS.EXECUTE,
      pipelinesExecutionEvent: PIPELINE_CHANNELS.EXECUTION_EVENT,
      pipelinesCancelExecution: PIPELINE_CHANNELS.CANCEL_EXECUTION,
      pipelinesCuratedImport: PIPELINE_CHANNELS.CURATED_IMPORT,
      pipelinesGetForWorktree: PIPELINE_CHANNELS.GET_FOR_WORKTREE,
      pipelinesGetWorktreeExecution: PIPELINE_CHANNELS.GET_WORKTREE_EXECUTION,
      pipelinesListWorktreeExecutions:
        PIPELINE_CHANNELS.LIST_WORKTREE_EXECUTIONS,
      pipelinesReadStepLog: PIPELINE_CHANNELS.READ_STEP_LOG,
      pipelinesRerunExecution: PIPELINE_CHANNELS.RERUN_EXECUTION,
      pipelinesResume: PIPELINE_CHANNELS.RESUME,
      pipelinesRetryExecution: PIPELINE_CHANNELS.RETRY_EXECUTION,
    };
    expect(names).toMatchObject(C);
    const reachable = deriveRemoteIpcChannels();
    expect(reachable.length).toBeGreaterThan(0);
    expect(new Set(reachable)).toEqual(new Set(Object.values(C)));
    for (const [name, channel] of Object.entries(C)) {
      if (name.startsWith('scriptActions'))
        expect(Object.values(SCRIPT_ACTIONS_CHANNELS)).toContain(channel);
      expect(['tunnel', 'local', 'blocked']).toContain(
        getRemoteChannelDisposition(channel),
      );
    }
    expect(Object.values(C)).not.toContain(IPC_CHANNELS.chatEventOutputReset);
  });
});
