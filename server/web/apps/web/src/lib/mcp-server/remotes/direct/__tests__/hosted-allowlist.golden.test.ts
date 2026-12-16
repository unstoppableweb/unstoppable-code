/**
 * Hosted MCP Remote Control over the direct protocol (CAN-5985): the hosted
 * allowlist is exactly what the direct tool paths reach, and those paths stay
 * inside it, wait without polling, never replay a write and refuse with typed
 * errors. A break lets agents reach a channel the computer's owner never
 * reviewed, miss a task completion, duplicate a task, or fall back to Portal.
 */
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
/** A stored result a same-key claim replays, whatever its arguments hash. */
const mockSeededReplays = new Map<string, unknown>();
const mockClaims = new Map<
  string,
  { argumentsHash: string; result?: unknown }
>();

// ---------------------------------------------------------------------------
// In-memory persistence: remote entity identities and write receipt progress.
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// A fake computer: answers allowlisted channels, records every channel used
// and treats anything else (or a forbidden chat command) as a violation.
// ---------------------------------------------------------------------------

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
  readonly invoked: string[] = [];
  readonly calls: Array<{ channel: string; args: unknown[] }> = [];
  setupPhase: 'git-pending' | 'git-ready' | undefined;
  createdReadiness: 'complete' | 'pending' | 'recovery-required' = 'complete';
  /** Whether `projects:load` still lists the worktree `worktree:create` made. */
  createdRowListed = true;
  /** Lists worktree rows as a host before protocol 29 does: `id`, its name. */
  legacyWorktreeRows = false;
  readonly listened: string[] = [];
  readonly violations: string[] = [];
  readonly snapshotArgs: unknown[] = [];
  readonly usageLimitsArgs: unknown[] = [];
  private readonly listeners = new Map<
    string,
    Set<(...args: unknown[]) => void>
  >();
  turnActive = true;
  projectType: 'single-repo' | 'multi-repo' = 'single-repo';
  chatOutcome = 'applied';
  /** What the computer reports for a send: started, or queued behind a turn. */
  sendDelivery: 'accepted' | 'queued' | undefined = undefined;
  usageReply: unknown = USAGE_LIMITS_SNAPSHOT;
  disconnectNext = false;
  disconnectCommand: string | undefined;
  /** Drops the connection on the next call to this channel. */
  disconnectAt: string | null = null;
  /** An agent question the chat is waiting on, as the snapshot projects it. */
  pendingQuestion: Record<string, unknown> | null = null;
  /** Runs after a snapshot reply is built, before it is delivered. */
  afterSnapshot: (() => void) | null = null;
  /**
   * How the standalone chat's latest turn ended. As on the desktop, only a
   * snapshot of that one chat reads it; listings never carry it.
   */
  standaloneTurnEnd: Record<string, unknown> | null = null;
  /** The chat's queued messages, as its summary projects them. */
  queue: Array<{ id: string; text: string }> = [];
  /**
   * What the queue channels do: apply the change, change nothing (they still
   * resolve, as on the desktop), or find the entry already sent.
   */
  queueBehavior:
    | 'apply'
    | 'ignore'
    | 'drain'
    | 'refuse'
    | 'refuse-unread'
    | 'refuse-gone'
    | 'refuse-edit'
    | 'fail' = 'apply';
  /** Which chat holds {@link queue}: the worktree chat or the Work Entry's. */
  queueChat: 'worktree' | 'standalone' = 'worktree';
  /** `hook:change-pause`'s reply; computed from the request when null. */
  hookPauseReply: unknown = null;
  /** `sidebar-item-groups:create`'s reply; a well-formed group when null. */
  createGroupReply: unknown = null;
  /** Refuses the next call to this channel as an older computer does. */
  unavailableAt: string | null = null;
  /** The repository workspace's sidebar groups; omitted from it when null. */
  groups: unknown[] | null = [];
  /** What the session's delegation says it is; a Slack session (CAN-7604). */
  profile: HostedInvocationProfile = {};
  /** The turn statuses a Slack session reads, in order; then completed. */
  slackStatuses: unknown[] = [];
  /** The Slack thread's transcript, oldest first. */
  slackTranscript: unknown[] = [];
  /** Worktrees, Work Entries and chats a hosted archive removed (CAN-7446). */
  archived = new Set<string>();
  /** The worktree's own `createdAt` in snapshots; left out when undefined. */
  worktreeCreatedAt: string | undefined = undefined;
  /** The next archive call rejects with this error, after archiving when `archiveApplies`. */
  archiveThrows: Error | null = null;
  /** Rejects `activity:file-diff` for this path with this error (CAN-8720). */
  fileDiffThrows: { path: string; error: Error } | null = null;
  archiveApplies = false;
  /** The next session snapshot fails. */
  snapshotFailsNext = false;
  /** The snapshot right after a thrown archive fails. */
  snapshotFailsAfterArchive = false;

  invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    this.invoked.push(channel);
    if (channel === HOSTED_IPC_CHANNELS.providerUsageLimitsGet) {
      this.usageLimitsArgs.push(args[0]);
    }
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
    this.snapshotArgs.push(arg);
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
            {
              id: 'assistant-1',
              role: 'assistant',
              timestamp: 2,
              blocks: [{ type: 'text', text: 'Fixed.' }],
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
        // The computer refuses an entry that's gone, such as a Run now
        // whose send was refused after the row left the queue (CAN-8532).
        if (this.queueBehavior === 'refuse-gone') {
          this.queue = this.queue.filter(
            (entry) => entry.id !== request.entryId,
          );
          throw Object.assign(
            new Error('The queued message changed. Refresh and try again.'),
            { code: 'external.state_changed' },
          );
        }
        // The computer refuses another computer's edit that would run with
        // its own trust (CAN-8585), however often it is sent.
        if (this.queueBehavior === 'refuse-edit')
          throw Object.assign(
            new Error("This message can't be edited from another computer."),
            { code: 'input.remote_edit_refused' },
          );
        // The computer refuses an entry that changed (CAN-8532), and with
        // `refuse-unread` the queue re-read after it is lost.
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
          // The row left the queue, then its send failed.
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
        // Warnings can carry host paths; the web drops them.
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
          // The computer names the Slack conversations entry it used.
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

/** The opaque project, worktree and task IDs an agent would hold. */
async function directIds(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<{ projectId: string; taskId: string; chatId: string }> {
  const projects = await mintRemoteEntityIds(context, remote, {
    entityKind: 'PROJECT',
    parentNamespace: PROJECT_NAMESPACE,
    localIds: [WS],
  });
  // A task is its worktree; its chats are `TASK` identities under it.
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

// ---------------------------------------------------------------------------
// Static: the allowlist is derived, reviewed and minimal.
// ---------------------------------------------------------------------------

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
    // Within the portable adapter's reach, except the reviewed direct
    // channels and the identity read the hosted tools call themselves.
    const reach = new Set<string>(deriveRemoteIpcChannels());
    const outsideAdapter = new Set<string>([
      HOSTED_IDENTITY_CHANNEL,
      ...HOSTED_DIRECT_CHANNELS,
    ]);
    for (const channel of HOSTED_CONTROLLER_CHANNELS) {
      if (outsideAdapter.has(channel)) continue;
      expect([channel, reach.has(channel)]).toEqual([channel, true]);
    }
    // A match needs an explicit, reviewed exemption; the patterns are never
    // loosened: interrupting with a queued message (CAN-7445) and the locked
    // archives that keep the branch (CAN-7446).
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

  it('admits only the reviewed chat commands and fields on the generic chat dispatch', () => {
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
    expect(hostedInvocationAllowed('chat:command', [envelope(send)])).toBe(
      true,
    );
    // Archiving one chat names only its tab (CAN-7446).
    expect(
      hostedInvocationAllowed('chat:command', [
        envelope({ type: 'chat.archive_tab', tabId: CHAT }),
      ]),
    ).toBe(true);
    expect(
      hostedInvocationAllowed('chat:command', [
        envelope({ type: 'chat.create_tab', tabId: CHAT, model: 'model-a' }),
      ]),
    ).toBe(true);
    const answer = {
      type: 'chat.answer_question',
      chatId: CHAT,
      questionId: 'question-1',
      answers: [
        { question: 'Which branch?', selectedOptions: ['main'] },
        { question: 'Anything else?', selectedOptions: [], freeformText: 'No' },
      ],
    };
    expect(hostedInvocationAllowed('chat:command', [envelope(answer)])).toBe(
      true,
    );
    // CAN-7445: plugins on a new chat, the model, the reviewed settings and
    // steering a queued message.
    const selections = {
      collectionIds: ['collection-1'],
      skillRefs: [{ sourceId: 'user', skillName: 'review' }],
      pluginRefs: [{ marketplaceId: 'market', pluginName: 'lint' }],
      mcpServerRefs: [{ serverId: 'server', configId: 'config' }],
    };
    const patch = (value: Record<string, unknown>) =>
      envelope({ type: 'chat.patch_tab_settings', tabId: CHAT, patch: value });
    for (const accepted of [
      envelope({
        type: 'chat.create_tab',
        tabId: CHAT,
        pluginSelections: selections,
      }),
      envelope({
        type: 'chat.set_model',
        tabId: CHAT,
        model: 'model-a',
        providerType: 'claude',
      }),
      envelope({
        type: 'chat.set_model',
        tabId: CHAT,
        model: 'model-a',
        providerType: 'codex',
        executionHarness: 'codex',
      }),
      patch({ modelSelectionMode: 'auto' }),
      patch({ modelConfig: { thinkingLevel: 'high' } }),
      patch({ modelConfig: { fastMode: true } }),
      patch({ planMode: false }),
      patch({
        pluginSelections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
      }),
      patch({ planMode: true, modelConfig: { thinkingLevel: 'low' } }),
      envelope({
        type: 'chat.steer_queued_message',
        chatId: CHAT,
        queuedMessageId: 'queued-1',
      }),
      envelope({
        type: 'chat.steer_queued_message',
        chatId: CHAT,
        queuedMessageId: 'queued-1',
        queuedMessageRevision: 0,
      }),
    ]) {
      expect([
        accepted,
        hostedInvocationAllowed('chat:command', [accepted]),
      ]).toEqual([accepted, true]);
    }
    for (const refused of [
      // Every other command type, not only the named ones, is refused.
      envelope({ type: 'chat.mark_read', chatId: CHAT }),
      envelope({ type: 'chat.reorder_tabs', tabIds: [CHAT] }),
      envelope({
        type: 'chat.set_model',
        tabId: CHAT,
        model: 'model-a',
      }),
      envelope({
        type: 'chat.set_model',
        tabId: CHAT,
        model: 'model-a',
        providerType: 'claude',
        settings: { thinkingLevel: 'high' },
      }),
      envelope({
        type: 'chat.steer_queued_message',
        chatId: CHAT,
        queuedMessageId: 'queued-1',
        queuedMessageRevision: -1,
      }),
      envelope({ type: 'chat.answer_question', chatId: CHAT }),
      // Approvals and other non-question answers, however they are shaped.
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
      envelope({ type: 'chat.archive_tab', tabId: CHAT, keepSession: true }),
      envelope({ type: 'chat.archive_tab', tabId: CHAT, unread: true }),
      envelope({ type: 'chat.archive_tab', tabId: CHAT, extra: 1 }),
      envelope({ type: 'chat.archive_tab', tabId: '' }),
      envelope({ type: 'chat.close_tab', tabId: CHAT }),
      envelope({ type: 'chat.set_approval_mode', chatId: CHAT }),
      envelope({ ...send, approvalMode: 'bypassPermissions' }),
      envelope({ ...send, attachmentPaths: ['/etc/hosts'] }),
      envelope({ ...send, text: '' }),
      { ...envelope(send), origin: 'automation' },
    ]) {
      expect(hostedInvocationAllowed('chat:command', [refused])).toBe(false);
    }
    expect(hostedInvocationAllowed('chat:command', [envelope(send), 1])).toBe(
      false,
    );
  });

  it('keeps the direct chat actions out of reach of hosted agents (CAN-7435)', () => {
    // The hosted client gains none of the direct-only chat action flags.
    const { session, close } = hostedSession(new FakeComputer());
    const capabilities = session.client.capabilities;
    expect(capabilities.chatCreateTabSettings).not.toBe(true);
    expect(capabilities.deferredPluginPolicy).not.toBe(true);
    expect(capabilities.planProposalReview).not.toBe(true);
    expect(capabilities.chatWorkflows?.planReview).not.toBe(true);
    expect(capabilities.chatFailureRetry).not.toBe(true);
    // The CAN-7445 Tasks channels are called through `session.host`; the
    // client keeps the capabilities they would otherwise turn on.
    for (const flag of [
      'worktreeBranching',
      'worktreeBaseBranch',
      'worktreeActivityRows',
      'itemGrouping',
      // The archive channels (CAN-7446) go through `session.host` too.
      'worktreeRemoval',
      'standaloneChatArchive',
    ] as const) {
      expect([flag, capabilities[flag]]).toEqual([flag, false]);
      expect([flag, hostedCapabilities()[flag]]).toEqual([flag, false]);
    }
    close();
    // Plan review's tracked-plan write and chat-state read, which retry
    // also needs, stay off the hosted list.
    for (const channel of ['tracked-plans:update', 'chat:get-state']) {
      expect([channel, HOSTED_CONTROLLER_CHANNELS.includes(channel)]).toEqual([
        channel,
        false,
      ]);
    }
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
      text: 'Approved',
    };
    const approval = { requestId: 'r', planId: 'p', revisionNumber: 1 };
    for (const refused of [
      envelope({
        type: 'chat.patch_tab_settings',
        tabId: CHAT,
        patch: { trackedPlanReviewStatus: 'approved', planMode: false },
        expectedPendingPlanExitRequestId: 'r',
      }),
      envelope({ ...send, planReviewApproval: approval }),
      envelope({
        ...send,
        trackedPlanImplementation: {
          planId: 'p',
          revisionNumber: 1,
          userMessageId: 'm',
          startedAt: '2026-01-01T00:00:00.000Z',
        },
      }),
    ]) {
      expect(hostedInvocationAllowed('chat:command', [refused])).toBe(false);
    }
    // CAN-7445 opens the settings patch to its reviewed keys only.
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
    const selections = {
      collectionIds: [],
      skillRefs: [],
      pluginRefs: [],
    };
    for (const refused of [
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
      // Malformed selections, on a patch and on a new chat.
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
    ]) {
      expect([
        refused,
        hostedInvocationAllowed('chat:command', [refused]),
      ]).toEqual([refused, false]);
    }
  });

  it('holds every CAN-7445 Tasks channel to its exact argument', () => {
    const worktree = { projectId: WS, worktreeId: WT };
    const entry = { ...worktree, chatId: CHAT, entryId: 'queued-1' };
    const scope = { workspaceLocalId: WS };
    const cases: Array<{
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
          { workspaceId: WS, worktreeId: WT, baseBranch: null },
          { workspaceId: WS, worktreeId: WT, baseBranch: '' },
          { workspaceId: WS, worktreeId: WT, baseBranch: '-f' },
          { workspaceId: WS, worktreeId: WT, baseBranch: 'a b' },
          { workspaceId: WS, worktreeId: WT, baseBranch: 'a\tb' },
          { workspaceId: WS, worktreeId: WT, baseBranch: 'a..b' },
          { workspaceId: WS, worktreeId: WT, baseBranch: 'main@{1}' },
          { workspaceId: WS, worktreeId: WT, baseBranch: 'feature.lock/x' },
          { workspaceId: WS, worktreeId: WT, baseBranch: 'HEAD' },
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
    expect(cases.map((entry) => entry.channel).sort()).toEqual(
      [...Object.values(HOSTED_TASK_CHANNELS)].sort(),
    );
    for (const { channel, accepted, refused } of cases) {
      expect([channel, HOSTED_CONTROLLER_CHANNELS.includes(channel)]).toEqual([
        channel,
        true,
      ]);
      for (const value of accepted) {
        expect([
          channel,
          value,
          hostedInvocationAllowed(channel, [value]),
        ]).toEqual([channel, value, true]);
        // Exactly one argument.
        expect(hostedInvocationAllowed(channel, [value, {}])).toBe(false);
      }
      expect(hostedInvocationAllowed(channel, [])).toBe(false);
      for (const value of [...refused, null, 'x', []]) {
        expect([
          channel,
          value,
          hostedInvocationAllowed(channel, [value]),
        ]).toEqual([channel, value, false]);
      }
    }
    // The rest of the group, worktree and work entry surface stays off.
    for (const channel of [
      'sidebar-item-groups:ungroup',
      'sidebar-item-groups:update',
      'sidebar-item-groups:move-group',
      'chat:queue-set-edit-lock',
      'hook:run',
      'work-entries:list-archived',
      'worktree:discard',
    ]) {
      expect([channel, HOSTED_CONTROLLER_CHANNELS.includes(channel)]).toEqual([
        channel,
        false,
      ]);
    }
  });

  it('holds every CAN-7446 archive channel to a locked archive that keeps the branch', () => {
    // A real ISO timestamp, as the computer reports a worktree's createdAt.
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
    const entry = { projectId: COWORK, entryId: ENTRY, lockAfterArchive: true };
    const cases = [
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
        accepted: [entry],
        refused: [
          ...Object.keys(entry).map((key) => without(entry, key)),
          { ...entry, lockAfterArchive: false },
          { ...entry, lockAfterArchive: 'true' },
          { ...entry, lockAfterArchive: 1 },
          { ...entry, expectedCreatedAt: createdAt },
          { ...entry, extra: 1 },
          { ...entry, projectId: 'app-advisor' },
        ],
      },
    ];
    expect(cases.map((entry) => entry.channel).sort()).toEqual(
      [...Object.values(HOSTED_ARCHIVE_CHANNELS)].sort(),
    );
    for (const { channel, accepted, refused } of cases) {
      expect([channel, HOSTED_CONTROLLER_CHANNELS.includes(channel)]).toEqual([
        channel,
        true,
      ]);
      for (const value of accepted) {
        expect([
          channel,
          value,
          hostedInvocationAllowed(channel, [value]),
        ]).toEqual([channel, value, true]);
        expect(hostedInvocationAllowed(channel, [value, {}])).toBe(false);
      }
      expect(hostedInvocationAllowed(channel, [])).toBe(false);
      for (const value of [...refused, null, 'x', []]) {
        expect([
          channel,
          value,
          hostedInvocationAllowed(channel, [value]),
        ]).toEqual([channel, value, false]);
      }
    }
  });

  it('stops only a named turn and creates only an empty work entry', () => {
    const stop = {
      projectId: WS,
      worktreeId: WT,
      chatId: CHAT,
      expectedUserMessageId: 'message-1',
    };
    expect(hostedInvocationAllowed('chat:cancel', [stop])).toBe(true);
    for (const refused of [
      // The plain Stop ends whatever turn runs, so hosted agents never send it.
      { projectId: WS, worktreeId: WT, chatId: CHAT },
      { ...stop, expectedUserMessageId: '' },
      { ...stop, force: true },
    ]) {
      expect(hostedInvocationAllowed('chat:cancel', [refused])).toBe(false);
    }
    expect(hostedInvocationAllowed('chat:cancel', [stop, {}])).toBe(false);
    expect(
      hostedInvocationAllowed('work-entries:create', [{ projectId: COWORK }]),
    ).toBe(true);
    for (const refused of [
      { projectId: COWORK, title: 'Mine' },
      { projectId: COWORK, sidebarItemGroupId: 'group' },
      {},
    ]) {
      expect(hostedInvocationAllowed('work-entries:create', [refused])).toBe(
        false,
      );
    }
  });

  it('reads files only inside one worktree', () => {
    const read = {
      absolutePath: '/repo/README.md',
      workspaceTarget: { projectId: WS, worktreeId: WT },
      file: { fileRootId: 'repo', relativePath: 'README.md' },
    };
    expect(hostedInvocationAllowed('file:read-content', [read])).toBe(true);
    for (const refused of [
      // The host reads an unscoped path straight from disk.
      { absolutePath: '/home/me/.ssh/id_ed25519' },
      { ...read, allowedRoot: 'codex-generated-images' },
      { ...read, workspaceTarget: { projectId: WS } },
      { ...read, file: { fileRootId: '', relativePath: 'README.md' } },
    ]) {
      expect(hostedInvocationAllowed('file:read-content', [refused])).toBe(
        false,
      );
    }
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
    // The same calls on an ordinary project still pass.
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

// ---------------------------------------------------------------------------
// Behavioral: every direct tool path stays inside the allowlist, and every
// allowlist entry is used by some path.
// ---------------------------------------------------------------------------

describe('direct tool paths', () => {
  it('reads and validates provider usage limits over the exact hosted channel', async () => {
    const computer = new FakeComputer();
    const { session } = hostedSession(computer);

    await expect(session.host.getUsageLimits()).resolves.toEqual(
      USAGE_LIMITS_SNAPSHOT,
    );
    expect(computer.invoked).toEqual([
      HOSTED_IPC_CHANNELS.providerUsageLimitsGet,
    ]);
    expect(computer.usageLimitsArgs).toEqual([{}]);
    expect(computer.violations).toEqual([]);

    computer.usageReply = { ...USAGE_LIMITS_SNAPSHOT, credentials: 'secret' };
    await expect(session.host.getUsageLimits()).rejects.toBeInstanceOf(
      HostedReplyMalformedError,
    );
  });

  it('reach only allowlisted channels across every read, write and wait branch', async () => {
    const computer = new FakeComputer();
    const { session } = hostedSession(computer);
    const open = () => Promise.resolve({ ok: true as const, session });
    const reads = createDirectAgentReads(open);
    const deadline = new Date(Date.now() + 10_000);
    const live = {
      agentConnectionId: CONNECTION_ID,
      sessionId: 0,
      deadline,
    };

    // project_list, project_get, task_list, task_get, task_messages, task_wait
    expect((await reads.listProjects({ sessionId: 0 })).ok).toBe(true);
    expect(
      (await reads.getProject({ sessionId: 0, localWorkspaceId: WS })).ok,
    ).toBe(true);
    expect((await reads.listTasks({ sessionId: 0 })).ok).toBe(true);
    const scoped = await reads.getTask({
      sessionId: 0,
      localChatId: CHAT,
      scope: { kind: 'worktree', localWorkspaceId: WS, localWorktreeId: WT },
    });
    expect(scoped.ok && scoped.value.task?.localChatId).toBe(CHAT);
    for (const target of [
      { scope: 'overview' as const },
      { scope: 'worktree_chat_summaries' as const },
      { scope: 'workspace' as const, localWorkspaceId: WS },
      {
        scope: 'chat' as const,
        localWorkspaceId: WS,
        localWorktreeId: WT,
        localChatId: CHAT,
      },
      {
        scope: 'standalone_chat' as const,
        localWorkspaceId: COWORK,
        localChatId: STANDALONE,
      },
    ]) {
      const read = await reads.refresh({ ...live, ...target });
      expect(read.ok).toBe(true);
    }
    const before = computer.invoked.length;
    const pr = await reads.refresh({
      ...live,
      scope: 'pr',
      localWorkspaceId: WS,
      localWorktreeId: WT,
    });
    expect(pr.ok).toBe(false);
    expect(computer.invoked.length).toBe(before);

    // file_list, file_read, plan_get
    const hostReads = createDirectHostReads(session);
    const worktree = { projectId: WS, worktreeId: WT };
    expect((await hostReads.fileRoots(worktree)).ok).toBe(true);
    expect(
      (
        await hostReads.directory({
          ...worktree,
          repoId: 'repo-1',
          relativeDir: '',
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await hostReads.filePreview({
          ...worktree,
          fileRootLocalId: 'repo-1',
          relativePath: 'README.md',
        })
      ).ok,
    ).toBe(true);
    expect((await hostReads.plan({ ...worktree, planId: 'plan-1' })).ok).toBe(
      true,
    );
    expect(await session.host.getUsageLimits()).toEqual(USAGE_LIMITS_SNAPSHOT);

    // task_create and task_send: both worktree layouts, a new chat, a message.
    const step = {
      toolName: 'task_create',
      operationKey: 'key',
      claimToken: 'claim',
      stepKey: 'step',
    };
    for (const projectType of ['single-repo', 'multi-repo'] as const) {
      computer.projectType = projectType;
      expect(
        await sendDirectWriteCommand(
          session,
          {
            ...step,
            type: 'portal.worktree.create',
            payload: { workspaceId: WS },
          },
          'command-wt',
        ),
      ).toMatchObject({ kind: 'applied' });
    }
    expect(
      await sendDirectWriteCommand(
        session,
        {
          ...step,
          type: 'portal.chat.create_tab',
          payload: { projectId: WS, worktreeId: WT, chatId: CHAT },
        },
        'command-tab',
      ),
    ).toMatchObject({ kind: 'applied' });
    expect(
      await sendDirectWriteCommand(
        session,
        {
          ...step,
          type: 'portal.chat.send',
          payload: {
            projectId: WS,
            worktreeId: WT,
            chatId: CHAT,
            userMessageId: 'message-1',
            text: 'Run the tests',
            planMode: false,
          },
        },
        'command-send',
      ),
    ).toMatchObject({ kind: 'applied' });

    // task_respond: an ordinary answer; task_cancel: one exact turn;
    // a no-repository task_create: an empty work entry, then its chat.
    expect(
      await sendDirectWriteCommand(
        session,
        {
          ...step,
          type: 'portal.chat.answer_question',
          payload: {
            projectId: WS,
            worktreeId: WT,
            chatId: CHAT,
            requestId: 'question-1',
            answers: [{ question: 'Which branch?', selectedOptions: ['main'] }],
          },
        },
        'command-answer',
      ),
    ).toMatchObject({ kind: 'applied' });
    expect(
      await sendDirectWriteCommand(
        session,
        {
          ...step,
          type: 'portal.chat.cancel_turn',
          payload: {
            projectId: WS,
            worktreeId: WT,
            chatId: CHAT,
            turnId: 'message-1',
          },
        },
        'command-stop',
      ),
    ).toEqual({
      kind: 'applied',
      response: { ok: true, outcome: 'stop_requested' },
    });
    expect(
      await sendDirectWriteCommand(
        session,
        {
          ...step,
          type: 'portal.standalone_chat.create',
          payload: { projectLocalId: COWORK, chatId: 'chat-new' },
        },
        'command-standalone',
      ),
    ).toEqual({
      kind: 'applied',
      response: {
        ok: true,
        projectLocalId: COWORK,
        workEntryId: 'entry-2',
      },
    });

    // A write with no direct mapping is refused before the computer.
    const sent = computer.invoked.length;
    expect(
      await sendDirectWriteCommand(
        session,
        {
          ...step,
          type: 'portal.sidebar.item_groups.assign_named',
          payload: {},
        },
        'command-x',
      ),
    ).toEqual({ kind: 'refused', delivered: false, response: null });
    expect(computer.invoked.length).toBe(sent);

    // plan_list, pipeline_list (a worktree, and the project default),
    // pipeline_run_get, pull_request_get and task_diff_get (both layouts).
    const toolCtx = toolContext();
    const toolRemote = directRemote(session);
    const ids = await directIds(toolCtx, toolRemote);
    const host = toolRemote.hostCode;
    const plans = await connectedPlanListRoute.connected(
      { host, taskId: ids.taskId, limit: 10, noCache: false },
      toolCtx,
      toolRemote,
    );
    expect(plans.ok && plans.output.items.map((item) => item.title)).toEqual([
      'Plan',
    ]);
    const pipelines = await connectedPipelineListRoute.connected(
      { host, taskId: ids.taskId, limit: 10, noCache: false },
      toolCtx,
      toolRemote,
    );
    expect(pipelines.ok && pipelines.output.items[0]?.latestRun?.status).toBe(
      'succeeded',
    );
    const projectPipelines = await connectedPipelineListRoute.connected(
      { host, projectId: ids.projectId, limit: 10, noCache: false },
      toolCtx,
      toolRemote,
    );
    expect(projectPipelines.ok && projectPipelines.output.items).toHaveLength(
      1,
    );
    const runId = pipelines.ok && pipelines.output.items[0]?.latestRun?.runId;
    if (typeof runId !== 'string') throw new Error('No run was listed.');
    const run = await connectedPipelineRunGetRoute.connected(
      { host, runId, noCache: false },
      toolCtx,
      toolRemote,
    );
    expect(run.ok && run.output.run.outputTail).toBe('done');
    const pullRequest = await connectedTaskPullRequestGetRoute.connected(
      { host, taskId: ids.taskId, noCache: false },
      toolCtx,
      toolRemote,
    );
    expect(pullRequest.ok && pullRequest.output.pullRequest?.number).toBe(12);
    computer.projectType = 'single-repo';
    const diff = await connectedTaskDiffGetRoute.connected(
      { host, taskId: ids.taskId, diffSource: 'combined', noCache: false },
      toolCtx,
      toolRemote,
    );
    expect(diff.ok && diff.output.files.map((file) => file.path)).toEqual([
      'src/a.ts',
      'src/b.ts',
    ]);
    expect(diff.ok && diff.output.patch).toContain('+++ b/src/a.ts');
    computer.projectType = 'multi-repo';
    const multi = await connectedTaskDiffGetRoute.connected(
      { host, taskId: ids.taskId, diffSource: 'combined', noCache: false },
      toolCtx,
      toolRemote,
    );
    expect(!multi.ok && multi.error.code).toBe('capability_missing');
    computer.projectType = 'single-repo';

    // CAN-7445: the eight Tasks tools a connected computer now serves, each
    // over its reviewed channel and argument policy.
    const groupList = await connectedProjectGroupListRoute.connected(
      { host, projectId: ids.projectId },
      toolCtx,
      toolRemote,
    );
    expect(groupList.ok && groupList.output.groups).toEqual([]);
    const refs = await connectedTaskCreateRefListRoute.connected(
      { host, projectId: ids.projectId, limit: 50 },
      toolCtx,
      toolRemote,
    );
    expect(refs.ok && refs.output.items.map((item) => item.target)).toEqual([
      'main',
    ]);
    const hooks = await connectedTaskHookListRoute.connected(
      { host, taskId: ids.taskId, noCache: false },
      toolCtx,
      toolRemote,
    );
    expect(hooks.ok && hooks.output.hooks.map((hook) => hook.hookKey)).toEqual([
      'lint',
    ]);
    const plugins = await connectedTaskChatPluginsListRoute.connected(
      { host, taskId: ids.taskId, chatId: ids.chatId, limit: 50 },
      toolCtx,
      toolRemote,
    );
    expect(plugins.ok && plugins.output.items.map((item) => item.name)).toEqual(
      ['Review'],
    );
    const paused = await connectedTaskHookPauseSetRoute.connected(
      {
        host,
        taskId: ids.taskId,
        idempotencyKey: 'pause-1',
        paused: true,
        hookKey: 'lint',
      },
      toolCtx,
      toolRemote,
    );
    expect(paused).toMatchObject({ ok: true });
    computer.queue = [
      { id: 'queued-1', text: 'Later' },
      { id: 'queued-2', text: 'Later' },
      { id: 'queued-3', text: 'Later' },
      { id: 'queued-4', text: 'Later' },
    ];
    const queuedIds = await mintRemoteEntityIds(toolCtx, toolRemote, {
      entityKind: 'MESSAGE',
      parentNamespace: chatChildNamespace({
        kind: 'worktree',
        localWorkspaceId: WS,
        localWorktreeId: WT,
        localChatId: CHAT,
      }),
      localIds: [
        'queued-1',
        'queued-2',
        'queued-3',
        'queued-4',
        'queued-5',
        'queued-6',
        'queued-7',
      ],
    });
    for (const [localId, action, outcome] of [
      ['queued-1', 'edit', 'edited'],
      ['queued-2', 'cancel', 'cancelled'],
      ['queued-3', 'interrupt', 'interrupting'],
      ['queued-4', 'steer', 'steered'],
    ] as const) {
      const queuedMessageId = queuedIds.get(localId);
      if (queuedMessageId === undefined) throw new Error('No queue id.');
      const updated = await connectedTaskChatQueueUpdateRoute.connected(
        {
          host,
          taskId: ids.taskId,
          chatId: ids.chatId,
          queuedMessageId,
          idempotencyKey: `queue-${localId}`,
          action,
          ...(action === 'edit' ? { text: 'Sooner' } : {}),
        },
        toolCtx,
        toolRemote,
      );
      expect(updated.ok && updated.output.outcome).toBe(outcome);
    }
    // A refused Run now whose queue re-read is lost is still a refusal, not
    // an outdated computer, and a retry says the same (CAN-8532).
    computer.queue = [{ id: 'queued-5', text: 'Later' }];
    computer.queueBehavior = 'refuse-unread';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const refused = await connectedTaskChatQueueUpdateRoute.connected(
        {
          host,
          taskId: ids.taskId,
          chatId: ids.chatId,
          queuedMessageId: queuedIds.get('queued-5') ?? '',
          idempotencyKey: 'queue-refused-unread',
          action: 'interrupt',
        },
        toolCtx,
        toolRemote,
      );
      expect(!refused.ok && refused.error).toMatchObject({
        code: 'failed_precondition',
        message:
          "The computer refused the change, and the queued message's current state couldn't be checked. Read the chat before trying again.",
      });
    }
    // A Run now refused after its row left the queue never reads as a row
    // that was already gone: it may not have been sent (CAN-8699).
    computer.queue = [{ id: 'queued-6', text: 'Later' }];
    computer.queueBehavior = 'refuse-gone';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const refused = await connectedTaskChatQueueUpdateRoute.connected(
        {
          host,
          taskId: ids.taskId,
          chatId: ids.chatId,
          queuedMessageId: queuedIds.get('queued-6') ?? '',
          idempotencyKey: 'queue-refused-gone',
          action: 'interrupt',
        },
        toolCtx,
        toolRemote,
      );
      expect(!refused.ok && refused.error).toMatchObject({
        code: 'failed_precondition',
        message:
          "The computer didn't make the change, and the message is no longer queued. It may not have been sent; read the chat before trying again.",
      });
    }
    // An edit the computer refuses because it would run with that computer's
    // own trust is final: the agent is told to edit it there, never to retry,
    // and a retry with the same key replays that answer unsent (CAN-8717).
    computer.queue = [{ id: 'queued-7', text: 'Later' }];
    computer.queueBehavior = 'refuse-edit';
    const editsSent = computer.invoked.filter(
      (channel) => channel === 'chat:queue-edit',
    ).length;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const refused = await connectedTaskChatQueueUpdateRoute.connected(
        {
          host,
          taskId: ids.taskId,
          chatId: ids.chatId,
          queuedMessageId: queuedIds.get('queued-7') ?? '',
          idempotencyKey: 'queue-edit-refused',
          action: 'edit',
          text: 'Sooner',
        },
        toolCtx,
        toolRemote,
      );
      expect(!refused.ok && refused.error).toMatchObject({
        kind: 'permission_denied',
        code: 'remote_edit_refused',
        retry: 'never',
        message:
          "This message can't be edited from another computer. Edit it on that computer.",
      });
    }
    expect(
      computer.invoked.filter((channel) => channel === 'chat:queue-edit'),
    ).toHaveLength(editsSent + 1);
    computer.queueBehavior = 'apply';
    computer.queue = [];
    const renamed = await connectedTaskUpdateRoute.connected(
      {
        host,
        taskId: ids.taskId,
        idempotencyKey: 'update-1',
        title: 'Renamed',
        group: { name: 'Review' },
        baseBranch: 'main',
      },
      toolCtx,
      toolRemote,
    );
    expect(renamed.ok && renamed.output.fields).toMatchObject({
      title: 'applied',
      group: 'applied',
      baseBranch: 'applied',
    });
    const ungrouped = await connectedTaskUpdateRoute.connected(
      {
        host,
        taskId: ids.taskId,
        idempotencyKey: 'update-2',
        group: null,
        hidden: false,
      },
      toolCtx,
      toolRemote,
    );
    expect(ungrouped.ok && ungrouped.output.fields).toMatchObject({
      group: 'applied',
      hidden: 'applied',
    });
    // A Work Entry's title is its own channel.
    expect(
      await sendDirectWriteCommand(
        session,
        {
          ...step,
          type: 'portal.work_entry.update',
          payload: { projectLocalId: COWORK, entryId: ENTRY, title: 'Notes' },
        },
        'command-entry-title',
      ),
    ).toMatchObject({ kind: 'applied' });
    const pluginId = (
      await mintRemoteEntityIds(toolCtx, toolRemote, {
        entityKind: 'SKILL',
        parentNamespace: JSON.stringify(['inventory', 'skill']),
        localIds: [JSON.stringify(['user', 'review'])],
      })
    ).get(JSON.stringify(['user', 'review']));
    if (pluginId === undefined) throw new Error('No plugin id.');
    const chatUpdated = await connectedTaskChatUpdateRoute.connected(
      {
        host,
        taskId: ids.taskId,
        chatId: ids.chatId,
        idempotencyKey: 'chat-update-1',
        settings: {
          thinkingLevel: 'high',
          planMode: true,
          plugins: [pluginId],
        },
      },
      toolCtx,
      toolRemote,
    );
    expect(chatUpdated.ok && chatUpdated.output.fields).toEqual({
      thinkingLevel: 'applied',
      planMode: 'applied',
      plugins: 'applied',
    });

    // task_wait and task_chat_wait: their change signals.
    const remote = directRemote(session);
    const changes = await subscribeDirectTaskChanges(remote, [CHAT]);
    expect(changes.ok).toBe(true);
    if (changes.ok) changes.changes.close();

    // The Slack worker's turn status (CAN-7604), in a Slack session only.
    computer.profile = { firstPartyClient: 'slack' };
    await createSlackOrchestratorSession(computer).turnStatus({
      chatId: 'slack-thread-1-sender-a',
      userMessageId: 'slack-message-1',
    });
    // The Slack worker's relevance check (CAN-9803), in a Slack session only.
    expect(
      await createSlackOrchestratorSession(computer).scoreRelevance(
        'anyone know why #12544 is red?',
      ),
    ).toBe(70);
    // A later messaging channel's turn status by the neutral name (CAN-9004),
    // in that channel's session only.
    computer.profile = { firstPartyClient: 'telegram' };
    await createChannelOrchestratorSession(
      computer,
      channelOrchestratorRoute('telegram'),
    ).turnStatus({
      chatId: 'telegram-chat-1-sender-a',
      userMessageId: 'telegram-message-1',
    });
    // The workflow webhook worker's six binding calls, in a
    // `webhook-workflow` session only. The fake answers nothing they parse,
    // so each call rejects after reaching the computer.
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
    // The Bot trigger worker's delivery (CAN-10221), in a `bot-triggers`
    // session only, over its real connector. The fake's answer isn't a
    // delivery result, so the call rejects after reaching the computer.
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

    // The archive channels (CAN-7446), last because they remove the task:
    // a single-repo and a multi-repo worktree, and a Work Entry.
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
      // The identity read belongs to pairing (host authorization golden).
      if (channel === HOSTED_IDENTITY_CHANNEL) continue;
      expect([channel, used.has(channel)]).toEqual([channel, true]);
    }
  });

  // A file the computer refuses to show remotely, unlisted (CAN-8720) or
  // ignored (CAN-8685), is left out of the task diff, which flags its patch
  // as truncated; any other failure still fails the whole diff.
  it('leaves a refused file out of a task diff and keeps the rest', async () => {
    const computer = new FakeComputer();
    const { session } = hostedSession(computer);
    const toolCtx = toolContext();
    const toolRemote = directRemote(session);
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

  it('reads a project with one lean scoped snapshot and the same result', async () => {
    const computer = new FakeComputer();
    const { session } = hostedSession(computer);
    const reads = createDirectAgentReads(() =>
      Promise.resolve({ ok: true as const, session }),
    );
    const expected = [
      {
        id: WS,
        project: {
          localWorkspaceId: WS,
          name: 'Repo',
          kind: 'repository',
          status: null,
          ownerOrganizationId: null,
        },
      },
      {
        id: COWORK,
        project: {
          localWorkspaceId: COWORK,
          name: 'Notes',
          kind: 'no_repository',
          status: null,
          ownerOrganizationId: null,
        },
      },
      // An unknown workspace is an empty answer, not a failure.
      { id: 'missing', project: null },
    ];
    for (const { id, project } of expected) {
      const before = computer.snapshotReads();
      const read = await reads.getProject({
        sessionId: 0,
        localWorkspaceId: id,
      });
      expect(computer.snapshotReads() - before).toBe(1);
      expect(computer.snapshotArgs.at(-1)).toEqual({ workspaceLocalId: id });
      if (!read.ok) throw new Error('The project read failed.');
      expect(
        read.value.project === null
          ? null
          : { ...read.value.project, observedAt: undefined },
      ).toEqual(
        project === null ? null : { ...project, observedAt: undefined },
      );
    }
    expect(computer.violations).toEqual([]);
  });

  it('pages task_list with one snapshot per continuation and keeps the cursor across a disconnect', async () => {
    const computer = new FakeComputer();
    const { session } = hostedSession(computer);
    const toolCtx = toolContext();
    const toolRemote = directRemote(session);
    // A cursor only holds rows with a well-formed host code.
    const input = {
      host: 'abcd012345',
      limit: 1,
      noCache: false,
    };
    const first = await connectedTaskListRoute.connected(
      input,
      toolCtx,
      toolRemote,
    );
    if (!first.ok || first.output.nextCursor === null) {
      throw new Error('The first page did not continue.');
    }
    expect(first.output.items).toHaveLength(1);
    const cursor = first.output.nextCursor;
    const afterFirst = computer.snapshotReads();
    const second = await connectedTaskListRoute.connected(
      { ...input, cursor },
      toolCtx,
      toolRemote,
    );
    expect(second.ok && second.output.items).toHaveLength(1);
    expect(
      second.ok &&
        second.output.items[0]?.taskId !== first.output.items[0]?.taskId,
    ).toBe(true);
    expect(computer.snapshotReads() - afterFirst).toBe(1);

    // A dropped connection on page 2 is retryable, and the cursor survives it.
    computer.disconnectAt = 'desktop:session-snapshot';
    const dropped = await connectedTaskListRoute.connected(
      { ...input, cursor },
      toolCtx,
      toolRemote,
    );
    expect(!dropped.ok && dropped.error.code).toBe('host_offline');
    computer.disconnectAt = null;
    const retried = await connectedTaskListRoute.connected(
      { ...input, cursor },
      toolCtx,
      toolRemote,
    );
    expect(retried.ok && retried.output.items).toEqual(
      second.ok ? second.output.items : null,
    );
    expect(computer.violations).toEqual([]);
  });

  it('takes only ordinary answers for task_chat_respond', async () => {
    const computer = new FakeComputer();
    const { session } = hostedSession(computer);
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
    // A secret-input question is the person's to answer, never an agent's.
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
      return { computer, remote, context, ids, callsOn };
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

    it('archives a single-repo task as locked, keeping the branch, with the exact createdAt and no host path', async () => {
      const { computer, remote, context, ids, callsOn } = await archiveSetup(
        (fake) => {
          fake.worktreeCreatedAt = CREATED_AT;
        },
      );
      const input = {
        host: remote.hostCode,
        taskId: ids.taskId,
        idempotencyKey: 'delete-1',
        archive: true,
      };
      const prepared = await connectedTaskDeleteRoute.connectedPrepare?.(
        input,
        context,
        remote,
      );
      expect(prepared?.ok).toBe(true);
      const archived = await connectedTaskDeleteRoute.connected(
        input,
        context,
        remote,
      );
      expect(archived.ok && archived.output).toMatchObject({
        taskId: ids.taskId,
        lifecycle: 'archived',
        receipt: { operation: 'task_delete', status: 'completed' },
      });
      expect(callsOn(HOSTED_ARCHIVE_CHANNELS.worktreeArchive)).toEqual([
        {
          channel: HOSTED_ARCHIVE_CHANNELS.worktreeArchive,
          args: [
            {
              projectId: WS,
              worktreeId: WT,
              lockAfterArchive: true,
              deleteBranch: false,
              expectedCreatedAt: CREATED_AT,
            },
          ],
        },
      ]);
      expect(JSON.stringify(archived)).not.toContain(HOST_PATH);
      // A same-key retry replays the receipt and sends nothing.
      const retried = await connectedTaskDeleteRoute.connected(
        input,
        context,
        remote,
      );
      expect(retried).toEqual(archived);
      expect(callsOn(HOSTED_ARCHIVE_CHANNELS.worktreeArchive)).toHaveLength(1);
      expect(computer.violations).toEqual([]);
    });

    it('archives a multi-repo task through its workspace channel and leaves out a missing createdAt', async () => {
      const { computer, remote, context, ids, callsOn } = await archiveSetup(
        (fake) => {
          fake.projectType = 'multi-repo';
        },
      );
      const archived = await connectedTaskDeleteRoute.connected(
        {
          host: remote.hostCode,
          taskId: ids.taskId,
          idempotencyKey: 'delete-multi',
          archive: true,
        },
        context,
        remote,
      );
      expect(archived.ok && archived.output.lifecycle).toBe('archived');
      expect(callsOn(HOSTED_ARCHIVE_CHANNELS.workspaceArchiveWorktree)).toEqual(
        [
          {
            channel: HOSTED_ARCHIVE_CHANNELS.workspaceArchiveWorktree,
            args: [
              {
                workspaceId: WS,
                worktreeId: WT,
                lockAfterArchive: true,
                deleteBranch: false,
              },
            ],
          },
        ],
      );
      expect(callsOn(HOSTED_ARCHIVE_CHANNELS.worktreeArchive)).toEqual([]);
      expect(computer.violations).toEqual([]);
    });

    it('archives a no-repository task as locked', async () => {
      const { computer, remote, context, callsOn } = await archiveSetup();
      const taskId = await workEntryTaskId(context, remote);
      const archived = await connectedTaskDeleteRoute.connected(
        {
          host: remote.hostCode,
          taskId,
          idempotencyKey: 'delete-entry',
          archive: true,
        },
        context,
        remote,
      );
      expect(archived.ok && archived.output.lifecycle).toBe('archived');
      expect(callsOn(HOSTED_ARCHIVE_CHANNELS.workEntriesDelete)).toEqual([
        {
          channel: HOSTED_ARCHIVE_CHANNELS.workEntriesDelete,
          args: [{ projectId: COWORK, entryId: ENTRY, lockAfterArchive: true }],
        },
      ]);
      expect(computer.violations).toEqual([]);
    });

    it('shares one receipt between an omitted archive and archive: true', async () => {
      const { computer, remote, context, ids, callsOn } = await archiveSetup();
      // The tool's schema defaults archive, as a real call parses it.
      const omitted = hostTaskDeleteInputSchema.parse({
        host: remote.hostCode,
        taskId: ids.taskId,
        idempotencyKey: 'delete-default',
      });
      const first = await connectedTaskDeleteRoute.connected(
        omitted,
        context,
        remote,
      );
      expect(first.ok && first.output.lifecycle).toBe('archived');
      const explicit = await connectedTaskDeleteRoute.connected(
        { ...omitted, archive: true },
        context,
        remote,
      );
      expect(explicit).toEqual(first);
      expect(callsOn(HOSTED_ARCHIVE_CHANNELS.worktreeArchive)).toHaveLength(1);
      expect(computer.violations).toEqual([]);
    });

    it('refuses a delete before anything runs, and work in progress before the archive', async () => {
      const { computer, remote, context, ids, callsOn } = await archiveSetup();
      const deleteInput = {
        host: remote.hostCode,
        taskId: ids.taskId,
        idempotencyKey: 'delete-hard',
        archive: false,
      };
      const sent = computer.invoked.length;
      const prepared = await connectedTaskDeleteRoute.connectedPrepare?.(
        deleteInput,
        context,
        remote,
      );
      expect(prepared?.ok === false && prepared.error.code).toBe(
        'host_unsupported',
      );
      const refused = await connectedTaskDeleteRoute.connected(
        deleteInput,
        context,
        remote,
      );
      expect(!refused.ok && refused.error.code).toBe('host_unsupported');
      expect(computer.invoked.length).toBe(sent);
      expect(mockState.progress.has('delete-hard')).toBe(false);

      computer.turnActive = true;
      const busy = await connectedTaskDeleteRoute.connected(
        {
          host: remote.hostCode,
          taskId: ids.taskId,
          idempotencyKey: 'delete-busy',
          archive: true,
        },
        context,
        remote,
      );
      expect(!busy.ok && busy.error.code).toBe('failed_precondition');
      expect(callsOn(HOSTED_ARCHIVE_CHANNELS.worktreeArchive)).toEqual([]);
      expect(computer.violations).toEqual([]);
    });

    it('settles a thrown archive from a live re-read, never echoing the computer', async () => {
      const present = await archiveSetup((fake) => {
        fake.archiveThrows = new Error(`${HOST_PATH} has uncommitted changes`);
      });
      const refused = await connectedTaskDeleteRoute.connected(
        {
          host: present.remote.hostCode,
          taskId: present.ids.taskId,
          idempotencyKey: 'delete-thrown',
          archive: true,
        },
        present.context,
        present.remote,
      );
      expect(!refused.ok && refused.error.code).toBe('failed_precondition');
      expect(JSON.stringify(refused)).not.toContain(HOST_PATH);
      expect(savedProgress()).not.toContain(HOST_PATH);

      const gone = await archiveSetup((fake) => {
        fake.archiveThrows = new Error(`${HOST_PATH} cleanup failed`);
        fake.archiveApplies = true;
      });
      const archived = await connectedTaskDeleteRoute.connected(
        {
          host: gone.remote.hostCode,
          taskId: gone.ids.taskId,
          idempotencyKey: 'delete-thrown-gone',
          archive: true,
        },
        gone.context,
        gone.remote,
      );
      expect(archived.ok && archived.output.lifecycle).toBe('archived');
      expect(JSON.stringify(archived)).not.toContain(HOST_PATH);
      expect(savedProgress()).not.toContain(HOST_PATH);
    });

    it('reports an archive whose re-read fails as unknown, and a same-key retry resolves it without resending', async () => {
      const { remote, context, ids, callsOn } = await archiveSetup((fake) => {
        fake.archiveThrows = new Error('The archive failed.');
        fake.archiveApplies = true;
        fake.snapshotFailsAfterArchive = true;
      });
      const input = {
        host: remote.hostCode,
        taskId: ids.taskId,
        idempotencyKey: 'delete-unknown',
        archive: true,
      };
      const unknown = await connectedTaskDeleteRoute.connected(
        input,
        context,
        remote,
      );
      expect(!unknown.ok && unknown.error.code).toBe('host_outcome_unknown');
      expect(!unknown.ok && unknown.error.receiptId).toEqual(
        expect.any(String),
      );
      const resolved = await connectedTaskDeleteRoute.connected(
        input,
        context,
        remote,
      );
      expect(resolved.ok && resolved.output.lifecycle).toBe('archived');
      expect(callsOn(HOSTED_ARCHIVE_CHANNELS.worktreeArchive)).toHaveLength(1);
    });

    it('reads an older computer as one that needs an update, for both tools', async () => {
      const task = await archiveSetup((fake) => {
        fake.unavailableAt = HOSTED_ARCHIVE_CHANNELS.worktreeArchive;
      });
      const outdated = await connectedTaskDeleteRoute.connected(
        {
          host: task.remote.hostCode,
          taskId: task.ids.taskId,
          idempotencyKey: 'delete-old',
          archive: true,
        },
        task.context,
        task.remote,
      );
      expect(!outdated.ok && outdated.error.code).toBe('host_unsupported');

      const chat = await archiveSetup((fake) => {
        fake.unavailableAt = HOSTED_CHAT_COMMAND_CHANNEL;
      });
      const chatOutdated = await connectedTaskChatArchiveRoute.connected(
        {
          host: chat.remote.hostCode,
          taskId: chat.ids.taskId,
          chatId: chat.ids.chatId,
          idempotencyKey: 'chat-archive-old',
        },
        chat.context,
        chat.remote,
      );
      expect(!chatOutdated.ok && chatOutdated.error.code).toBe(
        'host_unsupported',
      );
    });

    it('archives one chat with only its tab, and refuses a busy chat and a Work Entry main chat', async () => {
      const { computer, remote, context, ids, callsOn } = await archiveSetup();
      const input = {
        host: remote.hostCode,
        taskId: ids.taskId,
        chatId: ids.chatId,
        idempotencyKey: 'chat-archive-1',
      };
      const archived = await connectedTaskChatArchiveRoute.connected(
        input,
        context,
        remote,
      );
      expect(archived.ok && archived.output).toMatchObject({
        chatId: ids.chatId,
        lifecycle: 'archived',
        receipt: { operation: 'task_chat_archive', status: 'completed' },
      });
      const commands = callsOn(HOSTED_CHAT_COMMAND_CHANNEL).map((call) =>
        isRecord(call.args[0]) ? call.args[0].command : null,
      );
      expect(commands).toEqual([{ type: 'chat.archive_tab', tabId: CHAT }]);
      // A same-key retry replays the receipt.
      expect(
        await connectedTaskChatArchiveRoute.connected(input, context, remote),
      ).toEqual(archived);
      expect(callsOn(HOSTED_CHAT_COMMAND_CHANNEL)).toHaveLength(1);

      // A busy chat is refused before anything is sent.
      const busy = await archiveSetup((fake) => {
        fake.turnActive = true;
      });
      const refusedBusy = await connectedTaskChatArchiveRoute.connected(
        {
          host: busy.remote.hostCode,
          taskId: busy.ids.taskId,
          chatId: busy.ids.chatId,
          idempotencyKey: 'chat-archive-busy',
        },
        busy.context,
        busy.remote,
      );
      expect(!refusedBusy.ok && refusedBusy.error.code).toBe(
        'failed_precondition',
      );
      expect(busy.callsOn(HOSTED_CHAT_COMMAND_CHANNEL)).toEqual([]);

      // The computer's own refusal reads the same, whatever its reason.
      const rejected = await archiveSetup((fake) => {
        fake.chatOutcome = 'rejected';
      });
      const refusedByComputer = await connectedTaskChatArchiveRoute.connected(
        {
          host: rejected.remote.hostCode,
          taskId: rejected.ids.taskId,
          chatId: rejected.ids.chatId,
          idempotencyKey: 'chat-archive-rejected',
        },
        rejected.context,
        rejected.remote,
      );
      expect(!refusedByComputer.ok && refusedByComputer.error.code).toBe(
        'failed_precondition',
      );

      // A Work Entry's chat closes only with its task.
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
      const mainChat = await connectedTaskChatArchiveRoute.connected(
        {
          host: owner.remote.hostCode,
          taskId,
          chatId,
          idempotencyKey: 'chat-archive-main',
        },
        owner.context,
        owner.remote,
      );
      expect(!mainChat.ok && mainChat.error).toMatchObject({
        code: 'invalid_argument',
        message: 'Use task_delete to close the task’s main chat.',
      });
      expect(owner.callsOn(HOSTED_CHAT_COMMAND_CHANNEL)).toEqual([]);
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
    const computer = new FakeComputer();
    const { session } = hostedSession(computer);
    await expect(
      session.chat.sendMessage(
        { commandId: 'c', projectId: WS, worktreeId: WT },
        {
          chatId: CHAT,
          userMessageId: 'm',
          text: 'x'.repeat(200_001),
        },
      ),
    ).rejects.toBeInstanceOf(HostedChannelRefusedError);
    expect(computer.invoked).toEqual([]);
  });

  it('never sends a call that names a Bot project, such as the Orchestrator (CAN-7604)', async () => {
    const computer = new FakeComputer();
    const { session } = hostedSession(computer);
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

// ---------------------------------------------------------------------------
// The Slack worker on the Orchestrator (CAN-7604).
// ---------------------------------------------------------------------------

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
  ) => ({
    id,
    role,
    timestamp,
    blocks: [{ type: 'text', text: value }],
  });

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
    // Polled once while the turn ran, then read only after it settled.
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
    // A settled turn that names no entry can't be read; it isn't a timeout.
    computer.slackStatuses = [{ state: 'completed' }];
    expect(await waitForOrchestratorReply(session, thread, wait)).toEqual({
      state: 'unavailable',
      reason: 'no_entry',
    });
    // The whole history holds no such message: no reply, not an empty one.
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
    // Agents sessions never reach the Slack calls.
    expect(hostedInvocationAllowed('chat:command', [send])).toBe(false);
    expect(
      hostedInvocationAllowed('app-advisor:slack-turn-status', [thread]),
    ).toBe(false);
    // The relevance check (CAN-9803): exactly `{ text }` of 1 to 4,000
    // characters, a Slack session only.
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
    // Only the reviewed messaging channels reach the Orchestrator: an
    // allow-list, so a first-party client added later is never one.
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
    // Nothing else, and no other session reaches the call.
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

// ---------------------------------------------------------------------------
// task_wait over a direct session.
// ---------------------------------------------------------------------------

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
  return {
    host: '0123456789',
    taskId,
    until: 'idle' as const,
    timeoutSeconds,
  };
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
    expect(outcome.ok && outcome.output.timedOut).toBe(false);
    expect(outcome.ok && outcome.output.task.activity.status).toBe('idle');
    expect(computer.activeListeners()).toBe(0);
    expect(computer.violations).toEqual([]);
  });

  it('wakes for a completion that lands while the baseline is read', async () => {
    const computer = new FakeComputer();
    const { remote, context, taskId } = await waitSetup(computer);
    // The baseline reply still shows the turn running; the computer finishes
    // and signals before the wait starts listening for the next change.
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
    const pending = runConnectedTaskWait(waitInput(taskId), context, remote);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // One task read so far, the baseline; each signal re-reads it once.
    const perRead = computer.snapshotReads();
    // Another change on the computer: re-read, still running, keep waiting.
    computer.emit('desktop:session-snapshot-stale');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(computer.snapshotReads()).toBe(perRead * 2);
    computer.turnActive = false;
    computer.emit('desktop:session-snapshot-stale');
    const outcome = await pending;
    expect(outcome.ok && outcome.output.timedOut).toBe(false);
    expect(outcome.ok && outcome.output.changed).toBe(true);
    expect(computer.snapshotReads()).toBe(perRead * 3);
    expect(computer.activeListeners()).toBe(0);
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

  it('reads a no-repository turn the computer recorded as failed as failed, in task_chat_wait as in task_chat_get', async () => {
    const computer = new FakeComputer();
    const endedAt = new Date(5_000).toISOString();
    computer.standaloneTurnEnd = {
      userMessageId: 'user-1',
      outcome: 'failed',
      endedAt,
    };
    const { session } = hostedSession(computer);
    const remote = directRemote(session);
    const context = toolContext();
    // The task is the chat's Work Entry; the chat is its `TASK` identity.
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
    // The chat is idle: idleness alone must never read as a completed turn.
    const expected = {
      status: 'failed',
      outcome: 'failed',
      startedAt: new Date(1).toISOString(),
      endedAt,
      finalMessageSummary: 'Fixed.',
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
    expect(computer.activeListeners()).toBe(0);
    expect(computer.violations).toEqual([]);
  });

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

// ---------------------------------------------------------------------------
// Writes never replay.
// ---------------------------------------------------------------------------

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
    const computer = new FakeComputer();
    const { session } = hostedSession(computer);
    const remote = directRemote(session);
    const context = toolContext();
    const first = await runDirectWriteStep(context, remote, stepInput('k1'));
    expect(first.kind).toBe('completed');
    const again = await runDirectWriteStep(context, remote, stepInput('k1'));
    expect(again).toEqual(first);
    expect(
      computer.invoked.filter((channel) => channel === 'chat:command'),
    ).toHaveLength(1);
  });

  it('resumes a step whose saved command type uses the other prefix, and still refuses a changed payload', async () => {
    const computer = new FakeComputer();
    const { session } = hostedSession(computer);
    const remote = directRemote(session);
    const context = toolContext();
    const input = stepInput('prefix');
    const first = await runConnectedWriteCommandStep(context, remote, input);
    expect(first.kind).toBe('completed');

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

    // Pin the stored digest format independently of production code:
    // SHA-256 of the key-sorted JSON of { payload, type } (no target here).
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

    // Derive the other spelling from the saved one, so the case keeps
    // covering the legacy direction once the writers switch prefixes.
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
    expect(
      computer.invoked.filter((channel) => channel === 'chat:command'),
    ).toHaveLength(1);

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
    const computer = new FakeComputer();
    const { session } = hostedSession(computer);
    const remote = directRemote(session);
    const context = toolContext();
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
    const computer = new FakeComputer();
    const { session } = hostedSession(computer);
    const remote = directRemote(session);
    const context = toolContext();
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
    // The host tool wrapper applies the direct advice to every route.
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
    const { session } = hostedSession(computer);
    const remote = directRemote(session);
    const context = toolContext();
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
    const computer = new FakeComputer();
    const { session } = hostedSession(computer);
    const remote = directRemote(session);
    const context = toolContext();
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

  // CAN-7445: the Tasks tool steps.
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

  it('records a void step before sending it and replays its saved reply', async () => {
    const computer = new FakeComputer();
    const { session } = hostedSession(computer);
    const remote = directRemote(session);
    const context = toolContext();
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
    // A cleared label omits the field; the other fields map to their channel.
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
    const computer = new FakeComputer();
    const { session } = hostedSession(computer);
    const remote = directRemote(session);
    const context = toolContext();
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
    // The group now exists; a retry of the same call replays the create.
    const again = await runConnectedWriteCommandStep(context, remote, input);
    expect(again).toEqual(first);
    expect(callsTo(computer, 'sidebar-item-groups:create')).toBe(1);
    // A move into an existing group, or out of every group.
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
    const { session } = hostedSession(computer);
    const remote = directRemote(session);
    const context = toolContext();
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
    const computer = new FakeComputer();
    const { session } = hostedSession(computer);
    const paused = await sendDirectWriteCommand(
      session,
      taskStep('hook-1', 'portal.hook.pause', {
        projectId: WS,
        worktreeId: WT,
        hookKey: 'lint',
      }),
      'command-4',
    );
    expect(paused).toEqual({
      kind: 'applied',
      response: { ok: true, pausedHookKeys: ['lint'] },
    });
    const resumed = await sendDirectWriteCommand(
      session,
      taskStep('hook-2', 'portal.hook.resume', {
        projectId: WS,
        worktreeId: WT,
        all: true,
      }),
      'command-5',
    );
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
    const missing = await sendDirectWriteCommand(
      session,
      taskStep('hook-3', 'portal.hook.pause', {
        projectId: WS,
        worktreeId: WT,
        hookKey: 'gone',
      }),
      'command-6',
    );
    expect(missing).toEqual({
      kind: 'refused',
      delivered: true,
      response: { ok: false, code: 'not_found', error: 'No such hook.' },
    });
    // An older computer refuses a channel it has not reviewed: nothing ran.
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
      const refused = await sendDirectWriteCommand(
        session,
        taskStep('old', type, payload),
        'command-7',
      );
      expect([channel, refused]).toEqual([
        channel,
        { kind: 'refused', delivered: true, response: null },
      ]);
    }
  });

  it('refuses a saved Portal-era named assignment and any payload outside its step, before the wire', async () => {
    const computer = new FakeComputer();
    const { session } = hostedSession(computer);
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
      const refused = await sendDirectWriteCommand(
        session,
        taskStep('strict', type, payload),
        'command-8',
      );
      expect([type, payload, refused]).toEqual([
        type,
        payload,
        { kind: 'refused', delivered: false, response: null },
      ]);
    }
    expect(computer.invoked).toEqual([]);
    // A saved refusal that never reached the computer replays as undelivered,
    // never as an older computer's refusal.
    const context = toolContext();
    const remote = directRemote(session);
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
    const computer = new FakeComputer();
    const { session } = hostedSession(computer);
    const address = { projectId: WS, worktreeId: WT, chatId: CHAT };
    const selections = {
      collectionIds: [],
      skillRefs: [{ sourceId: 'user', skillName: 'review' }],
      pluginRefs: [],
      mcpServerRefs: [],
    };
    for (const [type, payload, command] of [
      [
        'portal.chat.set_model',
        {
          ...address,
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
        'portal.chat.set_model',
        { ...address, selectionMode: 'auto' },
        {
          type: 'chat.patch_tab_settings',
          tabId: CHAT,
          patch: { modelSelectionMode: 'auto' },
        },
      ],
      [
        'portal.chat.set_thinking_level',
        { ...address, thinkingLevel: 'high' },
        {
          type: 'chat.patch_tab_settings',
          tabId: CHAT,
          patch: { modelConfig: { thinkingLevel: 'high' } },
        },
      ],
      [
        'portal.chat.set_fast_mode',
        { ...address, fastMode: true },
        {
          type: 'chat.patch_tab_settings',
          tabId: CHAT,
          patch: { modelConfig: { fastMode: true } },
        },
      ],
      [
        'portal.chat.set_plan_mode',
        { ...address, planMode: false },
        {
          type: 'chat.patch_tab_settings',
          tabId: CHAT,
          patch: { planMode: false },
        },
      ],
      [
        'portal.chat.set_plugin_selections',
        { ...address, selections },
        {
          type: 'chat.patch_tab_settings',
          tabId: CHAT,
          patch: { pluginSelections: selections },
        },
      ],
      [
        'portal.chat.queue.steer',
        { ...address, entryId: 'queued-1', entryRevision: 2 },
        {
          type: 'chat.steer_queued_message',
          chatId: CHAT,
          queuedMessageId: 'queued-1',
          queuedMessageRevision: 2,
        },
      ],
      [
        'portal.chat.create_tab',
        { ...address, pluginSelections: selections },
        {
          type: 'chat.create_tab',
          tabId: CHAT,
          pluginSelections: selections,
        },
      ],
    ] as const) {
      const sent = await sendDirectWriteCommand(
        session,
        taskStep('settings', type, payload),
        'command-9',
      );
      expect([type, sent.kind]).toEqual([type, 'applied']);
      expect(computer.calls.at(-1)).toEqual({
        channel: 'chat:command',
        args: [
          {
            schemaVersion: 1,
            commandId: 'command-9',
            projectId: WS,
            worktreeId: WT,
            command,
          },
        ],
      });
    }
    expect(computer.violations).toEqual([]);
  });

  it('confirms each queue step from a live re-read and replays the first outcome', async () => {
    const entry = { projectId: WS, worktreeId: WT, chatId: CHAT };
    const cases: Array<{
      name: string;
      type: RemoteControlCommandType;
      text?: string;
      queued: string;
      behavior: FakeComputer['queueBehavior'];
      expected: Record<string, unknown>;
    }> = [
      {
        name: 'cancel, entry gone',
        type: 'portal.chat.queue.cancel',
        queued: 'Run it',
        behavior: 'apply',
        expected: { kind: 'completed', response: { ok: true, entry: 'gone' } },
      },
      {
        name: 'cancel, entry still queued',
        type: 'portal.chat.queue.cancel',
        queued: 'Run it',
        behavior: 'ignore',
        expected: {
          kind: 'failed',
          delivered: true,
          response: { ok: false, entry: 'queued' },
        },
      },
      {
        name: 'edit, new text',
        type: 'portal.chat.queue.edit',
        text: 'Run the tests',
        queued: 'Run it',
        behavior: 'apply',
        expected: {
          kind: 'completed',
          response: { ok: true, entry: 'edited' },
        },
      },
      {
        name: 'edit, text already the same',
        type: 'portal.chat.queue.edit',
        text: 'Run it',
        queued: 'Run it',
        behavior: 'ignore',
        expected: {
          kind: 'completed',
          response: { ok: true, entry: 'edited' },
        },
      },
      {
        name: 'edit, other text',
        type: 'portal.chat.queue.edit',
        text: 'Run the tests',
        queued: 'Run it',
        behavior: 'ignore',
        expected: {
          kind: 'failed',
          delivered: true,
          response: { ok: false, entry: 'queued' },
        },
      },
      {
        name: 'edit, entry gone',
        type: 'portal.chat.queue.edit',
        text: 'Run the tests',
        queued: 'Run it',
        behavior: 'drain',
        expected: {
          kind: 'failed',
          delivered: true,
          response: { ok: false, entry: 'gone' },
        },
      },
      {
        name: 'interrupt, entry gone',
        type: 'portal.chat.queue.force',
        queued: 'Run it',
        behavior: 'apply',
        expected: { kind: 'completed', response: { ok: true, entry: 'gone' } },
      },
      {
        name: 'cancel refused by the computer, entry still queued',
        type: 'portal.chat.queue.cancel',
        queued: 'Run it',
        behavior: 'refuse',
        expected: {
          kind: 'failed',
          delivered: true,
          response: { ok: false, entry: 'queued' },
        },
      },
      {
        name: 'edit refused by the computer, entry still queued',
        type: 'portal.chat.queue.edit',
        text: 'Run the tests',
        queued: 'Run it',
        behavior: 'refuse',
        expected: {
          kind: 'failed',
          delivered: true,
          response: { ok: false, entry: 'queued' },
        },
      },
      {
        name: 'interrupt refused by the computer, entry still queued',
        type: 'portal.chat.queue.force',
        queued: 'Run it',
        behavior: 'refuse',
        expected: {
          kind: 'failed',
          delivered: true,
          response: { ok: false, entry: 'queued' },
        },
      },
      {
        // CAN-8717: the refusal's code is saved, so routes report it as final.
        name: "edit refused because it would run with that computer's trust",
        type: 'portal.chat.queue.edit',
        text: 'Run the tests',
        queued: 'Run it',
        behavior: 'refuse-edit',
        expected: {
          kind: 'failed',
          delivered: true,
          response: {
            ok: false,
            entry: 'queued',
            refusal: 'remote_edit_refused',
          },
        },
      },
      {
        name: 'interrupt refused after the entry left the queue',
        type: 'portal.chat.queue.force',
        queued: 'Run it',
        behavior: 'refuse-gone',
        expected: {
          kind: 'failed',
          delivered: true,
          response: { ok: false, entry: 'gone' },
        },
      },
      {
        // A cancel the computer refused because the row was gone: failed,
        // not completed, since this cancel removed nothing.
        name: 'cancel refused by the computer, entry gone',
        type: 'portal.chat.queue.cancel',
        queued: 'Run it',
        behavior: 'refuse-gone',
        expected: {
          kind: 'failed',
          delivered: true,
          response: { ok: false, entry: 'gone' },
        },
      },
      {
        name: 'interrupt failed after the entry left the queue',
        type: 'portal.chat.queue.force',
        queued: 'Run it',
        behavior: 'fail',
        expected: { kind: 'pending', outcomeUnknown: true },
      },
      {
        name: 'interrupt, entry still queued',
        type: 'portal.chat.queue.force',
        queued: 'Run it',
        behavior: 'ignore',
        expected: {
          kind: 'failed',
          delivered: true,
          response: { ok: false, entry: 'queued' },
        },
      },
    ];
    for (const [index, testCase] of cases.entries()) {
      const computer = new FakeComputer();
      computer.queue = [{ id: 'queued-1', text: testCase.queued }];
      computer.queueBehavior = testCase.behavior;
      const { session } = hostedSession(computer);
      const remote = directRemote(session);
      const context = toolContext();
      const input = taskStep(`queue-${index}`, testCase.type, {
        ...entry,
        entryId: 'queued-1',
        ...(testCase.text === undefined ? {} : { text: testCase.text }),
      });
      const first = await runDirectWriteStep(context, remote, input);
      expect([testCase.name, first]).toEqual([
        testCase.name,
        expect.objectContaining(testCase.expected),
      ]);
      // The queue moves on; a retry replays the saved outcome without a call.
      computer.queue = [];
      const calls = computer.invoked.length;
      expect(await runDirectWriteStep(context, remote, input)).toEqual(first);
      expect([testCase.name, computer.invoked.length]).toEqual([
        testCase.name,
        calls,
      ]);
    }
    // A failed re-read leaves the outcome unknown for good.
    const computer = new FakeComputer();
    computer.queue = [{ id: 'queued-1', text: 'Run it' }];
    const { session } = hostedSession(computer);
    const remote = directRemote(session);
    const context = toolContext();
    computer.disconnectAt = 'desktop:session-snapshot';
    const input = taskStep('queue-unknown', 'portal.chat.queue.cancel', {
      ...entry,
      entryId: 'queued-1',
    });
    const unknown = await runDirectWriteStep(context, remote, input);
    expect(unknown).toMatchObject({ kind: 'pending', outcomeUnknown: true });
    expect(await runDirectWriteStep(context, remote, input)).toMatchObject({
      kind: 'pending',
      outcomeUnknown: true,
    });
    expect(callsTo(computer, 'chat:queue-cancel')).toBe(1);
    // A refusal stays a refusal when the re-read fails (CAN-8532).
    const refusing = new FakeComputer();
    refusing.queue = [{ id: 'queued-1', text: 'Run it' }];
    refusing.queueBehavior = 'refuse';
    refusing.disconnectAt = 'desktop:session-snapshot';
    const refusedRemote = directRemote(hostedSession(refusing).session);
    const refusedContext = toolContext();
    const refusedInput = taskStep('queue-refused', 'portal.chat.queue.force', {
      ...entry,
      entryId: 'queued-1',
    });
    const refused = await runDirectWriteStep(
      refusedContext,
      refusedRemote,
      refusedInput,
    );
    expect(refused).toMatchObject({
      kind: 'failed',
      delivered: true,
      response: { ok: false, entry: 'unknown' },
    });
    expect(
      await runDirectWriteStep(refusedContext, refusedRemote, refusedInput),
    ).toEqual(refused);
    expect(callsTo(refusing, 'chat:queue-force')).toBe(1);
    // A Work Entry's chat is standalone: the re-read finds it there.
    const workEntry = new FakeComputer();
    workEntry.queueChat = 'standalone';
    workEntry.queue = [{ id: 'queued-1', text: 'Run it' }];
    const workEntrySession = hostedSession(workEntry).session;
    expect(
      await runDirectWriteStep(
        toolContext(),
        directRemote(workEntrySession),
        taskStep('queue-work-entry', 'portal.chat.queue.cancel', {
          projectId: COWORK,
          worktreeId: ENTRY,
          chatId: STANDALONE,
          entryId: 'queued-1',
        }),
      ),
    ).toMatchObject({
      kind: 'completed',
      response: { ok: true, entry: 'gone' },
    });
  });
});

// ---------------------------------------------------------------------------
// Admission, ownership and route selection.
// ---------------------------------------------------------------------------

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
    // Hosted MCP is direct only: an unpaired computer needs pairing.
    const unpairedRoute = decideRemoteRoute({
      link: unpaired,
      admission: null,
      origin,
    });
    expect(
      unpairedRoute.kind === 'refused' && unpairedRoute.error.details,
    ).toEqual({ reason: 'pairing_required' });
    // Removal asked for: not paired for agents any more.
    const removing = decideRemoteRoute({
      link: { ...paired, hostedRemovalRequestedAt: new Date(0) },
      admission: null,
      origin,
    });
    expect(removing.kind === 'refused' && removing.error.details).toEqual({
      reason: 'pairing_required',
    });
    // An admission refusal is the refusal itself, never another route.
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

describe('direct task and chat creation', () => {
  it.each(['single-repo', 'multi-repo'] as const)(
    'creates a %s task and sends the first instruction with stable separate IDs',
    async (projectType) => {
      const computer = new FakeComputer();
      computer.projectType = projectType;
      computer.sendDelivery = 'accepted';
      const { session } = hostedSession(computer);
      const remote = directRemote(session);
      const context = toolContext();
      const { projectId } = await directIds(context, remote);
      const input = {
        host: remote.hostCode,
        projectId,
        idempotencyKey: 'create-task',
        chat: {
          prompt: 'Research the implementation',
          settings: { model: 'model-a', planMode: true },
        },
      };
      const result = await connectedTaskCreateRoute.connected(
        input,
        context,
        remote,
      );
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
      const writes = computer.invoked.filter((channel) =>
        [
          'worktree:create',
          'workspace:create-worktree',
          'chat:command',
        ].includes(channel),
      );
      expect(writes).toHaveLength(3);
      expect(
        await connectedTaskCreateRoute.connected(input, context, remote),
      ).toEqual(result);
      expect(
        await connectedTaskCreateRoute.connected(
          { ...input, chat: { prompt: 'Changed' } },
          context,
          remote,
        ),
      ).toMatchObject({ ok: false, error: { code: 'idempotency_conflict' } });
      expect(
        computer.invoked.filter((channel) =>
          [
            'worktree:create',
            'workspace:create-worktree',
            'chat:command',
          ].includes(channel),
        ),
      ).toEqual(writes);
      expect(computer.violations).toEqual([]);
    },
  );

  it('creates an empty task and creates a chat separately, with or without a prompt', async () => {
    const computer = new FakeComputer();
    const { session } = hostedSession(computer);
    const remote = directRemote(session);
    const context = toolContext();
    const { projectId, taskId } = await directIds(context, remote);
    expect(
      await connectedTaskCreateRoute.connected(
        { host: remote.hostCode, projectId, idempotencyKey: 'empty' },
        context,
        remote,
      ),
    ).toMatchObject({ ok: true, output: { chatId: null } });
    expect(
      computer.invoked.filter((channel) => channel === 'chat:command'),
    ).toHaveLength(0);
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
    const computer = new FakeComputer();
    const { session } = hostedSession(computer);
    const remote = directRemote(session);
    const context = toolContext();
    const { projectId } = await directIds(context, remote);
    for (const fields of [
      { title: 'Title' },
      { group: { name: 'Group' } },
      { from: { kind: 'branch' as const, target: 'main' } },
      { chat: { prompt: 'Run', settings: { speed: 'fast' as const } } },
    ]) {
      expect(
        await connectedTaskCreateRoute.connected(
          {
            host: remote.hostCode,
            projectId,
            idempotencyKey: 'unsupported',
            ...fields,
          },
          context,
          remote,
        ),
      ).toMatchObject({ ok: false, error: { code: 'capability_missing' } });
    }
    expect(computer.invoked).toEqual([]);
  });
});

describe('direct creation recovery and scope', () => {
  it.each([false, true])(
    'creates a Work Entry with prompt=%s using separately recorded entry and chat writes',
    async (withPrompt) => {
      const computer = new FakeComputer();
      const { session } = hostedSession(computer);
      const remote = directRemote(session);
      const context = toolContext();
      const ids = await mintRemoteEntityIds(context, remote, {
        entityKind: 'PROJECT',
        parentNamespace: PROJECT_NAMESPACE,
        localIds: [COWORK],
      });
      const projectId = ids.get(COWORK);
      if (projectId === undefined) throw new Error('No project ID');
      const input = {
        host: remote.hostCode,
        projectId,
        idempotencyKey: 'entry-create',
        ...(withPrompt
          ? {
              chat: {
                prompt: 'Research',
                settings: { model: 'model-a', planMode: true },
              },
            }
          : {}),
      };
      const result = await connectedTaskCreateRoute.connected(
        input,
        context,
        remote,
      );
      expect(result).toMatchObject({
        ok: true,
        output: {
          taskId: expect.any(String),
          chatId: withPrompt ? expect.any(String) : null,
        },
      });
      expect(
        computer.calls.filter((call) => call.channel === 'work-entries:create'),
      ).toHaveLength(1);
      expect(
        computer.calls.filter((call) => call.channel === 'chat:command'),
      ).toHaveLength(withPrompt ? 2 : 0);
      expect(
        await connectedTaskCreateRoute.connected(input, context, remote),
      ).toEqual(result);
      expect(
        computer.calls.filter((call) => call.channel === 'work-entries:create'),
      ).toHaveLength(1);
    },
  );

  it.each(['complete', 'recovery-required'] as const)(
    'resumes pending checkout setup as %s without recreating it',
    async (state) => {
      const computer = new FakeComputer();
      computer.setupPhase = 'git-pending';
      computer.createdReadiness = 'pending';
      const { session } = hostedSession(computer);
      const remote = directRemote(session);
      const context = toolContext();
      const { projectId } = await directIds(context, remote);
      const input = {
        host: remote.hostCode,
        projectId,
        idempotencyKey: 'setup',
        from: { kind: 'base_branch' as const, target: 'develop' },
        chat: { prompt: 'Develop a fix' },
      };
      const first = await connectedTaskCreateRoute.connected(
        input,
        context,
        remote,
      );
      expect(first).toMatchObject({
        ok: false,
        error: {
          code: 'host_in_progress',
          details: { task_id: expect.any(String) },
        },
      });
      expect(
        computer.invoked.filter((channel) => channel === 'chat:command'),
      ).toHaveLength(0);
      expect(
        computer.calls.find((call) => call.channel === 'worktree:create')
          ?.args[0],
      ).toMatchObject({ baseBranch: 'develop' });
      computer.createdReadiness = state;
      // A fresh per-call session and context model a server restart with durable receipts.
      const freshRemote = directRemote(hostedSession(computer).session);
      const result = await connectedTaskCreateRoute.connected(
        input,
        toolContext(),
        freshRemote,
      );
      expect(result).toMatchObject({
        ok: true,
        output: {
          setup: state === 'complete' ? 'ready' : 'failed',
          chatId: state === 'complete' ? expect.any(String) : null,
        },
      });
      if (result.ok && !first.ok)
        expect(result.output.taskId).toBe(first.error.details?.task_id);
      if (result.ok && state !== 'complete')
        expect(result.text).toContain('setup failed. No chat was created.');
      expect(
        computer.invoked.filter((channel) => channel === 'worktree:create'),
      ).toHaveLength(1);
      expect(
        computer.invoked.filter((channel) => channel === 'chat:command'),
      ).toHaveLength(state === 'complete' ? 2 : 0);
    },
  );

  it.each(['worktree:create', 'chat:command'])(
    'does not replay an uncertain %s after reconnect',
    async (channel) => {
      const computer = new FakeComputer();
      const remote = directRemote(hostedSession(computer).session);
      const context = toolContext();
      const { projectId } = await directIds(context, remote);
      const input = {
        host: remote.hostCode,
        projectId,
        idempotencyKey: 'disconnect',
        chat: { prompt: 'Develop' },
      };
      computer.disconnectAt = channel;
      const first = await connectedTaskCreateRoute.connected(
        input,
        context,
        remote,
      );
      expect(first).toMatchObject({
        ok: false,
        error: { code: 'host_outcome_unknown' },
      });
      if (channel === 'chat:command')
        expect(!first.ok && first.error.details?.task_id).toEqual(
          expect.any(String),
        );
      const before = computer.invoked.filter(
        (value) => value === channel,
      ).length;
      expect(
        await connectedTaskCreateRoute.connected(
          input,
          toolContext(),
          directRemote(hostedSession(computer).session),
        ),
      ).toMatchObject({ ok: false, error: { code: 'host_outcome_unknown' } });
      expect(
        computer.invoked.filter((value) => value === channel),
      ).toHaveLength(before);
      expect(
        computer.invoked.filter((value) => value === 'worktree:create'),
      ).toHaveLength(1);
    },
  );

  it('refuses another project and an offline host before writing', async () => {
    const computer = new FakeComputer();
    const remote = directRemote(hostedSession(computer).session);
    const context = toolContext();
    const { projectId } = await directIds(context, remote);
    expect(
      await connectedTaskCreateRoute.connected(
        {
          host: remote.hostCode,
          projectId: randomUUID(),
          idempotencyKey: 'wrong-project',
        },
        context,
        remote,
      ),
    ).toMatchObject({ ok: false, error: { code: 'not_found' } });
    const offline = {
      ...remote,
      connection: 'inactive' as const,
      direct: { ...remote.direct!, online: false },
    };
    expect(
      await connectedTaskCreateRoute.connected(
        { host: remote.hostCode, projectId, idempotencyKey: 'offline' },
        context,
        offline,
      ),
    ).toMatchObject({ ok: false });
    expect(
      computer.invoked.filter((channel) => channel === 'worktree:create'),
    ).toHaveLength(0);
  });
});

it('returns both known IDs after a dropped initial send and never resends', async () => {
  const computer = new FakeComputer();
  computer.disconnectCommand = 'chat.send_message';
  const remote = directRemote(hostedSession(computer).session);
  const context = toolContext();
  const { projectId } = await directIds(context, remote);
  const input = {
    host: remote.hostCode,
    projectId,
    idempotencyKey: 'send-lost',
    chat: { prompt: 'Research' },
  };
  const first = await connectedTaskCreateRoute.connected(
    input,
    context,
    remote,
  );
  expect(first).toMatchObject({
    ok: false,
    error: {
      code: 'host_outcome_unknown',
      details: { task_id: expect.any(String), chat_id: expect.any(String) },
    },
  });
  expect(
    await connectedTaskCreateRoute.connected(
      input,
      toolContext(),
      directRemote(hostedSession(computer).session),
    ),
  ).toMatchObject({ ok: false, error: { code: 'host_outcome_unknown' } });
  expect(
    computer.invoked.filter((channel) => channel === 'chat:command'),
  ).toHaveLength(2);
});

it('adds a chat to an existing Work Entry without creating another entry', async () => {
  const computer = new FakeComputer();
  const remote = directRemote(hostedSession(computer).session);
  const context = toolContext();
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

describe('direct checkout readiness', () => {
  const ref = { projectId: 'p', worktreeId: 'w' };
  function readiness(reply: unknown) {
    const transport: RemoteIpcTransport = {
      invoke: async () => reply,
      send: () => undefined,
      on: () => () => undefined,
    };
    return createHostedHostOperations(transport).worktreeSetup(ref);
  }
  const listing = (worktrees: unknown[], stale?: true) => ({
    ...(stale === undefined ? {} : { stale }),
    items: [{ id: 'p', worktrees }],
  });
  // Protocol 29 rows: the ID is `uuid`, and the name is not an ID.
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
    // Hosts before protocol 29 key rows by `id`, their name.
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

  async function pendingCreate(key: string, chat = true) {
    const computer = new FakeComputer();
    computer.setupPhase = 'git-pending';
    computer.createdReadiness = 'pending';
    const remote = directRemote(hostedSession(computer).session);
    const context = toolContext();
    const { projectId } = await directIds(context, remote);
    const input = {
      host: remote.hostCode,
      projectId,
      idempotencyKey: key,
      ...(chat ? { chat: { prompt: 'Develop' } } : {}),
    };
    const first = await connectedTaskCreateRoute.connected(
      input,
      context,
      remote,
    );
    return { computer, remote, context, input, first };
  }
  const retry = (
    computer: FakeComputer,
    input: Parameters<typeof connectedTaskCreateRoute.connected>[0],
  ) =>
    connectedTaskCreateRoute.connected(
      input,
      toolContext(),
      directRemote(hostedSession(computer).session),
    );

  it('says a same-key retry sends the first instruction', async () => {
    const { first } = await pendingCreate('message');
    expect(first).toMatchObject({
      ok: false,
      error: {
        code: 'host_in_progress',
        message: expect.stringContaining('send the first instruction'),
      },
    });
  });

  it('keeps a failed readiness read retryable with its task ID', async () => {
    const { computer, input, first } = await pendingCreate('read-fail');
    const taskId = !first.ok ? first.error.details?.task_id : undefined;
    expect(taskId).toEqual(expect.any(String));
    computer.disconnectAt = 'projects:load';
    expect(await retry(computer, input)).toMatchObject({
      ok: false,
      error: {
        code: 'host_in_progress',
        receiptId: expect.any(String),
        details: { task_id: taskId },
      },
    });
    computer.createdReadiness = 'complete';
    expect(await retry(computer, input)).toMatchObject({
      ok: true,
      output: { taskId, chatId: expect.any(String) },
    });
    expect(
      computer.invoked.filter((channel) => channel === 'worktree:create'),
    ).toHaveLength(1);
  });

  it('does not settle a worktree a fresh read no longer lists', async () => {
    const { computer, input } = await pendingCreate('missing');
    computer.createdRowListed = false;
    expect(await retry(computer, input)).toMatchObject({
      ok: false,
      error: { code: 'failed_precondition' },
    });
    computer.createdRowListed = true;
    computer.createdReadiness = 'complete';
    expect(await retry(computer, input)).toMatchObject({
      ok: true,
      output: { chatId: expect.any(String) },
    });
    expect(
      computer.invoked.filter((channel) => channel === 'chat:command'),
    ).toHaveLength(2);
  });

  it("settles a pending create from an older host's id-keyed rows", async () => {
    const { computer, input } = await pendingCreate('legacy-rows');
    computer.legacyWorktreeRows = true;
    computer.createdReadiness = 'complete';
    expect(await retry(computer, input)).toMatchObject({
      ok: true,
      output: { chatId: expect.any(String) },
    });
    expect(
      computer.invoked.filter((channel) => channel === 'chat:command'),
    ).toHaveLength(2);
  });

  it('returns an empty create with its pending setup, as Portal does', async () => {
    const { first } = await pendingCreate('empty-pending', false);
    expect(first).toMatchObject({
      ok: true,
      output: { chatId: null, setup: 'pending' },
    });
  });

  it('replays a stored result before any capability refusal', async () => {
    const computer = new FakeComputer();
    const remote = directRemote(hostedSession(computer).session);
    const context = toolContext();
    const { projectId } = await directIds(context, remote);
    const stored = await connectedTaskCreateRoute.connected(
      { host: remote.hostCode, projectId, idempotencyKey: 'stored' },
      context,
      remote,
    );
    if (!stored.ok) throw new Error(JSON.stringify(stored.error));
    // A key first used over Portal with options this route refuses.
    mockSeededReplays.set('titled', mockClaims.get('stored')?.result);
    expect(
      await connectedTaskCreateRoute.connected(
        {
          host: remote.hostCode,
          projectId,
          idempotencyKey: 'titled',
          title: 'Created over Portal',
        },
        context,
        remote,
      ),
    ).toMatchObject({ ok: true, output: { taskId: stored.output.taskId } });
  });
});

// CAN-3798: projects:load gains an optional revisions map. This reader was
// written before it, and decodes a reply that carries one as before.
describe('a projects:load reply with revisions (CAN-3798)', () => {
  const ref = { projectId: 'p', worktreeId: 'w' };
  function readiness(reply: unknown) {
    const transport: RemoteIpcTransport = {
      invoke: async () => reply,
      send: () => undefined,
      on: () => () => undefined,
    };
    return createHostedHostOperations(transport).worktreeSetup(ref);
  }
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
