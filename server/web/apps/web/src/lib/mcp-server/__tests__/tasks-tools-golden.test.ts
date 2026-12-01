import type { ConnectionPolicy } from '@/lib/oauth-server/contract';

const CONNECTED_HOST = '0123456789';
const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const TASK_ID = '22222222-2222-4222-8222-222222222222';
const CHAT_ID = '33333333-3333-4333-8333-333333333333';
const LOCAL_TASK_ID = 'local-worktree';
const LOCAL_CHAT_ID = 'local-chat';
const MESSAGE_ID = '44444444-4444-4444-8444-444444444444';
const MANAGED_TASK_ID = '55555555-5555-4555-8555-555555555555';
const USER_ID = '88888888-8888-4888-8888-888888888888';
const PLUGIN_ITEM_ID = 'eeeeeeee-1111-4111-8111-111111111111';
const QUEUED_EDIT_ID = 'eeeeeeee-2222-4222-8222-222222222222';
const QUEUED_CANCEL_ID = 'eeeeeeee-3333-4333-8333-333333333333';
const COWORK_PROJECT_ID = 'eeeeeeee-4444-4444-8444-444444444444';
const SESSION_ID = 'golden-session';
const TOKEN = `camcp_at_${'A'.repeat(43)}`;
let FIXED_NOW = new Date();

const remoteEntityRows: Array<Record<string, unknown>> = [];
const cloudEntityRows: Array<Record<string, unknown>> = [];
const cloudChatRows = new Map<string, Record<string, unknown>>();
const cloudTurnRows = new Map<string, Record<string, unknown>>();
/** Managed Work Entry owner chats listed by task_list, newest first. */
const listedManagedChatIds: string[] = [];
/** Each listed managed chat's Core session, and the sessions with a turn. */
const managedChatSessions = new Map<string, string>();
const activeManagedSessions = new Set<string>();
type CloudReceiptRow = {
  argumentsHash: string;
  status: 'PENDING' | 'COMPLETED';
  resultJson: unknown;
  claimToken: string;
  claimIsLive: boolean;
};
const cloudReceipts = new Map<string, CloudReceiptRow>();
const toolCursorRows: Array<{
  externalId: string;
  agentConnectionId: unknown;
  toolName: unknown;
  bindingHash: unknown;
  payload: unknown;
  expiresAt: Date;
}> = [];
const pendingActionRows = new Map<number, Record<string, unknown>>();
let nextPendingActionId = 1;
const PENDING_ACTION_ID = '77777777-7777-4777-8777-777777777777';
const savedFeatureEnvironment = new Map<string, string | undefined>();
const mockCoreFacade = {
  getAgentSession: jest.fn(),
  getAgentConversation: jest.fn(),
  listAgentSessionInteractions: jest.fn(),
  listSessionEvents: jest.fn(),
  listAgentSessionTasks: jest.fn(),
};

const mockPrisma = {
  $transaction: jest.fn(),
  $queryRaw: jest.fn(),
  $executeRaw: jest.fn(),
  agentConnectionToken: { findUnique: jest.fn() },
  agentConnection: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    updateMany: jest.fn(),
  },
  agentConnectionEvent: { create: jest.fn() },
  agentToolCursor: { create: jest.fn(), findFirst: jest.fn() },
  agentPendingAction: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  agentCloudWriteReceipt: { findFirst: jest.fn(), updateMany: jest.fn() },
  agentRemoteIdentity: {
    findFirst: jest.fn(),
    findMany: jest.fn(),
    updateMany: jest.fn(),
  },
  agentRemoteEntityIdentity: {
    findFirst: jest.fn(),
    findMany: jest.fn(),
    createMany: jest.fn(),
  },
  agentRemoteTaskOrigin: { findFirst: jest.fn(), upsert: jest.fn() },
  agentCloudEntityIdentity: {
    findFirst: jest.fn(),
    findMany: jest.fn(),
    createMany: jest.fn(),
  },
  agentCloudTurnProvenance: {
    findMany: jest.fn(),
    upsert: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
  },
  cloudChat: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
  },
  cloudWorktree: { findUnique: jest.fn(), findMany: jest.fn() },
  brand: { findUnique: jest.fn() },
  organization: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn() },
  user: { findUnique: jest.fn() },
  cloudAgentWatcher: { count: jest.fn() },
  organizationUser: { findFirst: jest.fn(), findMany: jest.fn() },
  organizationTeamUser: { findMany: jest.fn() },
  organizationConfig: { findMany: jest.fn() },
  agentConnectionOrganizationAccess: { findMany: jest.fn() },
};

const mockRelayDevice = 'golden-relay-device';

/**
 * The paired computer behind the connected host, over the direct protocol
 * (CAN-5986). It answers only hosted allowlist channels and records every
 * call, so a test sees what reached the computer.
 */
class GoldenComputer {
  readonly invoked: string[] = [];
  readonly violations: string[] = [];
  readonly commands: Array<Record<string, unknown>> = [];
  projects: Array<{
    localId: string;
    name: string;
    worktreeId: string;
    branch: string;
    type?: 'single-repo' | 'cowork';
  }> = [
    {
      localId: PROJECT_ID,
      name: 'Golden project',
      worktreeId: LOCAL_TASK_ID,
      branch: 'golden-task',
    },
  ];
  /** Chats in the golden task's worktree, by host-local chat ID. */
  readonly chats = new Set<string>([LOCAL_CHAT_ID]);
  /** Each chat's reported model catalog, when it has one. */
  readonly chatModels = new Map<string, Array<Record<string, unknown>>>();
  /** What the computer answers for a provider usage-limits read. */
  usageLimits: unknown = undefined;
  /** Every allowed call's argument, in order. */
  readonly calls: Array<{ channel: string; arg: unknown }> = [];
  /** The golden project's sidebar groups; left out of the snapshot when null. */
  groups: Array<Record<string, unknown>> | null = [];
  /** The golden chat's queued messages, as its summary projects them. */
  queue: Array<Record<string, unknown>> = [];
  /** Whether the queue channels apply a change or (still resolving) ignore it. */
  queueBehavior: 'apply' | 'ignore' = 'apply';
  /** The golden chat's plugin selections, as its summary projects them. */
  pluginSelectionsDetail: Record<string, unknown> | undefined = undefined;
  pluginCatalog: unknown = {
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
  branchTargets: unknown = {
    supported: true,
    branches: [
      {
        name: 'main',
        isRemote: false,
        isCurrent: false,
        isUsedByWorktree: false,
        hasLocalRef: true,
        hasRemoteRef: true,
      },
      {
        name: 'golden-task',
        isRemote: false,
        isCurrent: false,
        isUsedByWorktree: true,
        hasLocalRef: true,
        hasRemoteRef: false,
      },
    ],
    defaultBranch: 'main',
  };
  activityEntities: unknown = {
    entities: [
      {
        entityType: 'hook_descriptor',
        localId: 'hook-lint',
        payload: {
          workspaceLocalId: PROJECT_ID,
          worktreeLocalId: LOCAL_TASK_ID,
          hookKey: 'lint',
          name: 'Lint',
          triggerName: 'on-commit',
          paused: false,
        },
      },
    ],
  };
  /** Refuses the next call to each channel as a computer without it does. */
  readonly unavailable = new Set<string>();
  /** Fails every call to these channels. */
  readonly failing = new Set<string>();
  /** Answers these channels with a reply of the wrong shape. */
  readonly malformed = new Set<string>();
  /** More chat summaries, with their status facts, in any listed project. */
  readonly extraChats: Array<Record<string, unknown>> = [];
  /** Whether relay presence reports the computer. */
  online = true;
  /** Whether it refuses the host-wide chat-summaries snapshot. */
  refuseHostWideSummaries = false;

  invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    this.invoked.push(channel);
    if (
      !HOSTED_CONTROLLER_CHANNELS.includes(channel) ||
      !hostedInvocationAllowed(channel, args)
    ) {
      this.violations.push(channel);
      return Promise.reject(new Error(`Refused ${channel}`));
    }
    this.calls.push({ channel, arg: args[0] });
    if (this.unavailable.delete(channel)) {
      return Promise.reject(
        Object.assign(new Error(`Unavailable ${channel}`), {
          code: 'remote_channel_unavailable',
        }),
      );
    }
    if (this.failing.has(channel)) {
      return Promise.reject(new Error(`Failed ${channel}`));
    }
    if (this.malformed.has(channel)) return Promise.resolve({ bogus: true });
    return Promise.resolve(this.reply(channel, args[0]));
  }

  /** The arguments of each call to one channel, in order. */
  argsFor(channel: string): unknown[] {
    return this.calls
      .filter((call) => call.channel === channel)
      .map((call) => call.arg);
  }

  send(channel: string): void {
    this.violations.push(`send:${channel}`);
  }

  on(channel: string): () => void {
    if (!HOSTED_CONTROLLER_CHANNELS.includes(channel)) {
      this.violations.push(`on:${channel}`);
    }
    return () => undefined;
  }

  /** The chat command types the computer received, in order. */
  chatCommands(): unknown[] {
    return this.commands.map((command) => command.type);
  }

  private snapshot(arg: unknown): Record<string, unknown> {
    const args = isRecord(arg) ? arg : {};
    if (
      this.refuseHostWideSummaries &&
      args.includeChatSummaries === true &&
      typeof args.workspaceLocalId !== 'string'
    ) {
      throw new Error('Untargeted chat summaries are unavailable.');
    }
    const scoped =
      typeof args.workspaceLocalId === 'string'
        ? args.workspaceLocalId
        : undefined;
    const projects = this.projects.filter(
      (project) => scoped === undefined || project.localId === scoped,
    );
    return {
      workspaces: projects.map((project) => ({
        localId: project.localId,
        name: project.name,
        type: project.type ?? 'single-repo',
        ...(project.localId === PROJECT_ID && this.groups !== null
          ? { itemGroups: this.groups }
          : {}),
      })),
      worktrees: projects
        .filter((project) => project.type !== 'cowork')
        .map((project) => ({
          localId: project.worktreeId,
          workspaceLocalId: project.localId,
          branch: project.branch,
        })),
      chatSummaries:
        args.includeChatSummaries !== true
          ? []
          : [
              ...(projects.some((project) => project.localId === PROJECT_ID)
                ? [...this.chats].map((chatId) => ({
                    localId: chatId,
                    chatId,
                    scope: 'worktree',
                    workspaceLocalId: PROJECT_ID,
                    worktreeLocalId: LOCAL_TASK_ID,
                    title: 'Connected task chat',
                    ...(this.chatModels.has(chatId)
                      ? { availableModels: this.chatModels.get(chatId) }
                      : {}),
                    ...(chatId === LOCAL_CHAT_ID && this.queue.length > 0
                      ? {
                          queuedMessages: this.queue.map((entry) => ({
                            origin: 'desktop',
                            enqueuedAtMs: 1,
                            ...entry,
                          })),
                        }
                      : {}),
                    ...(chatId === LOCAL_CHAT_ID &&
                    this.pluginSelectionsDetail !== undefined
                      ? { pluginSelectionsDetail: this.pluginSelectionsDetail }
                      : {}),
                  }))
                : []),
              ...this.extraChats.filter((chat) =>
                projects.some(
                  (project) => project.localId === chat.workspaceLocalId,
                ),
              ),
            ],
      standaloneChats: [],
    };
  }

  private reply(channel: string, arg: unknown): unknown {
    switch (channel) {
      case 'desktop:session-snapshot':
        return this.snapshot(arg);
      case 'desktop:session-snapshot-invalidate':
        return undefined;
      case 'chat:get-transcript-page':
        return { messages: [], transcriptRevision: 1 };
      case 'projects:load':
        return {
          items: this.projects.map((project) => ({
            id: project.localId,
            type: project.type ?? 'single-repo',
            repoPath: `/repos/${project.localId}`,
            worktrees: [
              {
                uuid: project.worktreeId,
                displayName: 'otter',
                creation: { state: 'complete' },
              },
            ],
          })),
        };
      case 'worktree:create':
        return { id: LOCAL_TASK_ID, branchName: 'agent/task' };
      case 'provider-usage:limits-get':
        return this.usageLimits;
      case 'plugin-catalog:list':
        return this.pluginCatalog;
      case 'home:list-branch-targets':
        return this.branchTargets;
      case 'worktree:activity-entities':
        return this.activityEntities;
      case 'hook:change-pause': {
        const request = isRecord(arg) ? arg : {};
        return {
          ok: true,
          pausedHookKeys: request.kind === 'pause' ? ['lint'] : [],
        };
      }
      case 'chat:queue-cancel':
      case 'chat:queue-edit':
      case 'chat:queue-force': {
        const request = isRecord(arg) ? arg : {};
        if (this.queueBehavior === 'ignore') return undefined;
        this.queue =
          channel === 'chat:queue-edit'
            ? this.queue.map((entry) =>
                entry.id === request.entryId
                  ? { ...entry, text: request.text }
                  : entry,
              )
            : this.queue.filter((entry) => entry.id !== request.entryId);
        return undefined;
      }
      case 'worktree:set-label':
      case 'worktree:set-hidden':
      case 'worktree:set-tracked-base-branch':
      case 'work-entries:update':
      case 'sidebar-item-groups:move-item':
        return undefined;
      case 'sidebar-item-groups:create': {
        const request = isRecord(arg) ? arg : {};
        return {
          id: 'grp-created',
          name: request.name,
          color: request.color ?? 'neutral',
          collapsed: false,
          memberIds: [request.itemId],
        };
      }
      case HOSTED_CHAT_COMMAND_CHANNEL: {
        const envelope = isRecord(arg) ? arg : {};
        const command = isRecord(envelope.command) ? envelope.command : {};
        this.commands.push(command);
        const chatId = command.chatId ?? command.tabId;
        if (command.type === 'chat.create_tab' && typeof chatId === 'string') {
          this.chats.add(chatId);
        }
        return {
          commandId: envelope.commandId,
          revision: 1,
          outcome: 'applied',
          entityId: chatId,
          messageId: command.userMessageId,
          ...(command.type === 'chat.send_message'
            ? { delivery: 'accepted' }
            : {}),
        };
      }
      default:
        throw new Error(`No reply for ${channel}`);
    }
  }
}

const mockComputer: { current: GoldenComputer } = {
  current: new GoldenComputer(),
};
const mockHostedUser = {
  id: 1,
  externalId: USER_ID,
  email: 'golden@example.test',
  name: 'Golden',
  role: 'USER',
  status: 'ACTIVE',
  isAnonymous: false,
  isServiceAccount: false,
  organizationExternalIds: [],
  personalOrganizationExternalId: null,
  organizationTeamExternalIds: [],
};

const mockGetOwnedWorkspace = jest.fn();
const mockGetOwnedChat = jest.fn();
const mockCreateCloudChatForActor = jest.fn();
const mockSendCloudConversationTurnForActor = jest.fn();
const mockReadManagedChatFields = jest.fn();
const mockResolveManagedChatModelFacts = jest.fn();
const mockSetManagedChatThinkingLevel = jest.fn();
const mockGetOwnedRepositoryWorkspace = jest.fn();
const mockCreateCloudWorktree = jest.fn();
const mockGetCloudWorktreeCreation = jest.fn();

jest.mock('@/lib/prisma', () => ({ prisma: mockPrisma }));
// Managed task reads read sidebar groups; the listed tasks are in none.
jest.mock('@/lib/cloud/cloud-item-group-service', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-item-group-service'),
  cloudItemGroups: async () => ({ revision: 0, groups: [] }),
}));
// Cloud pipeline runs (CAN-6340) reach the web core in process; its
// operations are faked here by method, as a client would see them.
const CLOUD_RUN_ID = '66666666-6666-4666-8666-666666666666';
const CLOUD_PIPELINE_ID =
  'shared:canopy-cloud:77777777-7777-4777-8777-777777777777';
const mockCloudRuns = new Map<string, Record<string, unknown>>();
const mockCallWebCoreOperation = jest.fn();
async function fakeWebCoreOperation(
  _session: unknown,
  method: string,
  params: unknown,
): Promise<unknown> {
  {
    const args = isRecord(params) ? params : {};
    const run = mockCloudRuns.get(CLOUD_RUN_ID);
    switch (method) {
      case 'core.pipeline.execution.start':
        mockCloudRuns.set(CLOUD_RUN_ID, {
          executionId: CLOUD_RUN_ID,
          pipelineId: args.definitionId,
          name: 'Nightly report',
          status: 'running',
          runScope: 'global',
          definitionSource: 'shared',
          owner: args.owner,
          workspaceId: null,
          worktreeId: null,
          parentExecutionId: null,
          startedAt: FIXED_NOW.toISOString(),
          completedAt: null,
          pendingPauseCount: 0,
          error: null,
        });
        return {
          operation: { operationId: CLOUD_RUN_ID },
          statusReason: null,
          admission: 'admitted',
          replayed: false,
        };
      case 'worker.pipeline.execution.get':
        if (run === undefined || args.executionId !== CLOUD_RUN_ID)
          throw new (jest.requireActual<
            typeof import('@/lib/web-core/operations')
          >('@/lib/web-core/operations').WebCoreError)({
            kind: 'not_found',
            message: 'The run was not found.',
            retry: { kind: 'never' },
          });
        return { execution: run };
      case 'worker.pipeline.execution.list':
        return {
          executions: run === undefined ? [] : [{ execution: run }],
          nextCursor: null,
        };
      case 'worker.pipeline.execution.cancel': {
        const cancelled = {
          ...run,
          status: 'cancelled',
          completedAt: FIXED_NOW.toISOString(),
        };
        mockCloudRuns.set(CLOUD_RUN_ID, cancelled);
        return { execution: cancelled };
      }
      default:
        throw new Error(`Unexpected web core call ${method}`);
    }
  }
}
const mockFindRunReceipt = jest.fn();
jest.mock('@/lib/web-core/run-records', () => ({
  WEB_CORE_PIPELINE_RUN_KIND: 'core.pipeline.run',
  findWebCoreOperationByReceipt: (...args: [unknown]) =>
    mockFindRunReceipt(...args),
}));
jest.mock('@/lib/web-core/in-process', () => ({
  agentConnectionWebCoreSession: async () => ({
    principalId: `user:${USER_ID}`,
    brandId: 'canopy',
  }),
  servedWebCoreOperation: async () => ({}),
  callWebCoreOperation: (...args: [unknown, string, unknown]) =>
    mockCallWebCoreOperation(...args),
}));
// The unrelated registry org-member-get -> plan-web-session/auth-gate chain imports Better Auth native ESM, which CJS Jest cannot parse.
jest.mock('@/lib/auth', () => ({ auth: { api: { getSession: jest.fn() } } }));
// Connected hosts are reached directly (CAN-5986): the pooled session's
// transport is the fake computer, and admission always allows.
jest.mock('@/lib/mcp-server/remotes/direct/runtime', () => ({
  getHostedRemoteRuntime: () => ({
    pool: {
      checkout: async () => ({
        ok: true,
        transport: mockComputer.current,
        onClosed: () => () => undefined,
        release: () => undefined,
      }),
      closeTarget: () => undefined,
    },
    observeComputers: async () =>
      mockComputer.current.online
        ? [
            {
              deviceId: mockRelayDevice,
              name: 'Golden host',
              platform: 'darwin',
              appVersion: '1.0.0',
            },
          ]
        : [],
  }),
}));
jest.mock('@/lib/mcp-server/remotes/direct/admission-user', () => ({
  loadHostedAdmissionUser: async () => mockHostedUser,
}));
jest.mock('@/lib/device-relay/hosted-token', () => ({
  ...jest.requireActual('@/lib/device-relay/hosted-token'),
  checkHostedRemoteControlAdmission: async () => null,
}));
jest.mock('@/lib/cloud/cloud-service', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-service'),
  getOwnedWorkspace: (...args: unknown[]) => mockGetOwnedWorkspace(...args),
  getOwnedChat: (...args: unknown[]) => mockGetOwnedChat(...args),
  getOwnedRepositoryWorkspace: (...args: unknown[]) =>
    mockGetOwnedRepositoryWorkspace(...args),
}));
jest.mock('@/lib/cloud/cloud-worktrees', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-worktrees'),
  createCloudWorktree: (...args: unknown[]) => mockCreateCloudWorktree(...args),
  getCloudWorktreeCreation: (...args: unknown[]) =>
    mockGetCloudWorktreeCreation(...args),
}));
jest.mock('@/lib/cloud/cloud-chat-create-for-actor', () => ({
  createCloudChatForActor: (...args: unknown[]) =>
    mockCreateCloudChatForActor(...args),
}));
jest.mock('@/lib/cloud/cloud-conversation-turn-for-actor', () => ({
  sendCloudConversationTurnForActor: (...args: unknown[]) =>
    mockSendCloudConversationTurnForActor(...args),
}));
jest.mock('@/lib/cloud/managed-setters', () => ({
  ...jest.requireActual('@/lib/cloud/managed-setters'),
  readManagedChatFields: (...args: unknown[]) =>
    mockReadManagedChatFields(...args),
  resolveManagedChatModelFacts: (...args: unknown[]) =>
    mockResolveManagedChatModelFacts(...args),
  setManagedChatThinkingLevel: (...args: unknown[]) =>
    mockSetManagedChatThinkingLevel(...args),
}));
jest.mock('@/lib/agentic-core/core-facade', () => ({
  CoreApiError: class extends Error {},
  getCoreFacade: () => mockCoreFacade,
}));
import {
  HOSTED_CHAT_COMMAND_CHANNEL,
  HOSTED_CONTROLLER_CHANNELS,
  hostedInvocationAllowed,
} from '@canopy/protocol/remote-control/channels';
import { createHash, randomUUID } from 'node:crypto';
import { hashCredential } from '@/lib/oauth-server/credentials';
import { oauthServerIdentityFor } from '@/lib/oauth-server/issuer';

let handleEndpointRequest: typeof import('@/lib/mcp-server/endpoint').handleMcpEndpointRequest =
  async () => new Response();

const policy: ConnectionPolicy = {
  schemaVersion: 3,
  groups: { account: 'read', tasks: 'write' },
  tools: { disabled: [], enabledDefaultOff: ['file_list', 'file_read'] },
  organizations: { mode: 'all', organizationIds: [], overrides: [] },
  hosts: {
    managed: true,
    connected: { mode: 'all', remoteIds: [] },
    exposeNames: false,
  },
  projects: { mode: 'all', targets: [] },
  confirmation: {
    membership: 'act',
    sharing: 'act',
    content: 'act',
    task: 'act',
    pipeline: 'act',
    destructive: 'ask_first',
    profile: 'act',
    settings: 'act',
  },
  limits: {
    callsPerMinute: 60,
    tasksPerHour: 10,
    emailPerHour: 10,
    liveReadsPerMinute: 6,
    aiCreditCeiling: null,
  },
  duration: { expiresAt: null },
};

const connectionExternalId = 'aaaaaaaa-1111-4111-8111-111111111111';
const organizationExternalId = 'bbbbbbbb-3333-4333-8333-333333333333';
const userRow = {
  id: 1,
  externalId: USER_ID,
  name: 'Golden',
  email: 'golden@example.test',
  emailVerified: true,
  image: null,
  role: 'USER',
  status: 'ACTIVE',
  isAnonymous: false,
  isServiceAccount: false,
  twoFactorEnabled: false,
  inviteLimit: 0,
  createdAt: FIXED_NOW,
  updatedAt: FIXED_NOW,
  organizationUsers: [
    {
      organizationId: 3,
      organization: {
        externalId: organizationExternalId,
        personalOwnerUserId: 1,
      },
    },
  ],
  organizationTeamUsers: [],
};

const remoteIdentity = {
  id: 7,
  externalId: 'bbbbbbbb-2222-4222-8222-222222222222',
  stableDeviceIdentity: 'golden-device',
  hostCode: CONNECTED_HOST,
  // Paired for agents: hosted MCP reaches it over the device relay.
  relayDeviceId: mockRelayDevice,
  hostedPairedAt: new Date(0),
  hostedRemovalRequestedAt: null,
  hostedHostPublicKey: 'A'.repeat(43),
  hostedDeviceName: 'Golden host',
};
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function matchesWhere(
  row: Record<string, unknown>,
  where: Record<string, unknown>,
): boolean {
  return Object.entries(where).every(([key, expected]) => {
    const actual = row[key];
    if (key === 'agentConnection' && isRecord(actual) && isRecord(expected)) {
      return matchesWhere(actual, expected);
    }
    if (!isRecord(expected)) return actual === expected;
    if (Array.isArray(expected.in)) return expected.in.includes(actual);
    if (expected.not !== undefined) return actual !== expected.not;
    if (actual instanceof Date) {
      if (expected.lte instanceof Date) return actual <= expected.lte;
      if (expected.gt instanceof Date) return actual > expected.gt;
    }
    return false;
  });
}

function findPendingAction(
  where: Record<string, unknown>,
): Record<string, unknown> | null {
  return (
    [...pendingActionRows.values()].find((row) => matchesWhere(row, where)) ??
    null
  );
}

function updatePendingAction(
  where: Record<string, unknown>,
  data: Record<string, unknown>,
): Record<string, unknown> {
  const row = findPendingAction(where);
  if (row === null) throw new Error('Pending action row was not found.');
  Object.assign(row, data);
  return row;
}

function requiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string')
    throw new Error(`Expected ${key} to be a string.`);
  return value;
}

function queryText(query: unknown): string {
  if (Array.isArray(query)) return query.join(' ');
  return isRecord(query) && typeof query.sql === 'string' ? query.sql : '';
}

function queryValues(query: unknown): unknown[] {
  return isRecord(query) && Array.isArray(query.values) ? query.values : [];
}

function nestedStringField(value: unknown, key: string): string | null {
  if (!isRecord(value)) return null;
  if (typeof value[key] === 'string') return value[key];
  for (const child of Object.values(value)) {
    const found = nestedStringField(child, key);
    if (found !== null) return found;
  }
  return null;
}

function fakeCloudReceiptQuery(sql: string, values: unknown[]): unknown[] {
  if (sql.includes('INSERT INTO "agent_cloud_write_receipts"')) {
    const [connectionId, toolName, operationKey, argumentsHash, claimToken] =
      values;
    const key = `${connectionId}:${toolName}:${operationKey}`;
    if (cloudReceipts.has(key)) return [];
    if (
      typeof toolName !== 'string' ||
      typeof operationKey !== 'string' ||
      typeof argumentsHash !== 'string' ||
      typeof claimToken !== 'string'
    ) {
      throw new Error('Unexpected cloud write receipt insert shape.');
    }
    cloudReceipts.set(key, {
      argumentsHash,
      status: 'PENDING',
      resultJson: null,
      claimToken,
      claimIsLive: true,
    });
    return [{ claimToken }];
  }

  if (
    sql.includes('UPDATE "agent_cloud_write_receipts"') &&
    sql.includes('"claimed_at" = now()')
  ) {
    const [resumedToken, connectionId, toolName, operationKey, claimToken] =
      values;
    const row = cloudReceipts.get(
      `${connectionId}:${toolName}:${operationKey}`,
    );
    if (
      row === undefined ||
      row.status !== 'PENDING' ||
      row.claimIsLive ||
      claimToken !== row.claimToken ||
      typeof resumedToken !== 'string'
    ) {
      return [];
    }
    row.claimToken = resumedToken;
    row.claimIsLive = true;
    return [{ claimToken: resumedToken }];
  }

  if (sql.includes('UPDATE "agent_cloud_write_receipts"')) {
    const [serializedResult, connectionId, toolName, operationKey, claimToken] =
      values;
    const row = cloudReceipts.get(
      `${connectionId}:${toolName}:${operationKey}`,
    );
    if (
      row === undefined ||
      row.status !== 'PENDING' ||
      claimToken !== row.claimToken ||
      typeof serializedResult !== 'string'
    ) {
      return [];
    }
    row.status = 'COMPLETED';
    row.resultJson = JSON.parse(serializedResult);
    return [{ resultJson: row.resultJson }];
  }

  // The claim lookup interpolates its lease length before the receipt key.
  const keyValues = sql.includes('AS "claimIsLive"') ? values.slice(1) : values;
  const [connectionId, toolName, operationKey] = keyValues;
  const key = `${connectionId}:${toolName}:${operationKey}`;
  const row = cloudReceipts.get(key);
  if (row === undefined) return [];

  if (sql.includes('AS "progressJson"')) {
    if (values[3] !== row.claimToken || row.status !== 'PENDING') return [];
    return [{ progressJson: row.resultJson }];
  }
  if (sql.includes('AS "argumentsHash"')) {
    return [
      {
        argumentsHash: row.argumentsHash,
        status: row.status,
        resultJson: row.resultJson,
        claimToken: row.claimToken,
        claimIsLive: row.claimIsLive,
      },
    ];
  }
  if (sql.includes('AS "resultJson"')) {
    return row.status === 'COMPLETED' ? [{ resultJson: row.resultJson }] : [];
  }
  return [];
}

function remoteQualifiedHash(parentNamespace: string, localId: string): string {
  const parentLength = Buffer.byteLength(parentNamespace, 'utf8');
  const localLength = Buffer.byteLength(localId, 'utf8');
  return createHash('sha256')
    .update(`${parentLength}:${parentNamespace}${localLength}:${localId}`)
    .digest('hex');
}

beforeAll(async () => {
  for (const key of [
    'CANOPY_PORTAL_E2E',
    'CANOPY_PORTAL_E2E_MCP_SERVER',
    'CANOPY_PORTAL_E2E_MCP_REMOTE_CONTROL',
    'CANOPY_PORTAL_E2E_CLOUD_AGENTS',
    'CANOPY_PORTAL_E2E_CLOUD_GIT',
    'CANOPY_WEB_DEFAULT_BRAND',
    'CANOPY_WEB_MCP_CANONICAL_ORIGINS',
    'OAUTH_TOKEN_STORAGE_MODE',
  ]) {
    savedFeatureEnvironment.set(key, process.env[key]);
    process.env[key] = '1';
  }
  process.env.CANOPY_WEB_DEFAULT_BRAND = 'canopy';
  process.env.CANOPY_WEB_MCP_CANONICAL_ORIGINS = 'canopy=http://localhost:3000';
  process.env.CANOPY_PORTAL_E2E_CLOUD_GIT = '1';
  process.env.OAUTH_TOKEN_STORAGE_MODE = 'encrypted';
  const endpoint = await import('@/lib/mcp-server/endpoint');
  handleEndpointRequest = endpoint.handleMcpEndpointRequest;
});

// Per test: the Jest config resets mock calls before each test.
afterEach(async () => {
  const { auth } = await import('@/lib/auth');
  expect(auth.api.getSession).not.toHaveBeenCalled();
});

afterAll(() => {
  for (const [key, value] of savedFeatureEnvironment) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function rpc(
  method: string,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const response = await handleEndpointRequest(
    new Request('http://localhost:3000/api/v1/mcp/tasks', {
      method: 'POST',
      headers: {
        host: 'localhost:3000',
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
    'tasks',
    { now: () => FIXED_NOW, requestId: () => 'tasks-golden-request' },
  );
  const body = await response.text();
  const dataLine = body.split('\n').find((line) => line.startsWith('data:'));
  const decoded: unknown = JSON.parse(
    dataLine === undefined ? body : dataLine.slice('data:'.length).trim(),
  );
  if (!isRecord(decoded) || !isRecord(decoded.result)) {
    throw new Error(`Unexpected MCP response (${response.status}): ${body}`);
  }
  return decoded.result;
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const result = await rpc('tools/call', { name, arguments: args });
  if (isRecord(result.structuredContent)) return result.structuredContent;
  throw new Error(`Tool ${name} returned no structured content.`);
}

function cloudOwnerChatRow(externalId: string): Record<string, unknown> {
  return {
    id: 12,
    externalId,
    workspaceId: 2,
    taskChatExternalId: null,
    title: 'Managed task',
    archivedAt: null,
    expiresAt: null,
    purgedAt: null,
    provisioningState: 'READY',
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
    workspace: {
      externalId: PROJECT_ID,
      archivedAt: null,
      purgedAt: null,
      executionKind: 'COWORK',
      account: { userId: 1, coreContextAccountId: 'managed-account' },
      ownerOrganization: null,
    },
  };
}

function ownedCloudChat(externalId: string): Record<string, unknown> {
  return {
    chatId: externalId,
    workspaceId: PROJECT_ID,
    workspaceCoreSandboxId: null,
    workspaceExecutionKind: 'COWORK',
    worktree: null,
    boundCoreSandboxId: null,
    sandboxBinding: { kind: 'cowork' },
    title: 'Managed task',
    titleGeneration: 0,
    coreAgentSessionId: managedChatSessions.get(externalId) ?? SESSION_ID,
    protocolVersion: 2,
    continuedFromCoreSessionId: null,
    streamAfter: null,
    modelDefinitionId: null,
    modelSelectionMode: 'MANUAL',
    fastMode: null,
    thinkingLevel: null,
    accountId: 'managed-account',
    userId: 1,
    ownerIsGuest: false,
    workspaceOwnerOrganizationId: null,
    workspaceOwnerOrganization: null,
    activeCapabilityBundleDigest: null,
    pendingCapabilityBundleDigest: null,
    capabilityBundleStateVersion: 0,
  };
}

function configureDatabaseFakes(): void {
  const identity = oauthServerIdentityFor('canopy');
  if (identity === null)
    throw new Error('The local OAuth identity is unavailable.');
  const organization = {
    id: 3,
    externalId: organizationExternalId,
    name: 'Personal',
    personalOwnerUserId: 1,
    deletedAt: null,
  };
  const connection = {
    id: 1,
    externalId: connectionExternalId,
    server: 'TASKS',
    revision: 1,
    status: 'ACTIVE',
    expiresAt: null,
    clientName: 'Tasks golden',
    label: null,
    verified: true,
    createdAt: FIXED_NOW,
    policy,
    resourceUrl: identity.resources.tasks,
    issuerUrl: identity.issuer.issuerUrl,
    brand: identity.brand,
    userId: userRow.id,
    user: userRow,
    oauthClient: { clientId: 'tasks-golden', isEnabled: true },
  };
  const token = {
    id: 5,
    externalId: 'cccccccc-1111-4111-8111-111111111111',
    tokenHash: hashCredential(TOKEN),
    familyId: 'dddddddd-2222-4222-8222-222222222222',
    kind: 'ACCESS',
    revokedAt: null,
    expiresAt: new Date(FIXED_NOW.getTime() + 60 * 60 * 1000),
    agentConnection: connection,
  };

  mockPrisma.$transaction.mockImplementation(
    async (run: (transaction: typeof mockPrisma) => Promise<unknown>) =>
      run(mockPrisma),
  );
  mockPrisma.$executeRaw.mockImplementation(async (query: unknown) => {
    const sql = queryText(query);
    if (!sql.includes('agent_cloud_write_receipts')) return 1;
    const values = queryValues(query);
    if (sql.includes('SET "result_json"')) {
      const [
        serializedProgress,
        connectionId,
        toolName,
        operationKey,
        claimToken,
      ] = values;
      const row = cloudReceipts.get(
        `${connectionId}:${toolName}:${operationKey}`,
      );
      if (
        row === undefined ||
        row.status !== 'PENDING' ||
        row.claimToken !== claimToken ||
        typeof serializedProgress !== 'string'
      ) {
        return 0;
      }
      row.resultJson = JSON.parse(serializedProgress);
      return 1;
    }
    if (sql.includes('DELETE FROM "agent_cloud_write_receipts"')) {
      const [connectionId, toolName, operationKey, claimToken] = values;
      const key = `${connectionId}:${toolName}:${operationKey}`;
      const row = cloudReceipts.get(key);
      if (row?.status === 'PENDING' && row.claimToken === claimToken) {
        cloudReceipts.delete(key);
      }
    }
    return 1;
  });
  mockPrisma.$queryRaw.mockImplementation(async (query: unknown) => {
    const sql = queryText(query);
    if (sql.includes('SELECT id FROM agent_connections')) return [{ id: 1 }];
    if (sql.includes('agent_connection_call_windows')) {
      return [{ request_count: 1, retry_after_seconds: 60 }];
    }
    if (sql.includes('agent_connection_live_read_windows')) {
      return [{ request_count: 1 }];
    }
    if (sql.includes('agent_connection_task_admissions')) {
      return [{ admission_id: '1', limited: false, retry_after_seconds: null }];
    }
    if (sql.includes('agent_cloud_write_receipts')) {
      return fakeCloudReceiptQuery(sql, queryValues(query));
    }
    return [];
  });
  mockPrisma.agentConnectionToken.findUnique.mockResolvedValue(token);
  mockPrisma.agentConnection.findUnique.mockResolvedValue(connection);
  mockPrisma.agentConnection.findFirst.mockResolvedValue({ brand: 'canopy' });
  mockPrisma.agentConnection.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.agentConnectionEvent.create.mockResolvedValue({ id: 1 });
  mockPrisma.agentPendingAction.findUnique.mockImplementation(
    async (query: { where: Record<string, unknown> }) =>
      findPendingAction(query.where),
  );
  mockPrisma.agentPendingAction.findFirst.mockImplementation(
    async (query: { where: Record<string, unknown> }) =>
      findPendingAction(query.where),
  );
  mockPrisma.agentPendingAction.findMany.mockImplementation(
    async (query: { where?: Record<string, unknown> }) =>
      [...pendingActionRows.values()].filter((row) =>
        query.where === undefined ? true : matchesWhere(row, query.where),
      ),
  );
  mockPrisma.agentPendingAction.count.mockImplementation(
    async (query: { where?: Record<string, unknown> }) =>
      [...pendingActionRows.values()].filter((row) =>
        query.where === undefined ? true : matchesWhere(row, query.where),
      ).length,
  );
  mockPrisma.agentPendingAction.create.mockImplementation(
    async (query: { data: Record<string, unknown> }) => {
      const id = nextPendingActionId++;
      const row: Record<string, unknown> = {
        ...query.data,
        id,
        externalId: PENDING_ACTION_ID,
        status: 'PENDING',
        confirmedAt: null,
        terminalAt: null,
        outcomeExpiresAt: null,
        outcomeCollectedAt: null,
        outcome: null,
        outcomeErrorKind: null,
        retryAdvice: null,
        decidingUserId: null,
        decidingSessionId: null,
        createdAt: FIXED_NOW,
        updatedAt: FIXED_NOW,
        agentConnection: {
          externalId: connectionExternalId,
          server: 'TASKS',
          status: 'ACTIVE',
          clientName: 'Tasks golden',
          verified: true,
          userId: userRow.id,
        },
      };
      pendingActionRows.set(id, row);
      return row;
    },
  );
  mockPrisma.agentPendingAction.update.mockImplementation(
    async (query: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }) => updatePendingAction(query.where, query.data),
  );
  mockPrisma.agentCloudWriteReceipt.findFirst.mockImplementation(
    async (query: {
      where: {
        agentConnectionId: number;
        toolName: string;
        operationKey: string;
      };
    }) => {
      const row = cloudReceipts.get(
        `${query.where.agentConnectionId}:${query.where.toolName}:${query.where.operationKey}`,
      );
      return row === undefined
        ? null
        : {
            argumentsHash: row.argumentsHash,
            status: row.status,
            resultJson: row.resultJson,
          };
    },
  );
  mockPrisma.agentCloudWriteReceipt.updateMany.mockImplementation(
    async (query: {
      where: {
        agentConnectionId: number;
        toolName: string;
        operationKey: string;
        claimToken: string;
      };
    }) => {
      const row = cloudReceipts.get(
        `${query.where.agentConnectionId}:${query.where.toolName}:${query.where.operationKey}`,
      );
      if (
        row === undefined ||
        row.status !== 'PENDING' ||
        row.claimToken !== query.where.claimToken
      ) {
        return { count: 0 };
      }
      row.claimIsLive = false;
      return { count: 1 };
    },
  );
  mockPrisma.agentToolCursor.create.mockImplementation(
    async (input: { data: Record<string, unknown> }) => {
      const expiresAt = input.data.expiresAt;
      if (!(expiresAt instanceof Date)) throw new Error('No cursor expiry.');
      const externalId = randomUUID();
      toolCursorRows.push({
        externalId,
        agentConnectionId: input.data.agentConnectionId,
        toolName: input.data.toolName,
        bindingHash: input.data.bindingHash,
        payload: input.data.payload,
        expiresAt,
      });
      return { externalId };
    },
  );
  mockPrisma.agentToolCursor.findFirst.mockImplementation(
    async (input: {
      where: {
        externalId: string;
        agentConnectionId: unknown;
        toolName: unknown;
        bindingHash: unknown;
        expiresAt: { gt: Date };
      };
    }) => {
      const row = toolCursorRows.find(
        (cursor) =>
          cursor.externalId === input.where.externalId &&
          cursor.agentConnectionId === input.where.agentConnectionId &&
          cursor.toolName === input.where.toolName &&
          cursor.bindingHash === input.where.bindingHash &&
          cursor.expiresAt > input.where.expiresAt.gt,
      );
      return row === undefined ? null : { payload: row.payload };
    },
  );
  mockPrisma.agentRemoteIdentity.findFirst.mockResolvedValue(remoteIdentity);
  mockPrisma.agentRemoteIdentity.findMany.mockResolvedValue([remoteIdentity]);
  mockPrisma.agentRemoteEntityIdentity.createMany.mockImplementation(
    async (input: { data: Array<Record<string, unknown>> }) => {
      for (const data of input.data) {
        const existing = remoteEntityRows.find(
          (row) =>
            row.agentRemoteIdentityId === data.agentRemoteIdentityId &&
            row.entityKind === data.entityKind &&
            row.qualifiedLocalIdHash === data.qualifiedLocalIdHash,
        );
        if (existing !== undefined) continue;
        const externalId =
          data.entityKind === 'WORKTREE' || data.entityKind === 'WORK_ENTRY'
            ? TASK_ID
            : data.entityKind === 'TASK'
              ? CHAT_ID
              : MESSAGE_ID;
        remoteEntityRows.push({ ...data, externalId });
      }
      return { count: input.data.length };
    },
  );
  mockPrisma.agentRemoteEntityIdentity.findMany.mockImplementation(
    async (input: {
      where: { entityKind?: string; qualifiedLocalIdHash?: { in: string[] } };
    }) =>
      remoteEntityRows.filter(
        (row) =>
          (input.where.entityKind === undefined ||
            row.entityKind === input.where.entityKind) &&
          (input.where.qualifiedLocalIdHash === undefined ||
            input.where.qualifiedLocalIdHash.in.includes(
              String(row.qualifiedLocalIdHash),
            )),
      ),
  );
  mockPrisma.agentRemoteEntityIdentity.findFirst.mockImplementation(
    async (input: { where: Record<string, unknown> }) =>
      remoteEntityRows.find((row) =>
        Object.entries(input.where).every(([key, value]) =>
          [
            'externalId',
            'entityKind',
            'parentNamespace',
            'localId',
            'agentRemoteIdentityId',
          ].every((field) => field !== key || row[field] === value),
        ),
      ) ?? null,
  );
  mockPrisma.agentRemoteTaskOrigin.findFirst.mockResolvedValue(null);
  mockPrisma.agentRemoteTaskOrigin.upsert.mockImplementation(
    async (input: { create: Record<string, unknown> }) => ({
      connectionExternalId: input.create.connectionExternalId,
    }),
  );
  mockPrisma.agentRemoteIdentity.updateMany.mockResolvedValue({ count: 0 });
  mockPrisma.cloudChat.findUnique.mockImplementation(
    async (input: { where: { externalId: string } }) => {
      const row = cloudChatRows.get(input.where.externalId);
      return row ?? null;
    },
  );
  mockPrisma.cloudChat.findFirst.mockImplementation(
    async (input: { where: { externalId: string } }) =>
      cloudChatRows.get(input.where.externalId) ?? null,
  );
  mockPrisma.cloudChat.findMany.mockResolvedValue([]);
  mockPrisma.cloudWorktree.findUnique.mockResolvedValue(null);
  mockPrisma.cloudWorktree.findMany.mockResolvedValue([]);
  mockPrisma.agentCloudEntityIdentity.createMany.mockImplementation(
    async (input: { data: Array<Record<string, unknown>> }) => {
      for (const data of input.data) {
        const existing = cloudEntityRows.find(
          (row) =>
            row.userId === data.userId &&
            row.entityKind === data.entityKind &&
            row.qualifiedLocalIdHash === data.qualifiedLocalIdHash,
        );
        if (existing === undefined) {
          cloudEntityRows.push({
            ...data,
            externalId: listedManagedChatIds.includes(String(data.localId))
              ? randomUUID()
              : MANAGED_TASK_ID,
            id: cloudEntityRows.length + 1,
          });
        }
      }
      return { count: input.data.length };
    },
  );
  mockPrisma.agentCloudEntityIdentity.findMany.mockImplementation(
    async (input: {
      where: { entityKind?: string; qualifiedLocalIdHash?: { in: string[] } };
    }) =>
      cloudEntityRows.filter(
        (row) =>
          (input.where.entityKind === undefined ||
            row.entityKind === input.where.entityKind) &&
          (input.where.qualifiedLocalIdHash === undefined ||
            input.where.qualifiedLocalIdHash.in.includes(
              String(row.qualifiedLocalIdHash),
            )),
      ),
  );
  mockPrisma.agentCloudEntityIdentity.findFirst.mockImplementation(
    async (input: { where: Record<string, unknown> }) =>
      cloudEntityRows.find((row) =>
        Object.entries(input.where).every(([key, value]) =>
          ['userId', 'entityKind', 'parentNamespace', 'externalId'].every(
            (field) => field !== key || row[field] === value,
          ),
        ),
      ) ?? null,
  );
  mockPrisma.agentCloudTurnProvenance.findMany.mockImplementation(async () =>
    [...cloudTurnRows.values()].map((row) => ({
      ...row,
      cloudChat: { externalId: row.chatExternalId },
      user: { externalId: USER_ID },
    })),
  );
  mockPrisma.agentCloudTurnProvenance.upsert.mockImplementation(
    async (input: { create: Record<string, unknown> }) => {
      const create = input.create;
      const key = `${String(create.cloudChatId)}:${String(create.clientRequestId)}`;
      const existing = cloudTurnRows.get(key);
      const row = existing ?? {
        ...create,
        chatExternalId: [...cloudChatRows.values()].find(
          (chat) => chat.id === create.cloudChatId,
        )?.externalId,
      };
      cloudTurnRows.set(key, row);
      return {
        coreSessionId: row.coreSessionId,
        connectionExternalId: row.connectionExternalId,
        clientName: row.clientName,
        clientVerified: row.clientVerified,
        user: { externalId: USER_ID },
      };
    },
  );
  mockPrisma.agentCloudTurnProvenance.update.mockResolvedValue({ id: 1 });
  mockPrisma.agentCloudTurnProvenance.updateMany.mockResolvedValue({
    count: 1,
  });
  mockPrisma.brand.findUnique.mockResolvedValue({ key: 'canopy' });
  mockPrisma.organization.findUnique.mockResolvedValue({ deletedAt: null });
  mockPrisma.organization.findUniqueOrThrow.mockResolvedValue(organization);
  mockPrisma.organizationUser.findFirst.mockImplementation(async () => ({
    role: 'OWNER',
    organization,
  }));
  mockPrisma.organizationUser.findMany.mockResolvedValue(
    userRow.organizationUsers,
  );
  mockPrisma.organizationTeamUser.findMany.mockResolvedValue([]);
  mockPrisma.organizationConfig.findMany.mockResolvedValue([]);
  mockPrisma.user.findUnique.mockResolvedValue(userRow);
  mockPrisma.cloudAgentWatcher.count.mockResolvedValue(0);
}

function setUpConnectedBoundary(): void {
  remoteEntityRows.length = 0;
  mockComputer.current = new GoldenComputer();
  remoteEntityRows.push({
    agentRemoteIdentityId: remoteIdentity.id,
    entityKind: 'PROJECT',
    externalId: PROJECT_ID,
    parentNamespace: 'projects',
    localId: PROJECT_ID,
    qualifiedLocalIdHash: remoteQualifiedHash('projects', PROJECT_ID),
  });
}

function seedConnectedTaskIdentity(): void {
  const parentNamespace = JSON.stringify(['workspace', PROJECT_ID]);
  remoteEntityRows.push({
    agentRemoteIdentityId: remoteIdentity.id,
    entityKind: 'WORKTREE',
    externalId: TASK_ID,
    parentNamespace,
    localId: LOCAL_TASK_ID,
    qualifiedLocalIdHash: remoteQualifiedHash(parentNamespace, LOCAL_TASK_ID),
  });
}

/** A second project with one task, each with its own identity. */
function seedSecondConnectedProject(): {
  projectId: string;
  taskId: string;
} {
  const projectId = '66666666-6666-4666-8666-666666666666';
  const taskId = '99999999-9999-4999-8999-999999999999';
  const localProjectId = 'local-project-2';
  const localTaskId = 'local-worktree-2';
  mockComputer.current.projects.push({
    localId: localProjectId,
    name: 'Second project',
    worktreeId: localTaskId,
    branch: 'second-task',
  });
  const taskNamespace = JSON.stringify(['workspace', localProjectId]);
  remoteEntityRows.push(
    {
      agentRemoteIdentityId: remoteIdentity.id,
      entityKind: 'PROJECT',
      externalId: projectId,
      parentNamespace: 'projects',
      localId: localProjectId,
      qualifiedLocalIdHash: remoteQualifiedHash('projects', localProjectId),
    },
    {
      agentRemoteIdentityId: remoteIdentity.id,
      entityKind: 'WORKTREE',
      externalId: taskId,
      parentNamespace: taskNamespace,
      localId: localTaskId,
      qualifiedLocalIdHash: remoteQualifiedHash(taskNamespace, localTaskId),
    },
  );
  return { projectId, taskId };
}

/** A host-local entity with a known agent-facing ID. */
function seedRemoteEntity(
  entityKind: string,
  parentNamespace: string,
  localId: string,
  externalId: string,
): void {
  remoteEntityRows.push({
    agentRemoteIdentityId: remoteIdentity.id,
    entityKind,
    externalId,
    parentNamespace,
    localId,
    qualifiedLocalIdHash: remoteQualifiedHash(parentNamespace, localId),
  });
}

/** The computer's `review` skill, with a known item ID. */
function seedPluginItemIdentity(): void {
  seedRemoteEntity(
    'SKILL',
    JSON.stringify(['inventory', 'skill']),
    JSON.stringify(['user', 'review']),
    PLUGIN_ITEM_ID,
  );
}

const GOLDEN_SKILL_SELECTIONS = {
  collectionIds: [],
  skillRefs: [{ sourceId: 'user', skillName: 'review' }],
  pluginRefs: [],
  mcpServerRefs: [],
};

function seedConnectedChatIdentity(): void {
  const parentNamespace = JSON.stringify([
    'worktree',
    PROJECT_ID,
    LOCAL_TASK_ID,
  ]);
  remoteEntityRows.push({
    agentRemoteIdentityId: remoteIdentity.id,
    entityKind: 'TASK',
    externalId: CHAT_ID,
    parentNamespace,
    localId: LOCAL_CHAT_ID,
    qualifiedLocalIdHash: remoteQualifiedHash(parentNamespace, LOCAL_CHAT_ID),
  });
}

function setUpManagedBoundary(): void {
  const workspace = {
    id: 2,
    externalId: PROJECT_ID,
    ownerOrganization: null,
    executionKind: 'COWORK',
    coreSandboxId: null,
    accountId: 4,
    accountExternalId: 'dddddddd-4444-4444-8444-444444444444',
    coreContextAccountId: 'managed-account',
  };
  mockGetOwnedWorkspace.mockResolvedValue(workspace);
  mockGetOwnedChat.mockImplementation(
    async (_userId: number, externalId: string) =>
      cloudChatRows.has(externalId) ? ownedCloudChat(externalId) : null,
  );
  mockCreateCloudChatForActor.mockImplementation(
    async (
      _actor: unknown,
      input: { externalId: string; workspaceId: string; title: string },
    ) => {
      cloudChatRows.set(input.externalId, cloudOwnerChatRow(input.externalId));
      return {
        kind: 'created',
        chat: { externalId: input.externalId, taskChatExternalId: null },
      };
    },
  );
  mockSendCloudConversationTurnForActor.mockResolvedValue({
    sessionId: SESSION_ID,
    turn: { turnId: 'golden-turn', status: 'RUNNING' },
    message: { id: 'golden-message' },
  });
  mockCoreFacade.getAgentSession.mockResolvedValue({
    id: SESSION_ID,
    protocolVersion: 2,
    status: 'OPEN',
    activeTurnId: null,
  });
  mockCoreFacade.getAgentConversation.mockResolvedValue({
    protocolVersion: 2,
    sessionId: SESSION_ID,
    stateVersion: '0',
    turns: [],
    messages: [],
    hasMoreHistory: false,
    historyCursor: null,
  });
  mockCoreFacade.listAgentSessionInteractions.mockResolvedValue([]);
  mockCoreFacade.listSessionEvents.mockResolvedValue({
    events: [],
    pageSize: 0,
  });
  mockCoreFacade.listAgentSessionTasks.mockResolvedValue({
    tasks: [],
    nextCursor: null,
    snapshotId: 'golden-snapshot',
  });
}

beforeEach(() => {
  FIXED_NOW = new Date();
  mockComputer.current = new GoldenComputer();
  remoteEntityRows.length = 0;
  cloudEntityRows.length = 0;
  toolCursorRows.length = 0;
  cloudChatRows.clear();
  listedManagedChatIds.length = 0;
  managedChatSessions.clear();
  activeManagedSessions.clear();
  cloudTurnRows.clear();
  cloudReceipts.clear();
  pendingActionRows.clear();
  nextPendingActionId = 1;
  policy.confirmation.task = 'act';
  configureDatabaseFakes();
});

test('lists exactly the callable phase 05 Tasks tools', async () => {
  const { catalogForServer } = await import('../catalog');
  expect(catalogForServer('tasks')).toHaveLength(45);

  const result = await rpc('tools/list');
  const listed = Array.isArray(result.tools) ? result.tools : [];
  const names = listed.flatMap((tool) =>
    isRecord(tool) && typeof tool.name === 'string' ? [tool.name] : [],
  );
  expect(names).toHaveLength(45);
  const createTool = listed.find(
    (tool) => isRecord(tool) && tool.name === 'task_create',
  );
  expect(createTool).toMatchObject({
    inputSchema: {
      additionalProperties: false,
      properties: {
        host: expect.any(Object),
        projectId: expect.any(Object),
        idempotencyKey: expect.any(Object),
        chat: {
          properties: {
            prompt: expect.any(Object),
            settings: expect.any(Object),
          },
        },
      },
    },
  });
  if (
    !isRecord(createTool) ||
    !isRecord(createTool.inputSchema) ||
    !isRecord(createTool.inputSchema.properties)
  )
    throw new Error('Missing create schema');
  for (const legacy of ['environment', 'prompt', 'mode', 'model'])
    expect(createTool.inputSchema.properties).not.toHaveProperty(legacy);
  const listTool = listed.find(
    (tool) => isRecord(tool) && tool.name === 'task_list',
  );
  expect(listTool).toMatchObject({
    inputSchema: {
      required: ['host'],
      properties: {
        activity: { items: { enum: ['blocked', 'active', 'idle'] } },
        lifecycle: { enum: ['active', 'archived'] },
      },
    },
    outputSchema: { properties: { hosts: expect.any(Object) } },
  });
  expect(
    isRecord(listTool) &&
      isRecord(listTool.inputSchema) &&
      isRecord(listTool.inputSchema.properties) &&
      'status' in listTool.inputSchema.properties,
  ).toBe(false);

  expect(names).toEqual([
    'connection_get',
    'file_list',
    'file_read',
    'host_get',
    'host_inventory_get',
    'host_list',
    'model_list',
    'pipeline_list',
    'pipeline_run',
    'pipeline_run_cancel',
    'pipeline_run_get',
    'plan_get',
    'plan_list',
    'project_create',
    'project_get',
    'project_group_list',
    'project_list',
    'project_update',
    'repository_list',
    'task_chat_archive',
    'task_chat_cancel',
    'task_chat_create',
    'task_chat_deliverable_get',
    'task_chat_deliverable_list',
    'task_chat_get',
    'task_chat_list',
    'task_chat_messages',
    'task_chat_plugins_list',
    'task_chat_queue_update',
    'task_chat_respond',
    'task_chat_send',
    'task_chat_update',
    'task_chat_wait',
    'task_create',
    'task_create_ref_list',
    'task_delete',
    'task_diff_get',
    'task_get',
    'task_hook_list',
    'task_hook_pause_set',
    'task_list',
    'task_pull_request_get',
    'task_update',
    'task_wait',
    'usage_limits_get',
  ]);
  // The archive tools run on connected hosts too (CAN-7446): the registry
  // and its frozen catalog row both turn connected support on.
  const { MCP_TOOL_REGISTRY } = await import('../registry');
  const catalog = catalogForServer('tasks');
  for (const name of ['task_chat_archive', 'task_delete']) {
    const tool = MCP_TOOL_REGISTRY.find((entry) => entry.name === name);
    expect([name, tool?.hostSupport?.connected]).toEqual([name, true]);
    const row = catalog.find((entry) => entry.name === name);
    expect([name, row?.hostSupport]).toEqual([
      name,
      { managed: tool?.hostSupport?.managed, connected: true },
    ]);
  }
  // task_hook_pause_set has no managed route; it runs on connected hosts
  // only (CAN-7445).
  expect(
    MCP_TOOL_REGISTRY.find((entry) => entry.name === 'task_hook_pause_set')
      ?.hostSupport,
  ).toMatchObject({ managed: false, connected: true });
  for (const removed of [
    'task_send',
    'task_messages',
    'task_cancel',
    'task_respond',
    'task_archive',
    'pull_request_get',
    'deliverable_list',
    'deliverable_get',
  ]) {
    expect(names).not.toContain(removed);
  }
});

test('discovers equivalent host models and requires project scope for a conflict', async () => {
  setUpConnectedBoundary();
  const models = [
    {
      id: 'model-z',
      label: 'Model Z',
      provider: 'codex',
      kind: 'model',
      available: true,
    },
    {
      id: 'model-a',
      label: 'Model A',
      provider: 'claude',
      kind: 'model',
      available: true,
    },
  ];
  // Two chats in the golden project report the same public catalog, in a
  // different order and with different private source fields.
  const computer = mockComputer.current;
  computer.chats.add('another-chat');
  computer.chatModels.set(LOCAL_CHAT_ID, models);
  const otherModels = [...models]
    .reverse()
    .map((model) => ({ ...model, source: 'different-raw-source' }));
  computer.chatModels.set('another-chat', otherModels);
  const catalog = await callTool('model_list', { host: CONNECTED_HOST });
  expect(catalog).toMatchObject({
    source: 'cached',
    items: [{ modelId: 'model-z' }, { modelId: 'model-a' }],
  });
  otherModels[0] = { ...otherModels[0], provider: 'codex' };
  const ambiguous = await callTool('model_list', { host: CONNECTED_HOST });
  expect(ambiguous).toMatchObject({
    code: 'failed_precondition',
    details: { reason: 'project_scope_required' },
  });
  const scoped = await callTool('model_list', {
    host: CONNECTED_HOST,
    projectId: PROJECT_ID,
  });
  expect(scoped).toMatchObject({
    code: 'failed_precondition',
    details: { reason: 'cached_catalog_conflict' },
  });
});

test('registers usage_limits_get as a connected read-only Tasks tool', async () => {
  setUpConnectedBoundary();
  const snapshot = {
    schemaVersion: 1,
    snapshotAt: FIXED_NOW.toISOString(),
    accounts: ['first-account', 'second-account'].map((accountId) => ({
      accountId,
      provider: 'codex',
      source: 'account_proxy',
      authState: 'authenticated',
      inventoryObservedAt: FIXED_NOW.toISOString(),
      usageObservedAt: FIXED_NOW.toISOString(),
      usageSource: 'passive',
      usageState: 'reported',
      limits: [
        {
          id: 'weekly',
          label: 'Weekly',
          windows: [
            { kind: 'secondary', usedPercent: 42, windowDurationMs: 604800000 },
          ],
        },
      ],
    })),
    sources: [
      {
        source: 'account_proxy',
        state: 'observed',
        observedAt: FIXED_NOW.toISOString(),
      },
    ],
    completeness: 'complete',
  };
  const cursor = '99999999-2222-4222-8222-222222222222';
  let cursorRow: Record<string, unknown> | null = null;
  mockPrisma.agentToolCursor.create.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => {
      cursorRow = { ...data, externalId: cursor };
      return { externalId: cursor };
    },
  );
  mockPrisma.agentToolCursor.findFirst.mockImplementation(
    async ({ where }: { where: Record<string, unknown> }) =>
      cursorRow !== null &&
      ['externalId', 'agentConnectionId', 'toolName', 'bindingHash'].every(
        (key) => cursorRow?.[key] === where[key],
      )
        ? { payload: cursorRow.payload }
        : null,
  );
  mockComputer.current.usageLimits = snapshot;
  const first = await callTool('usage_limits_get', {
    host: CONNECTED_HOST,
    limit: 1,
  });
  expect(first).toMatchObject({
    accounts: [
      { accountId: 'first-account', limits: snapshot.accounts[0]?.limits },
    ],
    nextCursor: cursor,
    completeness: 'complete',
  });
  snapshot.accounts.length = 0;
  const second = await callTool('usage_limits_get', {
    host: CONNECTED_HOST,
    limit: 1,
    cursor,
  });
  expect(second).toMatchObject({
    accounts: [{ accountId: 'second-account' }],
    nextCursor: null,
    snapshotAt: first.snapshotAt,
  });
  expect(
    mockComputer.current.invoked.filter(
      (channel) => channel === 'provider-usage:limits-get',
    ),
  ).toHaveLength(1);
  const liveAdmissions = mockPrisma.$queryRaw.mock.calls.filter(([query]) =>
    queryText(query).includes('agent_connection_live_read_windows'),
  );
  expect(liveAdmissions).toHaveLength(1);
  const managed = await callTool('usage_limits_get', { host: 'linux-managed' });
  expect(managed).toMatchObject({ code: 'host_unsupported' });
  const unknownInput = await callTool('usage_limits_get', {
    host: CONNECTED_HOST,
    refresh: true,
  });
  expect(unknownInput).toMatchObject({ code: 'invalid_argument' });
  mockPrisma.agentConnectionToken.findUnique.mockResolvedValue(null);
  const revoked = await handleEndpointRequest(
    new Request('http://localhost:3000/api/v1/mcp/tasks', {
      method: 'POST',
      headers: {
        host: 'localhost:3000',
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'usage_limits_get',
          arguments: { host: CONNECTED_HOST, cursor },
        },
      }),
    }),
    'tasks',
    { now: () => FIXED_NOW, requestId: () => 'revoked-usage' },
  );
  expect(revoked.status).toBe(401);
  expect(
    mockComputer.current.invoked.filter(
      (channel) => channel === 'provider-usage:limits-get',
    ),
  ).toHaveLength(1);
});

test('pages connected tasks across projects and drops a cursor whose project left', async () => {
  setUpConnectedBoundary();
  seedConnectedTaskIdentity();
  const second = seedSecondConnectedProject();
  const pages: unknown[] = [];
  let cursor: unknown = undefined;
  do {
    const page = await callTool('task_list', {
      host: CONNECTED_HOST,
      limit: 1,
      ...(cursor === undefined ? {} : { cursor }),
    });
    pages.push(
      ...(Array.isArray(page.items) ? page.items : []).map((item) =>
        isRecord(item) ? [item.projectId, item.taskId] : null,
      ),
    );
    cursor = page.nextCursor;
  } while (typeof cursor === 'string' && pages.length < 5);
  expect(pages).toEqual([
    [PROJECT_ID, TASK_ID],
    [second.projectId, second.taskId],
  ]);
  expect(cursor).toBeNull();

  const fresh = await callTool('task_list', { host: CONNECTED_HOST, limit: 1 });
  expect(typeof fresh.nextCursor).toBe('string');
  mockComputer.current.projects = mockComputer.current.projects.filter(
    (project) => project.localId !== 'local-project-2',
  );
  const stale = await rpc('tools/call', {
    name: 'task_list',
    arguments: { host: CONNECTED_HOST, limit: 1, cursor: fresh.nextCursor },
  });
  expect(stale.isError).toBe(true);
  expect(JSON.stringify(stale)).toContain('invalid_argument');
});

test('finds active tasks before paging, on one host and across every host', async () => {
  setUpConnectedBoundary();
  seedConnectedTaskIdentity();
  const second = seedSecondConnectedProject();
  // The second project sorts after the golden task, so its running chat is
  // on the second page of an unfiltered one-row listing.
  mockComputer.current.extraChats.push({
    localId: 'local-chat-2',
    chatId: 'local-chat-2',
    scope: 'worktree',
    workspaceLocalId: 'local-project-2',
    worktreeLocalId: 'local-worktree-2',
    title: 'Running chat',
    turnPhase: 'foreground',
  });
  const unfiltered = await callTool('task_list', {
    host: CONNECTED_HOST,
    limit: 1,
  });
  expect(unfiltered).toMatchObject({
    items: [{ taskId: TASK_ID, activity: { status: 'idle' }, activeChats: [] }],
    nextCursor: expect.any(String),
  });

  // A host-wide list reads chat activity, filters, then pages.
  const active = await callTool('task_list', {
    host: CONNECTED_HOST,
    activity: ['active', 'blocked'],
    limit: 1,
  });
  expect(active).toMatchObject({
    nextCursor: null,
    items: [
      {
        taskId: second.taskId,
        lifecycle: 'active',
        activity: { status: 'active', agent: { state: 'active' } },
        chats: { active: 1 },
        activeChats: [
          { title: 'Running chat', activity: { status: 'active' } },
        ],
      },
    ],
  });

  const everyHost = await callTool('task_list', {
    host: 'all',
    activity: ['active'],
  });
  expect(everyHost).toMatchObject({
    host: 'all',
    nextCursor: null,
    items: [{ host: CONNECTED_HOST, taskId: second.taskId }],
    hosts: [
      { host: 'linux-managed', status: 'listed' },
      { host: CONNECTED_HOST, status: 'listed' },
    ],
  });

  // An offline computer is reported, not dropped, and not an error.
  mockComputer.current.online = false;
  const partial = await callTool('task_list', {
    host: 'all',
    activity: ['active'],
  });
  expect(partial).toMatchObject({
    host: 'all',
    items: [],
    nextCursor: null,
    hosts: [
      { host: 'linux-managed', status: 'listed' },
      {
        host: CONNECTED_HOST,
        status: 'unavailable',
        error: { code: 'host_offline' },
      },
    ],
  });

  // Unreadable chat activity is flagged, never shown as plain idle, and an
  // activity filter that depends on it fails instead.
  mockComputer.current.online = true;
  mockComputer.current.refuseHostWideSummaries = true;
  const unread = await rpc('tools/call', {
    name: 'task_list',
    arguments: { host: CONNECTED_HOST },
  });
  expect(unread).toMatchObject({
    isError: false,
    structuredContent: { activityUnavailable: true },
  });
  expect(JSON.stringify(unread.content)).toContain(
    'Chat activity could not be read',
  );
  const unreadEveryHost = await callTool('task_list', { host: 'all' });
  expect(unreadEveryHost.hosts).toContainEqual({
    host: CONNECTED_HOST,
    status: 'listed',
    activityUnavailable: true,
  });
  const unreadFiltered = await rpc('tools/call', {
    name: 'task_list',
    arguments: { host: CONNECTED_HOST, activity: ['active'] },
  });
  expect(unreadFiltered.isError).toBe(true);

  // A connector with the older catalog learns which field is gone.
  const stale = await rpc('tools/call', {
    name: 'task_list',
    arguments: { host: CONNECTED_HOST, status: ['running'] },
  });
  expect(stale.structuredContent).toMatchObject({
    code: 'invalid_argument',
    message: expect.stringContaining('does not take status'),
  });
  expect(mockComputer.current.violations).toEqual([]);
});

test('creates, sends and reads tasks on connected hosts', async () => {
  setUpConnectedBoundary();
  const created = await callTool('task_create', {
    host: CONNECTED_HOST,
    projectId: PROJECT_ID,
    idempotencyKey: 'connected-create',
    chat: { prompt: 'Create the connected task.' },
  });
  expect(created).toMatchObject({
    host: CONNECTED_HOST,
    taskId: TASK_ID,
    chatId: CHAT_ID,
  });

  const sent = await callTool('task_chat_send', {
    host: CONNECTED_HOST,
    taskId: TASK_ID,
    chatId: CHAT_ID,
    idempotencyKey: 'connected-send',
    text: 'Continue the connected task.',
    delivery: 'queue',
  });
  expect(sent).toMatchObject({
    host: CONNECTED_HOST,
    taskId: TASK_ID,
    chatId: CHAT_ID,
    delivery: 'started',
  });

  const read = await callTool('task_chat_get', {
    host: CONNECTED_HOST,
    taskId: TASK_ID,
    chatId: CHAT_ID,
  });
  expect(read).toMatchObject({
    host: CONNECTED_HOST,
    chat: { taskId: TASK_ID, chatId: CHAT_ID },
  });
  // One worktree, its chat and two instructions, all over the hosted
  // allowlist: the first with the create, the second on its own.
  const computer = mockComputer.current;
  expect(computer.violations).toEqual([]);
  expect(
    computer.invoked.filter((channel) => channel === 'worktree:create'),
  ).toHaveLength(1);
  expect(computer.chatCommands()).toEqual([
    'chat.create_tab',
    'chat.send_message',
    'chat.send_message',
  ]);
});

test('creates a connected task from a base branch and refuses a group it cannot apply', async () => {
  setUpConnectedBoundary();
  const created = await callTool('task_create', {
    host: CONNECTED_HOST,
    projectId: PROJECT_ID,
    idempotencyKey: 'connected-create-base-branch',
    from: { kind: 'base_branch', target: 'main' },
  });
  expect(created).toMatchObject({
    host: CONNECTED_HOST,
    taskId: TASK_ID,
    chatId: null,
  });
  const computer = mockComputer.current;
  expect(
    computer.invoked.filter((channel) => channel === 'worktree:create'),
  ).toHaveLength(1);

  // A computer connected for agents has no direct group or branch-checkout
  // create yet: refused with a typed capability error before any write.
  const before = computer.invoked.length;
  const grouped = await rpc('tools/call', {
    name: 'task_create',
    arguments: {
      host: CONNECTED_HOST,
      projectId: PROJECT_ID,
      idempotencyKey: 'connected-create-branch-group',
      from: { kind: 'branch', target: 'feature/phase-05' },
      group: { name: 'Planning', color: 'categorical-2' },
    },
  });
  expect(grouped).toMatchObject({
    isError: true,
    structuredContent: { kind: 'capability_unavailable' },
  });
  expect(computer.invoked.slice(before)).not.toContain('worktree:create');
  expect(computer.violations).toEqual([]);
});

test('runs the archive tools on connected hosts and refuses a delete there before asking or writing (CAN-7446)', async () => {
  setUpConnectedBoundary();
  seedConnectedTaskIdentity();
  seedConnectedChatIdentity();
  // host_get reports both archive tools supported on the connected host.
  const described = await callTool('host_get', { host: CONNECTED_HOST });
  const capabilities =
    isRecord(described) && Array.isArray(described.capabilities)
      ? described.capabilities
      : [];
  for (const name of ['task_chat_archive', 'task_delete']) {
    expect(capabilities).toContainEqual({ tool: name, supported: true });
  }
  // Deleting a task always asks first on a host that can delete; a computer
  // connected for agents only archives, so the refusal comes first: nothing
  // is pending and nothing reaches the computer.
  const refused = await rpc('tools/call', {
    name: 'task_delete',
    arguments: {
      host: CONNECTED_HOST,
      taskId: TASK_ID,
      idempotencyKey: 'connected-delete-confirmed',
      archive: false,
    },
  });
  expect(refused).toMatchObject({
    isError: true,
    structuredContent: { code: 'host_unsupported' },
  });
  expect([...pendingActionRows.values()]).toHaveLength(0);
  expect(mockComputer.current.invoked).toEqual([]);
});

test('reads groups, branches, hooks and chat plugins on a connected host (CAN-7445)', async () => {
  setUpConnectedBoundary();
  seedConnectedTaskIdentity();
  seedConnectedChatIdentity();
  seedPluginItemIdentity();
  const computer = mockComputer.current;
  const host = { host: CONNECTED_HOST };

  // Groups come from the workspace's snapshot `itemGroups`.
  computer.groups = [
    {
      id: 'grp-review',
      name: 'Review',
      color: 'categorical-1',
      collapsed: false,
      memberIds: [LOCAL_TASK_ID],
    },
  ];
  expect(
    await callTool('project_group_list', { ...host, projectId: PROJECT_ID }),
  ).toEqual({
    ...host,
    groups: [{ name: 'Review', color: 'categorical-1', taskCount: 1 }],
  });
  computer.groups = null;
  expect(
    await callTool('project_group_list', { ...host, projectId: PROJECT_ID }),
  ).toMatchObject({ code: 'unavailable' });

  // Branches only; a listed branch names the task already on it.
  const refs = await callTool('task_create_ref_list', {
    ...host,
    projectId: PROJECT_ID,
  });
  expect(refs).toMatchObject({
    ...host,
    nextCursor: null,
    source: 'live',
  });
  expect(refs.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'branch',
        target: 'main',
        isDefault: true,
        local: true,
        remote: true,
      }),
      expect.objectContaining({
        kind: 'branch',
        target: 'golden-task',
        existingTaskId: TASK_ID,
        checkedOut: true,
      }),
    ]),
  );
  expect(refs.items).toHaveLength(2);
  expect(
    await callTool('task_create_ref_list', {
      ...host,
      projectId: PROJECT_ID,
      kind: 'pr',
    }),
  ).toMatchObject({ code: 'capability_missing' });
  const branchTargets = computer.branchTargets;
  computer.branchTargets = {
    supported: false,
    branches: [],
    defaultBranch: null,
  };
  expect(
    await callTool('task_create_ref_list', { ...host, projectId: PROJECT_ID }),
  ).toMatchObject({ code: 'capability_missing' });
  computer.branchTargets = {
    supported: true,
    branches: [],
    defaultBranch: null,
    headUnborn: true,
  };
  expect(
    await callTool('task_create_ref_list', { ...host, projectId: PROJECT_ID }),
  ).toMatchObject({ items: [], nextCursor: null });
  computer.branchTargets = branchTargets;
  computer.malformed.add('home:list-branch-targets');
  expect(
    await callTool('task_create_ref_list', { ...host, projectId: PROJECT_ID }),
  ).toMatchObject({ code: 'unavailable' });
  computer.malformed.delete('home:list-branch-targets');

  // A cowork project has no repository: an empty list, without a read.
  computer.projects.push({
    localId: 'local-cowork',
    name: 'Notes',
    worktreeId: 'local-cowork-entry',
    branch: '',
    type: 'cowork',
  });
  seedRemoteEntity('PROJECT', 'projects', 'local-cowork', COWORK_PROJECT_ID);
  const branchReads = computer.argsFor('home:list-branch-targets').length;
  expect(
    await callTool('task_create_ref_list', {
      ...host,
      projectId: COWORK_PROJECT_ID,
    }),
  ).toMatchObject({ items: [], nextCursor: null });
  expect(computer.argsFor('home:list-branch-targets')).toHaveLength(
    branchReads,
  );

  // Hooks come from the worktree's activity entities.
  expect(
    await callTool('task_hook_list', { ...host, taskId: TASK_ID }),
  ).toEqual({
    ...host,
    hooks: [
      { hookKey: 'lint', name: 'Lint', trigger: 'on-commit', paused: false },
    ],
  });
  computer.malformed.add('worktree:activity-entities');
  expect(
    await callTool('task_hook_list', { ...host, taskId: TASK_ID }),
  ).toMatchObject({ code: 'unavailable' });
  computer.malformed.delete('worktree:activity-entities');
  computer.failing.add('worktree:activity-entities');
  expect(
    await callTool('task_hook_list', { ...host, taskId: TASK_ID }),
  ).toMatchObject({ code: 'unavailable' });
  computer.failing.delete('worktree:activity-entities');

  // A chat's plugins: the catalog, with the chat's own selection marked.
  computer.pluginSelectionsDetail = {
    collectionIds: [],
    skillRefs: [{ sourceId: 'user', skillName: 'review' }],
    pluginRefs: [],
  };
  expect(
    await callTool('task_chat_plugins_list', {
      ...host,
      taskId: TASK_ID,
      chatId: CHAT_ID,
    }),
  ).toEqual({
    ...host,
    items: [
      {
        itemId: PLUGIN_ITEM_ID,
        kind: 'skill',
        name: 'Review',
        selected: true,
        available: true,
      },
    ],
    nextCursor: null,
  });
  computer.malformed.add('plugin-catalog:list');
  expect(
    await callTool('task_chat_plugins_list', {
      ...host,
      taskId: TASK_ID,
      chatId: CHAT_ID,
    }),
  ).toMatchObject({ code: 'unavailable' });
  computer.malformed.delete('plugin-catalog:list');
  expect(computer.violations).toEqual([]);
});

test('pauses hooks and updates queued messages, tasks and chat settings on a connected host (CAN-7445)', async () => {
  setUpConnectedBoundary();
  seedConnectedTaskIdentity();
  seedConnectedChatIdentity();
  seedPluginItemIdentity();
  const computer = mockComputer.current;
  const host = { host: CONNECTED_HOST };

  // Hooks: a known hook is paused; an unknown one is refused before a write.
  const paused = await callTool('task_hook_pause_set', {
    ...host,
    taskId: TASK_ID,
    idempotencyKey: 'connected-hook-pause',
    paused: true,
    hookKey: 'lint',
  });
  expect(paused).toMatchObject({
    ...host,
    receipt: { operation: 'task_hook_pause_set' },
  });
  expect(computer.argsFor('hook:change-pause')).toEqual([
    {
      projectId: PROJECT_ID,
      worktreeId: LOCAL_TASK_ID,
      kind: 'pause',
      hookKey: 'lint',
    },
  ]);
  expect(
    await callTool('task_hook_pause_set', {
      ...host,
      taskId: TASK_ID,
      idempotencyKey: 'connected-hook-pause-missing',
      paused: true,
      hookKey: 'missing',
    }),
  ).toMatchObject({ code: 'not_found' });
  expect(computer.argsFor('hook:change-pause')).toHaveLength(1);

  // Queue: an edit the re-read confirms, and a cancel it finds unchanged.
  const chatChild = JSON.stringify([
    'worktree',
    PROJECT_ID,
    LOCAL_TASK_ID,
    LOCAL_CHAT_ID,
  ]);
  seedRemoteEntity('MESSAGE', chatChild, 'queued-edit', QUEUED_EDIT_ID);
  seedRemoteEntity('MESSAGE', chatChild, 'queued-cancel', QUEUED_CANCEL_ID);
  computer.queue = [
    { id: 'queued-edit', text: 'Later' },
    { id: 'queued-cancel', text: 'Later' },
  ];
  expect(
    await callTool('task_chat_queue_update', {
      ...host,
      taskId: TASK_ID,
      chatId: CHAT_ID,
      queuedMessageId: QUEUED_EDIT_ID,
      idempotencyKey: 'connected-queue-edit',
      action: 'edit',
      text: 'Sooner',
    }),
  ).toMatchObject({ ...host, outcome: 'edited' });
  expect(computer.queue[0]).toMatchObject({ text: 'Sooner' });
  computer.queueBehavior = 'ignore';
  expect(
    await callTool('task_chat_queue_update', {
      ...host,
      taskId: TASK_ID,
      chatId: CHAT_ID,
      queuedMessageId: QUEUED_CANCEL_ID,
      idempotencyKey: 'connected-queue-cancel',
      action: 'cancel',
    }),
  ).toMatchObject({ code: 'failed_precondition' });
  computer.queueBehavior = 'apply';
  // An edit would drop a queued message's attachments: refused unsent.
  computer.queue = [{ id: 'queued-edit', text: 'Later', hasAttachments: true }];
  const edits = computer.argsFor('chat:queue-edit').length;
  expect(
    await callTool('task_chat_queue_update', {
      ...host,
      taskId: TASK_ID,
      chatId: CHAT_ID,
      queuedMessageId: QUEUED_EDIT_ID,
      idempotencyKey: 'connected-queue-edit-attachments',
      action: 'edit',
      text: 'Sooner',
    }),
  ).toMatchObject({ code: 'failed_precondition' });
  expect(computer.argsFor('chat:queue-edit')).toHaveLength(edits);
  computer.queue = [];

  // Groups: an existing name matches case-insensitively, a new one is
  // created, a full project refuses without writing, and null ungroups.
  const scope = { workspaceLocalId: PROJECT_ID };
  computer.groups = [
    {
      id: 'grp-review',
      name: 'Review',
      color: 'categorical-1',
      collapsed: false,
      memberIds: ['local-other-task'],
    },
  ];
  expect(
    await callTool('task_update', {
      ...host,
      taskId: TASK_ID,
      idempotencyKey: 'connected-update-group-existing',
      group: { name: 'review' },
    }),
  ).toMatchObject({ fields: { group: 'applied' } });
  expect(computer.argsFor('sidebar-item-groups:move-item').at(-1)).toEqual({
    scope,
    itemId: LOCAL_TASK_ID,
    groupId: 'grp-review',
  });
  expect(
    await callTool('task_update', {
      ...host,
      taskId: TASK_ID,
      idempotencyKey: 'connected-update-group-new',
      group: { name: 'Planning', color: 'categorical-2' },
    }),
  ).toMatchObject({ fields: { group: 'applied' } });
  expect(computer.argsFor('sidebar-item-groups:create')).toEqual([
    { scope, itemId: LOCAL_TASK_ID, name: 'Planning', color: 'categorical-2' },
  ]);
  computer.groups = Array.from({ length: 100 }, (_, index) => ({
    id: `grp-${index}`,
    name: `Group ${index}`,
    color: 'neutral',
    collapsed: false,
    memberIds: [`local-task-${index}`],
  }));
  expect(
    await callTool('task_update', {
      ...host,
      taskId: TASK_ID,
      idempotencyKey: 'connected-update-group-full',
      group: { name: 'Another' },
    }),
  ).toMatchObject({ fields: { group: 'failed' } });
  expect(computer.argsFor('sidebar-item-groups:create')).toHaveLength(1);
  computer.groups = [];
  expect(
    await callTool('task_update', {
      ...host,
      taskId: TASK_ID,
      idempotencyKey: 'connected-update-ungroup',
      group: null,
    }),
  ).toMatchObject({ fields: { group: 'applied' } });
  expect(computer.argsFor('sidebar-item-groups:move-item').at(-1)).toEqual({
    scope,
    itemId: LOCAL_TASK_ID,
    groupId: null,
  });

  // Title and visibility.
  expect(
    await callTool('task_update', {
      ...host,
      taskId: TASK_ID,
      idempotencyKey: 'connected-update-title',
      title: 'Renamed',
      hidden: true,
    }),
  ).toMatchObject({ fields: { title: 'applied', hidden: 'applied' } });
  expect(computer.argsFor('worktree:set-label')).toEqual([
    { projectId: PROJECT_ID, worktreeId: LOCAL_TASK_ID, label: 'Renamed' },
  ]);
  expect(computer.argsFor('worktree:set-hidden')).toEqual([
    { projectId: PROJECT_ID, worktreeId: LOCAL_TASK_ID, hidden: true },
  ]);

  // Chat settings: each its own reviewed patch key.
  const commandsBefore = computer.commands.length;
  expect(
    await callTool('task_chat_update', {
      ...host,
      taskId: TASK_ID,
      chatId: CHAT_ID,
      idempotencyKey: 'connected-chat-update',
      settings: {
        thinkingLevel: 'high',
        planMode: true,
        plugins: [PLUGIN_ITEM_ID],
      },
    }),
  ).toMatchObject({
    ...host,
    fields: {
      thinkingLevel: 'applied',
      planMode: 'applied',
      plugins: 'applied',
    },
  });
  const patches = computer.commands
    .slice(commandsBefore)
    .filter((command) => command.type === 'chat.patch_tab_settings')
    .map((command) => command.patch);
  expect(patches).toEqual(
    expect.arrayContaining([
      { modelConfig: { thinkingLevel: 'high' } },
      { planMode: true },
      { pluginSelections: GOLDEN_SKILL_SELECTIONS },
    ]),
  );
  expect(patches).toHaveLength(3);
  expect(computer.violations).toEqual([]);

  // An older computer refuses the new channel or command before any write.
  computer.unavailable.add('worktree:set-label');
  expect(
    await callTool('task_update', {
      ...host,
      taskId: TASK_ID,
      idempotencyKey: 'connected-update-older',
      title: 'Older',
    }),
  ).toMatchObject({ code: 'host_unsupported' });
  computer.unavailable.add('chat:command');
  expect(
    await callTool('task_chat_update', {
      ...host,
      taskId: TASK_ID,
      chatId: CHAT_ID,
      idempotencyKey: 'connected-chat-update-older',
      settings: { thinkingLevel: 'low' },
    }),
  ).toMatchObject({ code: 'host_unsupported' });
});

test('starts and retargets a connected task from a listed branch (CAN-7445)', async () => {
  setUpConnectedBoundary();
  const computer = mockComputer.current;
  const refs = await callTool('task_create_ref_list', {
    host: CONNECTED_HOST,
    projectId: PROJECT_ID,
    query: 'main',
  });
  const items = Array.isArray(refs.items) ? refs.items : [];
  const target = isRecord(items[0]) ? items[0].target : undefined;
  expect(target).toBe('main');
  expect(
    await callTool('task_create', {
      host: CONNECTED_HOST,
      projectId: PROJECT_ID,
      idempotencyKey: 'connected-create-listed-branch',
      from: { kind: 'base_branch', target },
    }),
  ).toMatchObject({ host: CONNECTED_HOST, taskId: TASK_ID });
  expect(computer.argsFor('worktree:create')).toHaveLength(1);
  // Changing the base branch always asks first; the same call then applies.
  const retarget = {
    host: CONNECTED_HOST,
    taskId: TASK_ID,
    idempotencyKey: 'connected-update-listed-branch',
    baseBranch: target,
  };
  expect(await callTool('task_update', retarget)).toMatchObject({
    code: 'confirmation_required',
  });
  expect(computer.argsFor('worktree:set-tracked-base-branch')).toEqual([]);
  const { decidePendingActionForBrowser } = await import('../confirmation');
  expect(
    await decidePendingActionForBrowser({
      userId: userRow.id,
      sessionId: 1,
      pendingActionId: PENDING_ACTION_ID,
      decision: 'confirm',
      now: FIXED_NOW,
    }),
  ).toMatchObject({ ok: true });
  const updated = await callTool('task_update', retarget);
  expect(updated).toMatchObject({ fields: { baseBranch: 'applied' } });
  expect(computer.argsFor('worktree:set-tracked-base-branch')).toEqual([
    { workspaceId: PROJECT_ID, worktreeId: LOCAL_TASK_ID, baseBranch: 'main' },
  ]);
  expect(computer.violations).toEqual([]);
});

test('sets plugins on a connected create and send, and writes nothing on a computer without the catalog (CAN-7445)', async () => {
  setUpConnectedBoundary();
  seedPluginItemIdentity();
  const computer = mockComputer.current;
  const created = await callTool('task_create', {
    host: CONNECTED_HOST,
    projectId: PROJECT_ID,
    idempotencyKey: 'connected-create-plugins',
    chat: {
      prompt: 'Review the change.',
      settings: { plugins: [PLUGIN_ITEM_ID] },
    },
  });
  expect(created).toMatchObject({
    host: CONNECTED_HOST,
    taskId: TASK_ID,
    chatId: CHAT_ID,
  });
  const createTab = computer.commands.find(
    (command) => command.type === 'chat.create_tab',
  );
  expect(createTab?.pluginSelections).toEqual(GOLDEN_SKILL_SELECTIONS);

  const sent = await callTool('task_chat_send', {
    host: CONNECTED_HOST,
    taskId: TASK_ID,
    chatId: CHAT_ID,
    idempotencyKey: 'connected-send-plugins',
    text: 'Keep reviewing.',
    delivery: 'queue',
    settings: { plugins: [PLUGIN_ITEM_ID] },
  });
  expect(sent).toMatchObject({ host: CONNECTED_HOST, chatId: CHAT_ID });
  expect(computer.chatCommands().slice(-2)).toEqual([
    'chat.patch_tab_settings',
    'chat.send_message',
  ]);
  expect(computer.commands.at(-2)?.patch).toEqual({
    pluginSelections: GOLDEN_SKILL_SELECTIONS,
  });
  expect(computer.violations).toEqual([]);

  // An older computer refuses the catalog read: nothing is written.
  setUpConnectedBoundary();
  seedPluginItemIdentity();
  const older = mockComputer.current;
  older.unavailable.add('plugin-catalog:list');
  expect(
    await callTool('task_create', {
      host: CONNECTED_HOST,
      projectId: PROJECT_ID,
      idempotencyKey: 'connected-create-plugins-older',
      chat: {
        prompt: 'Review the change.',
        settings: { plugins: [PLUGIN_ITEM_ID] },
      },
    }),
  ).toMatchObject({ code: 'host_unsupported' });
  expect(older.invoked).not.toContain('worktree:create');
  expect(older.invoked).not.toContain('chat:command');
  expect(older.violations).toEqual([]);
});

test('a device-only connection lists the archive tools and refuses a delete before writing', async () => {
  setUpConnectedBoundary();
  seedConnectedTaskIdentity();
  const managed = policy.hosts.managed;
  policy.hosts.managed = false;
  try {
    const result = await rpc('tools/list');
    const listed = (Array.isArray(result.tools) ? result.tools : []).flatMap(
      (tool) =>
        isRecord(tool) && typeof tool.name === 'string' ? [tool.name] : [],
    );
    expect(listed).toContain('task_list');
    for (const name of ['task_chat_archive', 'task_delete']) {
      expect(listed).toContain(name);
    }
    // Only archive is available on a computer connected for agents.
    const refused = await rpc('tools/call', {
      name: 'task_delete',
      arguments: {
        host: CONNECTED_HOST,
        taskId: TASK_ID,
        idempotencyKey: 'device-only-delete',
        archive: false,
      },
    });
    expect(refused).toMatchObject({
      isError: true,
      structuredContent: { code: 'host_unsupported' },
    });
    expect([...pendingActionRows.values()]).toHaveLength(0);
  } finally {
    policy.hosts.managed = managed;
  }
  expect(mockComputer.current.invoked).toEqual([]);
});

test('starts, reads and stops a pipeline run on linux-managed', async () => {
  mockCloudRuns.clear();
  mockCallWebCoreOperation.mockImplementation(fakeWebCoreOperation);

  const started = await callTool('pipeline_run', {
    host: 'linux-managed',
    pipelineId: CLOUD_PIPELINE_ID,
    inputs: { topic: 'releases' },
    idempotencyKey: 'cloud-run',
  });
  expect(started).toMatchObject({
    host: 'linux-managed',
    run: {
      host: 'linux-managed',
      runId: CLOUD_RUN_ID,
      pipelineId: CLOUD_PIPELINE_ID,
      projectId: null,
      worktreeId: null,
      pipelineName: 'Nightly report',
      status: 'running',
    },
    admission: 'admitted',
    replayed: false,
  });
  expect(mockCallWebCoreOperation).toHaveBeenCalledWith(
    expect.anything(),
    'core.pipeline.execution.start',
    {
      scope: { targetId: 'cloud_sandbox_worker' },
      definitionId: CLOUD_PIPELINE_ID,
      owner: 'personal',
      inputs: { topic: 'releases' },
      _meta: { idempotencyKey: `mcp:${connectionExternalId}:cloud-run` },
    },
    expect.anything(),
  );

  expect(
    await callTool('pipeline_run_get', {
      host: 'linux-managed',
      runId: CLOUD_RUN_ID,
    }),
  ).toMatchObject({
    host: 'linux-managed',
    run: { runId: CLOUD_RUN_ID, status: 'running', outputTail: null },
    source: 'live',
  });

  expect(
    await callTool('pipeline_list', { host: 'linux-managed' }),
  ).toMatchObject({
    host: 'linux-managed',
    items: [
      {
        pipelineId: CLOUD_PIPELINE_ID,
        name: 'Nightly report',
        origin: 'shared',
        latestRun: { runId: CLOUD_RUN_ID, status: 'running' },
      },
    ],
    nextCursor: null,
  });

  const stopped = await callTool('pipeline_run_cancel', {
    host: 'linux-managed',
    runId: CLOUD_RUN_ID,
    idempotencyKey: 'cloud-stop',
  });
  expect(stopped).toMatchObject({
    host: 'linux-managed',
    run: { runId: CLOUD_RUN_ID, status: 'cancelled' },
  });
  expect(mockCallWebCoreOperation).toHaveBeenCalledWith(
    expect.anything(),
    'worker.pipeline.execution.cancel',
    {
      executionId: CLOUD_RUN_ID,
      _meta: { idempotencyKey: `mcp:${connectionExternalId}:cloud-stop` },
    },
    expect.anything(),
  );

  expect(
    await rpc('tools/call', {
      name: 'pipeline_run_get',
      arguments: {
        host: 'linux-managed',
        runId: '99999999-9999-4999-8999-999999999999',
      },
    }),
  ).toMatchObject({
    isError: true,
    structuredContent: { code: 'not_found' },
  });

  // A ceiling set after a start refuses new runs but still replays the
  // start its key recorded.
  policy.limits.aiCreditCeiling = '0';
  mockFindRunReceipt.mockImplementation(
    async (receipt: { idempotencyKey: string }) =>
      receipt.idempotencyKey === `mcp:${connectionExternalId}:cloud-run`
        ? { operation: {}, fingerprint: 'recorded' }
        : null,
  );
  try {
    expect(
      await callTool('pipeline_run', {
        host: 'linux-managed',
        pipelineId: CLOUD_PIPELINE_ID,
        inputs: { topic: 'releases' },
        idempotencyKey: 'cloud-run',
      }),
    ).toMatchObject({ host: 'linux-managed', run: { runId: CLOUD_RUN_ID } });
    expect(
      await rpc('tools/call', {
        name: 'pipeline_run',
        arguments: {
          host: 'linux-managed',
          pipelineId: CLOUD_PIPELINE_ID,
          idempotencyKey: 'cloud-run-new',
        },
      }),
    ).toMatchObject({
      isError: true,
      structuredContent: { code: 'credit_ceiling_exceeded' },
    });
  } finally {
    policy.limits.aiCreditCeiling = null;
  }

  // A run that started but could not be read back still names itself.
  mockCallWebCoreOperation.mockImplementation(
    async (session: unknown, method: string, params: unknown) => {
      if (method === 'worker.pipeline.execution.get')
        throw new Error('The read failed.');
      return fakeWebCoreOperation(session, method, params);
    },
  );
  expect(
    await rpc('tools/call', {
      name: 'pipeline_run',
      arguments: {
        host: 'linux-managed',
        pipelineId: CLOUD_PIPELINE_ID,
        idempotencyKey: 'cloud-run-unread',
      },
    }),
  ).toMatchObject({
    isError: true,
    structuredContent: {
      code: 'host_outcome_unknown',
      details: { run_id: CLOUD_RUN_ID },
    },
  });
});

/**
 * `count` Work Entries on linux-managed, newest first, each with its own Core
 * session. Sessions in `activeManagedSessions` have a running turn.
 */
function seedListedManagedTasks(count: number): void {
  setUpManagedBoundary();
  const newest = Date.parse('2026-11-01T00:00:00.000Z');
  for (let index = 0; index < count; index += 1) {
    const externalId = randomUUID();
    listedManagedChatIds.push(externalId);
    managedChatSessions.set(externalId, `session-${index}`);
    cloudChatRows.set(externalId, {
      ...cloudOwnerChatRow(externalId),
      id: 100 + index,
      title: `Managed ${index}`,
      createdAt: new Date(newest - index * 60_000),
    });
  }
  mockPrisma.cloudChat.findMany.mockImplementation(
    async (input: { where: Record<string, unknown>; take?: number }) => {
      const rows = listedManagedChatIds.flatMap((id) => {
        const row = cloudChatRows.get(id);
        return row === undefined ? [] : [row];
      });
      const clauses = Array.isArray(input.where.OR)
        ? input.where.OR.filter(isRecord)
        : [];
      if (isRecord(input.where.workspace)) {
        // task_list's candidates: newest first, after the cursor position.
        const before = clauses.find(
          (clause) =>
            isRecord(clause.createdAt) && clause.createdAt.lt instanceof Date,
        );
        const bound =
          before !== undefined &&
          isRecord(before.createdAt) &&
          before.createdAt.lt instanceof Date
            ? before.createdAt.lt
            : null;
        return rows
          .filter(
            (row) =>
              bound === null ||
              (row.createdAt instanceof Date && row.createdAt < bound),
          )
          .slice(0, input.take ?? rows.length)
          .map((row) => ({ ...row, workspace: { externalId: PROJECT_ID } }));
      }
      // A task's chats: its owner chat.
      return clauses.flatMap((clause) =>
        typeof clause.externalId === 'string' &&
        cloudChatRows.has(clause.externalId)
          ? [{ externalId: clause.externalId }]
          : [],
      );
    },
  );
  const sessionOf = (args: unknown[]): string => {
    const id = args.find(
      (arg) => typeof arg === 'string' && arg.startsWith('session-'),
    );
    return typeof id === 'string' ? id : SESSION_ID;
  };
  mockCoreFacade.getAgentSession.mockImplementation(
    async (...args: unknown[]) => {
      const id = sessionOf(args);
      return {
        id,
        protocolVersion: 2,
        status: 'OPEN',
        activeTurnId: activeManagedSessions.has(id) ? 'turn-running' : null,
      };
    },
  );
  mockCoreFacade.getAgentConversation.mockImplementation(
    async (...args: unknown[]) => ({
      protocolVersion: 2,
      sessionId: sessionOf(args),
      stateVersion: '0',
      turns: [],
      messages: [],
      hasMoreHistory: false,
      historyCursor: null,
    }),
  );
}

test('filters managed tasks before paging and resumes after each match', async () => {
  seedListedManagedTasks(60);
  // Both running tasks are past the first unfiltered page of 50.
  activeManagedSessions.add('session-55');
  activeManagedSessions.add('session-57');
  const unfiltered = await callTool('task_list', { host: 'linux-managed' });
  const firstPage = Array.isArray(unfiltered.items) ? unfiltered.items : [];
  expect(firstPage).toHaveLength(50);
  expect(
    firstPage.every(
      (row) =>
        isRecord(row) &&
        isRecord(row.activity) &&
        row.activity.status === 'idle',
    ),
  ).toBe(true);
  expect(typeof unfiltered.nextCursor).toBe('string');

  const active = await callTool('task_list', {
    host: 'linux-managed',
    activity: ['active'],
  });
  expect(active).toMatchObject({
    nextCursor: null,
    items: [
      {
        title: 'Managed 55',
        lifecycle: 'active',
        activity: { status: 'active', agent: { state: 'active' } },
        activeChats: [{ title: 'Managed 55' }],
      },
      { title: 'Managed 57' },
    ],
  });

  // One row a page: the cursor resumes after the first match, not past it.
  const first = await callTool('task_list', {
    host: 'linux-managed',
    activity: ['active'],
    limit: 1,
  });
  expect(first).toMatchObject({
    items: [{ title: 'Managed 55' }],
    nextCursor: expect.any(String),
  });
  const second = await callTool('task_list', {
    host: 'linux-managed',
    activity: ['active'],
    limit: 1,
    cursor: first.nextCursor,
  });
  expect(second.items).toMatchObject([{ title: 'Managed 57' }]);
  const rest =
    typeof second.nextCursor === 'string'
      ? await callTool('task_list', {
          host: 'linux-managed',
          activity: ['active'],
          limit: 1,
          cursor: second.nextCursor,
        })
      : { items: [], nextCursor: null };
  expect(rest).toMatchObject({ items: [], nextCursor: null });
});

test('creates, sends and reads tasks on linux-managed hosts', async () => {
  setUpManagedBoundary();
  const created = await callTool('task_create', {
    host: 'linux-managed',
    projectId: PROJECT_ID,
    idempotencyKey: 'managed-create',
    chat: { prompt: 'Create the managed task.' },
  });
  const managedChatId = requiredString(created, 'chatId');
  expect(created).toMatchObject({
    host: 'linux-managed',
    taskId: MANAGED_TASK_ID,
  });

  const sent = await callTool('task_chat_send', {
    host: 'linux-managed',
    taskId: MANAGED_TASK_ID,
    chatId: managedChatId,
    idempotencyKey: 'managed-send',
    text: 'Continue the managed task.',
    delivery: 'queue',
  });
  expect(sent).toMatchObject({
    host: 'linux-managed',
    taskId: MANAGED_TASK_ID,
    chatId: managedChatId,
    delivery: 'started',
  });

  const read = await callTool('task_chat_get', {
    host: 'linux-managed',
    taskId: MANAGED_TASK_ID,
    chatId: managedChatId,
  });
  expect(read).toMatchObject({
    host: 'linux-managed',
    chat: { taskId: MANAGED_TASK_ID, chatId: managedChatId },
  });
  expect(mockCreateCloudChatForActor).toHaveBeenCalled();
  expect(mockSendCloudConversationTurnForActor).toHaveBeenCalledTimes(2);
});

test('reports each managed chat setting outcome on its own', async () => {
  setUpManagedBoundary();
  const created = await callTool('task_create', {
    host: 'linux-managed',
    projectId: PROJECT_ID,
    idempotencyKey: 'managed-settings-create',
    chat: { prompt: 'Create the managed task.' },
  });
  const managedChatId = requiredString(created, 'chatId');
  mockReadManagedChatFields.mockResolvedValue({
    title: 'Managed task',
    titleGeneration: 0,
    modelDefinitionId: 'golden-model',
    modelSelectionMode: 'MANUAL',
    thinkingLevel: 'low',
    fastMode: false,
    pluginSelectionObservation: null,
  });
  mockResolveManagedChatModelFacts.mockResolvedValue({ resolvedAt: 0 });
  mockSetManagedChatThinkingLevel.mockResolvedValue({
    status: 'applied',
    changed: true,
    value: { thinkingLevel: 'high' },
  });

  const args = {
    host: 'linux-managed',
    taskId: MANAGED_TASK_ID,
    chatId: managedChatId,
    idempotencyKey: 'managed-settings-update',
    settings: { thinkingLevel: 'high', planMode: true },
  };
  const updated = await callTool('task_chat_update', args);
  expect(updated).toMatchObject({
    host: 'linux-managed',
    chat: { taskId: MANAGED_TASK_ID, chatId: managedChatId },
    fields: { thinkingLevel: 'applied', planMode: 'failed' },
  });
  expect(mockSetManagedChatThinkingLevel).toHaveBeenCalledWith(
    mockPrisma,
    expect.objectContaining({
      chatExternalId: managedChatId,
      thinkingLevel: 'high',
      expectedThinkingLevel: 'low',
    }),
  );

  expect(await callTool('task_chat_update', args)).toEqual(updated);
  expect(mockSetManagedChatThinkingLevel).toHaveBeenCalledTimes(1);
});

test('creates a linux-managed code-project task that completes on a same-key retry', async () => {
  setUpManagedBoundary();
  mockGetOwnedWorkspace.mockResolvedValue({
    id: 2,
    externalId: PROJECT_ID,
    ownerOrganization: null,
    executionKind: 'REPOSITORY',
    coreSandboxId: null,
    accountId: 4,
    accountExternalId: 'dddddddd-4444-4444-8444-444444444444',
    coreContextAccountId: 'managed-account',
  });
  mockGetOwnedRepositoryWorkspace.mockResolvedValue({
    workspace: { externalId: PROJECT_ID },
    repository: { ownerLogin: 'acme', repoName: 'widgets' },
  });
  let delivered = false;
  mockCreateCloudWorktree.mockImplementation(async () => ({
    pending: !delivered,
  }));
  mockGetCloudWorktreeCreation.mockImplementation(
    async (_userId: number, worktreeExternalId: string) => {
      const rootChatId = [...cloudChatRows.keys()][0] ?? null;
      return {
        creation: { pending: !delivered, chat: delivered ? {} : null },
        worktree: {
          id: worktreeExternalId,
          state: delivered ? 'READY' : 'CREATING',
          firstMessage: {
            chatId: rootChatId,
            text: delivered ? null : 'Fix the build.',
            status: delivered ? 'sent' : 'held',
            error: null,
            ...(delivered ? { messageId: 'accepted-message' } : {}),
          },
        },
      };
    },
  );
  const args = {
    host: 'linux-managed',
    projectId: PROJECT_ID,
    idempotencyKey: 'managed-code-create',
    title: 'Fix the build',
    chat: { prompt: 'Fix the build.' },
  };

  const pending = await rpc('tools/call', {
    name: 'task_create',
    arguments: args,
  });
  expect(pending).toMatchObject({
    isError: true,
    structuredContent: { code: 'host_in_progress' },
  });
  const taskId = nestedStringField(pending, 'task_id');
  expect(taskId).not.toBeNull();
  const [, , request, chatDefaults, firstMessage, serverOptions] =
    mockCreateCloudWorktree.mock.calls[0] ?? [];
  expect(request).toEqual({
    externalId: taskId,
    label: 'Fix the build',
    checkout: { kind: 'new-branch' },
  });
  const rootChatId = isRecord(chatDefaults) ? chatDefaults.externalId : null;
  expect(typeof rootChatId).toBe('string');
  expect(firstMessage).toMatchObject({ text: 'Fix the build.' });
  expect(serverOptions).toMatchObject({
    requireConversationV2: true,
    firstMessageOrigin: { kind: 'external_agent' },
  });

  // The service delivers the held message in the background; the retry adopts it.
  delivered = true;
  if (typeof rootChatId === 'string') {
    cloudChatRows.set(rootChatId, cloudOwnerChatRow(rootChatId));
  }
  const completed = await callTool('task_create', args);
  expect(completed).toMatchObject({
    host: 'linux-managed',
    taskId,
    chatId: rootChatId,
    setup: 'ready',
    delivery: 'started',
    receipt: { status: 'accepted' },
  });
  expect(mockCreateCloudWorktree.mock.calls[1]?.slice(2)).toEqual(
    mockCreateCloudWorktree.mock.calls[0]?.slice(2),
  );
  expect(await callTool('task_create', args)).toEqual(completed);
  expect(mockCreateCloudWorktree).toHaveBeenCalledTimes(2);
});

// CAN-7747: a new chat is conversation v2 or not created, so a create Core
// is not ready for is refused for a same-key retry instead of making v1.
test('refuses a linux-managed task create, retryably, while Core cannot start a v2 chat', async () => {
  setUpManagedBoundary();
  mockGetOwnedWorkspace.mockResolvedValue({
    id: 2,
    externalId: PROJECT_ID,
    ownerOrganization: null,
    executionKind: 'REPOSITORY',
    coreSandboxId: null,
    accountId: 4,
    accountExternalId: 'dddddddd-4444-4444-8444-444444444444',
    coreContextAccountId: 'managed-account',
  });
  mockGetOwnedRepositoryWorkspace.mockResolvedValue({
    workspace: { externalId: PROJECT_ID },
    repository: { ownerLogin: 'acme', repoName: 'widgets' },
  });
  const { CloudConversationV2UnavailableError } =
    await import('@/lib/cloud/cloud-service');
  mockCreateCloudWorktree.mockRejectedValue(
    new CloudConversationV2UnavailableError(),
  );

  expect(
    await callTool('task_create', {
      host: 'linux-managed',
      projectId: PROJECT_ID,
      idempotencyKey: 'managed-code-create-v2-unready',
      title: 'Fix the build',
      chat: { prompt: 'Fix the build.' },
    }),
  ).toMatchObject({ code: 'unavailable', retry: 'same_idempotency_key' });
});
