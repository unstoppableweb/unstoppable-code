import { isDeepStrictEqual } from 'node:util';
import {
  memoryAdmissionFixture,
  reservationKey,
} from '@/lib/cloud/__tests__/memory-admission-fixture';

jest.mock('@/lib/auth', () => ({}));
const logged = jest.fn();
jest.mock('@/lib/logger', () => ({
  loggerFor: () => ({
    info: (...args: unknown[]) => logged(...args),
    warn: (...args: unknown[]) => logged(...args),
  }),
}));
jest.mock('@/lib/prisma', () => ({
  get prisma() {
    return db;
  },
}));
jest.mock('@/lib/agentic-core/core-facade', () => ({
  getCoreFacade: () => ({
    getAgentSession: async () => world.session,
    getSandbox: async () => {
      world.onCoreRead();
      return world.sandbox;
    },
    listMessages: async () => [],
    getAgentConversation: async () => {
      world.conversationReads += 1;
      return world.conversation;
    },
  }),
}));
jest.mock('@/lib/memory-sync/rate-window', () => ({
  consumeMemorySyncRateWindow: async ({ bucket }: { bucket: string }) => ({
    limited: bucket === world.limited,
    retryAfterMs: 60_000,
  }),
}));
jest.mock('@/lib/memory-sync/usage-store', () => ({
  addLockedMemoryUsage: async (
    _tx: unknown,
    _scope: number,
    { deltas }: { deltas: Map<string, unknown> },
  ) => {
    await world.onUsage();
    world.used.push(...deltas.keys());
    return { ok: true };
  },
}));
jest.mock('@/lib/cloud/cloud-service', () => ({
  getOwnedChat: async () => ({
    ...callerScope,
    taskId: callerScope.worktreeId,
    ownerIsGuest: false,
    coreAgentSessionId: 'trusted-session',
    workspaceExecutionKind: world.chat.workspace.executionKind,
    workspaceOwnerOrganization: world.workspaceOrganization,
  }),
}));
jest.mock('@/lib/memory-sync/cloud-read-context', () => {
  const actual = jest.requireActual('@/lib/memory-sync/cloud-read-context');
  return {
    ...actual,
    cloudReadAdmission: async (...args: unknown[]) =>
      world.saveAdmission ?? actual.cloudReadAdmission(...args),
  };
});
jest.mock('@/lib/feature-flags/memory-sync', () => ({
  isMemorySyncEnabledForUserId: async () => world.syncEnabled,
  isMemorySyncEnabledForApiUser: async () => true,
}));
jest.mock('@/lib/feature-flags/context', () => ({
  buildBrowserUserFeatureFlagContext: async () => ({ kind: 'user', key: '7' }),
  buildApiUserFeatureFlagContext: () => ({ kind: 'user', key: '7' }),
}));
jest.mock('@/lib/feature-flags/server', () => ({
  serverOnlyVariation: async (
    key: string,
    context: { cloudMemoryChatKind?: string },
  ) => world.flag(key, context.cloudMemoryChatKind),
}));
jest.mock('@/lib/memory-sync/settings-service', () => ({
  isMemoryOriginBlocked: async () => world.originBlocked,
  readMemorySyncSettings: async () => ({
    enabled: true,
    userScope: 'sync',
    defaultProjectScope: 'sync',
    serverConsolidation: 'disallowed',
  }),
  projectMemorySyncMode: async () => world.projectMode,
}));
jest.mock('@/lib/tracked-workspaces/tracked-workspace-authorizer', () => ({
  resolveTrackedWorkspaceAccess: async (...args: unknown[]) =>
    world.team === null
      ? world.project
      : jest
          .requireActual(
            '@/lib/tracked-workspaces/tracked-workspace-authorizer',
          )
          .resolveTrackedWorkspaceAccess(...args),
}));
jest.mock('@/lib/web-core/idempotency', () => ({
  withIdempotency: jest.requireActual('@/lib/web-core/idempotency')
    .withIdempotency,
  withTransactionalIdempotency: (
    _session: unknown,
    _operation: unknown,
    _key: unknown,
    _params: unknown,
    run: (tx: unknown) => Promise<unknown>,
  ) => run(db),
}));
jest.mock('@/lib/agent-actions/agent-core-session', () => ({
  webAgentCoreSession: async () => agentSession,
}));
jest.mock('@/lib/agent-actions/session-context', () => ({
  resolveAgentActionSessionContext: async () => ({ ok: true, host: host() }),
  resolveAgentActionPrompter: async () => 'owner',
  resolveAgentActionTurnKey: async () => 'turn-1',
}));
jest.mock('@/lib/agent-actions/web-receipt-store', () => ({
  createWebAgentActionReceipts: jest.requireActual('@canopy/agent-actions')
    .createInMemoryAgentActionReceipts,
}));
jest.mock('@/lib/memory-sync/realtime', () => ({
  publishMemoryScopeSignal: async () => {},
}));
jest.mock('@/lib/web-core/in-process', () => ({
  callWebCoreOperation: async (
    session: WebCoreSession,
    name: keyof typeof operations,
    params: unknown,
    schema: { parse(value: unknown): unknown },
  ) => {
    const operation = operations[name];
    if (operation.available && !(await operation.available(session)))
      throw refuse('capability_unavailable', 'Cloud memory is unavailable.');
    return schema.parse(await operation.handle({ session, params }));
  },
}));

import { loadConformanceWorld } from '@canopy/agent-actions/conformance';
import {
  MemoryEntryGetResultSchema,
  MemorySearchResultSchema,
} from '@canopy/protocol/canopy-core';
import { MEMORY_SYNC_LIMITS } from '@canopy/protocol/memory-sync';
import { webHost } from '@/lib/agent-actions/__tests__/fixtures';
import { handleAgentActionMcpRequest } from '@/lib/agent-actions/mcp-endpoint';
import { SERVER_ONLY_FEATURE_FLAGS as FLAGS } from '@/lib/feature-flags/server-only';
import {
  reconcileCloudMemoryDelivery,
  resolveCloudMemoryGate,
} from '@/lib/memory-sync/cloud-memory-gate';
import {
  resolveCloudMemoryScope,
  type CloudMemoryAdmission,
  type CloudMemorySettingsSnapshot,
} from '@/lib/memory-sync/cloud-memory-policy';
import {
  attachMemoryToCapabilityBundle,
  buildMemoryCloudSessionPayload,
} from '@/lib/memory-sync/cloud-session';
import {
  recordCloudMemoryIsolation,
  recordCloudMemoryTurn,
  resolveTrustedCloudMemoryAdmission,
} from '@/lib/memory-sync/cloud-trusted-admission';
import { sealMemoryDocument, sealMemoryNote } from '@/lib/memory-sync/crypto';
import { readMemoryChangesPage } from '@/lib/memory-sync/feed-store';
import {
  memoryNoteRecord,
  type MemoryNoteRecordRow,
} from '@/lib/memory-sync/note-records';
import { memoryScopeCursor } from '@/lib/memory-sync/scope-store';
import { deleteSubTeam, setSubTeamMembership } from '@/lib/teams/team-service';
import { WEB_CORE_CHAT_HISTORY_OPERATIONS } from '../chat-history';
import { WEB_CORE_CLOUD_MEMORY_CONSENT_OPERATIONS as consent } from '../cloud-memory-consent';
import type { WebCoreSession } from '../connections';
import { WEB_CORE_MEMORY_READ_OPERATIONS as reads } from '../memory-reads';
import { WEB_CORE_MEMORY_WRITE_OPERATIONS as writes } from '../memory-writes';
import { refuse } from '../operations';
import { outcome, webCoreTestSession } from './outcome';

const operations = { ...reads, ...writes, ...WEB_CORE_CHAT_HISTORY_OPERATIONS };
const SCOPE = '12345678-1234-4234-8234-123456789012';
const PROJECT_SCOPE = '12345678-1234-4234-8234-123456789015';
const PROJECT = '12345678-1234-4234-8234-123456789013';
const ORG = { id: 81, externalId: '12345678-1234-4234-8234-123456789014' };
const callerScope = {
  workspaceId: 'ws-1',
  worktreeId: 'task-1',
  chatId: 'chat-1',
};
const agentSession: WebCoreSession = {
  ...webCoreTestSession(7),
  user: { ...webCoreTestSession(7).user, status: 'ACTIVE' },
  auth: { kind: 'agent-chat', chatId: 'chat-1' },
};
const host = () => ({
  ...webHost(loadConformanceWorld()),
  scope: callerScope,
});

type Note = MemoryNoteRecordRow & {
  id: bigint;
  bodyBytes: number;
  memoryScopeId: number;
};
function note(
  id: number,
  body = 'The omitted fact is cobalt.',
  overrides: Partial<Note> = {},
): Note {
  const externalId = `01H${String(id).padStart(23, '0')}`;
  const sealed = sealMemoryNote({
    scopeId: SCOPE,
    noteId: externalId,
    body,
    meta: JSON.stringify({ source: null, importSource: null }),
    contentHash: '0'.repeat(64),
    importOriginKey: null,
  });
  return {
    id: BigInt(id),
    memoryScopeId: 11,
    externalId,
    state: 'PENDING',
    kind: 'INBOX',
    fileKey: 'inbox/note.md',
    bodyEncrypted: sealed.body,
    metaEncrypted: sealed.meta,
    keyVersion: sealed.keyVersion,
    bodyBytes: sealed.bodyBytes,
    deviceId: 'device',
    deviceLabel: 'Device',
    originProjectId: null,
    originOrganizationId: null,
    supersedesExternalId: null,
    noteCreatedAt: new Date(0),
    noteModifiedAt: new Date(0),
    receivedAt: new Date(0),
    consumedInRevision: null,
    closedAt: null,
    ...overrides,
  };
}
function currentDocument(content: string) {
  const sealed = sealMemoryDocument(SCOPE, 'MEMORY.md', 1, content);
  return {
    id: BigInt(99),
    memoryScopeId: 11,
    path: 'MEMORY.md',
    pathIdentity: 'MEMORY.md',
    revisionAdded: 1,
    contentEncrypted: sealed.envelope,
    keyVersion: sealed.keyVersion,
    contentBytes: sealed.contentBytes,
    contentDigest: sealed.contentDigest,
  };
}

const { reservations, delegate } = memoryAdmissionFixture();
const settings: CloudMemorySettingsSnapshot = {
  id: 1,
  revision: 2,
  enabled: true,
  userScopeMode: 'SYNC',
  defaultProjectScopeMode: 'SYNC',
  cloudAgentUseAllowed: true,
};
const scopeRow = (
  id: number,
  externalId: string,
  projectExternalId: string | null,
) => ({
  id,
  externalId,
  kind: projectExternalId === null ? 'USER' : 'PROJECT',
  projectExternalId,
  revision: 1,
  changeSeq: 1,
  feedGeneration: 1,
  userId: 7,
  syncState: 'ACTIVE',
  storedBytes: BigInt(0),
  trackedWorkspaceId: null,
  trackedWorkspace: null,
  oldestPendingAt: null,
});
type ScopeRow = ReturnType<typeof scopeRow>;
const NOT_THEIRS: ScopeRow[] = [
  { ...scopeRow(21, 'other-user', null), userId: 8 },
  { ...scopeRow(22, 'other-user-project', PROJECT), userId: 8 },
  { ...scopeRow(23, 'inactive', null), syncState: 'PURGED' },
  { ...scopeRow(24, 'inactive-project', PROJECT), syncState: 'PURGED' },
  scopeRow(25, 'other-project', 'other-project'),
];
const projectAccess = (
  workspace: Record<string, unknown> = {},
): { ok: boolean; workspace?: Record<string, unknown> } => ({
  ok: true,
  workspace: {
    id: 1,
    externalId: PROJECT,
    state: 'ACTIVE',
    privateMemory: false,
    ownerOrganizationId: null,
    ...workspace,
  },
});
const account = { isAnonymous: false, status: 'ACTIVE' };
const chatIdentity = {
  id: 1,
  externalId: 'chat-1',
  workspaceId: 1,
  cloudWorktreeId: null,
  coreAgentSessionId: 'trusted-session',
  coreProvisioningTracked: true,
  memoryUsedAt: null,
  boundCoreSandboxId: null,
  spawnedByChatExternalId: null,
  delegationClaimedAt: null,
  delegationParentCoreSessionId: null,
  continuedFromCoreSessionId: null,
};
interface StoredChat {
  sharedContainer: object | null;
  cloudWorktree: object | null;
  agentSpawnDepth: number;
  memoryIsolationInvalidated: boolean;
  memoryIsolationSessionId: string | null;
  memoryIsolationSandboxId: string | null;
  memoryIsolationProviderSessionId: string | null;
  workspace: {
    executionKind: string;
    coreSandboxId: string;
    ownerOrganizationId: number | null;
    memoryProjectBinding: object | null;
    account: { userId: number; coreContextAccountId: string; user: object };
  };
}
const storedChat = (): StoredChat => ({
  ...chatIdentity,
  memoryIsolationInvalidated: false,
  memoryIsolationSessionId: 'trusted-session',
  memoryIsolationSandboxId: 'sandbox',
  memoryIsolationProviderSessionId: 'birth',
  agentSpawnDepth: 0,
  sharedContainer: null,
  cloudWorktree: null,
  workspace: {
    executionKind: 'COWORK',
    coreSandboxId: 'sandbox',
    ownerOrganizationId: null,
    memoryProjectBinding: { kind: 'none' },
    account: { userId: 7, coreContextAccountId: 'account', user: account },
  },
});
const receipt = {
  cloudChatId: 1,
  coreSessionId: 'trusted-session',
  clientRequestId: 'accepted',
  actorUserId: 7,
  coreTurnId: 'turn',
  coreTurnRevision: 1,
  coreMessageId: 'prompt',
  coreAcceptedStateVersion: BigInt(10),
};
const running = (
  turnId = 'turn',
  userMessageId = 'prompt',
  clientRequestId = 'accepted',
) => ({
  protocolVersion: 2,
  sessionId: 'trusted-session',
  turns: [
    { turnId, revision: 1, clientRequestId, status: 'RUNNING', userMessageId },
  ],
  messages: [{ id: userMessageId, role: 'USER', turnId, clientRequestId }],
});
const coreSession = (turnId = 'turn') => ({
  id: 'trusted-session',
  protocolVersion: 2,
  activeTurnId: `conversation-turn:${turnId}:generation:1`,
});

interface World {
  flag: (key: string, chatKind?: string) => boolean;
  syncEnabled: boolean;
  settings: CloudMemorySettingsSnapshot | null;
  settingsFail: boolean;
  member: boolean;
  project: ReturnType<typeof projectAccess>;
  projectMode: string;
  userScope: ScopeRow | null;
  projectScope: ScopeRow | null;
  originBlocked: boolean;
  workspaceOrganization: typeof ORG | null;
  chat: StoredChat;
  siblings: number;
  sandbox: { externalId: string; status: string; providerSessionId: string };
  session: ReturnType<typeof coreSession>;
  conversation: object;
  conversationReads: number;
  notes: Note[];
  documents: ReturnType<typeof currentDocument>[];
  pending: number;
  limited: string;
  saveAdmission: CloudMemoryAdmission | null;
  feed: unknown[];
  receipts: Map<string, { id: number; digest: unknown; outcome: unknown }>;
  exposed: number;
  used: string[];
  onCoreRead: () => void;
  onLock: (table: string, sql: string, values: readonly unknown[]) => void;
  onUsage: () => void | Promise<void>;
  team: 'member' | 'removed' | null;
  organizationHeld: Promise<void>;
}
const freshWorld = (): World => ({
  flag: () => true,
  syncEnabled: true,
  settings,
  settingsFail: false,
  member: true,
  project: projectAccess(),
  projectMode: 'sync',
  userScope: scopeRow(11, SCOPE, null),
  projectScope: scopeRow(12, PROJECT_SCOPE, PROJECT),
  originBlocked: false,
  workspaceOrganization: null,
  chat: storedChat(),
  siblings: 1,
  sandbox: {
    externalId: 'sandbox',
    status: 'READY',
    providerSessionId: 'birth',
  },
  session: coreSession(),
  conversation: running(),
  conversationReads: 0,
  notes: [],
  documents: [],
  pending: 0,
  limited: '',
  saveAdmission: null,
  feed: [],
  receipts: new Map(),
  exposed: 0,
  used: [],
  onCoreRead: () => {},
  onLock: () => {},
  onUsage: () => {},
  team: null,
  organizationHeld: Promise.resolve(),
});
let world = freshWorld();

const readSettings = async () => {
  if (world.settingsFail) throw new Error('settings unavailable');
  return world.settings;
};
interface MemberQuery {
  where: { userId?: number; organizationId_userId?: { userId: number } };
}
const membership = async ({ where }: MemberQuery) => {
  const userId = where.userId ?? where.organizationId_userId?.userId ?? 7;
  if (userId === 7 && !world.member) return null;
  return {
    id: userId,
    userId,
    organizationId: ORG.id,
    organization: { ...ORG, name: 'Acme', personalOwnerUserId: null },
    role: userId === 7 ? 'MEMBER' : 'OWNER',
    createdAt: new Date(0),
  };
};
const leaveTeam = async () => {
  world.team = 'removed';
  return { count: 1 };
};
type Wanted =
  | { gt?: bigint; lte?: number; in?: readonly unknown[] }
  | bigint
  | number
  | string
  | null;
interface RowQuery {
  where: Record<string, Wanted | undefined>;
  take?: number;
}
function meets(value: unknown, wanted: Wanted | undefined): boolean {
  if (wanted === undefined) return true;
  if (typeof wanted !== 'object' || wanted === null) return value === wanted;
  const { gt, lte, in: among, ...unknown } = wanted;
  expect(unknown).toEqual({});
  return (
    (gt === undefined || (typeof value === 'bigint' && value > gt)) &&
    (lte === undefined || (typeof value === 'number' && value <= lte)) &&
    (among === undefined || among.includes(value))
  );
}
const askedFor = <Row extends object>(
  rows: readonly Row[],
  { where, take }: RowQuery,
): Row[] =>
  rows
    .filter((row) =>
      Object.entries(where).every(([key, wanted]) =>
        meets(Reflect.get(row, key) ?? null, wanted),
      ),
    )
    .slice(0, take);
const scopeWhere = (matches: (scope: ScopeRow) => boolean) =>
  [...NOT_THEIRS, world.userScope, world.projectScope].find(
    (scope) => scope !== null && matches(scope),
  ) ?? null;
async function queryRaw(
  query: readonly string[] | { strings: string[]; values: unknown[] },
  ...params: unknown[]
): Promise<unknown[]> {
  if (
    !('strings' in query) ||
    !query.strings.join('').includes('idempotency')
  ) {
    const sql = ('strings' in query ? query.strings : query).join('');
    const table = /FROM "?(\w+)/.exec(sql)?.[1] ?? '';
    world.onLock(table, sql.trim(), 'strings' in query ? query.values : params);
    if (table !== 'memory_sync_scopes') return [{ id: 11 }];
    const [sought] = 'strings' in query ? query.values : params;
    return [sought].flat().flatMap((key) => {
      const scope = scopeWhere(
        (row) => key === row.id || key === row.externalId,
      );
      return scope ? [{ id: scope.id }] : [];
    });
  }
  const key = JSON.stringify(query.values.slice(0, 3));
  const known = world.receipts.get(key);
  if (!query.strings.join('').includes('INSERT'))
    return known
      ? [{ paramsDigest: known.digest, outcome: known.outcome }]
      : [];
  if (known) return [];
  const id = world.receipts.size + 1;
  world.receipts.set(key, { id, digest: query.values[3], outcome: null });
  return [{ id }];
}
async function executeRaw(
  query: readonly string[] | { strings: string[]; values: unknown[] },
): Promise<number> {
  if (!('strings' in query)) return 0;
  const [first, , id] = query.values;
  for (const [key, row] of world.receipts) {
    if (query.strings.join('').includes('SET "outcome"')) {
      if (row.id === id) row.outcome = JSON.parse(String(first));
    } else if (row.id === first && row.outcome === null)
      world.receipts.delete(key);
  }
  return 1;
}
const db = {
  async $transaction(run: (tx: unknown) => Promise<unknown>): Promise<unknown> {
    const lock: { release?: () => void } = {};
    const $queryRaw: typeof queryRaw = async (query, ...params) => {
      const sql = ('strings' in query ? query.strings : query).join('');
      if (!lock.release && /FROM organizations\s[^]*FOR UPDATE/.test(sql)) {
        const held = world.organizationHeld;
        world.organizationHeld = new Promise(
          (resolve) => (lock.release = resolve),
        );
        await held;
      }
      return queryRaw(query, ...params);
    };
    try {
      return await run({ ...db, $queryRaw });
    } finally {
      lock.release?.();
    }
  },
  $queryRaw: queryRaw,
  $executeRaw: executeRaw,
  cloudMemoryTurnAdmission: delegate,
  user: {
    findUnique: async () => ({ id: 7, ...account, email: 'test@example.com' }),
  },
  organizationUser: {
    findFirst: membership,
    findUnique: membership,
    findMany: async (query: MemberQuery) =>
      'user' in query.where ? [] : [await membership(query)],
  },
  organizationConfig: {
    findFirst: async () => null,
    findUnique: async () => null,
  },
  organization: {
    findUnique: async () => ({
      ...ORG,
      users: [{ userId: 8, role: 'OWNER', user: { name: 'Owner' } }],
      organizationTeams: [],
    }),
  },
  organizationTeam: {
    findFirst: async () => ({ id: 51 }),
    delete: leaveTeam,
  },
  organizationTeamUser: { deleteMany: leaveTeam },
  sharedArtifactRepublishGrant: { updateMany: async () => ({ count: 0 }) },
  customSkill: { findMany: async () => [] },
  trackedWorkspace: {
    findFirst: async () => ({
      ...world.project.workspace,
      ownerType: 'ORGANIZATION',
      ownerOrganization: ORG,
      visibility: 'ORGANIZATION',
    }),
  },
  trackedWorkspaceUserGrant: { count: async () => 0 },
  trackedWorkspaceOrganizationGrant: { count: async () => 0 },
  trackedWorkspaceTeamGrant: {
    count: async () => (world.team === 'member' ? 1 : 0),
  },
  memorySyncSettings: {
    findUnique: readSettings,
    createMany: async () => ({ count: 1 }),
    async updateMany({
      where,
      data,
    }: {
      where: { userId: number; revision: number };
      data: { cloudAgentUseAllowed: boolean; revision: { increment: number } };
    }) {
      const current = world.settings;
      if (where.userId !== 7 || current?.revision !== where.revision)
        return { count: 0 };
      world.settings = {
        ...current,
        revision: where.revision + data.revision.increment,
        cloudAgentUseAllowed: data.cloudAgentUseAllowed,
      };
      return { count: 1 };
    },
  },
  cloudChat: {
    findUnique: async () => world.chat,
    findFirst: async () => world.chat,
    findUniqueOrThrow: async () => world.chat,
    count: async () => world.siblings,
    async updateMany({
      where,
      data,
    }: {
      where: { memoryIsolationInvalidated?: boolean };
      data: object;
    }) {
      if (
        where.memoryIsolationInvalidated !==
        world.chat.memoryIsolationInvalidated
      )
        return { count: 0 };
      Object.assign(world.chat, data);
      return { count: 1 };
    },
    async update() {
      world.exposed += 1;
    },
  },
  memoryScope: {
    findFirst: async ({ where }: { where: Partial<ScopeRow> }) =>
      scopeWhere((row) => isDeepStrictEqual(row, { ...row, ...where })),
    findUnique: async ({ where }: { where: { id: number } }) =>
      scopeWhere((row) => row.id === where.id),
    findUniqueOrThrow: async ({ where }: { where: { id: number } }) =>
      scopeWhere((row) => row.id === where.id),
    update: async () => ({ changeSeq: BigInt(2), feedGeneration: 1 }),
  },
  memoryDocumentVersion: {
    findMany: async (query: RowQuery) => askedFor(world.documents, query),
    findFirst: async (query: RowQuery) =>
      askedFor(world.documents, query)[0] ?? null,
  },
  memoryNote: {
    findMany: async (query: RowQuery) => askedFor(world.notes, query),
    findFirst: async (query: RowQuery) =>
      askedFor(world.notes, query)[0] ?? null,
    findUnique: async ({
      where,
    }: {
      where: { memoryScopeId_externalId: Partial<Note> };
    }) =>
      world.notes.find((row) =>
        isDeepStrictEqual(row, { ...row, ...where.memoryScopeId_externalId }),
      ) ?? null,
    count: async () => world.pending,
    async create({ data }: { data: Partial<Note> }) {
      const row = note(world.notes.length + 1, '', data);
      world.notes.push(row);
      return { id: row.id };
    },
  },
  memoryChange: {
    findMany: async () =>
      world.notes.map((memoryNote) => ({
        seq: BigInt(2),
        kind: 'NOTE_PUT',
        memoryNote,
      })),
    async create({ data }: { data: unknown }): Promise<void> {
      world.feed.push(data);
    },
  },
};

const owner: CloudMemoryAdmission = {
  chatKind: 'normal',
  engine: 'tool-loop',
  ownerUserId: 7,
  actorUserId: 7,
  ownerIsGuest: false,
  ownerIsActive: true,
  audience: 'owner-only',
  execution: 'root',
  isolatedForCurrentOwner: true,
  organizationId: null,
  project: { kind: 'none' },
};
const inProject: CloudMemoryAdmission = {
  ...owner,
  project: { kind: 'tracked', projectId: PROJECT },
};
const UNSAFE: Partial<CloudMemoryAdmission>[] = [
  { actorUserId: 8 },
  { actorUserId: null },
  { ownerIsGuest: true },
  { ownerIsActive: false },
  { audience: 'shared' },
  { audience: 'unknown' },
  { execution: 'delegated' },
  { execution: 'unmanaged' },
  { isolatedForCurrentOwner: false },
  { project: { kind: 'unresolved' } },
];
async function reach(admission: CloudMemoryAdmission) {
  const decision = await resolveCloudMemoryScope(admission);
  return decision.kind === 'allowed'
    ? decision.scopes.map((scope) => scope.externalId)
    : decision.reason;
}
const turnOff = (...keys: { key: string }[]): void => {
  world.flag = (key) => !keys.some((flag) => flag.key === key);
};
const bindRepository = (): void => {
  Object.assign(world.chat, {
    cloudWorktreeId: 2,
    boundCoreSandboxId: 'sandbox',
    cloudWorktree: {
      coreSandboxId: 'sandbox',
      state: 'READY',
      sandboxRecoveryNeededAt: null,
    },
  });
};
const bindProject = (organizationId: number | null = null): void => {
  world.project = projectAccess({ ownerOrganizationId: organizationId });
  world.chat.workspace.ownerOrganizationId = organizationId;
  world.chat.workspace.memoryProjectBinding = {
    kind: 'tracked',
    projectId: PROJECT,
  };
};
const refused = (kind: string) => ({ payload: { kind } });

const search = async (query = 'cobalt', cursor?: string) =>
  MemorySearchResultSchema.parse(
    await reads['core.memory.search'].handle({
      session: agentSession,
      params: { scope: callerScope, query, ...(cursor && { cursor }) },
    }),
  );
const read = async (
  fileKey: string,
  overrides: object = {},
  session = agentSession,
) =>
  MemoryEntryGetResultSchema.parse(
    await reads['core.memory.entry.get'].handle({
      session,
      params: { scope: callerScope, memory: 'user', fileKey, ...overrides },
    }),
  );
const keyOf = async (query?: string): Promise<string> => {
  const fileKey = (await search(query)).hits[0]?.fileKey;
  if (!fileKey) throw new Error('expected a hit');
  return fileKey;
};
const save = (content = 'Remember cobalt.', overrides: object = {}) =>
  writes['core.memory.entry.append'].handle({
    session: agentSession,
    params: {
      scope: callerScope,
      memory: 'user',
      content,
      source: { provider: 'forged', chatId: 'foreign', sessionId: 'foreign' },
      _meta: { idempotencyKey: 'save-1' },
      ...overrides,
    },
  });
async function mcp(method: string, params?: unknown): Promise<string> {
  const response = await handleAgentActionMcpRequest(
    new Request('https://synthetic.test/mcp', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  );
  return JSON.stringify(await response.json());
}
const callTool = (name: string, args: object): Promise<string> =>
  mcp('tools/call', { name, arguments: args });
const dispatch = (type: string, args: object): Promise<string> =>
  callTool('DispatchAction', { action: { type, ...args } });

beforeEach(() => {
  logged.mockClear();
  process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 19).toString(
    'base64',
  );
  process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = '1';
  world = freshWorld();
  world.notes = [note(1)];
  reservations.clear();
  reservations.set(reservationKey(receipt), { ...receipt });
});

describe('who a chat’s memory is for', () => {
  it('is the owner’s own, and the project’s where the chat works in one', async () => {
    expect(await reach(owner)).toEqual([SCOPE]);
    for (const organizationId of [null, ORG.id]) {
      world.project = projectAccess({ ownerOrganizationId: organizationId });
      expect(await reach({ ...inProject, organizationId })).toEqual([
        SCOPE,
        PROJECT_SCOPE,
      ]);
    }
    world.projectMode = 'device_only';
    expect(await reach({ ...inProject, organizationId: ORG.id })).toEqual([
      SCOPE,
    ]);
    world.settings = { ...settings, userScopeMode: 'DEVICE_ONLY' };
    expect(await reach(owner)).toEqual([]);
  });

  const memory = {
    schemaVersion: 1 as const,
    renderedAt: new Date(0).toISOString(),
    renderedBlock: 'PRIVATE',
    scopes: [
      {
        scopeId: SCOPE,
        kind: 'user' as const,
        projectId: null,
        revision: 1,
        cursor: 'cursor',
      },
    ],
    files: [],
  };
  const digest = 'a'.repeat(64);
  const deliver = (admission: CloudMemoryAdmission, upload: () => void) =>
    attachMemoryToCapabilityBundle({
      admission,
      accountId: 'account',
      facade: { uploadCapabilityBlob: async () => upload() },
      bundle: {
        digest: 'old',
        payload: {
          version: 1,
          instructions: [],
          skills: [],
          mcpServers: [],
          warnings: [],
          provenance: {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
            mcpServerRefs: [],
            resolved: [],
          },
          fileTrees: [
            {
              root: '.canopy/memory',
              entries: [{ path: 'user/MEMORY.md', sha256: digest, size: 7 }],
            },
          ],
          memory,
        },
      },
      memory: {
        payload: memory,
        contents: new Map([[digest, new Uint8Array(Buffer.from('PRIVATE'))]]),
      },
    });

  it('is nobody’s for a guest, another person, a shared or a delegated chat', async () => {
    const upload = jest.fn();
    for (const change of UNSAFE) {
      const admission = { ...owner, ...change };
      const { payload } = await deliver(admission, upload);
      expect([
        change,
        (await resolveCloudMemoryScope(admission)).kind,
        await buildMemoryCloudSessionPayload({ admission }),
        payload.memory,
        payload.fileTrees,
      ]).toEqual([change, 'none', null, undefined, undefined]);
    }
    expect(upload).not.toHaveBeenCalled();
    upload.mockImplementationOnce((): void =>
      turnOff(FLAGS.cloudAgentMemoryDelivery),
    );
    const { payload } = await deliver(owner, upload);
    expect(upload).toHaveBeenCalledTimes(1);
    expect([payload.memory, payload.fileTrees]).toEqual([undefined, undefined]);
  });

  it('puts only its own current notes and documents in a new session', async () => {
    world.documents = [
      currentDocument('mine'),
      { ...currentDocument('THEIRS'), id: BigInt(98), memoryScopeId: 21 },
    ];
    world.notes = [
      note(1, 'cobalt pending'),
      note(2, 'WITHHELD', { state: 'WITHHELD' }),
      note(3, 'DELETED', { state: 'TOMBSTONED' }),
      note(4, 'THEIRS', { memoryScopeId: 21 }),
    ];
    const built = await buildMemoryCloudSessionPayload({ admission: owner });
    const text = [
      built?.payload.renderedBlock,
      ...[...(built?.contents.values() ?? [])].map((bytes) =>
        Buffer.from(bytes).toString(),
      ),
    ].join();
    expect(text).toContain('mine');
    expect(text).toContain('cobalt pending');
    expect(text).not.toMatch(/WITHHELD|DELETED|THEIRS/);
  });

  it('is withheld entirely in a project the owner cannot reach or that keeps it private', async () => {
    for (const project of [
      { ok: false },
      projectAccess({ state: 'DELETED' }),
      projectAccess({ privateMemory: true }),
      projectAccess({ privateMemory: undefined }),
      projectAccess({ ownerOrganizationId: 99 }),
    ]) {
      world.project = project;
      expect([
        project,
        (await resolveCloudMemoryScope(inProject)).kind,
      ]).toEqual([project, 'none']);
    }
  });

  it('is withheld once the owner withdraws, leaves, or it cannot be told', async () => {
    const inOrganization = { ...owner, organizationId: ORG.id };
    expect(await reach(inOrganization)).toEqual([SCOPE]);
    world.member = false;
    expect(await reach(inOrganization)).toBe('organization');
    world.settings = { ...settings, cloudAgentUseAllowed: false };
    expect(await reach(owner)).toBe('consent');
    world.settings = { ...settings, enabled: false };
    expect(await reach(owner)).toBe('disabled');
    world.settingsFail = true;
    expect(await reach(owner)).toBe('policy-unavailable');
  });

  it.each(['reads', 'writes', 'delivery'] as const)(
    'has a switch for %s that fails closed',
    async (operation) => {
      const kind = async (admission = owner) =>
        (await resolveCloudMemoryGate(operation, admission)).kind;
      expect(await kind()).toBe('allowed');
      for (const fail of [
        () => (world.syncEnabled = false),
        () => delete process.env.SECRET_ENCRYPTION_KEY_V1,
        () => (world.settingsFail = true),
        () => (world.flag = () => false),
        () =>
          (world.flag = () => {
            throw new Error('offline');
          }),
      ]) {
        const key = process.env.SECRET_ENCRYPTION_KEY_V1;
        world = freshWorld();
        fail();
        expect(await kind()).toBe('none');
        process.env.SECRET_ENCRYPTION_KEY_V1 = key;
      }
      world = freshWorld();
      expect(await kind({ ...owner, execution: 'delegated' })).toBe('none');
    },
  );

  it('is taken back from a running session, or the session stays fenced', async () => {
    const steps: string[] = [];
    const reconcile = (admission: CloudMemoryAdmission, fails = false) =>
      reconcileCloudMemoryDelivery({
        admission,
        fenceGeneration: async () => {
          steps.push('fence');
        },
        withdrawMemory: async () => {
          if (fails) throw new Error('PRIVATE');
          steps.push('withdraw');
        },
      });
    world.projectMode = 'device_only';
    expect(await reconcile(inProject)).toMatchObject({
      kind: 'allowed',
      scopes: [{ externalId: SCOPE }],
    });
    turnOff(FLAGS.cloudAgentMemoryDelivery);
    expect((await reconcile(owner)).kind).toBe('none');
    expect(steps).toEqual(['fence', 'withdraw', 'fence', 'withdraw']);
    await expect(reconcile(owner, true)).rejects.toMatchObject(
      refused('unavailable'),
    );
    expect(steps.at(-1)).toBe('fence');
  });
});

it('asks the owner’s consent, off until given, and never overwrites a newer choice', async () => {
  const session = webCoreTestSession(7);
  const get = () =>
    consent['core.memory.cloudConsent.get'].handle({ session, params: {} });
  const set = (params: object) =>
    outcome(
      consent['core.memory.cloudConsent.set'].handle({
        session,
        params: {
          expectedRevision: 2,
          allowed: false,
          _meta: { idempotencyKey: 'withdraw' },
          ...params,
        },
      }),
    );
  expect(await set({ userId: 8 })).toMatchObject({
    error: { kind: 'invalid_argument' },
  });
  expect(await set({})).toEqual({
    ok: true,
    result: { revision: 3, allowed: false },
  });
  expect(await get()).toMatchObject({ revision: 3, allowed: false });
  expect(await set({ allowed: true })).toMatchObject({
    error: { kind: 'conflict', code: 'core.memory.consent.revisionConflict' },
  });
  world.settings = null;
  expect(await get()).toMatchObject({ allowed: false });
  world.flag = () => false;
  expect(await outcome(get())).toMatchObject({
    error: { kind: 'capability_unavailable' },
  });
  for (const flag of [
    FLAGS.cloudMemoryUseEnabled,
    FLAGS.cloudAgentMemoryDelivery,
  ])
    expect(flag).toMatchObject({
      launchDarklyDisabledDefaultValue: false,
      launchDarklyEnabledUnavailableValue: false,
    });
});

describe('reading memory', () => {
  it('finds current documents, then recent notes, then archived ones with their date', async () => {
    world.documents = [currentDocument('cobalt current')];
    world.notes = [
      note(1, 'cobalt archived', { state: 'CONSOLIDATED' }),
      note(2, 'cobalt pending'),
      note(3, 'cobalt of a project', { memoryScopeId: 12 }),
      note(4, 'cobalt withheld', { state: 'WITHHELD' }),
      note(5, 'cobalt deleted', { state: 'TOMBSTONED' }),
    ];
    const { hits, page } = await search();
    expect(hits.map((hit) => hit.snippet)).toEqual([
      expect.stringContaining('cobalt current'),
      expect.stringContaining('cobalt pending'),
      expect.stringContaining('[Archived; saved 1970-01-01'),
    ]);
    expect(page).toMatchObject({ incomplete: false, nextCursor: null });
    expect(page?.notice).toContain('Desktop-only archives are unavailable');
    for (const [at, content] of [
      'cobalt current',
      'cobalt pending',
      'cobalt archived',
    ].entries())
      expect((await read(hits[at]?.fileKey ?? '')).content).toBe(content);
    expect(world.used).toEqual([
      'MEMORY.md',
      'inbox/note.md',
      'MEMORY.md',
      'inbox/note.md',
    ]);
    expect(world.exposed).toBe(4);
    world.onUsage = () => {
      throw new Error('counter unavailable');
    };
    expect((await read(hits[0]?.fileKey ?? '')).content).toBe('cobalt current');
  });

  it('pages through more than one answer holds, losing nothing', async () => {
    const pages = async () => {
      const found: number[] = [];
      let cursor: string | undefined;
      do {
        const answer = await search('cobalt', cursor);
        expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThanOrEqual(
          32 * 1024,
        );
        found.push(answer.hits.length);
        cursor = answer.page?.nextCursor ?? undefined;
        expect(found.length).toBeLessThan(12);
      } while (cursor);
      return found;
    };
    const many = (count: number, body: (at: number) => string, fileKey = 'x') =>
      Array.from({ length: count }, (_, i) =>
        note(i + 1, body(i + 1), { fileKey }),
      );
    world.notes = many(11, () => 'cobalt');
    expect(await pages()).toEqual([10, 1]);
    world.notes = many(101, (at) => (at === 101 ? 'cobalt' : 'other'));
    expect(await pages()).toEqual([0, 1]);
    const big = 'x'.repeat(512 * 1024);
    world.notes = many(3, (at) => (at === 3 ? 'cobalt' : big));
    expect(await pages()).toEqual([0, 1]);
    world.notes = many(
      11,
      () => `# ${'界'.repeat(512)}\n${'語'.repeat(400)} cobalt`,
      `inbox/${'路'.repeat(240)}.md`,
    );
    const sizes = await pages();
    expect(sizes[0]).toBeLessThan(10);
    expect(sizes.reduce((sum, size) => sum + size)).toBe(11);
    const text = `cobalt ${'😀'.repeat(9000)}`;
    world.notes = [note(1, text)];
    const key = await keyOf();
    let content = '';
    let cursor: string | null | undefined;
    do {
      const part = await read(key, cursor ? { cursor } : {});
      expect(part.content.isWellFormed()).toBe(true);
      expect(Buffer.byteLength(part.content)).toBeLessThanOrEqual(24 * 1024);
      expect(part.content).not.toBe('');
      content += part.content;
      expect(content.length).toBeLessThanOrEqual(text.length);
      cursor = part.page?.nextCursor;
    } while (cursor);
    expect(content).toBe(text);
  });

  it('ties a cursor and a key to the question, entry, person and memory they came from', async () => {
    const long = `cobalt ${'x'.repeat(9000)}`;
    world.notes = Array.from({ length: 11 }, (_, i) => note(i + 1, long));
    const { hits, page } = await search();
    const [key, other] = hits.map((hit) => hit.fileKey);
    if (!key || !other || !page?.nextCursor) throw new Error('expected hits');
    const cursor = (await read(key)).page?.nextCursor;
    await expect(search('other', page.nextCursor)).rejects.toMatchObject(
      refused('invalid_argument'),
    );
    await expect(read(other, { cursor })).rejects.toMatchObject(
      refused('invalid_argument'),
    );
    await expect(read(key, { memory: 'workspace' })).rejects.toMatchObject(
      refused('not_found'),
    );
    const foreign = { ...agentSession, user: { ...agentSession.user, id: 8 } };
    await expect(read(key, {}, foreign)).rejects.toMatchObject(
      refused('permission_denied'),
    );
    if (world.userScope) world.userScope = { ...world.userScope, changeSeq: 2 };
    await expect(read(key, { cursor })).rejects.toMatchObject(
      refused('invalid_argument'),
    );
  });

  it('refuses an entry that is gone, blocked, unreadable or kept on a computer', async () => {
    const replica = {
      replicaAccountId: '12345678-1234-4234-8234-123456789099',
    };
    const key = await keyOf();
    for (const [kind, change, overrides] of [
      ['not_found', { state: 'WITHHELD' }, {}],
      ['not_found', { state: 'TOMBSTONED' }, {}],
      ['not_found', { originOrganizationId: ORG.externalId }, {}],
      ['not_found', { memoryScopeId: 12 }, {}],
      ['unavailable', { bodyEncrypted: 'corrupt' }, {}],
      ['not_found', {}, { fileKey: 'inbox/.consolidated/local-only.md' }],
      ['failed_precondition', {}, { memory: 'bot' }],
      ['failed_precondition', {}, { projectId: 'pinned-project' }],
      ['capability_unavailable', {}, replica],
    ] as const) {
      world.notes = [note(1, undefined, change)];
      world.originBlocked = true;
      await expect(read(key, overrides)).rejects.toMatchObject(refused(kind));
    }
    const current = currentDocument('cobalt current');
    world.documents = [current];
    const document = await keyOf();
    for (const change of [{ memoryScopeId: 12 }, { revisionRemoved: 2 }]) {
      world.documents = [{ ...current, ...change }];
      await expect(read(document)).rejects.toMatchObject(refused('not_found'));
    }
    world.notes = [note(1)];
    const encryptionKey = process.env.SECRET_ENCRYPTION_KEY_V1;
    if (!encryptionKey) throw new Error('Missing encryption fixture');
    try {
      delete process.env.SECRET_ENCRYPTION_KEY_V1;
      await expect(read(key)).rejects.toMatchObject(
        refused('capability_unavailable'),
      );
    } finally {
      process.env.SECRET_ENCRYPTION_KEY_V1 = encryptionKey;
    }
    world.saveAdmission = owner;
    world.originBlocked = false;
    for (const call of [
      reads['core.memory.search'].handle({
        session: agentSession,
        params: { scope: callerScope, query: 'cobalt', ...replica },
      }),
      reads['core.memory.scopes.list'].handle({
        session: agentSession,
        params: {},
      }),
      save(undefined, replica),
    ])
      await expect(call).rejects.toMatchObject(
        refused('capability_unavailable'),
      );
  });

  const settle = (change: Partial<CloudMemorySettingsSnapshot>) => () => {
    world.settings = { ...settings, ...change };
  };
  const moveScope = (change: Partial<ScopeRow>) => () => {
    if (world.userScope) world.userScope = { ...world.userScope, ...change };
  };
  const chatNow = (change: Partial<ReturnType<typeof storedChat>>) => () => {
    world.chat = { ...world.chat, ...change };
  };
  const LATE: Record<string, () => void> = {
    'consent was withdrawn': settle({
      revision: 3,
      cloudAgentUseAllowed: false,
    }),
    'consent was withdrawn and given again': settle({ revision: 4 }),
    'memory was turned off': settle({ enabled: false }),
    'the settings were replaced': settle({ id: 2 }),
    'the settings were deleted': () => (world.settings = null),
    'memory became device-only': settle({ userScopeMode: 'DEVICE_ONLY' }),
    'memory changed': moveScope({ changeSeq: 2 }),
    'memory was purged': moveScope({ feedGeneration: 2 }),
    'memory was deleted': () => (world.userScope = null),
    'the owner left the organization': () => (world.member = false),
    'the source organization blocked it': () => (world.originBlocked = true),
    'the entry was pruned': () => {
      world.notes = [];
      world.documents = [];
    },
    'the chat was shared': chatNow({ sharedContainer: {} }),
    'the sandbox was no longer the owner’s alone': chatNow({
      memoryIsolationInvalidated: true,
    }),
    'the owner was deactivated': () => {
      const { workspace } = world.chat;
      const user = { ...account, status: 'INACTIVE' };
      chatNow({
        workspace: { ...workspace, account: { ...workspace.account, user } },
      })();
    },
    'the owner sent a later message': () =>
      void delegate.createMany({
        data: {
          ...receipt,
          clientRequestId: 'later',
          coreTurnId: 'turn-2',
          coreMessageId: 'prompt-2',
          coreAcceptedStateVersion: BigInt(11),
        },
      }),
    'the project became private': () =>
      (world.project = projectAccess({
        privateMemory: true,
        ownerOrganizationId: ORG.id,
      })),
    'the owner lost the project': () => (world.project = { ok: false }),
    'the project became device-only': () => (world.projectMode = 'device_only'),
  };
  it.each(Object.entries(LATE))(
    'hands nothing over if %s meanwhile',
    async (_change, change) => {
      const attempts: [string, () => Promise<unknown>][] = [
        ['search', () => search()],
        ['read', async () => read(await keyOf())],
      ];
      for (const [operation, attempt] of attempts)
        for (const moment of ['onLock', 'onUsage'] as const) {
          world = freshWorld();
          reservations.clear();
          reservations.set(reservationKey(receipt), { ...receipt });
          bindProject(ORG.id);
          world.notes = [
            note(1, undefined, { originOrganizationId: ORG.externalId }),
          ];
          let answers = operation === 'read' ? 1 : 0;
          const land = (): void => {
            if (answers > 0 && world.exposed < answers) return;
            answers = 0;
            change();
          };
          world.onLock = (table) => {
            if (moment === 'onLock' && table === 'memory_sync_settings') land();
          };
          world.onUsage = () => {
            if (moment === 'onUsage') land();
          };
          const before = operation === 'read' ? 1 : 0;
          await expect(attempt()).rejects.toMatchObject(
            refused('failed_precondition'),
          );
          expect(world.used).toHaveLength(
            before + (moment === 'onUsage' ? 1 : 0),
          );
          expect([operation, moment, world.exposed]).toEqual([
            operation,
            moment,
            before,
          ]);
        }
    },
  );

  it('holds the owner, organization, chat, project and memory still, in one order, before handing any over', async () => {
    bindProject(ORG.id);
    world.workspaceOrganization = ORG;
    const held: string[] = [];
    const owners: unknown[] = [];
    world.onLock = (table, sql, values): void => {
      if (world.exposed === 0) held.push(table);
      if (table === 'users') owners.push([sql, values]);
    };
    await search();
    expect(owners).toEqual([
      [expect.stringMatching(/FOR NO KEY UPDATE$/), [7]],
    ]);
    expect(held.slice(held.indexOf('users'))).toEqual([
      'users',
      'organizations',
      'organization_users',
      'cloud_workspaces',
      'cloud_chats',
      'tracked_workspaces',
      'memory_sync_scopes',
      'memory_sync_settings',
    ]);
  });

  it('hands nothing over once the owner is out of the team that shares the project', async () => {
    bindProject(ORG.id);
    world.team = 'member';
    world.onLock = (table) => {
      if (table === 'users') world.team = 'removed';
    };
    await expect(search()).rejects.toMatchObject(
      refused('failed_precondition'),
    );
    expect(world.exposed).toBe(0);
  });

  it.each([
    ['the owner is taken out of', setSubTeamMembership],
    ['an administrator deletes', deleteSubTeam],
  ])(
    'finishes handing memory over before %s the team, and then hands over no more',
    async (_change, change) => {
      bindProject(ORG.id);
      world.team = 'member';
      let removal: Promise<unknown> | undefined;
      const membership: World['team'][] = [];
      world.onUsage = async () => {
        removal ??= change({ id: 8 }, ORG.externalId, PROJECT, []);
        await new Promise(setImmediate);
        membership.push(world.team);
      };
      expect((await search()).hits).toHaveLength(1);
      await removal;
      expect(membership).toEqual(['member']);
      expect(world.team).toBe('removed');
      await expect(search()).rejects.toMatchObject(
        refused('failed_precondition'),
      );
      expect(world.exposed).toBe(1);
    },
  );

  it('refuses rather than wait for a project someone is changing', async () => {
    bindProject();
    world.onLock = (table) => {
      if (table === 'tracked_workspaces')
        throw Object.assign(new Error('busy'), { code: '55P03' });
    };
    await expect(search()).rejects.toMatchObject(
      refused('failed_precondition'),
    );
    expect(world.exposed).toBe(0);
  });
});

describe('saving memory', () => {
  beforeEach(() => {
    world.notes = [];
    world.saveAdmission = owner;
  });

  it('keeps one encrypted note per save, from the chat that saved it, for every device', async () => {
    const first = await save();
    const [row] = world.notes;
    if (!row) throw new Error('expected a note');
    expect(JSON.stringify([row.bodyEncrypted, row.metaEncrypted])).not.toMatch(
      /cobalt|trusted-session/,
    );
    const saved = {
      body: 'Remember cobalt.',
      source: {
        provider: 'cloud',
        chatId: 'chat-1',
        sessionId: 'trusted-session',
      },
      device: { label: 'Web' },
      origin: { projectId: null, organizationId: null },
    };
    expect(memoryNoteRecord(SCOPE, row)).toMatchObject({
      ...saved,
      state: 'pending',
    });
    expect(
      await readMemoryChangesPage({
        scope: { userId: 7, scopeId: SCOPE },
        cursor: memoryScopeCursor(SCOPE, 1, BigInt(1)),
      }),
    ).toMatchObject({
      ok: true,
      page: { changes: [{ kind: 'note_put', note: saved }] },
    });
    for (const forget of [false, true]) {
      if (forget) world.receipts.clear();
      expect(await save()).toEqual(first);
      await expect(save('Remember amber.')).rejects.toMatchObject(
        refused('conflict'),
      );
    }
    expect(world.notes).toHaveLength(1);
    expect(world.feed).toMatchObject([
      {
        kind: 'NOTE_PUT',
        memoryNoteId: row.id,
        memoryScopeId: 11,
        seq: BigInt(2),
        feedGeneration: 1,
      },
    ]);
    turnOff(FLAGS.cloudAgentMemoryWrites);
    await expect(save()).rejects.toMatchObject(
      refused('capability_unavailable'),
    );
    world = { ...world, flag: () => true };
    world.settings = { ...settings, cloudAgentUseAllowed: false };
    await expect(save()).rejects.toMatchObject(refused('failed_precondition'));
  });

  it('keeps a project’s notes with the project, marked with their organization', async () => {
    world.saveAdmission = { ...inProject, organizationId: ORG.id };
    world.workspaceOrganization = ORG;
    world.project = projectAccess({ ownerOrganizationId: ORG.id });
    await save('Releases are blue.', { memory: 'workspace' });
    expect(world.notes).toMatchObject([
      {
        memoryScopeId: 12,
        originProjectId: PROJECT,
        originOrganizationId: ORG.externalId,
      },
    ]);
  });

  it('stores nothing it may not keep', async () => {
    const attempts: [string, () => void, string?, object?][] = [
      ...UNSAFE.map((change): [string, () => void] => [
        'failed_precondition',
        () => (world.saveAdmission = { ...owner, ...change }),
      ]),
      ['failed_precondition', () => (world.saveAdmission = null)],
      ['failed_precondition', () => {}, `api_key=sk_live_${'x'.repeat(32)}`],
      ['failed_precondition', () => {}, undefined, { memory: 'workspace' }],
      ['failed_precondition', () => {}, undefined, { memory: 'bot' }],
      ['failed_precondition', settleConsent(false)],
      [
        'failed_precondition',
        () => {
          world.saveAdmission = { ...owner, organizationId: ORG.id };
          world.workspaceOrganization = ORG;
          world.originBlocked = true;
        },
      ],
      [
        'failed_precondition',
        () =>
          (world.onLock = (table) => {
            if (table === 'memory_sync_settings') settleConsent(false)();
          }),
      ],
      [
        'resource_exhausted',
        () => (world.pending = MEMORY_SYNC_LIMITS.pendingNotesPerScopeMax),
      ],
      ['resource_exhausted', () => (world.limited = 'DEVICE_WRITES')],
      ['resource_exhausted', () => (world.limited = 'SCOPE_NOTE_OPS')],
    ];
    for (const [kind, arrange, content, overrides] of attempts) {
      world = { ...freshWorld(), saveAdmission: owner };
      arrange();
      await expect(save(content, overrides)).rejects.toMatchObject({
        payload: {
          kind,
          ...(world.limited && {
            retry: { kind: 'same_idempotency_key', delayMs: 60_000 },
          }),
        },
      });
      expect([
        world.notes.length,
        world.feed.length,
        world.receipts.size,
      ]).toEqual([0, 0, 0]);
    }
  });
  const settleConsent = (cloudAgentUseAllowed: boolean) => () => {
    world.settings = { ...settings, cloudAgentUseAllowed };
  };
});

describe('the agent’s memory tools', () => {
  it('search, read and save by name or action, each behind its own switch', async () => {
    expect(
      await writes['core.memory.entry.append'].available?.(agentSession),
    ).toBe(false);
    const readOnly = await mcp('tools/list');
    expect(readOnly).toContain('SearchMemory');
    expect(readOnly).not.toContain('SaveMemory');
    world.saveAdmission = owner;
    const listed = await mcp('tools/list');
    for (const tool of ['SearchMemory', 'ReadMemory', 'SaveMemory'])
      expect(listed).toContain(tool);
    const file = await keyOf();
    const text = 'Remember amber.';
    const calls = {
      reads: [
        () => callTool('SearchMemory', { query: 'cobalt' }),
        () => dispatch('memory.search', { query: 'cobalt' }),
        () => callTool('ReadMemory', { scope: 'user', file }),
        () => dispatch('memory.read', { scope: 'user', file }),
      ],
      writes: [
        () => callTool('SaveMemory', { scope: 'user', text }),
        () => dispatch('memory.save', { scope: 'user', text }),
      ],
    };
    for (const call of calls.reads)
      expect(await call()).toContain('omitted fact');
    for (const call of calls.writes)
      expect(await call()).toContain('Saved user memory');
    for (const [off, stopped, kept] of [
      [FLAGS.cloudAgentMemory, 'reads', 'SaveMemory'],
      [FLAGS.cloudAgentMemoryWrites, 'writes', 'SearchMemory'],
    ] as const) {
      turnOff(off);
      const tools = await mcp('tools/list');
      expect(tools).toContain(kept);
      expect(tools).not.toContain(
        kept === 'SaveMemory' ? 'SearchMemory' : 'SaveMemory',
      );
      for (const call of calls[stopped]) {
        const answer = await call();
        expect(answer).toMatch(/"isError":true|"error":{/);
        expect(answer).not.toMatch(/omitted fact|Saved user memory|inbox\//);
      }
    }
  });

  it('roll out to everyday and code chats separately, and to no other kind', async () => {
    world.flag = (key, chatKind) =>
      key !== FLAGS.cloudAgentMemory.key || chatKind === 'normal';
    expect(await mcp('tools/list')).toContain('SearchMemory');
    for (const [kind, reason] of [
      ['REPOSITORY', 'capability_unavailable'],
      ['SOMETHING_NEW', 'failed_precondition'],
    ]) {
      if (kind === 'REPOSITORY') bindRepository();
      world.chat.workspace.executionKind = kind;
      expect(await mcp('tools/list')).not.toContain('SearchMemory');
      await expect(search()).rejects.toMatchObject(refused(reason));
    }
  });

  it('log counts of what they did, never its text', async () => {
    const query = { query: 'cobalt PRIVATE' };
    await callTool('SearchMemory', query);
    world.flag = () => false;
    await callTool('SearchMemory', query);
    await callTool('SaveMemory', { scope: 'user', text: 'PRIVATE' });
    world.flag = () => true;
    world.settings = settings;
    world.notes = [note(1, undefined, { bodyEncrypted: 'corrupt' })];
    await callTool('SearchMemory', query);
    const counted = logged.mock.calls
      .filter(([event]) => event === 'cloud_memory.operation')
      .map(([, fields]) => [fields.operation, fields.outcome, fields.count]);
    expect(counted).toEqual([
      ['search', 'success', 1],
      ['search', 'refusal', 1],
      ['save', 'refusal', 1],
      ['search', 'error', 1],
    ]);
    expect(JSON.stringify(logged.mock.calls)).not.toMatch(
      /PRIVATE|cobalt|inbox|chat-1|trusted-session/,
    );
  });

  it('never read earlier chats', async () => {
    const matchId = '00000000-0000-4000-8000-000000000001';
    const code = 'core.memory.scopeUnavailable';
    expect(await mcp('tools/list')).not.toMatch(/SearchChats|ReadChatExcerpt/);
    world.conversationReads = 0;
    for (const answer of [
      await callTool('SearchChats', { query: 'cobalt' }),
      await callTool('ReadChatExcerpt', { matchId }),
      await dispatch('chat.history.search', { query: 'cobalt' }),
      await dispatch('chat.history.excerpt', { matchId }),
    ]) {
      expect(answer).toContain('"isError":true');
      expect(answer).toContain(code);
    }
    const { servedWebCoreOperation } = jest.requireActual<
      typeof import('@/lib/web-core/in-process')
    >('@/lib/web-core/in-process');
    for (const [name, params] of [
      ['core.memory.chats.search', { query: 'cobalt', limit: 5 }],
      ['core.memory.chats.excerpt', { matchId }],
    ] as const) {
      await expect(
        servedWebCoreOperation(agentSession, name),
      ).rejects.toMatchObject({ payload: { code } });
      await expect(
        operations[name].handle({
          session: agentSession,
          params: { scope: callerScope, ...params },
        }),
      ).rejects.toMatchObject({ payload: { code } });
    }
    expect([world.conversationReads, world.exposed]).toEqual([0, 0]);
  });
});

describe('proving the running turn is the owner’s own', () => {
  const resolve = () => resolveTrustedCloudMemoryAdmission('chat-1');
  const kind = async () =>
    (await resolveCloudMemoryScope(await resolve())).kind;
  const send = (
    clientRequestId: string,
    acceptedStateVersion: string | undefined,
    {
      revision = 1,
      replayed = false,
    }: { revision?: number; replayed?: boolean } = {},
  ) => {
    const turnId = `turn-${clientRequestId}`;
    const id = `prompt-${clientRequestId}`;
    return recordCloudMemoryTurn(
      {
        kind: 'session',
        personAuthenticated: true,
        user: agentSession.user,
        request: new Request(agentSession.request, {
          headers: { 'X-Cloud-Turn-Delivery-Attempt': 'initial' },
        }),
        client: {
          surface: 'WEB',
          surfaceSource: 'HEADER',
          clientVersion: null,
        },
      },
      {
        chatId: 'chat-1',
        userId: agentSession.user.id,
        coreAgentSessionId: 'trusted-session',
      },
      { clientRequestId, agentSent: false },
      {
        replayed,
        sessionId: 'trusted-session',
        acceptedStateVersion,
        turn: { turnId, revision, userMessageId: id, clientRequestId },
        message: { id, role: 'USER', turnId, clientRequestId },
      },
    );
  };
  const run = (clientRequestId: string): void => {
    const turnId = `turn-${clientRequestId}`;
    world.session = coreSession(turnId);
    world.conversation = running(
      turnId,
      `prompt-${clientRequestId}`,
      clientRequestId,
    );
  };

  it.each(['COWORK', 'REPOSITORY'])('admits it in a %s chat', async (work) => {
    if (work === 'REPOSITORY') bindRepository();
    world.chat.workspace.executionKind = work;
    expect(await resolve()).toMatchObject({
      ownerUserId: 7,
      actorUserId: 7,
      audience: 'owner-only',
      execution: 'root',
      isolatedForCurrentOwner: true,
      fence: { coreTurnId: 'turn', clientRequestId: 'accepted' },
    });
    expect(await kind()).toBe('allowed');
    world.chat.memoryIsolationProviderSessionId = null;
    expect(await kind()).toBe('none');
  });

  it('admits nothing it cannot prove', async () => {
    const receiptNow = (change: Partial<typeof receipt>) => () =>
      void reservations.set(reservationKey(receipt), { ...receipt, ...change });
    const turnNow = (change: object) => () => {
      const { turns, ...rest } = running();
      world.conversation = { ...rest, turns: [{ ...turns[0], ...change }] };
    };
    const { messages, ...withoutMessages } = running();
    const cases: Record<string, () => void> = {
      'sent by a collaborator': receiptNow({ actorUserId: 8 }),
      'no receipt': () => reservations.clear(),
      'receipt of another turn': receiptNow({ coreTurnId: 'other' }),
      'receipt of another message': receiptNow({ coreMessageId: 'other' }),
      'receipt of another request': receiptNow({ clientRequestId: 'other' }),
      'receipt of another session': receiptNow({ coreSessionId: 'other' }),
      'prompt edited since': turnNow({ revision: 2 }),
      'prompt of unknown revision': turnNow({ revision: undefined }),
      'conversation of another session': () =>
        (world.conversation = { ...running(), sessionId: 'other' }),
      'prompt of another request': () =>
        (world.conversation = {
          ...withoutMessages,
          messages: [{ ...messages[0], clientRequestId: 'other' }],
        }),
      'unreadable active turn': () => (world.session.activeTurnId = 'turn'),
      'older protocol': () => (world.session.protocolVersion = 1),
      guest: () =>
        (world.chat.workspace.account.user = { ...account, isAnonymous: true }),
      shared: () => (world.chat.sharedContainer = {}),
      delegated: () => (world.chat.agentSpawnDepth = 1),
      'unknown project': () =>
        (world.chat.workspace.memoryProjectBinding = null),
      'another chat in the sandbox': () => (world.siblings = 2),
      'sandbox no longer isolated': () =>
        (world.chat.memoryIsolationInvalidated = true),
      'restored sandbox': () => (world.sandbox.providerSessionId = 'restored'),
      'turn restarted during the check': () =>
        (world.onCoreRead = () =>
          (world.session = {
            ...world.session,
            activeTurnId: 'conversation-turn:turn:generation:2',
          })),
    };
    for (const [name, change] of Object.entries(cases)) {
      world = freshWorld();
      reservations.set(reservationKey(receipt), { ...receipt });
      change();
      expect([name, await kind()]).toEqual([name, 'none']);
    }
    for (const change of [
      receiptNow({ coreTurnId: 'other' }),
      () => (world.chat.memoryIsolationInvalidated = true),
    ]) {
      world = freshWorld();
      reservations.set(reservationKey(receipt), { ...receipt });
      world.onCoreRead = change;
      await expect(resolve()).rejects.toMatchObject(
        refused('failed_precondition'),
      );
    }
  });

  it('records a send once, and only with a revision and version Core gave it', async () => {
    reservations.clear();
    await send('a', '5', { replayed: true });
    for (const revision of [0, -1, 1.5]) await send('a', '5', { revision });
    for (const version of [
      undefined,
      '',
      '0',
      '010',
      '-1',
      '1.5',
      '1e3',
      ' 1',
      '9223372036854775808',
    ])
      await send('a', version);
    expect(reservations.size).toBe(0);
    await send('a', '5');
    await send('a', '5');
    expect([...reservations.values()]).toEqual([
      {
        ...receipt,
        clientRequestId: 'a',
        coreTurnId: 'turn-a',
        coreMessageId: 'prompt-a',
        coreAcceptedStateVersion: BigInt(5),
      },
    ]);
  });

  it.each([
    ['9', '10'],
    ['9007199254740992', '9007199254740993'],
    ['9223372036854775806', '9223372036854775807'],
  ])(
    'trusts the send Core accepted last (%s < %s), however they were written',
    async (earlier, later) => {
      reservations.clear();
      await send('later', later);
      await send('earlier', earlier);
      run('later');
      expect(await kind()).toBe('allowed');
      run('earlier');
      await expect(resolve()).rejects.toMatchObject(
        refused('failed_precondition'),
      );
      const unversioned = { ...receipt, coreAcceptedStateVersion: null };
      reservations.set(reservationKey(receipt), unversioned);
      run('later');
      await expect(resolve()).rejects.toMatchObject(
        refused('failed_precondition'),
      );
    },
  );

  it('binds a new chat’s sandbox once, never one already invalidated', async () => {
    for (const invalidated of [false, true]) {
      world = freshWorld();
      Object.assign(world.chat, {
        memoryIsolationSessionId: null,
        memoryIsolationSandboxId: null,
        memoryIsolationProviderSessionId: null,
      });
      world.flag = () => {
        world.chat.memoryIsolationInvalidated = invalidated;
        return true;
      };
      await recordCloudMemoryIsolation('chat-1', 'trusted-session', 7);
      expect(world.chat.memoryIsolationSessionId).toBe(
        invalidated ? null : 'trusted-session',
      );
      expect((await resolve()).isolatedForCurrentOwner).toBe(false);
    }
  });
});
