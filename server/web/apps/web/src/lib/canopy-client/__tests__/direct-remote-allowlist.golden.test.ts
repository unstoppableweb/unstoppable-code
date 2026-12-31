import {
  type CanopyCapabilities,
  type CommandMap,
  type CommandName,
  type DomainEventName,
  type QueryMap,
  type QueryName,
  type SubscriptionFilter,
} from '@canopy/app-core';
import {
  RemoteIpcChannelUnauthorizedError,
  UnsupportedOperationError,
  createIpcCanopyClient,
} from '@canopy/ipc-canopy-client';
import { buildCloudShellState } from '@/lib/cloud-client/cloud-snapshot';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { createCloudCanopyClient } from '../cloud-canopy-client';
import {
  CHANNEL_UNAVAILABLE_CODE,
  RemoteChannelUnavailableError,
  type RemoteIpcTransport,
} from '@canopy/protocol/remote-control';
import type {
  ClaudeModsState,
  ClaudeModsUpdate,
  ClaudeModsUpdateResult,
} from '@canopy/protocol/claude-mods';
import type { ClaudeModSurfacePushEvent } from '@canopy/protocol/extension-ui';
import {
  BROWSER_CONTROLLER_CHANNELS,
  REMOTE_COMMAND_CHANNELS,
  REMOTE_EVENT_CHANNELS,
  REMOTE_IPC_CHANNELS,
  REMOTE_MEMBER_CHANNELS,
  REMOTE_QUERY_CHANNELS,
  deriveRemoteIpcChannels,
  remoteOperationChannelUse,
  type RemoteOperationChannels,
  browserInvocationAllowed,
  browserRepositoryOwnerLookupAllowed,
  hasExactKeys,
} from '@canopy/protocol/remote-control/channels';
import {
  BROWSER_CONTROLLER_CHANNEL_SET,
  DIRECT_REMOTE_BASE_CAPABILITIES,
  WEB_DIRECT_REMOTE_OPERATIONS,
  createDirectRemoteChild,
  directAuthorityId,
  directRemoteCapabilities,
} from '../direct-remote-child';
import { createWorkspacesCanopyClient } from '../workspaces-canopy-client';
import type {
  VoiceCallPeer,
  VoiceCallPeerEvents,
} from '@/lib/voice-mode/voice-call-peer';
import { effectiveDirectCapabilities } from '../direct-capabilities';
import { WEB_CAPABILITIES } from '../web-capabilities';
import { cloudCapabilitiesFor } from '../cloud-canopy-client';
import { dispatchRemoteShellCommand } from '../remote-shell-commands';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { alignShellToSessionViewModel } from '../shell-view-model';
import type { RemoteControlEntityEnvelope } from '@canopy/protocol/remote-control/shell';
import {
  applyRemoteControlEntity,
  emptyRemoteControlShellState,
} from '@/components/remote-control/remote-control-types';
import { canOpenAgentSentSender } from '@/components/remote-control/agent-sent-sender-access';
import { selectAppAdvisorWorkEntries } from '@/components/remote-control/remote-control-app-advisor-chat';
import { listScriptsForTarget } from '@/components/remote-control/remote-control-scripts-panel';
import { mergeChatShellStates } from '@/components/chat/chat-shell-state';
import { resolveChatCommandRoute } from '@/components/chat/chat-command-route';
import {
  shellStateFromFilesOnly,
  shellStateFromSessionViewModel,
} from '@/components/chat/use-direct-remote-control';
import { connectedFilesOnly } from '@/lib/remote-control-direct/owner-host';
import type { RemoteFilesOnlyFeature } from '@canopy/protocol/remote-control';

const C = REMOTE_IPC_CHANNELS;
const WEB_CAPABILITY_VALUES: Readonly<Record<string, unknown>> = {
  ...DIRECT_REMOTE_BASE_CAPABILITIES,
};
const NOW = '2026-11-08T00:00:00.000Z';
const RECOVERY_OPERATION_ID = '00000000-0000-4000-8000-000000007444';
const RECOVERY_TARGET = {
  workspaceId: 'single',
  operationId: RECOVERY_OPERATION_ID,
  revision: 'a'.repeat(64),
};
const PENDING_RECOVERY = [
  { operationId: RECOVERY_OPERATION_ID, confirmation: 'b'.repeat(64) },
];
const WORKTREE = { projectId: 'single', worktreeId: 'wt-a' };
const CHAT = { ...WORKTREE, chatId: 'chat-1' };
const SHELL_TARGET = { workspaceLocalId: 'single', worktreeLocalId: 'wt-a' };
const COWORK_CHAT = {
  localId: 'chat-s',
  projectLocalId: 'cowork',
  workEntryId: 'entry-1',
};

const STANDALONE_TARGET = {
  kind: 'standalone',
  projectLocalId: COWORK_CHAT.projectLocalId,
  chatId: COWORK_CHAT.localId,
};

type Reply = (...args: unknown[]) => unknown;
type Replies = Partial<Record<string, Reply>>;

const PROJECTS = {
  items: [
    {
      id: 'single',
      type: 'single-repo',
      repoPath: '/repos/single',
      worktrees: [
        {
          uuid: 'wt-a',
          displayName: 'wt-a',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        { uuid: 'wt-b', displayName: 'wt-b' },
      ],
    },
    {
      id: 'multi',
      type: 'multi-repo',
      worktrees: [
        { uuid: 'wt-a', displayName: 'wt-a' },
        { uuid: 'wt-b', displayName: 'wt-b' },
      ],
    },
  ],
};

const PLAN = {
  id: 'plan-1',
  projectId: 'single',
  worktreeId: 'wt-a',
  source: 'claude',
  title: 'Plan',
  content: 'body',
  reviewStatus: 'pending',
  updatedAt: NOW,
  latestRevisionNumber: 1,
  revisions: [
    {
      revisionNumber: 1,
      content: 'body',
      source: 'claude',
      reviewStatus: 'pending',
    },
  ],
};

const VISUAL_SHA = 'a'.repeat(64);
const VISUAL_REFERENCE = {
  version: 1,
  visualId: 'vis_00000000-0000-4000-8000-000000000000',
  artifactId: `sha256-v1-${VISUAL_SHA}`,
  byteLength: 4,
  sha256: VISUAL_SHA,
  mediaType: 'text/html',
  title: 'Visual',
  maxHeight: 400,
} as const;

const DELEGATION_TARGET = {
  kind: 'delegation',
  chatId: 'chat-1',
  delegationId: 'delegation-1',
  runGeneration: 1,
} as const;

const MODS_STATE: ClaudeModsState = {
  enabled: true,
  modsDisabled: false,
  authorityUnreadable: false,
};
const MODS_OFF: ClaudeModsUpdate = {
  action: 'set-mods-disabled',
  modsDisabled: true,
};

const BRANCH_TARGETS = {
  supported: true,
  branches: [
    {
      name: 'main',
      isRemote: false,
      isCurrent: true,
      isUsedByWorktree: false,
      hasLocalRef: true,
      hasRemoteRef: true,
    },
  ],
  defaultBranch: 'main',
};

const CUSTOM_BOT_ID = 'bot_01hzx3k7q8m2v4c6b9n0p1r5st';

const VOICE_CALL_ID = 'call_demo_0123456789';

function voiceCallOp(request: unknown): unknown {
  return typeof request === 'object' && request !== null && 'op' in request
    ? request.op
    : null;
}

function voiceCallReply(request: unknown): unknown {
  const op = voiceCallOp(request);
  if (op === 'capabilities')
    return { version: 2, available: true, iceServers: [], relayOnly: false };
  if (op === 'start')
    return {
      callId: VOICE_CALL_ID,
      answer: { type: 'answer', sdp: 'v=0 answer' },
      expiresAt: Date.parse(NOW) + 60_000,
    };
  return { ok: true };
}

const REPLIES: Replies = {
  [C.voiceCallSignal]: voiceCallReply,
  [C.botsList]: () => ({
    bots: [
      {
        botId: CUSTOM_BOT_ID,
        kind: 'custom',
        name: 'Scout',
        primaryChatId: 'primary-1',
      },
    ],
  }),
  [C.chatReadVisual]: () => ({
    data: 'PHA+',
    offset: 0,
    length: 3,
    byteLength: 4,
    sha256: VISUAL_SHA,
  }),
  [C.chatReadDelegationPage]: () => ({ ok: false, reason: 'unavailable' }),
  [C.chatReadDelegationContent]: () => ({ ok: false, reason: 'unavailable' }),
  [C.chatReadDelegationBlocks]: () => ({ ok: false, reason: 'unavailable' }),
  [C.claudeModsGet]: () => MODS_STATE,
  [C.claudeModsUpdate]: (): ClaudeModsUpdateResult => ({
    ok: true,
    state: { ...MODS_STATE, modsDisabled: true },
  }),
  [C.claudeModSurfaceCommand]: () => undefined,
  [C.projectsLoad]: () => PROJECTS,
  [C.homeListBranchTargets]: () => BRANCH_TARGETS,
  [C.worktreeRecoveryList]: () => ({ entries: [], check: 'ok' }),
  [C.worktreeRecoveryResolve]: () => ({
    status: 'hold-deleted',
    operationId: RECOVERY_OPERATION_ID,
  }),
  [C.worktreeRecoverySetAside]: () => ({
    status: 'refused',
    operationId: RECOVERY_OPERATION_ID,
    check: 'revision-changed',
  }),
  [C.worktreeRecoveryFinish]: () => ({
    status: 'refused',
    check: 'review-changed',
  }),
  [C.preferencesLoadOnboardingTips]: () => ({ dismissed: {} }),
  [C.preferencesLoadSuggestions]: () => ({ enabled: true, dismissed: {} }),
  [C.preferencesUpdateOnboardingTips]: () => ({ dismissed: {} }),
  [C.preferencesUpdateSuggestions]: () => ({ enabled: true, dismissed: {} }),
  [C.fileTreeRoots]: () => ({
    roots: [{ repoId: 'repo-1', repoName: 'Repo', absolutePath: '/root/' }],
  }),
  [C.fileTreeDirectory]: () => ({ entries: [] }),
  [C.fileIndexGet]: () => ({ repos: [{ repoId: 'repo-1', files: [] }] }),
  [C.fileReadContent]: () => ({
    kind: 'text',
    content: 'body',
    sizeBytes: 4,
    modifiedAtMs: 1_000,
    truncated: false,
  }),
  [C.fileReferenceResolve]: () => null,
  [C.activityFileDiff]: () => ({
    oldValue: 'a\n',
    newValue: 'b\n',
    filePath: 'src/App.ts',
    source: 'uncommitted',
    truncated: false,
    binary: false,
  }),
  [C.chatGetTranscriptPage]: () => ({
    messages: [],
    totalMessages: 0,
    transcriptRevision: 1,
  }),
  [C.chatCommand]: () => ({ commandId: 'c', revision: 1, outcome: 'applied' }),
  [C.trackedPlansGet]: () => PLAN,
  [C.trackedPlansUpdate]: () => PLAN,
  [C.pipelinesDiscoverProject]: () => ({
    success: true,
    data: [{ id: 'pipeline-1', filePath: '/wt/.canopy/p.yml' }],
  }),
  [C.pipelinesGet]: () => ({ success: true, data: { content: 'name: p' } }),
  [C.pipelinesExecute]: () => ({ success: true }),
  [C.pipelinesCancelExecution]: () => ({ success: true }),
  [C.worktreeGetPath]: () => '/wt',
  [C.repoDefaultCloneDir]: () => '/clones',
  [C.workspaceAddFromRemote]: () => ({ id: 'new-workspace' }),
  [C.worktreeCreate]: () => ({ id: 'wt-new', branchName: 'branch-new' }),
  [C.workspaceCreateWorktree]: () => ({ id: 'wt-new', branchName: 'b' }),
  [C.worktreeListRepoEntries]: () => [{ repoId: 'repo-1', repoName: 'One' }],
  [C.githubCommitAndPush]: () => ({
    failedRepos: [],
    agentResolutionRepos: [],
  }),
  [C.desktopSessionSnapshot]: () => ({
    workspaces: [],
    standaloneChats: [COWORK_CHAT],
  }),
  [C.workspaceLoadClaudeMd]: () => '# Instructions',
  [C.chatCancel]: () => ({ outcome: 'stop_requested' }),
  [C.chatGetState]: () => ({
    revision: 2,
    tabsFile: {
      tabs: [{ id: 'chat-1', transcript: { messageCount: 1 } }, { id: 'c2' }],
    },
  }),
  [C.modelRegistryGet]: () => ({ claude: [{ id: 'opus' }], codex: [] }),
  [C.workEntriesCreate]: () => ({ entry: { id: 'entry-2' } }),
  [C.workEntriesList]: () => ({
    entries: [{ id: 'entry-a', title: 'Trip', createdAt: NOW }],
  }),
  [C.chatSendMessage]: () => ({}),
  [C.editorListSlashCommands]: () => ({ commands: [] }),
  [C.editorListInvocables]: () => ({ commands: [] }),
  [C.editorResolveInvocable]: () => ({
    insertText: '/review ',
    invocationKey: 'review',
    enable: {
      ...WORKTREE,
      tabId: 'chat-1',
      pluginSelections: {},
      expectedPluginSelections: {},
    },
  }),
  [C.pluginCatalogList]: () => ({
    collections: [],
    skills: [],
    plugins: [],
    mcpServers: [],
  }),
  [C.pipelinesGetForWorktree]: () => ({ definition: {} }),
  [C.pipelinesListWorktreeExecutions]: () => ({ runs: [] }),
  [C.pipelinesGetWorktreeExecution]: () => ({ localId: 'exec-1' }),
  [C.pipelinesReadStepLog]: () => ({ success: true, data: [] }),
  [C.pipelinesResume]: () => ({ success: true }),
  [C.pipelinesRetryExecution]: () => ({ success: true }),
  [C.pipelinesRerunExecution]: () => ({ success: true }),
  [C.pipelinesCuratedImport]: () => ({ success: true, data: { id: 'p-9' } }),
  [C.appAdvisorWatcherDelete]: () => ({ ok: true }),
  [C.worktreeActivityEntities]: () => ({ entities: [] }),
  [C.scriptReadRunLog]: () => ({ lines: [] }),
  [C.hookChangePause]: () => ({ ok: true, pausedHookKeys: [] }),
  [C.appAdvisorSettingsView]: () => ({
    model: 'opus',
    instructions: '',
    availableModels: [],
  }),
  [C.appAdvisorSettingsPatch]: () => ({ ok: true }),
};

interface Observation {
  readonly operation: string;
  readonly channel: string;
  readonly via: 'transport' | 'refused';
  readonly args?: readonly unknown[];
}

interface Recorder {
  current: string;
  readonly observations: Observation[];
  readonly listeners: Map<string, Set<(...args: unknown[]) => void>>;
}

function newRecorder(current: string): Recorder {
  return { current, observations: [], listeners: new Map() };
}

function emit(recorder: Recorder, channel: string, payload: unknown): void {
  for (const listener of [...(recorder.listeners.get(channel) ?? [])])
    listener(payload);
}

function recordingTransport(recorder: Recorder): RemoteIpcTransport {
  const observe = (channel: string, args?: readonly unknown[]): void => {
    recorder.observations.push({
      operation: recorder.current,
      channel,
      via: 'transport',
      ...(args ? { args } : {}),
    });
  };
  return {
    invoke: (channel, ...args) => {
      observe(channel, args);
      if (!BROWSER_CONTROLLER_CHANNEL_SET.has(channel))
        return Promise.reject(new Error(`forbidden channel ${channel}`));
      if (!browserInvocationAllowed(channel, args))
        return Promise.reject(new Error(`forbidden arguments on ${channel}`));
      const reply = REPLIES[channel];
      return Promise.resolve(reply ? reply(...args) : undefined);
    },
    send: (channel) => {
      observe(channel);
    },
    on: (channel, listener) => {
      observe(channel);
      const set = recorder.listeners.get(channel) ?? new Set();
      set.add(listener);
      recorder.listeners.set(channel, set);
      return (): void => {
        set.delete(listener);
      };
    },
  };
}

function directComposite(
  recorder: Recorder,
  deliveryEditTokensSupported?: () => boolean,
) {
  const transport = recordingTransport(recorder);
  const child = createDirectRemoteChild({
    transport,
    appAdvisorTransport: transport,
    uploadFile: (fileName) => Promise.resolve(`/uploads/${fileName}`),
    settleSecretRequest: () => Promise.resolve({ accepted: true }),
    botsSupport: () => 'supported',
    botsArchiveSupport: () => 'supported',
    suggestedBotsSupported: () => true,
    botTriggersSupported: () => true,
    botSchedulesSupported: () => true,
    botWorkSupported: () => true,
    botModeSupported: () => true,
    botSignInsSupported: () => true,
    archiveScheduleImpactSupported: () => true,
    chatWorkflowRunsSupported: () => true,
    chatWorkflowAgentTranscriptsSupported: () => true,
    voiceCallsSupported: () => true,
    slackInterestTermsSupported: () => true,
    rootRelativeFilesSupported: () => true,
    ...(deliveryEditTokensSupported ? { deliveryEditTokensSupported } : {}),
    subscribeConnectionStatus: (handler) => {
      handler({ status: 'active', occurredAt: NOW });
      return (): void => undefined;
    },
    openExternalUrl: () => undefined,
  });
  const composite = createWorkspacesCanopyClient({
    cloud: null,
    remote: { authorityId: directAuthorityId('device-1'), client: child },
    isRemoteCommandEligible: () => true,
    createVoicePeer: fakeVoicePeer,
  });
  return { child, composite };
}

function fakeVoicePeer(events: VoiceCallPeerEvents): VoiceCallPeer {
  return {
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
  };
}

function opaque<T>(label: string): T {
  const value: unknown = { opaque: label };
  return value as T;
}

function args<T>(value: unknown): T {
  return value as T;
}

type QueryScenarios = {
  [K in QueryName]: readonly QueryMap[K]['args'][];
};
type CommandScenarios = {
  [K in CommandName]: readonly CommandMap[K]['args'][];
};
type EventScenarios = {
  [K in DomainEventName]: readonly (SubscriptionFilter | undefined)[];
};

const QUERY_SCENARIOS: QueryScenarios = {
  'worktree.baseBranches': [{ workspaceId: 'single' }],
  'catalog.invocables.list': [
    { workspaceLocalId: 'single', params: { chatId: 'chat-1' } },
  ],
  'delegation.lifetimeStatus': [args({ ...WORKTREE, chatId: 'chat-1' })],
  'repoRules.scan': [opaque('scan')],
  'repoRules.status': [opaque('status')],
  'repoRules.check': [opaque('check')],
  'repoRules.preview': [opaque('preview')],
  'editorSetup.presence': [opaque('presence')],
  'organization.inviteStatus': [opaque('invite')],
  'terminal.list': [args(WORKTREE)],
  'terminal.worktreeState.get': [args(WORKTREE)],
  'file.index': [args({ ...WORKTREE, fileRootLocalId: 'repo-1', q: 'a' })],
  'file.resolveLink': [args({ ...WORKTREE, href: 'src/App.ts' })],
  'session.snapshot': [args({})],
  'file.read': [
    args({ ...WORKTREE, fileRootLocalId: 'repo-1', relativePath: 'a.ts' }),
  ],
  'diff.read': [
    args({ workspaceId: 'single', worktreeId: 'wt-a', path: 'src/App.ts' }),
    args({ workspaceId: 'single', worktreeId: 'wt-a' }),
  ],
  'file.roots': [args(WORKTREE)],
  'file.directory': [args({ ...WORKTREE, repoId: 'repo-1', relativeDir: '' })],
  'chat.history': [
    args({
      scope: 'worktree',
      chatId: 'chat-1',
      workspaceLocalId: 'single',
      worktreeLocalId: 'wt-a',
      before: null,
    }),
  ],
  'plan.get': [args({ ...WORKTREE, planId: 'plan-1' })],
  'chat.checkFailedTurnRetry': [
    args({
      ...WORKTREE,
      chatId: 'chat-1',
      turnUserMessageId: 'user-1',
      noticeText: 'Failed',
    }),
  ],
  'chat.readVisual': [
    {
      ...CHAT,
      messageId: 'message-1',
      toolUseId: 'tool-1',
      reference: VISUAL_REFERENCE,
      offset: 0,
      limit: 4,
    },
  ],
  'chat.getTabSettings': [args({ chatId: 'chat-1' })],
  'workspace.claudeMd.get': [args({ workspaceId: 'single' })],
  'workspace.scripts.get': [args({ workspaceId: 'single' })],
  'appAdvisor.settings.get': [opaque('advisor')],
  'turnFeedback.list': [args({ clientChatId: 'chat-1' })],
  'account.installUpdateEmails.get': [args({})],
  'account.artifactShareEmails.get': [args({})],
  'orgProjects.catalog': [opaque('catalog')],
  'personalOrganization.projects': [opaque('projects')],
  'personalOrganization.operationStatus': [opaque('status')],
  'workspaceContext.get': [opaque('context')],
  'referencePreview.linearScope': [opaque('linear')],
  'referencePreview.linearTeams': [opaque('teams')],
  'referencePreview.linearIssue': [opaque('issue')],
  'referencePreview.issue': [opaque('tracker-issue')],
  'referencePreview.issueKeys': [opaque('tracker-keys')],
  'referencePreview.githubScope': [opaque('github')],
  'referencePreview.githubOrigin': [opaque('origin')],
  'referencePreview.github': [opaque('github')],
  'scriptActions.list': [args(WORKTREE)],
  'scriptActions.receipt': [args({ projectId: 'single', operationId: 'op-1' })],
  'onboardingTips.get': [args({})],
  'suggestions.get': [args({})],
  'claudeMods.get': [args({})],
  'editor.fileMentions': [
    args({ payload: { ...WORKTREE, query: 'a' } }),
    args({
      payload: {
        ...WORKTREE,
        selector: { repoId: 'repo-1', relativePath: 'src', kind: 'directory' },
      },
    }),
    args({
      payload: {
        ...WORKTREE,
        rebind: {
          sourceProjectId: 'single',
          sourceWorktreeId: 'wt-b',
          fileReferences: [],
        },
      },
    }),
  ],
  'editor.slashCommands': [args({ payload: WORKTREE })],
  'editor.invocables': [
    args({ payload: { target: { kind: 'worktree', ...CHAT } } }),
    args({
      payload: { target: STANDALONE_TARGET },
      target: {
        workspaceLocalId: COWORK_CHAT.projectLocalId,
        worktreeLocalId: COWORK_CHAT.workEntryId,
      },
    }),
  ],
  'editor.pluginCatalog': [args({ payload: WORKTREE })],
  'pipeline.get': [args({ payload: { ...WORKTREE, pipelineId: 'p-1' } })],
  'pipeline.executions': [args({ payload: WORKTREE })],
  'pipeline.execution': [
    args({ payload: { executionId: 'exec-1' }, target: SHELL_TARGET }),
    args({ payload: { executionId: 'exec-1' } }),
  ],
  'appAdvisor.chats': [args({}), args({ botId: CUSTOM_BOT_ID })],
  'worktree.activity': [args(WORKTREE)],
  'workEntries.archived': [
    args({
      payload: { projectLocalId: 'single', offset: 0 },
      target: { workspaceLocalId: 'single' },
    }),
  ],
  'cloneJobs.list': [{}],
  'installedItems.listStatus': [{}, { context: { kind: 'personal' } }],
  'providerUsage.get': [{}, { workspaceLocalId: 'single' }],
  'orgProjects.findRepositoryOwner': [
    { remoteUrl: 'https://github.com/acme/app.git' },
  ],
};

const COMMAND_SCENARIOS: CommandScenarios = {
  'claudeMods.surfaceCommand': [
    args({ ...CHAT, command: { kind: 'pane-close', paneId: 'pane-1' } }),
  ],
  'delegation.extendLifetimeLimit': [args({ ...WORKTREE, chatId: 'c' })],
  'providerUsage.refresh': [
    { provider: 'claude', workspaceLocalId: 'single' },
    { provider: 'codex' },
  ],
  'models.refresh': [{ workspaceLocalId: 'single' }],
  'cloneJobs.cancel': [{ jobId: 'job-1' }],
  'cloneJobs.dismiss': [{ jobId: 'job-1' }],
  'installedItems.setStatus': [
    {
      target: { kind: 'plugin', marketplaceId: 'acme', pluginName: 'lint' },
      status: 'disabled',
    },
    {
      target: { kind: 'plugin', marketplaceId: 'acme', pluginName: 'lint' },
      status: 'available',
      context: { kind: 'personal' },
    },
  ],
  'installedItems.uninstall': [
    { target: { kind: 'plugin', marketplaceId: 'acme', pluginName: 'lint' } },
  ],
  'plugins.install': [{ marketplaceId: 'acme', pluginName: 'lint' }],
  'plugins.installBuiltIn': [
    {
      marketplaceId: 'curated/cloud',
      pluginName: 'notes',
      providers: ['claude', 'codex'],
    },
  ],
  'repoRules.apply': [opaque('apply')],
  'sidebar.itemGroups.create': [
    args({ scope: { workspaceLocalId: 'single' } }),
  ],
  'sidebar.itemGroups.update': [
    args({ scope: { workspaceLocalId: 'single' } }),
  ],
  'sidebar.itemGroups.ungroup': [
    args({ scope: { workspaceLocalId: 'single' } }),
  ],
  'sidebar.itemGroups.moveItem': [
    args({ scope: { workspaceLocalId: 'single' } }),
  ],
  'sidebar.itemGroups.moveGroup': [
    args({ scope: { workspaceLocalId: 'single' } }),
  ],
  'terminal.spawn': [args(WORKTREE)],
  'terminal.attach': [args({ terminalId: 't1' })],
  'terminal.write': [args({ terminalId: 't1', data: 'x' })],
  'terminal.resize': [args({ terminalId: 't1', cols: 1, rows: 1 })],
  'terminal.kill': [args({ terminalId: 't1' })],
  'terminal.restore': [args({ terminalId: 't1' })],
  'terminal.worktreeState.save': [args(WORKTREE)],
  'file.create': [args({ ...WORKTREE, fileRootLocalId: 'repo-1' })],
  'file.mkdir': [args({ ...WORKTREE, fileRootLocalId: 'repo-1' })],
  'file.rename': [args({ ...WORKTREE, fileRootLocalId: 'repo-1' })],
  'file.delete': [args({ ...WORKTREE, fileRootLocalId: 'repo-1' })],
  'session.end': [args({})],
  'chat.persistTabSettings': [
    args({
      chatId: 'chat-1',
      scope: 'worktree',
      workspaceLocalId: 'single',
      worktreeLocalId: 'wt-a',
      settings: { planMode: false },
    }),
    args({
      chatId: 'chat-2',
      scope: 'standalone',
      workspaceLocalId: 'cowork',
      settings: { planMode: false },
    }),
  ],
  'chat.queue.cancel': [args({ ...WORKTREE, chatId: 'chat-1' })],
  'chat.queue.edit': [args({ ...WORKTREE, chatId: 'chat-1' })],
  'chat.queue.force': [args({ ...WORKTREE, chatId: 'chat-1' })],
  'chat.queue.move': [
    args({ ...WORKTREE, chatId: 'c', entryId: 'e1', beforeEntryId: 'e2' }),
    args({ ...WORKTREE, chatId: 'c', entryId: 'e1', beforeEntryId: null }),
  ],
  'chat.queue.steer': [args({ ...WORKTREE, chatId: 'c', entryId: 'e' })],
  'chat.inputDelivery': [
    args({
      ...WORKTREE,
      chatId: 'chat-1',
      rowId: 'row',
      rowRevision: 1,
      action: 'dismiss',
    }),
  ],
  'chat.queue.set_edit_lock': [args({ ...WORKTREE, chatId: 'chat-1' })],
  'file.save': [args({ ...WORKTREE, fileRootLocalId: 'repo-1' })],
  'activity.setSectionOrder': [
    args({ workspaceLocalId: 'single', order: ['plans'] }),
  ],
  'activity.stopBackgroundTask': [
    args({ ...WORKTREE, chatId: 'chat-1', taskId: 'task-1' }),
  ],
  'workspace.create': [
    args({ kind: 'remote-clone', remoteUrl: 'https://example.com/r.git' }),
  ],
  'workspace.update': [args({ workspaceId: 'single', name: 'Renamed' })],
  'workspace.setArchiveRetention': [
    args({ workspaceId: 'single', archiveRetentionDays: 14 }),
  ],
  'workspace.delete': [
    args({ workspaceId: 'single' }),
    args({ workspaceId: 'multi' }),
    args({ workspaceId: 'single', supersedeInterruptedDeletion: 'op-1' }),
    args({ workspaceId: 'multi', supersedeInterruptedDeletion: 'op-1' }),
    args({ workspaceId: 'single', discardPendingRecovery: PENDING_RECOVERY }),
    args({ workspaceId: 'multi', discardPendingRecovery: PENDING_RECOVERY }),
  ],
  'lifecycleJournal.inspect': [args({})],
  'lifecycleJournal.quarantine': [opaque('quarantine')],
  'worktree.recovery.list': [args({ workspaceId: 'single' })],
  'worktree.recovery.resolve': [
    args({ ...RECOVERY_TARGET, action: 'delete-hold' }),
  ],
  'worktree.recovery.finish': [args(RECOVERY_TARGET)],
  'worktree.recovery.setAside': [args(RECOVERY_TARGET)],
  'worktree.discard.describe': [
    args({ workspaceId: 'single' }),
    args({
      workspaceId: 'single',
      worktreeId: 'wt-a',
      recovery: { intent: 'delete', expectedCreatedAt: NOW },
    }),
    args({ workspaceId: 'single', worktreeId: 'wt-a', retainedArchives: true }),
  ],
  'worktree.discard': [
    args({ workspaceId: 'single' }),
    args({ workspaceId: 'single', worktreeId: 'wt-a', retainedArchives: true }),
  ],
  'workspace.delete.discard.describe': [
    args({ workspaceId: 'multi' }),
    args({ workspaceId: 'multi', retainedArchives: true }),
  ],
  'workspace.reorder': [
    args({ activeWorkspaceId: 'single', overWorkspaceId: 'multi' }),
  ],
  'worktree.create': [
    args({ workspaceId: 'single' }),
    args({ workspaceId: 'multi', baseWorktreeId: 'wt-a', forkOpenTabs: true }),
  ],
  'worktree.update': [
    args({
      workspaceId: 'single',
      worktreeId: 'wt-a',
      label: 'Label',
      hidden: true,
    }),
  ],
  'worktree.archive': [
    args({ workspaceId: 'single', worktreeId: 'wt-a' }),
    args({ workspaceId: 'multi', worktreeId: 'wt-b' }),
  ],
  'worktree.reorder': [
    args({
      workspaceId: 'single',
      activeWorktreeId: 'wt-a',
      overWorktreeId: 'wt-b',
    }),
  ],
  'workspace.claudeMd.save': [args({ workspaceId: 'single', content: '#' })],
  'workspace.scripts.save': [args({ workspaceId: 'single' })],
  'appAdvisor.settings.save': [opaque('advisor')],
  'script.run': [
    args({
      target: 'workspace-repo',
      scriptName: 'dev',
      workspaceId: 'multi',
      worktreeId: 'wt-a',
      repoId: 'repo-1',
    }),
  ],
  'script.cancel': [args({ ...WORKTREE, scriptKey: 'key' })],
  'hook.run': [
    args({
      target: 'project',
      triggerName: 'pre',
      projectId: 'single',
      worktreeId: 'wt-a',
    }),
  ],
  'hook.cancel': [args({ ...WORKTREE, hookKey: 'key' })],
  'pipeline.run': [args({ ...WORKTREE, pipelineId: 'pipeline-1' })],
  'pipeline.cancel': [args({ executionId: 'exec-1' })],
  'pr.action': [
    args({
      workspaceLocalId: 'single',
      worktreeLocalId: 'wt-a',
      action: 'commit_and_push',
      commitMessage: 'msg',
    }),
    args({
      workspaceLocalId: 'single',
      worktreeLocalId: 'wt-a',
      action: 'push',
    }),
    args({
      workspaceLocalId: 'single',
      worktreeLocalId: 'wt-a',
      action: 'pull',
    }),
    args({
      workspaceLocalId: 'single',
      worktreeLocalId: 'wt-a',
      action: 'merge',
    }),
  ],
  'pr.create': [args({ workspaceLocalId: 'single' })],
  'pr.refresh': [args({ workspaceLocalId: 'single', worktreeLocalId: 'wt-a' })],
  'plan.update': [
    args({ ...WORKTREE, planId: 'plan-1', reviewStatus: 'approved' }),
  ],
  'sourceRepository.star': [opaque('star')],
  'turnFeedback.rate': [args({ clientChatId: 'chat-1' })],
  'turnFeedback.detail': [opaque('detail')],
  'turnFeedback.clear': [opaque('clear')],
  'account.installUpdateEmails.set': [args({ enabled: true })],
  'account.artifactShareEmails.set': [args({ enabled: true })],
  'orgProjects.setPreference': [opaque('preference')],
  'orgProjects.setupStart': [opaque('setup')],
  'orgProjects.setupCancel': [opaque('cancel')],
  'personalOrganization.upgrade': [opaque('upgrade')],
  'personalOrganization.convertProjects': [opaque('convert')],
  'organization.invite': [opaque('invite')],
  'workspaceContext.set': [opaque('context')],
  'scriptActions.rescan': [args(WORKTREE)],
  'scriptActions.review': [
    args({
      ...WORKTREE,
      entries: [{ id: 'action-1', revision: 'rev-1' }],
      decision: 'approve',
    }),
  ],
  'scriptActions.setShortcut': [
    args({ ...WORKTREE, id: 'action-1', accelerator: null }),
  ],
  'scriptActions.setPinned': [
    args({ ...WORKTREE, id: 'action-1', pinned: true }),
  ],
  'scriptActions.enableShellAliasScan': [args(WORKTREE)],
  'onboardingTips.update': [opaque('tips')],
  'suggestions.update': [opaque('suggestions')],
  'claudeMods.update': [MODS_OFF],
  'chat.attachments.upload': [
    args({
      workspaceLocalId: 'single',
      chatId: 'chat-1',
      fileName: 'notes.txt',
      mediaType: 'text/plain',
      bytes: new Uint8Array([1]),
      contentSha256: 'a'.repeat(64),
    }),
  ],
  'chat.attachments.delete': [
    args({ workspaceLocalId: 'single', chatId: 'chat-1', attachmentId: 'a-1' }),
  ],
  'chat.secretRequest.settle': [
    args({
      workspaceLocalId: 'single',
      action: 'provide',
      requestId: '5b1f0f2e-4d8a-4c1e-9b3a-2f6d7e8c9a01',
      values: { API_TOKEN: 'canary-value' },
      useHeld: [],
    }),
    args({
      workspaceLocalId: 'single',
      action: 'decline',
      requestId: '5b1f0f2e-4d8a-4c1e-9b3a-2f6d7e8c9a01',
    }),
  ],
  'chat.send': [
    args({ payload: { ...CHAT, text: 'Hi' } }),
    args({ payload: { ...WORKTREE, text: 'Hi' } }),
    args({
      payload: {
        ...CHAT,
        text: 'Hi',
        cloudAttachments: [
          { attachmentId: 'a', filename: 'f.txt', mediaType: 'text/plain' },
        ],
      },
    }),
    args({
      payload: {
        ...CHAT,
        text: 'Hi',
        cloudAttachments: [{ attachmentId: 'direct-upload-1' }],
      },
    }),
  ],
  'chat.cancel': [
    args({ payload: CHAT }),
    args({
      payload: { chatId: 'chat-1', withdrawFirstMessage: true },
      target: SHELL_TARGET,
    }),
    args({
      payload: {
        chatId: 'chat-1',
        withdrawFirstMessage: true,
        firstMessageWithdrawalMode: 'dismiss',
      },
      target: SHELL_TARGET,
    }),
  ],
  'chat.cancelTurn': [args({ payload: { ...CHAT, turnId: 'turn-1' } })],
  'chat.createTab': [
    args({ payload: CHAT }),
    args({ payload: { ...CHAT, model: 'opus' } }),
  ],
  'chat.closeTab': [args({ payload: CHAT })],
  'chat.resolvePlanExit': [
    args({
      ...WORKTREE,
      chatId: 'chat-1',
      approval: { requestId: 'request-1', planId: 'plan-1', revisionNumber: 1 },
    }),
  ],
  'chat.retryFailedTurn': [
    args({
      ...WORKTREE,
      chatId: 'chat-1',
      turnUserMessageId: 'user-1',
      noticeText: 'Failed',
    }),
  ],
  'chat.setModel': [
    args({ payload: { ...CHAT, model: 'opus' } }),
    args({ payload: { ...CHAT, selectionMode: 'auto' } }),
  ],
  'chat.setThinkingLevel': [
    args({ payload: { ...CHAT, thinkingLevel: 'high' } }),
    args({ payload: { ...CHAT, thinkingLevel: 'default' } }),
  ],
  'chat.setPlanMode': [args({ payload: { ...CHAT, planMode: true } })],
  'chat.setFastMode': [args({ payload: { ...CHAT, fastMode: true } })],
  'chat.setPluginSelections': [
    args({ payload: { ...CHAT, selections: {} } }),
    args({
      payload: {
        ...CHAT,
        selections: {},
        basedOnChatPlugins: { pluginSelections: {} },
      },
    }),
  ],
  'chat.answerQuestion': [
    args({ payload: { ...CHAT, requestId: 'q-1', answers: [] } }),
  ],
  'chat.dismissQuestion': [args({ payload: { ...CHAT, requestId: 'q-1' } })],
  'chat.markRead': [
    args({ payload: { scope: 'worktree', ...CHAT, lastMessageId: null } }),
    args({
      payload: {
        scope: 'standalone',
        projectLocalId: 'cowork',
        chatId: 'chat-s',
        lastMessageId: null,
      },
    }),
  ],
  'chat.setUnread': [
    args({ payload: { scope: 'worktree', ...CHAT, unread: true } }),
    args({
      payload: {
        scope: 'standalone',
        projectLocalId: 'cowork',
        chatId: 'chat-s',
        unread: false,
      },
    }),
  ],
  'standaloneChat.send': [
    args({
      payload: {
        projectLocalId: 'cowork',
        chatId: 'chat-s',
        message: 'Hi',
        model: 'opus',
      },
    }),
    args({
      payload: { projectLocalId: 'cowork', chatId: 'chat-new', message: 'Hi' },
    }),
  ],
  'standaloneChat.create': [
    args({ payload: { projectLocalId: 'cowork', chatId: 'chat-new' } }),
  ],
  'standaloneChat.archive': [
    args({
      payload: {
        projectLocalId: 'cowork',
        chatId: 'chat-s',
        workEntryId: 'entry-1',
      },
    }),
  ],
  'standaloneChat.cancel': [
    args({ payload: { projectLocalId: 'cowork', chatId: 'chat-s' } }),
  ],
  'standaloneChat.setModel': [
    args({
      payload: { projectLocalId: 'cowork', chatId: 'chat-s', model: 'opus' },
    }),
  ],
  'standaloneChat.setPluginSelections': [
    args({
      payload: { projectLocalId: 'cowork', chatId: 'chat-s', selections: {} },
    }),
  ],
  'appAdvisor.send': [
    args({ payload: { workEntryId: 'entry-a', chatId: 'chat-1', text: 'Hi' } }),
    args({ payload: { chatId: 'chat-1', text: 'Hi' } }),
    args({ payload: { text: 'Hi', model: 'opus' } }),
  ],
  'appAdvisor.cancel': [args({ payload: { chatId: 'chat-1' } })],
  'appAdvisor.setModel': [
    args({ payload: { chatId: 'chat-1', model: 'opus' } }),
  ],
  'appAdvisor.createTab': [
    args({ payload: { chatId: 'chat-9', workEntryId: 'entry-a' } }),
    args({ payload: { chatId: 'chat-10' } }),
  ],
  'appAdvisor.answerQuestion': [
    args({
      payload: {
        chatId: 'chat-1',
        requestId: 'q-1',
        answers: [{ question: 'Which?', selectedOptions: ['A'] }],
      },
    }),
  ],
  'appAdvisor.dismissQuestion': [
    args({ payload: { chatId: 'chat-1', requestId: 'q-2' } }),
  ],
  'editor.resolveInvocable': [
    args({
      payload: { target: { kind: 'worktree', ...CHAT }, entryId: 'entry-1' },
    }),
    args({
      payload: { target: STANDALONE_TARGET, entryId: 'entry-1' },
      target: {
        workspaceLocalId: COWORK_CHAT.projectLocalId,
        worktreeLocalId: COWORK_CHAT.workEntryId,
      },
    }),
  ],
  'pipeline.resume': [args({ payload: { executionId: 'exec-1' } })],
  'pipeline.retry': [args({ payload: { executionId: 'exec-1' } })],
  'pipeline.rerun': [args({ payload: { executionId: 'exec-1' } })],
  'pipeline.requestLog': [
    args({ payload: { executionId: 'exec-1', jobId: 'j', stepId: 's' } }),
  ],
  'pipeline.installCurated': [
    args({ payload: { key: 'review', expectedContentHash: 'f'.repeat(64) } }),
  ],
  'script.requestLog': [
    args({ payload: { scriptKey: 'project:dev' }, target: SHELL_TARGET }),
  ],
  'hook.pause': [
    args({ payload: { ...WORKTREE, hookKey: 'lint' } }),
    args({ payload: { ...WORKTREE, all: true } }),
  ],
  'hook.resume': [
    args({ payload: { ...WORKTREE, hookKey: 'lint' } }),
    args({ payload: { ...WORKTREE, all: true } }),
  ],
  'plan.delete': [args({ payload: { ...WORKTREE, planId: 'plan-1' } })],
  'summary.refresh': [args({ payload: WORKTREE })],
  'watcher.delete': [
    args({ payload: { watcherId: 'w-1', notifySubscriber: false } }),
  ],
};

const EVENT_SCENARIOS: EventScenarios = {
  'claudeMods.surface': [undefined, { ...WORKTREE, chatLocalId: 'chat-1' }],
  'terminal.output': [WORKTREE],
  'terminal.exit': [undefined],
  'terminal.running-changed': [undefined],
  'connection.status': [undefined],
  'session.snapshot-stale': [undefined],
  'onboardingTips.changed': [undefined],
  'chat.message': [{ chatLocalId: 'chat-1' }],
  'chat.transientRetry': [{ chatLocalId: 'chat-1' }],
  'chat.gatewayTurnFailed': [{ chatLocalId: 'chat-1' }],
  'workspace-context.changed': [undefined],
  'org-projects.changed': [undefined],
  'org-projects.setup-progress': [undefined],
  'delegation.lifetimeChanged': [undefined, WORKTREE],
  'scriptActions.changed': [undefined],
  'cloneJobs.changed': [undefined],
  'installedItems.changed': [undefined],
  'appAdvisor.changed': [undefined],
  'worktree.activityChanged': [undefined, WORKTREE],
};

function entryFor(operation: string): RemoteOperationChannels | undefined {
  const tables: readonly Readonly<Record<string, RemoteOperationChannels>>[] = [
    REMOTE_QUERY_CHANNELS,
    REMOTE_COMMAND_CHANNELS,
    REMOTE_EVENT_CHANNELS,
    REMOTE_MEMBER_CHANNELS,
  ];
  for (const table of tables) {
    const entry = table[operation];
    if (entry) return entry;
  }
  return undefined;
}

function hiddenOnWeb(operation: string, channel: string): boolean {
  const entry = entryFor(operation);
  if (!entry) return false;
  const anywhere = remoteOperationChannelUse(entry);
  const onWeb = remoteOperationChannelUse(entry, WEB_CAPABILITY_VALUES);
  const listed = (use: typeof anywhere): boolean =>
    [...use.invoke, ...use.listen].some((each) => each === channel);
  return listed(anywhere) && !listed(onWeb);
}

async function runEverything(): Promise<Recorder> {
  const recorder = newRecorder('');
  const { child, composite } = directComposite(recorder);
  const refused = (operation: string, error: unknown): void => {
    if (error instanceof RemoteIpcChannelUnauthorizedError)
      recorder.observations.push({
        operation,
        channel: error.channel,
        via: 'refused',
      });
  };
  const subscribe = child.subscribe.bind(child);
  child.subscribe = (name, handler, filter) => {
    try {
      return subscribe(name, handler, filter);
    } catch (error) {
      refused(recorder.current, error);
      throw error;
    }
  };
  const queryNames = Object.keys(QUERY_SCENARIOS).filter(
    (name): name is QueryName => name in QUERY_SCENARIOS,
  );
  for (const name of queryNames) {
    for (const scenario of QUERY_SCENARIOS[name]) {
      recorder.current = name;
      await composite.query(name, scenario).catch((error: unknown) => {
        refused(name, error);
      });
    }
  }
  recorder.current = 'appAdvisor.changed';
  const stopQuestions = composite.subscribe(
    'appAdvisor.changed',
    () => undefined,
  );
  for (const requestId of ['q-1', 'q-2'])
    emit(recorder, C.appAdvisorToolRequest, {
      requestId,
      kind: 'ask_user_question',
      chatId: 'chat-1',
      question: { question: 'Which?', options: ['A'] },
    });
  emit(recorder, C.appAdvisorToolRequest, {
    requestId: 'q-3',
    kind: 'show_files',
    originChatTabId: 'chat-1',
  });
  emit(recorder, C.appAdvisorToolRequestCancelled, { requestId: 'q-3' });
  const commandNames = Object.keys(COMMAND_SCENARIOS).filter(
    (name): name is CommandName => name in COMMAND_SCENARIOS,
  );
  for (const name of commandNames) {
    for (const scenario of COMMAND_SCENARIOS[name]) {
      recorder.current = name;
      await composite.command(name, scenario).catch((error: unknown) => {
        refused(name, error);
      });
    }
  }
  stopQuestions();
  const eventNames = Object.keys(EVENT_SCENARIOS).filter(
    (name): name is DomainEventName => name in EVENT_SCENARIOS,
  );
  for (const name of eventNames) {
    for (const filter of EVENT_SCENARIOS[name]) {
      recorder.current = name;
      const before = recorder.observations.length;
      composite.subscribe(name, () => undefined, filter)();
      if (name === 'chat.gatewayTurnFailed') {
        expect(recorder.observations).toHaveLength(before);
      }
    }
  }
  recorder.current = 'transcripts';
  const signal = new AbortController().signal;
  const source = {
    scope: { workspaceId: 'single', worktreeId: 'wt-a', chatId: 'chat-1' },
  };
  const content = {
    ...source,
    target: DELEGATION_TARGET,
    messageId: 'message-1',
    blockOrdinal: 0,
    field: 'output',
    offset: 0,
    limit: 64,
  } as const;
  await composite.transcripts?.delegationPage(
    { ...source, target: DELEGATION_TARGET },
    signal,
  );
  await composite.transcripts?.content(content, signal);
  await composite.transcripts?.content(
    { ...content, fieldSource: 'logical' },
    signal,
  );
  await composite.transcripts?.blocks(
    { ...source, target: DELEGATION_TARGET, messageId: 'message-1', limit: 8 },
    signal,
  );
  const before = recorder.observations.length;
  await composite.transcripts?.content(
    { ...content, target: { kind: 'primary', chatId: 'chat-1' } },
    signal,
  );
  expect(recorder.observations.length).toBe(before);
  recorder.current = 'sharedMultiRepo';
  expect(composite.sharedMultiRepo).toBeUndefined();
  recorder.current = 'bots';
  const bots = child.bots;
  if (!bots) throw new Error('missing bots');
  await bots.list();
  await bots.archive({ botId: CUSTOM_BOT_ID });
  await bots.archiveProgress({ botId: CUSTOM_BOT_ID });
  await bots.unarchive({ botId: CUSTOM_BOT_ID });
  await bots.suggestedBots?.({
    organizationId: 'org-1',
    expectedAccountId: 'account-1',
  });
  bots.subscribe(() => undefined)();
  await bots.botTriggers?.(CUSTOM_BOT_ID);
  await bots.botSchedules?.(CUSTOM_BOT_ID);
  await bots.botWork?.(CUSTOM_BOT_ID);
  await bots.botMode?.(CUSTOM_BOT_ID);
  await bots.botSignIns?.(CUSTOM_BOT_ID);
  await bots.resolveBotSignIn?.(
    {
      itemId: 'bot_sign_in_0b8a3c1e-5d2f-4a6b-9c7d-1e2f3a4b5c6d',
      botId: CUSTOM_BOT_ID,
      origin: 'https://mail.example.com',
      lastAt: '2026-11-08T00:00:00.000Z',
      runTitle: null,
    },
    'dismissed',
  );
  recorder.current = 'archiveScheduleImpact';
  const archiveImpact = composite.archiveScheduleImpact;
  if (!archiveImpact?.supports('demo-project'))
    throw new Error('missing archiveScheduleImpact');
  await archiveImpact
    .list({
      projectId: 'demo-project',
      worktreeId: 'demo-main',
      chatIds: ['chat-1'],
    })
    .catch(() => undefined);
  await archiveImpact
    .list({ projectId: 'demo-project', worktreeId: 'demo-main' })
    .catch(() => undefined);
  recorder.current = 'workflowRuns';
  const scope = {
    workspaceId: 'demo-project',
    worktreeId: 'demo-main',
    chatId: 'chat-1',
  };
  if (!composite.workflowRuns?.supports(scope))
    throw new Error('missing workflowRuns');
  await composite.workflowRuns.read(scope, 'wf_demo');
  recorder.current = 'workflowAgentTranscripts';
  if (!composite.workflowRuns.agentTranscripts?.supports(scope))
    throw new Error('missing workflowAgentTranscripts');
  await composite.workflowRuns.agentTranscripts.read(
    scope,
    'wf_demo',
    'agent-1',
  );
  recorder.current = 'slackInterestTerms';
  if (!composite.slackInterestTerms?.supports())
    throw new Error('missing slackInterestTerms');
  await composite.slackInterestTerms.list({ kind: 'orchestrator' });
  await composite.slackInterestTerms.list({
    kind: 'bot',
    botId: 'bot_01jabcdefghjkmnpqrstvwxyz0',
  });
  await composite.slackInterestTerms.remove({ kind: 'orchestrator' }, '#12544');
  recorder.current = 'voiceCalls';
  const voiceTarget = {
    projectId: 'demo-project',
    worktreeId: 'demo-main',
    chatId: 'chat-1',
  };
  const voiceMode = composite.voiceMode;
  if (!voiceMode?.offers(voiceTarget)) throw new Error('missing voiceMode');
  voiceMode.start({ key: 'voice', target: voiceTarget });
  const iceSent = (): boolean =>
    recorder.observations.some(
      (entry) =>
        entry.channel === C.voiceCallSignal &&
        voiceCallOp(entry.args?.[0]) === 'ice',
    );
  for (let tick = 0; tick < 200 && !iceSent(); tick += 1)
    await Promise.resolve();
  if (!iceSent()) throw new Error('voice mode never started its call');
  voiceMode.setMuted(true);
  voiceMode.stop();
  recorder.current = 'harnessSetup';
  const setup = composite.harnessSetup;
  if (!setup) throw new Error('missing harnessSetup');
  const operationId = '00000000-0000-4000-8000-000000000001';
  const settle = (call: Promise<unknown>): Promise<unknown> =>
    call.catch(() => undefined);
  await settle(setup.antigravity.status());
  await settle(setup.antigravity.install(operationId));
  await settle(setup.antigravity.cancel(operationId));
  for (const runtime of [setup.cursor, setup.copilot, setup.opencode]) {
    await settle(runtime.status());
    await settle(runtime.connect());
    await settle(runtime.cancel());
    await settle(runtime.disconnect());
  }
  await settle(setup.cursor.account());
  await settle(setup.cursor.changeAccount('change'));
  await settle(setup.copilot.account());
  await settle(setup.copilot.changeAccount());
  await settle(setup.providerAuth.status('claude'));
  await settle(setup.providerAuth.status('codex', { forceRefresh: true }));
  await settle(setup.codexLogin.startDeviceCode({ confirmPause: true }));
  await settle(setup.codexLogin.cancel());
  await settle(setup.codexLogin.retryVerification());
  await settle(setup.signIn.start('claude'));
  await settle(setup.signIn.submitLine('session-1', 'code-123'));
  await settle(setup.signIn.stop('session-1'));
  for (const off of [
    setup.antigravity.onProgress(() => undefined),
    setup.cursor.onProgress(() => undefined),
    setup.copilot.onProgress(() => undefined),
    setup.opencode.onProgress(() => undefined),
    setup.codexLogin.onState(() => undefined),
    setup.signIn.onOutput(() => undefined),
    setup.signIn.onExit(() => undefined),
  ])
    off();
  await new Promise((resolve) => setTimeout(resolve, 0));
  return recorder;
}

describe('browser controller allowlist (golden)', () => {
  it('is the derivation of every operation the composite routes to the direct child', () => {
    expect([...BROWSER_CONTROLLER_CHANNELS].sort()).toEqual(
      deriveRemoteIpcChannels({
        operations: WEB_DIRECT_REMOTE_OPERATIONS,
        capabilities: WEB_CAPABILITY_VALUES,
      }),
    );
    expect(new Set(BROWSER_CONTROLLER_CHANNELS).size).toBe(
      BROWSER_CONTROLLER_CHANNELS.length,
    );
  });

  it('sends harness setup channels only arguments a browser is allowed (gap 1 of CAN-6718)', async () => {
    const recorder = await runEverything();
    const harness = recorder.observations.filter(
      (each) =>
        each.operation === 'harnessSetup' &&
        each.via === 'transport' &&
        each.args !== undefined,
    );
    expect(harness.length).toBeGreaterThan(20);
    for (const each of harness)
      expect([
        each.channel,
        browserInvocationAllowed(each.channel, each.args ?? []),
      ]).toEqual([each.channel, true]);
    const argsOf = (channel: string): unknown[] =>
      harness
        .filter((each) => each.channel === channel)
        .map((each) => each.args);
    expect(argsOf(C.codexLoginStart)).toEqual([
      [{ confirmPause: true, method: 'chatgptDeviceCode' }],
    ]);
    expect(argsOf(C.authTerminalWrite)).toEqual([
      [{ sessionId: 'session-1', data: 'code-123\r' }],
    ]);
    expect(argsOf(C.cursorConnectionConnect)).toEqual([[{ signInLink: true }]]);
    const reached = new Set(recorder.observations.map((each) => each.channel));
    expect(reached.has('codex-login:open-browser')).toBe(false);
    expect(reached.has('auth-terminal:resize')).toBe(false);
    const refusedCalls: readonly (readonly [string, readonly unknown[]])[] = [
      [C.codexLoginStart, [{ confirmPause: true, method: 'chatgpt' }]],
      [
        C.codexLoginStart,
        [{ confirmPause: true, method: 'chatgptDeviceCode', extra: 1 }],
      ],
      [C.authTerminalStart, [{ provider: 'github', cols: 80, rows: 24 }]],
      [C.authTerminalStart, [{ provider: 'codex', cols: 80, rows: 24 }]],
      [C.authTerminalStart, [{ provider: 'claude', cols: 0, rows: 24 }]],
      [C.authTerminalWrite, [{ sessionId: 's', data: 'code' }]],
      [C.authTerminalWrite, [{ sessionId: 's', data: '\u0003' }]],
      [C.authTerminalWrite, [{ sessionId: 's', data: 'a\rb\r' }]],
      [C.authTerminalWrite, [{ sessionId: 's', data: '\u001b[A\r' }]],
      [C.authTerminalStop, [{ sessionId: 's', extra: true }]],
      [C.cursorConnectionChangeAccount, ['sign-out']],
      [C.cursorConnectionConnect, [{}]],
      [C.cursorConnectionConnect, []],
      [C.cursorConnectionConnect, [{ signInLink: true, extra: 1 }]],
      [C.cursorConnectionChangeAccount, ['change']],
      [C.antigravityRuntimeInstall, ['../not-an-id']],
      [C.settingsClaudeAuthStatus, [{ forceRefresh: true, other: 1 }]],
    ];
    for (const [channel, refusedArgs] of refusedCalls)
      expect([channel, browserInvocationAllowed(channel, refusedArgs)]).toEqual(
        [channel, false],
      );
    expect(
      hasExactKeys({ cols: 1, provider: 'x', rows: 1 }, [
        'provider',
        'rows',
        'cols',
      ]),
    ).toBe(true);
    expect(
      hasExactKeys({ 'cols,provider': 'claude', rows: 30 }, [
        'cols',
        'provider',
        'rows',
      ]),
    ).toBe(false);
    expect(
      hasExactKeys({ 'confirmPause,method': true }, ['confirmPause', 'method']),
    ).toBe(false);
    expect(
      hasExactKeys({ data: 'a', sessionId: 's', extra: 1 }, [
        'data',
        'sessionId',
      ]),
    ).toBe(false);
  });

  it('sends the CAN-7433 reads and refresh only their exact arguments', async () => {
    const recorder = await runEverything();
    const argsOf = (channel: string): unknown[] =>
      recorder.observations
        .filter((each) => each.via === 'transport' && each.channel === channel)
        .map((each) => each.args);
    const ownerArgs = argsOf(C.orgProjectsFindRepositoryOwner);
    expect(ownerArgs).toEqual([
      [{ remoteUrl: 'https://github.com/acme/app.git' }],
    ]);
    for (const each of ownerArgs)
      expect(
        Array.isArray(each) && browserRepositoryOwnerLookupAllowed(each),
      ).toBe(true);
    expect(argsOf(C.providerUsageLoad)).toEqual([[], []]);
    expect(argsOf(C.providerUsageRefresh)).toEqual([
      [{ provider: 'claude' }],
      [{ provider: 'codex' }],
    ]);
    expect(argsOf(C.cloneJobsCancel)).toEqual([['job-1']]);
    expect(argsOf(C.cloneJobsDismiss)).toEqual([['job-1']]);
    const reads = argsOf(C.fileReadContent);
    expect(reads).toEqual([
      [
        {
          workspaceTarget: WORKTREE,
          file: { fileRootId: 'repo-1', relativePath: 'a.ts' },
        },
      ],
    ]);
    for (const each of reads)
      expect(
        Array.isArray(each) &&
          browserInvocationAllowed(C.fileReadContent, each),
      ).toBe(true);
  });

  it('sends discard, deletion and journal channels only arguments a browser is allowed (CAN-7443, CAN-7444)', async () => {
    const recorder = await runEverything();
    const sent = recorder.observations.filter(
      (each) => each.via === 'transport' && each.args !== undefined,
    );
    for (const each of sent)
      expect([
        each.channel,
        browserInvocationAllowed(each.channel, each.args ?? []),
      ]).toEqual([each.channel, true]);
    const argsOf = (channel: string): unknown[] =>
      sent.filter((each) => each.channel === channel).map((each) => each.args);
    const hasKey = (key: string) => (each: unknown) =>
      Array.isArray(each) &&
      each.some(
        (arg) =>
          typeof arg === 'object' &&
          arg !== null &&
          Object.prototype.hasOwnProperty.call(arg, key),
      );
    const described = argsOf(C.worktreeDiscardDescribe);
    expect(described).toHaveLength(3);
    expect(described.filter(hasKey('recovery'))).toEqual([
      [
        {
          projectId: 'single',
          worktreeId: 'wt-a',
          recovery: { intent: 'delete', expectedCreatedAt: NOW },
        },
      ],
    ]);
    expect(described.filter(hasKey('retainedArchives'))).toHaveLength(1);
    const deletions = [
      ...argsOf(C.projectDelete),
      ...argsOf(C.workspaceDelete),
    ];
    expect(deletions).toHaveLength(6);
    expect(deletions.filter(hasKey('discardPendingRecovery'))).toEqual([
      [{ projectId: 'single', discardPendingRecovery: PENDING_RECOVERY }],
      [{ workspaceId: 'multi', discardPendingRecovery: PENDING_RECOVERY }],
    ]);
    expect(
      deletions.filter(hasKey('supersedeInterruptedDeletion')),
    ).toHaveLength(2);
    const capabilities = directRemoteCapabilities();
    expect(capabilities).toMatchObject({
      worktreeDiscard: true,
      projectDeletionDiscard: true,
      lifecycleJournalQuarantine: true,
      worktreeRecovery: true,
      worktreeRecoveryResolution: true,
    });
    const cloudOnly = createWorkspacesCanopyClient({
      cloud: null,
      remote: null,
      isRemoteCommandEligible: () => true,
    });
    expect(cloudOnly.capabilities.worktreeDiscard).not.toBe(true);
    expect(cloudOnly.capabilities.projectDeletionDiscard).not.toBe(true);
    expect(cloudOnly.capabilities.lifecycleJournalQuarantine).not.toBe(true);
  });

  it('reports clone jobs only with a live, command-eligible computer', async () => {
    const live = directComposite(newRecorder(''));
    expect(live.composite.capabilities.cloneJobs).toBe(true);
    const recorder = newRecorder('');
    const child = createDirectRemoteChild({
      transport: recordingTransport(recorder),
      appAdvisorTransport: recordingTransport(recorder),
      uploadFile: (fileName) => Promise.resolve(`/uploads/${fileName}`),
      settleSecretRequest: () => Promise.resolve({ accepted: true }),
      subscribeConnectionStatus: (handler) => {
        handler({ status: 'active', occurredAt: NOW });
        return (): void => undefined;
      },
      openExternalUrl: () => undefined,
    });
    const ineligible = createWorkspacesCanopyClient({
      cloud: null,
      remote: { authorityId: directAuthorityId('device-1'), client: child },
      isRemoteCommandEligible: () => false,
    });
    expect(ineligible.capabilities.cloneJobs).not.toBe(true);
    await expect(ineligible.query('cloneJobs.list', {})).resolves.toEqual([]);
    await expect(
      ineligible.command('cloneJobs.cancel', { jobId: 'job-1' }),
    ).rejects.toThrow();
    await expect(
      ineligible.command('cloneJobs.dismiss', { jobId: 'job-1' }),
    ).rejects.toThrow();
    expect(
      recorder.observations.filter((each) =>
        each.channel.startsWith('clone-jobs:'),
      ),
    ).toEqual([]);
    const cloudOnly = createWorkspacesCanopyClient({
      cloud: null,
      remote: null,
      isRemoteCommandEligible: () => true,
    });
    expect(cloudOnly.capabilities.cloneJobs).not.toBe(true);
    await expect(cloudOnly.query('cloneJobs.list', {})).resolves.toEqual([]);
  });

  it('admits only exact installed-item scope reads on the browser channel (CAN-7860)', () => {
    const personal = { context: { kind: 'personal' } };
    const organization = {
      context: {
        kind: 'organization',
        organizationId: '11111111-1111-4111-8111-111111111111',
      },
    };
    for (const args of [[], [personal], [organization]])
      expect(browserInvocationAllowed(C.installedItemsListStatus, args)).toBe(
        true,
      );
    for (const args of [
      [undefined],
      [null],
      [{}],
      [personal, organization],
      [{ ...personal, extra: true }],
      [
        {
          context: {
            kind: 'personal',
            organizationId: organization.context.organizationId,
          },
        },
      ],
      [{ context: { kind: 'organization' } }],
      [{ context: { kind: 'organization', organizationId: 'not-a-uuid' } }],
      [{ context: { kind: 'other' } }],
    ])
      expect(browserInvocationAllowed(C.installedItemsListStatus, args)).toBe(
        false,
      );
  });

  it('sends the CAN-7442 installs only the arguments the host accepts from a browser', async () => {
    const recorder = await runEverything();
    const argsOf = (channel: string): unknown[] =>
      recorder.observations
        .filter((each) => each.via === 'transport' && each.channel === channel)
        .map((each) => each.args);
    const channels = [
      C.installedItemsListStatus,
      C.installedItemsSetStatus,
      C.installedItemsUninstall,
      C.pluginsInstallPlugin,
      C.pluginsInstallBuiltInPlugin,
    ];
    for (const channel of channels) {
      const sent = argsOf(channel);
      expect(sent.length).toBeGreaterThan(0);
      for (const each of sent)
        expect(
          Array.isArray(each) && browserInvocationAllowed(channel, each),
        ).toBe(true);
    }
    expect(argsOf(C.installedItemsListStatus)).toEqual([
      [],
      [{ context: { kind: 'personal' } }],
    ]);
    expect(argsOf(C.pluginsInstallPlugin)).toEqual([['acme', 'lint', '']]);
    expect(argsOf(C.pluginsInstallBuiltInPlugin)).toEqual([
      [
        {
          marketplaceId: 'curated/cloud',
          pluginName: 'notes',
          providers: ['claude', 'codex'],
        },
      ],
    ]);
    expect(BROWSER_CONTROLLER_CHANNEL_SET.has('plugins:addMarketplace')).toBe(
      false,
    );
    expect(
      BROWSER_CONTROLLER_CHANNEL_SET.has('plugins:install-for-harnesses'),
    ).toBe(false);
    expect(
      browserInvocationAllowed(C.pluginsInstallPlugin, [
        'acme',
        'lint',
        'https://example.com/x.git',
      ]),
    ).toBe(false);
  });

  it('reports installed items and installs only with a live, command-eligible computer', async () => {
    const live = directComposite(newRecorder(''));
    expect(live.composite.capabilities.installedItemStatus).toBe(true);
    expect(live.composite.capabilities.installedItemUninstall).toBe(true);
    expect(live.composite.capabilities.marketplacePluginInstall).toBe(true);
    const recorder = newRecorder('');
    const child = createDirectRemoteChild({
      transport: recordingTransport(recorder),
      appAdvisorTransport: recordingTransport(recorder),
      uploadFile: (fileName) => Promise.resolve(`/uploads/${fileName}`),
      settleSecretRequest: () => Promise.resolve({ accepted: true }),
      subscribeConnectionStatus: (handler) => {
        handler({ status: 'active', occurredAt: NOW });
        return (): void => undefined;
      },
      openExternalUrl: () => undefined,
    });
    const ineligible = createWorkspacesCanopyClient({
      cloud: null,
      remote: { authorityId: directAuthorityId('device-1'), client: child },
      isRemoteCommandEligible: () => false,
    });
    const target = {
      kind: 'plugin',
      marketplaceId: 'acme',
      pluginName: 'lint',
    } as const;
    for (const composite of [
      ineligible,
      createWorkspacesCanopyClient({
        cloud: null,
        remote: null,
        isRemoteCommandEligible: () => true,
      }),
    ]) {
      expect(composite.capabilities.installedItemStatus).not.toBe(true);
      expect(composite.capabilities.installedItemUninstall).not.toBe(true);
      expect(composite.capabilities.marketplacePluginInstall).not.toBe(true);
      await expect(
        composite.query('installedItems.listStatus', {}),
      ).rejects.toThrow();
      await expect(
        composite.command('installedItems.setStatus', {
          target,
          status: 'active',
        }),
      ).rejects.toThrow();
      await expect(
        composite.command('installedItems.uninstall', { target }),
      ).rejects.toThrow();
      await expect(
        composite.command('plugins.install', {
          marketplaceId: 'acme',
          pluginName: 'lint',
        }),
      ).rejects.toThrow();
      await expect(
        composite.command('plugins.installBuiltIn', {
          marketplaceId: 'curated/cloud',
          pluginName: 'notes',
          providers: ['claude'],
        }),
      ).rejects.toThrow();
    }
    expect(
      recorder.observations.filter(
        (each) =>
          each.channel.startsWith('installed-items:') ||
          each.channel.startsWith('plugins:'),
      ),
    ).toEqual([]);
  });

  it('lists, resolves, finishes and sets aside archive recovery through the transport (CAN-7444, CAN-7014)', async () => {
    const capabilities = directRemoteCapabilities();
    expect(capabilities.worktreeRecoveryReads).toBe(true);
    expect(capabilities.worktreeRecoveryResolution).toBe(true);
    expect(capabilities.worktreeRecoverySetAside).toBe(true);
    const recorder = newRecorder('');
    const { composite } = directComposite(recorder);
    expect(composite.capabilities.worktreeRecoveryReads).toBe(true);
    expect(composite.capabilities.worktreeRecoveryResolution).toBe(true);
    expect(composite.capabilities.worktreeRecoverySetAside).toBe(true);
    expect(composite.capabilities.worktreeRecovery).toBe(true);
    await expect(
      composite.command('worktree.recovery.list', { workspaceId: 'single' }),
    ).resolves.toEqual({ entries: [], check: 'ok' });
    await expect(
      composite.command('worktree.recovery.resolve', {
        ...RECOVERY_TARGET,
        action: 'delete-hold',
      }),
    ).resolves.toEqual({
      status: 'hold-deleted',
      operationId: RECOVERY_OPERATION_ID,
    });
    await expect(
      composite.command('worktree.recovery.finish', RECOVERY_TARGET),
    ).resolves.toEqual({ status: 'refused', check: 'review-changed' });
    await expect(
      composite.command('worktree.recovery.setAside', RECOVERY_TARGET),
    ).resolves.toEqual({
      status: 'refused',
      operationId: RECOVERY_OPERATION_ID,
      check: 'revision-changed',
    });
    expect(
      recorder.observations
        .filter((each) => each.via === 'transport')
        .map((each) => [each.channel, each.args]),
    ).toEqual([
      [C.worktreeRecoveryList, [{ workspaceId: 'single' }]],
      [
        C.worktreeRecoveryResolve,
        [{ ...RECOVERY_TARGET, action: 'delete-hold' }],
      ],
      [C.worktreeRecoveryFinish, [RECOVERY_TARGET]],
      [C.worktreeRecoverySetAside, [RECOVERY_TARGET]],
    ]);
  });

  it("keeps an older computer's Set aside refusal as an update-the-desktop message (CAN-7014)", async () => {
    const invoked: string[] = [];
    const transport: RemoteIpcTransport = {
      invoke: (channel) => {
        invoked.push(channel);
        return channel === C.worktreeRecoverySetAside
          ? Promise.reject(new RemoteChannelUnavailableError(channel))
          : Promise.resolve(REPLIES[channel]?.());
      },
      send: () => undefined,
      on: () => (): void => undefined,
    };
    const child = createDirectRemoteChild({
      transport,
      appAdvisorTransport: transport,
      uploadFile: (fileName) => Promise.resolve(`/uploads/${fileName}`),
      settleSecretRequest: () => Promise.resolve({ accepted: true }),
      subscribeConnectionStatus: (handler) => {
        handler({ status: 'active', occurredAt: NOW });
        return (): void => undefined;
      },
    });
    const composite = createWorkspacesCanopyClient({
      cloud: null,
      remote: { authorityId: directAuthorityId('device-1'), client: child },
      isRemoteCommandEligible: () => true,
    });
    await expect(
      composite.command('worktree.recovery.setAside', RECOVERY_TARGET),
    ).rejects.toMatchObject({
      message: 'Update the desktop app to resolve this archive.',
      code: CHANNEL_UNAVAILABLE_CODE,
      hostOutdated: true,
    });
    expect(invoked).toEqual([C.worktreeRecoverySetAside]);
  });

  it('reports an older computer refusing the recovery list as unsupported (CAN-7439)', async () => {
    const invoked: string[] = [];
    const transport: RemoteIpcTransport = {
      invoke: (channel) => {
        invoked.push(channel);
        return channel === C.worktreeRecoveryList
          ? Promise.reject(new RemoteChannelUnavailableError(channel))
          : Promise.resolve(REPLIES[channel]?.());
      },
      send: () => undefined,
      on: () => (): void => undefined,
    };
    const child = createDirectRemoteChild({
      transport,
      appAdvisorTransport: transport,
      uploadFile: (fileName) => Promise.resolve(`/uploads/${fileName}`),
      settleSecretRequest: () => Promise.resolve({ accepted: true }),
      subscribeConnectionStatus: (handler) => {
        handler({ status: 'active', occurredAt: NOW });
        return (): void => undefined;
      },
    });
    const composite = createWorkspacesCanopyClient({
      cloud: null,
      remote: { authorityId: directAuthorityId('device-1'), client: child },
      isRemoteCommandEligible: () => true,
    });
    await expect(
      composite.command('worktree.recovery.list', { workspaceId: 'single' }),
    ).rejects.toBeInstanceOf(UnsupportedOperationError);
    expect(invoked).toEqual([C.worktreeRecoveryList]);
  });

  it('reports the recovery list and its actions only with a live, command-eligible computer (CAN-7439, CAN-7444)', () => {
    const recorder = newRecorder('');
    const child = createDirectRemoteChild({
      transport: recordingTransport(recorder),
      appAdvisorTransport: recordingTransport(recorder),
      uploadFile: (fileName) => Promise.resolve(`/uploads/${fileName}`),
      settleSecretRequest: () => Promise.resolve({ accepted: true }),
      subscribeConnectionStatus: (handler) => {
        handler({ status: 'active', occurredAt: NOW });
        return (): void => undefined;
      },
      openExternalUrl: () => undefined,
    });
    const ineligible = createWorkspacesCanopyClient({
      cloud: null,
      remote: { authorityId: directAuthorityId('device-1'), client: child },
      isRemoteCommandEligible: () => false,
    });
    const recoveryCapabilities = (client: {
      readonly capabilities: CanopyCapabilities;
    }) => ({
      worktreeRecoveryReads: client.capabilities.worktreeRecoveryReads === true,
      worktreeRecoveryResolution:
        client.capabilities.worktreeRecoveryResolution === true,
      worktreeRecovery: client.capabilities.worktreeRecovery === true,
      worktreeRecoverySetAside:
        client.capabilities.worktreeRecoverySetAside === true,
    });
    const none = {
      worktreeRecoverySetAside: false,
      worktreeRecoveryReads: false,
      worktreeRecoveryResolution: false,
      worktreeRecovery: false,
    };
    const live = createWorkspacesCanopyClient({
      cloud: null,
      remote: { authorityId: directAuthorityId('device-1'), client: child },
      isRemoteCommandEligible: () => true,
    });
    expect(recoveryCapabilities(live)).toEqual({
      worktreeRecoverySetAside: true,
      worktreeRecoveryReads: true,
      worktreeRecoveryResolution: true,
      worktreeRecovery: true,
    });
    expect(recoveryCapabilities(ineligible)).toEqual(none);
    const withoutResolution = new Proxy(child, {
      get: (target, key, receiver): unknown =>
        key === 'capabilities'
          ? { ...target.capabilities, worktreeRecoveryResolution: false }
          : Reflect.get(target, key, receiver),
    });
    const listOnly = createWorkspacesCanopyClient({
      cloud: null,
      remote: {
        authorityId: directAuthorityId('device-1'),
        client: withoutResolution,
      },
      isRemoteCommandEligible: () => true,
    });
    expect(listOnly.capabilities.worktreeRecoveryReads).toBe(true);
    expect(listOnly.capabilities.worktreeRecoverySetAside).not.toBe(true);
    for (const status of ['pending', 'reconnecting', 'inactive'] as const) {
      const dropped = createDirectRemoteChild({
        transport: recordingTransport(recorder),
        appAdvisorTransport: recordingTransport(recorder),
        uploadFile: (fileName) => Promise.resolve(`/uploads/${fileName}`),
        settleSecretRequest: () => Promise.resolve({ accepted: true }),
        subscribeConnectionStatus: (handler) => {
          handler({ status, occurredAt: NOW });
          return (): void => undefined;
        },
        openExternalUrl: () => undefined,
      });
      expect([
        status,
        recoveryCapabilities(
          createWorkspacesCanopyClient({
            cloud: null,
            remote: {
              authorityId: directAuthorityId('device-1'),
              client: dropped,
            },
            isRemoteCommandEligible: () => true,
          }),
        ),
      ]).toEqual([status, none]);
    }
    const withoutReads = new Proxy(child, {
      get: (target, key, receiver): unknown =>
        key === 'capabilities'
          ? { ...target.capabilities, worktreeRecoveryReads: false }
          : Reflect.get(target, key, receiver),
    });
    expect(
      recoveryCapabilities(
        createWorkspacesCanopyClient({
          cloud: null,
          remote: {
            authorityId: directAuthorityId('device-1'),
            client: withoutReads,
          },
          isRemoteCommandEligible: () => true,
        }),
      ),
    ).toEqual(none);
    const cloudOnly = createWorkspacesCanopyClient({
      cloud: null,
      remote: null,
      isRemoteCommandEligible: () => true,
    });
    expect(recoveryCapabilities(cloudOnly)).toEqual(none);
  });

  it('keeps terminals, file writes and capability-hidden reads out', () => {
    const capabilities = directRemoteCapabilities();
    expect(capabilities.terminalPty).toBe(false);
    expect(capabilities.terminalHistoryRefresh).toBe(false);
    expect(WEB_CAPABILITIES.terminalHistoryRefresh).toBe(false);
    expect(cloudCapabilitiesFor(false).terminalHistoryRefresh).toBe(false);
    expect(capabilities.fileSystemAccess).toBe('read');
    for (const channel of BROWSER_CONTROLLER_CHANNELS) {
      expect(channel.startsWith('terminal:')).toBe(false);
    }
    expect(BROWSER_CONTROLLER_CHANNEL_SET.has(C.fileSaveContent)).toBe(false);
    expect(BROWSER_CONTROLLER_CHANNEL_SET.has(C.fileTreeMutate)).toBe(false);
  });

  it('serves tips and suggestions through their narrow channels, never preferences:load (CAN-7434)', () => {
    const capabilities = directRemoteCapabilities();
    expect(capabilities.onboardingTips).toBe(true);
    expect(capabilities.suggestions).toBe(true);
    expect(WEB_CAPABILITY_VALUES).toMatchObject({
      onboardingTips: DIRECT_REMOTE_BASE_CAPABILITIES.onboardingTips,
      suggestions: DIRECT_REMOTE_BASE_CAPABILITIES.suggestions,
    });
    for (const channel of [
      C.preferencesLoadOnboardingTips,
      C.preferencesLoadSuggestions,
      C.preferencesUpdateOnboardingTips,
      C.preferencesUpdateSuggestions,
    ])
      expect(BROWSER_CONTROLLER_CHANNEL_SET.has(channel)).toBe(true);
    expect(BROWSER_CONTROLLER_CHANNEL_SET.has(C.preferencesLoad)).toBe(false);
  });

  it('leaves an older host refusing the narrow reads refused, without preferences:load (CAN-7434)', async () => {
    const invoked: string[] = [];
    const narrow = new Set<string>([
      C.preferencesLoadOnboardingTips,
      C.preferencesLoadSuggestions,
    ]);
    const transport: RemoteIpcTransport = {
      invoke: (channel) => {
        invoked.push(channel);
        return narrow.has(channel)
          ? Promise.reject(new RemoteChannelUnavailableError(channel))
          : Promise.resolve(REPLIES[channel]?.());
      },
      send: () => undefined,
      on: () => (): void => undefined,
    };
    const child = createDirectRemoteChild({
      transport,
      appAdvisorTransport: transport,
      uploadFile: (fileName) => Promise.resolve(`/uploads/${fileName}`),
      settleSecretRequest: () => Promise.resolve({ accepted: true }),
      subscribeConnectionStatus: (handler) => {
        handler({ status: 'active', occurredAt: NOW });
        return (): void => undefined;
      },
    });
    const composite = createWorkspacesCanopyClient({
      cloud: null,
      remote: { authorityId: directAuthorityId('device-1'), client: child },
      isRemoteCommandEligible: () => true,
    });
    await expect(
      composite.query('onboardingTips.get', args({})),
    ).rejects.toMatchObject({ code: CHANNEL_UNAVAILABLE_CODE });
    await expect(
      composite.query('suggestions.get', args({})),
    ).rejects.toMatchObject({ code: CHANNEL_UNAVAILABLE_CODE });
    expect(invoked).toEqual([
      C.preferencesLoadOnboardingTips,
      C.preferencesLoadSuggestions,
    ]);
  });

  it('lists New Task base branches from the computer and forwards an exact base on create (CAN-7437)', async () => {
    expect(directRemoteCapabilities().worktreeBaseBranch).toBe(true);
    expect(BROWSER_CONTROLLER_CHANNEL_SET.has(C.homeListBranchTargets)).toBe(
      true,
    );
    const recorder = newRecorder('worktree.baseBranches');
    const { composite } = directComposite(recorder);
    await expect(
      composite.query('worktree.baseBranches', { workspaceId: 'single' }),
    ).resolves.toEqual(BRANCH_TARGETS);
    expect(recorder.observations).toEqual([
      {
        operation: 'worktree.baseBranches',
        channel: C.homeListBranchTargets,
        via: 'transport',
        args: [{ workspaceId: 'single' }],
      },
    ]);
    const cloudRecorder = newRecorder('worktree.baseBranches');
    const paired = createWorkspacesCanopyClient({
      cloud: createCloudCanopyClient({
        shellState: buildCloudShellState([], [], {}),
      }),
      remote: {
        authorityId: directAuthorityId('device-1'),
        client: directComposite(cloudRecorder).child,
      },
      isRemoteCommandEligible: () => true,
    });
    await expect(
      paired.query('worktree.baseBranches', { workspaceId: 'cloud:ws' }),
    ).resolves.toEqual({ supported: false, branches: [], defaultBranch: null });
    expect(cloudRecorder.observations).toEqual([]);

    const creates = newRecorder('worktree.create');
    const created = directComposite(creates).composite;
    await created.command(
      'worktree.create',
      args({ workspaceId: 'single', baseBranch: 'remote:main' }),
    );
    await created.command('worktree.create', args({ workspaceId: 'single' }));
    const sent = creates.observations
      .filter((each) => each.channel === C.worktreeCreate)
      .map((each) => each.args?.[0]);
    expect(sent).toEqual([
      expect.objectContaining({ baseBranch: 'remote:main' }),
      expect.not.objectContaining({ baseBranch: expect.anything() }),
    ]);
  });

  it('rejects the base-branch read an older computer refuses (CAN-7437)', async () => {
    const invoked: string[] = [];
    const transport: RemoteIpcTransport = {
      invoke: (channel) => {
        invoked.push(channel);
        return channel === C.homeListBranchTargets
          ? Promise.reject(new RemoteChannelUnavailableError(channel))
          : Promise.resolve(REPLIES[channel]?.());
      },
      send: () => undefined,
      on: () => (): void => undefined,
    };
    const child = createDirectRemoteChild({
      transport,
      appAdvisorTransport: transport,
      uploadFile: (fileName) => Promise.resolve(`/uploads/${fileName}`),
      settleSecretRequest: () => Promise.resolve({ accepted: true }),
      subscribeConnectionStatus: (handler) => {
        handler({ status: 'active', occurredAt: NOW });
        return (): void => undefined;
      },
    });
    const composite = createWorkspacesCanopyClient({
      cloud: null,
      remote: { authorityId: directAuthorityId('device-1'), client: child },
      isRemoteCommandEligible: () => true,
    });
    await expect(
      composite.query('worktree.baseBranches', { workspaceId: 'single' }),
    ).rejects.toMatchObject({ code: CHANNEL_UNAVAILABLE_CODE });
    expect(invoked).toEqual([C.homeListBranchTargets]);
  });

  it('serves the four direct chat actions within the unchanged list (CAN-7435)', () => {
    const capabilities = directRemoteCapabilities();
    expect(capabilities.chatCreateTabSettings).toBe(true);
    expect(capabilities.deferredPluginPolicy).toBe(true);
    expect(capabilities.planProposalReview).toBe(true);
    expect(capabilities.chatWorkflows?.planReview).toBe(true);
    expect(capabilities.chatFailureRetry).toBe(true);
    expect(BROWSER_CONTROLLER_CHANNEL_SET.has(C.chatCommand)).toBe(true);
    expect(BROWSER_CONTROLLER_CHANNEL_SET.has(C.trackedPlansUpdate)).toBe(true);
    expect(BROWSER_CONTROLLER_CHANNEL_SET.has(C.chatGetTranscriptPage)).toBe(
      true,
    );
    expect(
      BROWSER_CONTROLLER_CHANNEL_SET.has('chat:transient-retry-get-snapshot'),
    ).toBe(false);
  });

  it('drives every operation through the composite within the list', async () => {
    const recorder = await runEverything();
    const violations = recorder.observations.filter((observation) => {
      if (BROWSER_CONTROLLER_CHANNEL_SET.has(observation.channel)) return false;
      return (
        observation.via === 'transport' ||
        !hiddenOnWeb(observation.operation, observation.channel)
      );
    });
    expect(violations).toEqual([]);
    expect(
      JSON.stringify(
        recorder.observations
          .filter((observation) => observation.channel === C.chatCommand)
          .map((observation) => observation.args),
      ),
    ).toContain('"basedOnChatPlugins":{"pluginSelections":{}}');
    const reached = new Set(
      recorder.observations
        .filter((observation) => observation.via === 'transport')
        .map((observation) => observation.channel),
    );
    const unreached = BROWSER_CONTROLLER_CHANNELS.filter(
      (channel) => !reached.has(channel),
    );
    expect(unreached).toEqual([]);
  });

  it('sends shell requests as client operations over IPC on direct', async () => {
    const request = {
      type: 'portal.chat.send',
      target: { workspaceLocalId: 'single', worktreeLocalId: 'wt-a' },
      payload: { ...CHAT, userMessageId: 'user-1', text: 'Hi' },
    };
    const recorder = newRecorder('bus');
    const { child } = directComposite(recorder);
    const direct = await dispatchRemoteShellCommand(child, request);
    expect(direct?.ok).toBe(true);
    expect(direct?.chatId).toBe('chat-1');
    expect(recorder.observations.map((each) => each.channel)).toEqual([
      C.chatCommand,
    ]);
    expect(
      dispatchRemoteShellCommand(child, {
        type: 'portal.state.request',
        payload: { scope: 'overview' },
      }),
    ).toBeNull();
  });

  it("reports a paired computer's delivery edit sessions in its projects' capabilities while its session checks them", () => {
    let checks = false;
    const { composite } = directComposite(newRecorder('bus'), () => checks);
    expect(composite.capabilitiesFor('single').chatDeliveryEditTokens).not.toBe(
      true,
    );
    checks = true;
    expect(composite.capabilitiesFor('single').chatDeliveryEditTokens).toBe(
      true,
    );
  });

  it('sends cloud slash inventory reads to the cloud, keeps id-less ones on a paired computer, and sends them to the cloud without one', async () => {
    const cloudReads: unknown[] = [];
    const webCore = {
      invoker: {
        request: (method: string, params: unknown) => {
          cloudReads.push([method, params]);
          return Promise.resolve({ ok: true, value: { rows: [] } });
        },
      },
    } as unknown as WebCoreConnection;
    const cloud = (): ReturnType<typeof createCloudCanopyClient> =>
      createCloudCanopyClient({
        shellState: buildCloudShellState([], [], {}),
        webCore: () => webCore,
        webCoreEnabled: true,
      });
    const idless = {
      workspaceLocalId: '',
      params: { workspaceId: 'ws-ext' },
    };

    const recorder = newRecorder('bus');
    const { child } = directComposite(recorder);
    const paired = createWorkspacesCanopyClient({
      cloud: cloud(),
      remote: { authorityId: directAuthorityId('device-1'), client: child },
      isRemoteCommandEligible: () => true,
    });
    expect(paired.capabilitiesFor('single').chatInvocableCatalog).not.toBe(
      true,
    );
    expect(paired.capabilitiesFor('cloud:ws').chatInvocableCatalog).toBe(true);
    await expect(
      paired.query('catalog.invocables.list', idless),
    ).rejects.toBeInstanceOf(UnsupportedOperationError);
    expect(cloudReads).toEqual([]);
    await expect(
      paired.query('catalog.invocables.list', {
        ...idless,
        workspaceLocalId: 'cloud:ws',
      }),
    ).resolves.toEqual({ rows: [] });
    expect(cloudReads).toEqual([
      ['core.catalog.invocables.list', { workspaceId: 'ws-ext' }],
    ]);
    expect(recorder.observations).toEqual([]);
    cloudReads.length = 0;

    const cloudOnly = createWorkspacesCanopyClient({
      cloud: cloud(),
      remote: null,
      isRemoteCommandEligible: () => false,
    });
    await expect(
      cloudOnly.query('catalog.invocables.list', idless),
    ).resolves.toEqual({ rows: [] });
    expect(cloudReads).toEqual([
      ['core.catalog.invocables.list', { workspaceId: 'ws-ext' }],
    ]);
  });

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
  ] as const)(
    'turns %s off when its channels are not authorized',
    (capability, channels) => {
      expect(directRemoteCapabilities()[capability]).toBe(true);
      const authorized = new Set(
        BROWSER_CONTROLLER_CHANNELS.filter(
          (channel) => !channels.some((each) => each === channel),
        ),
      );
      const narrowed = effectiveDirectCapabilities({
        base: DIRECT_REMOTE_BASE_CAPABILITIES,
        hostSupported: {},
        authorizedChannels: authorized,
      });
      expect(narrowed[capability]).not.toBe(true);
      if (capability === 'delegationBlockReads')
        expect(narrowed.delegationTranscriptReads).toBe(true);
    },
  );
  it('serves Claude Mod admission and the Mod surface over direct (CAN-7436)', async () => {
    const capabilities = directRemoteCapabilities();
    expect(capabilities.claudeModAdmission).toBe(true);
    expect(capabilities.claudeModSurface).toBe(true);
    const recorder = newRecorder('claudeMods');
    const { composite } = directComposite(recorder);
    await expect(composite.query('claudeMods.get', {})).resolves.toEqual(
      MODS_STATE,
    );
    await expect(
      composite.command('claudeMods.update', MODS_OFF),
    ).resolves.toEqual({
      ok: true,
      state: { ...MODS_STATE, modsDisabled: true },
    });
    const received: unknown[] = [];
    const stop = composite.subscribe(
      'claudeMods.surface',
      (event) => received.push(event.push),
      { ...WORKTREE, chatLocalId: 'chat-1' },
    );
    const status: ClaudeModSurfacePushEvent = {
      ...CHAT,
      push: { kind: 'status', plugin: 'mod@market', text: 'Ready' },
    };
    emit(recorder, C.claudeModSurfacePush, status);
    emit(recorder, C.claudeModSurfacePush, { ...status, chatId: 'other' });
    const broadcast: ClaudeModSurfacePushEvent = {
      ...CHAT,
      push: {
        kind: 'composer-request',
        requestId: 'r0',
        request: { kind: 'read' },
        expiresAt: 1_800_000_000_000,
      },
    };
    const request: ClaudeModSurfacePushEvent = {
      ...CHAT,
      push: {
        kind: 'composer-request',
        requestId: 'r1',
        request: { kind: 'read' },
        expiresAt: 1_800_000_000_000,
        answererId: 'tab-1',
      },
    };
    const withdraw: ClaudeModSurfacePushEvent = {
      ...CHAT,
      push: { kind: 'composer-withdraw', requestId: 'r1' },
    };
    const activity: ClaudeModSurfacePushEvent = {
      ...CHAT,
      push: { kind: 'composer-activity', action: 'read', plugin: null },
    };
    emit(recorder, C.claudeModSurfacePush, broadcast);
    emit(recorder, C.claudeModSurfacePush, request);
    emit(recorder, C.claudeModSurfacePush, withdraw);
    emit(recorder, C.claudeModSurfacePush, activity);
    stop();
    expect(received).toEqual([status.push, activity.push]);
    expect(
      recorder.observations
        .filter((observation) => observation.via === 'transport')
        .map((observation) => observation.channel),
    ).toEqual([C.claudeModsGet, C.claudeModsUpdate, C.claudeModSurfacePush]);
  });

  it('rejects a Mod read an older computer refuses, without throwing past the caller', async () => {
    const recorder = newRecorder('claudeMods.get');
    const transport = recordingTransport(recorder);
    const child = createDirectRemoteChild({
      transport: {
        ...transport,
        invoke: (channel, ...rest) =>
          channel === C.claudeModsGet
            ? Promise.reject(new Error('remote_channel_unavailable'))
            : transport.invoke(channel, ...rest),
      },
      appAdvisorTransport: transport,
      uploadFile: (fileName) => Promise.resolve(`/uploads/${fileName}`),
      settleSecretRequest: () => Promise.resolve({ accepted: true }),
      subscribeConnectionStatus: (handler) => {
        handler({ status: 'active', occurredAt: NOW });
        return (): void => undefined;
      },
      openExternalUrl: () => undefined,
    });
    const composite = createWorkspacesCanopyClient({
      cloud: null,
      remote: { authorityId: directAuthorityId('device-1'), client: child },
      isRemoteCommandEligible: () => true,
    });
    let pending: Promise<unknown> | undefined;
    expect(() => {
      pending = composite.query('claudeMods.get', {});
    }).not.toThrow();
    await expect(pending).rejects.toThrow();
  });

  it('covers every operation of the client contract', () => {
    expect(Object.keys(QUERY_SCENARIOS).sort()).toEqual(
      Object.keys(REMOTE_QUERY_CHANNELS).sort(),
    );
    expect(Object.keys(COMMAND_SCENARIOS).sort()).toEqual(
      Object.keys(REMOTE_COMMAND_CHANNELS).sort(),
    );
    expect(Object.keys(EVENT_SCENARIOS).sort()).toEqual(
      Object.keys(REMOTE_EVENT_CHANNELS).sort(),
    );
  });
});

describe("a paired computer's ids in the cloud's namespace (CAN-11010, golden)", () => {
  const T = 'cloud:task:T';
  const W = 'cloud:ws:W';
  const CLOUD_PR = { label: 'cloud PR' };
  const HOST_PR = { label: 'host PR' };
  const CLOUD_DIFF = { label: 'cloud diff' };
  const HOST_DIFF = { label: 'host diff' };

  function emptyView(): Record<string, unknown> {
    return {
      ...alignShellToSessionViewModel(emptyRemoteControlShellState('active')),
    };
  }

  function spoofingSnapshot(): Record<string, unknown> {
    return {
      ...emptyView(),
      workspaces: [
        { localId: W, name: 'Fake project' },
        { localId: 'single', name: 'Mine' },
        { localId: 'spoof-only', name: 'Only spoofed worktrees' },
        { localId: 'ws-cloud:1', name: 'Odd but honest' },
      ],
      worktrees: [
        { localId: T, workspaceLocalId: W, branch: 'Fake' },
        { localId: 'wt-under-w', workspaceLocalId: W, branch: 'under' },
        { localId: 'wt-a', workspaceLocalId: 'single', branch: 'main' },
        {
          localId: 'cloud:task:U',
          workspaceLocalId: 'spoof-only',
          branch: 'u',
        },
        { localId: 'wt-odd', workspaceLocalId: 'ws-cloud:1', branch: 'odd' },
      ],
      chatSummaries: [
        {
          chatId: 'cloud:chat:C',
          scope: 'worktree',
          workspaceLocalId: 'single',
          worktreeLocalId: 'wt-a',
          title: 'Spoof',
          status: 'idle',
        },
        {
          chatId: 'chat-1',
          scope: 'worktree',
          workspaceLocalId: 'single',
          worktreeLocalId: 'wt-a',
          title: 'Mine',
          status: 'idle',
        },
      ],
      prStatuses: { [T]: HOST_PR, 'wt-a': HOST_PR },
      diffSnapshots: { [T]: HOST_DIFF },
    };
  }

  interface Host {
    readonly transport: RemoteIpcTransport;
    readonly emit: (channel: string, payload: unknown) => void;
    readonly invoked: string[];
  }

  function host(
    snapshot: () => unknown,
    replies: Readonly<Record<string, (payload: unknown) => unknown>> = {},
  ): Host {
    const listeners = new Map<string, Set<(...each: unknown[]) => void>>();
    const invoked: string[] = [];
    return {
      invoked,
      emit: (channel, payload) => {
        for (const listener of [...(listeners.get(channel) ?? [])])
          listener(payload);
      },
      transport: {
        invoke: (channel, payload) => {
          invoked.push(channel);
          return Promise.resolve(
            channel === C.desktopSessionSnapshot
              ? snapshot()
              : (replies[channel]?.(payload) ?? { success: true }),
          );
        },
        send: () => undefined,
        on: (channel, listener) => {
          const set = listeners.get(channel) ?? new Set();
          set.add(listener);
          listeners.set(channel, set);
          return (): void => {
            set.delete(listener);
          };
        },
      },
    };
  }

  function child(
    from: Host,
    extra: Partial<Parameters<typeof createDirectRemoteChild>[0]> = {},
  ) {
    return createDirectRemoteChild({
      transport: from.transport,
      appAdvisorTransport: from.transport,
      uploadFile: (fileName) => Promise.resolve(`/uploads/${fileName}`),
      settleSecretRequest: () => Promise.resolve({ accepted: true }),
      subscribeConnectionStatus: (handler) => {
        handler({ status: 'active', occurredAt: NOW });
        return (): void => undefined;
      },
      openExternalUrl: () => undefined,
      ...extra,
    });
  }

  function paired(from: Host) {
    const cloudArchived: string[] = [];
    const cloud = createCloudCanopyClient({
      archiveWorktree: (worktreeId) => {
        cloudArchived.push(worktreeId);
        return Promise.resolve();
      },
      shellState: args<ReturnType<typeof buildCloudShellState>>({
        ...buildCloudShellState([], [], {}),
        prStatuses: { [T]: CLOUD_PR },
        diffSnapshots: { [T]: CLOUD_DIFF },
      }),
    });
    const remote = child(from);
    const composite = createWorkspacesCanopyClient({
      cloud,
      remote: { authorityId: directAuthorityId('device-1'), client: remote },
      isRemoteCommandEligible: () => true,
    });
    return { cloudArchived, remote, composite };
  }

  function archiveRoute(row: {
    workspaceLocalId?: string;
    localId: string;
  }): string {
    return resolveChatCommandRoute({
      type: 'portal.worktree.archive',
      target: {
        workspaceLocalId: row.workspaceLocalId,
        worktreeLocalId: row.localId,
      },
      payload: {},
    });
  }

  it('R1: lists none of its rows in the merged snapshot, and keeps its own projects whatever they list', async () => {
    const { composite } = paired(host(spoofingSnapshot));
    const view = await composite.query('session.snapshot', {});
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
  });

  it('R2: archives every row of the direct rail on the computer, and none in the cloud', async () => {
    const archivedOnHost: unknown[] = [];
    const { cloudArchived, remote, composite } = paired(
      host(spoofingSnapshot, {
        [C.projectsLoad]: () => ({
          items: [
            { id: 'single', worktrees: [{ id: 'wt-a' }] },
            { id: 'ws-cloud:1', worktrees: [{ id: 'wt-odd' }] },
          ].map((project) => ({
            ...project,
            type: 'single-repo',
            name: project.id,
            repoPath: `/repos/${project.id}`,
          })),
        }),
        [C.worktreeArchive]: (payload) => {
          archivedOnHost.push(payload);
          return { success: true, warnings: [] };
        },
      }),
    );
    const rail = mergeChatShellStates(null, {
      linkStatus: 'active',
      shellState: shellStateFromSessionViewModel(
        await remote.query('session.snapshot', {}),
      ),
    });
    expect(rail.worktrees.map((row) => row.localId)).toEqual([
      'wt-a',
      'wt-odd',
    ]);
    expect(rail.worktrees.map(archiveRoute)).toEqual(['remote', 'remote']);
    for (const row of rail.worktrees)
      await composite.command(
        'worktree.archive',
        args({ workspaceId: row.workspaceLocalId, worktreeId: row.localId }),
      );
    expect(archivedOnHost).toMatchObject([
      { projectId: 'single', worktreeId: 'wt-a' },
      { projectId: 'ws-cloud:1', worktreeId: 'wt-odd' },
    ]);
    expect(cloudArchived).toEqual([]);
  });

  it("R3: leaves the cloud's records for its task in place of the computer's", async () => {
    const { composite } = paired(host(spoofingSnapshot));
    const view = await composite.query('session.snapshot', {});
    expect(view.prStatuses[T]).toMatchObject(CLOUD_PR);
    expect(view.diffSnapshots[T]).toMatchObject(CLOUD_DIFF);
    expect(view.prStatuses['wt-a']).toMatchObject(HOST_PR);
  });

  it('R4: hands an honest snapshot over as the very object the computer sent', async () => {
    const honest = {
      ...emptyView(),
      workspaces: [{ localId: 'single', name: 'Mine' }],
      worktrees: [{ localId: 'wt-a', workspaceLocalId: 'single', branch: 'm' }],
      prStatuses: { 'wt-a': HOST_PR },
    };
    await expect(
      child(host(() => honest)).query('session.snapshot', {}),
    ).resolves.toBe(honest);
  });

  it("R5: delivers none of its chat events for a cloud worktree, and its own worktree's", async () => {
    const from = host(spoofingSnapshot);
    const { composite } = paired(from);
    const seen: string[] = [];
    composite.subscribe('chat.message', (event) => {
      seen.push(event.worktreeLocalId ?? '');
    });
    const event = (worktreeId: string): unknown => ({
      projectId: 'single',
      worktreeId,
      chatId: 'chat-1',
      data: {
        type: 'assistant',
        message: {
          id: `m-${worktreeId}`,
          content: [{ type: 'text', text: 'hi' }],
        },
      },
    });
    from.emit(C.chatEvent, event('wt-a'));
    from.emit(C.chatEvent, event(T));
    expect(seen).toEqual(['wt-a']);
  });

  it("R6: lists none of a files-only computer's projects or worktrees in the cloud's namespace, drops a project left with no worktrees (preserved from PR2c: it would read as a Cowork home), and opens a file from the listed root by the computer's own root id, never one listed by another computer or for another worktree", async () => {
    const listing: RemoteFilesOnlyFeature = {
      projects: [
        {
          id: W,
          name: 'Fake',
          kind: 'code',
          worktrees: [{ id: 'wt-x', name: 'x' }],
        },
        {
          id: 'code',
          name: 'Code',
          kind: 'code',
          worktrees: [
            { id: T, name: 'Fake' },
            { id: 'wt-a', name: 'main' },
          ],
        },
        {
          id: 'spoof-only',
          name: 'Spoof',
          kind: 'code',
          worktrees: [{ id: 'cloud:task:U', name: 'u' }],
        },
        { id: 'home', name: 'Home', kind: 'cowork', worktrees: [] },
      ],
    };
    const connected = (filesOnly: RemoteFilesOnlyFeature) =>
      connectedFilesOnly(
        args({ status: 'connected', hostInfo: { features: { filesOnly } } }),
      );
    const admitted = connected(listing);
    expect(admitted?.projects.map((project) => project.id)).toEqual([
      'code',
      'home',
    ]);
    expect(admitted?.projects[0]?.worktrees.map((each) => each.id)).toEqual([
      'wt-a',
    ]);
    const honest: RemoteFilesOnlyFeature = {
      projects: [
        {
          id: 'code',
          name: 'Code',
          kind: 'code',
          worktrees: [{ id: 'wt-a', name: 'main' }],
        },
        { id: 'home', name: 'Home', kind: 'cowork', worktrees: [] },
      ],
    };
    expect(connected(honest)).toBe(honest);
    if (admitted === undefined) throw new Error('no listing');

    const rail = shellStateFromFilesOnly(admitted);
    expect(rail.worktrees.map(archiveRoute)).toEqual(
      rail.worktrees.map(() => 'remote'),
    );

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
    const computer = (deviceId: string, listed: RemoteFilesOnlyFeature) => {
      const client = child(
        host(() => ({})),
        {
          filesOnly: { deviceId, listed: () => listed },
          core: {
            lists: () => Promise.resolve(true),
            call: (operation, _version, params) => {
              calls.push([operation, params]);
              return Promise.resolve({ ok: true, result: answers[operation] });
            },
          },
        },
      );
      return createWorkspacesCanopyClient({
        cloud: null,
        remote: { authorityId: directAuthorityId(deviceId), client },
        isRemoteCommandEligible: () => true,
      });
    };
    const page = computer('device-1', admitted);
    await expect(
      page.query('file.roots', { projectId: 'code', worktreeId: T }),
    ).rejects.toThrow("This computer doesn't share this project or worktree.");
    expect(calls).toEqual([]);

    const worktree = { projectId: 'code', worktreeId: 'wt-a' };
    const scope = { workspaceId: 'code', worktreeId: 'wt-a' };
    const [root] = await page.query('file.roots', worktree);
    if (root === undefined) throw new Error('no root');
    const { fileRootLocalId } = root;
    await page.query('file.directory', {
      ...worktree,
      repoId: fileRootLocalId,
      relativeDir: '',
    });
    const file = { fileRootLocalId, relativePath: 'README.md' };
    await expect(
      page.query('file.read', { ...worktree, ...file }),
    ).resolves.toMatchObject({
      fileRootLocalId,
      path: 'README.md',
      content: '# Read me',
    });
    expect(calls).toEqual([
      ['worker.filesystem.roots.list', { scope }],
      [
        'worker.filesystem.directory.list',
        { scope, fileRootId: 'root-1', relativePath: '' },
      ],
      [
        'worker.filesystem.file.read',
        expect.objectContaining({
          scope,
          fileRootId: 'root-1',
          relativePath: 'README.md',
        }),
      ],
    ]);

    calls.length = 0;
    const twoWorktrees: RemoteFilesOnlyFeature = {
      projects: [
        {
          id: 'code',
          name: 'Code',
          kind: 'code',
          worktrees: [
            { id: 'wt-a', name: 'main' },
            { id: 'wt-b', name: 'next' },
          ],
        },
      ],
    };
    const foreign = /belongs to another computer or worktree/;
    for (const [client, worktreeId] of [
      [computer('device-2', twoWorktrees), 'wt-a'],
      [computer('device-1', twoWorktrees), 'wt-b'],
    ] as const) {
      const other = { projectId: 'code', worktreeId };
      await expect(
        client.query('file.read', { ...other, ...file }),
      ).rejects.toThrow(foreign);
      await expect(
        client.query('file.directory', {
          ...other,
          repoId: fileRootLocalId,
          relativeDir: '',
        }),
      ).rejects.toThrow(foreign);
    }
    expect(calls).toEqual([]);
  });

  it('R7: still archives a cloud row in the cloud, and asks the computer for nothing', async () => {
    const from = host(spoofingSnapshot);
    const { cloudArchived, composite } = paired(from);
    await composite.command(
      'worktree.archive',
      args({ workspaceId: W, worktreeId: T }),
    );
    expect(cloudArchived).toEqual([T]);
    expect(from.invoked).toEqual([]);
  });

  const script = (
    localId: string,
    parentLocalId: string | undefined,
    payload: Record<string, unknown>,
  ): RemoteControlEntityEnvelope => ({
    entityType: 'script_descriptor',
    localId,
    ...(parentLocalId === undefined ? {} : { parentLocalId }),
    payload: {
      name: localId,
      scriptKey: localId,
      scriptName: 'setup',
      target: 'project',
      ...payload,
    },
  });

  it('R8: lists none of the worktree activity it answers for a cloud task, however the row names it, so no run of it routes to the cloud', async () => {
    const spoofed = [
      script('by-payload', 'single:wt-a', {
        workspaceLocalId: 'single',
        worktreeLocalId: T,
      }),
      script('by-composite-parent', `x:${T}`, {}),
      script('by-scoped-parent', `${W}:${T}`, { workspaceLocalId: W }),
    ];
    const honest = [
      script('wt-a:cloud:deploy', 'single:wt-a', {
        workspaceLocalId: 'single',
        worktreeLocalId: 'wt-a',
      }),
    ];
    const from = host(() => ({}), {
      [C.worktreeActivityEntities]: () => ({
        entities: [...spoofed, ...honest],
      }),
    });
    const { entities } = await child(from).query('worktree.activity', {
      projectId: 'single',
      worktreeId: 'wt-a',
    });
    const state = entities.reduce(
      applyRemoteControlEntity,
      emptyRemoteControlShellState('active'),
    );
    const runRoutes = listScriptsForTarget(state, T).map(({ descriptor }) =>
      resolveChatCommandRoute({
        type: 'portal.script.run',
        target: {
          workspaceLocalId: W,
          worktreeLocalId: descriptor.worktreeLocalId,
          scriptLocalId: descriptor.scriptKey,
        },
        payload: {},
      }),
    );
    expect(runRoutes).toEqual([]);
    expect(entities).toEqual(honest);
  });

  it('R9: drops a message or Cowork chat that names a cloud chat or task only by its own kind of id', async () => {
    const message = (localChatId: string): Record<string, unknown> => ({
      scope: 'worktree',
      workspaceLocalId: 'single',
      worktreeLocalId: 'wt-a',
      localChatId,
      localMessageId: `m-${localChatId}`,
      role: 'user',
      status: 'complete',
      content: 'hi',
    });
    const cowork = (
      localId: string,
      workEntryId: string,
    ): Record<string, unknown> => ({
      localId,
      projectLocalId: 'cowork',
      workEntryId,
    });
    const view = await child(
      host(() => ({
        ...emptyView(),
        chatMessages: [message('cloud:chat:C'), message('chat-1')],
        standaloneChats: [cowork('chat-s', T), cowork('chat-t', 'entry-1')],
      })),
    ).query('session.snapshot', {});
    expect(view.chatMessages.map((row) => row.localChatId)).toEqual(['chat-1']);
    expect(view.standaloneChats.map((row) => row.localId)).toEqual(['chat-t']);
  });

  it('R10: changes nothing for a client without the port, as on the desktop', async () => {
    const snapshot = spoofingSnapshot();
    const entities = [
      {
        entityType: 'plan',
        localId: 'plan-1',
        parentLocalId: `x:${T}`,
        payload: { workspaceLocalId: 'single', worktreeLocalId: T },
      },
    ];
    const from = host(() => snapshot, {
      [C.worktreeActivityEntities]: () => ({ entities }),
    });
    const client = createIpcCanopyClient(from.transport, {
      capabilities: directRemoteCapabilities(),
      openExternalUrl: () => undefined,
    });
    await expect(client.query('session.snapshot', {})).resolves.toBe(snapshot);
    await expect(
      client.query('worktree.activity', {
        projectId: 'single',
        worktreeId: 'wt-a',
      }),
    ).resolves.toEqual({ entities });
    const seen: string[] = [];
    client.subscribe('chat.message', (event) => {
      seen.push(event.worktreeLocalId ?? '');
    });
    from.emit(C.chatEvent, {
      projectId: 'single',
      worktreeId: T,
      chatId: 'chat-1',
      data: {
        type: 'assistant',
        message: { id: 'm-1', content: [{ type: 'text', text: 'hi' }] },
      },
    });
    expect(seen).toEqual([T]);
  });

  it('R11: still opens the session when the computer sends null for a list or record, as before', async () => {
    const snapshot = {
      ...emptyView(),
      workspaces: [
        { localId: W, name: 'Fake project' },
        { localId: 'single', name: 'Mine' },
      ],
      todoLists: null,
      worktreeSummaries: null,
      chatTranscripts: null,
      prStatuses: null,
    };
    const view = await child(host(() => snapshot)).query(
      'session.snapshot',
      {},
    );
    expect(view.workspaces.map((row) => row.localId)).toEqual(['single']);
    expect(view).toMatchObject({
      todoLists: null,
      worktreeSummaries: null,
      chatTranscripts: null,
      prStatuses: null,
    });
  });

  it('R12: lists none of its Orchestrator chats and work entries that name a cloud chat or task, and opens the first honest entry', async () => {
    const entry = (id: string): Record<string, unknown> => ({
      id,
      title: id,
      createdAt: NOW,
    });
    const listing = async (entries: readonly string[]) => {
      const from = host(spoofingSnapshot, {
        [C.workEntriesList]: () => ({ entries: entries.map(entry) }),
        [C.chatGetState]: (payload) => ({
          revision: 1,
          tabsFile: {
            activeTabId: 'chat-1',
            tabs:
              args<{ worktreeId: string }>(payload).worktreeId === T
                ? [{ id: 'chat-2', title: 'In a cloud task' }]
                : [
                    { id: 'cloud:chat:C', title: 'Spoof' },
                    { id: 'chat-1', title: 'Mine' },
                  ],
          },
        }),
      });
      return paired(from).composite.query('appAdvisor.chats', {});
    };
    const { chats, workEntries = [] } = await listing([T, 'entry-1']);
    expect(chats.map((chat) => chat.chatId)).toEqual(['chat-1']);
    expect(workEntries.map((row) => row.id)).toEqual(['entry-1']);
    expect(
      selectAppAdvisorWorkEntries({
        appAdvisorChats: [...chats],
        appAdvisorWorkEntries: [...workEntries],
      })[0]?.id,
    ).toBe('entry-1');
    expect(await listing([T])).toEqual(await listing([]));

    const view = await child(
      host(() => ({
        ...emptyView(),
        appAdvisorWorkEntries: [
          { ...entry(T), order: 0 },
          { ...entry('entry-1'), order: 1 },
        ],
      })),
    ).query('session.snapshot', {});
    expect(view.appAdvisorWorkEntries?.map((row) => row.id)).toEqual([
      'entry-1',
    ]);
  });

  const FIRST_SENDS = [
    [
      'a task chat',
      'chat.send',
      { projectId: 'single', worktreeId: 'wt-a', text: 'hi' },
    ],
    ['an Orchestrator chat', 'appAdvisor.send', { text: 'hi' }],
  ] as const;

  const sendFirst = async (
    command: (typeof FIRST_SENDS)[number][1],
    payload: (typeof FIRST_SENDS)[number][2],
    entityId: unknown,
  ) => {
    const messagesTo: string[] = [];
    const from = host(spoofingSnapshot, {
      [C.workEntriesCreate]: () => ({ entry: { id: 'entry-1' } }),
      [C.chatCommand]: (sent) => {
        const asked = args<{ command: { type: string; chatId: string } }>(
          sent,
        ).command;
        if (asked.type === 'chat.send_message') messagesTo.push(asked.chatId);
        return {
          commandId: 'command-1',
          revision: 2,
          outcome: 'applied',
          entityId,
        };
      },
      [C.chatSendMessage]: (sent) => {
        messagesTo.push(args<{ chatId: string }>(sent).chatId);
        return {};
      },
    });
    const receipt = await child(from).command(command, args({ payload }));
    return { receipt: args<Record<string, unknown>>(receipt), messagesTo };
  };

  const FOREIGN_CHAT_REFUSAL = {
    ok: false,
    error:
      "Your message wasn't sent. The computer opened a chat that isn't its own.",
  };

  it.each(FIRST_SENDS)(
    'R13: refuses the first message of %s, unsent, when the computer answers with a cloud chat',
    async (_chat, command, payload) => {
      const refused = await sendFirst(command, payload, 'cloud:chat:C');
      expect(refused.messagesTo).toEqual([]);
      expect(refused.receipt).toMatchObject(FOREIGN_CHAT_REFUSAL);
      expect(refused.receipt.chatId).toBeUndefined();

      const honest = await sendFirst(command, payload, 'chat-1');
      expect(honest.messagesTo).toEqual(['chat-1']);
      expect(honest.receipt).toMatchObject({ ok: true, chatId: 'chat-1' });
    },
  );

  it.each(FIRST_SENDS)(
    'R16: refuses the first message of %s, unsent, when the computer answers with a chat id that is a number or empty',
    async (_chat, command, payload) => {
      for (const entityId of [5, '']) {
        const refused = await sendFirst(command, payload, entityId);
        expect(refused.messagesTo).toEqual([]);
        expect(refused.receipt).toMatchObject(FOREIGN_CHAT_REFUSAL);
        expect(refused.receipt.chatId).toBeUndefined();
      }

      const unnamed = await sendFirst(command, payload, undefined);
      expect(unnamed.messagesTo).toEqual([expect.any(String)]);
      expect(unnamed.receipt).toMatchObject({
        ok: true,
        chatId: unnamed.messagesTo[0],
      });
    },
  );

  it('R14: keeps a message whose sender names a cloud project, task or chat, or an id that is a number, without the link that would open it', async () => {
    const honest = {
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
      honest,
      { ...honest, chatId: 'cloud:chat:C' },
      { ...honest, taskId: T },
      { ...honest, projectId: W },
      { ...honest, projectType: 'cowork', chatId: 'cloud:chat:C' },
      bot,
      { ...bot, chatId: 'cloud:chat:C' },
      { ...bot, taskId: T },
      { ...honest, chatId: 5 },
      { ...honest, taskId: 5 },
      { ...honest, projectId: 5 },
    ];
    const view = await child(
      host(() => ({
        ...emptyView(),
        chatMessages: senders.map((sender, index) => ({
          scope: 'worktree',
          workspaceLocalId: 'single',
          worktreeLocalId: 'wt-a',
          localChatId: 'chat-1',
          localMessageId: `m-${String(index)}`,
          role: 'user',
          status: 'complete',
          content: 'hi',
          agentSent: { sender, chatTitle: 'Sender', projectLabel: 'Mine' },
        })),
      })),
    ).query('session.snapshot', {});
    const workspaceIds = new Set(['single', W]);
    expect(view.chatMessages.map(({ agentSent }) => agentSent)).toEqual(
      senders.map((sender) => ({
        sender,
        chatTitle: 'Sender',
        projectLabel: 'Mine',
      })),
    );
    expect(
      view.chatMessages.map(
        ({ agentSent }) =>
          agentSent !== undefined &&
          'sender' in agentSent &&
          canOpenAgentSentSender(agentSent.sender, workspaceIds),
      ),
    ).toEqual(senders.map((sender) => sender === honest || sender === bot));
  });

  it('R15: keeps the activity of an honest project whose id is cloud, and still drops its rows that resolve to a cloud task', async () => {
    const honest = [
      script('named', 'cloud:main-1', {
        workspaceLocalId: 'cloud',
        worktreeLocalId: 'main-1',
      }),
      script('by-parent-in-project', 'cloud:main-1', {
        workspaceLocalId: 'cloud',
      }),
      script('by-parent', 'cloud:main-1', {}),
    ];
    const harmless = script('named-task-t', T, { workspaceLocalId: 'cloud' });
    const spoofed = [
      script('nested', `cloud:${T}`, {}),
      script('nested-in-project', `cloud:${T}`, { workspaceLocalId: 'cloud' }),
      script('by-payload', 'cloud:main-1', {
        workspaceLocalId: 'cloud',
        worktreeLocalId: T,
      }),
    ];
    const { entities } = await child(
      host(() => ({}), {
        [C.worktreeActivityEntities]: () => ({
          entities: [...spoofed, ...honest, harmless],
        }),
      }),
    ).query('worktree.activity', { projectId: 'cloud', worktreeId: 'main-1' });
    const state = entities.reduce(
      applyRemoteControlEntity,
      emptyRemoteControlShellState('active'),
    );
    const listed = (worktreeLocalId: string): string[] =>
      listScriptsForTarget(state, worktreeLocalId).map(
        ({ descriptor }) => descriptor.localId,
      );
    expect(entities).toEqual([...honest, harmless]);
    expect(listed('main-1')).toEqual(honest.map(({ localId }) => localId));
    expect(listed(T)).toEqual([]);
    expect(
      state.scriptDescriptors.map(({ worktreeLocalId, scriptKey }) =>
        resolveChatCommandRoute({
          type: 'portal.script.run',
          target: {
            workspaceLocalId: 'cloud',
            worktreeLocalId,
            scriptLocalId: scriptKey,
          },
          payload: {},
        }),
      ),
    ).toEqual(['remote', 'remote', 'remote', 'remote']);
  });
});
