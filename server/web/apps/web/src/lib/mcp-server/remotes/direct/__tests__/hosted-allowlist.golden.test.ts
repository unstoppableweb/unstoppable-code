import { createHash, randomUUID } from 'node:crypto';
import {
  HOSTED_ARCHIVE_CHANNELS,
  HOSTED_CHAT_COMMAND_CHANNEL,
  HOSTED_CONTROLLER_CHANNELS,
  HOSTED_DIRECT_CHANNELS,
  HOSTED_FORBIDDEN_CHANNEL_PATTERNS,
  HOSTED_FORBIDDEN_PATTERN_EXEMPTIONS,
  HOSTED_IDENTITY_CHANNEL,
  HOSTED_TASK_CHANNELS,
  HOSTED_TOOL_CAPABILITIES,
  HOSTED_TOOL_OPERATIONS,
  deriveRemoteIpcChannels,
  hostedInvocationAllowed,
  type HostedInvocationProfile,
} from '@canopy/protocol/remote-control/channels';
import {
  HOSTED_FIRST_PARTY_CLIENTS,
  isHostedMessagingFirstPartyClient,
  RemoteTransportDisconnectedError,
  type RemoteIpcTransport,
} from '@canopy/protocol/remote-control';
import type { RemoteControlCommandType } from '@canopy/protocol/remote-control/shell';
import type { HostedAdmissionUser } from '@/lib/device-relay/hosted-token';
import { baselinePolicy } from '@/lib/oauth-server/connection-policy';
import {
  mintRemoteEntityIds,
  workspaceTaskNamespace,
} from '../../entity-identities';
import {
  DIRECT_REMOTE_CAPABILITIES,
  decideRemoteRoute,
} from '../../hosted-routing';
import type { ResolvedRemote } from '../../types';
import type { ServerAuthorizedToolContext } from '../../../types';
import { createDirectCallSession } from '../call-session';
import {
  HostedChannelRefusedError,
  createHostedToolSession,
  hostedCapabilities,
} from '../hosted-tool-client';
import {
  HostedReplyMalformedError,
  createHostedHostOperations,
} from '../hosted-host-operations';
import { createHostedSessionPool } from '../session-pool';
import {
  createSlackOrchestratorSession,
  openSlackOrchestratorSession,
  waitForOrchestratorReply,
} from '../slack-orchestrator';
import {
  createDirectAgentReads,
  createDirectHostReads,
} from '../../../tools/remote/direct-reads';
import {
  runDirectWriteStep,
  sendDirectWriteCommand,
} from '../../../tools/remote/direct-writes';
import { hostTaskDeleteInputSchema } from '../../../host-wire/task-chat';
import {
  ConnectedCommandEnvelopeConflictError,
  runConnectedWriteCommandStep,
} from '../../../tools/remote/create-support';
import {
  DIRECT_OUTCOME_UNKNOWN_MESSAGE,
  directOutcomeAdvice,
} from '../../../tools/remote/common';
import {
  PROJECT_NAMESPACE,
  chatChildNamespace,
  chatParentNamespace,
} from '../../../tools/remote/projection';
import { connectedPipelineListRoute } from '../../../tools/remote/remote-pipeline-list';
import { connectedPipelineRunGetRoute } from '../../../tools/remote/remote-pipeline-run-get';
import { connectedPlanListRoute } from '../../../tools/remote/remote-plan-list';
import { connectedProjectGroupListRoute } from '../../../tools/remote/remote-project-group-list';
import { connectedTaskChatArchiveRoute } from '../../../tools/remote/remote-task-chat-archive';
import { connectedTaskChatCancelRoute } from '../../../tools/remote/remote-task-chat-cancel';
import { connectedTaskChatCreateRoute } from '../../../tools/remote/remote-task-chat-create';
import { connectedTaskChatGetRoute } from '../../../tools/remote/remote-task-chat-get';
import { connectedTaskChatPluginsListRoute } from '../../../tools/remote/remote-task-chat-plugins-list';
import { connectedTaskChatQueueUpdateRoute } from '../../../tools/remote/remote-task-chat-queue-update';
import { connectedTaskChatRespondRoute } from '../../../tools/remote/remote-task-chat-respond';
import { connectedTaskChatUpdateRoute } from '../../../tools/remote/remote-task-chat-update';
import { connectedTaskChatWaitRoute } from '../../../tools/remote/remote-task-chat-wait';
import { connectedTaskCreateRoute } from '../../../tools/remote/remote-task-create';
import { connectedTaskCreateRefListRoute } from '../../../tools/remote/remote-task-create-ref-list';
import { connectedTaskDeleteRoute } from '../../../tools/remote/remote-task-delete';
import { connectedTaskDiffGetRoute } from '../../../tools/remote/remote-task-diff-get';
import { connectedTaskHookListRoute } from '../../../tools/remote/remote-task-hook-list';
import { connectedTaskHookPauseSetRoute } from '../../../tools/remote/remote-task-hook-pause-set';
import { connectedTaskListRoute } from '../../../tools/remote/remote-task-list';
import { connectedTaskPullRequestGetRoute } from '../../../tools/remote/remote-task-pull-request-get';
import { connectedTaskUpdateRoute } from '../../../tools/remote/remote-task-update';
import { runConnectedTaskWait } from '../../../tools/remote/remote-task-wait';

jest.setTimeout(20_000);

type Row = Record<string, unknown>;
type Where = Row & { agentRemoteIdentity?: { is: Row } };

const mockClaims = new Map<
  string,
  { argumentsHash: string; result?: unknown }
>();
const mockProgress = new Map<string, unknown>();
let mockIdentities: Row[] = [];
let mockEntities: Row[] = [];
let mockCursors: Row[] = [];

const mockMatches = (row: Row, { OR, ...where }: Row): boolean =>
  (!Array.isArray(OR) || OR.some((one) => mockMatches(row, one))) &&
  Object.entries(where).every(
    ([key, value]) => value === undefined || row[key] === value,
  );
const mockOwned = (row: Row, { agentRemoteIdentity, ...where }: Where) =>
  mockMatches(row, where) &&
  mockIdentities.some(
    (identity) =>
      identity.id === row.agentRemoteIdentityId &&
      mockMatches(identity, agentRemoteIdentity?.is ?? {}),
  );

jest.mock('@/lib/prisma', () => ({
  prisma: {
    $executeRaw: async () => 1,
    $queryRaw: async () => [{ admission_id: '1', limited: false }],
    agentRemoteIdentity: {
      findFirst: async ({ where }: { where: Row }) =>
        mockIdentities.find((row) => mockMatches(row, where)) ?? null,
    },
    agentRemoteEntityIdentity: {
      createMany: async ({ data }: { data: Row[] }) => {
        for (const row of data) {
          const { agentRemoteIdentityId, entityKind, qualifiedLocalIdHash } =
            row;
          const key = {
            agentRemoteIdentityId,
            entityKind,
            qualifiedLocalIdHash,
          };
          if (!mockEntities.some((entity) => mockMatches(entity, key)))
            mockEntities.push({ ...row, externalId: randomUUID() });
        }
        return { count: data.length };
      },
      findMany: async ({
        where: { qualifiedLocalIdHash, ...where },
      }: {
        where: Where & { qualifiedLocalIdHash: { in: unknown[] } };
      }) =>
        mockEntities.filter(
          (row) =>
            mockOwned(row, where) &&
            qualifiedLocalIdHash.in.includes(row.qualifiedLocalIdHash),
        ),
      findFirst: async ({ where }: { where: Where }) =>
        mockEntities.find((row) => mockOwned(row, where)) ?? null,
    },
    agentRemoteTaskOrigin: {
      upsert: async () => ({ connectionExternalId: CONNECTION_ID }),
      findFirst: async () => null,
      findMany: async () => [],
    },
    agentCloudWriteReceipt: {
      findFirst: async () => null,
      updateMany: async () => ({ count: 1 }),
    },
    agentToolCursor: {
      create: async ({ data }: { data: Row }) => {
        const externalId = randomUUID();
        mockCursors.push({ ...data, externalId });
        return { externalId };
      },
      findFirst: async ({
        where: { expiresAt, ...where },
      }: {
        where: Row & { expiresAt: { gt: Date } };
      }): Promise<Row | null> =>
        mockCursors.find(
          (row) =>
            row.expiresAt instanceof Date &&
            row.expiresAt > expiresAt.gt &&
            mockMatches(row, where),
        ) ?? null,
    },
  },
}));

jest.mock('../../../cloud-write-receipts', () => {
  type Input = {
    operationKey: string;
    argumentsHash: string;
    result?: unknown;
    progress?: unknown;
  };
  const actual: Record<string, unknown> = jest.requireActual(
    '../../../cloud-write-receipts',
  );
  return {
    ...actual,
    claimCloudWriteReceipt: async (_context: unknown, input: Input) => {
      const saved = mockClaims.get(input.operationKey);
      if (saved && saved.argumentsHash !== input.argumentsHash)
        return { kind: 'conflict' };
      if (saved?.result !== undefined)
        return { kind: 'replay', result: saved.result };
      mockClaims.set(input.operationKey, {
        argumentsHash: input.argumentsHash,
      });
      return {
        kind: saved ? 'resume' : 'new',
        claimToken: '00000000-0000-4000-8000-0000000000aa',
      };
    },
    completeCloudWriteReceipt: async (_context: unknown, input: Input) => {
      const saved = mockClaims.get(input.operationKey);
      if (saved) saved.result = input.result;
      return input.result;
    },
    abandonCloudWriteReceipt: async (_context: unknown, input: Input) => {
      mockClaims.delete(input.operationKey);
    },
    readCloudWriteReceiptProgress: async (_context: unknown, input: Input) =>
      mockProgress.get(input.operationKey) ?? null,
    writeCloudWriteReceiptProgress: async (_context: unknown, input: Input) => {
      mockProgress.set(
        input.operationKey,
        JSON.parse(JSON.stringify(input.progress)),
      );
    },
  };
});

const WS = 'ws1';
const WT = 'wt1';
const CHAT = 'chat1';
const COWORK = 'cowork1';
const ENTRY = 'entry1';
const ENTRY_CHAT = 'chat-s';
const host = '0123456789';
const USER_ID = '00000000-0000-4000-8000-000000000001';
const REMOTE_ID = '00000000-0000-4000-8000-000000000002';
const CONNECTION_ID = '00000000-0000-4000-8000-000000000003';
const EPOCH = new Date(0).toISOString();
const HOST_PATH = '/Users/someone/private/repo';
const SNAPSHOT = 'desktop:session-snapshot';
const STALE = 'desktop:session-snapshot-stale';
const worktree = { projectId: WS, worktreeId: WT };
const chat = { ...worktree, chatId: CHAT };

const isRecord = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const record = (value: unknown): Row => (isRecord(value) ? value : {});
const coded = (code: string, message = code): Error =>
  Object.assign(new Error(message), { code });
const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
const eventually = async (done: () => boolean): Promise<void> => {
  const deadline = Date.now() + 2_000;
  while (!done()) {
    if (Date.now() >= deadline) throw new Error('Condition was not reached');
    await pause(5);
  }
};
const said = (id: string, role: string, text: string, timestamp: number) => ({
  id,
  role,
  timestamp,
  blocks: [{ type: 'text', text }],
});

const plan = {
  id: 'plan-1',
  ...worktree,
  source: 'claude',
  title: 'Plan',
  reviewStatus: 'pending',
  updatedAt: EPOCH,
};
const pipelineRun = {
  localId: 'run-1',
  runId: 'run-1',
  pipelineId: 'pipe-1',
  pipelineName: 'Build',
  workspaceLocalId: WS,
  worktreeLocalId: WT,
  status: 'succeeded',
  startedAt: EPOCH,
  finishedAt: EPOCH,
  outputTail: 'done',
  progress: { completedSteps: 2, totalSteps: 2 },
};
const usageLimits = {
  schemaVersion: 1,
  snapshotAt: EPOCH,
  accounts: [],
  sources: [],
  completeness: 'complete',
};

const FIXED: Row = {
  'desktop:session-snapshot-invalidate': undefined,
  'worktree:set-label': undefined,
  'worktree:set-hidden': undefined,
  'worktree:set-tracked-base-branch': undefined,
  'work-entries:update': undefined,
  'sidebar-item-groups:move-item': undefined,
  'provider-usage:limits-get': usageLimits,
  'app-advisor:slack-relevance': { score: 70 },
  'file-tree:roots': {
    roots: [{ repoId: 'repo-1', repoName: 'Repo', absolutePath: '/r/' }],
  },
  'file-tree:directory': {
    entries: [{ name: 'src', relativePath: 'src', kind: 'directory' }],
  },
  'file:read-content': {
    kind: 'text',
    content: 'body',
    sizeBytes: 4,
    modifiedAtMs: 1_000,
    truncated: false,
  },
  'tracked-plans:get': {
    ...plan,
    content: 'Body',
    latestRevisionNumber: 1,
    revisions: [
      {
        revisionNumber: 1,
        content: 'Body',
        source: 'claude',
        reviewStatus: 'pending',
      },
    ],
  },
  'tracked-plans:list': [plan],
  'activity:changed-files': {
    uncommitted: [
      { path: 'src/a.ts', status: 'modified', insertions: 1, deletions: 1 },
    ],
    committed: [
      { path: 'src/b.ts', status: 'added', insertions: 1, deletions: 0 },
    ],
  },
  'activity:file-diff': {
    oldValue: 'old\n',
    newValue: 'new\n',
    truncated: false,
    binary: false,
  },
  'github:get-pr-state': {
    workspaceLocalId: WS,
    worktreeLocalId: WT,
    number: 12,
    url: 'https://github.com/example/repo/pull/12',
    state: 'open',
    title: 'Fix the build',
    checkStatus: 'passing',
    reviewStatus: 'approved',
    hasConflicts: false,
    mergeReady: true,
    commentCount: 0,
    updatedAt: EPOCH,
  },
  'pipelines:list-for-worktree': {
    pipelines: [
      {
        workspaceLocalId: WS,
        worktreeLocalId: WT,
        pipelineId: 'pipe-1',
        name: 'Build',
        origin: 'project',
        triggerTypes: ['dispatch'],
      },
    ],
  },
  'pipelines:list-worktree-executions': { runs: [pipelineRun] },
  'pipelines:get-worktree-execution': pipelineRun,
  'work-entries:create': {
    entry: { id: 'entry-2', title: '', createdAt: EPOCH },
    reusedExistingEmpty: false,
  },
  'plugin-catalog:list': {
    collections: [],
    skills: [
      {
        sourceId: 'user',
        skillName: 'review',
        name: 'Review',
        description: '',
        source: 'user',
      },
    ],
    plugins: [],
    mcpServers: [],
  },
  'home:list-branch-targets': {
    supported: true,
    branches: [
      {
        name: 'main',
        isRemote: false,
        isCurrent: true,
        isUsedByWorktree: true,
        hasLocalRef: true,
        hasRemoteRef: true,
      },
    ],
    defaultBranch: 'main',
  },
  'worktree:activity-entities': {
    entities: [
      {
        entityType: 'hook_descriptor',
        localId: 'hook-1',
        payload: {
          workspaceLocalId: WS,
          worktreeLocalId: WT,
          name: 'Lint',
          hookKey: 'lint',
          triggerName: 'on-commit',
          paused: false,
        },
      },
    ],
  },
};

type Answer = (normal: () => unknown, arg: Row) => unknown;
const drop: Answer = () => {
  throw new RemoteTransportDisconnectedError('dropped');
};
const outdated: Answer = () => {
  throw coded('remote_channel_unavailable');
};

class FakeComputer implements RemoteIpcTransport {
  readonly calls: Array<{ channel: string; args: unknown[] }> = [];
  readonly violations: string[] = [];
  readonly listeners = new Set<{ channel: string; run: () => void }>();
  readonly archived = new Set<unknown>();
  private readonly answers = new Map<string, Answer[]>();
  profile: HostedInvocationProfile = {};
  projectType: 'single-repo' | 'multi-repo' = 'single-repo';
  turnActive = true;
  createdAt: string | undefined;
  delivery: 'accepted' | 'queued' | undefined;
  chatOutcome = 'applied';
  pendingQuestions: unknown[] = [];
  lastTurnEnd: Row | undefined;
  unsentReason: string | undefined;
  queue: Row[] = [];
  created: Row[] = [{ uuid: 'wt2', creation: { state: 'complete' } }];
  setupPhase: string | undefined;
  slackStates: Row[] = [];
  slackTranscript: Row[] = [];

  next(channel: string, ...answers: Answer[]): void {
    this.answers.set(channel, answers);
  }

  async invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    this.calls.push({ channel, args });
    if (
      !HOSTED_CONTROLLER_CHANNELS.includes(channel) ||
      !hostedInvocationAllowed(channel, args, this.profile)
    ) {
      this.violations.push(channel);
      throw new Error(`Refused ${channel}`);
    }
    const arg = record(args[0]);
    const normal = (): unknown => this.reply(channel, arg);
    return (this.answers.get(channel)?.shift() ?? normal)(normal, arg);
  }

  send(channel: string): void {
    this.violations.push(channel);
  }

  on(channel: string, run: () => void): () => void {
    if (!HOSTED_CONTROLLER_CHANNELS.includes(channel))
      this.violations.push(channel);
    const entry = { channel, run };
    this.listeners.add(entry);
    return () => this.listeners.delete(entry);
  }

  changed(): void {
    for (const { channel, run } of [...this.listeners])
      if (channel === STALE) run();
  }

  count(...channels: string[]): number {
    return this.calls.filter((call) => channels.includes(call.channel)).length;
  }

  private snapshot(arg: Row): Row {
    const only = arg.workspaceLocalId;
    const listed = (...ids: string[]): boolean =>
      !ids.some((id) => this.archived.has(id));
    const queued = this.queue.length > 0 && {
      queuedMessages: this.queue.map((entry) => ({
        origin: 'desktop',
        enqueuedAtMs: 1,
        ...entry,
      })),
    };
    const task = {
      localId: WT,
      workspaceLocalId: WS,
      branch: 'main',
      ...(this.createdAt && { createdAt: this.createdAt }),
    };
    const summary = {
      localId: CHAT,
      chatId: CHAT,
      scope: 'worktree',
      workspaceLocalId: WS,
      worktreeLocalId: WT,
      title: 'Fix the build',
      ...(this.turnActive && { turnActive: true }),
      pendingQuestions: this.pendingQuestions,
      availableModels: [{ kind: 'model', id: 'model-a', available: true }],
      ...queued,
    };
    const standalone = {
      localId: ENTRY_CHAT,
      projectLocalId: COWORK,
      workEntryId: ENTRY,
      title: 'Notes chat',
      ...queued,
      ...(arg.standaloneChatLocalId === ENTRY_CHAT &&
        this.lastTurnEnd && { lastTurnEnd: this.lastTurnEnd }),
    };
    return {
      workspaces: [
        { localId: WS, name: 'Repo', type: this.projectType, itemGroups: [] },
        { localId: COWORK, name: 'Notes', type: 'cowork' },
      ].filter(({ localId }) => only === undefined || localId === only),
      worktrees: only !== COWORK && listed(WT) ? [task] : [],
      chatSummaries:
        arg.includeChatSummaries === true && only !== COWORK && listed(WT, CHAT)
          ? [summary]
          : [],
      standaloneChats: only === undefined && listed(ENTRY) ? [standalone] : [],
    };
  }

  private reply(channel: string, arg: Row): unknown {
    if (channel in FIXED) return FIXED[channel];
    switch (channel) {
      case SNAPSHOT:
        return this.snapshot(arg);
      case 'app-advisor:slack-turn-status':
        return (
          this.slackStates.shift() ?? {
            state: 'completed',
            worktreeId: 'slack-entry-1',
            closed: true,
          }
        );
      case 'chat:get-transcript-page':
        return {
          messages:
            arg.projectId === 'app-advisor'
              ? this.slackTranscript
              : [
                  said('user-1', 'user', 'Fix the build', 1),
                  this.unsentReason === undefined
                    ? said('assistant-1', 'assistant', 'Fixed.', 2)
                    : said('user-1-send-error', 'system', this.unsentReason, 2),
                ],
          transcriptRevision: 1,
        };
      case 'projects:load': {
        const worktrees = [{ uuid: WT, displayName: 'otter' }, ...this.created];
        return { items: [{ id: WS, type: this.projectType, worktrees }] };
      }
      case 'worktree:create':
      case 'workspace:create-worktree':
        return {
          id: 'wt2',
          branchName: 'agent/task',
          ...(this.setupPhase && { setupPhase: this.setupPhase }),
        };
      case 'chat:cancel':
        return {
          outcome: this.turnActive ? 'stop_requested' : 'turn_not_active',
        };
      case 'hook:change-pause':
        return {
          ok: true,
          pausedHookKeys: arg.kind === 'pause' ? ['lint'] : [],
        };
      case 'chat:queue-edit':
        this.queue = this.queue.map((entry) =>
          entry.id === arg.entryId ? { ...entry, text: arg.text } : entry,
        );
        return undefined;
      case 'chat:queue-cancel':
      case 'chat:queue-force':
        this.queue = this.queue.filter((entry) => entry.id !== arg.entryId);
        return undefined;
      case 'sidebar-item-groups:create':
        return {
          id: 'grp-1',
          name: arg.name,
          color: arg.color ?? 'neutral',
          collapsed: false,
          memberIds: [arg.itemId],
        };
      case 'worktree:archive':
      case 'workspace:archive-worktree':
        this.archived.add(arg.worktreeId);
        return { success: true, warnings: [HOST_PATH] };
      case 'work-entries:delete':
        this.archived.add(arg.entryId);
        return { browserCleanupPending: false };
      case HOSTED_CHAT_COMMAND_CHANNEL: {
        const command = record(arg.command);
        const applied = this.chatOutcome === 'applied';
        if (command.type === 'chat.archive_tab' && applied)
          this.archived.add(command.tabId);
        return {
          commandId: arg.commandId,
          revision: 1,
          outcome: this.chatOutcome,
          entityId: command.chatId ?? command.tabId,
          messageId: command.userMessageId,
          ...(arg.projectId === 'app-advisor' && {
            worktreeId: 'slack-entry-1',
          }),
          ...(command.type === 'chat.send_message' &&
            this.delivery && { delivery: this.delivery }),
        };
      }
      default:
        throw new Error(`No reply for ${channel}`);
    }
  }
}

const computers: FakeComputer[] = [];

function openSession(computer: FakeComputer) {
  const closed = new Set<() => void>();
  const session = createHostedToolSession(computer, (listener) => {
    closed.add(listener);
    return () => closed.delete(listener);
  });
  const remote: ResolvedRemote = {
    identityId: 7,
    hostCode: host,
    os: 'mac',
    remoteId: REMOTE_ID,
    sessionId: 0,
    name: 'Mac',
    hostname: null,
    appVersion: '1.0.0',
    connection: 'active',
    lastSeenAt: new Date(),
    capabilities: DIRECT_REMOTE_CAPABILITIES,
    direct: {
      relayDeviceId: 'relay-device',
      stableDeviceIdentity: 'install-1',
      online: true,
      session: { open: () => Promise.resolve({ ok: true, session }) },
    },
  };
  const close = (): void => {
    for (const listener of [...closed]) listener();
  };
  return { session, remote, close };
}

const toolContext = (): ServerAuthorizedToolContext => ({
  server: 'tasks',
  connection: {
    id: 1,
    externalId: CONNECTION_ID,
    revision: 1,
    status: 'active',
    expiresAt: null,
    clientName: 'Agent',
    label: null,
    verified: true,
    createdAt: new Date(0),
  },
  policy: baselinePolicy('tasks'),
  grantedScopes: ['tasks:read', 'tasks:write'],
  user: { id: 1, externalId: USER_ID },
  clientId: 'client',
  origin: 'https://example.test',
  now: new Date(),
  openFeatureGates: new Set(['remote:control']),
  registry: [],
});

interface Route<Input, Output> {
  connected: (
    input: Input,
    context: ServerAuthorizedToolContext,
    remote: ResolvedRemote,
  ) => Promise<Output>;
}

const step = (
  operationKey: string,
  type: RemoteControlCommandType,
  payload: Row,
) => ({
  toolName: 'task_update',
  operationKey,
  claimToken: 'claim',
  stepKey: 'step',
  type,
  payload,
});

async function connect(change: Partial<FakeComputer> = {}) {
  const computer = Object.assign(new FakeComputer(), change);
  computers.push(computer);
  const opened = openSession(computer);
  const context = toolContext();
  const mint = async (
    entityKind: Parameters<typeof mintRemoteEntityIds>[2]['entityKind'],
    parentNamespace: string,
    localId: string,
  ): Promise<string> => {
    const ids = await mintRemoteEntityIds(context, opened.remote, {
      entityKind,
      parentNamespace,
      localIds: [localId],
    });
    return ids.get(localId) ?? '';
  };
  const task = {
    kind: 'worktree' as const,
    localWorkspaceId: WS,
    localWorktreeId: WT,
  };
  const inChat = chatChildNamespace({ ...task, localChatId: CHAT });
  const inEntry = chatParentNamespace({
    kind: 'standalone',
    localWorkspaceId: COWORK,
    localWorktreeId: null,
  });
  return {
    ...opened,
    computer,
    context,
    mint,
    projectId: await mint('PROJECT', PROJECT_NAMESPACE, WS),
    notesId: await mint('PROJECT', PROJECT_NAMESPACE, COWORK),
    taskId: await mint('WORKTREE', workspaceTaskNamespace(WS), WT),
    entryTaskId: await mint(
      'WORK_ENTRY',
      workspaceTaskNamespace(COWORK),
      ENTRY,
    ),
    chatId: await mint('TASK', chatParentNamespace(task), CHAT),
    entryChatId: await mint('TASK', inEntry, ENTRY_CHAT),
    questionId: await mint('QUESTION', inChat, 'question-1'),
    turnId: await mint('TURN', inChat, 'message-1'),
    queuedId: await mint('MESSAGE', inChat, 'queued-1'),
    call: <Input, Output>(route: Route<Input, Output>, input: Input) =>
      route.connected(input, context, opened.remote),
    recall: <Input, Output>(route: Route<Input, Output>, input: Input) =>
      route.connected(input, toolContext(), openSession(computer).remote),
    write: (
      input: ReturnType<typeof step> & { retryFailedAttempts?: boolean },
    ) => runDirectWriteStep(context, opened.remote, input),
  };
}

const refused = (code: string, more: Row = {}) => ({
  ok: false,
  error: { code, ...more },
});

beforeEach(() => {
  mockIdentities = [
    { id: 7, userId: 1, externalId: REMOTE_ID, hostCode: host },
  ];
  mockEntities = [];
  mockCursors = [];
  mockClaims.clear();
  mockProgress.clear();
});

afterEach(() => {
  const leftovers = computers
    .splice(0)
    .map(({ violations, listeners }) => [violations, listeners.size]);
  expect(leftovers).toEqual(leftovers.map(() => [[], 0]));
});

describe('what a hosted session may ask of a computer', () => {
  const allowed = hostedInvocationAllowed;
  const long = 'x'.repeat(200_001);
  const selections = {
    collectionIds: ['collection-1'],
    skillRefs: [{ sourceId: 'user', skillName: 'review' }],
    pluginRefs: [{ marketplaceId: 'market', pluginName: 'lint' }],
    mcpServerRefs: [{ serverId: 'server', configId: 'config' }],
  };
  const badSelections = [
    { ...selections, bundleIds: [] },
    { ...selections, collectionIds: [7] },
    { ...selections, collectionIds: Array(101).fill('c') },
    { ...selections, collectionIds: undefined },
    { ...selections, skillRefs: [{ sourceId: 'user' }] },
    { ...selections, skillRefs: Array(101).fill(selections.skillRefs[0]) },
    { ...selections, pluginRefs: [{ marketplaceId: 'm', pluginName: '' }] },
    { ...selections, pluginRefs: 'lint' },
    {
      ...selections,
      mcpServerRefs: [{ serverId: 's', configId: 'c', owner: 'x' }],
    },
  ];
  const command = (value: Row): Row => ({
    schemaVersion: 1,
    commandId: 'c',
    ...worktree,
    command: value,
  });
  const without = (value: Row, key: string): Row =>
    Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
  const broken = (value: Row, optional: readonly string[]): Row[] => [
    { ...value, extra: 1 },
    ...Object.entries(value).flatMap(([key, item]) => [
      ...(optional.includes(key) ? [] : [without(value, key)]),
      ...(/(Id|Key|model|Type|Harness|Level)$/.test(key) && item !== null
        ? ['', 'x'.repeat(257), 7].map((bad) => ({ ...value, [key]: bad }))
        : []),
    ]),
  ];

  const answer = { question: 'Which branch?', selectedOptions: ['main'] };
  type Rule = readonly [value: Row, optional?: string[], refused?: Row[]];
  const patch = (accepted: Row): Rule => [
    { type: 'chat.patch_tab_settings', tabId: CHAT, patch: accepted },
  ];
  const chatCommands: Rule[] = [
    [
      {
        type: 'chat.send_message',
        chatId: CHAT,
        userMessageId: 'm',
        text: 'Hi',
        model: 'model-a',
        planMode: true,
      },
      ['model', 'planMode'],
      [
        { text: '' },
        { text: long },
        { planMode: 'yes' },
        { approvalMode: 'bypassPermissions' },
        { attachmentPaths: ['/etc/hosts'] },
        { planReviewApproval: { requestId: 'r', planId: 'p' } },
        { trackedPlanImplementation: { planId: 'p' } },
      ],
    ],
    [
      {
        type: 'chat.create_tab',
        tabId: CHAT,
        model: 'model-a',
        planMode: false,
        pluginSelections: selections,
      },
      ['model', 'planMode', 'pluginSelections'],
      [
        { planMode: 1 },
        ...badSelections.map((bad) => ({ pluginSelections: bad })),
      ],
    ],
    [
      {
        type: 'chat.answer_question',
        chatId: CHAT,
        questionId: 'question-1',
        answers: [
          { ...answer, questionId: 'part-1' },
          { ...answer, selectedOptions: [], freeformText: '' },
        ],
      },
      [],
      [
        { decision: 'allow' },
        { approvalMode: 'bypassPermissions' },
        { answers: [] },
        { answers: Array(17).fill(answer) },
        { answers: [{ ...answer, approved: true }] },
        { answers: [{ ...answer, questionId: '' }] },
        { answers: [{ ...answer, question: '' }] },
        { answers: [{ ...answer, selectedOptions: 'main' }] },
        { answers: [{ ...answer, selectedOptions: [''] }] },
        { answers: [{ ...answer, selectedOptions: Array(65).fill('a') }] },
        { answers: [{ ...answer, freeformText: long }] },
      ],
    ],
    [
      {
        type: 'chat.set_model',
        tabId: CHAT,
        model: 'model-a',
        providerType: 'codex',
        executionHarness: 'codex',
      },
      ['executionHarness'],
    ],
    [
      {
        type: 'chat.steer_queued_message',
        chatId: CHAT,
        queuedMessageId: 'queued-1',
        queuedMessageRevision: 0,
      },
      ['queuedMessageRevision'],
      [{ queuedMessageRevision: -1 }, { queuedMessageRevision: 0.5 }],
    ],
    [
      { type: 'chat.archive_tab', tabId: CHAT },
      [],
      [{ keepSession: true }, { unread: true }],
    ],
    patch({ modelConfig: { thinkingLevel: 'high', fastMode: true } }),
    patch({ planMode: false, pluginSelections: selections }),
  ];
  const badPatches: unknown[] = [
    null,
    {},
    { modelSelectionMode: 'auto' },
    { modelSelectionMode: 'manual' },
    { modelSelectionMode: null },
    { modelConfig: {} },
    { modelConfig: { speed: 'fast' } },
    { modelConfig: { fastMode: 'yes' } },
    { modelConfig: { thinkingLevel: '' } },
    { planMode: 'yes' },
    { planMode: true, autoArchive: false },
    { title: 'Renamed' },
    { customTitle: 'Renamed' },
    { proposalMode: true },
    { deferredToolsAllowed: true },
    { pendingPlanExit: null },
    { trackedPlanReviewStatus: 'approved' },
    { trackedPlanImplementation: null },
    ...badSelections.map((pluginSelections) => ({ pluginSelections })),
  ];

  const archive = { lockAfterArchive: true, deleteBranch: false };
  const badArchives = [
    { lockAfterArchive: false },
    { lockAfterArchive: 'true' },
    { deleteBranch: true },
    { repoPath: HOST_PATH },
    { typedRefusal: true },
    { deleteWithoutRetentionIfMissing: true },
    { remainingWorktreeOrder: [] },
    { expectedCreatedAt: '' },
    { expectedCreatedAt: 1 },
    { expectedCreatedAt: 'x'.repeat(65) },
  ];
  const createdAt = '2026-11-21T09:30:15.123+00:00';
  const queued = { ...chat, entryId: 'queued-1' };
  const names = ['', 'a\nb', 'x'.repeat(513)];
  const scope = { workspaceLocalId: WS };
  const badScopes = [
    { scope: { appAdvisor: true } },
    { scope: { ...scope, appAdvisor: true } },
    { scope: { workspaceLocalId: '' } },
  ];
  const file = { fileRootId: 'repo', relativePath: 'README.md' };
  const badBranches = [
    '',
    null,
    '@',
    'HEAD',
    '-f',
    'a b',
    'a\tb',
    'a..b',
    'a//b',
    '/a',
    'a/',
    'a.',
    'main@{1}',
    '.hidden/x',
    'feature.lock/x',
    'x'.repeat(257),
  ];
  const channels: Record<string, Rule[]> = {
    'provider-usage:limits-get': [[{}]],
    'chat:cancel': [[{ ...chat, expectedUserMessageId: 'message-1' }]],
    'work-entries:create': [
      [{ projectId: WS }, [], [{ title: 'Mine' }, { sidebarItemGroupId: 'g' }]],
    ],
    'file:read-content': [
      [
        { absolutePath: '/r/README.md', workspaceTarget: worktree, file },
        ['absolutePath', 'file'],
        [
          { absolutePath: 7 },
          { absolutePath: undefined, file: undefined },
          { allowedRoot: 'codex-generated-images' },
          { workspaceTarget: { projectId: WS } },
          { workspaceTarget: { ...worktree, repoId: 'r' } },
          { file: { ...file, fileRootId: '' } },
          { file: { fileRootId: 'repo' } },
          { file: { ...file, allowedRoot: '/' } },
        ],
      ],
    ],
    'plugin-catalog:list': [[{ projectId: WS }]],
    'home:list-branch-targets': [[{ workspaceId: WS }]],
    'worktree:activity-entities': [[worktree]],
    'hook:change-pause': [
      [
        { ...worktree, kind: 'pause', hookKey: 'lint' },
        [],
        [{ all: true }, { kind: 'run' }],
      ],
      [{ ...worktree, kind: 'resume', all: true }, [], [{ all: false }]],
    ],
    'chat:queue-cancel': [[queued]],
    'chat:queue-force': [[queued]],
    'chat:queue-edit': [
      [
        { ...queued, text: 'Run it' },
        [],
        [
          { text: '' },
          { text: long },
          { attachmentPaths: ['/etc/hosts'] },
          { fileReferences: [] },
        ],
      ],
    ],
    'worktree:set-label': [
      [
        { ...worktree, label: 'Fix the build' },
        ['label'],
        [...names, null].map((label) => ({ label })),
      ],
    ],
    'worktree:set-hidden': [
      [{ ...worktree, hidden: true }, [], [{ hidden: 'yes' }]],
      [{ ...worktree, hidden: false }],
    ],
    'worktree:set-tracked-base-branch': [
      [
        { workspaceId: WS, worktreeId: WT, baseBranch: 'feature/x' },
        [],
        badBranches.map((baseBranch) => ({ baseBranch })),
      ],
    ],
    'work-entries:update': [
      [
        { projectId: WS, entryId: ENTRY, title: 'Notes' },
        [],
        [{ status: 'done' }, ...names.map((title) => ({ title }))],
      ],
      [{ projectId: WS, entryId: ENTRY, title: null }],
    ],
    'sidebar-item-groups:create': [
      [
        { scope, itemId: WT, name: 'Release', color: 'categorical-2' },
        ['color'],
        [
          { color: 'pink' },
          ...[...names, '   '].map((name) => ({ name })),
          ...badScopes,
        ],
      ],
    ],
    'sidebar-item-groups:move-item': [
      [
        { scope, itemId: WT, groupId: 'grp-1' },
        [],
        [{ groupId: 'group-1' }, { before: 'wt2' }, ...badScopes],
      ],
      [{ scope, itemId: WT, groupId: null }],
    ],
    'worktree:archive': [
      [
        { ...worktree, ...archive, expectedCreatedAt: createdAt },
        ['expectedCreatedAt'],
        badArchives,
      ],
    ],
    'workspace:archive-worktree': [
      [
        {
          workspaceId: WS,
          worktreeId: WT,
          ...archive,
          expectedCreatedAt: createdAt,
        },
        ['expectedCreatedAt'],
        badArchives,
      ],
    ],
    'work-entries:delete': [
      [
        { projectId: WS, entryId: ENTRY, lockAfterArchive: true },
        [],
        [{ lockAfterArchive: false }, { lockAfterArchive: 'true' }],
      ],
    ],
  };

  it('opens exactly the channels the hosted tools need, and none with a forbidden effect', () => {
    const operations = {
      operations: HOSTED_TOOL_OPERATIONS,
      capabilities: HOSTED_TOOL_CAPABILITIES,
    };
    expect([...HOSTED_CONTROLLER_CHANNELS].sort()).toEqual(
      [
        ...new Set<string>([
          ...deriveRemoteIpcChannels(operations),
          HOSTED_CHAT_COMMAND_CHANNEL,
          HOSTED_IDENTITY_CHANNEL,
          ...HOSTED_DIRECT_CHANNELS,
        ]),
      ].sort(),
    );
    expect(
      HOSTED_CONTROLLER_CHANNELS.filter((channel) => !(channel in channels)),
    ).toEqual([
      'activity:changed-files',
      'activity:file-diff',
      'app-advisor:messaging-turn-status',
      'app-advisor:slack-relevance',
      'app-advisor:slack-turn-status',
      'bot-triggers:deliver',
      'chat:command',
      'chat:event',
      'chat:get-transcript-page',
      'desktop:session-snapshot',
      'desktop:session-snapshot-invalidate',
      'desktop:session-snapshot-stale',
      'file-tree:directory',
      'file-tree:roots',
      'github:get-pr-state',
      'pipelines:get-worktree-execution',
      'pipelines:list-for-worktree',
      'pipelines:list-worktree-executions',
      'projects:load',
      'remote-control:install-id',
      'tracked-plans:get',
      'tracked-plans:list',
      'workflow-webhooks:catalog',
      'workflow-webhooks:disable',
      'workflow-webhooks:health',
      'workflow-webhooks:publish',
      'workflow-webhooks:start',
      'workflow-webhooks:status',
      'workspace:create-worktree',
      'worktree:create',
    ]);
    const reviewed = [
      'chat:queue-force',
      'work-entries:delete',
      'workspace:archive-worktree',
      'worktree:archive',
    ];
    expect([...HOSTED_FORBIDDEN_PATTERN_EXEMPTIONS.keys()]).toEqual(reviewed);
    expect(
      HOSTED_CONTROLLER_CHANNELS.filter((channel) =>
        HOSTED_FORBIDDEN_CHANNEL_PATTERNS.some((rule) => rule.test(channel)),
      ),
    ).toEqual(reviewed);
    expect(Object.keys(channels)).toEqual(
      expect.arrayContaining([
        ...Object.values(HOSTED_TASK_CHANNELS),
        ...Object.values(HOSTED_ARCHIVE_CHANNELS),
      ]),
    );
    for (const channel of [
      'tracked-plans:update',
      'chat:get-state',
      'hook:run',
      'worktree:discard',
      'work-entries:list-archived',
      'sidebar-item-groups:ungroup',
    ])
      expect([channel, HOSTED_CONTROLLER_CHANNELS.includes(channel)]).toEqual([
        channel,
        false,
      ]);
    expect(hostedCapabilities()).toMatchObject({
      worktreeBranching: false,
      worktreeBaseBranch: false,
      worktreeActivityRows: false,
      itemGrouping: false,
      worktreeRemoval: false,
      standaloneChatArchive: false,
    });
    const { capabilities } = openSession(new FakeComputer()).session.client;
    expect({
      planProposalReview: capabilities.planProposalReview === true,
      planReview: capabilities.chatWorkflows?.planReview === true,
      failureRetry: capabilities.chatFailureRetry === true,
      deferredPluginPolicy: capabilities.deferredPluginPolicy === true,
      createTabSettings: capabilities.chatCreateTabSettings === true,
    }).toEqual({
      planProposalReview: false,
      planReview: false,
      failureRetry: false,
      deferredPluginPolicy: false,
      createTabSettings: false,
    });
  });

  it.each(Object.entries(channels))(
    'takes only the reviewed argument on %s',
    (channel, rules) => {
      expect(HOSTED_CONTROLLER_CHANNELS).toContain(channel);
      const passed: unknown[] = [];
      for (const [value, optional = [], more = []] of rules) {
        expect([value, allowed(channel, [value])]).toEqual([value, true]);
        for (const key of optional)
          expect([key, allowed(channel, [without(value, key)])]).toEqual([
            key,
            true,
          ]);
        const cases = [
          ...broken(value, optional),
          ...more.map((change) => ({ ...value, ...change })),
          null,
          'x',
          [],
        ].map((argument) => [argument]);
        passed.push(
          ...[...cases, [], [value, {}]].filter((args) =>
            allowed(channel, args),
          ),
        );
      }
      expect(passed).toEqual([]);
    },
  );

  it('sends only reviewed chat commands, fields and settings', () => {
    const passed: unknown[] = [];
    const refuse = (...args: unknown[]): void => {
      if (allowed('chat:command', args)) passed.push(args);
    };
    for (const [value, optional = [], more = []] of chatCommands) {
      const accepted = [value, ...optional.map((key) => without(value, key))];
      for (const each of accepted)
        expect([each, allowed('chat:command', [command(each)])]).toEqual([
          each,
          true,
        ]);
      for (const bad of [
        ...broken(value, optional),
        ...more.map((change) => ({ ...value, ...change })),
      ])
        refuse(command(bad));
    }
    for (const bad of badPatches)
      refuse(
        command({ type: 'chat.patch_tab_settings', tabId: CHAT, patch: bad }),
      );
    for (const unreviewed of [
      {
        type: 'chat.respond_to_approval',
        chatId: CHAT,
        approvalId: 'a',
        decision: 'allow',
      },
      { type: 'chat.dismiss_question', chatId: CHAT, questionId: 'q' },
      { type: 'chat.set_approval_mode', chatId: CHAT },
      { type: 'chat.close_tab', tabId: CHAT },
      { type: 'chat.mark_read', chatId: CHAT },
      { type: 'chat.reorder_tabs', tabIds: [CHAT] },
    ])
      refuse(command(unreviewed));
    const send = command({ type: 'chat.archive_tab', tabId: CHAT });
    for (const bad of broken(send, [])) refuse(bad);
    for (const change of [
      { schemaVersion: 2 },
      { origin: 'automation' },
      { command: null },
      { command: {} },
    ])
      refuse({ ...send, ...change });
    refuse(send, {});
    refuse();
    expect(passed).toEqual([]);
  });

  it('never touches a Bot project, wherever a call names it', async () => {
    const named: Array<[string, Row]> = [
      ['chat:command', command({ type: 'chat.archive_tab', tabId: CHAT })],
      ['chat:get-transcript-page', chat],
      ['tracked-plans:list', worktree],
      ...Object.entries(channels)
        .filter(([channel]) => channel !== 'provider-usage:limits-get')
        .map(([channel, [rule]]): [string, Row] => [channel, rule?.[0] ?? {}]),
    ];
    const bots = ['app-advisor', 'bot--01hzzzzzzzzzzzzzzzzzzzzzzz'];
    for (const [channel, value] of named) {
      const as = (id: string): unknown =>
        JSON.parse(JSON.stringify(value).replaceAll(`"${WS}"`, `"${id}"`));
      expect([channel, allowed(channel, [as(WS)])]).toEqual([channel, true]);
      for (const bot of bots)
        expect([channel, bot, allowed(channel, [as(bot)])]).toEqual([
          channel,
          bot,
          false,
        ]);
    }
    const { session, computer } = await connect();
    const target = { ...worktree, commandId: 'c' };
    const message = { chatId: CHAT, userMessageId: 'm' };
    for (const projectId of bots)
      for (const call of [
        session.chat.createTab({ ...target, projectId }, { chatId: CHAT }),
        session.host.createWorkEntry(projectId),
      ])
        await expect(call).rejects.toBeInstanceOf(HostedChannelRefusedError);
    await expect(
      session.chat.sendMessage(target, { ...message, text: long }),
    ).rejects.toBeInstanceOf(HostedChannelRefusedError);
    expect(computer.calls).toEqual([]);
  });

  describe('for the web’s own workers', () => {
    const turn = { chatId: 'thread-1', userMessageId: 'message-1' };
    const send = (target: string, change: Row = {}, more: Row = {}): Row => ({
      schemaVersion: 1,
      commandId: 'c',
      projectId: 'app-advisor',
      worktreeId: target,
      command: { type: 'chat.send_message', ...turn, text: 'Hi', ...change },
      ...more,
    });
    const page = {
      projectId: 'app-advisor',
      worktreeId: 'slack-entry-1',
      chatId: CHAT,
    };
    const event = {
      source: 'linear',
      kind: 'mentioned',
      dedupeKey: 'linear:comment:1',
      itemKey: 'linear:issue:1',
      occurredAt: '2026-12-15T12:00:00.000Z',
      title: 'ENG-1 Title',
      url: 'https://linear.app/acme/issue/ENG-1',
      body: '@design-review please',
    };
    const deliver = { schemaVersion: 1, events: [event] };

    it('gives each worker its own reviewed calls and no other worker’s', () => {
      const messaging = ['slack', 'telegram', 'discord', 'webhook'];
      expect(
        HOSTED_FIRST_PARTY_CLIENTS.filter(isHostedMessagingFirstPartyClient),
      ).toEqual(messaging);
      const calls: Array<[string, unknown, readonly string[]]> = [
        ...messaging.map((client): [string, unknown, readonly string[]] => [
          'chat:command',
          send(`${client}-conversations`),
          [client],
        ]),
        ['chat:get-transcript-page', page, messaging],
        ['app-advisor:messaging-turn-status', turn, messaging],
        ['app-advisor:slack-turn-status', turn, ['slack']],
        ['app-advisor:slack-relevance', { text: 'Why?' }, ['slack']],
        [
          'chat:command',
          send('slack-conversations', { turn: 'ambient' }),
          ['slack'],
        ],
        [
          'chat:command',
          send('telegram-conversations', { turn: 'ambient' }),
          [],
        ],
        ['bot-triggers:deliver', deliver, ['bot-triggers']],
        [
          'workflow-webhooks:disable',
          {
            schemaVersion: 1,
            bindingId: '11111111-1111-4111-8111-111111111111',
          },
          ['webhook-workflow'],
        ],
        [SNAPSHOT, {}, []],
        ['work-entries:create', { projectId: WS }, []],
        ['plugin-catalog:list', { projectId: WS }, []],
      ];
      for (const [channel, value, clients] of calls)
        expect([
          channel,
          value,
          HOSTED_FIRST_PARTY_CLIENTS.filter((firstPartyClient) =>
            allowed(channel, [value], { firstPartyClient }),
          ),
        ]).toEqual([channel, value, clients]);
      for (const [channel, value, clients] of calls)
        if (clients.length > 0) expect(allowed(channel, [value])).toBe(false);
    });

    it('takes a reply in a Slack thread that a Bot started only with the Bot and the chat it came from', () => {
      const source = { projectId: WS, worktreeId: 'w-1', chatId: CHAT };
      const botId = 'app_advisor';
      const answers = [
        { thread: { botId, source: { ...source, message: 'Posted' } } },
        { turn: 'ambient', thread: { botId } },
        { turn: 'ambient', thread: { botId, source } },
        { thread: { botId, source: { ...source, path: '/tmp' } } },
        { thread: {} },
      ].map((change) =>
        allowed('chat:command', [send('slack-conversations', change)], {
          firstPartyClient: 'slack',
        }),
      );
      expect(answers).toEqual([true, true, false, false, false]);
    });

    it('holds each worker’s call to its exact shape', () => {
      const target = 'slack-conversations';
      const twenty = Array.from({ length: 20 }, (_, index) => ({
        ...event,
        dedupeKey: `k${index}`,
      }));
      const slack = { firstPartyClient: 'slack' as const };
      const bots = { firstPartyClient: 'bot-triggers' as const };
      const deliverChannel = 'bot-triggers:deliver';
      expect(
        allowed(deliverChannel, [{ ...deliver, events: twenty }], bots),
      ).toBe(true);
      const calls: Array<[HostedInvocationProfile, string, unknown[]]> = [
        [
          slack,
          'chat:command',
          [
            send('slack-entry-1'),
            send(target, {}, worktree),
            send(target, {}, { commandId: '' }),
            send(target, {}, { schemaVersion: 2 }),
            send(target, { model: 'm' }),
            send(target, { text: '' }),
            send(target, { chatId: '' }),
            send(target, { type: 'chat.archive_tab' }),
            send(target, { turn: 'other' }),
          ],
        ],
        [
          slack,
          'chat:get-transcript-page',
          [
            { ...page, projectId: WS },
            { ...page, worktreeId: 'telegram-conversations' },
            { ...page, archivedContainerId: 'x' },
            { ...page, before: -1 },
          ],
        ],
        [slack, 'app-advisor:slack-turn-status', [{ chatId: 'thread-1' }]],
        [
          slack,
          'app-advisor:slack-relevance',
          [
            { text: '' },
            { text: 'x'.repeat(4_001) },
            { text: 'Why?', chatId: CHAT },
          ],
        ],
        [
          bots,
          deliverChannel,
          [
            { ...deliver, events: [] },
            { ...deliver, events: [...twenty, event] },
            { ...deliver, events: [event, event] },
            { ...deliver, schemaVersion: 2 },
            { ...deliver, projectId: 'app-advisor' },
            { ...deliver, events: [{ ...event, botId: 'bot-1' }] },
            { ...deliver, events: [{ ...event, kind: 'ci_failed' }] },
            { ...deliver, events: [{ ...event, url: 'javascript:alert(1)' }] },
          ],
        ],
      ];
      for (const [profile, channel, values] of calls)
        expect([
          channel,
          values.filter((value) => allowed(channel, [value], profile)),
        ]).toEqual([channel, []]);
      expect(allowed(deliverChannel, [deliver, {}], bots)).toBe(false);
    });
  });
});

describe('reading a computer', () => {
  it('lists its projects, tasks and files, and reads one project alone', async () => {
    const { session, computer } = await connect();
    const reads = createDirectAgentReads(() =>
      Promise.resolve({ ok: true, session }),
    );
    expect(await reads.listProjects({ sessionId: 0 })).toMatchObject({
      ok: true,
    });
    expect(await reads.listTasks({ sessionId: 0 })).toMatchObject({ ok: true });
    for (const [localWorkspaceId, project] of [
      [WS, { localWorkspaceId: WS, name: 'Repo', kind: 'repository' }],
      [COWORK, { localWorkspaceId: COWORK, kind: 'no_repository' }],
      ['missing', null],
    ] as const) {
      const input = { sessionId: 0, localWorkspaceId };
      const read = await reads.getProject(input);
      expect(read.ok && read.value.project).toEqual(
        project && expect.objectContaining(project),
      );
      expect(computer.calls.at(-1)?.args).toEqual([
        { workspaceLocalId: localWorkspaceId },
      ]);
    }
    const scope = {
      kind: 'worktree' as const,
      localWorkspaceId: WS,
      localWorktreeId: WT,
    };
    expect(
      await reads.getTask({ sessionId: 0, localChatId: CHAT, scope }),
    ).toMatchObject({ ok: true, value: { task: { localChatId: CHAT } } });
    const live = {
      agentConnectionId: CONNECTION_ID,
      sessionId: 0,
      deadline: new Date(Date.now() + 10_000),
    };
    for (const [target, ok] of [
      [{ scope: 'overview' }, true],
      [{ scope: 'worktree_chat_summaries' }, true],
      [{ scope: 'workspace', localWorkspaceId: WS }, true],
      [{ ...scope, scope: 'chat', localChatId: CHAT }, true],
      [
        {
          scope: 'standalone_chat',
          localWorkspaceId: COWORK,
          localChatId: ENTRY_CHAT,
        },
        true,
      ],
      [{ ...scope, scope: 'pr' }, false],
    ] as const)
      expect([
        target.scope,
        (await reads.refresh({ ...live, ...target })).ok,
      ]).toEqual([target.scope, ok]);

    const hostReads = createDirectHostReads(session);
    const file = { fileRootLocalId: 'repo-1', relativePath: 'README.md' };
    for (const read of [
      hostReads.fileRoots(worktree),
      hostReads.directory({ ...worktree, repoId: 'repo-1', relativeDir: '' }),
      hostReads.filePreview({ ...worktree, ...file }),
      hostReads.plan({ ...worktree, planId: 'plan-1' }),
    ])
      expect(await read).toMatchObject({ ok: true });
  });

  it('answers each Tasks read from the computer', async () => {
    const { call, projectId, taskId, chatId } = await connect();
    const task = { host, taskId, noCache: false };
    expect(
      await call(connectedPlanListRoute, { ...task, limit: 10 }),
    ).toMatchObject({ ok: true, output: { items: [{ title: 'Plan' }] } });
    expect(await call(connectedTaskPullRequestGetRoute, task)).toMatchObject({
      ok: true,
      output: { pullRequest: { number: 12 } },
    });
    expect(
      await call(connectedPipelineListRoute, {
        host,
        projectId,
        limit: 10,
        noCache: false,
      }),
    ).toMatchObject({ ok: true, output: { items: [{ name: 'Build' }] } });
    const pipelines = await call(connectedPipelineListRoute, {
      ...task,
      limit: 10,
    });
    expect(pipelines).toMatchObject({
      ok: true,
      output: { items: [{ latestRun: { status: 'succeeded' } }] },
    });
    const run = pipelines.ok && pipelines.output.items[0]?.latestRun;
    expect(
      await call(connectedPipelineRunGetRoute, {
        host,
        runId: run ? run.runId : '',
        noCache: false,
      }),
    ).toMatchObject({ ok: true, output: { run: { outputTail: 'done' } } });
    expect(
      await call(connectedProjectGroupListRoute, { host, projectId }),
    ).toMatchObject({ ok: true, output: { groups: [] } });
    expect(
      await call(connectedTaskCreateRefListRoute, {
        host,
        projectId,
        limit: 50,
      }),
    ).toMatchObject({ ok: true, output: { items: [{ target: 'main' }] } });
    expect(await call(connectedTaskHookListRoute, task)).toMatchObject({
      ok: true,
      output: { hooks: [{ hookKey: 'lint' }] },
    });
    expect(
      await call(connectedTaskChatPluginsListRoute, {
        host,
        taskId,
        chatId,
        limit: 50,
      }),
    ).toMatchObject({ ok: true, output: { items: [{ name: 'Review' }] } });
  });

  it('shows usage limits, and never passes on a reply it cannot check', async () => {
    const { session, computer } = await connect();
    expect(await session.host.getUsageLimits()).toEqual(usageLimits);
    computer.next('provider-usage:limits-get', () => ({
      ...usageLimits,
      credentials: 'secret',
    }));
    await expect(session.host.getUsageLimits()).rejects.toBeInstanceOf(
      HostedReplyMalformedError,
    );
  });

  it('leaves a file the computer won’t show out of a task’s diff', async () => {
    const { call, computer, taskId } = await connect();
    const read = () =>
      call(connectedTaskDiffGetRoute, {
        host,
        taskId,
        diffSource: 'combined',
        noCache: false,
      });
    const files = [{ path: 'src/a.ts' }, { path: 'src/b.ts' }];
    const whole = await read();
    expect(whole).toMatchObject({
      ok: true,
      output: { files, patchTruncated: false },
    });
    expect(whole.ok && whole.output.patch).toContain('+++ b/src/b.ts');
    const failFor =
      (error: Error): Answer =>
      (normal, arg) => {
        if (arg.filePath === 'src/b.ts') throw error;
        return normal();
      };
    for (const code of [
      'input.not_accepted',
      'input.remote_ignored_file_refused',
    ]) {
      const hidden = failFor(coded(code));
      computer.next('activity:file-diff', hidden, hidden);
      const partial = await read();
      expect(partial).toMatchObject({
        ok: true,
        output: { files, patchTruncated: true },
      });
      const patch = partial.ok ? partial.output.patch : '';
      expect(patch).toContain('+++ b/src/a.ts');
      expect(patch).not.toContain('src/b.ts');
    }
    const broken = failFor(new Error('The diff failed.'));
    computer.next('activity:file-diff', broken, broken);
    expect((await read()).ok).toBe(false);
    computer.projectType = 'multi-repo';
    expect(await read()).toMatchObject(refused('capability_missing'));
  });

  it('continues a task list after the connection drops', async () => {
    const { call, computer } = await connect();
    const input = { host: 'abcd012345', limit: 1, noCache: false };
    const first = await call(connectedTaskListRoute, input);
    type Page = typeof first;
    if (!first.ok || !first.output.nextCursor) throw new Error('No next page');
    expect(first.output.items).toHaveLength(1);
    const cursor = first.output.nextCursor;
    const continuation = async (): Promise<Page> => {
      const before = computer.count(SNAPSHOT);
      const page = await call(connectedTaskListRoute, { ...input, cursor });
      expect(computer.count(SNAPSHOT) - before).toBe(1);
      return page;
    };
    const second = await continuation();
    if (!second.ok) throw new Error('No second page');
    expect(second.output.items).toHaveLength(1);
    expect(second.output.items[0]?.taskId).not.toBe(
      first.output.items[0]?.taskId,
    );
    computer.next(SNAPSHOT, drop);
    expect(await continuation()).toMatchObject(refused('host_offline'));
    const retried = await continuation();
    expect(retried.ok && retried.output.items).toEqual(second.output.items);
  });
});

describe('waiting for a task', () => {
  const wait = (
    { context, remote, taskId }: Awaited<ReturnType<typeof connect>>,
    timeoutSeconds = 5,
    signal?: AbortSignal,
  ) =>
    runConnectedTaskWait(
      { host, taskId, until: 'idle', timeoutSeconds },
      context,
      remote,
      ...(signal ? [{ now: () => Date.now(), sleep: pause, signal }] : []),
    );
  const finished = {
    ok: true,
    output: { timedOut: false, task: { activity: { status: 'idle' } } },
  };

  it('returns at once for a finished task, and for one that finishes as it is first read', async () => {
    expect(await wait(await connect({ turnActive: false }))).toMatchObject(
      finished,
    );
    const agent = await connect();
    agent.computer.next(SNAPSHOT, (normal) => {
      const running = normal();
      queueMicrotask(() => {
        agent.computer.turnActive = false;
        agent.computer.changed();
      });
      return running;
    });
    const startedAt = Date.now();
    expect(await wait(agent)).toMatchObject(finished);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it('waits through other changes until the task finishes, without polling', async () => {
    const idle = await connect({ turnActive: false });
    await wait(idle);
    const perRead = idle.computer.count(SNAPSHOT);
    const agent = await connect();
    const { computer } = agent;
    const pending = wait(agent);
    await eventually(() => computer.count(SNAPSHOT) === perRead);
    computer.changed();
    await eventually(() => computer.count(SNAPSHOT) === perRead * 2);
    computer.turnActive = false;
    computer.changed();
    expect(await pending).toMatchObject({
      ok: true,
      output: { timedOut: false, changed: true },
    });

    const running = await connect();
    const slowToAnswer = await connect();
    slowToAnswer.computer.next(SNAPSHOT, async (normal) => {
      await pause(1_100);
      return normal();
    });
    for (const outcome of await Promise.all([
      wait(running, 1),
      wait(slowToAnswer, 1),
    ]))
      expect(outcome).toMatchObject({
        ok: true,
        output: { timedOut: true, task: { activity: { status: 'active' } } },
      });
    expect(running.computer.count(SNAPSHOT)).toBe(perRead);
  });

  it('ends when the caller cancels or the computer disconnects', async () => {
    const controller = new AbortController();
    const cancelled = wait(await connect(), 5, controller.signal);
    const agent = await connect();
    const dropped = wait(agent);
    await eventually(() => agent.computer.count(SNAPSHOT) > 0);
    controller.abort();
    agent.close();
    expect(await cancelled).toMatchObject(refused('cancelled'));
    expect(await dropped).toMatchObject(refused('host_offline'));
  });

  it.each([
    ['failed', undefined, 'Fixed.'],
    ['never started', "Claude couldn't start.", "Claude couldn't start."],
  ])(
    'reports a turn that %s as failed, only to an agent that may use the project',
    async (_how, unsentReason, finalMessageSummary) => {
      const endedAt = new Date(5_000).toISOString();
      const { call, context, remote, computer, entryTaskId, entryChatId } =
        await connect({
          lastTurnEnd: { userMessageId: 'user-1', outcome: 'failed', endedAt },
          unsentReason,
        });
      const target = { host, taskId: entryTaskId, chatId: entryChatId };
      const lastTurn = {
        status: 'failed',
        outcome: 'failed',
        startedAt: new Date(1).toISOString(),
        endedAt,
        finalMessageSummary,
      };
      expect(
        await call(connectedTaskChatWaitRoute, {
          ...target,
          until: 'idle',
          timeoutSeconds: 5,
        }),
      ).toMatchObject({
        ok: true,
        output: { timedOut: false, chat: { lastTurn } },
      });
      expect(
        await call(connectedTaskChatGetRoute, { ...target, noCache: false }),
      ).toMatchObject({ ok: true, output: { chat: { lastTurn } } });

      const reads = computer.calls.length;
      const { policy } = context;
      const outsider: ServerAuthorizedToolContext = {
        ...context,
        policy: {
          ...policy,
          projects: { ...policy.projects, mode: 'selected', targets: [] },
        },
      };
      for (const answer of [
        await connectedTaskChatGetRoute.connected(
          { ...target, noCache: false },
          outsider,
          remote,
        ),
        await connectedTaskChatWaitRoute.connected(
          { ...target, until: 'idle', timeoutSeconds: 1 },
          outsider,
          remote,
        ),
      ]) {
        expect(answer).toMatchObject(refused('not_found'));
        expect(JSON.stringify(answer)).not.toContain(finalMessageSummary);
      }
      expect(computer.calls).toHaveLength(reads);
    },
  );
});

describe('the Slack worker’s Orchestrator session', () => {
  const thread = {
    chatId: 'slack-thread-1',
    userMessageId: 'slack-message-1',
  };
  const earlier = [
    said('slack-message-0', 'user', 'What broke?', 1),
    said('assistant-0', 'assistant', 'Nothing broke.', 2),
  ];
  const running = { state: 'running', worktreeId: 'slack-entry-1' };

  it('sends one message and returns only that message’s reply', async () => {
    const { computer } = await connect({
      profile: { firstPartyClient: 'slack' },
      slackStates: [running],
      slackTranscript: [
        ...earlier,
        said('slack-message-1', 'user', 'What changed today?', 3),
        { id: 'timer-1', role: 'system', timestamp: 4, blocks: [] },
        said('assistant-1', 'assistant', 'Three pull requests merged.', 5),
      ],
    });
    const session = createSlackOrchestratorSession(computer);
    expect(await session.scoreRelevance('Why is #12544 red?')).toBe(70);
    const text = 'What changed today?';
    expect(
      await session.send({ commandId: 'command-1', ...thread, text }),
    ).toMatchObject({ outcome: 'applied', worktreeId: 'slack-entry-1' });
    expect(
      computer.calls.filter(
        ({ channel }) => channel === HOSTED_CHAT_COMMAND_CHANNEL,
      ),
    ).toEqual([
      {
        channel: HOSTED_CHAT_COMMAND_CHANNEL,
        args: [
          {
            schemaVersion: 1,
            commandId: 'command-1',
            projectId: 'app-advisor',
            worktreeId: 'slack-conversations',
            command: { type: 'chat.send_message', ...thread, text },
          },
        ],
      },
    ]);
    const sleeps: number[] = [];
    const wait = {
      deadline: Date.now() + 60_000,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
    };
    const reply = await waitForOrchestratorReply(session, thread, wait);
    expect(reply).toMatchObject({
      state: 'completed',
      worktreeId: 'slack-entry-1',
      reply: [{ text: 'Three pull requests merged.' }],
    });
    expect(sleeps).toHaveLength(1);

    const reads = computer.count('chat:get-transcript-page');
    computer.slackStates = [{ ...running, state: 'waiting_on_user' }, running];
    expect(await waitForOrchestratorReply(session, thread, wait)).toEqual({
      state: 'waiting_on_user',
      worktreeId: 'slack-entry-1',
    });
    expect(
      await waitForOrchestratorReply(session, thread, { deadline: 0 }),
    ).toEqual({ state: 'timed_out', last: 'running' });
    expect(computer.count('chat:get-transcript-page')).toBe(reads);

    computer.slackStates = [{ state: 'completed' }];
    expect(await waitForOrchestratorReply(session, thread, wait)).toEqual({
      state: 'unavailable',
      reason: 'no_entry',
    });
    computer.slackTranscript = earlier;
    expect(await waitForOrchestratorReply(session, thread, wait)).toEqual({
      state: 'unavailable',
      reason: 'reply_not_found',
      worktreeId: 'slack-entry-1',
    });
  });
});

describe('who may use which computer', () => {
  const user: HostedAdmissionUser = {
    id: 1,
    externalId: USER_ID,
    email: 'person@example.test',
    name: 'Person',
    role: 'DEVELOPER',
    status: 'ACTIVE',
    isAnonymous: false,
    isServiceAccount: false,
    organizationExternalIds: [],
    personalOrganizationExternalId: null,
    organizationTeamExternalIds: [],
  };
  const origin = 'https://example.test';

  it('checks the account on every call, and keeps workers’ sessions apart', async () => {
    let refusal: 'entitlement_denied' | null = null;
    const opened: Array<string | undefined> = [];
    const pool = createHostedSessionPool({
      opener: {
        createIdentity: async (_user, _device, firstPartyClient) => {
          opened.push(firstPartyClient);
          return {
            relayDeviceId: `ephemeral-${opened.length}`,
            connect: async () => ({
              transport: new FakeComputer(),
              expiresAt: Date.now() + 480_000,
              close: () => undefined,
              onClosed: () => () => undefined,
            }),
          };
        },
      },
      isPaired: async (userId, device) =>
        userId === 1 && device === 'relay-device',
      admission: async () => refusal,
      leases: {
        acquire: async (userId) => ({
          ok: true,
          lease: {
            userId,
            externalId: randomUUID(),
            expiresAt: new Date(Date.now() + 30_000),
          },
        }),
        renew: async () => true,
        release: async () => undefined,
      },
    });
    const open = async (userId = 1, online = true) => {
      const call = createDirectCallSession(
        { userId, relayDeviceId: 'relay-device', online, origin },
        { loadUser: async () => ({ ...user, id: userId }), pool: () => pool },
      );
      const result = await call.open();
      call.release();
      return result;
    };
    try {
      expect(await open()).toMatchObject({ ok: true });
      expect(await open()).toMatchObject({ ok: true });
      const slackInput = {
        userId: 1,
        relayDeviceId: 'relay-device',
        online: true,
      };
      const slackDeps = { loadUser: async () => user, pool: () => pool };
      const slack = await openSlackOrchestratorSession(slackInput, slackDeps);
      expect(slack.ok).toBe(true);
      if (slack.ok) slack.release();
      expect(opened).toEqual([undefined, 'slack']);
      expect(
        await openSlackOrchestratorSession(
          { ...slackInput, online: false },
          slackDeps,
        ),
      ).toEqual({ ok: false, code: 'host_offline' });

      expect(await open(2)).toMatchObject({
        ok: false,
        error: { details: { reason: 'pairing_required' } },
      });
      expect(await open(1, false)).toMatchObject(refused('host_offline'));
      refusal = 'entitlement_denied';
      const downgraded = await open();
      expect(downgraded).toMatchObject({
        ok: false,
        error: { details: { reason: 'entitlement_required' } },
      });
      expect(!downgraded.ok && downgraded.error.message).not.toMatch(
        /entitlement_denied|lease|pool/,
      );
    } finally {
      pool.closeAll();
    }
  });

  it('reaches a paired computer directly, and says why it can’t reach any other', () => {
    const paired = {
      relayDeviceId: 'relay-device',
      hostedPairedAt: new Date(0),
      hostedRemovalRequestedAt: null,
      hostedHostPublicKey: 'key',
    };
    expect(
      decideRemoteRoute({ link: paired, admission: null, origin }),
    ).toEqual({ kind: 'direct', relayDeviceId: 'relay-device' });
    const needsPairing = { details: { reason: 'pairing_required' } };
    for (const [change, admission, error] of [
      [
        {
          relayDeviceId: null,
          hostedPairedAt: null,
          hostedHostPublicKey: null,
        },
        null,
        needsPairing,
      ],
      [{ hostedRemovalRequestedAt: new Date(0) }, null, needsPairing],
      [{}, 'device_relay_not_configured', { code: 'unavailable' }],
      [{}, 'entitlement_denied', {}],
      [{}, 'entitlement_unavailable', {}],
      [{}, 'personal_account_required', {}],
    ] as const)
      expect(
        decideRemoteRoute({
          link: { ...paired, ...change },
          admission,
          origin,
        }),
      ).toMatchObject({ kind: 'refused', error });
  });
});

describe('changing something on a computer', () => {
  const target = { workspaceId: WS, worktreeId: WT };
  const scope = { workspaceLocalId: WS };
  const selections = {
    collectionIds: [],
    skillRefs: [{ sourceId: 'user', skillName: 'review' }],
    pluginRefs: [],
    mcpServerRefs: [],
  };
  const send = { ...chat, userMessageId: 'message-1', text: 'Run the tests' };
  const sendStep = (key: string) => step(key, 'portal.chat.send', send);
  const label = { ...target, label: 'Fix the build' };
  const group = { scope, itemId: WT, name: 'Release' };

  it('sends each write as its one reviewed call', async () => {
    const { session, computer } = await connect();
    const send1 = { type: 'chat.send_message', chatId: CHAT };
    const patch = (value: Row): Row => ({
      type: 'chat.patch_tab_settings',
      tabId: CHAT,
      patch: value,
    });
    const answers = [
      { question: 'Which branch?', selectedOptions: ['main'], questionId: 'a' },
      { question: 'More?', selectedOptions: [], freeformText: 'No' },
    ];
    const calls: Array<[RemoteControlCommandType, Row, string, Row]> = [
      [
        'portal.worktree.update',
        label,
        'worktree:set-label',
        { ...worktree, label: 'Fix the build' },
      ],
      [
        'portal.worktree.update',
        { ...target, label: null },
        'worktree:set-label',
        worktree,
      ],
      [
        'portal.worktree.update',
        { ...target, hidden: true },
        'worktree:set-hidden',
        { ...worktree, hidden: true },
      ],
      [
        'portal.worktree.update',
        { ...target, trackedBaseBranch: 'main' },
        'worktree:set-tracked-base-branch',
        { ...target, baseBranch: 'main' },
      ],
      [
        'portal.work_entry.update',
        { projectLocalId: COWORK, entryId: ENTRY, title: 'Notes' },
        'work-entries:update',
        { projectId: COWORK, entryId: ENTRY, title: 'Notes' },
      ],
      ...['grp-1', null].map(
        (groupId): [RemoteControlCommandType, Row, string, Row] => [
          'portal.sidebar.item_groups.move_item',
          { scope, itemId: WT, groupId },
          'sidebar-item-groups:move-item',
          { scope, itemId: WT, groupId },
        ],
      ),
      [
        'portal.hook.pause',
        { ...worktree, hookKey: 'lint' },
        'hook:change-pause',
        { ...worktree, kind: 'pause', hookKey: 'lint' },
      ],
      [
        'portal.hook.resume',
        { ...worktree, all: true },
        'hook:change-pause',
        { ...worktree, kind: 'resume', all: true },
      ],
      [
        'portal.chat.cancel_turn',
        { ...chat, turnId: 'message-1' },
        'chat:cancel',
        { ...chat, expectedUserMessageId: 'message-1' },
      ],
      [
        'portal.standalone_chat.create',
        { projectLocalId: COWORK, chatId: 'chat-new' },
        'work-entries:create',
        { projectId: COWORK },
      ],
    ];
    const commands: Array<[RemoteControlCommandType, Row, Row]> = [
      [
        'portal.chat.send',
        { ...send, model: 'model-a', planMode: false },
        {
          ...send1,
          userMessageId: 'message-1',
          text: 'Run the tests',
          model: 'model-a',
          planMode: false,
        },
      ],
      [
        'portal.chat.create_tab',
        { ...chat, planMode: true, pluginSelections: selections },
        {
          type: 'chat.create_tab',
          tabId: CHAT,
          planMode: true,
          pluginSelections: selections,
        },
      ],
      [
        'portal.chat.answer_question',
        { ...chat, requestId: 'question-1', answers },
        {
          type: 'chat.answer_question',
          chatId: CHAT,
          questionId: 'question-1',
          answers,
        },
      ],
      [
        'portal.chat.set_model',
        {
          ...chat,
          model: 'model-a',
          providerType: 'claude',
          selectionMode: 'manual',
        },
        {
          type: 'chat.set_model',
          tabId: CHAT,
          model: 'model-a',
          providerType: 'claude',
        },
      ],
      [
        'portal.chat.set_thinking_level',
        { ...chat, thinkingLevel: 'high' },
        patch({ modelConfig: { thinkingLevel: 'high' } }),
      ],
      [
        'portal.chat.set_fast_mode',
        { ...chat, fastMode: true },
        patch({ modelConfig: { fastMode: true } }),
      ],
      [
        'portal.chat.set_plan_mode',
        { ...chat, planMode: false },
        patch({ planMode: false }),
      ],
      [
        'portal.chat.set_plugin_selections',
        { ...chat, selections },
        patch({ pluginSelections: selections }),
      ],
      [
        'portal.chat.queue.steer',
        { ...chat, entryId: 'queued-1', entryRevision: 2 },
        {
          type: 'chat.steer_queued_message',
          chatId: CHAT,
          queuedMessageId: 'queued-1',
          queuedMessageRevision: 2,
        },
      ],
    ];
    const envelope = { schemaVersion: 1, commandId: 'command-1', ...worktree };
    for (const [type, payload, channel, argument] of [
      ...calls,
      ...commands.map(([type, payload, command]): (typeof calls)[number] => [
        type,
        payload,
        HOSTED_CHAT_COMMAND_CHANNEL,
        { ...envelope, command },
      ]),
    ]) {
      const before = computer.calls.length;
      const sent = await sendDirectWriteCommand(
        session,
        step('call', type, payload),
        'command-1',
      );
      expect([type, sent.kind, computer.calls.slice(before)]).toEqual([
        type,
        'applied',
        [{ channel, args: [argument] }],
      ]);
    }
  });

  it('refuses a step the direct call can’t carry before anything is sent', async () => {
    const { session, computer, write } = await connect();
    const steps: Array<[RemoteControlCommandType, Row]> = [
      ['portal.sidebar.item_groups.assign_named', group],
      ['portal.worktree.update', { ...label, hidden: true }],
      ['portal.worktree.update', { ...label, extra: 1 }],
      [
        'portal.worktree.update',
        { ...target, trackedRepoBaseBranches: { r: 'main' } },
      ],
      [
        'portal.sidebar.item_groups.create',
        { ...group, scope: { appAdvisor: true } },
      ],
      ['portal.hook.pause', { ...worktree, hookKey: 'lint', all: true }],
      [
        'portal.chat.queue.edit',
        { ...chat, entryId: 'q', text: 'Run it', attachmentPaths: [] },
      ],
      [
        'portal.chat.set_plugin_selections',
        { ...chat, selections, deferredToolsAllowed: true },
      ],
      ['portal.chat.set_model', { ...chat, model: 'model-a' }],
    ];
    for (const [type, payload] of steps)
      expect([
        type,
        await sendDirectWriteCommand(session, step('x', type, payload), 'c'),
      ]).toEqual([type, { kind: 'refused', delivered: false, response: null }]);
    const strict = step('strict', 'portal.worktree.update', {
      ...label,
      hidden: true,
    });
    const first = await write(strict);
    expect(first).toMatchObject({ kind: 'failed', delivered: false });
    expect(await write(strict)).toEqual(first);
    expect(computer.calls).toEqual([]);
  });

  it('never repeats a write it finished or can’t account for', async () => {
    const { computer, write } = await connect({ delivery: 'queued' });
    const create = step('group', 'portal.sidebar.item_groups.create', group);
    for (const [input, response] of [
      [sendStep('sent'), { messageId: 'message-1', delivery: 'queued' }],
      [step('label', 'portal.worktree.update', label), { ok: true }],
      [create, { ok: true, groupId: 'grp-1' }],
    ] as const) {
      const first = await write(input);
      expect(first).toMatchObject({ kind: 'completed', response });
      expect(await write(input)).toEqual(first);
    }
    expect(computer.count('worktree:set-label')).toBe(1);
    expect(computer.count(HOSTED_CHAT_COMMAND_CHANNEL)).toBe(1);

    computer.next(HOSTED_CHAT_COMMAND_CHANNEL, drop);
    computer.next('sidebar-item-groups:create', () => ({ id: 'not-a-group' }));
    const unknown = { kind: 'pending', delivered: true, outcomeUnknown: true };
    for (const input of [
      sendStep('dropped'),
      { ...create, operationKey: 'malformed' },
    ]) {
      expect(await write(input)).toMatchObject(unknown);
      expect(
        await write({ ...input, retryFailedAttempts: true }),
      ).toMatchObject(unknown);
    }
    expect(computer.count(HOSTED_CHAT_COMMAND_CHANNEL)).toBe(2);
    expect(computer.count('sidebar-item-groups:create')).toBe(2);

    mockProgress.set('older', { version: 2, steps: { send: {} } });
    expect(await write(sendStep('older'))).toMatchObject({
      kind: 'pending',
      sessionChanged: true,
    });
    expect(computer.count(HOSTED_CHAT_COMMAND_CHANNEL)).toBe(2);
  });

  it('retries a refused write only when asked, as a new command', async () => {
    const { computer, write } = await connect({ chatOutcome: 'rejected' });
    const first = await write(sendStep('retry'));
    expect(first).toMatchObject({ kind: 'failed', delivered: true });
    expect(await write(sendStep('retry'))).toEqual(first);
    computer.chatOutcome = 'applied';
    const retried = await write({
      ...sendStep('retry'),
      retryFailedAttempts: true,
    });
    expect(retried.kind).toBe('completed');
    expect(retried.commandId).not.toBe(first.commandId);
    expect(computer.count(HOSTED_CHAT_COMMAND_CHANNEL)).toBe(2);
  });

  it('says why the computer refused, and treats an older computer as refusing', async () => {
    const { session, computer } = await connect();
    const missing = { ok: false, code: 'not_found', error: 'No such hook.' };
    const hook = { ...worktree, hookKey: 'lint' };
    computer.next('hook:change-pause', () => missing, outdated);
    computer.next('sidebar-item-groups:create', outdated);
    computer.next('chat:queue-cancel', outdated);
    for (const [type, payload, response] of [
      ['portal.hook.pause', hook, missing],
      ['portal.hook.pause', hook, null],
      ['portal.sidebar.item_groups.create', group, null],
      ['portal.chat.queue.cancel', { ...chat, entryId: 'q' }, null],
    ] as const)
      expect([
        type,
        await sendDirectWriteCommand(session, step('x', type, payload), 'c'),
      ]).toEqual([type, { kind: 'refused', delivered: true, response }]);
  });

  it('resumes a receipt saved under the other command prefix, but not for other arguments', async () => {
    const { computer, context, remote } = await connect();
    const input = { ...sendStep('prefix'), stepKey: 'send' };
    const write = (payload: Row = send) =>
      runConnectedWriteCommandStep(context, remote, { ...input, payload });
    const first = await write();
    expect(first.kind).toBe('completed');
    const progress = record(mockProgress.get('prefix'));
    const envelopes = record(progress.connectedCommandEnvelopes);
    const steps = record(envelopes.steps);
    const saved = record(steps.send);
    const digest = (type: string): string =>
      createHash('sha256')
        .update(
          `{"payload":${JSON.stringify(send, Object.keys(send).sort())},"type":"${type}"}`,
        )
        .digest('hex');
    const type = String(saved.type);
    expect(saved.payloadSha256).toBe(digest(type));
    const [prefix, ...rest] = type.split('.');
    const other = [
      prefix === 'portal' ? 'remote_control' : 'portal',
      ...rest,
    ].join('.');
    const renamed = { ...saved, type: other, payloadSha256: digest(other) };
    mockProgress.set('prefix', {
      ...progress,
      connectedCommandEnvelopes: {
        ...envelopes,
        steps: { ...steps, send: renamed },
      },
    });
    expect(await write()).toEqual(first);
    await expect(
      write({ ...send, text: 'Run the linter' }),
    ).rejects.toBeInstanceOf(ConnectedCommandEnvelopeConflictError);
    expect(computer.count(HOSTED_CHAT_COMMAND_CHANNEL)).toBe(1);
  });

  it('updates a task, its chat and its hooks through the Tasks tools', async () => {
    const agent = await connect();
    const { call, taskId, chatId, mint } = agent;
    const update = { host, taskId };
    expect(
      await call(connectedTaskUpdateRoute, {
        ...update,
        idempotencyKey: 'update-1',
        title: 'Renamed',
        group: { name: 'Review' },
        baseBranch: 'main',
      }),
    ).toMatchObject({
      ok: true,
      output: {
        fields: { title: 'applied', group: 'applied', baseBranch: 'applied' },
      },
    });
    expect(
      await call(connectedTaskUpdateRoute, {
        ...update,
        idempotencyKey: 'update-2',
        group: null,
        hidden: false,
      }),
    ).toMatchObject({
      ok: true,
      output: { fields: { group: 'applied', hidden: 'applied' } },
    });
    const plugin = await mint(
      'SKILL',
      JSON.stringify(['inventory', 'skill']),
      JSON.stringify(['user', 'review']),
    );
    expect(
      await call(connectedTaskChatUpdateRoute, {
        ...update,
        chatId,
        idempotencyKey: 'chat-update',
        settings: { thinkingLevel: 'high', planMode: true, plugins: [plugin] },
      }),
    ).toMatchObject({
      ok: true,
      output: {
        fields: {
          thinkingLevel: 'applied',
          planMode: 'applied',
          plugins: 'applied',
        },
      },
    });
    expect(
      await call(connectedTaskHookPauseSetRoute, {
        ...update,
        idempotencyKey: 'pause',
        paused: true,
        hookKey: 'lint',
      }),
    ).toMatchObject({ ok: true });
  });

  it('answers an ordinary question but never one that asks for a secret', async () => {
    const { computer, context, remote, taskId, chatId, questionId } =
      await connect();
    const prepare = (question: Row) => {
      computer.pendingQuestions = [
        { requestId: 'question-1', answered: false, questions: [question] },
      ];
      return connectedTaskChatRespondRoute.connectedPrepare?.(
        {
          host,
          taskId,
          chatId,
          questionId,
          idempotencyKey: 'respond',
          selectedOptionIndexes: [0],
          freeformText: null,
        },
        context,
        remote,
      );
    };
    expect(
      await prepare({ question: 'Which branch?', options: ['main'] }),
    ).toMatchObject({ ok: true });
    expect(
      await prepare({ question: 'Token?', options: [], secret: true }),
    ).toMatchObject(refused('host_unsupported'));
  });

  it('says a dropped stop is unknown and to read the task, not to retry', async () => {
    const { call, computer, remote, taskId, chatId, turnId } = await connect();
    computer.next('chat:cancel', drop);
    const input = { host, taskId, chatId, turnId, idempotencyKey: 'stop' };
    expect(
      directOutcomeAdvice(
        remote,
        await call(connectedTaskChatCancelRoute, input),
      ),
    ).toMatchObject(
      refused('host_outcome_unknown', {
        message: DIRECT_OUTCOME_UNKNOWN_MESSAGE,
        retry: 'after_refresh',
      }),
    );
    expect(computer.count('chat:cancel')).toBe(1);
  });
});

describe('changing a queued message', () => {
  const queued = { ...chat, entryId: 'queued-1' };
  const changed = coded('external.state_changed');
  const ignore: Answer = () => undefined;
  const refuse: Answer = () => {
    throw changed;
  };
  const leaving =
    (computer: FakeComputer, error?: Error): Answer =>
    () => {
      computer.queue = [];
      if (error) throw error;
    };

  it('reports what really happened to the message, and repeats that answer', async () => {
    const applied = (entry: string) => ({
      kind: 'completed',
      response: { ok: true, entry },
    });
    const kept = (entry: string, more: Row = {}) => ({
      kind: 'failed',
      delivered: true,
      response: { ok: false, entry, ...more },
    });
    const unknown = { kind: 'pending', outcomeUnknown: true };
    const usual = (): undefined => undefined;
    const leaves = (computer: FakeComputer) => leaving(computer);
    const gone = (computer: FakeComputer) => leaving(computer, changed);
    const fails = (computer: FakeComputer) =>
      leaving(computer, new Error('Send failed.'));
    const untrusted: Answer = () => {
      throw coded('input.remote_edit_refused');
    };
    const unread = (computer: FakeComputer): undefined => {
      computer.next(SNAPSHOT, drop);
    };
    const refusedUnread = (computer: FakeComputer): Answer => {
      unread(computer);
      return refuse;
    };
    const cases: Array<
      [
        action: 'cancel' | 'force' | 'edit',
        answer: (computer: FakeComputer) => Answer | undefined,
        expected: Row,
        text?: string,
      ]
    > = [
      ['cancel', usual, applied('gone')],
      ['cancel', () => ignore, kept('queued')],
      ['cancel', () => refuse, kept('queued')],
      ['cancel', gone, kept('gone')],
      ['cancel', unread, unknown],
      ['force', usual, applied('gone')],
      ['force', () => ignore, kept('queued')],
      ['force', () => refuse, kept('queued')],
      ['force', gone, kept('gone')],
      ['force', fails, unknown],
      ['force', refusedUnread, kept('unknown')],
      ['edit', usual, applied('edited')],
      ['edit', () => ignore, applied('edited'), 'Run it'],
      ['edit', () => ignore, kept('queued')],
      ['edit', () => refuse, kept('queued')],
      ['edit', leaves, kept('gone')],
      [
        'edit',
        () => untrusted,
        kept('queued', { refusal: 'remote_edit_refused' }),
      ],
    ];
    for (const [index, [action, answer, expected, text]] of cases.entries()) {
      const { computer, write } = await connect({
        queue: [{ id: 'queued-1', text: 'Run it' }],
      });
      const channel = `chat:queue-${action}`;
      const special = answer(computer);
      if (special) computer.next(channel, special);
      const input = step(`queue-${index}`, `portal.chat.queue.${action}`, {
        ...queued,
        ...(action === 'edit' && { text: text ?? 'Run the tests' }),
      });
      const first = await write(input);
      expect([index, action, first]).toEqual([
        index,
        action,
        expect.objectContaining(expected),
      ]);
      computer.queue = [];
      expect(await write(input)).toMatchObject(expected);
      expect(computer.count(channel)).toBe(1);
    }
    const entry = await connect({ queue: [{ id: 'queued-1', text: 'Run' }] });
    expect(
      await entry.write(
        step('entry', 'portal.chat.queue.cancel', {
          projectId: COWORK,
          worktreeId: ENTRY,
          chatId: ENTRY_CHAT,
          entryId: 'queued-1',
        }),
      ),
    ).toMatchObject(applied('gone'));
  });

  it('tells the agent what to do after a refused change, the same on a retry', async () => {
    const update = async (
      action: 'edit' | 'cancel' | 'interrupt' | 'steer',
      answer?: (computer: FakeComputer) => Answer,
    ) => {
      mockClaims.clear();
      mockProgress.clear();
      const agent = await connect({
        queue: [{ id: 'queued-1', text: 'Later' }],
      });
      const { computer } = agent;
      const channel = `chat:queue-${action === 'edit' ? 'edit' : 'force'}`;
      if (answer) computer.next(channel, answer(computer));
      const run = () =>
        agent.call(connectedTaskChatQueueUpdateRoute, {
          host,
          taskId: agent.taskId,
          chatId: agent.chatId,
          queuedMessageId: agent.queuedId,
          idempotencyKey: action,
          action,
          ...(action === 'edit' && { text: 'Sooner' }),
        });
      const first = await run();
      if (!first.ok) {
        expect(await run()).toMatchObject({ ok: false, error: first.error });
        expect(computer.count(channel)).toBe(1);
      }
      return first;
    };
    for (const [action, outcome] of [
      ['edit', 'edited'],
      ['cancel', 'cancelled'],
      ['interrupt', 'interrupting'],
      ['steer', 'steered'],
    ] as const)
      expect(await update(action)).toMatchObject({
        ok: true,
        output: { outcome },
      });
    expect(
      await update('interrupt', (computer) => () => {
        computer.next(SNAPSHOT, drop);
        throw changed;
      }),
    ).toMatchObject(
      refused('failed_precondition', {
        message:
          "The computer refused the change, and the queued message's current state couldn't be checked. Read the chat before trying again.",
      }),
    );
    expect(
      await update('interrupt', (computer) => leaving(computer, changed)),
    ).toMatchObject(
      refused('failed_precondition', {
        message:
          "The computer didn't make the change, and the message is no longer queued. It may not have been sent; read the chat before trying again.",
      }),
    );
    expect(
      await update('edit', () => () => {
        throw coded('input.remote_edit_refused');
      }),
    ).toMatchObject(
      refused('remote_edit_refused', {
        kind: 'permission_denied',
        retry: 'never',
        message:
          "This message can't be edited from another computer. Edit it on that computer.",
      }),
    );
  });
});

describe('archiving a task or chat', () => {
  const archived = { ok: true, output: { lifecycle: 'archived' } };
  const locked = { lockAfterArchive: true, deleteBranch: false };
  const createdAt = '2026-11-21T09:30:15.123+00:00';
  const archive = async (
    { call, taskId }: Awaited<ReturnType<typeof connect>>,
    id = taskId,
  ) => {
    const result = await call(connectedTaskDeleteRoute, {
      host,
      taskId: id,
      idempotencyKey: 'archive',
      archive: true,
    });
    expect(JSON.stringify([result, ...mockProgress])).not.toContain(HOST_PATH);
    return result;
  };

  it('archives a task as locked, keeping its branch, once', async () => {
    const single = await connect({ turnActive: false, createdAt });
    const multi = await connect({
      turnActive: false,
      projectType: 'multi-repo',
    });
    for (const [agent, id, channel, argument] of [
      [
        single,
        single.taskId,
        'worktree:archive',
        { ...worktree, ...locked, expectedCreatedAt: createdAt },
      ],
      [
        multi,
        multi.taskId,
        'workspace:archive-worktree',
        { workspaceId: WS, worktreeId: WT, ...locked },
      ],
      [
        single,
        single.entryTaskId,
        'work-entries:delete',
        { projectId: COWORK, entryId: ENTRY, lockAfterArchive: true },
      ],
    ] as const) {
      mockClaims.clear();
      mockProgress.clear();
      const first = await archive(agent, id);
      expect(first).toMatchObject(archived);
      expect(
        await agent.call(
          connectedTaskDeleteRoute,
          hostTaskDeleteInputSchema.parse({
            host,
            taskId: id,
            idempotencyKey: 'archive',
          }),
        ),
      ).toEqual(first);
      expect(
        agent.computer.calls.filter((call) => call.channel === channel),
      ).toEqual([{ channel, args: [argument] }]);
    }
  });

  it('never deletes a task for good, and leaves one that is still working', async () => {
    const agent = await connect({ turnActive: false });
    const input = {
      host,
      taskId: agent.taskId,
      idempotencyKey: 'delete',
      archive: false,
    };
    const unsupported = refused('host_unsupported');
    expect(
      await connectedTaskDeleteRoute.connectedPrepare?.(
        input,
        agent.context,
        agent.remote,
      ),
    ).toMatchObject(unsupported);
    expect(await agent.call(connectedTaskDeleteRoute, input)).toMatchObject(
      unsupported,
    );
    expect(agent.computer.calls).toEqual([]);
    agent.computer.turnActive = true;
    expect(await archive(agent)).toMatchObject(refused('failed_precondition'));
    expect(agent.computer.count('worktree:archive')).toBe(0);
  });

  it('settles a failed archive by looking at the computer again', async () => {
    const fail: Answer = () => {
      throw new Error(`${HOST_PATH} has uncommitted changes`);
    };
    const failAfter: Answer = (normal) => {
      normal();
      throw new Error(`${HOST_PATH} cleanup failed`);
    };
    for (const [answer, expected] of [
      [fail, refused('failed_precondition')],
      [failAfter, archived],
      [outdated, refused('host_unsupported')],
    ] as const) {
      mockClaims.clear();
      mockProgress.clear();
      const agent = await connect({ turnActive: false });
      agent.computer.next('worktree:archive', answer);
      expect(await archive(agent)).toMatchObject(expected);
    }
    const agent = await connect({ turnActive: false });
    mockProgress.clear();
    mockClaims.clear();
    agent.computer.next('worktree:archive', (normal) => {
      normal();
      agent.computer.next(SNAPSHOT, drop);
      throw new Error('The archive failed.');
    });
    expect(await archive(agent)).toMatchObject(
      refused('host_outcome_unknown', { receiptId: expect.any(String) }),
    );
    expect(await archive(agent)).toMatchObject(archived);
    expect(agent.computer.count('worktree:archive')).toBe(1);
  });

  it('archives one idle chat, but not a task’s main chat', async () => {
    const run = async (
      change: Partial<FakeComputer>,
      answer?: Answer,
      main = false,
    ) => {
      mockClaims.clear();
      mockProgress.clear();
      const agent = await connect({ turnActive: false, ...change });
      if (answer) agent.computer.next(HOSTED_CHAT_COMMAND_CHANNEL, answer);
      const archiveChat = () =>
        agent.call(connectedTaskChatArchiveRoute, {
          host,
          taskId: main ? agent.entryTaskId : agent.taskId,
          chatId: main ? agent.entryChatId : agent.chatId,
          idempotencyKey: 'archive-chat',
        });
      const result = await archiveChat();
      if (result.ok) expect(await archiveChat()).toEqual(result);
      const sent = agent.computer.calls
        .filter((call) => call.channel === HOSTED_CHAT_COMMAND_CHANNEL)
        .map((call) => record(call.args[0]).command);
      return { result, sent };
    };
    const command = { type: 'chat.archive_tab', tabId: CHAT };
    expect(await run({})).toMatchObject({ result: archived, sent: [command] });
    expect(await run({ turnActive: true })).toMatchObject({
      result: refused('failed_precondition'),
      sent: [],
    });
    expect(await run({ chatOutcome: 'rejected' })).toMatchObject({
      result: refused('failed_precondition'),
    });
    expect(await run({}, outdated)).toMatchObject({
      result: refused('host_unsupported'),
    });
    expect(await run({}, undefined, true)).toMatchObject({
      result: refused('invalid_argument', {
        message: 'Use task_delete to close the task’s main chat.',
      }),
      sent: [],
    });
  });
});

describe('creating a task or chat', () => {
  const CREATE = [
    'worktree:create',
    'workspace:create-worktree',
    'work-entries:create',
  ];
  const settings = { model: 'model-a', planMode: true };
  const anId = expect.any(String);
  const first = { chat: { prompt: 'Research', settings } };

  it.each([
    ['a single-repo task', 'single-repo', false, true],
    ['a multi-repo task', 'multi-repo', false, true],
    ['an empty task', 'single-repo', false, false],
    ['a no-repository task', 'single-repo', true, true],
    ['an empty no-repository task', 'single-repo', true, false],
  ] as const)(
    'creates %s once, and starts its first instruction',
    async (_name, projectType, noRepository, withChat) => {
      const agent = await connect({ projectType, delivery: 'accepted' });
      const { computer, call } = agent;
      const input = {
        host,
        projectId: noRepository ? agent.notesId : agent.projectId,
        idempotencyKey: 'create',
        ...(withChat && first),
      };
      const result = await call(connectedTaskCreateRoute, input);
      expect(result).toMatchObject({
        ok: true,
        output: {
          taskId: anId,
          chatId: withChat ? anId : null,
          ...(withChat && { delivery: 'started' }),
        },
      });
      expect(result.ok && result.output.chatId).not.toBe(
        result.ok && result.output.taskId,
      );
      expect(await call(connectedTaskCreateRoute, input)).toEqual(result);
      expect(
        await call(connectedTaskCreateRoute, {
          ...input,
          chat: { prompt: 'Changed' },
        }),
      ).toMatchObject(refused('idempotency_conflict'));
      expect(computer.count(...CREATE)).toBe(1);
      expect(computer.count(HOSTED_CHAT_COMMAND_CHANNEL)).toBe(
        withChat ? 2 : 0,
      );
    },
  );

  it('adds a chat to an existing task, with or without a prompt', async () => {
    const { call, computer, taskId, entryTaskId } = await connect();
    for (const [id, prompt, where, commands] of [
      [taskId, undefined, worktree, ['chat.create_tab']],
      [taskId, 'Research', worktree, ['chat.create_tab', 'chat.send_message']],
      [
        entryTaskId,
        'Research',
        { projectId: COWORK, worktreeId: ENTRY },
        ['chat.create_tab', 'chat.send_message'],
      ],
    ] as const) {
      const from = computer.calls.length;
      expect(
        await call(connectedTaskChatCreateRoute, {
          host,
          taskId: id,
          idempotencyKey: `${id}-${prompt}`,
          ...(prompt && { prompt }),
          settings,
        }),
      ).toMatchObject({ ok: true, output: { chatId: anId, taskId: id } });
      expect(
        computer.calls
          .slice(from)
          .filter((made) => made.channel === HOSTED_CHAT_COMMAND_CHANNEL)
          .map((made) => made.args[0]),
      ).toEqual(
        commands.map((type) =>
          expect.objectContaining({
            ...where,
            command: expect.objectContaining({ type, planMode: true }),
          }),
        ),
      );
    }
    expect(computer.count(...CREATE)).toBe(0);
  });

  it('refuses what it can’t do, another account’s project and an offline computer before writing', async () => {
    const { call, computer, projectId, context, remote } = await connect();
    const base = { host, projectId, idempotencyKey: 'refused' };
    for (const fields of [
      { title: 'Title' },
      { group: { name: 'Group' } },
      { from: { kind: 'branch' as const, target: 'main' } },
      { chat: { prompt: 'Run', settings: { speed: 'fast' as const } } },
    ])
      expect(
        await call(connectedTaskCreateRoute, { ...base, ...fields }),
      ).toMatchObject(refused('capability_missing'));
    expect(
      await call(connectedTaskCreateRoute, {
        ...base,
        projectId: randomUUID(),
      }),
    ).toMatchObject(refused('not_found'));
    const { direct } = remote;
    expect(
      await connectedTaskCreateRoute.connected(base, context, {
        ...remote,
        connection: 'inactive',
        ...(direct && { direct: { ...direct, online: false } }),
      }),
    ).toMatchObject({ ok: false });
    expect(computer.count(...CREATE)).toBe(0);
  });

  it('returns a stored result before refusing options it no longer takes', async () => {
    const { call, projectId } = await connect();
    const base = { host, projectId, idempotencyKey: 'stored' };
    const stored = await call(connectedTaskCreateRoute, base);
    const claim = mockClaims.get('stored');
    const claims = jest.requireMock<
      typeof import('../../../cloud-write-receipts')
    >('../../../cloud-write-receipts');
    jest
      .spyOn(claims, 'claimCloudWriteReceipt')
      .mockResolvedValueOnce({ kind: 'replay', result: claim?.result });
    expect(
      await call(connectedTaskCreateRoute, { ...base, title: 'Titled' }),
    ).toMatchObject({
      ok: true,
      output: { taskId: stored.ok && stored.output.taskId },
    });
  });

  it('never repeats a step whose answer was lost, and gives the IDs it knows', async () => {
    const lost: Array<[string, Answer[], Row, number]> = [
      ['worktree:create', [drop], {}, 0],
      [HOSTED_CHAT_COMMAND_CHANNEL, [drop], { task_id: anId }, 1],
      [
        HOSTED_CHAT_COMMAND_CHANNEL,
        [(normal) => normal(), drop],
        { task_id: anId, chat_id: anId },
        2,
      ],
    ];
    for (const [channel, answers, details, commands] of lost) {
      mockClaims.clear();
      mockProgress.clear();
      const { call, recall, computer, projectId } = await connect();
      computer.next(channel, ...answers);
      const input = { host, projectId, idempotencyKey: 'lost', ...first };
      const unknown = refused('host_outcome_unknown');
      const result = await call(connectedTaskCreateRoute, input);
      expect(result).toMatchObject(unknown);
      expect((!result.ok && result.error.details) || {}).toEqual(details);
      expect(await recall(connectedTaskCreateRoute, input)).toMatchObject(
        unknown,
      );
      expect(computer.count(...CREATE)).toBe(1);
      expect(computer.count(HOSTED_CHAT_COMMAND_CHANNEL)).toBe(commands);
    }
  });

  it('waits for a checkout to be ready, then sends the first instruction once', async () => {
    const pendingRow = { uuid: 'wt2', creation: { state: 'pending' } };
    const ready = { ok: true, output: { setup: 'ready', chatId: anId } };
    const pending = refused('host_in_progress', { details: { task_id: anId } });
    const rows = (created: Row[]) => (computer: FakeComputer) => {
      computer.created = created;
    };
    const cases: Array<[(computer: FakeComputer) => void, Row, number]> = [
      [rows([{ uuid: 'wt2', creation: { state: 'complete' } }]), ready, 2],
      [rows([{ id: 'wt2', creation: { state: 'complete' } }]), ready, 2],
      [
        rows([{ uuid: 'wt2', creation: { state: 'recovery-required' } }]),
        {
          ok: true,
          output: { setup: 'failed', chatId: null },
          text: expect.stringContaining('setup failed. No chat was created.'),
        },
        0,
      ],
      [rows([]), refused('failed_precondition'), 0],
      [
        (computer) => computer.next('projects:load', drop),
        refused('host_in_progress', {
          receiptId: anId,
          details: { task_id: anId },
        }),
        0,
      ],
    ];
    for (const [change, expected, commands] of cases) {
      mockClaims.clear();
      mockProgress.clear();
      const { call, recall, computer, projectId } = await connect({
        setupPhase: 'git-pending',
        created: [pendingRow],
      });
      const input = {
        host,
        projectId,
        idempotencyKey: 'setup',
        from: { kind: 'base_branch' as const, target: 'develop' },
        ...first,
      };
      const started = await call(connectedTaskCreateRoute, input);
      expect(started).toMatchObject(pending);
      expect(!started.ok && started.error.message).toContain(
        'send the first instruction',
      );
      expect(
        computer.calls.find((made) => made.channel === 'worktree:create'),
      ).toMatchObject({ args: [{ baseBranch: 'develop' }] });
      expect(computer.count(HOSTED_CHAT_COMMAND_CHANNEL)).toBe(0);
      change(computer);
      const settled = await recall(connectedTaskCreateRoute, input);
      expect(settled).toMatchObject(expected);
      expect(computer.count(HOSTED_CHAT_COMMAND_CHANNEL)).toBe(commands);
      if (!settled.ok) {
        computer.created = [{ uuid: 'wt2', creation: { state: 'complete' } }];
        expect(await recall(connectedTaskCreateRoute, input)).toMatchObject(
          ready,
        );
      }
      expect(computer.count(...CREATE)).toBe(1);
    }
    const empty = await connect({ setupPhase: 'git-pending' });
    expect(
      await empty.call(connectedTaskCreateRoute, {
        host,
        projectId: empty.projectId,
        idempotencyKey: 'empty',
      }),
    ).toMatchObject({ ok: true, output: { chatId: null, setup: 'pending' } });
  });

  it('reads a checkout’s state from any computer version', async () => {
    const readiness = (reply: unknown) =>
      createHostedHostOperations({
        invoke: async () => reply,
        send: () => undefined,
        on: () => () => undefined,
      }).worktreeSetup({ projectId: 'p', worktreeId: 'w' });
    const row = { uuid: 'w', displayName: 'otter' };
    const broken = { status: 'broken', code: 'git-error' };
    const creation = (state: string): Row => ({ creation: { state } });
    const gitPending = { setupPhase: 'git-pending' };
    const cases: Array<[Row[], string, Row?]> = [
      [[row], 'ready'],
      [[{ ...row, setupPhase: 'git-ready' }], 'ready'],
      [[{ ...row, ...creation('complete') }], 'ready'],
      [[{ ...row, ...gitPending }], 'pending'],
      [[{ ...row, ...creation('reserved') }], 'pending'],
      [
        [
          {
            ...row,
            ...gitPending,
            ...creation('pending'),
            healthIssue: broken,
          },
        ],
        'failed',
      ],
      [[{ ...row, ...creation('recovery-required') }], 'failed'],
      [[], 'pending', { stale: true }],
      [[], 'missing'],
      [[{ uuid: 'other', displayName: 'w' }], 'missing'],
      [[{ uuid: 'other', id: 'w' }], 'missing'],
      [[{ id: 'w' }], 'ready'],
      [[{ id: 'w', ...gitPending }], 'pending'],
      [[row], 'ready', { revisions: { collection: 4, workspaces: { p: 2 } } }],
    ];
    for (const [worktrees, expected, more] of cases)
      expect([
        worktrees,
        await readiness({ items: [{ id: 'p', worktrees }], ...more }),
      ]).toEqual([worktrees, expected]);
    await expect(readiness({ items: 'bad' })).rejects.toThrow();
  });
});
