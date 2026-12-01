// CAN-6302: the agent-actions MCP endpoint serves a managed delegation child
// only what its Core grant allows. Drives the real request handler with the
// caller's session credential, chat row and Core faked at their boundaries.

import type { CapabilityBundleV1 } from '@canopy/protocol/capability-bundle';

interface FakeRow {
  externalId: string;
  taskChatExternalId: string | null;
  agentSpawnDepth: number;
  spawnedByChatExternalId: string | null;
  delegationClaimedAt: Date | null;
  delegationId: string | null;
  delegationParentCoreSessionId: string | null;
  workspace: { name: string };
}

const ROOT_CHAT = '11111111-1111-4111-8111-111111111111';
const CHILD_CHAT = '22222222-2222-4222-8222-222222222222';
const DELEGATION = '33333333-3333-4333-8333-333333333333';

const state: {
  row: FakeRow;
  grant: 'read_only' | 'full' | 'unreadable';
  grantSession: string;
  shared: boolean;
  turnAuthor: number;
  delegationReads: string[][];
} = {
  row: rootRow(),
  grant: 'read_only',
  grantSession: 'session-1',
  shared: false,
  turnAuthor: 7,
  delegationReads: [],
};

function rootRow(): FakeRow {
  return {
    externalId: ROOT_CHAT,
    taskChatExternalId: null,
    agentSpawnDepth: 0,
    spawnedByChatExternalId: null,
    delegationClaimedAt: null,
    delegationId: null,
    delegationParentCoreSessionId: null,
    workspace: { name: 'Project' },
  };
}

function childRow(overrides: Partial<FakeRow> = {}): FakeRow {
  return {
    externalId: CHILD_CHAT,
    taskChatExternalId: ROOT_CHAT,
    agentSpawnDepth: 1,
    spawnedByChatExternalId: ROOT_CHAT,
    delegationClaimedAt: new Date('2026-11-11T00:00:00Z'),
    delegationId: DELEGATION,
    delegationParentCoreSessionId: 'parent-session',
    workspace: { name: 'Project' },
    ...overrides,
  };
}

jest.mock('@/lib/prisma', () => ({
  prisma: {
    cloudChat: { findFirst: () => Promise.resolve(state.row) },
  },
}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/canopy-api-auth', () => ({
  getCurrentCanopyApiUser: () =>
    Promise.resolve({
      ok: true,
      user: {
        id: 7,
        apiKeyId: 1,
        apiKeySource: 'COWORK_SESSION',
        isAnonymous: false,
        sessionToken: { coreSessionId: 'session-1' },
      },
    }),
  isGuestPrincipal: () => false,
}));
jest.mock('@/lib/feature-flags/cloud-agent-actions', () => ({
  isCloudAgentActionsEnabledForApiUser: () => Promise.resolve(true),
}));
jest.mock('@/lib/cloud/cloud-work-owner', () => ({
  assertCloudWorkOwner: () => Promise.resolve(),
}));
jest.mock('@/lib/cloud/cloud-service', () => ({
  getOwnedChat: (_userId: number, chatId: string) =>
    Promise.resolve({
      workspaceId: 'W1',
      workspaceCoreSandboxId: null,
      chatId,
      coreAgentSessionId: 'session-1',
      accountId: 'account-1',
      userId: 7,
      ownerIsGuest: false,
      activeCapabilityBundleDigest: null,
      pendingCapabilityBundleDigest: null,
      capabilityBundleStateVersion: 0,
      protocolVersion: 2,
      catalogBrand: 'canopy',
      workspaceOwnerOrganization: null,
    }),
}));
jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  findCloudChatContainer: () =>
    Promise.resolve(
      state.shared ? { id: 1, organizationId: 1, createdAt: new Date() } : null,
    ),
}));
jest.mock('@/lib/cloud/cloud-chat-turn-authors', () => ({
  findCloudChatTurnAttributionActor: () => Promise.resolve(state.turnAuthor),
}));
jest.mock('@/lib/agentic-core/core-facade', () => ({
  ...jest.requireActual<object>('@/lib/agentic-core/core-facade'),
  getCoreFacade: () => ({
    getAgentDelegation: (
      accountId: string,
      parentSessionId: string,
      delegationId: string,
    ) => {
      state.delegationReads.push([accountId, parentSessionId, delegationId]);
      if (state.grant === 'unreadable') {
        return Promise.reject(new Error('Core unavailable'));
      }
      return Promise.resolve({
        agentSessionId: state.grantSession,
        writeGrant: state.grant,
        nestedAllowed: false,
      });
    },
    getAgentSession: () => Promise.resolve({ activeTurnId: 'turn-1' }),
    getAgentConversation: () =>
      Promise.resolve({
        turns: [{ status: 'RUNNING', clientRequestId: 'request-1' }],
      }),
  }),
}));

import { delegatedChildCapabilityBundle } from '../bundle-server';
import { handleAgentActionMcpRequest } from '../mcp-endpoint';

let rpcIds = 0;

async function rpc(method: string, params?: unknown): Promise<unknown> {
  rpcIds += 1;
  const response = await handleAgentActionMcpRequest(
    new Request('https://canopy.test/api/v1/agent-actions/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: rpcIds,
        method,
        ...(params === undefined ? {} : { params }),
      }),
    }),
  );
  return { status: response.status, body: await response.json() };
}

interface ListedTool {
  name: string;
  inputSchema: {
    properties?: { action?: { properties?: { type?: { enum?: string[] } } } };
  };
}

async function listTools(): Promise<{
  names: string[];
  actionTypes: string[];
}> {
  const reply = (await rpc('tools/list')) as {
    body: { result: { tools: ListedTool[] } };
  };
  const tools = reply.body.result.tools;
  const dispatch = tools.find((tool) => tool.name === 'DispatchAction');
  return {
    names: tools.map((tool) => tool.name),
    actionTypes:
      dispatch?.inputSchema.properties?.action?.properties?.type?.enum ?? [],
  };
}

async function dispatch(type: string, fields: object = {}): Promise<unknown> {
  const reply = (await rpc('tools/call', {
    name: 'DispatchAction',
    arguments: { action: { type, ...fields } },
  })) as { body: { result: { content: { text: string }[] } } };
  const text = reply.body.result.content[0]?.text ?? '';
  return JSON.parse(text);
}

beforeEach(() => {
  state.row = rootRow();
  state.grant = 'read_only';
  state.grantSession = 'session-1';
  state.shared = false;
  state.turnAuthor = 7;
  state.delegationReads = [];
});

describe('agent actions for a delegated child', () => {
  it('gives a root chat the full surface and a read-only child only reads', async () => {
    const root = await listTools();
    expect(root.names).toEqual(
      expect.arrayContaining([
        'StartForkedAgent',
        'SetupWatchers',
        'DeleteWatchers',
      ]),
    );
    expect(root.actionTypes).toEqual(
      expect.arrayContaining([
        'projects.create_task',
        'projects.create_task_chat',
        'pull_request.create',
        'projects.send_message',
        'chat.archive',
        'pipeline.run',
      ]),
    );

    state.row = childRow();
    const child = await listTools();
    expect(state.delegationReads).toEqual([
      ['account-1', 'parent-session', DELEGATION],
    ]);
    expect(child.names).not.toContain('StartForkedAgent');
    expect(child.names).not.toContain('SetupWatchers');
    expect(child.names).not.toContain('DeleteWatchers');
    expect(child.names).toEqual(
      expect.arrayContaining(['SearchActions', 'DispatchAction']),
    );
    expect(child.actionTypes).toEqual(
      expect.arrayContaining([
        'projects.list',
        'projects.list_tasks',
        'projects.list_task_chats',
      ]),
    );
    for (const refused of [
      'chat.create',
      'chat.send_message',
      'pull_request.create',
      'projects.send_message',
      'projects.create_task',
      'projects.create_task_chat',
      'chat.interrupt',
      'chat.cancel',
      'chat.archive',
      'pipeline.run',
      'pipeline.execution_cancel',
    ]) {
      expect(child.actionTypes).not.toContain(refused);
    }
  });

  it('refuses a child outside-tree and write actions with policy_blocked, even in a shared container', async () => {
    state.row = childRow();
    state.shared = true;
    // A recipient's turn in the owner's chat would be refused outright; a
    // child is never an owner-prompted caller, and gets its own refusal.
    state.turnAuthor = 99;
    for (const [type, fields] of [
      ['chat.create', { message: 'Hello' }],
      ['chat.send_message', { chatId: ROOT_CHAT, message: 'Hello' }],
      ['pull_request.create', {}],
      ['projects.send_message', { message: 'Hello' }],
      ['chat.interrupt', { chatId: ROOT_CHAT }],
      ['pipeline.run', {}],
    ] as const) {
      expect(await dispatch(type, fields)).toMatchObject({
        ok: false,
        error: { code: 'policy_blocked', retryable: false },
      });
    }
    const forked = (await rpc('tools/call', {
      name: 'StartForkedAgent',
      arguments: { followUpInstruction: 'Continue.' },
    })) as { body: { error?: { message: string } } };
    expect(forked.body.error?.message).toMatch(/Unknown tool/);
  });

  it('keeps a recipient of a shared chat from acting, so it cannot start children', async () => {
    state.shared = true;
    state.turnAuthor = 99;
    expect(await dispatch('chat.create', { message: 'Hello' })).toMatchObject({
      ok: false,
      error: { code: 'authorization_conflict' },
    });
    const forked = (await rpc('tools/call', {
      name: 'StartForkedAgent',
      arguments: { followUpInstruction: 'Continue.' },
    })) as { body: { result: { content: { text: string }[] } } };
    expect(
      JSON.parse(forked.body.result.content[0]?.text ?? '{}'),
    ).toMatchObject({ error: { code: 'authorization_conflict' } });
  });

  it('gives a full-write child its writes and nothing outside the tree', async () => {
    state.row = childRow();
    state.grant = 'full';
    const child = await listTools();
    expect(child.actionTypes).toContain('pull_request.create');
    expect(child.names).toContain('DeleteWatchers');
    expect(child.names).not.toContain('StartForkedAgent');
    expect(child.names).not.toContain('SetupWatchers');
    expect(child.actionTypes).not.toContain('chat.create');
    expect(child.actionTypes).not.toContain('projects.send_message');
    expect(await dispatch('chat.create', { message: 'Hi' })).toMatchObject({
      error: { code: 'policy_blocked' },
    });
  });

  it('falls back to the read-only surface when the grant cannot be proven', async () => {
    for (const setup of [
      (): void => {
        state.grant = 'unreadable';
      },
      (): void => {
        state.grantSession = 'another-session';
      },
      (): void => {
        state.row = childRow({ delegationParentCoreSessionId: null });
      },
    ]) {
      state.row = childRow();
      state.grant = 'full';
      state.grantSession = 'session-1';
      setup();
      const child = await listTools();
      expect(child.actionTypes).not.toContain('pull_request.create');
      expect(child.names).not.toContain('DeleteWatchers');
      expect(child.actionTypes).toContain('projects.list');
    }
  });

  it('refuses a claimed child row that cannot name its delegation', async () => {
    state.row = childRow({ delegationId: null });
    const reply = (await rpc('tools/list')) as { status: number };
    expect(reply.status).toBe(404);
  });
});

describe("a delegated child's capability bundle", () => {
  const bundle: CapabilityBundleV1 = {
    version: 1,
    instructions: ['Workspace instructions'],
    skills: [],
    mcpServers: [
      { name: 'canopy', url: 'https://canopy.test/api/v1/agent-actions/mcp' },
      { name: 'github', url: 'https://mcp.test/github' },
      { name: 'linear', url: 'https://mcp.test/linear' },
    ],
    provenance: {
      collectionIds: [],
      skillRefs: [],
      pluginRefs: [],
      mcpServerRefs: [],
      resolved: [],
    },
    warnings: [],
  };

  it('keeps only the restricted agent-actions server for a read-only child', () => {
    const result = delegatedChildCapabilityBundle(bundle, {
      writeGrant: 'read_only',
      toolNamespace: 'canopy',
      assignedMcpServerNames: [],
    });
    expect(result).toEqual({
      ok: true,
      value: {
        ...bundle,
        mcpServers: [
          {
            name: 'canopy',
            url: 'https://canopy.test/api/v1/agent-actions/mcp',
          },
        ],
      },
    });
  });

  it('refuses assigning a read-only child another MCP server', () => {
    expect(
      delegatedChildCapabilityBundle(bundle, {
        writeGrant: 'read_only',
        toolNamespace: 'canopy',
        assignedMcpServerNames: ['github'],
      }),
    ).toMatchObject({
      ok: false,
      error: { code: 'capability_unavailable', retryable: false },
    });
  });

  it('keeps every server for a full-write child', () => {
    expect(
      delegatedChildCapabilityBundle(bundle, {
        writeGrant: 'full',
        toolNamespace: 'canopy',
        assignedMcpServerNames: ['github'],
      }),
    ).toEqual({ ok: true, value: bundle });
  });
});
