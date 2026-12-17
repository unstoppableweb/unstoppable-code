import {
  memoryAdmissionFixture,
  reservationKey,
} from '@/lib/cloud/__tests__/memory-admission-fixture';

jest.mock('@/lib/auth', () => ({}));
// Cloud memory policy, consent and bounded session retrieval qualification.
// Cited by the CAN-6460/CAN-6464 migration inventories; provider delivery remains
// staged qualification, and admitted reads use deterministic synthetic facts.
const countLog = jest.fn();
jest.mock('@/lib/logger', () => ({
  loggerFor: () => ({
    info: (...args: unknown[]) => countLog(...args),
    warn: jest.fn(),
  }),
}));
const syncEnabled = jest.fn();
const sessionContextRead = jest.fn();
const scopeReads = jest.fn();
const settingsRead = jest.fn();
const accessRead = jest.fn();
const modeRead = jest.fn();
const flagRead = jest.fn();
const membershipRead = jest.fn();
const consentRead = jest.fn();
const settingsWrite = jest.fn();
const admissionRead = jest.fn();
const trustedRead = jest.fn();
const exposureQuery = jest.fn();
const usageSavepoint = jest.fn();
type Transaction = (run: (tx: unknown) => Promise<unknown>) => Promise<unknown>;
const hooks: { release: () => void; writer?: Transaction } = {
  release: () => {},
};
const projectPorts = {
  trackedWorkspace: { findFirst: jest.fn() },
  trackedWorkspaceUserGrant: { count: jest.fn() },
  trackedWorkspaceTeamGrant: { count: jest.fn() },
  trackedWorkspaceOrganizationGrant: { count: jest.fn() },
  organizationTeam: { findFirst: jest.fn() },
  organization: { findUnique: jest.fn() },
  organizationConfig: { findUnique: jest.fn(), findFirst: async () => null },
};
const notesRead = jest.fn();
const noteRead = jest.fn();
const documentRead = jest.fn();
const documentsRead = jest.fn();
const originRead = jest.fn();
const exposureWrite = jest.fn();
const usageWrite = jest.fn();
const rateRead = jest.fn();
const ownedChatRead = jest.fn();
const historyCandidates = jest.fn();
const historyMetadata = jest.fn();
const historyPage = jest.fn();
const factChatRead = jest.fn();
const factSandbox = jest.fn();
const factSession = jest.fn();
const factMessages = jest.fn();
const factConversation = jest.fn();
const factSiblings = jest.fn();
const factWrites = jest.fn();
const { reservations, delegate } = memoryAdmissionFixture();
jest.mock('@/lib/agentic-core/core-facade', () => ({
  getCoreFacade: () => ({
    getAgentSession: (...args: unknown[]) => factSession(...args),
    getSandbox: factSandbox,
    listMessages: (...args: unknown[]) => factMessages(...args),
    getAgentConversation: async (...args: unknown[]) => {
      if (args[1] !== 'trusted-session') return historyPage(...args);
      return factConversation(...args);
    },
  }),
}));
jest.mock('@/lib/memory-sync/rate-window', () => ({
  consumeMemorySyncRateWindow: (...args: unknown[]) => rateRead(...args),
}));
jest.mock('@/lib/memory-sync/usage-store', () => ({
  addLockedMemoryUsage: (...args: unknown[]) => usageWrite(...args),
}));
jest.mock('@/lib/cloud/cloud-service', () => ({
  getOwnedChat: (...args: unknown[]) => ownedChatRead(...args),
}));
jest.mock('@/lib/memory-sync/cloud-read-context', () => ({
  cloudReadAdmission: (...args: unknown[]) => admissionRead(...args),
  trustedCloudReadAdmission: (...args: unknown[]) =>
    (trustedRead.getMockImplementation() ?? admissionRead)(...args),
}));
const transaction = {
  memorySyncSettings: {
    findUnique: (...args: unknown[]) => consentRead(...args),
    createMany: async () => ({ count: 1 }),
    updateMany: (...args: unknown[]) => settingsWrite(...args),
  },
};
jest.mock('@/lib/prisma', () => ({
  prisma: {
    $queryRaw: async (query: ReceiptSql) => receiptQuery(query),
    $executeRaw: async (query: ReceiptSql) => receiptExecute(query),
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => {
      if (hooks.writer) return hooks.writer(run);
      try {
        return await run(saveTx);
      } finally {
        hooks.release();
      }
    },
    memoryDocumentVersion: {
      findMany: (...args: unknown[]) => documentsRead(...args),
      findFirst: (...args: unknown[]) => documentRead(...args),
    },
    memoryNote: {
      findMany: (...args: unknown[]) => notesRead(...args),
      findFirst: (...args: unknown[]) => noteRead(...args),
    },
    cloudChatHistoryMatch: {
      findFirst: (...args: Parameters<typeof historyMatchStore.findFirst>) =>
        historyMatchStore.findFirst(...args),
      findMany: (...args: Parameters<typeof historyMatchStore.findMany>) =>
        historyMatchStore.findMany(...args),
      deleteMany: (...args: Parameters<typeof historyMatchStore.deleteMany>) =>
        historyMatchStore.deleteMany(...args),
    },
    cloudChat: {
      updateMany: (...args: unknown[]) => exposureWrite(...args),
      findUnique: (...args: unknown[]) => factChatRead(...args),
      count: (...args: unknown[]) => factSiblings(...args),
      findFirst: (query: { include?: unknown }) =>
        query.include === undefined
          ? historyMetadata(query)
          : factChatRead(query),
      findMany: (...args: unknown[]) => historyCandidates(...args),
    },
    get cloudMemoryTurnAdmission() {
      return delegate;
    },
    memorySyncSettings: {
      findUnique: (...args: unknown[]) => consentRead(...args),
    },
    user: {
      findUnique: async () => ({
        id: 7,
        status: 'ACTIVE',
        isAnonymous: false,
        email: 'test@example.com',
      }),
    },
    organizationUser: {
      findFirst: (...args: unknown[]) => membershipRead(...args),
      findUnique: (...args: unknown[]) => membershipRead(...args),
      findMany: async () => [await membershipRead({ where: { userId: 7 } })],
    },
    // No saved Personal AI gateway (the AI gateway settings gate).
    organizationConfig: { findFirst: async () => null },
    memoryScope: { findFirst: (...args: unknown[]) => scopeReads(...args) },
  },
}));
jest.mock('@/lib/feature-flags/memory-sync', () => ({
  isMemorySyncEnabledForUserId: (...args: unknown[]) => syncEnabled(...args),
  isMemorySyncEnabledForApiUser: async () => true,
}));
jest.mock('@/lib/feature-flags/context', () => ({
  buildBrowserUserFeatureFlagContext: async () => ({ kind: 'user', key: '7' }),
  buildApiUserFeatureFlagContext: () => ({ kind: 'user', key: '7' }),
}));
jest.mock('@/lib/feature-flags/server', () => ({
  serverOnlyVariation: (...args: unknown[]) => flagRead(...args),
}));
jest.mock('@/lib/memory-sync/settings-service', () => ({
  isMemoryOriginBlocked: (...args: unknown[]) => originRead(...args),
  readMemorySyncSettings: (...args: unknown[]) => settingsRead(...args),
  projectMemorySyncMode: (...args: unknown[]) => modeRead(...args),
}));
jest.mock('@/lib/tracked-workspaces/tracked-workspace-authorizer', () => ({
  resolveTrackedWorkspaceAccess: (...args: unknown[]) => accessRead(...args),
}));
jest.mock('@/lib/web-core/idempotency', () => ({
  withIdempotency: jest.requireActual('@/lib/web-core/idempotency')
    .withIdempotency,
  withTransactionalIdempotency: async (
    _session: unknown,
    _operation: unknown,
    _key: unknown,
    _params: unknown,
    run: (tx: unknown) => Promise<unknown>,
  ) => run(transaction),
}));

import {
  resolveCloudMemoryScope,
  type CloudMemoryAdmission,
  type CloudMemorySettingsSnapshot,
} from '@/lib/memory-sync/cloud-memory-policy';
import {
  buildMemoryCloudSessionPayload,
  attachMemoryToCapabilityBundle,
} from '@/lib/memory-sync/cloud-session';
import { WEB_CORE_CLOUD_MEMORY_CONSENT_OPERATIONS as operations } from '../cloud-memory-consent';
import { refuse } from '../operations';
import { webCoreTestSession, outcome } from './outcome';
import { readCloudMemoryConsent } from '@/lib/memory-sync/cloud-use-consent';
import { SERVER_ONLY_FEATURE_FLAGS } from '@/lib/feature-flags/server-only';

const owner: CloudMemoryAdmission = {
  fence: {
    chatId: 'chat-1',
    workspaceId: 1,
    worktreeId: null,
    coreSessionId: 'trusted-session',
    sandboxId: 'sandbox',
    providerSessionId: 'synthetic-birth-generation',
    clientRequestId: 'accepted',
    coreTurnId: 'turn',
    coreTurnRevision: 1,
    coreSourceKey: 'conversation-turn:turn:generation:1',
    coreMessageId: 'prompt',
  },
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
const userScope = {
  id: 11,
  externalId: 'user-scope',
  kind: 'USER',
  projectExternalId: null,
  revision: 1,
  changeSeq: 1,
  feedGeneration: 1,
};
const projectScope = {
  ...userScope,
  id: 12,
  externalId: 'project-scope',
  kind: 'PROJECT',
  projectExternalId: 'project',
};

function allowed(...scopes: (typeof userScope | typeof projectScope)[]) {
  return { kind: 'allowed', settingsId: 1, consentRevision: 2, scopes };
}

function cloudSettings(
  change: Partial<CloudMemorySettingsSnapshot> = {},
): CloudMemorySettingsSnapshot {
  return {
    id: 1,
    revision: 2,
    enabled: true,
    userScopeMode: 'SYNC',
    defaultProjectScopeMode: 'SYNC',
    cloudAgentUseAllowed: true,
    ...change,
  };
}

beforeEach(() => {
  Object.assign(prisma, projectPorts);
  hooks.release = () => {};
  hooks.writer = undefined;
  trustedRead.mockReset();
  exposureQuery.mockResolvedValue([{ id: 11 }]);
  usageSavepoint.mockResolvedValue(0);
  birthFixture.seed();

  jest.clearAllMocks();
  historyMetadata.mockResolvedValue({ id: 1 });

  syncEnabled.mockResolvedValue(true);
  process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 19).toString(
    'base64',
  );
  process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = '1';
  ownedChatRead.mockResolvedValue({
    workspaceId: 'ws-1',
    taskId: 'task-1',
    chatId: 'chat-1',
    ownerIsGuest: false,
    coreAgentSessionId: 'trusted-session',
    workspaceOwnerOrganization: null,
  });
  flagRead.mockResolvedValue(true);
  consentRead.mockResolvedValue(cloudSettings());
  settingsRead.mockResolvedValue({
    enabled: true,
    userScope: 'sync',
    defaultProjectScope: 'sync',
    serverConsolidation: 'disallowed',
  });
  modeRead.mockResolvedValue('sync');
  membershipRead.mockResolvedValue({ id: 1 });
  accessRead.mockResolvedValue({
    ok: true,
    workspace: {
      id: 1,
      externalId: 'project',
      state: 'ACTIVE',
      privateMemory: false,
      ownerOrganizationId: null,
    },
  });
  scopeReads.mockImplementation(async ({ where }) =>
    where.kind === 'USER' ? userScope : projectScope,
  );
  settingsWrite.mockResolvedValue({ count: 1 });
});

it('selects personal memory only for an eligible owner; consolidation consent is independent', async () => {
  expect(await resolveCloudMemoryScope(owner)).toEqual(allowed(userScope));
  expect(scopeReads).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { userId: 7, kind: 'USER', syncState: 'ACTIVE' },
    }),
  );
});

it('keeps project memory private per owner for personal and organization projects', async () => {
  for (const organizationId of [null, 81]) {
    accessRead.mockResolvedValue({
      ok: true,
      workspace: {
        id: 1,
        externalId: 'project',
        state: 'ACTIVE',
        privateMemory: false,
        ownerOrganizationId: organizationId,
      },
    });
    expect(
      await resolveCloudMemoryScope({
        ...owner,
        organizationId,
        project: { kind: 'tracked', projectId: 'project' },
      }),
    ).toEqual(allowed(userScope, projectScope));
    expect(scopeReads).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: 7,
          kind: 'PROJECT',
          projectExternalId: 'project',
          syncState: 'ACTIVE',
        },
      }),
    );
  }
});

it.each<Partial<CloudMemoryAdmission>>([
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
])(
  'denies all channels without reading memory for unsafe admission %j',
  async (change) => {
    const admission = { ...owner, ...change };
    expect((await resolveCloudMemoryScope(admission)).kind).toBe('none');
    expect(await buildMemoryCloudSessionPayload({ admission })).toBeNull();
    const upload = jest.fn();
    const attached = await attachMemoryToCapabilityBundle({
      admission,
      accountId: 'account',
      facade: { uploadCapabilityBlob: upload },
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
          memory: {
            schemaVersion: 1,
            renderedAt: new Date(0).toISOString(),
            renderedBlock: 'PRIVATE',
            scopes: [],
            files: [],
          },
        },
      },
      memory: {
        payload: {
          schemaVersion: 1,
          renderedAt: new Date(0).toISOString(),
          renderedBlock: 'PRIVATE',
          scopes: [],
          files: [],
        },
        contents: new Map(),
      },
    });
    expect(attached.payload.memory).toBeUndefined();
    expect(upload).not.toHaveBeenCalled();
    expect(scopeReads).not.toHaveBeenCalled();
  },
);

it.each([
  { ok: false, status: 404 },
  {
    ok: true,
    workspace: {
      state: 'DELETED',
      privateMemory: false,
      ownerOrganizationId: null,
    },
  },
  {
    ok: true,
    workspace: {
      state: 'ACTIVE',
      privateMemory: true,
      ownerOrganizationId: null,
    },
  },
  { ok: true, workspace: { state: 'ACTIVE', ownerOrganizationId: null } },
  {
    ok: true,
    workspace: {
      state: 'ACTIVE',
      privateMemory: false,
      ownerOrganizationId: 99,
    },
  },
])(
  'never falls through to personal memory on inaccessible or private project %j',
  async (access) => {
    accessRead.mockResolvedValue(access);
    expect(
      (
        await resolveCloudMemoryScope({
          ...owner,
          project: { kind: 'tracked', projectId: 'project' },
        })
      ).kind,
    ).toBe('none');
    expect(scopeReads).not.toHaveBeenCalled();
  },
);

it('rechecks lost membership, withdrawals, mode changes and account changes on each admission', async () => {
  const admission: CloudMemoryAdmission = { ...owner, organizationId: 81 };
  expect((await resolveCloudMemoryScope(admission)).kind).toBe('allowed');
  membershipRead.mockResolvedValue(null);
  expect(await resolveCloudMemoryScope(admission)).toEqual({
    kind: 'none',
    reason: 'organization',
  });
  consentRead.mockResolvedValue(
    cloudSettings({ revision: 3, cloudAgentUseAllowed: false }),
  );
  expect(await resolveCloudMemoryScope(owner)).toEqual({
    kind: 'none',
    reason: 'consent',
  });
  expect(await resolveCloudMemoryScope({ ...owner, actorUserId: 8 })).toEqual({
    kind: 'none',
    reason: 'identity',
  });
  consentRead.mockResolvedValue(
    cloudSettings({ revision: 4, cloudAgentUseAllowed: true }),
  );
  consentRead.mockResolvedValue(
    cloudSettings({ userScopeMode: 'DEVICE_ONLY' }),
  );
  expect(await resolveCloudMemoryScope(owner)).toEqual(allowed());
  consentRead.mockResolvedValue(cloudSettings({ enabled: false }));
  expect(await resolveCloudMemoryScope(owner)).toEqual({
    kind: 'none',
    reason: 'disabled',
  });
});

it('honors independently device-only project and inactive scopes', async () => {
  modeRead.mockResolvedValue('device_only');
  expect(
    await resolveCloudMemoryScope({
      ...owner,
      project: { kind: 'tracked', projectId: 'project' },
    }),
  ).toEqual(allowed(userScope));
  scopeReads.mockResolvedValue(null);
  expect(await resolveCloudMemoryScope(owner)).toEqual(allowed());
});

it('denies policy and flag lookup failures', async () => {
  consentRead.mockRejectedValue(new Error('unavailable'));
  expect(await resolveCloudMemoryScope(owner)).toEqual({
    kind: 'none',
    reason: 'policy-unavailable',
  });
  flagRead.mockRejectedValue(new Error('offline'));
  expect(await resolveCloudMemoryScope(owner)).toEqual({
    kind: 'none',
    reason: 'disabled',
  });
});

it('defaults consent and both rollout modes off, and refuses a gated operation', async () => {
  consentRead.mockResolvedValue(null);
  expect(await readCloudMemoryConsent(7)).toEqual({
    revision: 1,
    allowed: false,
  });
  expect(SERVER_ONLY_FEATURE_FLAGS.cloudMemoryUseEnabled).toMatchObject({
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
  });
  flagRead.mockResolvedValue(false);
  expect(
    await outcome(
      operations['core.memory.cloudConsent.get'].handle({
        session: webCoreTestSession(7),
        params: {},
      }),
    ),
  ).toMatchObject({ ok: false, error: { kind: 'capability_unavailable' } });
});

it('binds consent to the authenticated browser account and refuses revision drift', async () => {
  const session = webCoreTestSession(7);
  const handle = operations['core.memory.cloudConsent.set'].handle;
  const params = {
    expectedRevision: 2,
    allowed: false,
    _meta: { idempotencyKey: 'withdraw' },
  };
  expect(await handle({ session, params })).toEqual({
    revision: 3,
    allowed: false,
  });
  expect(settingsWrite).toHaveBeenCalledWith({
    where: { userId: 7, revision: 2 },
    data: { cloudAgentUseAllowed: false, revision: { increment: 1 } },
  });
  settingsWrite.mockResolvedValue({ count: 0 });
  expect(await outcome(handle({ session, params }))).toMatchObject({
    ok: false,
    error: { kind: 'conflict', code: 'core.memory.consent.revisionConflict' },
  });
  expect(
    await outcome(handle({ session, params: { ...params, userId: 8 } })),
  ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
});

// The read boundary uses the real resolver and encrypted note envelopes, with
// qualified admission facts supplied only by this deterministic host fixture.
import { WEB_CORE_MEMORY_READ_OPERATIONS as reads } from '../memory-reads';
import { sealMemoryNote, sealMemoryDocument } from '@/lib/memory-sync/crypto';
import type { MemoryNoteRecordRow } from '@/lib/memory-sync/note-records';
import {
  MemorySearchResultSchema,
  MemoryEntryGetResultSchema,
} from '@canopy/protocol/canopy-core';
import type { WebCoreSession } from '../connections';
import { handleAgentActionMcpMessage } from '@/lib/agent-actions/mcp-server';
import {
  handleAgentActionMcpRequest,
  createAgentActionMcpSession,
} from '@/lib/agent-actions/mcp-endpoint';
import { webMemoryReadsAvailable } from '@/lib/agent-actions/web-memory-port';
import { webHost } from '@/lib/agent-actions/__tests__/fixtures';
import { loadConformanceWorld } from '@canopy/agent-actions/conformance';
jest.mock('@/lib/agent-actions/agent-core-session', () => ({
  webAgentCoreSession: async () => agentSession,
}));
jest.mock('@/lib/agent-actions/session-context', () => ({
  resolveAgentActionSessionContext: (...args: unknown[]) =>
    sessionContextRead(...args),
  resolveAgentActionPrompter: async () => 'owner',
  resolveAgentActionTurnKey: async () => 'turn-1',
}));
jest.mock('@/lib/web-core/in-process', () => ({
  callWebCoreOperation: async (
    session: WebCoreSession,
    name: keyof typeof memoryHandlers,
    params: unknown,
    schema: { parse(value: unknown): unknown },
  ) => {
    const operation = memoryHandlers[name];
    if (operation.available && !(await operation.available(session)))
      throw refuse('capability_unavailable', 'Cloud memory is unavailable.');
    return schema.parse(await operation.handle({ session, params }));
  },
}));
const agentSession: WebCoreSession = {
  ...webCoreTestSession(7),
  user: { ...webCoreTestSession(7).user, status: 'ACTIVE' },
  auth: { kind: 'agent-chat', chatId: 'chat-1' } as const,
};
const callerScope = {
  workspaceId: 'ws-1',
  worktreeId: 'task-1',
  chatId: 'chat-1',
};
const SYNC_SCOPE = '12345678-1234-4234-8234-123456789012';
type Row = MemoryNoteRecordRow & { id: bigint; bodyBytes: number };
let rows: Row[] = [];
function retained(
  id: number,
  body = 'The omitted fact is cobalt.',
  state: Row['state'] = 'CONSOLIDATED',
): Row {
  const noteId = `01H${String(id).padStart(23, '0')}`;
  const sealed = sealMemoryNote({
    scopeId: SYNC_SCOPE,
    noteId,
    body,
    meta: JSON.stringify({ source: null, importSource: null }),
    contentHash: '0'.repeat(64),
    importOriginKey: null,
  });
  return {
    id: BigInt(id),
    externalId: noteId,
    state,
    kind: 'INBOX',
    fileKey: 'inbox/same-name.md',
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
    consumedInRevision: 1,
    closedAt: new Date(0),
  };
}
async function searchRead(query = 'cobalt', cursor?: string) {
  return MemorySearchResultSchema.parse(
    await reads['core.memory.search'].handle({
      session: agentSession,
      params: {
        scope: callerScope,
        query,
        ...(cursor === undefined ? {} : { cursor }),
      },
    }),
  );
}
async function entryRead(fileKey: string, cursor?: string, memory = 'user') {
  return MemoryEntryGetResultSchema.parse(
    await reads['core.memory.entry.get'].handle({
      session: agentSession,
      params: {
        scope: callerScope,
        memory,
        fileKey,
        ...(cursor === undefined ? {} : { cursor }),
      },
    }),
  );
}
const readContext = jest.requireActual<
  typeof import('@/lib/memory-sync/cloud-read-context')
>('@/lib/memory-sync/cloud-read-context');
const workOrg = 81;
const originId = '12345678-1234-4234-8234-123456789018';
const projectId = '12345678-1234-4234-8234-123456789013';
const scopedUser = { ...userScope, externalId: SYNC_SCOPE };

function seedProject(organizationId: number | null = null) {
  const chat = factChat();
  factChatRead.mockResolvedValue({
    ...chat,
    workspace: {
      ...chat.workspace,
      ownerOrganizationId: organizationId,
      memoryProjectBinding: { kind: 'tracked', projectId },
    },
  });
  const project = {
    id: 1,
    externalId: projectId,
    state: 'ACTIVE',
    privateMemory: false,
    ownerOrganizationId: organizationId,
  };
  accessRead.mockResolvedValue({ ok: true, workspace: project });
  scopeReads.mockImplementation(async ({ where }) =>
    where.kind === 'USER'
      ? null
      : {
          ...projectScope,
          externalId: SYNC_SCOPE,
          projectExternalId: projectId,
        },
  );
  return project;
}

function teamGrantRace(actorRole = 'MEMBER') {
  const project = seedProject(workOrg);
  const organization = {
    id: workOrg,
    externalId: originId,
    personalOwnerUserId: null,
  };
  const teamId = '12345678-1234-4234-8234-123456789051';
  const joined = new Date('2026-11-01T00:00:00Z');
  let member = true;
  let parentHeld = false;
  let writerRole = 'OWNER';
  let startWriter: (() => Promise<unknown>) | undefined;
  let pending: Promise<unknown> | undefined;
  let writerAttempted: () => void = () => {};
  let unblock: () => void = () => {};
  let waited = false;
  const attempted = new Promise<void>((resolve) => {
    writerAttempted = resolve;
  });
  const roles = ({ where }: { where: { userId?: number } }) => ({
    userId: where.userId === 8 ? 8 : 7,
    organizationId: workOrg,
    organization,
    createdAt: joined,
    role: where.userId === 8 ? writerRole : actorRole,
    user: { id: where.userId === 8 ? 8 : 7, name: 'Member' },
  });
  membershipRead.mockImplementation(roles);
  projectPorts.organizationTeam.findFirst.mockResolvedValue({ id: 51 });
  projectPorts.organization.findUnique.mockResolvedValue({
    ...organization,
    users: [roles({ where: { userId: 8 } })],
    organizationTeams: [],
    githubConnection: null,
    branding: null,
  });
  projectPorts.organizationConfig.findUnique.mockResolvedValue(null);
  projectPorts.trackedWorkspace.findFirst.mockResolvedValue({
    ...project,
    ownerType: 'ORGANIZATION',
    ownerOrganization: organization,
    kind: 'COWORK',
    purpose: 'PROJECT',
    source: 'MANUAL',
    visibility: 'ORGANIZATION',
  });
  const { resolveTrackedWorkspaceAccess } = jest.requireActual<
    typeof import('@/lib/tracked-workspaces/tracked-workspace-authorizer')
  >('@/lib/tracked-workspaces/tracked-workspace-authorizer');
  accessRead.mockImplementation(resolveTrackedWorkspaceAccess);
  projectPorts.trackedWorkspaceUserGrant.count.mockResolvedValue(0);
  projectPorts.trackedWorkspaceOrganizationGrant.count.mockResolvedValue(0);
  let otherTeam = false;
  projectPorts.trackedWorkspaceTeamGrant.count.mockImplementation(
    async ({ where }) => {
      expect(where.team.users.some).toMatchObject({
        userId: 7,
        OR: [
          {
            createdAt: { gte: joined },
            organizationTeam: {
              organizationId: workOrg,
              organization: {
                users: { some: { userId: 7, createdAt: joined } },
              },
            },
          },
        ],
      });
      const visible = member || otherTeam;
      if (parentHeld && startWriter) {
        pending = startWriter();
        startWriter = undefined;
        await attempted;
      }
      return visible ? 1 : 0;
    },
  );
  exposureQuery.mockImplementation(async (query: TemplateStringsArray) => {
    if (query.join('').includes('FROM organizations')) parentHeld = true;
    return [{ id: 11 }];
  });
  hooks.release = () => {
    parentHeld = false;
    unblock();
  };
  const loseGrant = async () => {
    writerAttempted();
    member = false;
    return { count: 1 };
  };
  const revoke = (deleteTeam: boolean, demote = false) => {
    const { deleteSubTeam, setSubTeamMembership } = jest.requireActual<
      typeof import('@/lib/teams/team-service')
    >('@/lib/teams/team-service');
    hooks.writer = async (run) => {
      hooks.writer = undefined;
      return run({
        ...saveTx,
        $queryRaw: async (query: TemplateStringsArray) => {
          if (!query.join('').includes('FROM organizations'))
            return [{ id: 7 }];
          if (demote) writerRole = 'MEMBER';
          writerAttempted();
          if (parentHeld) {
            waited = true;
            await new Promise<void>((resolve) => {
              unblock = resolve;
            });
          }
          return [{ id: workOrg }];
        },
        organizationTeam: {
          ...projectPorts.organizationTeam,
          delete: loseGrant,
        },
        organizationUser: {
          ...saveTx.organizationUser,
          findMany: async () => [],
        },
        organizationTeamUser: {
          deleteMany: loseGrant,
          createMany: async () => ({ count: 0 }),
        },
        // Shared artifact grants of removed members are revoked in the same
        // transaction (CAN-8016); this team owns none.
        sharedArtifactRepublishGrant: {
          updateMany: async () => ({ count: 0 }),
        },
        customSkill: { findMany: async () => [] },
      });
    };
    return deleteTeam
      ? deleteSubTeam({ id: 8 }, originId, teamId)
      : setSubTeamMembership({ id: 8 }, originId, teamId, []);
  };
  return {
    schedule: (deletion: boolean) => {
      startWriter = () => revoke(deletion);
    },
    revoke,
    settled: () => pending,
    hasGrant: () => member,
    waited: () => waited,
    alternate: (kind: string) => {
      if (kind === 'direct')
        projectPorts.trackedWorkspaceUserGrant.count.mockResolvedValue(1);
      if (kind === 'everyone')
        projectPorts.trackedWorkspaceOrganizationGrant.count.mockResolvedValue(
          1,
        );
      if (kind === 'other-team') otherTeam = true;
    },
  };
}

describe('protocol-backed cloud memory reads', () => {
  beforeEach(() => {
    process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 19).toString(
      'base64',
    );
    process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = '1';
    usageWrite.mockResolvedValue({ ok: true });
    documentsRead.mockResolvedValue([]);
    admissionRead.mockResolvedValue(owner);
    scopeReads.mockResolvedValue({ ...userScope, externalId: SYNC_SCOPE });
    originRead.mockResolvedValue(false);
    usageWrite.mockResolvedValue({ ok: true });
    documentsRead.mockResolvedValue([]);
    exposureWrite.mockResolvedValue({ count: 1 });
    rows = [retained(1)];
    notesRead.mockImplementation(async ({ where, take }) =>
      rows
        .filter((r) => r.state === where.state && r.id > where.id.gt)
        .slice(0, take),
    );
    noteRead.mockImplementation(
      async ({ where }) =>
        rows.find(
          (r) =>
            r.id === where.id && ['PENDING', 'CONSOLIDATED'].includes(r.state),
        ) ?? null,
    );
  });
  async function httpMcp(method: string, params?: unknown): Promise<unknown> {
    const response = await handleAgentActionMcpRequest(
      new Request('https://synthetic.test/mcp', {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }),
    );
    return response.json();
  }
  function authenticateHttp() {
    sessionContextRead.mockResolvedValue({
      ok: true,
      host: { ...webHost(loadConformanceWorld()), scope: callerScope },
    });
  }
  it('uses the same named-account/chat-kind admission for real HTTP discovery', async () => {
    authenticateHttp();
    flagRead.mockImplementation(
      async (key, context) =>
        key !== SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemory.key ||
        context.cloudMemoryChatKind === 'normal',
    );
    expect(JSON.stringify(await httpMcp('tools/list'))).toContain(
      'SearchMemory',
    );
    expect(
      JSON.stringify(
        await httpMcp('tools/call', {
          name: 'SearchMemory',
          arguments: { query: 'cobalt' },
        }),
      ),
    ).toContain('cobalt');
    expect(
      countLog.mock.calls.filter(
        ([event]) => event === 'cloud_memory.operation',
      ),
    ).toHaveLength(1);
    admissionRead.mockResolvedValue({ ...owner, chatKind: 'code' });
    expect(JSON.stringify(await httpMcp('tools/list'))).not.toContain(
      'SearchMemory',
    );
  });
  it('counts real HTTP refusals after discovered tools are filtered by a kill switch', async () => {
    authenticateHttp();
    expect(JSON.stringify(await httpMcp('tools/list'))).toContain('SaveMemory');
    expect(countLog).not.toHaveBeenCalled();
    flagRead.mockImplementation(
      async (key) =>
        ![
          SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemory.key,
          SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemoryWrites.key,
        ].includes(key),
    );
    for (const [name, args] of [
      ['SearchMemory', { query: 'PRIVATE_QUERY' }],
      ['ReadMemory', { scope: 'user', file: 'PRIVATE_FILE.md' }],
      ['SaveMemory', { scope: 'user', text: 'PRIVATE_TEXT' }],
      [
        'DispatchAction',
        { action: { type: 'memory.search', query: 'PRIVATE_QUERY' } },
      ],
      [
        'DispatchAction',
        {
          action: {
            type: 'memory.read',
            scope: 'user',
            file: 'PRIVATE_FILE.md',
          },
        },
      ],
      [
        'DispatchAction',
        {
          action: { type: 'memory.save', scope: 'user', text: 'PRIVATE_TEXT' },
        },
      ],
    ] as const)
      await httpMcp('tools/call', { name, arguments: args });
    const metrics = countLog.mock.calls
      .filter(([event]) => event === 'cloud_memory.operation')
      .map(([, fields]) => fields);
    expect(metrics.map((fields) => fields.operation)).toEqual([
      'search',
      'read',
      'save',
      'search',
      'read',
      'save',
    ]);
    for (const fields of metrics) {
      expect(fields).toMatchObject({
        outcome: 'refusal',
        count: 1,
        engine: 'tool-loop',
      });
      expect(Object.keys(fields).sort()).toEqual(
        [
          'count',
          'engine',
          'inputBytes',
          'latencyBucket',
          'modelCostMicrounits',
          'operation',
          'outcome',
          'outputBytes',
        ].sort(),
      );
      expect(JSON.stringify(fields)).not.toMatch(
        /PRIVATE_QUERY|PRIVATE_FILE|PRIVATE_TEXT/,
      );
    }
    await httpMcp('tools/list');
    expect(
      countLog.mock.calls.filter(
        ([event]) => event === 'cloud_memory.operation',
      ),
    ).toHaveLength(6);
  });
  it.each(['tool-loop', 'harness'] as const)(
    'emits only count fields for %s success, refusal and error',
    async (engine) => {
      admissionRead.mockResolvedValue({ ...owner, engine });
      const host = { ...webHost(loadConformanceWorld()), scope: callerScope };
      const session = createAgentActionMcpSession(host, undefined, {
        memory: true,
      });
      const search = () =>
        handleAgentActionMcpMessage(
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'SearchMemory', arguments: { query: 'cobalt' } },
          },
          session,
        );
      expect(JSON.stringify(await search())).toContain('cobalt');
      flagRead.mockResolvedValue(false);
      expect(JSON.stringify(await search())).toContain('"isError":true');
      flagRead.mockResolvedValue(true);
      notesRead.mockRejectedValueOnce(
        new Error('private-query file.md secret chat-id organization'),
      );
      expect(JSON.stringify(await search())).toContain('"isError":true');
      const metrics = countLog.mock.calls
        .filter(([event]) => event === 'cloud_memory.operation')
        .map(([, fields]) => fields);
      expect(metrics.map((fields) => fields.outcome)).toEqual([
        'success',
        'refusal',
        'error',
      ]);
      for (const fields of metrics) {
        expect(Object.keys(fields).sort()).toEqual(
          [
            'count',
            'engine',
            'inputBytes',
            'latencyBucket',
            'modelCostMicrounits',
            'operation',
            'outcome',
            'outputBytes',
          ].sort(),
        );
        expect(fields).toMatchObject({
          operation: 'search',
          engine,
          count: 1,
          modelCostMicrounits: 0,
        });
        expect(JSON.stringify(fields)).not.toMatch(
          /cobalt|private-query|file\.md|chat-id|organization/,
        );
      }
    },
  );
  it('targets normal and code independently on the existing owner flag', async () => {
    flagRead.mockImplementation(
      async (key, context) =>
        key !== SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemory.key ||
        context.cloudMemoryChatKind === 'normal',
    );
    expect((await searchRead()).hits).toHaveLength(1);
    admissionRead.mockResolvedValue({ ...owner, chatKind: 'code' });
    await expect(searchRead()).rejects.toMatchObject({
      payload: { kind: 'capability_unavailable' },
    });
    admissionRead.mockResolvedValue({ ...owner, chatKind: 'unknown' });
    await expect(searchRead()).rejects.toMatchObject({
      payload: { kind: 'capability_unavailable' },
    });
  });
  it('refuses saved read cursors and discovered tools immediately when reads turn off', async () => {
    const key = (await searchRead()).hits[0]?.fileKey ?? '';
    const host = { ...webHost(loadConformanceWorld()), scope: callerScope };
    const session = createAgentActionMcpSession(host, undefined, {
      memory: true,
    });
    flagRead.mockImplementation(
      async (flag) => flag !== SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemory.key,
    );
    await expect(entryRead(key)).rejects.toMatchObject({
      payload: { kind: 'capability_unavailable' },
    });
    for (const name of ['SearchMemory', 'ReadMemory']) {
      const answer = await handleAgentActionMcpMessage(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name,
            arguments:
              name === 'SearchMemory'
                ? { query: 'cobalt' }
                : { scope: 'user', file: key },
          },
        },
        session,
      );
      expect(JSON.stringify(answer)).toContain('"isError":true');
      expect(JSON.stringify(answer)).not.toContain('cobalt');
    }
  });
  async function liveRead(operation: 'search' | 'read', memory = 'user') {
    trustedRead.mockImplementation(readContext.trustedCloudReadAdmission);
    const key = (await searchRead()).hits[0]?.fileKey;
    if (!key) throw new Error('Expected an admitted memory entry');
    exposureWrite.mockClear();
    usageWrite.mockClear();
    return () =>
      operation === 'search' ? searchRead() : entryRead(key, undefined, memory);
  }

  it.each(['search', 'read'] as const)(
    '%s refuses late consent, scope, work, source and isolation changes on an exposed chat',
    async (operation) => {
      const chat = factChat();
      const exposed = {
        ...chat,
        memoryUsedAt: new Date(),
        workspace: { ...chat.workspace, ownerOrganizationId: workOrg },
      };
      const setConsent = (changes: Partial<CloudMemorySettingsSnapshot>) =>
        consentRead.mockResolvedValue(cloudSettings(changes));
      const withdraw = () =>
        setConsent({ revision: 3, cloudAgentUseAllowed: false });
      const changes = {
        'current document withdrawal': withdraw,
        withdraw,
        regrant: () => setConsent({ revision: 4 }),
        disabled: () => setConsent({ enabled: false }),
        replaced: () => setConsent({ id: 2 }),
        'missing settings': () => consentRead.mockResolvedValue(null),
        'user mode': () => setConsent({ userScopeMode: 'DEVICE_ONLY' }),
        'scope head': () =>
          scopeReads.mockResolvedValue({ ...scopedUser, changeSeq: 2 }),
        'scope gone': () => scopeReads.mockResolvedValue(null),
        'scope purged': () =>
          scopeReads.mockResolvedValue({ ...scopedUser, feedGeneration: 2 }),
        'work removed': () => membershipRead.mockResolvedValue(null),
        'source blocked': () => originRead.mockResolvedValue(true),
        'isolation invalidated': () =>
          factChatRead.mockResolvedValue({
            ...exposed,
            memoryIsolationInvalidated: true,
          }),
      };
      for (const [change, revoke] of Object.entries(changes)) {
        factChatRead.mockResolvedValue(exposed);
        consentRead.mockResolvedValue(cloudSettings());
        scopeReads.mockResolvedValue(scopedUser);
        membershipRead.mockResolvedValue({ userId: 7 });
        originRead.mockResolvedValue(false);
        rows = [
          {
            ...retained(1, 'cobalt live fact', 'PENDING'),
            originOrganizationId: originId,
          },
        ];
        documentsRead.mockResolvedValue([]);
        if (change === 'current document withdrawal') {
          const sealed = sealMemoryDocument(
            SYNC_SCOPE,
            'MEMORY.md',
            1,
            'cobalt document',
          );
          const document = {
            id: BigInt(99),
            path: 'MEMORY.md',
            pathIdentity: 'MEMORY.md',
            revisionAdded: 1,
            contentEncrypted: sealed.envelope,
            keyVersion: sealed.keyVersion,
            contentBytes: sealed.contentBytes,
            contentDigest: sealed.contentDigest,
          };
          documentsRead.mockImplementation(async ({ where }) =>
            where.id.gt === BigInt(0) ? [document] : [],
          );
          documentRead.mockResolvedValue(document);
          rows = [];
        }
        usageWrite.mockResolvedValue({ ok: true });
        const invoke = await liveRead(operation);
        usageWrite.mockImplementationOnce(async () => {
          revoke();
          return { ok: true };
        });
        expect({
          change,
          result: await outcome<unknown>(invoke()),
        }).toMatchObject({
          change,
          result: { ok: false, error: { kind: 'failed_precondition' } },
        });
        expect(usageWrite).toHaveBeenCalledTimes(1);
        expect(exposureWrite).not.toHaveBeenCalled();
      }
    },
  );

  it('fences an archived entry after its last policy snapshot, without usage', async () => {
    const invoke = await liveRead('read');
    factChatRead.mockResolvedValue({ ...factChat(), memoryUsedAt: new Date() });
    noteRead
      .mockImplementationOnce(async () => rows[0])
      .mockImplementationOnce(async () => {
        consentRead.mockResolvedValue(
          cloudSettings({ revision: 3, cloudAgentUseAllowed: false }),
        );
        return rows[0];
      });
    await assertNoExposure(invoke);
  });

  // R1 finding 1: a later owner send persists a newer receipt for this chat
  // and session. The fence requires the accepted receipt to be the newest.
  it.each([
    ['search', 'before the fence'],
    ['search', 'during usage'],
    ['read', 'before the fence'],
    ['read', 'during usage'],
  ] as const)(
    '%s refuses a superseded owner turn persisted %s',
    async (operation, timing) => {
      rows = [retained(1, undefined, 'PENDING')];
      const invoke = await liveRead(operation);
      const supersede = () =>
        delegate.createMany({
          data: {
            ...acceptedRecord,
            clientRequestId: 'later',
            coreTurnId: 'turn-2',
            coreMessageId: 'prompt-2',
            coreAcceptedStateVersion: BigInt(11),
          },
        });
      if (timing === 'before the fence')
        exposureQuery.mockImplementation(
          async (query: TemplateStringsArray) => {
            if (query.join('').includes('FROM users')) await supersede();
            return [{ id: 11 }];
          },
        );
      else
        usageWrite.mockImplementationOnce(async () => {
          await supersede();
          return { ok: true };
        });
      await expect(invoke()).rejects.toMatchObject({
        payload: { kind: 'failed_precondition' },
      });
      expect(usageWrite).toHaveBeenCalledTimes(
        timing === 'during usage' ? 1 : 0,
      );
      expect(exposureWrite).not.toHaveBeenCalled();
    },
  );

  // R1 finding 2: the owner row is the fence's first lock, and owner status is
  // rechecked after every lock even when no usage is recorded (archived).
  it.each(['search', 'read'] as const)(
    '%s locks the owner first and refuses an owner deactivated before commit',
    async (operation) => {
      const invoke = await liveRead(operation);
      const locks: { table: string; mode: string; values: unknown[] }[] = [];
      exposureQuery.mockImplementation(
        async (query: TemplateStringsArray, ...values: unknown[]) => {
          const sql = query.join('?');
          locks.push({
            table: /FROM (\w+)/.exec(sql)?.[1] ?? sql,
            mode: /FOR ([A-Z ]+?)(?: NOWAIT)?\s*$/.exec(sql)?.[1] ?? '',
            values,
          });
          if (sql.includes('FROM memory_sync_scopes')) {
            const chat = factChat();
            factChatRead.mockResolvedValue({
              ...chat,
              workspace: {
                ...chat.workspace,
                account: {
                  ...chat.workspace.account,
                  user: { isAnonymous: false, status: 'INACTIVE' },
                },
              },
            });
          }
          return [{ id: 11 }];
        },
      );
      await expect(invoke()).rejects.toMatchObject({
        payload: { kind: 'failed_precondition' },
      });
      // Earlier entries are the pre-fence admission; the fence starts here.
      const fence = locks.slice(locks.findIndex((l) => l.table === 'users'));
      expect(fence[0]).toEqual({
        table: 'users',
        mode: 'NO KEY UPDATE',
        values: [7],
      });
      expect(fence.map((l) => l.table)).toEqual([
        'users',
        'cloud_workspaces',
        'cloud_chats',
        'memory_sync_scopes',
        'memory_sync_settings',
      ]);
      expect(usageWrite).not.toHaveBeenCalled();
      expect(exposureWrite).not.toHaveBeenCalled();
    },
  );

  // R1 finding 3: retention deletes under the scope lock without moving the
  // scope heads, so the decrypted record is rechecked once that lock is held.
  it.each(['search', 'read'] as const)(
    '%s refuses a retained note pruned before the scope lock',
    async (operation) => {
      const invoke = await liveRead(operation);
      exposureQuery.mockImplementation(async (query: TemplateStringsArray) => {
        if (query.join('').includes('FROM memory_sync_scopes')) rows = [];
        return [{ id: 11 }];
      });
      await assertNoExposure(invoke);
    },
  );

  it('refuses a current document version pruned before the scope lock', async () => {
    const sealed = sealMemoryDocument(SYNC_SCOPE, 'MEMORY.md', 1, 'cobalt doc');
    const document = {
      id: BigInt(99),
      path: 'MEMORY.md',
      pathIdentity: 'MEMORY.md',
      revisionAdded: 1,
      contentEncrypted: sealed.envelope,
      keyVersion: sealed.keyVersion,
      contentBytes: sealed.contentBytes,
      contentDigest: sealed.contentDigest,
    };
    rows = [];
    documentsRead.mockImplementation(async ({ where }) =>
      where.id.gt === BigInt(0) ? [document] : [],
    );
    let retainedVersion: typeof document | null = document;
    documentRead.mockImplementation(async () => retainedVersion);
    const invoke = await liveRead('search');
    exposureQuery.mockImplementation(async (query: TemplateStringsArray) => {
      if (query.join('').includes('FROM memory_sync_scopes'))
        retainedVersion = null;
      return [{ id: 11 }];
    });
    await assertNoExposure(invoke);
  });

  async function assertNoExposure(attempt: () => Promise<unknown>) {
    await expect(attempt()).rejects.toMatchObject({
      payload: { kind: 'failed_precondition' },
    });
    expect(usageWrite).not.toHaveBeenCalled();
    expect(exposureWrite).not.toHaveBeenCalled();
  }

  it.each([
    'explicit-mode',
    'private-project',
    'lost-project',
    'busy-project',
  ] as const)('refuses %s at the exact project fence', async (change) => {
    const project = seedProject();
    const invoke = await liveRead('read', 'workspace');
    exposureQuery.mockImplementation(async (query: TemplateStringsArray) => {
      if (query.join('').includes('FROM tracked_workspaces')) {
        if (change === 'busy-project')
          throw Object.assign(new Error('busy'), { code: '55P03' });
        if (change === 'explicit-mode')
          modeRead.mockResolvedValue('device_only');
        accessRead.mockResolvedValue({
          ok: change !== 'lost-project',
          workspace: {
            ...project,
            privateMemory: change === 'private-project',
          },
        });
      }
      return [{ id: 11 }];
    });
    await assertNoExposure(invoke);
  });

  it('uses only the original generation and exact accepted owner on session MCP', async () => {
    trustedRead.mockImplementation(readContext.trustedCloudReadAdmission);
    const host = { ...webHost(loadConformanceWorld()), scope: callerScope };
    const session = createAgentActionMcpSession(host, undefined, {
      memory: true,
    });
    const search = () =>
      handleAgentActionMcpMessage(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'SearchMemory', arguments: { query: 'cobalt' } },
        },
        session,
      );
    expect(await webMemoryReadsAvailable(host)).toBe(true);
    expect(JSON.stringify(await search())).toContain('cobalt');
    factSandbox.mockClear();
    for (const kind of ['COWORK', 'REPOSITORY']) {
      factChatRead.mockResolvedValue({
        ...factChat(kind),
        memoryIsolationProviderSessionId: null,
      });
      expect(await webMemoryReadsAvailable(host)).toBe(false);
      const reply = JSON.stringify(await search());
      expect(reply).toContain('"isError":true');
      expect(reply).not.toContain('cobalt');
    }
    expect(factSandbox).not.toHaveBeenCalled();
    birthFixture.seed();
    reservations.set(acceptedKey, { ...acceptedRecord, actorUserId: 8 });
    expect(await webMemoryReadsAvailable(host)).toBe(false);
    expect(JSON.stringify(await search())).toContain('"isError":true');
  });
  it.each([
    ['search', false],
    ['read', true],
  ] as const)(
    '%s serializes exposure against the actual team writers',
    async (operation, deletion) => {
      const authority = teamGrantRace();
      rows = [retained(1, 'cobalt fact', 'PENDING')];
      const invoke = await liveRead(operation, 'workspace');
      authority.schedule(deletion);
      exposureWrite.mockImplementation(async () => {
        expect(authority.hasGrant()).toBe(true);
        return {};
      });
      expect(JSON.stringify(await invoke())).toContain('cobalt');
      await authority.settled();
      expect(authority.waited()).toBe(true);
      expect(authority.hasGrant()).toBe(false);
      await expect(invoke()).rejects.toMatchObject({
        payload: { kind: 'failed_precondition' },
      });
    },
  );

  it.each([false, true])(
    'fences revoke-first team reads (delete team: %s)',
    async (deletion) => {
      const authority = teamGrantRace();
      const invoke = await liveRead('read', 'workspace');
      await expect(authority.revoke(deletion, true)).rejects.toMatchObject({
        status: 403,
      });
      expect(authority.hasGrant()).toBe(true);
      // The subsequent owner is still a manager, with no implicit project access.
      const fresh = teamGrantRace(deletion ? 'OWNER' : 'ADMIN');
      await fresh.revoke(deletion);
      await assertNoExposure(invoke);
      for (const kind of ['direct', 'everyone', 'other-team']) {
        fresh.alternate(kind);
        expect((await searchRead()).hits).toHaveLength(1);
        projectPorts.trackedWorkspaceUserGrant.count.mockResolvedValue(0);
        projectPorts.trackedWorkspaceOrganizationGrant.count.mockResolvedValue(
          0,
        );
      }
    },
  );

  it('recovers an omitted retained fact, labels its date and refuses desktop archives', async () => {
    const found = await searchRead();
    const hit = found.hits[0];
    expect(hit?.snippet).toContain('[Archived; saved 1970-01-01');
    expect(found.page).toMatchObject({ incomplete: false, nextCursor: null });
    expect(found.page?.notice).toContain(
      'Desktop-only archives are unavailable',
    );
    expect((await entryRead(hit?.fileKey ?? '')).content).toBe(
      'The omitted fact is cobalt.',
    );
    expect(exposureWrite).toHaveBeenCalled();
    expect(usageWrite).not.toHaveBeenCalled();
    await expect(
      entryRead('inbox/.consolidated/local-only.md'),
    ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
    await expect(
      entryRead(hit?.fileKey ?? '', undefined, 'workspace'),
    ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
  });
  it('searches current documents and pending imports before retained historical notes', async () => {
    const sealed = sealMemoryDocument(
      SYNC_SCOPE,
      'MEMORY.md',
      1,
      'cobalt current',
    );
    const document = {
      id: BigInt(99),
      path: 'MEMORY.md',
      pathIdentity: 'MEMORY.md',
      revisionAdded: 1,
      contentEncrypted: sealed.envelope,
      keyVersion: sealed.keyVersion,
      contentBytes: sealed.contentBytes,
      contentDigest: sealed.contentDigest,
    };
    documentsRead.mockImplementation(async ({ where }) =>
      where.id.gt === BigInt(0) ? [document] : [],
    );
    documentRead.mockResolvedValue(document);
    rows = [
      { ...retained(1, 'cobalt pending import', 'PENDING'), kind: 'IMPORT' },
      retained(2),
    ];
    const found = await searchRead();
    expect(found.hits.map((hit) => hit.snippet)).toEqual([
      expect.stringContaining('cobalt current'),
      expect.stringContaining('cobalt pending import'),
      expect.stringContaining('[Archived; saved'),
    ]);
    expect(usageWrite).toHaveBeenCalledWith(
      saveTx,
      11,
      expect.objectContaining({
        deltas: new Map([
          ['MEMORY.md', { uses: 1, lastUsedAt: expect.any(Date) }],
          ['inbox/same-name.md', { uses: 1, lastUsedAt: expect.any(Date) }],
        ]),
      }),
    );
    expect(
      usageWrite.mock.calls.map(([, , input]) => [...input.deltas.keys()]),
    ).toEqual([['MEMORY.md', 'inbox/same-name.md']]);
    usageWrite.mockRejectedValueOnce(new Error('counter unavailable'));
    expect((await entryRead(found.hits[0]?.fileKey ?? '')).content).toBe(
      'cobalt current',
    );
    expect(usageWrite).toHaveBeenCalledTimes(2);
  });
  it('keeps the complete serialized search response within 32 KiB', async () => {
    rows = Array.from({ length: 11 }, (_, i) => ({
      ...retained(
        i + 1,
        '# ' + '界'.repeat(328) + '\n' + '語'.repeat(400) + ' cobalt',
      ),
      fileKey: 'inbox/' + '路'.repeat(240) + '.md',
    }));
    const page = await searchRead();
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
      32 * 1024,
    );
  });
  it('retains the first hit that does not fit the result-byte page budget', async () => {
    rows = Array.from({ length: 11 }, (_, i) => ({
      ...retained(
        i + 1,
        '# ' + '界'.repeat(512) + '\n' + '語'.repeat(400) + ' cobalt',
      ),
      fileKey: 'inbox/' + '路'.repeat(240) + '.md',
    }));
    const first = await searchRead();
    const second = await searchRead('cobalt', first.page?.nextCursor ?? '');
    expect(first.hits.length).toBeLessThan(10);
    expect(first.hits.length + second.hits.length).toBe(11);
  });
  it('continues at the byte budget and caps result pages at ten hits', async () => {
    rows = [
      retained(1, 'x'.repeat(512 * 1024)),
      retained(2, 'x'.repeat(512 * 1024)),
      retained(3),
    ];
    const first = await searchRead();
    expect(first.hits).toHaveLength(0);
    expect(first.page?.incomplete).toBe(true);
    expect(
      (await searchRead('cobalt', first.page?.nextCursor ?? '')).hits,
    ).toHaveLength(1);
    rows = Array.from({ length: 11 }, (_, i) => retained(i + 1));
    const matches = await searchRead();
    expect(matches.hits).toHaveLength(10);
    expect(Buffer.byteLength(JSON.stringify(matches.hits))).toBeLessThanOrEqual(
      32 * 1024,
    );
    expect(
      (await searchRead('cobalt', matches.page?.nextCursor ?? '')).hits,
    ).toHaveLength(1);
  });
  it('continues past the 100-candidate scan budget rather than silently missing older retained notes', async () => {
    rows = Array.from({ length: 101 }, (_, i) =>
      retained(i + 1, i === 100 ? 'cobalt' : 'unrelated'),
    );
    const first = await searchRead();
    expect(first.hits).toEqual([]);
    expect(first.page?.incomplete).toBe(true);
    const next = await searchRead('cobalt', first.page?.nextCursor ?? '');
    expect(next.hits).toHaveLength(1);
    await expect(
      searchRead('other', first.page?.nextCursor ?? ''),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    consentRead.mockResolvedValue({ revision: 3, cloudAgentUseAllowed: false });
    await expect(
      searchRead('cobalt', first.page?.nextCursor ?? ''),
    ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
  });
  it('pages UTF-8 text and binds cursors and keys to the entry, scope, owner and current generation', async () => {
    rows = [retained(1, 'cobalt ' + '😀'.repeat(9000)), retained(2, 'cobalt')];
    const found = await searchRead();
    const key = found.hits[0]?.fileKey ?? '';
    const first = await entryRead(key);
    const second = await entryRead(key, first.page?.nextCursor ?? '');
    expect(Buffer.byteLength(first.content)).toBeLessThanOrEqual(24 * 1024);
    expect(first.content + second.content).toBe(
      rows.length
        ? ('cobalt ' + '😀'.repeat(9000)).slice(
            0,
            first.content.length + second.content.length,
          )
        : '',
    );
    await expect(
      entryRead(found.hits[1]?.fileKey ?? '', first.page?.nextCursor ?? ''),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    const foreign = { ...agentSession, user: { ...agentSession.user, id: 8 } };
    await expect(
      reads['core.memory.entry.get'].handle({
        session: foreign,
        params: { scope: callerScope, memory: 'user', fileKey: key },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    scopeReads.mockResolvedValue({
      ...userScope,
      externalId: SYNC_SCOPE,
      changeSeq: 2,
    });
    await expect(
      entryRead(key, first.page?.nextCursor ?? ''),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
  });
  it('refuses a Bot memory read, which stays on the Bot’s computer (BOTS-25)', async () => {
    const key = (await searchRead()).hits[0]?.fileKey ?? '';
    expect(key).not.toBe('');
    await expect(entryRead(key, undefined, 'bot')).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.memory.scopeUnavailable',
      },
    });
    expect((await entryRead(key)).content).toContain('cobalt');
  });
  it('refuses a pinned project’s memory and the Bot memory scope list, which only a desktop Bot reads (CAN-8669)', async () => {
    const key = (await searchRead()).hits[0]?.fileKey ?? '';
    expect(key).not.toBe('');
    for (const memory of ['workspace', 'user'] as const)
      await expect(
        reads['core.memory.entry.get'].handle({
          session: agentSession,
          params: {
            scope: callerScope,
            memory,
            projectId: 'pinned-project',
            fileKey: key,
          },
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.memory.scopeUnavailable',
        },
      });
    await expect(
      reads['core.memory.scopes.list'].handle({
        session: agentSession,
        params: {},
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'capability_unavailable', retry: { kind: 'never' } },
    });
    expect((await entryRead(key)).content).toContain('cobalt');
  });
  it('refuses a named desktop memory account on every memory tool (CAN-9910)', async () => {
    const replicaAccountId = '12345678-1234-4234-8234-123456789099';
    const refused = {
      payload: { kind: 'capability_unavailable', retry: { kind: 'never' } },
    };
    await expect(
      reads['core.memory.search'].handle({
        session: agentSession,
        params: { scope: callerScope, query: 'cobalt', replicaAccountId },
      }),
    ).rejects.toMatchObject(refused);
    for (const pinned of [{}, { projectId: 'pinned-project' }])
      await expect(
        reads['core.memory.entry.get'].handle({
          session: agentSession,
          params: {
            scope: callerScope,
            memory: 'user',
            fileKey: 'MEMORY.md',
            replicaAccountId,
            ...pinned,
          },
        }),
      ).rejects.toMatchObject(refused);
    await expect(
      writes['core.memory.entry.append'].handle({
        session: agentSession,
        params: {
          scope: callerScope,
          memory: 'user',
          content: 'Never saved.',
          source: { provider: 'claude', chatId: 'chat' },
          replicaAccountId,
          _meta: { idempotencyKey: 'named' },
        },
      }),
    ).rejects.toMatchObject(refused);
  });
  it('refuses withheld, tombstoned, unavailable-key and currently blocked-origin reads', async () => {
    const key = (await searchRead()).hits[0]?.fileKey ?? '';
    rows[0] = retained(1, 'cobalt', 'WITHHELD');
    await expect(entryRead(key)).rejects.toMatchObject({
      payload: { kind: 'not_found' },
    });
    rows[0] = retained(1, 'cobalt', 'TOMBSTONED');
    expect((await searchRead()).hits).toEqual([]);
    rows[0] = { ...retained(1), originOrganizationId: 'blocked-org' };
    originRead.mockResolvedValue(true);
    await expect(entryRead(key)).rejects.toMatchObject({
      payload: { kind: 'not_found' },
    });
    expect((await searchRead()).hits).toEqual([]);
    originRead.mockResolvedValue(false);
    rows[0] = { ...retained(1), bodyEncrypted: 'corrupt' };
    await expect(entryRead(key)).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    delete process.env.SECRET_ENCRYPTION_KEY_V1;
    await expect(entryRead(key)).rejects.toMatchObject({
      payload: { kind: 'capability_unavailable' },
    });
  });
  it('withholds all memory for unqualified admissions, withdrawn consent and disabled rollout', async () => {
    admissionRead.mockResolvedValue({
      ...owner,
      isolatedForCurrentOwner: false,
    });
    await expect(searchRead()).rejects.toMatchObject({
      payload: { kind: 'failed_precondition' },
    });
    expect(notesRead).not.toHaveBeenCalled();
    flagRead.mockResolvedValue(false);
    await expect(searchRead()).rejects.toMatchObject({
      payload: { kind: 'capability_unavailable' },
    });
  });
  it('discovers and invokes read aliases and named tools on the existing session MCP transport', async () => {
    const seedHost = webHost(loadConformanceWorld());
    const host = {
      ...seedHost,
      scope: callerScope,
      chat: {
        ...seedHost.chat,
        chatId: callerScope.chatId,
        workspaceId: callerScope.workspaceId,
        taskId: callerScope.worktreeId,
      },
    };
    expect(await webMemoryReadsAvailable(host)).toBe(true);
    const session = createAgentActionMcpSession(host, undefined, {
      memory: true,
    });
    const listed = await handleAgentActionMcpMessage(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      session,
    );
    expect(JSON.stringify(listed)).toContain('SearchMemory');
    expect(JSON.stringify(listed)).toContain('ReadMemory');
    expect(JSON.stringify(listed)).not.toContain('SaveMemory');
    for (const [name, args] of [
      ['SearchMemory', { query: 'cobalt' }],
      [
        'DispatchAction',
        { action: { type: 'memory.search', query: 'cobalt' } },
      ],
      ['SearchActions', { query: 'memory' }],
    ] as const) {
      const answer = await handleAgentActionMcpMessage(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name, arguments: args },
        },
        session,
      );
      expect(JSON.stringify(answer)).toContain(
        name === 'SearchActions' ? 'memory.search' : 'cobalt',
      );
    }
    const key = (await searchRead()).hits[0]?.fileKey ?? '';
    for (const [name, args] of [
      ['ReadMemory', { scope: 'user', file: key }],
      [
        'DispatchAction',
        { action: { type: 'memory.read', scope: 'user', file: key } },
      ],
    ] as const) {
      const answer = await handleAgentActionMcpMessage(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name, arguments: args },
        },
        session,
      );
      expect(JSON.stringify(answer)).toContain('The omitted fact is cobalt.');
    }
    consentRead.mockResolvedValue({ revision: 3, cloudAgentUseAllowed: false });
    expect(await webMemoryReadsAvailable(host)).toBe(false);
    const withdrawn = await handleAgentActionMcpMessage(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'ReadMemory', arguments: { scope: 'user', file: key } },
      },
      session,
    );
    expect(JSON.stringify(withdrawn)).toContain('"isError":true');
    expect(JSON.stringify(withdrawn)).not.toContain('cobalt');
    const absent = createAgentActionMcpSession(host);
    expect(JSON.stringify(absent.tools())).not.toContain('SearchMemory');
  });
});

it('leaves production tool admission unqualified even with configuration enabled', async () => {
  const { cloudReadAdmission } = jest.requireActual<
    typeof import('@/lib/memory-sync/cloud-read-context')
  >('@/lib/memory-sync/cloud-read-context');
  const admission = await cloudReadAdmission(agentSession, callerScope);
  expect(admission).toMatchObject({
    actorUserId: null,
    project: { kind: 'unresolved' },
    isolatedForCurrentOwner: false,
  });
  expect((await resolveCloudMemoryScope(admission)).kind).toBe('none');
  expect(notesRead).not.toHaveBeenCalled();
});

// Real append/push/encryption and feed projections over a deterministic DB port.
// No deployed provider engine, database locking or consolidation model is simulated here.
import { WEB_CORE_MEMORY_WRITE_OPERATIONS as writes } from '../memory-writes';
import { prisma } from '@/lib/prisma';
import { readMemoryChangesPage } from '@/lib/memory-sync/feed-store';
import { memoryScopeCursor } from '@/lib/memory-sync/scope-store';
import { cloudIneligibleNoteIds } from '@/lib/memory-sync/cloud-note-eligibility';
import { memoryNoteRecord } from '@/lib/memory-sync/note-records';
import { webMemoryWritesAvailable } from '@/lib/agent-actions/web-memory-port';
import { MEMORY_SYNC_LIMITS } from '@canopy/protocol/memory-sync';
const memoryHandlers = { ...reads, ...writes, ...historyOperations };
// This port only models SQL storage. The production helper owns digesting,
// claims, conflict semantics, release and outcome replay.
interface ReceiptSql {
  readonly strings: readonly string[];
  readonly values: readonly unknown[];
}
const saveReceipts = new Map<
  string,
  { id: number; paramsDigest: unknown; outcome: unknown }
>();
function receiptQuery(query: ReceiptSql): unknown[] {
  const sql = query.strings.join('?');
  const key = JSON.stringify(query.values.slice(0, 3));
  const known = saveReceipts.get(key);
  if (sql.includes('INSERT INTO "web_core_idempotency_records"')) {
    if (known) return [];
    const row = {
      id: saveReceipts.size + 1,
      paramsDigest: query.values[3],
      outcome: null,
    };
    saveReceipts.set(key, row);
    return [{ id: row.id }];
  }
  return known
    ? [{ paramsDigest: known.paramsDigest, outcome: known.outcome }]
    : [];
}
function receiptExecute(query: ReceiptSql): number {
  const sql = query.strings.join('?');
  if (sql.includes('SET "outcome"')) {
    for (const row of saveReceipts.values()) {
      if (row.id === query.values[2] && typeof query.values[0] === 'string') {
        row.outcome = JSON.parse(query.values[0]);
        return 1;
      }
    }
    return 0;
  }
  if (sql.includes('DELETE') && sql.includes('"id" =')) {
    for (const [key, row] of saveReceipts) {
      if (row.id === query.values[0] && row.outcome === null)
        saveReceipts.delete(key);
    }
  }
  return 1;
}
let pendingCount = 0;
const savedNotes: (Row & {
  memoryScopeId: number;
  fileKeyIdentity: string;
  contentDigest: string;
  digestKeyVersion: string;
})[] = [];
const changes: unknown[] = [];
const saveScope = {
  ...userScope,
  externalId: SYNC_SCOPE,
  userId: 7,
  syncState: 'ACTIVE',
  storedBytes: BigInt(0),
  trackedWorkspaceId: null,
  trackedWorkspace: null,
  oldestPendingAt: null,
};
let currentWriteScope: Omit<typeof saveScope, 'projectExternalId'> & {
  projectExternalId: string | null;
} = saveScope;
// Shared durable row fixture: no history service or crypto is mocked.
type HistoryMatchRow = {
  id: number;
  externalId: string;
  userId: number;
  bindingHash: string;
  sealedLocator: string;
  expiresAt: Date;
};
let historyMatchRows: HistoryMatchRow[] = [];
type MatchWhere = {
  userId?: number;
  id?: { in: number[] };
  expiresAt?: { lte: Date };
};
function storedMatch(row: HistoryMatchRow, where: MatchWhere) {
  return (
    (where.userId === undefined || row.userId === where.userId) &&
    (!where.id || where.id.in.includes(row.id)) &&
    (!where.expiresAt || row.expiresAt <= where.expiresAt.lte)
  );
}
const historyMatchStore = {
  findFirst: async ({
    where,
  }: {
    where: {
      externalId: string;
      userId: number;
      bindingHash: string;
      expiresAt: { gt: Date };
    };
  }) =>
    historyMatchRows.find(
      (row) =>
        row.externalId === where.externalId &&
        row.userId === where.userId &&
        row.bindingHash === where.bindingHash &&
        row.expiresAt > where.expiresAt.gt,
    ) ?? null,
  findMany: async ({
    where,
    skip = 0,
    take = 512,
    orderBy,
  }: {
    where: MatchWhere;
    skip?: number;
    take?: number;
    orderBy: { expiresAt?: string; id?: string }[];
  }) =>
    historyMatchRows
      .filter((row) => storedMatch(row, where))
      .sort(
        (a, b) =>
          (a.expiresAt.getTime() - b.expiresAt.getTime() || a.id - b.id) *
          (orderBy[0]?.expiresAt === 'desc' ? -1 : 1),
      )
      .slice(skip, skip + take),
  deleteMany: async ({ where }: { where: MatchWhere }) => {
    const before = historyMatchRows.length;
    historyMatchRows = historyMatchRows.filter(
      (row) => !storedMatch(row, where),
    );
    return { count: before - historyMatchRows.length };
  },
  createMany: async ({ data }: { data: Omit<HistoryMatchRow, 'id'>[] }) => {
    let id = Math.max(0, ...historyMatchRows.map((row) => row.id));
    historyMatchRows.push(...data.map((row) => ({ ...row, id: ++id })));
    return { count: data.length };
  },
};
function freshHistoryService() {
  let replica:
    | typeof import('@/lib/memory-sync/cloud-chat-history')
    | undefined;
  jest.isolateModules(() => {
    replica = jest.requireActual('@/lib/memory-sync/cloud-chat-history');
  });
  if (!replica) throw new Error('Replica did not load');
  return replica;
}
import { purgeExpiredChatMatches } from '@/lib/memory-sync/cloud-chat-matches';

const saveTx = {
  ...projectPorts,
  organizationUser: {
    findFirst: membershipRead,
    findUnique: membershipRead,
    findMany: async () => [await membershipRead({ where: { userId: 7 } })],
  },
  cloudChat: {
    findUnique: factChatRead,
    findFirst: (query: { include?: unknown }) =>
      query.include === undefined
        ? historyMetadata(query)
        : factChatRead(query),
    count: factSiblings,
    updateMany: factWrites,
    findUniqueOrThrow: factChatRead,
    update: exposureWrite,
  },
  cloudMemoryTurnAdmission: delegate,
  cloudChatHistoryMatch: historyMatchStore,
  $queryRaw: (...args: unknown[]) => exposureQuery(...args),
  $executeRaw: (...args: unknown[]) => usageSavepoint(...args),
  memoryScope: {
    findFirst: (...args: unknown[]) => scopeReads(...args),
    findUnique: async () => currentWriteScope,
    findUniqueOrThrow: async () => currentWriteScope,
    update: async () => ({ changeSeq: BigInt(2), feedGeneration: 1 }),
  },
  memorySyncSettings: {
    findUnique: (...args: unknown[]) => consentRead(...args),
  },
  memoryDocumentVersion: {
    findFirst: (...args: unknown[]) => documentRead(...args),
  },
  memoryNote: {
    findMany: async () => savedNotes,
    findUnique: async ({
      where,
    }: {
      where: { memoryScopeId_externalId: { externalId: string } };
    }) =>
      savedNotes.find(
        (r) => r.externalId === where.memoryScopeId_externalId.externalId,
      ) ?? null,
    // The read fence rechecks decrypted records against the same note rows.
    findFirst: async (query: { where: { state?: unknown } }) =>
      typeof query.where.state === 'object' ? noteRead(query) : null,
    count: async () => pendingCount,
    create: async ({ data }: { data: (typeof savedNotes)[number] }) => {
      const row = {
        ...data,
        id: BigInt(savedNotes.length + 1),
        state: 'PENDING' as const,
        supersedesExternalId: null,
        consumedInRevision: null,
        closedAt: null,
      };
      savedNotes.push(row);
      return { id: row.id };
    },
  },
  memoryChange: {
    findMany: async () =>
      savedNotes.map((row) => ({
        seq: BigInt(2),
        kind: 'NOTE_PUT',
        memoryNote: row,
      })),
    create: async (data: unknown) => {
      changes.push(data);
    },
  },
};
jest.mock('@/lib/memory-sync/realtime', () => ({
  publishMemoryScopeSignal: async () => {},
}));
jest.mock('@/lib/agent-actions/web-receipt-store', () => {
  const { createInMemoryAgentActionReceipts } = jest.requireActual(
    '@canopy/agent-actions',
  );
  return { createWebAgentActionReceipts: createInMemoryAgentActionReceipts };
});

async function appendSave(
  content = 'Remember cobalt.',
  key = 'save-1',
  memory = 'user',
) {
  return writes['core.memory.entry.append'].handle({
    session: agentSession,
    params: {
      scope: callerScope,
      memory,
      content,
      source: {
        provider: 'forged',
        chatId: 'foreign-chat',
        sessionId: 'foreign-session',
      },
      _meta: { idempotencyKey: key },
    },
  });
}

describe('cloud pending-note saves', () => {
  beforeEach(() => {
    process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 19).toString(
      'base64',
    );
    process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = '1';
    admissionRead.mockResolvedValue(owner);
    currentWriteScope = saveScope;
    scopeReads.mockResolvedValue(saveScope);
    originRead.mockResolvedValue(false);
    savedNotes.length = 0;
    changes.length = 0;
    saveReceipts.clear();
    pendingCount = 0;
    rateRead.mockResolvedValue({ limited: false, retryAfterMs: 0 });
  });
  it('appends an encrypted pending note with trusted provenance, visible to sync and consolidation readers', async () => {
    const result = await appendSave();
    expect(result).toMatchObject({
      memory: 'user',
      fileKey: expect.stringMatching(/^inbox\/cloud-/),
    });
    expect(savedNotes).toHaveLength(1);
    const row = savedNotes[0];
    if (!row) throw new Error('No saved note');
    expect(row.bodyEncrypted).not.toContain('cobalt');
    expect(row.metaEncrypted).not.toContain('trusted-session');
    const note = memoryNoteRecord(SYNC_SCOPE, row);
    expect(note).toMatchObject({
      state: 'pending',
      body: 'Remember cobalt.',
      source: {
        provider: 'cloud',
        chatId: 'chat-1',
        sessionId: 'trusted-session',
      },
      device: { label: 'Web' },
      origin: { projectId: null, organizationId: null },
    });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      data: { kind: 'NOTE_PUT', memoryNoteId: row.id },
    });
    // Both sync and consolidation reconstruct this same encrypted pending record.
    expect(row.state).toBe('PENDING');
    const feed = await readMemoryChangesPage({
      scope: { userId: 7, scopeId: SYNC_SCOPE },
      cursor: memoryScopeCursor(SYNC_SCOPE, 1, BigInt(1)),
    });
    expect(feed).toMatchObject({
      ok: true,
      page: {
        changes: [
          {
            kind: 'note_put',
            note: {
              body: 'Remember cobalt.',
              source: note.source,
              device: note.device,
              origin: note.origin,
            },
          },
        ],
      },
    });
    expect(
      await prisma.$transaction((tx) =>
        cloudIneligibleNoteIds(tx, { id: 11, kind: 'USER' }, [row.externalId]),
      ),
    ).toEqual([]);

    expect(documentsRead).not.toHaveBeenCalled();
    expect(documentRead).not.toHaveBeenCalled();
  });
  it('replays one note, rejects a changed payload and recovers when receipt storage was lost', async () => {
    const first = await appendSave();
    expect(await appendSave()).toEqual(first);
    await expect(appendSave('Remember amber.')).rejects.toMatchObject({
      payload: { kind: 'conflict' },
    });
    expect(rateRead).toHaveBeenCalledTimes(2);
    saveReceipts.clear();
    expect(await appendSave()).toEqual(first);
    await expect(appendSave('Remember amber.')).rejects.toMatchObject({
      payload: { kind: 'conflict' },
    });
    expect(savedNotes).toHaveLength(1);
    expect(changes).toHaveLength(1);
  });
  it.each<Partial<CloudMemoryAdmission>>([
    { actorUserId: 8 },
    { actorUserId: null },
    { ownerIsGuest: true },
    { audience: 'shared' },
    { execution: 'delegated' },
    { isolatedForCurrentOwner: false },
    { project: { kind: 'unresolved' } },
  ])('writes nothing for disallowed admission %j', async (change) => {
    admissionRead.mockResolvedValue({ ...owner, ...change });
    await expect(appendSave()).rejects.toMatchObject({
      payload: { kind: 'failed_precondition' },
    });
    expect(savedNotes).toHaveLength(0);
    expect(changes).toHaveLength(0);
    expect(saveReceipts.size).toBe(0);
  });
  it('refuses secrets, quota, withdrawn consent, unavailable workspace and current origin policy without notes or feed effects', async () => {
    await expect(
      appendSave('api_key=sk_live_' + 'x'.repeat(32)),
    ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
    pendingCount = MEMORY_SYNC_LIMITS.pendingNotesPerScopeMax;
    await expect(appendSave()).rejects.toMatchObject({
      payload: { kind: 'resource_exhausted' },
    });
    pendingCount = 0;
    await expect(
      appendSave('Remember cobalt.', 'workspace-save', 'workspace'),
    ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
    consentRead.mockResolvedValue({ cloudAgentUseAllowed: false });
    await expect(appendSave()).rejects.toMatchObject({
      payload: { kind: 'failed_precondition' },
    });
    expect(savedNotes).toHaveLength(0);
    expect(changes).toHaveLength(0);
    expect(saveReceipts.size).toBe(0);
  });
  it.each(['DEVICE_WRITES', 'SCOPE_NOTE_OPS'])(
    'refuses the existing %s rate window without a note or feed effect',
    async (bucket) => {
      rateRead.mockImplementation(async (input) => ({
        limited: input.bucket === bucket,
        retryAfterMs: 60000,
      }));
      await expect(appendSave()).rejects.toMatchObject({
        payload: {
          kind: 'resource_exhausted',
          retry: { kind: 'same_idempotency_key', delayMs: 60000 },
        },
      });
      expect(savedNotes).toHaveLength(0);
      expect(changes).toHaveLength(0);
      expect(saveReceipts.size).toBe(0);
    },
  );
  it('preserves organization/project origin and refuses blocked personal-memory contributions', async () => {
    admissionRead.mockResolvedValue({
      ...owner,
      organizationId: 81,
      project: {
        kind: 'tracked',
        projectId: '12345678-1234-4234-8234-123456789013',
      },
    });
    accessRead.mockResolvedValue({
      ok: true,
      workspace: {
        id: 1,
        externalId: '12345678-1234-4234-8234-123456789013',
        state: 'ACTIVE',
        privateMemory: false,
        ownerOrganizationId: 81,
      },
    });
    ownedChatRead.mockResolvedValue({
      workspaceId: 'ws-1',
      taskId: 'task-1',
      chatId: 'chat-1',
      coreAgentSessionId: 'trusted-session',
      workspaceOwnerOrganization: {
        id: 81,
        externalId: '12345678-1234-4234-8234-123456789014',
      },
    });
    originRead.mockResolvedValue(true);
    await expect(appendSave()).rejects.toMatchObject({
      payload: { kind: 'failed_precondition' },
    });
    expect(savedNotes).toHaveLength(0);
    expect(changes).toHaveLength(0);
    originRead.mockResolvedValue(false);
    await appendSave();
    expect(savedNotes[0]).toMatchObject({
      originOrganizationId: '12345678-1234-4234-8234-123456789014',
      originProjectId: '12345678-1234-4234-8234-123456789013',
    });
  });
  it('saves workspace notes only to the exact admitted tracked project', async () => {
    const projectId = '12345678-1234-4234-8234-123456789013';
    admissionRead.mockResolvedValue({
      ...owner,
      project: { kind: 'tracked', projectId },
    });
    accessRead.mockResolvedValue({
      ok: true,
      workspace: {
        id: 1,
        externalId: projectId,
        state: 'ACTIVE',
        privateMemory: false,
        ownerOrganizationId: null,
      },
    });
    currentWriteScope = {
      ...saveScope,
      id: 12,
      externalId: '12345678-1234-4234-8234-123456789015',
      kind: 'PROJECT',
      projectExternalId: projectId,
    };
    scopeReads.mockImplementation(async ({ where }) =>
      where.kind === 'USER' ? saveScope : currentWriteScope,
    );
    expect(
      await appendSave(
        'Project uses blue releases.',
        'project-key',
        'workspace',
      ),
    ).toMatchObject({ memory: 'workspace' });
    expect(savedNotes[0]).toMatchObject({
      originProjectId: projectId,
      memoryScopeId: 12,
    });
    expect(changes).toHaveLength(1);
  });
  it('refuses a Bot memory save and stores nothing (BOTS-25)', async () => {
    await expect(
      appendSave('Remember cobalt.', 'bot-save', 'bot'),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.memory.scopeUnavailable',
      },
    });
    expect(savedNotes).toEqual([]);
    expect(changes).toEqual([]);
    expect(saveReceipts.size).toBe(0);
  });
  it('rechecks consent after the preflight and refuses before the locked append', async () => {
    consentRead
      .mockResolvedValueOnce(cloudSettings())
      .mockResolvedValueOnce(cloudSettings())
      .mockResolvedValue({ cloudAgentUseAllowed: false });
    await expect(appendSave()).rejects.toMatchObject({
      payload: { kind: 'failed_precondition' },
    });
    expect(savedNotes).toHaveLength(0);
    expect(changes).toHaveLength(0);
  });
  it('keeps read and write gates independent and rechecks withdrawal even for a replay', async () => {
    await appendSave();
    flagRead.mockImplementation(
      async (key) =>
        key !== SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemoryWrites.key,
    );
    await expect(appendSave()).rejects.toMatchObject({
      payload: { kind: 'capability_unavailable' },
    });
    const host = { ...webHost(loadConformanceWorld()), scope: callerScope };
    expect(await webMemoryReadsAvailable(host)).toBe(true);
    expect(await webMemoryWritesAvailable(host)).toBe(false);
    flagRead.mockImplementation(
      async (key) => key !== SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemory.key,
    );
    expect(await webMemoryReadsAvailable(host)).toBe(false);
    expect(await webMemoryWritesAvailable(host)).toBe(true);
    expect(savedNotes).toHaveLength(1);
  });
  it.each(['SaveMemory', 'DispatchAction'])(
    'refuses cached %s receipts after kill switch changes',
    async (name) => {
      const host = { ...webHost(loadConformanceWorld()), scope: callerScope };
      const session = createAgentActionMcpSession(host, undefined, {
        memoryWrites: true,
      });
      const request = {
        jsonrpc: '2.0',
        id: 77,
        method: 'tools/call',
        params: {
          name,
          arguments:
            name === 'SaveMemory'
              ? { scope: 'user', text: 'Remember cobalt.' }
              : {
                  action: {
                    type: 'memory.save',
                    scope: 'user',
                    text: 'Remember cobalt.',
                  },
                },
        },
      };
      expect(
        JSON.stringify(await handleAgentActionMcpMessage(request, session)),
      ).toContain('Saved user memory');
      flagRead.mockImplementation(
        async (key) =>
          key !== SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemoryWrites.key,
      );
      const refused = JSON.stringify(
        await handleAgentActionMcpMessage(request, session),
      );
      expect(refused).toContain('"isError":true');
      expect(refused).not.toContain('Saved user memory');
      expect(refused).not.toContain('inbox/');
      expect(savedNotes).toHaveLength(1);
    },
  );
  it('discovers and saves through the shared session tool and action alias, including a write-only session', async () => {
    const host = { ...webHost(loadConformanceWorld()), scope: callerScope };
    const session = createAgentActionMcpSession(host, undefined, {
      memoryWrites: true,
    });
    expect(JSON.stringify(session.tools())).toContain('SaveMemory');
    expect(JSON.stringify(session.tools())).not.toContain('SearchMemory');
    for (const [name, args] of [
      ['SaveMemory', { scope: 'user', text: 'Remember cobalt.' }],
      [
        'DispatchAction',
        {
          action: {
            type: 'memory.save',
            scope: 'user',
            text: 'Remember cobalt.',
          },
        },
      ],
    ] as const) {
      const answer = await handleAgentActionMcpMessage(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        },
        session,
      );
      expect(JSON.stringify(answer)).toContain('Saved user memory');
    }
    consentRead.mockResolvedValue({ cloudAgentUseAllowed: false });
    const denied = await handleAgentActionMcpMessage(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'SaveMemory',
          arguments: { scope: 'user', text: 'Remember cobalt.' },
        },
      },
      session,
    );
    expect(JSON.stringify(denied)).toContain('"isError":true');
    expect(savedNotes).toHaveLength(1);
  });
});

// Web-core policy -> existing v2 reads; tool forwarding lives in conformance.
import { WEB_CORE_CHAT_HISTORY_OPERATIONS as historyOperations } from '../chat-history';
import {
  MemoryChatSearchResultSchema,
  MemoryChatExcerptResultSchema,
} from '@canopy/protocol/canopy-core';
const EARLIER = '12345678-1234-4234-8234-123456789020';
const historyDate = '2026-10-01T12:00:00.000Z';
function historyMessage(text = 'The earlier launch code was cobalt.') {
  return {
    id: 'message-1',
    seq: 1,
    role: 'USER',
    content: text,
    clientRequestId: '12345678-1234-4234-8234-123456789021',
    source: null,
    sender: null,
    turnId: 'turn-1',
    createdAt: historyDate,
    updatedAt: historyDate,
  };
}
const earlierMeta = {
  externalId: EARLIER,
  coreAgentSessionId: 'earlier-session',
  title: 'Launch decisions',
  createdAt: new Date('2026-09-30'),
};
async function scan(query = 'cobalt', limit = 5) {
  return MemoryChatSearchResultSchema.parse(
    await historyOperations['core.memory.chats.search'].handle({
      session: agentSession,
      params: { scope: callerScope, query, limit },
    }),
  );
}
async function readMatch(matchId: string, scope = callerScope) {
  return MemoryChatExcerptResultSchema.parse(
    await historyOperations['core.memory.chats.excerpt'].handle({
      session: agentSession,
      params: { scope, matchId },
    }),
  );
}
describe('earlier cloud chat retrieval', () => {
  beforeEach(() => {
    historyMatchRows = [];
    process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 19).toString(
      'base64',
    );
    process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = '1';
    admissionRead.mockResolvedValue(owner);
    exposureWrite.mockResolvedValue({ count: 1 });
    historyCandidates.mockResolvedValue([earlierMeta]);
    historyMetadata.mockImplementation(async ({ where }) =>
      where.externalId === callerScope.chatId
        ? { createdAt: new Date('2026-11-01') }
        : earlierMeta,
    );
    ownedChatRead.mockImplementation(async (_owner, chatId) => ({
      chatId,
      workspaceId: callerScope.workspaceId,
      taskId: chatId === callerScope.chatId ? callerScope.worktreeId : chatId,
      accountId: 'core-owner-account',
      coreAgentSessionId:
        chatId === callerScope.chatId ? 'trusted-session' : 'earlier-session',
      protocolVersion: 2,
    }));
    historyPage.mockResolvedValue({
      protocolVersion: 2,
      sessionId: 'earlier-session',
      stateVersion: '1',
      messages: [historyMessage()],
      turns: [],
      hasMoreHistory: false,
      historyCursor: null,
    });
  });
  // CAN-5640: the positive history contract moves to the history slice. Until
  // search and excerpt run inside the final exposure fence, both carry a
  // standing refusal. R2 finding 2: every entry point answers it before any
  // availability probe or admission, so a refused request reads no
  // conversation, the calling chat's included, and writes no match handle.
  const stored = {
    id: 1,
    externalId: '00000000-0000-4000-8000-000000000001',
    userId: 7,
    bindingHash: 'b'.repeat(64),
    sealedLocator: 'sealed',
    expiresAt: new Date(Date.now() + 60_000),
  };
  const historyRefusal = {
    kind: 'failed_precondition',
    code: 'core.memory.scopeUnavailable',
  };
  function expectNoConversationRead() {
    // The memory read admission (admissionRead stands in for the trusted
    // one, which reads the calling chat's conversation) and every Core read.
    expect(admissionRead).not.toHaveBeenCalled();
    expect(ownedChatRead).not.toHaveBeenCalled();
    expect(factSession).not.toHaveBeenCalled();
    expect(factConversation).not.toHaveBeenCalled();
    expect(factSandbox).not.toHaveBeenCalled();
    expect(historyPage).not.toHaveBeenCalled();
    expect(historyMatchRows).toEqual([stored]);
    expect(exposureWrite).not.toHaveBeenCalled();
  }
  async function sessionMcp(method: string, params?: unknown) {
    sessionContextRead.mockResolvedValue({
      ok: true,
      host: { ...webHost(loadConformanceWorld()), scope: callerScope },
    });
    const response = await handleAgentActionMcpRequest(
      new Request('https://synthetic.test/mcp', {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }),
    );
    return JSON.stringify(await response.json());
  }
  beforeEach(() => {
    historyMatchRows = [stored];
  });

  it.each([
    ['SearchChats', { query: 'cobalt' }],
    ['ReadChatExcerpt', { matchId: stored.externalId }],
    [
      'DispatchAction',
      { action: { type: 'chat.history.search', query: 'cobalt' } },
    ],
    [
      'DispatchAction',
      { action: { type: 'chat.history.excerpt', matchId: stored.externalId } },
    ],
  ] as const)(
    'answers session MCP %s %j with the typed refusal before any memory admission or Core read',
    async (name, args) => {
      const reply = await sessionMcp('tools/call', { name, arguments: args });
      expect(reply).toContain('"isError":true');
      expect(reply).toContain('failed_precondition');
      expect(reply).toContain('core.memory.scopeUnavailable');
      expect(reply).not.toContain('cobalt');
      expectNoConversationRead();
    },
  );

  it('keeps history out of session MCP discovery while memory reads stay discoverable', async () => {
    const tools = await sessionMcp('tools/list');
    expect(tools).toContain('SearchMemory');
    expect(tools).not.toContain('SearchChats');
    expect(tools).not.toContain('ReadChatExcerpt');
    // Ordinary memory-read discovery still runs its own admission.
    expect(admissionRead).toHaveBeenCalled();
    const host = { ...webHost(loadConformanceWorld()), scope: callerScope };
    const session = createAgentActionMcpSession(host, undefined, {
      memory: true,
    });
    expect(session.tools().map((tool) => tool.key)).not.toEqual(
      expect.arrayContaining(['search_chats']),
    );
    expect(session.tools().map((tool) => tool.key)).not.toEqual(
      expect.arrayContaining(['read_chat_excerpt']),
    );
  });

  it.each(['core.memory.chats.search', 'core.memory.chats.excerpt'])(
    'refuses in-process %s before any availability predicate',
    async (method) => {
      const { servedWebCoreOperation } = jest.requireActual<
        typeof import('@/lib/web-core/in-process')
      >('@/lib/web-core/in-process');
      await expect(
        servedWebCoreOperation(agentSession, method),
      ).rejects.toMatchObject({ payload: historyRefusal });
      expectNoConversationRead();
    },
  );

  it.each(['core.memory.chats.search', 'core.memory.chats.excerpt'])(
    'answers %s on a web-core connection without evaluating any availability predicate',
    async (method) => {
      const { serveWebCoreMessage } = jest.requireActual<
        typeof import('@/lib/web-core/connections')
      >('@/lib/web-core/connections');
      const connectionId = '00000000-0000-4000-8000-0000000000c1';
      hooks.writer = async (run) =>
        run({
          $queryRaw: async () => [{ id: 1 }],
          webCoreConnection: {
            findUnique: async () => ({
              id: 1,
              externalId: connectionId,
              brandId: 'canopy',
              protocolVersion: 1,
              expiresAt: new Date(Date.now() + 3_600_000),
              sessionId: 1,
              userApiKeyId: null,
            }),
          },
          webCoreClientLease: { findFirst: async () => null },
        });
      // The memory read predicates are the shared, content-reading probes.
      const probed: string[] = [];
      const restores = Object.entries(reads).map(([name, operation]) => {
        const original = operation.available;
        Object.assign(operation, {
          available: async (session: WebCoreSession) => {
            probed.push(name);
            return original === undefined ? true : original(session);
          },
        });
        return () => Object.assign(operation, { available: original });
      });
      const browser = webCoreTestSession(7);
      const reply = await serveWebCoreMessage(browser, connectionId, {
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
          scope: callerScope,
          query: 'cobalt',
          matchId: stored.externalId,
        },
      });
      // A browser holds no memory read grant, so the gate refuses it first;
      // no availability predicate ran for this call.
      expect(JSON.stringify(reply)).toContain('permission_denied');
      expect(probed).toEqual([]);
      await serveWebCoreMessage(browser, connectionId, {
        jsonrpc: '2.0',
        id: 2,
        method: 'core.memory.search',
        params: { scope: callerScope, query: 'cobalt' },
      });
      // An ordinary call still evaluates the shared predicates.
      expect(probed.sort()).toEqual(Object.keys(reads).sort());
      for (const restore of restores) restore();
      expectNoConversationRead();
    },
  );

  it.each(['search', 'excerpt'] as const)(
    'refuses history %s for a qualified admission at the operation and the service',
    async (operation) => {
      const service = freshHistoryService();
      const attempts =
        operation === 'search'
          ? [
              () => scan(),
              () =>
                service.searchCloudChats(agentSession, {
                  scope: callerScope,
                  query: 'cobalt',
                  limit: 5,
                }),
            ]
          : [
              () => readMatch(stored.externalId),
              () =>
                service.readCloudChatExcerpt(
                  agentSession,
                  callerScope,
                  stored.externalId,
                ),
            ];
      for (const attempt of attempts)
        await expect(attempt()).rejects.toMatchObject({
          payload: historyRefusal,
        });
      expect(historyPage).not.toHaveBeenCalled();
      expect(historyMatchRows).toEqual([stored]);
      expect(exposureWrite).not.toHaveBeenCalled();
    },
  );
  it.each(['core.memory.chats.search', 'core.memory.chats.excerpt'] as const)(
    'withholds %s with a standing refusal and no availability predicate',
    (method) => {
      expect(historyOperations[method].available).toBeUndefined();
      expect(historyOperations[method].refusal).toMatchObject(historyRefusal);
    },
  );
  it.each<Partial<CloudMemoryAdmission>>([
    { actorUserId: 8 },
    { actorUserId: null },
    { ownerIsGuest: true },
    { ownerIsActive: false },
    { audience: 'shared' },
    { audience: 'unknown' },
    { execution: 'delegated' },
    { isolatedForCurrentOwner: false },
    { project: { kind: 'unresolved' } },
  ])('reads no history for disallowed current admission %j', async (change) => {
    admissionRead.mockResolvedValue({ ...owner, ...change });
    await expect(scan()).rejects.toMatchObject({
      payload: { kind: 'failed_precondition' },
    });
    expect(historyPage).not.toHaveBeenCalled();
  });
});

import {
  resolveCloudMemoryGate,
  reconcileCloudMemoryDelivery,
} from '@/lib/memory-sync/cloud-memory-gate';

it('fails every independent switch closed on dependency loss', async () => {
  for (const operation of ['reads', 'writes', 'delivery'] as const) {
    expect((await resolveCloudMemoryGate(operation, owner)).kind).toBe(
      'allowed',
    );
    syncEnabled.mockResolvedValue(false);
    expect((await resolveCloudMemoryGate(operation, owner)).kind).toBe('none');
    syncEnabled.mockResolvedValue(true);
    delete process.env.SECRET_ENCRYPTION_KEY_V1;
    expect((await resolveCloudMemoryGate(operation, owner)).kind).toBe('none');
    process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 19).toString(
      'base64',
    );
    flagRead.mockRejectedValueOnce(new Error('offline'));
    expect((await resolveCloudMemoryGate(operation, owner)).kind).toBe('none');
    consentRead.mockRejectedValueOnce(new Error('offline'));
    expect((await resolveCloudMemoryGate(operation, owner)).kind).toBe('none');
    expect(
      (
        await resolveCloudMemoryGate(operation, {
          ...owner,
          execution: 'delegated',
        })
      ).kind,
    ).toBe('none');
  }
});
it('fences before withdrawal, holds the fence on cleanup failure, and gates dormant delivery', async () => {
  expect(SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemoryDelivery).toMatchObject({
    launchDarklyDisabledDefaultValue: false,
    launchDarklyEnabledUnavailableValue: false,
  });
  flagRead.mockImplementation(
    async (key) =>
      key !== SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemoryDelivery.key,
  );
  const order: string[] = [];
  const fenceGeneration = async () => {
    order.push('fence');
  };
  const withdrawMemory = async () => {
    order.push('withdraw');
  };
  expect(
    (
      await reconcileCloudMemoryDelivery({
        admission: owner,
        fenceGeneration,
        withdrawMemory,
      })
    ).kind,
  ).toBe('none');
  expect(order).toEqual(['fence', 'withdraw']);
  await expect(
    reconcileCloudMemoryDelivery({
      admission: owner,
      fenceGeneration,
      withdrawMemory: async () => {
        throw new Error('private');
      },
    }),
  ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
  expect(await buildMemoryCloudSessionPayload({ admission: owner })).toBeNull();
});

it('strips a cached memory tree when delivery is killed during upload', async () => {
  const bundle = {
    digest: 'old',
    payload: {
      version: 1 as const,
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
          entries: [
            { path: 'user/MEMORY.md', sha256: 'a'.repeat(64), size: 6 },
          ],
        },
      ],
      memory: {
        schemaVersion: 1 as const,
        renderedAt: new Date(0).toISOString(),
        renderedBlock: 'PRIVATE',
        scopes: [
          {
            scopeId: userScope.externalId,
            kind: 'user' as const,
            projectId: null,
            revision: 1,
            cursor: 'cursor',
          },
        ],
        files: [],
      },
    },
  };
  let delivery = true;
  flagRead.mockImplementation(
    async (key) =>
      key !== SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemoryDelivery.key ||
      delivery,
  );
  const upload = jest.fn(async () => {
    delivery = false;
  });
  const attached = await attachMemoryToCapabilityBundle({
    admission: owner,
    accountId: 'synthetic',
    bundle,
    memory: {
      payload: bundle.payload.memory,
      contents: new Map([
        ['a'.repeat(64), new Uint8Array(Buffer.from('PRIVATE'))],
      ]),
    },
    facade: { uploadCapabilityBlob: upload },
  });
  expect(upload).toHaveBeenCalledTimes(1);
  expect(attached.payload.memory).toBeUndefined();
  expect(attached.payload.fileTrees).toBeUndefined();
});

it('withholds operation availability while each rollout switch is off', async () => {
  // History has a standing refusal instead (earlier cloud chat retrieval).
  for (const [name, operation] of Object.entries({ ...reads, ...writes })) {
    flagRead.mockImplementation(
      async (key) =>
        key !==
        (name === 'core.memory.entry.append'
          ? SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemoryWrites.key
          : SERVER_ONLY_FEATURE_FLAGS.cloudAgentMemory.key),
    );
    expect(await operation.available?.(agentSession)).toBe(false);
  }
});

it('withdraws the old delivery even when only the project scope loses admission', async () => {
  const admission = {
    ...owner,
    project: { kind: 'tracked' as const, projectId: 'project' },
  };
  const initial = await resolveCloudMemoryGate('delivery', admission);
  expect(initial).toEqual(allowed(userScope, projectScope));
  const delivered = ['user', 'project'];
  const order: string[] = [];
  modeRead.mockResolvedValue('device_only');
  const current = await reconcileCloudMemoryDelivery({
    admission,
    fenceGeneration: async () => {
      order.push('fence');
    },
    withdrawMemory: async () => {
      order.push('withdraw');
      delivered.length = 0;
    },
  });
  expect(current).toEqual(allowed(userScope));
  expect(order).toEqual(['fence', 'withdraw']);
  expect(delivered).toEqual([]);
});

import {
  recordCloudMemoryTurn,
  recordCloudMemoryIsolation,
  resolveTrustedCloudMemoryAdmission,
} from '@/lib/memory-sync/cloud-trusted-admission';
function factChat(executionKind = 'COWORK') {
  return {
    id: 1,
    externalId: 'chat-1',
    workspaceId: 1,
    cloudWorktreeId: executionKind === 'REPOSITORY' ? 2 : null,
    coreAgentSessionId: 'trusted-session',
    coreProvisioningTracked: true,
    memoryUsedAt: null,
    memoryIsolationInvalidated: false,
    memoryIsolationSessionId: 'trusted-session',
    memoryIsolationSandboxId: 'sandbox',
    memoryIsolationProviderSessionId: 'synthetic-birth-generation',
    boundCoreSandboxId: executionKind === 'REPOSITORY' ? 'sandbox' : null,
    spawnedByChatExternalId: null,
    agentSpawnDepth: 0,
    delegationClaimedAt: null,
    delegationParentCoreSessionId: null,
    continuedFromCoreSessionId: null,
    sharedContainer: null,
    cloudWorktree:
      executionKind === 'REPOSITORY'
        ? {
            coreSandboxId: 'sandbox',
            state: 'READY',
            sandboxRecoveryNeededAt: null,
          }
        : null,
    workspace: {
      executionKind,
      coreSandboxId: 'sandbox',
      ownerOrganizationId: null,
      memoryProjectBinding: { kind: 'none' },
      account: {
        userId: 7,
        coreContextAccountId: 'account',
        user: { isAnonymous: false, status: 'ACTIVE' },
      },
    },
  };
}
const acceptedRecord = {
  cloudChatId: 1,
  coreSessionId: 'trusted-session',
  clientRequestId: 'accepted',
  actorUserId: 7,
  coreTurnId: 'turn',
  coreTurnRevision: 1,
  coreMessageId: 'prompt',
  coreAcceptedStateVersion: BigInt(10),
};
const acceptedKey = reservationKey({
  cloudChatId: 1,
  coreSessionId: 'trusted-session',
  clientRequestId: 'accepted',
});
// Synthetic original pin. Production Core has no birth receipt.
const readySandbox = {
  externalId: 'sandbox',
  status: 'READY',
  providerSessionId: 'synthetic-birth-generation',
};

const activeConversation = {
  protocolVersion: 2,
  sessionId: 'trusted-session',
  turns: [
    {
      turnId: 'turn',
      revision: 1,
      clientRequestId: 'accepted',
      status: 'RUNNING',
      userMessageId: 'prompt',
    },
  ],
  messages: [
    {
      id: 'prompt',
      role: 'USER',
      turnId: 'turn',
      clientRequestId: 'accepted',
    },
  ],
};

const birthFixture = {
  seed() {
    reservations.clear();
    reservations.set(acceptedKey, { ...acceptedRecord });
    factChatRead.mockResolvedValue(factChat());
    factSiblings.mockResolvedValue(1);
    factSandbox.mockResolvedValue(readySandbox);
    factConversation.mockResolvedValue(activeConversation);
    factSession.mockResolvedValue({
      id: 'trusted-session',
      protocolVersion: 2,
      activeTurnId: 'conversation-turn:turn:generation:1',
    });
    factMessages.mockResolvedValue([]);
    factWrites.mockResolvedValue({ count: 1 });
  },
};

describe('cloud memory contracts and accepted-turn provenance', () => {
  it.each(['COWORK', 'REPOSITORY'])(
    'derives %s owner/root facts from synthetic birth proof without exposing content',
    async (kind) => {
      factChatRead.mockResolvedValue(factChat(kind));
      const writes = jest.spyOn(delegate, 'createMany');
      const facts = await resolveTrustedCloudMemoryAdmission('chat-1');
      expect(writes).not.toHaveBeenCalled();
      writes.mockRestore();
      expect(facts.fence).toMatchObject({
        coreTurnId: 'turn',
        coreTurnRevision: 1,
        coreSourceKey: 'conversation-turn:turn:generation:1',
        coreMessageId: 'prompt',
        clientRequestId: 'accepted',
      });
      expect(facts).toMatchObject({
        ownerUserId: 7,
        actorUserId: 7,
        audience: 'owner-only',
        execution: 'root',
        project: { kind: 'none' },
        isolatedForCurrentOwner: true,
        engine: 'unknown',
      });
      expect((await resolveCloudMemoryScope(facts)).kind).toBe('allowed');
      expect(notesRead).not.toHaveBeenCalled();
      expect(documentsRead).not.toHaveBeenCalled();
      expect(exposureWrite).not.toHaveBeenCalled();
    },
  );
  it.each(['COWORK', 'REPOSITORY'])(
    'refuses %s isolation without a stored birth generation',
    async (kind) => {
      factChatRead.mockResolvedValue({
        ...factChat(kind),
        memoryIsolationProviderSessionId: null,
      });
      const facts = await resolveTrustedCloudMemoryAdmission('chat-1');
      expect(facts.isolatedForCurrentOwner).toBe(false);
      expect(facts.fence).toBeUndefined();
      expect(factSandbox).not.toHaveBeenCalled();
      expect(factConversation).not.toHaveBeenCalled();
      expect((await resolveCloudMemoryScope(facts)).kind).toBe('none');
      expect(exposureWrite).not.toHaveBeenCalled();
    },
  );
  it.each<[string, (row: ReturnType<typeof factChat>) => void]>([
    [
      'collaborator',
      () =>
        reservations.set(acceptedKey, { ...acceptedRecord, actorUserId: 8 }),
    ],
    ['unknown', () => reservations.clear()],
    [
      'changed acknowledged prompt revision',
      () =>
        factConversation.mockResolvedValue({
          ...activeConversation,
          turns: [{ ...activeConversation.turns[0], revision: 2 }],
          messages: [
            { ...activeConversation.messages[0], content: 'agent replacement' },
          ],
        }),
    ],
    [
      'missing current prompt revision',
      () =>
        factConversation.mockResolvedValue({
          ...activeConversation,
          turns: [{ ...activeConversation.turns[0], revision: undefined }],
        }),
    ],

    ...['turn', 'conversation-turn:turn:generation:unknown'].map(
      (activeTurnId): [string, () => void] => [
        `invalid current source ${activeTurnId}`,
        () =>
          factSession.mockResolvedValue({
            id: 'trusted-session',
            protocolVersion: 2,
            activeTurnId,
          }),
      ],
    ),
    [
      'wrong turn',
      () =>
        reservations.set(acceptedKey, {
          ...acceptedRecord,
          coreTurnId: 'other-turn',
        }),
    ],
    [
      'wrong message',
      () =>
        reservations.set(acceptedKey, {
          ...acceptedRecord,
          coreMessageId: 'other-prompt',
        }),
    ],
    [
      'wrong request',
      () =>
        reservations.set(acceptedKey, {
          ...acceptedRecord,
          clientRequestId: 'other-key',
        }),
    ],
    [
      'wrong session',
      () =>
        reservations.set(acceptedKey, {
          ...acceptedRecord,
          coreSessionId: 'other-session',
        }),
    ],
    [
      'foreign conversation snapshot',
      () =>
        factConversation.mockResolvedValue({
          ...activeConversation,
          sessionId: 'another-session',
        }),
    ],
    [
      'running turn without its accepted prompt',
      () =>
        factConversation.mockResolvedValue({
          ...activeConversation,
          messages: [
            { ...activeConversation.messages[0], clientRequestId: 'other-key' },
          ],
        }),
    ],
    ['guest', (row) => (row.workspace.account.user.isAnonymous = true)],
    ['shared', (row) => Object.assign(row, { sharedContainer: {} })],
    ['delegate', (row) => (row.agentSpawnDepth = 1)],
    [
      'legacy binding',
      (row) => Object.assign(row.workspace, { memoryProjectBinding: null }),
    ],
    ['sibling', () => factSiblings.mockResolvedValue(2)],
    ['invalidated', (row) => (row.memoryIsolationInvalidated = true)],
    [
      'restored provider',
      () =>
        factSandbox.mockResolvedValue({
          ...readySandbox,
          providerSessionId: 'restored',
        }),
    ],
  ])('refuses %s facts at the canonical policy', async (_name, change) => {
    const row = factChat();
    change(row);
    factChatRead.mockResolvedValue(row);
    const facts = await resolveTrustedCloudMemoryAdmission('chat-1');
    expect((await resolveCloudMemoryScope(facts)).kind).toBe('none');
    expect(exposureWrite).not.toHaveBeenCalled();
  });
  it('leaves v1 turns unverified without a canonical acknowledgement', async () => {
    factSession.mockResolvedValue({
      id: 'trusted-session',
      protocolVersion: 1,
      activeTurnId: 'turn',
    });
    reservations.clear();
    const facts = await resolveTrustedCloudMemoryAdmission('chat-1');
    expect((await resolveCloudMemoryScope(facts)).kind).toBe('none');
    expect(factConversation).not.toHaveBeenCalled();
    expect(factMessages).not.toHaveBeenCalled();
  });
  it('denies a generation change while resolving Core facts', async () => {
    factSession
      .mockResolvedValueOnce({
        id: 'trusted-session',
        protocolVersion: 2,
        activeTurnId: 'conversation-turn:turn:generation:1',
      })
      .mockResolvedValue({
        id: 'trusted-session',
        protocolVersion: 2,
        activeTurnId: 'conversation-turn:turn:generation:2',
      });
    const facts = await resolveTrustedCloudMemoryAdmission('chat-1');
    expect(facts.fence).toBeUndefined();
    expect((await resolveCloudMemoryScope(facts)).kind).toBe('none');
  });
  it('records the exact canonical IDs in a v2 acknowledgement, without requiring a run generation', async () => {
    reservations.clear();
    const target = {
      chatId: 'chat-1',
      userId: 7,
      coreAgentSessionId: 'trusted-session',
    };
    const request = { clientRequestId: 'retry', agentSent: false };
    const receipt = {
      replayed: false,
      sessionId: 'trusted-session',
      acceptedStateVersion: '5',
      turn: {
        turnId: 'turn',
        revision: 1,
        userMessageId: 'message',
        clientRequestId: 'retry',
      },
      message: {
        id: 'message',
        role: 'USER',
        turnId: 'turn',
        clientRequestId: 'retry',
      },
    };
    // The adapter receives the full authenticated actor in production.
    const record = (replayed: boolean, coreTurnId = 'turn') =>
      recordCloudMemoryTurn(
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
        { ...target, userId: agentSession.user.id },
        request,
        {
          ...receipt,
          replayed,
          turn: { ...receipt.turn, turnId: coreTurnId },
          message: { ...receipt.message, turnId: coreTurnId },
        },
      );
    factChatRead.mockResolvedValue({ id: 1 });
    historyMetadata.mockResolvedValue({ id: 1 });
    await record(true);
    expect(reservations.size).toBe(0);
    await record(false);
    await record(false);
    await record(false, 'other-turn');
    expect([...reservations.values()]).toEqual([
      {
        cloudChatId: 1,
        coreSessionId: 'trusted-session',
        clientRequestId: 'retry',
        actorUserId: agentSession.user.id,
        coreTurnId: 'turn',
        coreTurnRevision: 1,
        coreMessageId: 'message',
        coreAcceptedStateVersion: BigInt(5),
      },
    ]);
  });
  it.each([undefined, 0, -1, 1.5])(
    'leaves a receipt with revision %s unverified',
    async (revision) => {
      reservations.clear();
      await recordCloudMemoryTurn(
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
        { clientRequestId: 'request', agentSent: false },
        {
          replayed: false,
          sessionId: 'trusted-session',
          acceptedStateVersion: '5',
          turn: {
            turnId: 'turn',
            userMessageId: 'message',
            clientRequestId: 'request',
            revision,
          },
          message: {
            id: 'message',
            role: 'USER',
            turnId: 'turn',
            clientRequestId: 'request',
          },
        },
      );
      expect(reservations.size).toBe(0);
    },
  );
  it('does not infer a turn ID for a current v1 acknowledgement', async () => {
    reservations.clear();
    await recordCloudMemoryTurn(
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
      { clientRequestId: 'v1-request', agentSent: false },
      {
        replayed: false,
        message: { id: 'message', role: 'USER', clientRequestId: 'v1-request' },
      },
    );
    expect(reservations.size).toBe(0);
  });
  // R2 finding 1: Core can accept A then B while their receipts are written
  // B then A. Core's acceptedStateVersion, not the write order, decides which
  // persisted owner send is the latest.
  describe('accepted-version ordering of owner receipts', () => {
    type SendIdentity = {
      clientRequestId: string;
      coreTurnId: string;
      coreMessageId: string;
    };
    const sendA: SendIdentity = {
      clientRequestId: 'earlier',
      coreTurnId: 'turn-a',
      coreMessageId: 'prompt-a',
    };
    const sendB: SendIdentity = {
      clientRequestId: 'later',
      coreTurnId: 'turn-b',
      coreMessageId: 'prompt-b',
    };
    const recordOwnerSend = (
      send: SendIdentity,
      acceptedStateVersion: string | undefined,
    ) =>
      recordCloudMemoryTurn(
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
        { clientRequestId: send.clientRequestId, agentSent: false },
        {
          replayed: false,
          sessionId: 'trusted-session',
          acceptedStateVersion,
          turn: {
            turnId: send.coreTurnId,
            revision: 1,
            userMessageId: send.coreMessageId,
            clientRequestId: send.clientRequestId,
          },
          message: {
            id: send.coreMessageId,
            role: 'USER',
            turnId: send.coreTurnId,
            clientRequestId: send.clientRequestId,
          },
        },
      );
    const coreRuns = (send: SendIdentity) => {
      factConversation.mockResolvedValue({
        protocolVersion: 2,
        sessionId: 'trusted-session',
        turns: [
          {
            turnId: send.coreTurnId,
            revision: 1,
            clientRequestId: send.clientRequestId,
            status: 'RUNNING',
            userMessageId: send.coreMessageId,
          },
        ],
        messages: [
          {
            id: send.coreMessageId,
            role: 'USER',
            turnId: send.coreTurnId,
            clientRequestId: send.clientRequestId,
          },
        ],
      });
      factSession.mockResolvedValue({
        id: 'trusted-session',
        protocolVersion: 2,
        activeTurnId: `conversation-turn:${send.coreTurnId}:generation:1`,
      });
    };
    // Pairs that Number or text order gets wrong: '10' sorts before '9' as
    // text, and Number rounds both values of the larger pairs to one value.
    const versionPairs = [
      ['9', '10'],
      ['9007199254740992', '9007199254740993'],
      ['9223372036854775806', '9223372036854775807'],
    ] as const;
    beforeEach(() => reservations.clear());

    it.each(versionPairs)(
      'admits running B (%s < %s) although A was accepted first and written later',
      async (versionA, versionB) => {
        await recordOwnerSend(sendB, versionB);
        await recordOwnerSend(sendA, versionA);
        expect(reservations.size).toBe(2);
        coreRuns(sendB);
        const facts = await resolveTrustedCloudMemoryAdmission('chat-1');
        expect(facts.fence).toMatchObject({
          clientRequestId: 'later',
          coreTurnId: 'turn-b',
          coreMessageId: 'prompt-b',
        });
        expect((await resolveCloudMemoryScope(facts)).kind).toBe('allowed');
      },
    );

    it.each(versionPairs)(
      'refuses running A (%s < %s) once the later-accepted B receipt is persisted, though A was written later',
      async (versionA, versionB) => {
        await recordOwnerSend(sendB, versionB);
        await recordOwnerSend(sendA, versionA);
        coreRuns(sendA);
        await expect(
          resolveTrustedCloudMemoryAdmission('chat-1'),
        ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
        expect(exposureWrite).not.toHaveBeenCalled();
      },
    );

    it.each([
      undefined,
      '',
      '0',
      '00',
      '010',
      '-1',
      '1.5',
      '1e3',
      ' 1',
      '9223372036854775808',
      '900719925474099312345',
    ])(
      'leaves a receipt with accepted version %p unverified',
      async (version) => {
        await recordOwnerSend(sendA, version);
        expect(reservations.size).toBe(0);
      },
    );

    it('refuses a session holding a receipt written before accepted versions, without inventing one', async () => {
      reservations.set(
        reservationKey({
          cloudChatId: 1,
          coreSessionId: 'trusted-session',
          clientRequestId: sendA.clientRequestId,
        }),
        {
          ...acceptedRecord,
          ...sendA,
          coreAcceptedStateVersion: null,
        },
      );
      await recordOwnerSend(sendB, '9223372036854775807');
      coreRuns(sendB);
      await expect(
        resolveTrustedCloudMemoryAdmission('chat-1'),
      ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
      expect(
        [...reservations.values()].find(
          (row) => row.clientRequestId === sendA.clientRequestId,
        )?.coreAcceptedStateVersion,
      ).toBeNull();
    });

    it('leaves a running turn whose only receipt has no accepted version unqualified', async () => {
      reservations.set(acceptedKey, {
        ...acceptedRecord,
        coreAcceptedStateVersion: null,
      });
      const facts = await resolveTrustedCloudMemoryAdmission('chat-1');
      expect(facts.actorUserId).toBeNull();
      expect((await resolveCloudMemoryScope(facts)).kind).toBe('none');
    });
  });
  it('rechecks verified authorship while holding the admission locks', async () => {
    factSandbox.mockImplementation(async () => {
      reservations.set(acceptedKey, {
        ...acceptedRecord,
        coreTurnId: 'other-turn',
      });
      return readySandbox;
    });
    await expect(
      resolveTrustedCloudMemoryAdmission('chat-1'),
    ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
  });
  it('rechecks stored isolation after an asynchronous Core lookup', async () => {
    factSandbox.mockImplementation(async () => {
      factChatRead.mockResolvedValue({
        ...factChat(),
        memoryIsolationInvalidated: true,
      });
      return readySandbox;
    });
    await expect(
      resolveTrustedCloudMemoryAdmission('chat-1'),
    ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
  });
  it('records a logical binding only and cannot rebind during a delayed rollout lookup', async () => {
    for (const invalidated of [false, true]) {
      const row = {
        ...factChat(),
        memoryIsolationSessionId: null,
        memoryIsolationSandboxId: null,
        memoryIsolationProviderSessionId: null,
      };
      factChatRead.mockImplementation(async () => row);
      factWrites.mockImplementation(async ({ where, data }) => {
        if (row.memoryIsolationInvalidated !== where.memoryIsolationInvalidated)
          return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      });
      flagRead.mockImplementation(async () => {
        row.memoryIsolationInvalidated = invalidated;
        return true;
      });
      await recordCloudMemoryIsolation('chat-1', 'trusted-session', 7);
      expect(row.memoryIsolationSessionId).toBe(
        invalidated ? null : 'trusted-session',
      );
      expect(row.memoryIsolationProviderSessionId).toBeNull();
      const facts = await resolveTrustedCloudMemoryAdmission('chat-1');
      expect(facts.isolatedForCurrentOwner).toBe(false);
      expect(facts.fence).toBeUndefined();
    }
  });
  it('keeps Save unqualified when trusted reads are enabled', async () => {
    accessRead.mockResolvedValue({ ok: false });
    const baseline = readContext.cloudReadAdmission;
    admissionRead.mockImplementation(baseline);
    trustedRead.mockImplementation(readContext.trustedCloudReadAdmission);
    const host = { ...webHost(loadConformanceWorld()), scope: callerScope };
    expect(await webMemoryReadsAvailable(host)).toBe(true);
    expect(await baseline(agentSession, callerScope)).toMatchObject({
      actorUserId: null,
      audience: 'unknown',
      execution: 'unmanaged',
      project: { kind: 'unresolved' },
      isolatedForCurrentOwner: false,
    });
    expect(
      await writes['core.memory.entry.append'].available?.(agentSession),
    ).toBe(false);
    expect(await webMemoryWritesAvailable(host)).toBe(false);
    expect(await outcome(appendSave())).toMatchObject({ ok: false });
    trustedRead.mockImplementation(baseline);
    for (const attempt of [
      () => searchRead(),
      () => entryRead('missing'),
      () => appendSave(),
      () => scan(),
      () => readMatch('12345678-1234-4234-8234-123456789099'),
    ])
      expect(await outcome<unknown>(attempt())).toMatchObject({ ok: false });
    expect(notesRead).not.toHaveBeenCalled();
    expect(documentsRead).not.toHaveBeenCalled();
    expect(historyPage).not.toHaveBeenCalled();
    expect(exposureWrite).not.toHaveBeenCalled();
  });
});
