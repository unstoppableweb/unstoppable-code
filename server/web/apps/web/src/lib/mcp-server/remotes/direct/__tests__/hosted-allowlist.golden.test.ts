import { createWorkflowWebhookComputer } from '@/lib/workflow-webhooks/computer';
import { createBotTriggerConnector } from '@/lib/bot-triggers/computer';
import { createHash, randomUUID } from 'node:crypto';
import {
  HOSTED_ARCHIVE_CHANNELS,
  HOSTED_CHAT_COMMAND_CHANNEL,
  HOSTED_CONTROLLER_CHANNELS,
  HOSTED_DIRECT_CHANNELS,
  HOSTED_FORBIDDEN_CHANNEL_PATTERNS,
  HOSTED_FORBIDDEN_PATTERN_EXEMPTIONS,
  HOSTED_IPC_CHANNELS,
  HOSTED_IDENTITY_CHANNEL,
  HOSTED_TASK_CHANNELS,
  HOSTED_TOOL_CAPABILITIES,
  HOSTED_TOOL_OPERATIONS,
  deriveRemoteIpcChannels,
  hostedInvocationAllowed,
  type HostedInvocationProfile,
} from '@canopy/protocol/remote-control/channels';
import { BOT_TRIGGERS_DELIVER_CHANNEL } from '@canopy/protocol/bots/bot-trigger-delivery';
import {
  HOSTED_FIRST_PARTY_CLIENTS,
  isHostedMessagingFirstPartyClient,
  RemoteTransportDisconnectedError,
  type RemoteIpcTransport,
} from '@canopy/protocol/remote-control';
import type { RemoteControlCommandType } from '@canopy/protocol/remote-control/shell';
import type { HostedAdmissionUser } from '@/lib/device-relay/hosted-token';
import type { ConnectedHostRoute } from '../../../host-tool';
import { baselinePolicy } from '@/lib/oauth-server/connection-policy';
import { mintRemoteEntityIds } from '../../entity-identities';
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
  type HostedToolSession,
} from '../hosted-tool-client';
import { HostedReplyMalformedError } from '../hosted-host-operations';
import {
  createHostedSessionPool,
  type HostedLeaseStore,
} from '../session-pool';
import {
  createSlackOrchestratorSession,
  openSlackOrchestratorSession,
  waitForOrchestratorReply,
} from '../slack-orchestrator';
import {
  channelOrchestratorRoute,
  createChannelOrchestratorSession,
} from '@/lib/messaging-channels/core/orchestrator-session';
import {
  createDirectAgentReads,
  createDirectHostReads,
} from '../../../tools/remote/direct-reads';
import {
  runDirectWriteStep,
  sendDirectWriteCommand,
} from '../../../tools/remote/direct-writes';
import { subscribeDirectTaskChanges } from '../../../tools/remote/direct-task-wait';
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
import { workspaceTaskNamespace } from '../../entity-identities';
import { connectedTaskDiffGetRoute } from '../../../tools/remote/remote-task-diff-get';
import { connectedPipelineListRoute } from '../../../tools/remote/remote-pipeline-list';
import { connectedPipelineRunGetRoute } from '../../../tools/remote/remote-pipeline-run-get';
import { connectedPlanListRoute } from '../../../tools/remote/remote-plan-list';
import { connectedTaskPullRequestGetRoute } from '../../../tools/remote/remote-task-pull-request-get';
import { connectedTaskChatCancelRoute } from '../../../tools/remote/remote-task-chat-cancel';
import { connectedTaskChatRespondRoute } from '../../../tools/remote/remote-task-chat-respond';
import { connectedTaskChatGetRoute } from '../../../tools/remote/remote-task-chat-get';
import { connectedTaskChatWaitRoute } from '../../../tools/remote/remote-task-chat-wait';
import { runConnectedTaskWait } from '../../../tools/remote/remote-task-wait';
import { connectedTaskListRoute } from '../../../tools/remote/remote-task-list';
import { connectedProjectGroupListRoute } from '../../../tools/remote/remote-project-group-list';
import { connectedTaskChatPluginsListRoute } from '../../../tools/remote/remote-task-chat-plugins-list';
import { connectedTaskChatQueueUpdateRoute } from '../../../tools/remote/remote-task-chat-queue-update';
import { connectedTaskChatUpdateRoute } from '../../../tools/remote/remote-task-chat-update';
import { connectedTaskCreateRefListRoute } from '../../../tools/remote/remote-task-create-ref-list';
import { connectedTaskHookListRoute } from '../../../tools/remote/remote-task-hook-list';
import { connectedTaskHookPauseSetRoute } from '../../../tools/remote/remote-task-hook-pause-set';
import { connectedTaskUpdateRoute } from '../../../tools/remote/remote-task-update';
import { connectedTaskDeleteRoute } from '../../../tools/remote/remote-task-delete';
import { hostTaskDeleteInputSchema } from '../../../host-wire/task-chat';
import { connectedTaskChatArchiveRoute } from '../../../tools/remote/remote-task-chat-archive';

import { connectedTaskCreateRoute } from '../../../tools/remote/remote-task-create';
import { connectedTaskChatCreateRoute } from '../../../tools/remote/remote-task-chat-create';
import { createHostedHostOperations } from '../hosted-host-operations';

jest.setTimeout(20_000);
const mockSeededReplays = new Map<string, unknown>();
const mockClaims = new Map<
  string,
  { argumentsHash: string; result?: unknown }
>();

type MockEntity = {
  agentRemoteIdentityId: number;
  entityKind: string;
  parentNamespace: string;
  localId: string;
  qualifiedLocalIdHash: string;
  externalId: string;
};

type MockCursor = {
  externalId: string;
  agentConnectionId: number;
  toolName: string;
  bindingHash: string;
  payload: unknown;
  expiresAt: Date;
};

const mockState: {
  identities: Array<{
    id: number;
    userId: number;
    externalId: string;
    hostCode: string;
  }>;
  entities: MockEntity[];
  progress: Map<string, unknown>;
  cursors: MockCursor[];
} = { identities: [], entities: [], progress: new Map(), cursors: [] };

function mockOwns(
  identityId: number,
  owner: { userId: number; externalId: string } | undefined,
): boolean {
  const identity = mockState.identities.find((row) => row.id === identityId);
  return (
    identity !== undefined &&
    (owner === undefined ||
      (identity.userId === owner.userId &&
        identity.externalId === owner.externalId))
  );
}

jest.mock('@/lib/prisma', () => ({
  prisma: {
    $executeRaw: async () => 1,
    $queryRaw: async () => [{ admission_id: '1', limited: false }],
    agentRemoteIdentity: {
      findFirst: async ({
        where,
      }: {
        where: {
          id?: number;
          userId: number;
          externalId?: string;
          hostCode?: string;
        };
      }) =>
        mockState.identities.find(
          (row) =>
            row.userId === where.userId &&
            (where.id === undefined || row.id === where.id) &&
            (where.externalId === undefined ||
              row.externalId === where.externalId) &&
            (where.hostCode === undefined || row.hostCode === where.hostCode),
        ) ?? null,
    },
    agentRemoteEntityIdentity: {
      createMany: async ({
        data,
      }: {
        data: Array<Omit<MockEntity, 'externalId'>>;
      }) => {
        for (const row of data) {
          if (
            !mockState.entities.some(
              (entity) =>
                entity.agentRemoteIdentityId === row.agentRemoteIdentityId &&
                entity.entityKind === row.entityKind &&
                entity.qualifiedLocalIdHash === row.qualifiedLocalIdHash,
            )
          ) {
            mockState.entities.push({ ...row, externalId: randomUUID() });
          }
        }
        return { count: data.length };
      },
      findMany: async ({
        where,
      }: {
        where: {
          agentRemoteIdentityId: number;
          entityKind: string;
          qualifiedLocalIdHash: { in: string[] };
          agentRemoteIdentity: { is: { userId: number; externalId: string } };
        };
      }) =>
        mockState.entities.filter(
          (entity) =>
            entity.agentRemoteIdentityId === where.agentRemoteIdentityId &&
            entity.entityKind === where.entityKind &&
            where.qualifiedLocalIdHash.in.includes(
              entity.qualifiedLocalIdHash,
            ) &&
            mockOwns(
              entity.agentRemoteIdentityId,
              where.agentRemoteIdentity.is,
            ),
        ),
      findFirst: async ({
        where,
      }: {
        where: {
          agentRemoteIdentityId: number;
          entityKind?: string;
          externalId: string;
          agentRemoteIdentity?: {
            is: { userId: number; externalId: string };
          };
        };
      }) =>
        mockState.entities.find(
          (entity) =>
            entity.agentRemoteIdentityId === where.agentRemoteIdentityId &&
            (where.entityKind === undefined ||
              entity.entityKind === where.entityKind) &&
            entity.externalId === where.externalId &&
            mockOwns(
              entity.agentRemoteIdentityId,
              where.agentRemoteIdentity?.is,
            ),
        ) ?? null,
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
      create: async ({ data }: { data: Omit<MockCursor, 'externalId'> }) => {
        const externalId = randomUUID();
        mockState.cursors.push({ ...data, externalId });
        return { externalId };
      },
      findFirst: async ({
        where,
      }: {
        where: Omit<MockCursor, 'payload' | 'expiresAt'> & {
          expiresAt: { gt: Date };
        };
      }) => {
        const row = mockState.cursors.find(
          (cursor) =>
            cursor.externalId === where.externalId &&
            cursor.agentConnectionId === where.agentConnectionId &&
            cursor.toolName === where.toolName &&
            cursor.bindingHash === where.bindingHash &&
            cursor.expiresAt > where.expiresAt.gt,
        );
        return row === undefined ? null : { payload: row.payload };
      },
    },
  },
}));

jest.mock('../../../cloud-write-receipts', () => {
  const actual: Record<string, unknown> = jest.requireActual(
    '../../../cloud-write-receipts',
  );
  return {
    ...actual,
    claimCloudWriteReceipt: async (
      _context: unknown,
      input: { operationKey: string; argumentsHash: string },
    ) => {
      const seeded = mockSeededReplays.get(input.operationKey);
      if (seeded !== undefined) return { kind: 'replay', result: seeded };
      const saved = mockClaims.get(input.operationKey);
      if (saved !== undefined && saved.argumentsHash !== input.argumentsHash)
        return { kind: 'conflict' };
      if (saved?.result !== undefined)
        return { kind: 'replay', result: saved.result };
      mockClaims.set(input.operationKey, {
        argumentsHash: input.argumentsHash,
      });
      return {
        kind: saved === undefined ? 'new' : 'resume',
        claimToken: '00000000-0000-4000-8000-0000000000aa',
      };
    },
    completeCloudWriteReceipt: async (
      _context: unknown,
      input: { operationKey: string; result: unknown },
    ) => {
      const saved = mockClaims.get(input.operationKey);
      if (saved !== undefined) saved.result = input.result;
      return input.result;
    },
    abandonCloudWriteReceipt: async (
      _context: unknown,
      input: { operationKey: string },
    ) => {
      mockClaims.delete(input.operationKey);
    },
    readCloudWriteReceiptProgress: async (
      _context: unknown,
      input: { operationKey: string },
    ) => mockState.progress.get(input.operationKey) ?? null,
    writeCloudWriteReceiptProgress: async (
      _context: unknown,
      input: { operationKey: string; progress: unknown },
    ) => {
      mockState.progress.set(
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
const STANDALONE = 'chat-s';
const ENTRY = 'entry1';
const USER_ID = '00000000-0000-4000-8000-000000000001';
const REMOTE_ID = '00000000-0000-4000-8000-000000000002';
const CONNECTION_ID = '00000000-0000-4000-8000-000000000003';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const PIPELINE_RUN = {
  localId: 'run-1',
  runId: 'run-1',
  pipelineId: 'pipe-1',
  pipelineName: 'Build',
  workspaceLocalId: WS,
  worktreeLocalId: WT,
  status: 'succeeded',
  startedAt: new Date(0).toISOString(),
  finishedAt: new Date(1_000).toISOString(),
  outputTail: 'done',
  progress: { completedSteps: 2, totalSteps: 2 },
};

const USAGE_LIMITS_SNAPSHOT = {
  schemaVersion: 1,
  snapshotAt: new Date(0).toISOString(),
  accounts: [],
  sources: [],
  completeness: 'complete',
};

class FakeComputer implements RemoteIpcTransport {
  get invoked() {
    return this.calls.map((c) => c.channel);
  }
  readonly calls: Array<{ channel: string; args: unknown[] }> = [];
  setupPhase: 'git-pending' | 'git-ready' | undefined;
  createdReadiness: 'complete' | 'pending' | 'recovery-required' = 'complete';
  createdRowListed = true;
  legacyWorktreeRows = false;
  readonly listened: string[] = [];
  readonly violations: string[] = [];
  private readonly listeners = new Map<
    string,
    Set<(...args: unknown[]) => void>
  >();
  turnActive = true;
  projectType: 'single-repo' | 'multi-repo' = 'single-repo';
  chatOutcome = 'applied';
  sendDelivery: 'accepted' | 'queued' | undefined = undefined;
  usageReply: unknown = USAGE_LIMITS_SNAPSHOT;
  disconnectNext = false;
  disconnectCommand: string | undefined;
  disconnectAt: string | null = null;
  pendingQuestion: Record<string, unknown> | null = null;
  afterSnapshot: (() => void) | null = null;
  standaloneTurnEnd: Record<string, unknown> | null = null;
  unsentReason: string | null = null;
  snapshotDelayMs = 0;
  queue: Array<{ id: string; text: string }> = [];
  queueBehavior:
    | 'apply'
    | 'ignore'
    | 'drain'
    | 'refuse'
    | 'refuse-unread'
    | 'refuse-gone'
    | 'refuse-edit'
    | 'fail' = 'apply';
  queueChat: 'worktree' | 'standalone' = 'worktree';
  hookPauseReply: unknown = null;
  createGroupReply: unknown = null;
  unavailableAt: string | null = null;
  groups: unknown[] | null = [];
  profile: HostedInvocationProfile = {};
  slackStatuses: unknown[] = [];
  slackTranscript: unknown[] = [];
  archived = new Set<string>();
  worktreeCreatedAt: string | undefined = undefined;
  archiveThrows: Error | null = null;
  fileDiffThrows: { path: string; error: Error } | null = null;
  archiveApplies = false;
  snapshotFailsNext = false;
  snapshotFailsAfterArchive = false;

  invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    this.calls.push({ channel, args });
    if (
      !HOSTED_CONTROLLER_CHANNELS.includes(channel) ||
      !hostedInvocationAllowed(channel, args, this.profile)
    ) {
      this.violations.push(channel);
      return Promise.reject(new Error(`Refused ${channel}`));
    }
    const envelope = isRecord(args[0]) ? args[0] : {};
    const command = isRecord(envelope.command) ? envelope.command : {};
    if (
      this.disconnectNext ||
      this.disconnectAt === channel ||
      (this.disconnectCommand !== undefined &&
        command.type === this.disconnectCommand)
    ) {
      this.disconnectNext = false;
      this.disconnectAt = null;
      this.disconnectCommand = undefined;
      return Promise.reject(new RemoteTransportDisconnectedError(channel));
    }
    if (
      channel === 'activity:file-diff' &&
      this.fileDiffThrows !== null &&
      envelope.filePath === this.fileDiffThrows.path
    )
      return Promise.reject(this.fileDiffThrows.error);
    if (this.unavailableAt === channel) {
      this.unavailableAt = null;
      return Promise.reject(
        Object.assign(new Error(`Unavailable ${channel}`), {
          code: 'remote_channel_unavailable',
        }),
      );
    }
    const archiveChannels: readonly string[] = Object.values(
      HOSTED_ARCHIVE_CHANNELS,
    );
    if (archiveChannels.includes(channel) && this.archiveThrows !== null) {
      const error = this.archiveThrows;
      this.archiveThrows = null;
      if (this.archiveApplies) this.reply(channel, args[0]);
      if (this.snapshotFailsAfterArchive) {
        this.snapshotFailsAfterArchive = false;
        this.snapshotFailsNext = true;
      }
      return Promise.reject(error);
    }
    if (channel === 'desktop:session-snapshot' && this.snapshotFailsNext) {
      this.snapshotFailsNext = false;
      return Promise.reject(new Error('The snapshot failed.'));
    }
    const reply = this.reply(channel, args[0]);
    if (channel === 'desktop:session-snapshot') {
      const after = this.afterSnapshot;
      this.afterSnapshot = null;
      after?.();
      if (this.snapshotDelayMs > 0)
        return new Promise((resolve) =>
          setTimeout(() => resolve(reply), this.snapshotDelayMs),
        );
    }
    return Promise.resolve(reply);
  }

  send(channel: string): void {
    this.violations.push(`send:${channel}`);
  }

  on(channel: string, listener: (...args: unknown[]) => void): () => void {
    this.listened.push(channel);
    if (!HOSTED_CONTROLLER_CHANNELS.includes(channel)) {
      this.violations.push(`on:${channel}`);
    }
    const set = this.listeners.get(channel) ?? new Set();
    set.add(listener);
    this.listeners.set(channel, set);
    return () => {
      set.delete(listener);
    };
  }

  emit(channel: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(channel) ?? [])]) {
      listener(...args);
    }
  }

  activeListeners(): number {
    let count = 0;
    for (const set of this.listeners.values()) count += set.size;
    return count;
  }

  snapshotReads(): number {
    return this.invoked.filter(
      (channel) => channel === 'desktop:session-snapshot',
    ).length;
  }

  private snapshot(arg: unknown): Record<string, unknown> {
    const args = isRecord(arg) ? arg : {};
    const workspaceLocalId =
      typeof args.workspaceLocalId === 'string'
        ? args.workspaceLocalId
        : undefined;
    const workspaces = [
      {
        localId: WS,
        name: 'Repo',
        type: this.projectType,
        ...(this.groups === null ? {} : { itemGroups: this.groups }),
      },
      { localId: COWORK, name: 'Notes', type: 'cowork' },
    ].filter(
      (workspace) =>
        workspaceLocalId === undefined ||
        workspace.localId === workspaceLocalId,
    );
    const worktrees = [
      {
        localId: WT,
        workspaceLocalId: WS,
        branch: 'main',
        ...(this.worktreeCreatedAt === undefined
          ? {}
          : { createdAt: this.worktreeCreatedAt }),
      },
    ].filter((worktree) => !this.archived.has(worktree.localId));
    const queuedMessages =
      this.queue.length === 0
        ? {}
        : {
            queuedMessages: this.queue.map((entry) => ({
              ...entry,
              origin: 'desktop',
              enqueuedAtMs: 1,
            })),
          };
    const summary = {
      localId: CHAT,
      chatId: CHAT,
      scope: 'worktree',
      workspaceLocalId: WS,
      worktreeLocalId: WT,
      title: 'Fix the build',
      ...(this.turnActive ? { turnActive: true } : {}),
      ...(this.pendingQuestion === null
        ? {}
        : { pendingQuestions: [this.pendingQuestion] }),
      availableModels: [{ kind: 'model', id: 'model-a', available: true }],
      ...(this.queueChat === 'worktree' ? queuedMessages : {}),
    };
    return {
      workspaces,
      worktrees: workspaceLocalId === COWORK ? [] : worktrees,
      chatSummaries:
        args.includeChatSummaries === true &&
        workspaceLocalId !== COWORK &&
        !this.archived.has(WT) &&
        !this.archived.has(CHAT)
          ? [summary]
          : [],
      standaloneChats:
        workspaceLocalId === undefined && !this.archived.has(ENTRY)
          ? [
              {
                localId: STANDALONE,
                projectLocalId: COWORK,
                workEntryId: ENTRY,
                title: 'Notes chat',
                ...(this.queueChat === 'standalone' ? queuedMessages : {}),
                ...(args.standaloneChatLocalId === STANDALONE &&
                this.standaloneTurnEnd !== null
                  ? { lastTurnEnd: this.standaloneTurnEnd }
                  : {}),
              },
            ]
          : [],
    };
  }

  private reply(channel: string, arg: unknown): unknown {
    switch (channel) {
      case HOSTED_IPC_CHANNELS.providerUsageLimitsGet:
        return this.usageReply;
      case 'desktop:session-snapshot':
        return this.snapshot(arg);
      case 'app-advisor:messaging-turn-status':
      case 'app-advisor:slack-turn-status':
        return (
          this.slackStatuses.shift() ?? {
            state: 'completed',
            worktreeId: 'slack-entry-1',
            closed: true,
          }
        );
      case 'app-advisor:slack-relevance':
        return { score: 70 };
      case 'chat:get-transcript-page':
        if (isRecord(arg) && arg.projectId === 'app-advisor')
          return { messages: this.slackTranscript, transcriptRevision: 1 };
        return {
          messages: [
            {
              id: 'user-1',
              role: 'user',
              timestamp: 1,
              blocks: [{ type: 'text', text: 'Fix the build' }],
            },
            this.unsentReason === null
              ? {
                  id: 'assistant-1',
                  role: 'assistant',
                  timestamp: 2,
                  blocks: [{ type: 'text', text: 'Fixed.' }],
                }
              : {
                  id: 'user-1-send-error',
                  role: 'system',
                  timestamp: 2,
                  blocks: [{ type: 'text', text: this.unsentReason }],
                },
          ],
          transcriptRevision: 1,
        };
      case 'file-tree:roots':
        return {
          roots: [{ repoId: 'repo-1', repoName: 'Repo', absolutePath: '/r/' }],
        };
      case 'file-tree:directory':
        return {
          entries: [{ name: 'src', relativePath: 'src', kind: 'directory' }],
        };
      case 'file:read-content':
        return {
          kind: 'text',
          content: 'body',
          sizeBytes: 4,
          modifiedAtMs: 1_000,
          truncated: false,
        };
      case 'tracked-plans:get':
        return {
          id: 'plan-1',
          projectId: WS,
          worktreeId: WT,
          source: 'claude',
          title: 'Plan',
          content: 'Body',
          reviewStatus: 'pending',
          updatedAt: new Date(0).toISOString(),
          latestRevisionNumber: 1,
          revisions: [
            {
              revisionNumber: 1,
              content: 'Body',
              source: 'claude',
              reviewStatus: 'pending',
            },
          ],
        };
      case 'projects:load':
        return {
          items: [
            {
              id: WS,
              type: this.projectType,
              repoPath: '/r',
              worktrees: [
                this.legacyWorktreeRows
                  ? { id: WT }
                  : { uuid: WT, displayName: 'otter' },
                ...(this.createdRowListed
                  ? [
                      {
                        ...(this.legacyWorktreeRows
                          ? { id: 'wt2' }
                          : { uuid: 'wt2', displayName: 'heron' }),
                        creation: { state: this.createdReadiness },
                      },
                    ]
                  : []),
              ],
            },
          ],
        };
      case 'worktree:create':
      case 'workspace:create-worktree':
        return {
          id: 'wt2',
          branchName: 'agent/task',
          ...(this.setupPhase === undefined
            ? {}
            : { setupPhase: this.setupPhase }),
        };
      case 'desktop:session-snapshot-invalidate':
        return undefined;
      case 'tracked-plans:list':
        return [
          {
            id: 'plan-1',
            projectId: WS,
            worktreeId: WT,
            title: 'Plan',
            reviewStatus: 'pending',
            source: 'claude',
            updatedAt: new Date(0).toISOString(),
          },
        ];
      case 'activity:changed-files':
        return {
          uncommitted: [
            {
              path: 'src/a.ts',
              status: 'modified',
              insertions: 1,
              deletions: 1,
            },
          ],
          committed: [
            { path: 'src/b.ts', status: 'added', insertions: 1, deletions: 0 },
          ],
        };
      case 'activity:file-diff':
        return {
          oldValue: 'old\n',
          newValue: 'new\n',
          truncated: false,
          binary: false,
        };
      case 'github:get-pr-state': {
        const worktree = isRecord(arg) ? arg : {};
        return {
          workspaceLocalId: worktree.projectId,
          worktreeLocalId: worktree.worktreeId,
          number: 12,
          url: 'https://github.com/example/repo/pull/12',
          state: 'open',
          title: 'Fix the build',
          checkStatus: 'passing',
          reviewStatus: 'approved',
          hasConflicts: false,
          mergeReady: true,
          commentCount: 0,
          updatedAt: new Date(0).toISOString(),
        };
      }
      case 'pipelines:list-for-worktree':
        return {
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
        };
      case 'pipelines:list-worktree-executions':
        return { runs: [PIPELINE_RUN] };
      case 'pipelines:get-worktree-execution':
        return isRecord(arg) && arg.executionId === PIPELINE_RUN.localId
          ? PIPELINE_RUN
          : null;
      case 'chat:cancel':
        return {
          outcome: this.turnActive ? 'stop_requested' : 'turn_not_active',
        };
      case 'work-entries:create':
        return {
          entry: {
            id: 'entry-2',
            title: '',
            createdAt: new Date(0).toISOString(),
          },
          reusedExistingEmpty: false,
        };
      case HOSTED_TASK_CHANNELS.pluginCatalogList:
        return {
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
        };
      case HOSTED_TASK_CHANNELS.homeListBranchTargets:
        return {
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
        };
      case HOSTED_TASK_CHANNELS.worktreeActivityEntities:
        return {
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
        };
      case HOSTED_TASK_CHANNELS.hookChangePause: {
        if (this.hookPauseReply !== null) return this.hookPauseReply;
        const request = isRecord(arg) ? arg : {};
        return {
          ok: true,
          pausedHookKeys: request.kind === 'pause' ? ['lint'] : [],
        };
      }
      case HOSTED_TASK_CHANNELS.chatQueueCancel:
      case HOSTED_TASK_CHANNELS.chatQueueEdit:
      case HOSTED_TASK_CHANNELS.chatQueueForce: {
        const request = isRecord(arg) ? arg : {};
        if (this.queueBehavior === 'ignore') return undefined;
        if (this.queueBehavior === 'refuse-gone') {
          this.queue = this.queue.filter(
            (entry) => entry.id !== request.entryId,
          );
          throw Object.assign(
            new Error('The queued message changed. Refresh and try again.'),
            { code: 'external.state_changed' },
          );
        }
        if (this.queueBehavior === 'refuse-edit')
          throw Object.assign(
            new Error("This message can't be edited from another computer."),
            { code: 'input.remote_edit_refused' },
          );
        if (this.queueBehavior === 'refuse-unread')
          this.disconnectAt = 'desktop:session-snapshot';
        if (
          this.queueBehavior === 'refuse' ||
          this.queueBehavior === 'refuse-unread'
        )
          throw Object.assign(
            new Error('The queued message changed. Refresh and try again.'),
            { code: 'external.state_changed' },
          );
        if (
          this.queueBehavior === 'drain' ||
          this.queueBehavior === 'fail' ||
          channel !== HOSTED_TASK_CHANNELS.chatQueueEdit
        ) {
          this.queue = this.queue.filter(
            (entry) => entry.id !== request.entryId,
          );
          if (this.queueBehavior === 'fail') throw new Error('Send failed.');
          return undefined;
        }
        this.queue = this.queue.map((entry) =>
          entry.id === request.entryId && typeof request.text === 'string'
            ? { ...entry, text: request.text }
            : entry,
        );
        return undefined;
      }
      case HOSTED_TASK_CHANNELS.worktreeSetLabel:
      case HOSTED_TASK_CHANNELS.worktreeSetHidden:
      case HOSTED_TASK_CHANNELS.worktreeSetTrackedBaseBranch:
      case HOSTED_TASK_CHANNELS.workEntriesUpdate:
      case HOSTED_TASK_CHANNELS.sidebarItemGroupsMoveItem:
        return undefined;
      case HOSTED_TASK_CHANNELS.sidebarItemGroupsCreate: {
        if (this.createGroupReply !== null) return this.createGroupReply;
        const request = isRecord(arg) ? arg : {};
        return {
          id: 'grp-1',
          name: request.name,
          color: request.color ?? 'neutral',
          collapsed: false,
          memberIds: [request.itemId],
        };
      }
      case HOSTED_ARCHIVE_CHANNELS.worktreeArchive:
      case HOSTED_ARCHIVE_CHANNELS.workspaceArchiveWorktree: {
        const request = isRecord(arg) ? arg : {};
        if (typeof request.worktreeId === 'string')
          this.archived.add(request.worktreeId);
        return { success: true, warnings: ['/Users/someone/private/repo'] };
      }
      case HOSTED_ARCHIVE_CHANNELS.workEntriesDelete: {
        const request = isRecord(arg) ? arg : {};
        if (typeof request.entryId === 'string')
          this.archived.add(request.entryId);
        return { browserCleanupPending: false };
      }
      case HOSTED_CHAT_COMMAND_CHANNEL: {
        const envelope = isRecord(arg) ? arg : {};
        const command = isRecord(envelope.command) ? envelope.command : {};
        if (
          command.type === 'chat.archive_tab' &&
          this.chatOutcome === 'applied' &&
          typeof command.tabId === 'string'
        )
          this.archived.add(command.tabId);
        return {
          commandId: envelope.commandId,
          revision: 1,
          outcome: this.chatOutcome,
          entityId: command.chatId ?? command.tabId,
          messageId: command.userMessageId,
          ...(envelope.projectId === 'app-advisor'
            ? { worktreeId: 'slack-entry-1' }
            : {}),
          ...(command.type === 'chat.send_message' &&
          this.sendDelivery !== undefined
            ? { delivery: this.sendDelivery }
            : {}),
        };
      }
      default:
        throw new Error(`No reply for ${channel}`);
    }
  }
}

function hostedSession(computer: FakeComputer): {
  session: HostedToolSession;
  close: () => void;
} {
  const closed = new Set<() => void>();
  let isClosed = false;
  const session = createHostedToolSession(computer, (listener) => {
    if (isClosed) {
      listener();
      return () => undefined;
    }
    closed.add(listener);
    return () => closed.delete(listener);
  });
  return {
    session,
    close: () => {
      isClosed = true;
      for (const listener of [...closed]) listener();
    },
  };
}

function directRemote(session: HostedToolSession): ResolvedRemote {
  return {
    identityId: 7,
    hostCode: '0123456789',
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
}

async function directIds(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<{ projectId: string; taskId: string; chatId: string }> {
  const projects = await mintRemoteEntityIds(context, remote, {
    entityKind: 'PROJECT',
    parentNamespace: PROJECT_NAMESPACE,
    localIds: [WS],
  });
  const tasks = await mintRemoteEntityIds(context, remote, {
    entityKind: 'WORKTREE',
    parentNamespace: workspaceTaskNamespace(WS),
    localIds: [WT],
  });
  const chats = await mintRemoteEntityIds(context, remote, {
    entityKind: 'TASK',
    parentNamespace: chatParentNamespace({
      kind: 'worktree',
      localWorkspaceId: WS,
      localWorktreeId: WT,
    }),
    localIds: [CHAT],
  });
  const projectId = projects.get(WS);
  const taskId = tasks.get(WT);
  const chatId = chats.get(CHAT);
  if (projectId === undefined || taskId === undefined || chatId === undefined) {
    throw new Error('Identities were not minted.');
  }
  return { projectId, taskId, chatId };
}

function toolContext(): ServerAuthorizedToolContext {
  return {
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
  };
}

beforeEach(() => {
  mockState.identities = [
    { id: 7, userId: 1, externalId: REMOTE_ID, hostCode: '0123456789' },
  ];
  mockClaims.clear();
  mockSeededReplays.clear();
  mockState.entities = [];
  mockState.progress = new Map();
  mockState.cursors = [];
});

function directSetup(computer = new FakeComputer()) {
  const { session } = hostedSession(computer);
  return {
    computer,
    session,
    remote: directRemote(session),
    context: toolContext(),
  };
}

describe('hosted allowlist', () => {
  it('is exactly the channels the hosted tool operations reach, with no forbidden effect', () => {
    const derived = deriveRemoteIpcChannels({
      operations: HOSTED_TOOL_OPERATIONS,
      capabilities: HOSTED_TOOL_CAPABILITIES,
    });
    const expected = [
      ...new Set<string>([
        ...derived,
        HOSTED_CHAT_COMMAND_CHANNEL,
        ...HOSTED_DIRECT_CHANNELS,
        HOSTED_IDENTITY_CHANNEL,
      ]),
    ].sort();
    expect([...HOSTED_CONTROLLER_CHANNELS].sort()).toEqual(expected);
    const reach = new Set<string>(deriveRemoteIpcChannels());
    const outsideAdapter = new Set<string>([
      HOSTED_IDENTITY_CHANNEL,
      ...HOSTED_DIRECT_CHANNELS,
    ]);
    for (const channel of HOSTED_CONTROLLER_CHANNELS) {
      if (outsideAdapter.has(channel)) continue;
      expect([channel, reach.has(channel)]).toEqual([channel, true]);
    }
    const forbidden = HOSTED_CONTROLLER_CHANNELS.filter((channel) =>
      HOSTED_FORBIDDEN_CHANNEL_PATTERNS.some((pattern) =>
        pattern.test(channel),
      ),
    );
    expect(forbidden).toEqual([...HOSTED_FORBIDDEN_PATTERN_EXEMPTIONS.keys()]);
    expect([...HOSTED_FORBIDDEN_PATTERN_EXEMPTIONS.keys()]).toEqual([
      'chat:queue-force',
      'work-entries:delete',
      'workspace:archive-worktree',
      'worktree:archive',
    ]);
    expect(String(HOSTED_FORBIDDEN_CHANNEL_PATTERNS)).toContain('/force/');
  });

  it('checks the exact hosted arguments for chat, Tasks, archives and file reads', () => {
    const { session, close } = hostedSession(new FakeComputer());
    const capabilities = session.client.capabilities;
    expect(capabilities.chatCreateTabSettings).not.toBe(true);
    expect(capabilities.deferredPluginPolicy).not.toBe(true);
    expect(capabilities.planProposalReview).not.toBe(true);
    expect(capabilities.chatWorkflows?.planReview).not.toBe(true);
    expect(capabilities.chatFailureRetry).not.toBe(true);
    for (const flag of [
      'worktreeBranching',
      'worktreeBaseBranch',
      'worktreeActivityRows',
      'itemGrouping',
      'worktreeRemoval',
      'standaloneChatArchive',
    ] as const) {
      expect([flag, capabilities[flag]]).toEqual([flag, false]);
      expect([flag, hostedCapabilities()[flag]]).toEqual([flag, false]);
    }
    close();
    const envelope = (command: Record<string, unknown>) => ({
      schemaVersion: 1,
      commandId: 'c',
      projectId: WS,
      worktreeId: WT,
      command,
    });
    const send = {
      type: 'chat.send_message',
      chatId: CHAT,
      userMessageId: 'm',
      text: 'Hi',
    };
    const answer = {
      type: 'chat.answer_question',
      chatId: CHAT,
      questionId: 'question-1',
      answers: [
        { question: 'Which branch?', selectedOptions: ['main'] },
        { question: 'Anything else?', selectedOptions: [], freeformText: 'No' },
      ],
    };
    const plugins = {
      collectionIds: ['collection-1'],
      skillRefs: [{ sourceId: 'user', skillName: 'review' }],
      pluginRefs: [{ marketplaceId: 'market', pluginName: 'lint' }],
      mcpServerRefs: [{ serverId: 'server', configId: 'config' }],
    };
    const approval = { requestId: 'r', planId: 'p', revisionNumber: 1 };
    const patch = (
      value: unknown,
      extra: Record<string, unknown> = {},
    ): unknown =>
      envelope({
        type: 'chat.patch_tab_settings',
        tabId: CHAT,
        patch: value,
        ...extra,
      });
    const selections = { collectionIds: [], skillRefs: [], pluginRefs: [] };

    const archive = { type: 'chat.archive_tab', tabId: CHAT };
    const model = { type: 'chat.set_model', tabId: CHAT, model: 'model-a' };
    const steer = {
      type: 'chat.steer_queued_message',
      chatId: CHAT,
      queuedMessageId: 'queued-1',
    };
    const chat = {
      channel: HOSTED_CHAT_COMMAND_CHANNEL,
      accepted: [
        envelope(send),
        envelope(archive),
        envelope({ type: 'chat.create_tab', tabId: CHAT, model: 'model-a' }),
        envelope(answer),
        envelope({
          type: 'chat.create_tab',
          tabId: CHAT,
          pluginSelections: plugins,
        }),
        envelope({ ...model, providerType: 'claude' }),
        envelope({
          ...model,
          providerType: 'codex',
          executionHarness: 'codex',
        }),
        patch({ modelSelectionMode: 'auto' }),
        patch({ modelConfig: { thinkingLevel: 'high' } }),
        patch({ modelConfig: { fastMode: true } }),
        patch({ planMode: false }),
        patch({ pluginSelections: selections }),
        patch({ planMode: true, modelConfig: { thinkingLevel: 'low' } }),
        envelope(steer),
        envelope({ ...steer, queuedMessageRevision: 0 }),
      ],
      refused: [
        envelope({ type: 'chat.mark_read', chatId: CHAT }),
        envelope({ type: 'chat.reorder_tabs', tabIds: [CHAT] }),
        envelope(model),
        envelope({
          ...model,
          providerType: 'claude',
          settings: { thinkingLevel: 'high' },
        }),
        envelope({ ...steer, queuedMessageRevision: -1 }),
        envelope({ type: 'chat.answer_question', chatId: CHAT }),
        envelope({ ...answer, approvalMode: 'bypassPermissions' }),
        envelope({ ...answer, decision: 'allow' }),
        envelope({ ...answer, answers: [] }),
        envelope({
          ...answer,
          answers: [{ question: 'Q', selectedOptions: ['A'], approved: true }],
        }),
        envelope({
          ...answer,
          answers: [{ question: 'Q', selectedOptions: 'A' }],
        }),
        envelope({
          type: 'chat.dismiss_question',
          chatId: CHAT,
          questionId: 'q',
        }),
        envelope({
          type: 'chat.respond_to_approval',
          chatId: CHAT,
          approvalId: 'a',
          decision: 'allow',
        }),
        envelope({ type: 'chat.archive_tab', chatId: CHAT }),
        envelope({ ...archive, keepSession: true }),
        envelope({ ...archive, unread: true }),
        envelope({ ...archive, extra: 1 }),
        envelope({ type: 'chat.archive_tab', tabId: '' }),
        envelope({ type: 'chat.close_tab', tabId: CHAT }),
        envelope({ type: 'chat.set_approval_mode', chatId: CHAT }),
        envelope({ ...send, approvalMode: 'bypassPermissions' }),
        envelope({ ...send, attachmentPaths: ['/etc/hosts'] }),
        envelope({ ...send, text: '' }),
        { ...envelope(send), origin: 'automation' },
        envelope({
          type: 'chat.patch_tab_settings',
          tabId: CHAT,
          patch: { trackedPlanReviewStatus: 'approved', planMode: false },
          expectedPendingPlanExitRequestId: 'r',
        }),
        envelope({ ...send, text: 'Approved', planReviewApproval: approval }),
        envelope({
          ...send,
          text: 'Approved',
          trackedPlanImplementation: {
            planId: 'p',
            revisionNumber: 1,
            userMessageId: 'm',
            startedAt: '2026-01-01T00:00:00.000Z',
          },
        }),
        patch({ proposalMode: true }),
        patch({ pendingPlanExit: null }),
        patch({ pendingPlanExitRequestId: 'r' }),
        patch({ trackedPlanReviewStatus: 'approved' }),
        patch({ trackedPlanImplementation: null }),
        patch({ autoArchive: true }),
        patch({ deferredToolsAllowed: true }),
        patch({ title: 'Renamed' }),
        patch({ customTitle: 'Renamed' }),
        patch(
          { pluginSelections: selections },
          { expectedPluginSelections: selections },
        ),
        patch({ planMode: false }, { expectedPendingPlanExitRequestId: 'r' }),
        patch({ modelSelectionMode: 'manual' }),
        patch({ modelSelectionMode: null }),
        patch({ modelConfig: { speed: 'fast' } }),
        patch({ modelConfig: {} }),
        patch({ modelConfig: { fastMode: 'yes' } }),
        patch({}),
        patch(null),
        patch({ planMode: true, autoArchive: false }),
        patch({ pluginSelections: { ...selections, bundleIds: [] } }),
        patch({
          pluginSelections: {
            ...selections,
            collectionIds: Array.from({ length: 101 }, (_, i) => `c${i}`),
          },
        }),
        patch({ pluginSelections: { ...selections, collectionIds: [7] } }),
        patch({
          pluginSelections: {
            ...selections,
            skillRefs: [{ sourceId: 'user', skillName: 'review', owner: 'x' }],
          },
        }),
        envelope({
          type: 'chat.create_tab',
          tabId: CHAT,
          pluginSelections: { ...selections, mcpHttpAuthPreferences: [] },
        }),
        envelope({ type: 'chat.create_tab', tabId: CHAT, plugins: ['p'] }),
      ],
    };
    const worktree = { projectId: WS, worktreeId: WT };
    const entry = { ...worktree, chatId: CHAT, entryId: 'queued-1' };
    const scope = { workspaceLocalId: WS };
    const tasks: Array<{
      channel: string;
      accepted: unknown[];
      refused: unknown[];
    }> = [
      {
        channel: 'plugin-catalog:list',
        accepted: [{ projectId: WS }],
        refused: [{}, { projectId: '' }, { projectId: WS, all: true }],
      },
      {
        channel: 'home:list-branch-targets',
        accepted: [{ workspaceId: WS }],
        refused: [{}, { workspaceId: WS, exactWorktreeBaseBranch: true }],
      },
      {
        channel: 'worktree:activity-entities',
        accepted: [worktree],
        refused: [{ projectId: WS }, { ...worktree, kind: 'hook' }],
      },
      {
        channel: 'hook:change-pause',
        accepted: [
          { ...worktree, kind: 'pause', hookKey: 'lint' },
          { ...worktree, kind: 'resume', all: true },
        ],
        refused: [
          { ...worktree, kind: 'pause', hookKey: 'lint', all: true },
          { ...worktree, kind: 'pause' },
          { ...worktree, kind: 'pause', all: false },
          { ...worktree, kind: 'run', hookKey: 'lint' },
          { ...worktree, kind: 'pause', hookKey: '' },
        ],
      },
      {
        channel: 'chat:queue-cancel',
        accepted: [entry],
        refused: [
          { ...entry, entryId: '' },
          { ...entry, text: 'x' },
        ],
      },
      {
        channel: 'chat:queue-force',
        accepted: [entry],
        refused: [
          { ...worktree, chatId: CHAT },
          { ...entry, force: true },
        ],
      },
      {
        channel: 'chat:queue-edit',
        accepted: [{ ...entry, text: 'Run it' }],
        refused: [
          entry,
          { ...entry, text: '' },
          { ...entry, text: 'x'.repeat(200_001) },
          { ...entry, text: 'Run it', attachmentPaths: ['/etc/hosts'] },
          { ...entry, text: 'Run it', attachmentPromptContexts: [] },
          { ...entry, text: 'Run it', fileReferences: [] },
          { ...entry, text: 'Run it', inputMode: 'voice' },
        ],
      },
      {
        channel: 'worktree:set-label',
        accepted: [worktree, { ...worktree, label: 'Fix the build' }],
        refused: [
          { ...worktree, label: '' },
          { ...worktree, label: 'a\nb' },
          { ...worktree, label: 'x'.repeat(513) },
          { ...worktree, label: null },
          { ...worktree, label: 'L', hidden: true },
        ],
      },
      {
        channel: 'worktree:set-hidden',
        accepted: [
          { ...worktree, hidden: true },
          { ...worktree, hidden: false },
        ],
        refused: [worktree, { ...worktree, hidden: 'yes' }],
      },
      {
        channel: 'worktree:set-tracked-base-branch',
        accepted: [
          { workspaceId: WS, worktreeId: WT, baseBranch: 'feature/x' },
        ],
        refused: [
          { workspaceId: WS, worktreeId: WT, baseBranch: 'main', repoId: 'r' },

          ...[
            null,
            '',
            '-f',
            'a b',
            'a\tb',
            'a..b',
            'main@{1}',
            'feature.lock/x',
            'HEAD',
          ].map((baseBranch) => ({
            workspaceId: WS,
            worktreeId: WT,
            baseBranch,
          })),
          { ...worktree, baseBranch: 'main' },
        ],
      },
      {
        channel: 'work-entries:update',
        accepted: [
          { projectId: COWORK, entryId: ENTRY, title: 'Notes' },
          { projectId: COWORK, entryId: ENTRY, title: null },
        ],
        refused: [
          { projectId: COWORK, entryId: ENTRY },
          { projectId: COWORK, entryId: ENTRY, title: '' },
          { projectId: COWORK, entryId: ENTRY, title: 'N', status: 'done' },
          { projectId: COWORK, entryId: ENTRY, title: 'N', pinned: true },
        ],
      },
      {
        channel: 'sidebar-item-groups:create',
        accepted: [
          { scope, itemId: WT, name: 'Release' },
          { scope, itemId: WT, name: 'Release', color: 'categorical-2' },
        ],
        refused: [
          { scope, itemId: WT },
          { scope, itemId: WT, name: '   ' },
          { scope, itemId: WT, name: 'Release', labelHidden: true },
          { scope, itemId: WT, name: 'Release', color: 'pink' },
          { scope: { appAdvisor: true }, itemId: WT, name: 'Release' },
          { scope: { ...scope, appAdvisor: true }, itemId: WT, name: 'R' },
        ],
      },
      {
        channel: 'sidebar-item-groups:move-item',
        accepted: [
          { scope, itemId: WT, groupId: 'grp-1' },
          { scope, itemId: WT, groupId: null },
        ],
        refused: [
          { scope, itemId: WT },
          { scope, itemId: WT, groupId: 'group-1' },
          { scope, itemId: WT, groupId: 'grp-1', before: 'wt2' },
          { scope, itemId: WT, groupId: 'grp-1', after: 'wt2' },
          { scope: { appAdvisor: true }, itemId: WT, groupId: null },
        ],
      },
    ];
    expect(tasks.map((entry) => entry.channel).sort()).toEqual(
      [...Object.values(HOSTED_TASK_CHANNELS)].sort(),
    );
    const createdAt = '2026-11-21T09:30:15.123+00:00';
    const flags = { lockAfterArchive: true, deleteBranch: false };
    const without = (value: Record<string, unknown>, key: string) =>
      Object.fromEntries(
        Object.entries(value).filter(([name]) => name !== key),
      );
    const forbiddenKeys = {
      repoPath: '/Users/someone/repo',
      typedRefusal: true,
      deleteWithoutRetentionIfMissing: true,
      expectedBranchName: 'main',
      remainingWorktreeOrder: [],
      expectedRemainingWorktreeOrder: [],
      extra: 1,
    };
    const worktreeCase = (
      channel: string,
      base: Record<string, unknown>,
      scopeKey: 'projectId' | 'workspaceId',
    ) => ({
      channel,
      accepted: [base, { ...base, expectedCreatedAt: createdAt }],
      refused: [
        ...Object.keys(base).map((key) => without(base, key)),
        { ...base, lockAfterArchive: false },
        { ...base, lockAfterArchive: 'true' },
        { ...base, lockAfterArchive: 1 },
        { ...base, deleteBranch: true },
        ...Object.entries(forbiddenKeys).map(([key, value]) => ({
          ...base,
          [key]: value,
        })),
        { ...base, expectedCreatedAt: 1 },
        { ...base, expectedCreatedAt: '' },
        { ...base, expectedCreatedAt: 'x'.repeat(65) },
        { ...base, [scopeKey]: 'app-advisor' },
      ],
    });
    const locked = {
      projectId: COWORK,
      entryId: ENTRY,
      lockAfterArchive: true,
    };
    const archives = [
      worktreeCase(
        HOSTED_ARCHIVE_CHANNELS.worktreeArchive,
        { projectId: WS, worktreeId: WT, ...flags },
        'projectId',
      ),
      worktreeCase(
        HOSTED_ARCHIVE_CHANNELS.workspaceArchiveWorktree,
        { workspaceId: WS, worktreeId: WT, ...flags },
        'workspaceId',
      ),
      {
        channel: HOSTED_ARCHIVE_CHANNELS.workEntriesDelete,
        accepted: [locked],
        refused: [
          ...Object.keys(locked).map((key) => without(locked, key)),
          { ...locked, lockAfterArchive: false },
          { ...locked, lockAfterArchive: 'true' },
          { ...locked, lockAfterArchive: 1 },
          { ...locked, expectedCreatedAt: createdAt },
          { ...locked, extra: 1 },
          { ...locked, projectId: 'app-advisor' },
        ],
      },
    ];
    expect(archives.map((locked) => locked.channel).sort()).toEqual(
      [...Object.values(HOSTED_ARCHIVE_CHANNELS)].sort(),
    );
    const stop = {
      projectId: WS,
      worktreeId: WT,
      chatId: CHAT,
      expectedUserMessageId: 'message-1',
    };
    const read = {
      absolutePath: '/repo/README.md',
      workspaceTarget: { projectId: WS, worktreeId: WT },
      file: { fileRootId: 'repo', relativePath: 'README.md' },
    };

    const cases = [
      chat,
      ...tasks,
      ...archives,
      {
        channel: 'chat:cancel',
        accepted: [stop],
        refused: [
          { projectId: WS, worktreeId: WT, chatId: CHAT },
          { ...stop, expectedUserMessageId: '' },
          { ...stop, force: true },
        ],
      },
      {
        channel: 'work-entries:create',
        accepted: [{ projectId: COWORK }],
        refused: [
          { projectId: COWORK, title: 'Mine' },
          { projectId: COWORK, sidebarItemGroupId: 'group' },
          {},
        ],
      },
      {
        channel: 'file:read-content',
        accepted: [read],
        refused: [
          { absolutePath: '/home/me/.ssh/id_ed25519' },
          { ...read, allowedRoot: 'codex-generated-images' },
          { ...read, workspaceTarget: { projectId: WS } },
          { ...read, file: { fileRootId: '', relativePath: 'README.md' } },
        ],
      },
    ];
    for (const { channel, accepted, refused } of cases) {
      expect(HOSTED_CONTROLLER_CHANNELS).toContain(channel);
      const allows = (...args: unknown[]) =>
        hostedInvocationAllowed(channel, args);
      expect(allows()).toBe(false);
      for (const value of accepted) {
        expect([channel, value, allows(value)]).toEqual([channel, value, true]);
        expect(allows(value, {})).toBe(false);
      }
      for (const value of [...refused, null, 'x', []])
        expect([channel, value, allows(value)]).toEqual([
          channel,
          value,
          false,
        ]);
    }
    expect(hostedInvocationAllowed('chat:command', [envelope(send), 1])).toBe(
      false,
    );
    for (const channel of [
      'tracked-plans:update',
      'chat:get-state',
      'sidebar-item-groups:ungroup',
      'sidebar-item-groups:update',
      'sidebar-item-groups:move-group',
      'chat:queue-set-edit-lock',
      'hook:run',
      'work-entries:list-archived',
      'worktree:discard',
    ])
      expect(HOSTED_CONTROLLER_CHANNELS).not.toContain(channel);
  });

  it('refuses a Bot project wherever a call names it, at the top level or in a nested scope (CAN-7604)', () => {
    const bot = 'app-advisor';
    const cases: Array<[string, unknown]> = [
      [
        'chat:get-transcript-page',
        { projectId: bot, worktreeId: WT, chatId: CHAT },
      ],
      ['tracked-plans:list', { projectId: bot, worktreeId: WT }],
      ['home:list-branch-targets', { workspaceId: bot }],
      [
        'file:read-content',
        {
          absolutePath: '/notes.md',
          workspaceTarget: { projectId: bot, worktreeId: WT },
        },
      ],
      [
        'sidebar-item-groups:create',
        { scope: { workspaceLocalId: bot }, itemId: 'item-1', name: 'Group' },
      ],
    ];
    for (const [channel, arg] of cases) {
      expect(hostedInvocationAllowed(channel, [arg])).toBe(false);
    }
    expect(
      hostedInvocationAllowed('chat:get-transcript-page', [
        { projectId: WS, worktreeId: WT, chatId: CHAT },
      ]),
    ).toBe(true);
    expect(
      hostedInvocationAllowed('home:list-branch-targets', [
        { workspaceId: WS },
      ]),
    ).toBe(true);
  });
});

describe('direct tool paths', () => {
  it('reads and validates provider usage limits over the exact hosted channel', async () => {
    const { computer, session } = directSetup();

    await expect(session.host.getUsageLimits()).resolves.toEqual(
      USAGE_LIMITS_SNAPSHOT,
    );
    expect(computer.calls).toEqual([
      { channel: HOSTED_IPC_CHANNELS.providerUsageLimitsGet, args: [{}] },
    ]);
    expect(computer.violations).toEqual([]);

    computer.usageReply = { ...USAGE_LIMITS_SNAPSHOT, credentials: 'secret' };
    await expect(session.host.getUsageLimits()).rejects.toBeInstanceOf(
      HostedReplyMalformedError,
    );
  });

  it('reach only allowlisted channels across every read, write and wait branch', async () => {
    const { computer, session, remote, context } = directSetup();
    const reads = createDirectAgentReads(async () => ({
      ok: true as const,
      session,
    }));
    const files = createDirectHostReads(session);
    const host = remote.hostCode;
    const { taskId, chatId, projectId } = await directIds(context, remote);
    const task = { host, taskId };
    const chat = { ...task, chatId };
    const project = { host, projectId };
    const read = { ...task, noCache: false };
    const worktree = { projectId: WS, worktreeId: WT };
    const local = { localWorkspaceId: WS, localWorktreeId: WT };
    const scope = { kind: 'worktree', ...local } as const;
    const snapshot = 'desktop:session-snapshot';
    const sessionId = 0;
    const live = {
      agentConnectionId: CONNECTION_ID,
      sessionId,
      deadline: new Date(Date.now() + 10_000),
    };
    const workspace = { workspaceLocalId: WS };
    const summaries = { includeChatSummaries: true };
    const scopedWorkspace = { ...workspace, ...summaries };
    const taskScope = { ...scopedWorkspace, worktreeLocalId: WT };
    const directory = { ...worktree, repoId: 'repo-1', relativeDir: '' };
    const plan = { ...worktree, planId: 'plan-1' };
    const file = { fileRootId: 'repo-1', relativePath: 'README.md' };
    const preview = {
      ...worktree,
      fileRootLocalId: file.fileRootId,
      relativePath: file.relativePath,
    };
    type Operation = [
      string,
      unknown,
      () => Promise<{ ok: boolean }>,
      Record<string, unknown>?,
    ];
    async function check([channel, arg, invoke, expected]: Operation) {
      const offset = computer.calls.length;
      expect(await invoke()).toMatchObject({
        ok: true,
        ...(expected && { output: expected }),
      });
      expect(computer.calls.slice(offset)).toContainEqual({
        channel,
        args: [arg],
      });
    }
    const operations: Operation[] = [
      [snapshot, {}, () => reads.listProjects({ sessionId })],
      [
        snapshot,
        workspace,
        () => reads.getProject({ sessionId, localWorkspaceId: WS }),
      ],
      [snapshot, summaries, () => reads.listTasks({ sessionId })],
      ['file-tree:roots', worktree, () => files.fileRoots(worktree)],
      ['file-tree:directory', directory, () => files.directory(directory)],
      [
        'file:read-content',
        { absolutePath: '/r/README.md', workspaceTarget: worktree, file },
        () => files.filePreview(preview),
      ],
      ['tracked-plans:get', plan, () => files.plan(plan)],
    ];
    for (const operation of operations) await check(operation);
    const scoped = await reads.getTask({ sessionId, localChatId: CHAT, scope });
    expect(scoped.ok && scoped.value.task?.localChatId).toBe(CHAT);
    for (const [target, arg] of [
      [{ scope: 'overview' }, {}],
      [{ scope: 'worktree_chat_summaries' }, summaries],
      [{ scope: 'workspace', localWorkspaceId: WS }, scopedWorkspace],
      [{ scope: 'chat', ...local, localChatId: CHAT }, taskScope],
      [
        {
          scope: 'standalone_chat',
          localWorkspaceId: COWORK,
          localChatId: STANDALONE,
        },
        { standaloneChatLocalId: STANDALONE },
      ],
    ] as const)
      await check([snapshot, arg, () => reads.refresh({ ...live, ...target })]);

    const before = computer.invoked.length;
    const pr = await reads.refresh({
      ...live,
      scope: 'pr',
      localWorkspaceId: WS,
      localWorktreeId: WT,
    });
    expect(pr.ok).toBe(false);
    expect(computer.invoked).toHaveLength(before);
    await session.host.getUsageLimits();
    const step = {
      toolName: 'task_create',
      operationKey: 'key',
      claimToken: 'claim',
      stepKey: 'step',
    };
    const send = (
      type: RemoteControlCommandType,
      payload: Record<string, unknown>,
      id: string,
    ) => sendDirectWriteCommand(session, { ...step, type, payload }, id);
    const address = { ...worktree, chatId: CHAT };
    const message = {
      userMessageId: 'message-1',
      text: 'Run the tests',
      planMode: false,
    };
    const answers = [{ question: 'Which branch?', selectedOptions: ['main'] }];
    const command = (command: unknown) => ({
      schemaVersion: 1,
      ...worktree,
      commandId: expect.any(String),
      command,
    });
    const writes: [
      RemoteControlCommandType,
      Record<string, unknown>,
      string,
      unknown,
    ][] = [
      [
        'portal.chat.create_tab',
        address,
        'chat:command',
        command({ type: 'chat.create_tab', tabId: CHAT }),
      ],
      [
        'portal.chat.send',
        { ...address, ...message },
        'chat:command',
        command({ type: 'chat.send_message', chatId: CHAT, ...message }),
      ],
      [
        'portal.chat.answer_question',
        { ...address, requestId: 'question-1', answers },
        'chat:command',
        command({
          type: 'chat.answer_question',
          chatId: CHAT,
          questionId: 'question-1',
          answers,
        }),
      ],
      [
        'portal.chat.cancel_turn',
        { ...address, turnId: message.userMessageId },
        'chat:cancel',
        { ...address, expectedUserMessageId: message.userMessageId },
      ],
      [
        'portal.standalone_chat.create',
        { projectLocalId: COWORK, chatId: 'chat-new' },
        'work-entries:create',
        { projectId: COWORK },
      ],
      [
        'portal.work_entry.update',
        { projectLocalId: COWORK, entryId: ENTRY, title: 'Notes' },
        'work-entries:update',
        { projectId: COWORK, entryId: ENTRY, title: 'Notes' },
      ],
    ];
    for (const [kind, channel, arg] of [
      ['single-repo', 'worktree:create', { projectId: WS }],
      ['multi-repo', 'workspace:create-worktree', { workspaceId: WS }],
    ] as const) {
      computer.projectType = kind;
      expect(
        await send('portal.worktree.create', { workspaceId: WS }, 'command-wt'),
      ).toMatchObject({ kind: 'applied' });
      expect(computer.calls).toContainEqual({ channel, args: [arg] });
    }
    for (const [type, payload, channel, arg] of writes) {
      const offset = computer.calls.length;
      const result = await send(type, payload, randomUUID());
      expect(result.kind).toBe('applied');
      expect(computer.calls.slice(offset)).toEqual([{ channel, args: [arg] }]);

      if (channel === 'chat:cancel')
        expect(result).toMatchObject({
          response: { ok: true, outcome: 'stop_requested' },
        });
      if (channel === 'work-entries:create')
        expect(result).toMatchObject({
          response: {
            ok: true,
            projectLocalId: COWORK,
            workEntryId: 'entry-2',
          },
        });
    }
    const sent = computer.invoked.length;
    expect(
      await send('portal.sidebar.item_groups.assign_named', {}, 'command-x'),
    ).toEqual({ kind: 'refused', delivered: false, response: null });
    expect(computer.invoked).toHaveLength(sent);
    const pipeline = await connectedPipelineListRoute.connected(
      { ...read, limit: 10 },
      context,
      remote,
    );
    expect(pipeline.ok && pipeline.output.items[0]?.latestRun?.status).toBe(
      'succeeded',
    );
    const runId = pipeline.ok && pipeline.output.items[0]?.latestRun?.runId;
    if (typeof runId !== 'string') throw new Error('No run was listed.');
    function call<
      I extends { host: string } & Record<string, unknown>,
      O extends Record<string, unknown>,
    >(route: ConnectedHostRoute<I, O>, input: NoInfer<I>) {
      return () => route.connected(input, context, remote);
    }
    const diff = call(connectedTaskDiffGetRoute, {
      ...read,
      diffSource: 'combined',
    });
    const routes: Operation[] = [
      [
        'tracked-plans:list',
        worktree,
        call(connectedPlanListRoute, { ...read, limit: 10 }),
      ],
      [
        'pipelines:get-worktree-execution',
        { ...worktree, executionId: PIPELINE_RUN.localId },
        call(connectedPipelineRunGetRoute, { host, runId, noCache: false }),
        { run: { outputTail: 'done' } },
      ],
      [
        'github:get-pr-state',
        worktree,
        call(connectedTaskPullRequestGetRoute, read),
        { pullRequest: { number: 12 } },
      ],
      [
        'pipelines:list-for-worktree',
        { projectId: WS },
        call(connectedPipelineListRoute, {
          ...project,
          limit: 10,
          noCache: false,
        }),
        { items: [expect.any(Object)] },
      ],
    ];
    for (const route of routes) await check(route);
    computer.projectType = 'single-repo';
    await check([
      'activity:file-diff',
      { ...worktree, filePath: 'src/a.ts', source: 'combined' },
      diff,
    ]);
    computer.projectType = 'multi-repo';
    expect(await diff()).toMatchObject({
      ok: false,
      error: { code: 'capability_missing' },
    });
    computer.projectType = 'single-repo';
    const pause = {
      ...task,
      idempotencyKey: 'pause-1',
      paused: true,
      hookKey: 'lint',
    };
    const more: Operation[] = [
      [
        snapshot,
        scopedWorkspace,
        call(connectedProjectGroupListRoute, project),
      ],
      [
        'home:list-branch-targets',
        { workspaceId: WS },
        call(connectedTaskCreateRefListRoute, { ...project, limit: 50 }),
      ],
      [
        'worktree:activity-entities',
        worktree,
        call(connectedTaskHookListRoute, read),
      ],
      [
        'plugin-catalog:list',
        { projectId: WS },
        call(connectedTaskChatPluginsListRoute, { ...chat, limit: 50 }),
      ],
      [
        'hook:change-pause',
        { ...worktree, kind: 'pause', hookKey: 'lint' },
        call(connectedTaskHookPauseSetRoute, pause),
      ],
    ];
    for (const route of more) await check(route);

    const localIds = Array.from({ length: 7 }, (_, i) => 'queued-' + (i + 1));
    const queuedIds = await mintRemoteEntityIds(context, remote, {
      entityKind: 'MESSAGE',
      parentNamespace: chatChildNamespace({ ...scope, localChatId: CHAT }),
      localIds,
    });
    const update = (
      id: string,
      action: 'edit' | 'cancel' | 'interrupt' | 'steer',
    ) =>
      connectedTaskChatQueueUpdateRoute.connected(
        {
          ...chat,
          queuedMessageId: queuedIds.get(id) ?? '',
          idempotencyKey: 'queue-' + id,
          action,
          ...(action === 'edit' ? { text: 'Sooner' } : {}),
        },
        context,
        remote,
      );
    computer.queue = localIds.slice(0, 4).map((id) => ({ id, text: 'Later' }));
    for (const [id, action, outcome] of [
      ['queued-1', 'edit', 'edited'],
      ['queued-2', 'cancel', 'cancelled'],
      ['queued-3', 'interrupt', 'interrupting'],
      ['queued-4', 'steer', 'steered'],
    ] as const)
      expect(await update(id, action)).toMatchObject({
        ok: true,
        output: { outcome },
      });
    for (const [id, behavior] of [
      ['queued-5', 'refuse-unread'],
      ['queued-6', 'refuse-gone'],
      ['queued-7', 'refuse-edit'],
    ] as const) {
      computer.queue = [{ id, text: 'Later' }];
      computer.queueBehavior = behavior;
      const edit = behavior === 'refuse-edit';
      const channel = edit ? 'chat:queue-edit' : 'chat:queue-force';
      const offset = computer.invoked.length;
      const error = edit
        ? {
            code: 'remote_edit_refused',
            kind: 'permission_denied',
            retry: 'never',
          }
        : {
            code: 'failed_precondition',
            message: expect.stringContaining(
              behavior === 'refuse-gone'
                ? 'no longer queued'
                : "couldn't be checked",
            ),
          };
      for (let attempt = 0; attempt < 2; attempt++)
        expect(await update(id, edit ? 'edit' : 'interrupt')).toMatchObject({
          ok: false,
          error,
        });
      if (edit)
        expect(
          computer.invoked.slice(offset).filter((c) => c === channel),
        ).toHaveLength(1);
    }
    computer.queueBehavior = 'apply';
    computer.queue = [];
    for (const [key, fields] of [
      [
        'rename',
        { title: 'Renamed', group: { name: 'Review' }, baseBranch: 'main' },
      ],
      ['ungroup', { group: null, hidden: false }],
    ] as const) {
      const updated = await connectedTaskUpdateRoute.connected(
        { ...task, idempotencyKey: key, ...fields },
        context,
        remote,
      );
      expect(updated.ok && updated.output.fields).toMatchObject(
        Object.fromEntries(
          Object.keys(fields).map((field) => [field, 'applied']),
        ),
      );
    }
    const skill = JSON.stringify(['user', 'review']);
    const pluginId = (
      await mintRemoteEntityIds(context, remote, {
        entityKind: 'SKILL',
        parentNamespace: JSON.stringify(['inventory', 'skill']),
        localIds: [skill],
      })
    ).get(skill);
    if (!pluginId) throw new Error('No plugin id.');
    const chatUpdated = await connectedTaskChatUpdateRoute.connected(
      {
        ...chat,
        idempotencyKey: 'chat-update-1',
        settings: {
          thinkingLevel: 'high',
          planMode: true,
          plugins: [pluginId],
        },
      },
      context,
      remote,
    );
    expect(chatUpdated.ok && chatUpdated.output.fields).toEqual({
      thinkingLevel: 'applied',
      planMode: 'applied',
      plugins: 'applied',
    });
    const changes = await subscribeDirectTaskChanges(remote, [CHAT]);
    expect(changes.ok).toBe(true);
    if (changes.ok) changes.changes.close();

    computer.profile = { firstPartyClient: 'slack' };
    await createSlackOrchestratorSession(computer).turnStatus({
      chatId: 'slack-thread-1-sender-a',
      userMessageId: 'slack-message-1',
    });
    expect(
      await createSlackOrchestratorSession(computer).scoreRelevance(
        'anyone know why #12544 is red?',
      ),
    ).toBe(70);
    computer.profile = { firstPartyClient: 'telegram' };
    await createChannelOrchestratorSession(
      computer,
      channelOrchestratorRoute('telegram'),
    ).turnStatus({
      chatId: 'telegram-chat-1-sender-a',
      userMessageId: 'telegram-message-1',
    });
    computer.profile = { firstPartyClient: 'webhook-workflow' };
    const workflowComputer = createWorkflowWebhookComputer(computer, 1_000);
    const webhookBindingId = '11111111-1111-4111-8111-111111111111';
    const webhookRunId = '22222222-2222-4222-8222-222222222222';
    await Promise.allSettled([
      workflowComputer.catalog(),
      workflowComputer.publish({
        schemaVersion: 1,
        bindingId: webhookBindingId,
        publicationKey: '33333333-3333-4333-8333-333333333333',
        definitionRevision: 'abcdef0123456789abcdef0123456789',
        config: {
          name: 'Investigate incidents',
          workflow: { source: 'user', pipelineId: 'investigate-incident' },
          destination: { kind: 'global' },
          inputs: { exposed: ['incidentUrl'], fixed: {} },
          outputs: {},
          queue: { busy: 'queue', offline: 'refuse', deadlineMs: 3_600_000 },
        },
        retainedFixed: [],
      }),
      workflowComputer.disable(webhookBindingId),
      workflowComputer.health([webhookBindingId]),
      workflowComputer.start({
        schemaVersion: 1,
        bindingId: webhookBindingId,
        revision: 'abcdef0123456789abcdef0123456789',
        runId: webhookRunId,
        inputs: { incidentUrl: 'https://monitoring.example/incidents/1' },
        bindingName: 'Investigate incidents',
      }),
      workflowComputer.status({ bindingId: webhookBindingId, runId }),
    ]);
    computer.profile = { firstPartyClient: 'bot-triggers' };
    await Promise.allSettled([
      createBotTriggerConnector({
        loadUser: () => Promise.resolve(USER),
        pool: () => ({
          checkout: () =>
            Promise.resolve({
              ok: true,
              transport: computer,
              release: () => undefined,
              onClosed: () => () => undefined,
            }),
        }),
      }).deliver({ userId: USER.id, relayDeviceId: 'device-1' }, [
        {
          source: 'linear',
          kind: 'labelled',
          dedupeKey: 'linear:labelled:issue-1:2026-12-15T12:00:00.000Z',
          itemKey: 'linear:issue:issue-1',
          occurredAt: '2026-12-15T12:00:00.000Z',
          title: 'ENG-1 Fix the header',
          url: 'https://linear.app/acme/issue/ENG-1/fix-the-header',
          body: '',
          labels: ['bot:design-review'],
        },
      ]),
    ]);
    computer.profile = {};

    await session.host.archiveWorktree(
      { projectId: WS, worktreeId: WT },
      { kind: 'single-repo' },
    );
    await session.host.archiveWorktree(
      { projectId: WS, worktreeId: 'wt-multi' },
      { kind: 'multi-repo', expectedCreatedAt: '2026-11-21T09:30:15.123Z' },
    );
    await session.host.archiveWorkEntry({ projectId: COWORK, entryId: ENTRY });

    expect(computer.violations).toEqual([]);
    const used = new Set([...computer.invoked, ...computer.listened]);
    for (const channel of HOSTED_CONTROLLER_CHANNELS) {
      if (channel === HOSTED_IDENTITY_CHANNEL) continue;
      expect([channel, used.has(channel)]).toEqual([channel, true]);
    }
  });

  it('leaves a refused file out of a task diff and keeps the rest', async () => {
    const { computer, context: toolCtx, remote: toolRemote } = directSetup();
    const ids = await directIds(toolCtx, toolRemote);
    const read = (): ReturnType<typeof connectedTaskDiffGetRoute.connected> =>
      connectedTaskDiffGetRoute.connected(
        {
          host: toolRemote.hostCode,
          taskId: ids.taskId,
          diffSource: 'combined',
          noCache: false,
        },
        toolCtx,
        toolRemote,
      );
    for (const code of [
      'input.not_accepted',
      'input.remote_ignored_file_refused',
    ]) {
      computer.fileDiffThrows = {
        path: 'src/b.ts',
        error: Object.assign(new Error('This file is not shown remotely'), {
          code,
        }),
      };
      const refused = await read();
      expect({
        code,
        ok: refused.ok,
        files: refused.ok && refused.output.files.map((file) => file.path),
        keepsOther:
          refused.ok && refused.output.patch.includes('+++ b/src/a.ts'),
        dropsRefused: refused.ok && !refused.output.patch.includes('src/b.ts'),
        truncated: refused.ok && refused.output.patchTruncated,
      }).toEqual({
        code,
        ok: true,
        files: ['src/a.ts', 'src/b.ts'],
        keepsOther: true,
        dropsRefused: true,
        truncated: true,
      });
    }
    computer.fileDiffThrows = {
      path: 'src/b.ts',
      error: new Error('The diff failed.'),
    };
    expect((await read()).ok).toBe(false);
  });

  it('reads only the requested project in a scoped snapshot', async () => {
    const { computer, session } = directSetup();
    const reads = createDirectAgentReads(async () => ({
      ok: true as const,
      session,
    }));
    for (const localWorkspaceId of [WS, COWORK, 'missing']) {
      const offset = computer.calls.length;
      const read = await reads.getProject({ sessionId: 0, localWorkspaceId });
      expect(computer.calls.slice(offset)).toEqual([
        {
          channel: 'desktop:session-snapshot',
          args: [{ workspaceLocalId: localWorkspaceId }],
        },
      ]);
      expect(read).toMatchObject({
        ok: true,
        value: {
          project:
            localWorkspaceId === 'missing'
              ? null
              : {
                  localWorkspaceId,
                  kind:
                    localWorkspaceId === WS ? 'repository' : 'no_repository',
                  ownerOrganizationId: null,
                },
        },
      });
    }
    expect(computer.violations).toEqual([]);
  });

  it('pages task_list and keeps the cursor across a disconnect', async () => {
    const { computer, context, remote } = directSetup();
    const list = (cursor?: string) =>
      connectedTaskListRoute.connected(
        {
          host: 'abcd012345',
          limit: 1,
          noCache: false,
          ...(cursor ? { cursor } : {}),
        },
        context,
        remote,
      );
    const first = await list();
    if (!first.ok || !first.output.nextCursor) throw new Error('No next page');
    expect(first.output.items).toHaveLength(1);
    const cursor = first.output.nextCursor;
    const continuation = async () => {
      const before = computer.snapshotReads();
      const page = await list(cursor);
      expect(computer.snapshotReads() - before).toBe(1);
      return page;
    };
    const second = await continuation();
    expect(second.ok && second.output.items[0]?.taskId).not.toBe(
      first.output.items[0]?.taskId,
    );
    expect(second.ok && second.output.items).toHaveLength(1);
    computer.disconnectAt = 'desktop:session-snapshot';
    expect(await continuation()).toMatchObject({
      ok: false,
      error: { code: 'host_offline' },
    });
    const retried = await continuation();
    expect(retried.ok && retried.output.items).toEqual(
      second.ok ? second.output.items : null,
    );
    expect(computer.violations).toEqual([]);
  });

  it('takes only ordinary answers for task_chat_respond', async () => {
    const { computer, session } = directSetup();
    const remote = directRemote(session);
    const context = toolContext();
    const ids = await directIds(context, remote);
    computer.pendingQuestion = {
      requestId: 'question-1',
      answered: false,
      questions: [{ question: 'Which branch?', options: ['main', 'develop'] }],
    };
    const questionIds = await mintRemoteEntityIds(context, remote, {
      entityKind: 'QUESTION',
      parentNamespace: chatChildNamespace({
        kind: 'worktree',
        localWorkspaceId: WS,
        localWorktreeId: WT,
        localChatId: CHAT,
      }),
      localIds: ['question-1'],
    });
    const questionId = questionIds.get('question-1');
    if (questionId === undefined) throw new Error('No question id.');
    const respond = {
      host: remote.hostCode,
      taskId: ids.taskId,
      chatId: ids.chatId,
      questionId,
      idempotencyKey: 'respond-1',
      selectedOptionIndexes: [0],
      freeformText: null,
    };
    const prepare = connectedTaskChatRespondRoute.connectedPrepare;
    if (prepare === undefined) throw new Error('No respond preparation.');
    const ordinary = await prepare(respond, context, remote);
    expect(ordinary.ok).toBe(true);
    computer.pendingQuestion = {
      requestId: 'question-1',
      answered: false,
      questions: [{ question: 'Token?', options: [], secret: true }],
    };
    const secret = await prepare(respond, context, remote);
    expect(!secret.ok && secret.error.code).toBe('host_unsupported');
    expect(computer.violations).toEqual([]);
  });

  describe('archive on a connected computer (CAN-7446)', () => {
    const CREATED_AT = '2026-11-21T09:30:15.123+00:00';
    const HOST_PATH = '/Users/someone/private/repo';

    async function archiveSetup(configure?: (computer: FakeComputer) => void) {
      const computer = new FakeComputer();
      computer.turnActive = false;
      configure?.(computer);
      const { session } = hostedSession(computer);
      const remote = directRemote(session);
      const context = toolContext();
      const ids = await directIds(context, remote);
      const callsOn = (channel: string) =>
        computer.calls.filter((call) => call.channel === channel);
      const task = (idempotencyKey: string, taskId = ids.taskId) => ({
        host: remote.hostCode,
        taskId,
        idempotencyKey,
      });
      const archive = (key: string, taskId?: string) =>
        connectedTaskDeleteRoute.connected(
          { ...task(key, taskId), archive: true },
          context,
          remote,
        );
      const chat = (
        key: string,
        { taskId, chatId }: Pick<typeof ids, 'taskId' | 'chatId'> = ids,
      ) =>
        connectedTaskChatArchiveRoute.connected(
          { ...task(key, taskId), chatId },
          context,
          remote,
        );
      return { computer, remote, context, ids, callsOn, task, archive, chat };
    }

    async function workEntryTaskId(
      context: ServerAuthorizedToolContext,
      remote: ResolvedRemote,
    ): Promise<string> {
      const tasks = await mintRemoteEntityIds(context, remote, {
        entityKind: 'WORK_ENTRY',
        parentNamespace: workspaceTaskNamespace(COWORK),
        localIds: [ENTRY],
      });
      const taskId = tasks.get(ENTRY);
      if (taskId === undefined) throw new Error('No task id was minted.');
      return taskId;
    }

    const savedProgress = () => JSON.stringify([...mockState.progress]);

    const { worktreeArchive, workspaceArchiveWorktree, workEntriesDelete } =
      HOSTED_ARCHIVE_CHANNELS;
    it.each(['single-repo', 'multi-repo', 'work entry'] as const)(
      'archives a %s task locked on its own channel and replays the receipt',
      async (kind) => {
        const { computer, remote, context, ids, task, archive } =
          await archiveSetup((fake) => {
            if (kind !== 'work entry') fake.projectType = kind;
            if (kind === 'single-repo') fake.worktreeCreatedAt = CREATED_AT;
          });
        const taskId =
          kind === 'work entry'
            ? await workEntryTaskId(context, remote)
            : ids.taskId;
        const omitted = hostTaskDeleteInputSchema.parse(task('delete', taskId));
        if (kind === 'single-repo')
          expect(
            await connectedTaskDeleteRoute.connectedPrepare?.(
              { ...omitted, archive: true },
              context,
              remote,
            ),
          ).toMatchObject({ ok: true });
        const first = await connectedTaskDeleteRoute.connected(
          omitted,
          context,
          remote,
        );
        expect(first).toMatchObject({
          ok: true,
          output: {
            taskId,
            lifecycle: 'archived',
            receipt: { operation: 'task_delete', status: 'completed' },
          },
        });
        expect(JSON.stringify(first)).not.toContain(HOST_PATH);
        const lock = { lockAfterArchive: true };
        const keep = { ...lock, worktreeId: WT, deleteBranch: false };
        const targets = {
          'single-repo': {
            channel: worktreeArchive,
            args: [{ ...keep, projectId: WS, expectedCreatedAt: CREATED_AT }],
          },
          'multi-repo': {
            channel: workspaceArchiveWorktree,
            args: [{ ...keep, workspaceId: WS }],
          },
          'work entry': {
            channel: workEntriesDelete,
            args: [{ ...lock, projectId: COWORK, entryId: ENTRY }],
          },
        };
        const channels = new Set<string>(
          Object.values(HOSTED_ARCHIVE_CHANNELS),
        );
        const archives = () =>
          computer.calls.filter((c) => channels.has(c.channel));
        expect(archives()).toEqual([targets[kind]]);
        expect(await archive('delete', taskId)).toEqual(first);
        expect(archives()).toEqual([targets[kind]]);
        expect(computer.violations).toEqual([]);
      },
    );

    it('refuses a delete before anything runs, and work in progress before the archive', async () => {
      const { computer, remote, context, task, archive, callsOn } =
        await archiveSetup();
      const input = { ...task('delete-hard'), archive: false };
      const sent = computer.invoked.length;
      const refusal = { ok: false, error: { code: 'host_unsupported' } };
      expect(
        await connectedTaskDeleteRoute.connectedPrepare?.(
          input,
          context,
          remote,
        ),
      ).toMatchObject(refusal);
      expect(
        await connectedTaskDeleteRoute.connected(input, context, remote),
      ).toMatchObject(refusal);
      expect(computer.invoked).toHaveLength(sent);
      expect(mockState.progress.has('delete-hard')).toBe(false);
      computer.turnActive = true;
      expect(await archive('busy')).toMatchObject({
        ok: false,
        error: { code: 'failed_precondition' },
      });
      expect(callsOn(worktreeArchive)).toEqual([]);
      expect(computer.violations).toEqual([]);
    });

    it('settles a thrown archive from a live re-read, never echoing the computer', async () => {
      for (const applied of [true, false]) {
        const { archive } = await archiveSetup((fake) => {
          fake.archiveThrows = new Error(HOST_PATH + ' failed');
          fake.archiveApplies = applied;
        });
        const result = await archive('thrown-' + applied);
        expect(result).toMatchObject(
          applied
            ? { ok: true, output: { lifecycle: 'archived' } }
            : { ok: false, error: { code: 'failed_precondition' } },
        );
        expect(JSON.stringify(result)).not.toContain(HOST_PATH);
        expect(savedProgress()).not.toContain(HOST_PATH);
      }
    });

    it('reports an archive whose re-read fails as unknown, and a same-key retry resolves it without resending', async () => {
      const { archive, callsOn } = await archiveSetup((fake) => {
        fake.archiveThrows = new Error('The archive failed.');
        fake.archiveApplies = true;
        fake.snapshotFailsAfterArchive = true;
      });
      expect(await archive('unknown')).toMatchObject({
        ok: false,
        error: { code: 'host_outcome_unknown', receiptId: expect.any(String) },
      });
      expect(await archive('unknown')).toMatchObject({
        ok: true,
        output: { lifecycle: 'archived' },
      });
      expect(callsOn(worktreeArchive)).toHaveLength(1);
    });

    it('reads an older computer as one that needs an update, for both tools', async () => {
      const task = await archiveSetup();
      task.computer.unavailableAt = worktreeArchive;
      const old = { ok: false, error: { code: 'host_unsupported' } };
      expect(await task.archive('old')).toMatchObject(old);
      const chat = await archiveSetup();
      chat.computer.unavailableAt = HOSTED_CHAT_COMMAND_CHANNEL;
      expect(await chat.chat('old-chat')).toMatchObject(old);
    });

    it('archives one chat with only its tab, and refuses a busy chat and a Work Entry main chat', async () => {
      const { computer, ids, chat, callsOn } = await archiveSetup();
      const archived = await chat('archive');
      expect(archived).toMatchObject({
        ok: true,
        output: {
          chatId: ids.chatId,
          lifecycle: 'archived',
          receipt: { operation: 'task_chat_archive', status: 'completed' },
        },
      });
      const channel = HOSTED_CHAT_COMMAND_CHANNEL;
      expect(callsOn(channel)).toHaveLength(1);
      expect(await chat('archive')).toEqual(archived);
      expect(
        callsOn(channel).map(({ args }) =>
          isRecord(args[0]) ? args[0].command : null,
        ),
      ).toEqual([{ type: 'chat.archive_tab', tabId: CHAT }]);
      const busy = await archiveSetup();
      busy.computer.turnActive = true;
      const refusal = { ok: false, error: { code: 'failed_precondition' } };
      expect(await busy.chat('busy')).toMatchObject(refusal);
      expect(busy.callsOn(channel)).toEqual([]);
      const rejected = await archiveSetup();
      rejected.computer.chatOutcome = 'rejected';
      expect(await rejected.chat('rejected')).toMatchObject(refusal);

      const owner = await archiveSetup();
      const taskId = await workEntryTaskId(owner.context, owner.remote);
      const chats = await mintRemoteEntityIds(owner.context, owner.remote, {
        entityKind: 'TASK',
        parentNamespace: chatParentNamespace({
          kind: 'standalone',
          localWorkspaceId: COWORK,
          localWorktreeId: null,
        }),
        localIds: [STANDALONE],
      });
      const chatId = chats.get(STANDALONE);
      if (chatId === undefined) throw new Error('No chat id was minted.');
      expect(await owner.chat('main', { taskId, chatId })).toMatchObject({
        ok: false,
        error: {
          code: 'invalid_argument',
          message: expect.stringContaining('task_delete'),
        },
      });
      expect(owner.callsOn(channel)).toEqual([]);
      for (const fake of [
        computer,
        busy.computer,
        rejected.computer,
        owner.computer,
      ])
        expect(fake.violations).toEqual([]);
    });
  });

  it('refuses an argument outside the hosted policy locally, before the wire', async () => {
    const { computer, session } = directSetup();
    await expect(
      session.chat.sendMessage(
        { commandId: 'c', projectId: WS, worktreeId: WT },
        { chatId: CHAT, userMessageId: 'm', text: 'x'.repeat(200_001) },
      ),
    ).rejects.toBeInstanceOf(HostedChannelRefusedError);
    expect(computer.invoked).toEqual([]);
  });

  it('never sends a call that names a Bot project, such as the Orchestrator (CAN-7604)', async () => {
    const { computer, session } = directSetup();
    for (const projectId of [
      'app-advisor',
      'bot--01hzzzzzzzzzzzzzzzzzzzzzzz',
    ]) {
      const target = { commandId: 'c', projectId, worktreeId: WT };
      await expect(
        session.chat.createTab(target, { chatId: CHAT }),
      ).rejects.toBeInstanceOf(HostedChannelRefusedError);
      await expect(
        session.chat.sendMessage(target, {
          chatId: CHAT,
          userMessageId: 'm',
          text: 'Hi',
        }),
      ).rejects.toBeInstanceOf(HostedChannelRefusedError);
      await expect(
        session.host.createWorkEntry(projectId),
      ).rejects.toBeInstanceOf(HostedChannelRefusedError);
      await expect(
        session.client.query('chat.history', {
          scope: 'worktree',
          workspaceLocalId: projectId,
          worktreeLocalId: WT,
          chatId: CHAT,
          before: null,
        }),
      ).rejects.toThrow();
    }
    expect(computer.invoked).toEqual([]);
  });
});

describe('Slack Orchestrator session (CAN-7604)', () => {
  const thread = {
    chatId: 'slack-thread-1-sender-a',
    userMessageId: 'slack-message-1',
  };
  const text = (
    id: string,
    role: string,
    value: string,
    timestamp: number,
  ) => ({ id, role, timestamp, blocks: [{ type: 'text', text: value }] });

  function slackComputer(): FakeComputer {
    const computer = new FakeComputer();
    computer.profile = { firstPartyClient: 'slack' };
    computer.slackTranscript = [
      text('slack-message-0', 'user', 'What broke?', 1),
      text('assistant-0', 'assistant', 'Nothing broke.', 2),
      text('slack-message-1', 'user', 'What changed today?', 3),
      { id: 'timer-1', role: 'system', timestamp: 4, blocks: [] },
      text('assistant-1', 'assistant', 'Three pull requests merged.', 5),
    ];
    return computer;
  }

  it("sends one plain message to the Orchestrator and returns that turn's reply alone", async () => {
    const computer = slackComputer();
    computer.slackStatuses = [
      { state: 'running', worktreeId: 'slack-entry-1' },
    ];
    const session = createSlackOrchestratorSession(computer);
    expect(
      await session.send({
        commandId: 'command-1',
        ...thread,
        text: 'What changed today?',
      }),
    ).toMatchObject({ outcome: 'applied', worktreeId: 'slack-entry-1' });
    expect(computer.calls[0]).toEqual({
      channel: 'chat:command',
      args: [
        {
          schemaVersion: 1,
          commandId: 'command-1',
          projectId: 'app-advisor',
          worktreeId: 'slack-conversations',
          command: {
            type: 'chat.send_message',
            ...thread,
            text: 'What changed today?',
          },
        },
      ],
    });
    const sleeps: number[] = [];
    const result = await waitForOrchestratorReply(session, thread, {
      deadline: Date.now() + 60_000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(sleeps).toHaveLength(1);
    expect(result.state).toBe('completed');
    expect(result.state === 'completed' && result.worktreeId).toBe(
      'slack-entry-1',
    );
    expect(
      result.state === 'completed' && result.reply.map((m) => m.text),
    ).toEqual(['Three pull requests merged.']);
    expect(computer.violations).toEqual([]);
  });

  it('returns at once when the Orchestrator waits on the person, and never reads a running turn at its deadline', async () => {
    const computer = slackComputer();
    const session = createSlackOrchestratorSession(computer);
    computer.slackStatuses = [
      { state: 'waiting_on_user', worktreeId: 'slack-entry-1' },
    ];
    expect(
      await waitForOrchestratorReply(session, thread, {
        deadline: Date.now() + 60_000,
      }),
    ).toEqual({ state: 'waiting_on_user', worktreeId: 'slack-entry-1' });
    computer.slackStatuses = [
      { state: 'running', worktreeId: 'slack-entry-1' },
    ];
    expect(
      await waitForOrchestratorReply(session, thread, { deadline: 0 }),
    ).toEqual({ state: 'timed_out', last: 'running' });
    expect(computer.invoked).not.toContain('chat:get-transcript-page');
  });

  it('reports an unreadable reply instead of an empty one or a timeout', async () => {
    const computer = slackComputer();
    const session = createSlackOrchestratorSession(computer);
    const wait = { deadline: Date.now() + 60_000, sleep: async () => {} };
    computer.slackStatuses = [{ state: 'completed' }];
    expect(await waitForOrchestratorReply(session, thread, wait)).toEqual({
      state: 'unavailable',
      reason: 'no_entry',
    });
    computer.slackTranscript = [
      text('slack-message-0', 'user', 'What broke?', 1),
      text('assistant-0', 'assistant', 'Nothing broke.', 2),
    ];
    expect(await waitForOrchestratorReply(session, thread, wait)).toEqual({
      state: 'unavailable',
      reason: 'reply_not_found',
      worktreeId: 'slack-entry-1',
    });
  });

  it('holds a Slack session to its Orchestrator calls alone', () => {
    const slack = { firstPartyClient: 'slack' as const };
    const send = {
      schemaVersion: 1,
      commandId: 'c',
      projectId: 'app-advisor',
      worktreeId: 'slack-conversations',
      command: { type: 'chat.send_message', ...thread, text: 'Hi' },
    };
    expect(hostedInvocationAllowed('chat:command', [send], slack)).toBe(true);
    for (const [channel, arg] of [
      ['chat:command', { ...send, worktreeId: 'slack-entry-1' }],
      ['chat:command', { ...send, command: { ...send.command, model: 'm' } }],
      ['chat:command', { ...send, projectId: WS, worktreeId: WT }],
      ['work-entries:create', { projectId: 'app-advisor' }],
      ['desktop:session-snapshot', {}],
      [
        'chat:get-transcript-page',
        {
          projectId: 'app-advisor',
          worktreeId: 'slack-entry-1',
          chatId: CHAT,
          archivedContainerId: 'x',
        },
      ],
    ] as const) {
      expect(hostedInvocationAllowed(channel, [arg], slack)).toBe(false);
    }
    expect(hostedInvocationAllowed('chat:command', [send])).toBe(false);
    expect(
      hostedInvocationAllowed('app-advisor:slack-turn-status', [thread]),
    ).toBe(false);
    const check = { text: 'anyone know why #12544 is red?' };
    expect(
      hostedInvocationAllowed('app-advisor:slack-relevance', [check], slack),
    ).toBe(true);
    for (const arg of [
      { ...check, chatId: CHAT },
      { text: '' },
      { text: 'x'.repeat(4_001) },
    ]) {
      expect(
        hostedInvocationAllowed('app-advisor:slack-relevance', [arg], slack),
      ).toBe(false);
    }
    expect(
      hostedInvocationAllowed('app-advisor:slack-relevance', [check]),
    ).toBe(false);
    expect(
      hostedInvocationAllowed('app-advisor:slack-relevance', [check], {
        firstPartyClient: 'telegram',
      }),
    ).toBe(false);
  });

  it('never lets a Linear link session call anything, nor counts it a messaging channel (CAN-10227)', () => {
    expect(
      HOSTED_FIRST_PARTY_CLIENTS.filter(isHostedMessagingFirstPartyClient),
    ).toEqual(['slack', 'telegram', 'discord', 'webhook']);
    const linear = { firstPartyClient: 'linear' as const };
    const send = {
      schemaVersion: 1,
      commandId: 'c',
      projectId: 'app-advisor',
      worktreeId: 'webhook-conversations',
      command: { type: 'chat.send_message', ...thread, text: 'Hi' },
    };
    for (const [channel, arg] of [
      ['chat:command', send],
      ['chat:command', { ...send, worktreeId: 'linear-conversations' }],
      ['app-advisor:messaging-turn-status', thread],
      ['desktop:session-snapshot', {}],
    ] as const) {
      expect(hostedInvocationAllowed(channel, [arg], linear)).toBe(false);
    }
    for (const channel of HOSTED_DIRECT_CHANNELS) {
      expect(hostedInvocationAllowed(channel, [{}], linear)).toBe(false);
    }
  });

  it('holds a Bot trigger delivery session to one call of exactly the reviewed shape (CAN-10230)', () => {
    expect(isHostedMessagingFirstPartyClient('bot-triggers')).toBe(false);
    const profile = { firstPartyClient: 'bot-triggers' as const };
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
    const deliver = (request: unknown, ...more: unknown[]): boolean =>
      hostedInvocationAllowed(
        BOT_TRIGGERS_DELIVER_CHANNEL,
        [request, ...more],
        profile,
      );
    expect(deliver({ schemaVersion: 1, events: [event] })).toBe(true);
    const twenty = Array.from({ length: 20 }, (_, i) => ({
      ...event,
      dedupeKey: `k${i}`,
    }));
    expect(deliver({ schemaVersion: 1, events: twenty })).toBe(true);
    for (const refused of [
      { schemaVersion: 1, events: [] },
      { schemaVersion: 1, events: [...twenty, { ...event, dedupeKey: 'k20' }] },
      { schemaVersion: 1, events: [event, event] },
      { schemaVersion: 2, events: [event] },
      { schemaVersion: 1, events: [event], projectId: 'app-advisor' },
      { schemaVersion: 1, events: [{ ...event, botId: 'bot-1' }] },
      { schemaVersion: 1, events: [{ ...event, kind: 'ci_failed' }] },
      { schemaVersion: 1, events: [{ ...event, url: 'javascript:alert(1)' }] },
    ])
      expect(deliver(refused)).toBe(false);
    expect(deliver({ schemaVersion: 1, events: [event] }, {})).toBe(false);
    expect(
      hostedInvocationAllowed('chat:command', [{ schemaVersion: 1 }], profile),
    ).toBe(false);
    for (const channel of HOSTED_DIRECT_CHANNELS)
      expect(hostedInvocationAllowed(channel, [{}], profile)).toBe(false);
    const request = { schemaVersion: 1, events: [event] };
    expect(
      hostedInvocationAllowed(BOT_TRIGGERS_DELIVER_CHANNEL, [request]),
    ).toBe(false);
    for (const other of HOSTED_FIRST_PARTY_CLIENTS.filter(
      (client) => client !== 'bot-triggers',
    ))
      expect(
        hostedInvocationAllowed(BOT_TRIGGERS_DELIVER_CHANNEL, [request], {
          firstPartyClient: other,
        }),
      ).toBe(false);
  });

  it('pools Slack sessions apart from agents sessions, each opened with its own claim', async () => {
    const claims: Array<string | undefined> = [];
    const pool = createHostedSessionPool({
      opener: {
        createIdentity: async (_user, _device, firstPartyClient) => {
          claims.push(firstPartyClient);
          return {
            relayDeviceId: `ephemeral-${claims.length}`,
            connect: async () => ({
              transport: new FakeComputer(),
              expiresAt: Date.now() + 480_000,
              close: () => undefined,
              onClosed: () => () => undefined,
            }),
          };
        },
      },
      isPaired: async () => true,
      admission: async () => null,
      leases: memoryLeases(),
    });
    const deps = { loadUser: async () => USER, pool: () => pool };
    const agents = createDirectCallSession(
      {
        userId: 1,
        relayDeviceId: 'relay-device',
        online: true,
        origin: 'https://example.test',
      },
      deps,
    );
    expect((await agents.open()).ok).toBe(true);
    const input = { userId: 1, relayDeviceId: 'relay-device', online: true };
    const first = await openSlackOrchestratorSession(input, deps);
    const second = await openSlackOrchestratorSession(input, deps);
    expect(first.ok && second.ok).toBe(true);
    expect(claims).toEqual([undefined, 'slack']);
    expect(
      await openSlackOrchestratorSession({ ...input, online: false }, deps),
    ).toEqual({ ok: false, code: 'host_offline' });
    agents.release();
    if (first.ok) first.release();
    if (second.ok) second.release();
    pool.closeAll();
  });
});

async function waitSetup(computer: FakeComputer): Promise<{
  remote: ResolvedRemote;
  context: ServerAuthorizedToolContext;
  taskId: string;
  close: () => void;
}> {
  const { session, close } = hostedSession(computer);
  const remote = directRemote(session);
  const context = toolContext();
  const { taskId } = await directIds(context, remote);
  return { remote, context, taskId, close };
}

function waitInput(taskId: string, timeoutSeconds = 5) {
  return { host: '0123456789', taskId, until: 'idle' as const, timeoutSeconds };
}

describe('task_wait over a direct session', () => {
  it('returns at once for a task that already completed, then unsubscribes', async () => {
    const computer = new FakeComputer();
    computer.turnActive = false;
    const { remote, context, taskId } = await waitSetup(computer);
    const outcome = await runConnectedTaskWait(
      waitInput(taskId),
      context,
      remote,
    );
    expect(outcome).toMatchObject({
      ok: true,
      output: { changed: false, timedOut: false },
    });
    expect(outcome.ok && outcome.output.task.activity.status).toBe('idle');
    expect(computer.activeListeners()).toBe(0);
    expect(computer.violations).toEqual([]);
  });

  it('wakes for a completion that lands while the baseline is read', async () => {
    const computer = new FakeComputer();
    const { remote, context, taskId } = await waitSetup(computer);
    computer.afterSnapshot = () => {
      queueMicrotask(() => {
        computer.turnActive = false;
        computer.emit('desktop:session-snapshot-stale');
      });
    };
    const startedAt = Date.now();
    const outcome = await runConnectedTaskWait(
      waitInput(taskId),
      context,
      remote,
    );
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(outcome.ok && outcome.output.timedOut).toBe(false);
    expect(outcome.ok && outcome.output.task.activity.status).toBe('idle');
    expect(computer.activeListeners()).toBe(0);
  });

  it('re-reads on change signals but resolves only on the task finishing', async () => {
    const computer = new FakeComputer();
    const { remote, context, taskId } = await waitSetup(computer);
    const nextRead = () =>
      new Promise<string>((resolve) => {
        computer.afterSnapshot = () => setImmediate(() => resolve('read'));
      });
    const baseline = nextRead();
    const pending = runConnectedTaskWait(waitInput(taskId), context, remote);
    expect(await Promise.race([baseline, pending])).toBe('read');

    const activeRead = nextRead();
    computer.emit('desktop:session-snapshot-stale');
    expect(await Promise.race([activeRead, pending])).toBe('read');
    expect(computer.activeListeners()).toBeGreaterThan(0);

    computer.turnActive = false;
    computer.emit('desktop:session-snapshot-stale');
    expect(await pending).toMatchObject({
      ok: true,
      output: {
        changed: true,
        timedOut: false,
        task: { activity: { status: 'idle' } },
      },
    });
    expect(computer.activeListeners()).toBe(0);
    expect(computer.violations).toEqual([]);
  });

  it('times out at the deadline without polling the computer', async () => {
    const computer = new FakeComputer();
    const { remote, context, taskId } = await waitSetup(computer);
    const pending = runConnectedTaskWait(waitInput(taskId, 1), context, remote);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const readsWhileWaiting = computer.snapshotReads();
    const outcome = await pending;
    expect(outcome.ok && outcome.output.timedOut).toBe(true);
    expect(outcome.ok && outcome.output.task.activity.status).toBe('active');
    expect(computer.snapshotReads()).toBe(readsWhileWaiting);
    expect(computer.activeListeners()).toBe(0);
  });

  it('answers a wait shorter than one slow status read with the running state', async () => {
    const computer = new FakeComputer();
    const { remote, context, taskId } = await waitSetup(computer);
    computer.snapshotDelayMs = 1_100;
    const outcome = await runConnectedTaskWait(
      waitInput(taskId, 1),
      context,
      remote,
    );
    expect(outcome).toMatchObject({
      ok: true,
      output: {
        changed: false,
        timedOut: true,
        task: { activity: { status: 'active' } },
      },
    });
    expect(computer.activeListeners()).toBe(0);
  });

  it.each([
    ['ran', null, 'Fixed.'],
    [
      'never started',
      "Claude couldn't start, so your message wasn't sent.",
      "Claude couldn't start, so your message wasn't sent.",
    ],
  ])(
    'reads a no-repository turn that %s and failed as failed, in task_chat_wait as in task_chat_get',
    async (_how, unsentReason, finalMessageSummary) => {
      const computer = new FakeComputer();
      computer.unsentReason = unsentReason;
      const endedAt = new Date(5_000).toISOString();
      computer.standaloneTurnEnd = {
        userMessageId: 'user-1',
        outcome: 'failed',
        endedAt,
      };
      const { remote, context } = directSetup(computer);
      const tasks = await mintRemoteEntityIds(context, remote, {
        entityKind: 'WORK_ENTRY',
        parentNamespace: workspaceTaskNamespace(COWORK),
        localIds: [ENTRY],
      });
      const chats = await mintRemoteEntityIds(context, remote, {
        entityKind: 'TASK',
        parentNamespace: chatParentNamespace({
          kind: 'standalone',
          localWorkspaceId: COWORK,
          localWorktreeId: null,
        }),
        localIds: [STANDALONE],
      });
      const taskId = tasks.get(ENTRY);
      const chatId = chats.get(STANDALONE);
      if (taskId === undefined || chatId === undefined) {
        throw new Error('No task or chat id was minted.');
      }
      const expected = {
        status: 'failed',
        outcome: 'failed',
        startedAt: new Date(1).toISOString(),
        endedAt,
        finalMessageSummary,
      };
      const waited = await connectedTaskChatWaitRoute.connected(
        {
          host: '0123456789',
          taskId,
          chatId,
          until: 'idle',
          timeoutSeconds: 5,
        },
        context,
        remote,
      );
      expect(waited.ok && waited.output.timedOut).toBe(false);
      expect(waited.ok && waited.output.chat.lastTurn).toMatchObject(expected);
      const read = await connectedTaskChatGetRoute.connected(
        { host: '0123456789', taskId, chatId, noCache: false },
        context,
        remote,
      );
      expect(read.ok && read.output.chat.lastTurn).toMatchObject(expected);
      expect(read.ok && read.output.chat.lastTurn?.turnId).toBe(
        waited.ok && waited.output.chat.lastTurn?.turnId,
      );

      const reads = computer.calls.length;
      const withoutProject: ServerAuthorizedToolContext = {
        ...context,
        policy: {
          ...context.policy,
          projects: {
            ...context.policy.projects,
            mode: 'selected',
            targets: [],
          },
        },
      };
      const input = { host: '0123456789', taskId, chatId };
      for (const refused of [
        await connectedTaskChatGetRoute.connected(
          { ...input, noCache: false },
          withoutProject,
          remote,
        ),
        await connectedTaskChatWaitRoute.connected(
          { ...input, until: 'idle', timeoutSeconds: 1 },
          withoutProject,
          remote,
        ),
      ]) {
        expect(refused).toMatchObject({
          ok: false,
          error: { code: 'not_found' },
        });
        expect(JSON.stringify(refused)).not.toContain(finalMessageSummary);
      }
      expect(computer.calls).toHaveLength(reads);
      expect(computer.activeListeners()).toBe(0);
      expect(computer.violations).toEqual([]);
    },
  );

  it('ends on cancellation and on disconnect, always unsubscribing', async () => {
    const cancelled = new FakeComputer();
    const first = await waitSetup(cancelled);
    const controller = new AbortController();
    const waiting = runConnectedTaskWait(
      waitInput(first.taskId),
      first.context,
      first.remote,
      {
        now: () => Date.now(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        signal: controller.signal,
      },
    );
    setTimeout(() => controller.abort(), 100);
    const cancelledOutcome = await waiting;
    expect(!cancelledOutcome.ok && cancelledOutcome.error.code).toBe(
      'cancelled',
    );
    expect(cancelled.activeListeners()).toBe(0);

    const dropped = new FakeComputer();
    const second = await waitSetup(dropped);
    const following = runConnectedTaskWait(
      waitInput(second.taskId),
      second.context,
      second.remote,
    );
    setTimeout(second.close, 100);
    const droppedOutcome = await following;
    expect(!droppedOutcome.ok && droppedOutcome.error.code).toBe(
      'host_offline',
    );
    expect(dropped.activeListeners()).toBe(0);
  });
});

describe('direct write steps', () => {
  const stepInput = (operationKey: string) => ({
    toolName: 'task_send',
    operationKey,
    claimToken: 'claim',
    stepKey: 'send',
    type: 'portal.chat.send' as const,
    payload: {
      projectId: WS,
      worktreeId: WT,
      chatId: CHAT,
      userMessageId: 'message-1',
      text: 'Run the tests',
    },
  });

  it('records a step before sending it and returns the saved reply after', async () => {
    const { computer, remote, context } = directSetup();
    const first = await runDirectWriteStep(context, remote, stepInput('k1'));
    expect(first.kind).toBe('completed');
    const again = await runDirectWriteStep(context, remote, stepInput('k1'));
    expect(again).toEqual(first);
    expect(
      computer.invoked.filter((channel) => channel === 'chat:command'),
    ).toHaveLength(1);
  });

  it('resumes a step whose saved command type uses the other prefix, and still refuses a changed payload', async () => {
    const { computer, remote, context } = directSetup();
    const input = stepInput('prefix');
    const first = await runConnectedWriteCommandStep(context, remote, input);
    expect(first.kind).toBe('completed');

    expect(
      computer.invoked.filter((channel) => channel === 'chat:command'),
    ).toHaveLength(1);
    const progress = mockState.progress.get('prefix');
    if (!isRecord(progress)) throw new Error('No saved progress.');
    const envelopes = progress.connectedCommandEnvelopes;
    if (!isRecord(envelopes) || !isRecord(envelopes.steps)) {
      throw new Error('No saved connected command envelopes.');
    }
    const saved = envelopes.steps.send;
    if (!isRecord(saved) || typeof saved.type !== 'string') {
      throw new Error('No saved send envelope.');
    }

    const sortedJson = (value: unknown): string => {
      if (Array.isArray(value)) {
        return `[${value.map((entry) => sortedJson(entry)).join(',')}]`;
      }
      if (isRecord(value)) {
        return `{${Object.keys(value)
          .sort()
          .map((key) => `${JSON.stringify(key)}:${sortedJson(value[key])}`)
          .join(',')}}`;
      }
      return JSON.stringify(value);
    };
    const digest = (type: string) =>
      createHash('sha256')
        .update(sortedJson({ payload: input.payload, type }), 'utf8')
        .digest('hex');

    expect(saved.payloadSha256).toBe(digest(saved.type));
    const otherType = saved.type.startsWith('portal.')
      ? `remote_control.${saved.type.slice('portal.'.length)}`
      : `portal.${saved.type.slice('remote_control.'.length)}`;
    expect(otherType).not.toBe(saved.type);
    mockState.progress.set('prefix', {
      ...progress,
      connectedCommandEnvelopes: {
        ...envelopes,
        steps: {
          ...envelopes.steps,
          send: { ...saved, type: otherType, payloadSha256: digest(otherType) },
        },
      },
    });

    const again = await runConnectedWriteCommandStep(context, remote, input);
    expect(again).toEqual(first);

    await expect(
      runConnectedWriteCommandStep(context, remote, {
        ...input,
        payload: { ...input.payload, text: 'Run the linter' },
      }),
    ).rejects.toBeInstanceOf(ConnectedCommandEnvelopeConflictError);
    expect(
      computer.invoked.filter((channel) => channel === 'chat:command'),
    ).toHaveLength(1);
  });

  it('never replays a step with an unknown outcome, nor one Portal started', async () => {
    const { computer, remote, context } = directSetup();
    computer.disconnectNext = true;
    const dropped = await runDirectWriteStep(context, remote, stepInput('k2'));
    expect(dropped).toMatchObject({ kind: 'pending', delivered: true });
    const retried = await runDirectWriteStep(context, remote, stepInput('k2'));
    expect(retried).toMatchObject({ kind: 'pending', delivered: true });
    mockState.progress.set('k3', {
      version: 2,
      steps: {
        send: {
          attempt: 0,
          commandId: randomUUID(),
          delivered: true,
          sessionId: 3,
          status: 'submitted',
          type: 'portal.chat.send',
        },
      },
    });
    const portal = await runDirectWriteStep(context, remote, stepInput('k3'));
    expect(portal).toMatchObject({ kind: 'pending', sessionChanged: true });
    expect(
      computer.invoked.filter((channel) => channel === 'chat:command'),
    ).toHaveLength(1);
  });

  it('tells the caller a dropped stop is unknown and to read the task, not to retry the key', async () => {
    const { computer, remote, context } = directSetup();
    const ids = await directIds(context, remote);
    const turnIds = await mintRemoteEntityIds(context, remote, {
      entityKind: 'TURN',
      parentNamespace: chatChildNamespace({
        kind: 'worktree',
        localWorkspaceId: WS,
        localWorktreeId: WT,
        localChatId: CHAT,
      }),
      localIds: ['message-1'],
    });
    const turnId = turnIds.get('message-1');
    if (turnId === undefined) throw new Error('No turn id.');
    computer.disconnectAt = 'chat:cancel';
    const outcome = directOutcomeAdvice(
      remote,
      await connectedTaskChatCancelRoute.connected(
        {
          host: remote.hostCode,
          taskId: ids.taskId,
          chatId: ids.chatId,
          turnId,
          idempotencyKey: 'cancel-1',
        },
        context,
        remote,
      ),
    );
    expect(!outcome.ok && outcome.error).toMatchObject({
      code: 'host_outcome_unknown',
      message: DIRECT_OUTCOME_UNKNOWN_MESSAGE,
      retry: 'after_refresh',
    });
    expect(
      computer.invoked.filter((channel) => channel === 'chat:cancel'),
    ).toHaveLength(1);
  });

  it("keeps the computer's queued delivery on a send to a busy chat", async () => {
    const computer = new FakeComputer();
    computer.sendDelivery = 'queued';
    const { remote, context } = directSetup(computer);
    const sent = await runDirectWriteStep(context, remote, stepInput('k5'));
    expect(sent).toMatchObject({
      kind: 'completed',
      response: {
        outcome: 'applied',
        messageId: 'message-1',
        delivery: 'queued',
      },
    });
  });

  it('retries a definite refusal only when allowed, under a new command ID', async () => {
    const { computer, remote, context } = directSetup();
    computer.chatOutcome = 'rejected';
    const refused = await runDirectWriteStep(context, remote, stepInput('k4'));
    expect(refused).toMatchObject({ kind: 'failed', delivered: true });
    const kept = await runDirectWriteStep(context, remote, stepInput('k4'));
    expect(kept.commandId).toBe(refused.commandId);
    computer.chatOutcome = 'applied';
    const retried = await runDirectWriteStep(context, remote, {
      ...stepInput('k4'),
      retryFailedAttempts: true,
    });
    expect(retried.kind).toBe('completed');
    expect(retried.commandId).not.toBe(refused.commandId);
    expect(
      computer.invoked.filter((channel) => channel === 'chat:command'),
    ).toHaveLength(2);
  });

  const taskStep = (
    operationKey: string,
    type: RemoteControlCommandType,
    payload: Record<string, unknown>,
  ) => ({
    toolName: 'task_update',
    operationKey,
    claimToken: 'claim',
    stepKey: 'field',
    type,
    payload,
  });
  const callsTo = (computer: FakeComputer, channel: string) =>
    computer.invoked.filter((invoked) => invoked === channel).length;
  const worktree = { projectId: WS, worktreeId: WT };
  const address = { ...worktree, chatId: CHAT };
  function writeSetup() {
    const setup = directSetup();
    const send = (
      type: RemoteControlCommandType,
      payload: Record<string, unknown>,
    ) =>
      sendDirectWriteCommand(
        setup.session,
        taskStep('settings', type, payload),
        'command-9',
      );
    return { ...setup, send };
  }
  it('records a void step before sending it and replays its saved reply', async () => {
    const { computer, session, remote, context } = directSetup();
    const input = taskStep('void-1', 'portal.worktree.update', {
      workspaceId: WS,
      worktreeId: WT,
      label: 'Fix the build',
    });
    const first = await runDirectWriteStep(context, remote, input);
    expect(first).toMatchObject({ kind: 'completed', response: { ok: true } });
    expect(await runDirectWriteStep(context, remote, input)).toEqual(first);
    expect(callsTo(computer, 'worktree:set-label')).toBe(1);
    expect(computer.calls.at(-1)).toEqual({
      channel: 'worktree:set-label',
      args: [{ projectId: WS, worktreeId: WT, label: 'Fix the build' }],
    });
    for (const [payload, channel, args] of [
      [
        { workspaceId: WS, worktreeId: WT, label: null },
        'worktree:set-label',
        { projectId: WS, worktreeId: WT },
      ],
      [
        { workspaceId: WS, worktreeId: WT, hidden: true },
        'worktree:set-hidden',
        { projectId: WS, worktreeId: WT, hidden: true },
      ],
      [
        { workspaceId: WS, worktreeId: WT, trackedBaseBranch: 'main' },
        'worktree:set-tracked-base-branch',
        { workspaceId: WS, worktreeId: WT, baseBranch: 'main' },
      ],
    ] as const) {
      const sent = await sendDirectWriteCommand(
        session,
        taskStep('void-2', 'portal.worktree.update', payload),
        'command-1',
      );
      expect(sent).toEqual({ kind: 'applied', response: { ok: true } });
      expect(computer.calls.at(-1)).toEqual({ channel, args: [args] });
    }
    const title = await sendDirectWriteCommand(
      session,
      taskStep('void-3', 'portal.work_entry.update', {
        projectLocalId: COWORK,
        entryId: ENTRY,
        title: 'Notes',
      }),
      'command-2',
    );
    expect(title).toEqual({ kind: 'applied', response: { ok: true } });
    expect(computer.calls.at(-1)).toEqual({
      channel: 'work-entries:update',
      args: [{ projectId: COWORK, entryId: ENTRY, title: 'Notes' }],
    });
  });

  it('replays a saved group create on retry, never creating a second group', async () => {
    const { computer, session, remote, context } = directSetup();
    const input = {
      ...taskStep('group-1', 'portal.sidebar.item_groups.create', {
        scope: { workspaceLocalId: WS },
        itemId: WT,
        name: 'Release',
        color: 'categorical-2',
      }),
      stepKey: 'group',
    };
    const first = await runConnectedWriteCommandStep(context, remote, input);
    expect(first).toMatchObject({
      kind: 'completed',
      response: { ok: true, groupId: 'grp-1' },
    });
    const again = await runConnectedWriteCommandStep(context, remote, input);
    expect(again).toEqual(first);
    expect(callsTo(computer, 'sidebar-item-groups:create')).toBe(1);
    for (const groupId of ['grp-1', null]) {
      const moved = await sendDirectWriteCommand(
        session,
        taskStep('group-2', 'portal.sidebar.item_groups.move_item', {
          scope: { workspaceLocalId: WS },
          itemId: WT,
          groupId,
        }),
        'command-3',
      );
      expect(moved).toEqual({ kind: 'applied', response: { ok: true } });
      expect(computer.calls.at(-1)).toEqual({
        channel: 'sidebar-item-groups:move-item',
        args: [{ scope: { workspaceLocalId: WS }, itemId: WT, groupId }],
      });
    }
  });

  it('settles a malformed group create reply as unknown and never resends it', async () => {
    const computer = new FakeComputer();
    computer.createGroupReply = { id: 'not-a-group', name: 'Release' };
    const { remote, context } = directSetup(computer);
    const input = taskStep('group-3', 'portal.sidebar.item_groups.create', {
      scope: { workspaceLocalId: WS },
      itemId: WT,
      name: 'Release',
    });
    const first = await runDirectWriteStep(context, remote, input);
    expect(first).toMatchObject({ kind: 'pending', outcomeUnknown: true });
    const retried = await runDirectWriteStep(context, remote, {
      ...input,
      retryFailedAttempts: true,
    });
    expect(retried).toMatchObject({ kind: 'pending', outcomeUnknown: true });
    expect(callsTo(computer, 'sidebar-item-groups:create')).toBe(1);
  });

  it('settles hook pauses from the reply and an older computer as a definite refusal', async () => {
    const { computer, send } = writeSetup();
    const hook = { ...worktree, hookKey: 'lint' };
    const paused = await send('portal.hook.pause', hook);
    expect(paused).toEqual({
      kind: 'applied',
      response: { ok: true, pausedHookKeys: ['lint'] },
    });
    const resumed = await send('portal.hook.resume', {
      ...worktree,
      all: true,
    });
    expect(resumed).toMatchObject({ kind: 'applied' });
    expect(computer.calls.at(-1)).toEqual({
      channel: 'hook:change-pause',
      args: [{ projectId: WS, worktreeId: WT, kind: 'resume', all: true }],
    });
    computer.hookPauseReply = {
      ok: false,
      code: 'not_found',
      error: 'No such hook.',
    };
    expect(
      await send('portal.hook.pause', { ...worktree, hookKey: 'gone' }),
    ).toMatchObject({
      kind: 'refused',
      delivered: true,
      response: { ok: false, code: 'not_found' },
    });
    for (const [channel, type, payload] of [
      [
        'hook:change-pause',
        'portal.hook.pause',
        { projectId: WS, worktreeId: WT, hookKey: 'lint' },
      ],
      [
        'sidebar-item-groups:create',
        'portal.sidebar.item_groups.create',
        { scope: { workspaceLocalId: WS }, itemId: WT, name: 'Release' },
      ],
      [
        'chat:queue-cancel',
        'portal.chat.queue.cancel',
        { projectId: WS, worktreeId: WT, chatId: CHAT, entryId: 'q' },
      ],
    ] as const) {
      computer.unavailableAt = channel;
      const refused = await send(type, payload);
      expect([channel, refused]).toEqual([
        channel,
        { kind: 'refused', delivered: true, response: null },
      ]);
    }
  });

  it('refuses a saved Portal-era named assignment and any payload outside its step, before the wire', async () => {
    const { computer, send, context, remote } = writeSetup();
    for (const [type, payload] of [
      [
        'portal.sidebar.item_groups.assign_named',
        { scope: { workspaceLocalId: WS }, itemId: WT, name: 'Release' },
      ],
      [
        'portal.worktree.update',
        { workspaceId: WS, worktreeId: WT, label: 'L', hidden: true },
      ],
      [
        'portal.worktree.update',
        { workspaceId: WS, worktreeId: WT, label: 'L', extra: 1 },
      ],
      [
        'portal.worktree.update',
        {
          workspaceId: WS,
          worktreeId: WT,
          trackedRepoBaseBranches: { r: 'main' },
        },
      ],
      [
        'portal.sidebar.item_groups.create',
        { scope: { appAdvisor: true }, itemId: WT, name: 'Release' },
      ],
      [
        'portal.hook.pause',
        { projectId: WS, worktreeId: WT, hookKey: 'lint', all: true },
      ],
      [
        'portal.chat.queue.edit',
        {
          projectId: WS,
          worktreeId: WT,
          chatId: CHAT,
          entryId: 'q',
          text: 'Run it',
          attachmentPaths: [],
        },
      ],
      [
        'portal.chat.set_plugin_selections',
        {
          projectId: WS,
          worktreeId: WT,
          chatId: CHAT,
          selections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
          deferredToolsAllowed: true,
        },
      ],
      [
        'portal.chat.set_model',
        { projectId: WS, worktreeId: WT, chatId: CHAT, model: 'model-a' },
      ],
    ] as const) {
      const refused = await send(type, payload);
      expect([type, payload, refused]).toEqual([
        type,
        payload,
        { kind: 'refused', delivered: false, response: null },
      ]);
    }
    expect(computer.invoked).toEqual([]);
    const strict = taskStep('strict-replay', 'portal.worktree.update', {
      workspaceId: WS,
      worktreeId: WT,
      label: 'L',
      hidden: true,
    });
    const first = await runDirectWriteStep(context, remote, strict);
    expect(first).toMatchObject({ kind: 'failed', delivered: false });
    expect(await runDirectWriteStep(context, remote, strict)).toEqual(first);
    expect(computer.invoked).toEqual([]);
  });

  it('maps the chat settings steps onto the reviewed chat commands', async () => {
    const { computer, send } = writeSetup();
    const selections = {
      collectionIds: [],
      skillRefs: [{ sourceId: 'user', skillName: 'review' }],
      pluginRefs: [],
      mcpServerRefs: [],
    };
    const tabId = CHAT;
    const patch = (patch: unknown) => ({
      type: 'chat.patch_tab_settings',
      tabId,
      patch,
    });
    const model = { model: 'model-a', providerType: 'claude' };
    const cases: [
      RemoteControlCommandType,
      Record<string, unknown>,
      unknown,
    ][] = [
      [
        'portal.chat.set_model',
        { ...model, selectionMode: 'manual' },
        { type: 'chat.set_model', tabId, ...model },
      ],
      [
        'portal.chat.set_model',
        { selectionMode: 'auto' },
        patch({ modelSelectionMode: 'auto' }),
      ],
      [
        'portal.chat.set_thinking_level',
        { thinkingLevel: 'high' },
        patch({ modelConfig: { thinkingLevel: 'high' } }),
      ],
      [
        'portal.chat.set_fast_mode',
        { fastMode: true },
        patch({ modelConfig: { fastMode: true } }),
      ],
      [
        'portal.chat.set_plan_mode',
        { planMode: false },
        patch({ planMode: false }),
      ],
      [
        'portal.chat.set_plugin_selections',
        { selections },
        patch({ pluginSelections: selections }),
      ],
      [
        'portal.chat.queue.steer',
        { entryId: 'queued-1', entryRevision: 2 },
        {
          type: 'chat.steer_queued_message',
          chatId: CHAT,
          queuedMessageId: 'queued-1',
          queuedMessageRevision: 2,
        },
      ],
      [
        'portal.chat.create_tab',
        { pluginSelections: selections },
        { type: 'chat.create_tab', tabId, pluginSelections: selections },
      ],
    ];
    for (const [type, fields, command] of cases) {
      expect((await send(type, { ...address, ...fields })).kind).toBe(
        'applied',
      );
      expect(computer.calls.at(-1)).toEqual({
        channel: 'chat:command',
        args: [
          { schemaVersion: 1, commandId: 'command-9', ...worktree, command },
        ],
      });
    }
    expect(computer.violations).toEqual([]);
  });

  it('confirms each queue step from a live re-read and replays the first outcome', async () => {
    const completed = (entry: string) => ({
      kind: 'completed',
      response: { ok: true, entry },
    });
    const failed = (entry: string, extra = {}) => ({
      kind: 'failed',
      delivered: true,
      response: { ok: false, entry, ...extra },
    });
    const pending = { kind: 'pending', outcomeUnknown: true };
    const cancel = 'portal.chat.queue.cancel',
      edit = 'portal.chat.queue.edit',
      force = 'portal.chat.queue.force';
    const cases: [
      RemoteControlCommandType,
      FakeComputer['queueBehavior'],
      Record<string, unknown>,
      ('disconnect' | 'same' | 'standalone')?,
    ][] = [
      [cancel, 'apply', completed('gone')],
      [cancel, 'ignore', failed('queued')],
      [edit, 'apply', completed('edited')],
      [edit, 'ignore', completed('edited'), 'same'],
      [edit, 'ignore', failed('queued')],
      [edit, 'drain', failed('gone')],
      [force, 'apply', completed('gone')],
      [cancel, 'refuse', failed('queued')],
      [edit, 'refuse', failed('queued')],
      [force, 'refuse', failed('queued')],
      [
        edit,
        'refuse-edit',
        failed('queued', { refusal: 'remote_edit_refused' }),
      ],
      [force, 'refuse-gone', failed('gone')],
      [cancel, 'refuse-gone', failed('gone')],
      [force, 'fail', pending],
      [force, 'ignore', failed('queued')],
      [cancel, 'apply', pending, 'disconnect'],
      [force, 'refuse', failed('unknown'), 'disconnect'],
      [cancel, 'apply', completed('gone'), 'standalone'],
    ];
    for (const [index, [type, behavior, expected, mode]] of cases.entries()) {
      const { computer, remote, context } = directSetup();
      const entryId = 'queued-1';
      computer.queue = [{ id: entryId, text: 'Run it' }];
      computer.queueBehavior = behavior;
      if (mode === 'disconnect')
        computer.disconnectAt = 'desktop:session-snapshot';
      if (mode === 'standalone') computer.queueChat = 'standalone';
      const input = taskStep('queue-' + index, type, {
        ...(mode === 'standalone'
          ? { projectId: COWORK, worktreeId: ENTRY, chatId: STANDALONE }
          : address),
        entryId,
        ...(type === edit
          ? { text: mode === 'same' ? 'Run it' : 'Run the tests' }
          : {}),
      });
      const run = () => runDirectWriteStep(context, remote, input);
      const first = await run();
      expect(first).toMatchObject(expected);
      computer.queue = [];
      const writes = () =>
        computer.invoked.filter((channel) => channel.startsWith('chat:queue-'));
      const sent = writes();
      expect(sent).toEqual([
        type === cancel
          ? 'chat:queue-cancel'
          : type === edit
            ? 'chat:queue-edit'
            : 'chat:queue-force',
      ]);
      const beforeReplay = computer.invoked.length;
      expect(await run()).toEqual(first);
      expect(computer.invoked).toHaveLength(beforeReplay);
      expect(writes()).toEqual(sent);
    }
  });
});

const USER: HostedAdmissionUser = {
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

function memoryLeases(): HostedLeaseStore {
  return {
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
  };
}

describe('admission and routing', () => {
  it('refuses a reused pooled session after an entitlement downgrade', async () => {
    let refusal: 'entitlement_denied' | null = null;
    const computer = new FakeComputer();
    const pool = createHostedSessionPool({
      opener: {
        createIdentity: async () => ({
          relayDeviceId: 'ephemeral',
          connect: async () => ({
            transport: computer,
            expiresAt: Date.now() + 480_000,
            close: () => undefined,
            onClosed: () => () => undefined,
          }),
        }),
      },
      isPaired: async (userId, device) =>
        userId === 1 && device === 'relay-device',
      admission: async () => refusal,
      leases: memoryLeases(),
    });
    const call = () =>
      createDirectCallSession(
        {
          userId: 1,
          relayDeviceId: 'relay-device',
          online: true,
          origin: 'https://example.test',
        },
        { loadUser: async () => USER, pool: () => pool },
      );
    const first = call();
    expect((await first.open()).ok).toBe(true);
    first.release();
    refusal = 'entitlement_denied';
    const second = call();
    const refused = await second.open();
    second.release();
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.details).toEqual({ reason: 'entitlement_required' });
      expect(refused.error.message).not.toMatch(
        /entitlement_denied|lease|pool/,
      );
    }
    pool.closeAll();
  });

  it("refuses another account's computer as not paired and an offline one as offline", async () => {
    const pool = createHostedSessionPool({
      opener: {
        createIdentity: async () => {
          throw new Error('Never opened.');
        },
      },
      isPaired: async (userId) => userId === 1,
      admission: async () => null,
      leases: memoryLeases(),
    });
    const stranger = createDirectCallSession(
      {
        userId: 2,
        relayDeviceId: 'relay-device',
        online: true,
        origin: 'https://example.test',
      },
      { loadUser: async () => ({ ...USER, id: 2 }), pool: () => pool },
    );
    const foreign = await stranger.open();
    expect(!foreign.ok && foreign.error.details).toEqual({
      reason: 'pairing_required',
    });
    const offline = createDirectCallSession(
      {
        userId: 1,
        relayDeviceId: 'relay-device',
        online: false,
        origin: 'https://example.test',
      },
      { loadUser: async () => USER, pool: () => pool },
    );
    const away = await offline.open();
    expect(!away.ok && away.error.code).toBe('host_offline');
  });

  it('routes a paired computer directly and refuses every other with a typed error (CAN-5986)', () => {
    const paired = {
      relayDeviceId: 'relay-device',
      hostedPairedAt: new Date(0),
      hostedRemovalRequestedAt: null,
      hostedHostPublicKey: 'key',
    };
    const unpaired = {
      relayDeviceId: null,
      hostedPairedAt: null,
      hostedRemovalRequestedAt: null,
      hostedHostPublicKey: null,
    };
    const origin = 'https://example.test';
    expect(
      decideRemoteRoute({ link: paired, admission: null, origin }),
    ).toEqual({ kind: 'direct', relayDeviceId: 'relay-device' });
    const unpairedRoute = decideRemoteRoute({
      link: unpaired,
      admission: null,
      origin,
    });
    expect(
      unpairedRoute.kind === 'refused' && unpairedRoute.error.details,
    ).toEqual({ reason: 'pairing_required' });
    const removing = decideRemoteRoute({
      link: { ...paired, hostedRemovalRequestedAt: new Date(0) },
      admission: null,
      origin,
    });
    expect(removing.kind === 'refused' && removing.error.details).toEqual({
      reason: 'pairing_required',
    });
    const noRelay = decideRemoteRoute({
      link: paired,
      admission: 'device_relay_not_configured',
      origin,
    });
    expect(noRelay.kind === 'refused' && noRelay.error.code).toBe(
      'unavailable',
    );
    for (const admission of [
      'entitlement_denied',
      'entitlement_unavailable',
      'personal_account_required',
    ] as const) {
      expect(decideRemoteRoute({ link: paired, admission, origin }).kind).toBe(
        'refused',
      );
    }
  });
});

async function creation(key: string, computer = new FakeComputer()) {
  const setup = directSetup(computer);
  const { remote, context } = setup;
  const { projectId, taskId } = await directIds(context, remote);
  type Input = Parameters<typeof connectedTaskCreateRoute.connected>[0];
  const create = (fields: Partial<Input> = {}, target = remote) =>
    connectedTaskCreateRoute.connected(
      { host: remote.hostCode, projectId, idempotencyKey: key, ...fields },
      context,
      target,
    );
  const prompt = { chat: { prompt: 'Develop' } };
  const reconnect = (fields: Partial<Input> = prompt) =>
    connectedTaskCreateRoute.connected(
      { host: remote.hostCode, projectId, idempotencyKey: key, ...fields },
      toolContext(),
      directRemote(hostedSession(computer).session),
    );
  const sent = (channel: string) =>
    computer.invoked.filter((c) => c === channel).length;
  return { ...setup, taskId, create, reconnect, prompt, sent };
}
async function pendingCreate(key: string, base = false) {
  const computer = new FakeComputer();
  computer.setupPhase = 'git-pending';
  computer.createdReadiness = 'pending';
  const setup = await creation(key, computer);
  const fields = {
    ...setup.prompt,
    ...(base
      ? { from: { kind: 'base_branch' as const, target: 'develop' } }
      : {}),
  };
  const first = await setup.create(fields);
  return { ...setup, first, retry: () => setup.reconnect(fields) };
}
describe('direct task and chat creation', () => {
  it.each(['single-repo', 'multi-repo'] as const)(
    'creates a %s task and sends the first instruction with stable separate IDs',
    async (projectType) => {
      const computer = new FakeComputer();
      computer.projectType = projectType;
      computer.sendDelivery = 'accepted';
      const { create } = await creation('create-task', computer);
      const fields = {
        chat: {
          prompt: 'Research',
          settings: { model: 'model-a', planMode: true },
        },
      };
      const result = await create(fields);
      expect(result).toMatchObject({
        ok: true,
        output: {
          chatId: expect.any(String),
          taskId: expect.any(String),
          delivery: 'started',
        },
      });
      if (!result.ok) throw new Error(JSON.stringify(result.error));
      expect(result.output.chatId).not.toBe(result.output.taskId);
      const writes = () =>
        computer.invoked.filter((c) =>
          [
            'worktree:create',
            'workspace:create-worktree',
            'chat:command',
          ].includes(c),
        );
      const first = writes();
      expect(first).toHaveLength(3);
      expect(await create(fields)).toEqual(result);
      expect(await create({ chat: { prompt: 'Changed' } })).toMatchObject({
        ok: false,
        error: { code: 'idempotency_conflict' },
      });
      expect(writes()).toEqual(first);
      expect(computer.violations).toEqual([]);
    },
  );

  it('creates an empty task and creates a chat separately, with or without a prompt', async () => {
    const { computer, remote, context, taskId, create } =
      await creation('empty');
    expect(await create()).toMatchObject({
      ok: true,
      output: { chatId: null },
    });
    expect(computer.invoked).not.toContain('chat:command');
    for (const prompt of [undefined, 'Research this task']) {
      const result = await connectedTaskChatCreateRoute.connected(
        {
          host: remote.hostCode,
          taskId,
          idempotencyKey: `chat-${prompt}`,
          ...(prompt === undefined ? {} : { prompt }),
          settings: { model: 'model-a', planMode: true },
        },
        context,
        remote,
      );
      expect(result).toMatchObject({
        ok: true,
        output: { chatId: expect.any(String) },
      });
    }
    expect(computer.violations).toEqual([]);
  });

  it('refuses unsupported creation fields before writing', async () => {
    const { computer, create } = await creation('unsupported');
    for (const fields of [
      { title: 'Title' },
      { group: { name: 'Group' } },
      { from: { kind: 'branch' as const, target: 'main' } },
      { chat: { prompt: 'Run', settings: { speed: 'fast' as const } } },
    ]) {
      expect(await create(fields)).toMatchObject({
        ok: false,
        error: { code: 'capability_missing' },
      });
    }
    expect(computer.invoked).toEqual([]);
  });
});

describe('direct creation recovery and scope', () => {
  it.each([false, true])(
    'creates a Work Entry with prompt=%s using separately recorded entry and chat writes',
    async (withPrompt) => {
      const { remote, context, create, sent } = await creation('entry-create');
      const ids = await mintRemoteEntityIds(context, remote, {
        entityKind: 'PROJECT',
        parentNamespace: PROJECT_NAMESPACE,
        localIds: [COWORK],
      });
      const projectId = ids.get(COWORK);
      if (projectId === undefined) throw new Error('No project ID');
      const input = {
        projectId,
        ...(withPrompt
          ? {
              chat: {
                prompt: 'Research',
                settings: { model: 'model-a', planMode: true },
              },
            }
          : {}),
      };
      const result = await create(input);
      expect(result).toMatchObject({
        ok: true,
        output: {
          taskId: expect.any(String),
          chatId: withPrompt ? expect.any(String) : null,
        },
      });
      expect(sent('work-entries:create')).toBe(1);
      expect(sent('chat:command')).toBe(withPrompt ? 2 : 0);
      expect(await create(input)).toEqual(result);
      expect(sent('work-entries:create')).toBe(1);
      expect(sent('chat:command')).toBe(withPrompt ? 2 : 0);
    },
  );

  it.each(['complete', 'recovery-required'] as const)(
    'resumes pending checkout setup as %s without recreating it',
    async (state) => {
      const { computer, first, retry, sent } = await pendingCreate(
        'setup',
        true,
      );
      expect(first).toMatchObject({
        ok: false,
        error: {
          code: 'host_in_progress',
          details: { task_id: expect.any(String) },
        },
      });
      expect(sent('chat:command')).toBe(0);
      expect(
        computer.calls.find((call) => call.channel === 'worktree:create')
          ?.args[0],
      ).toMatchObject({ baseBranch: 'develop' });
      computer.createdReadiness = state;
      const result = await retry();
      expect(result).toMatchObject({
        ok: true,
        output: {
          setup: state === 'complete' ? 'ready' : 'failed',
          chatId: state === 'complete' ? expect.any(String) : null,
        },
      });
      if (result.ok && !first.ok)
        expect(result.output.taskId).toBe(first.error.details?.task_id);
      expect(sent('worktree:create')).toBe(1);
      expect(sent('chat:command')).toBe(state === 'complete' ? 2 : 0);
    },
  );

  it.each(['worktree:create', 'chat:command'])(
    'does not replay an uncertain %s after reconnect',
    async (channel) => {
      const { computer, create, prompt, reconnect, sent } =
        await creation('disconnect');
      computer.disconnectAt = channel;
      const first = await create(prompt);
      expect(first).toMatchObject({
        ok: false,
        error: { code: 'host_outcome_unknown' },
      });
      if (channel === 'chat:command')
        expect(!first.ok && first.error.details?.task_id).toEqual(
          expect.any(String),
        );
      const before = sent(channel);
      expect(await reconnect()).toMatchObject({
        ok: false,
        error: { code: 'host_outcome_unknown' },
      });
      expect(sent(channel)).toBe(before);
      expect(sent('worktree:create')).toBe(1);
    },
  );

  it('refuses another project and an offline host before writing', async () => {
    const { remote, create, sent } = await creation('offline');
    expect(
      await create({
        projectId: randomUUID(),
        idempotencyKey: 'wrong-project',
      }),
    ).toMatchObject({ ok: false, error: { code: 'not_found' } });
    const offline = {
      ...remote,
      connection: 'inactive' as const,
      direct: { ...remote.direct!, online: false },
    };
    expect(await create({}, offline)).toMatchObject({ ok: false });
    expect(sent('worktree:create')).toBe(0);
  });
});

it('returns both known IDs after a dropped initial send and never resends', async () => {
  const { computer, create, prompt, sent, reconnect } =
    await creation('send-lost');
  computer.disconnectCommand = 'chat.send_message';
  const lost = { ok: false, error: { code: 'host_outcome_unknown' } };
  expect(await create(prompt)).toMatchObject({
    ok: false,
    error: {
      ...lost.error,
      details: { task_id: expect.any(String), chat_id: expect.any(String) },
    },
  });
  expect(await reconnect()).toMatchObject(lost);
  expect(sent('chat:command')).toBe(2);
});

it('adds a chat to an existing Work Entry without creating another entry', async () => {
  const { computer, remote, context } = directSetup();
  const tasks = await mintRemoteEntityIds(context, remote, {
    entityKind: 'WORK_ENTRY',
    parentNamespace: workspaceTaskNamespace(COWORK),
    localIds: [ENTRY],
  });
  const taskId = tasks.get(ENTRY);
  if (taskId === undefined) throw new Error('No task ID');
  const result = await connectedTaskChatCreateRoute.connected(
    {
      host: remote.hostCode,
      taskId,
      idempotencyKey: 'entry-chat',
      prompt: 'Research',
      settings: { model: 'model-a', planMode: true },
    },
    context,
    remote,
  );
  expect(result).toMatchObject({
    ok: true,
    output: { taskId, chatId: expect.any(String) },
  });
  expect(computer.invoked).not.toContain('work-entries:create');
  expect(
    computer.calls
      .filter((call) => call.channel === 'chat:command')
      .map((call) => call.args[0]),
  ).toEqual([
    expect.objectContaining({
      projectId: COWORK,
      worktreeId: ENTRY,
      command: expect.objectContaining({
        type: 'chat.create_tab',
        planMode: true,
      }),
    }),
    expect.objectContaining({
      projectId: COWORK,
      worktreeId: ENTRY,
      command: expect.objectContaining({
        type: 'chat.send_message',
        text: 'Research',
        planMode: true,
      }),
    }),
  ]);
});

const ref = { projectId: 'p', worktreeId: 'w' };
function readiness(reply: unknown) {
  const transport: RemoteIpcTransport = {
    invoke: async () => reply,
    send: () => undefined,
    on: () => () => undefined,
  };
  return createHostedHostOperations(transport).worktreeSetup(ref);
}

describe('direct checkout readiness', () => {
  const listing = (worktrees: unknown[], stale?: true) => ({
    ...(stale === undefined ? {} : { stale }),
    items: [{ id: 'p', worktrees }],
  });
  const row = { uuid: 'w', displayName: 'otter' };

  it.each([
    ['a finished row with no setup phase', listing([row]), 'ready'],
    ['a ready phase', listing([{ ...row, setupPhase: 'git-ready' }]), 'ready'],
    [
      'a pending phase',
      listing([{ ...row, setupPhase: 'git-pending' }]),
      'pending',
    ],
    [
      'an unfinished creation record',
      listing([{ ...row, creation: { state: 'reserved' } }]),
      'pending',
    ],
    [
      'a reservation marked broken',
      listing([
        {
          ...row,
          setupPhase: 'git-pending',
          creation: { state: 'pending' },
          healthIssue: { status: 'broken', code: 'git-error' },
        },
      ]),
      'failed',
    ],
    [
      'a recovery-required creation',
      listing([{ ...row, creation: { state: 'recovery-required' } }]),
      'failed',
    ],
    ['a row missing from a stale read', listing([], true), 'pending'],
    ['a row missing from a fresh read', listing([]), 'missing'],
    [
      'a row whose name, not ID, matches',
      listing([{ uuid: 'other', displayName: 'w' }]),
      'missing',
    ],
    [
      "a row whose uuid differs from an older host's id",
      listing([{ uuid: 'other', id: 'w' }]),
      'missing',
    ],
    ['an older host row', listing([{ id: 'w' }]), 'ready'],
    [
      'an older host row with a pending phase',
      listing([{ id: 'w', setupPhase: 'git-pending' }]),
      'pending',
    ],
  ])('reads %s as %s', async (_name, reply, expected) => {
    expect(await readiness(reply)).toBe(expected);
  });

  it('refuses a malformed listing', async () => {
    await expect(readiness({ items: 'bad' })).rejects.toThrow();
  });
  it('returns an empty create with its pending setup', async () => {
    const computer = new FakeComputer();
    computer.setupPhase = 'git-pending';
    computer.createdReadiness = 'pending';
    const { create, sent } = await creation('empty-pending', computer);
    expect(await create()).toMatchObject({
      ok: true,
      output: { chatId: null, setup: 'pending' },
    });
    expect(sent('chat:command')).toBe(0);
  });

  it('keeps a failed readiness read retryable with its task ID', async () => {
    const { computer, retry, sent, first } = await pendingCreate('read-fail');
    const taskId = !first.ok ? first.error.details?.task_id : undefined;
    expect(taskId).toEqual(expect.any(String));
    computer.disconnectAt = 'projects:load';
    expect(await retry()).toMatchObject({
      ok: false,
      error: {
        code: 'host_in_progress',
        receiptId: expect.any(String),
        details: { task_id: taskId },
      },
    });
    computer.createdReadiness = 'complete';
    expect(await retry()).toMatchObject({
      ok: true,
      output: { taskId, chatId: expect.any(String) },
    });
    expect(sent('worktree:create')).toBe(1);
  });

  it('does not settle a worktree a fresh read no longer lists', async () => {
    const { computer, retry, sent } = await pendingCreate('missing');
    computer.createdRowListed = false;
    expect(await retry()).toMatchObject({
      ok: false,
      error: { code: 'failed_precondition' },
    });
    computer.createdRowListed = true;
    computer.createdReadiness = 'complete';
    expect(await retry()).toMatchObject({
      ok: true,
      output: { chatId: expect.any(String) },
    });
    expect(sent('chat:command')).toBe(2);
  });

  it("settles a pending create from an older host's id-keyed rows", async () => {
    const { computer, retry, sent } = await pendingCreate('legacy-rows');
    computer.legacyWorktreeRows = true;
    computer.createdReadiness = 'complete';
    expect(await retry()).toMatchObject({
      ok: true,
      output: { chatId: expect.any(String) },
    });
    expect(sent('chat:command')).toBe(2);
  });

  it('replays a stored result before any capability refusal', async () => {
    const { create } = await creation('stored');
    const stored = await create();
    if (!stored.ok) throw new Error(JSON.stringify(stored.error));
    mockSeededReplays.set('titled', mockClaims.get('stored')?.result);
    expect(
      await create({ idempotencyKey: 'titled', title: 'Created over Portal' }),
    ).toMatchObject({ ok: true, output: { taskId: stored.output.taskId } });
  });
});

describe('a projects:load reply with revisions (CAN-3798)', () => {
  const revisions = { collection: 4, workspaces: { p: 2 } };

  it.each([
    ['a finished row', [{ uuid: 'w', displayName: 'otter' }], 'ready'],
    [
      'a pending row',
      [{ uuid: 'w', displayName: 'otter', setupPhase: 'git-pending' }],
      'pending',
    ],
    ['a missing row', [], 'missing'],
  ])(
    'a pre-change controller reads %s the same with and without revisions',
    async (_label, worktrees, expected) => {
      const listing = { items: [{ id: 'p', worktrees }] };
      expect(await readiness(listing)).toBe(expected);
      expect(await readiness({ ...listing, revisions })).toBe(expected);
    },
  );
});
