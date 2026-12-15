// CAN-6291: the web core registers every core.managedDelegation operation
// behind the cloud managed delegation flag and reports them unavailable while
// it is off. They stay out of the composed core registries, so the daemon
// serves none of them. CAN-6301: with the flag on they are served from the
// cloud delegation service for the chat's owner; spawn and steering requests
// only for the chat's own agent, from its binding.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
const mockChatOwners = new Map<string, number>();
jest.mock('@/lib/web-core/chat', () => ({
  WEB_CORE_CHAT_HANDLERS: {},
  chatInScope: (
    session: { user: { id: number } },
    _scope: unknown,
    chatId: string,
  ) => {
    const owner = mockChatOwners.get(chatId);
    if (owner === undefined)
      return Promise.reject(
        Object.assign(new Error('not found'), { notFound: true }),
      );
    return Promise.resolve({
      chat: { chatId, accountId: 'acct-1', coreAgentSessionId: 'sess-1' },
      actor: {
        userId: session.user.id,
        isOwner: owner === session.user.id,
        capabilities: ['VIEW', 'PROMPT'],
      },
    });
  },
}));
jest.mock('@/lib/web-core/idempotency', () => ({
  withIdempotency: (
    _session: unknown,
    _operation: unknown,
    _key: string,
    _params: unknown,
    run: () => Promise<unknown>,
  ) => run(),
}));
const SERVICE_FUNCTIONS = [
  'spawnManagedDelegation',
  'getManagedDelegation',
  'listManagedDelegations',
  'listManagedDelegationModels',
  'readManagedDelegationOutput',
  'messageManagedDelegation',
  'stopManagedDelegation',
  'stopAllManagedDelegationsUnderFence',
  'requestManagedDelegationSteering',
  'delegatedChildSession',
] as const;
jest.mock('@/lib/cloud/cloud-managed-delegation', () =>
  Object.fromEntries(
    [
      'spawnManagedDelegation',
      'getManagedDelegation',
      'listManagedDelegations',
      'listManagedDelegationModels',
      'readManagedDelegationOutput',
      'messageManagedDelegation',
      'stopManagedDelegation',
      'stopAllManagedDelegationsUnderFence',
      'requestManagedDelegationSteering',
      'delegatedChildSession',
    ].map((name) => [name, jest.fn()]),
  ),
);
jest.mock('@/lib/feature-flags/cloud-pipelines', () => ({
  isCloudPipelinesEnabledFor: () => Promise.resolve(false),
}));
const mockEnabledUsers = new Set<number>();
jest.mock('@/lib/feature-flags/cloud-managed-delegation', () => ({
  isCloudManagedDelegationEnabledFor: (user: { id: number }) =>
    Promise.resolve(mockEnabledUsers.has(user.id)),
}));

import {
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { WEB_CORE_MANAGED_DELEGATION_OPERATIONS } from '../managed-delegation-operations';
import { outcome, webCoreTestSession } from './outcome';

const mockService = jest.requireMock<
  Record<(typeof SERVICE_FUNCTIONS)[number], jest.Mock>
>('@/lib/cloud/cloud-managed-delegation');

const CHAT = {
  scope: { workspaceId: 'ws-1', worktreeId: 'task-1' },
  chatId: 'chat-1',
};
const KEYED = { _meta: { idempotencyKey: 'k-1' } };
const PARAMS: Record<string, unknown> = {
  'core.managedDelegation.get': { ...CHAT, delegationId: 'd-1' },
  'core.managedDelegation.list': CHAT,
  'core.managedDelegation.models.list': CHAT,
  'core.managedDelegation.output.read': { ...CHAT, delegationId: 'd-1' },
  'core.managedDelegation.lifetime.get': CHAT,
  'core.managedDelegation.spawn': {
    ...CHAT,
    modelId: 'claude-opus',
    description: 'Review',
    prompt: 'Review the diff.',
    ...KEYED,
  },
  'core.managedDelegation.message': {
    ...CHAT,
    delegationId: 'd-1',
    operation: 'interrupt',
    operationId: '6f1c1f53-6c0b-4d8e-9c3a-1f0b2d3e4a5b',
    ...KEYED,
  },
  'core.managedDelegation.stop': { ...CHAT, delegationId: 'd-1', ...KEYED },
  'core.managedDelegation.stopAll': { ...CHAT, ...KEYED },
  'core.managedDelegation.steering.request': {
    message: 'Which file?',
    ...KEYED,
  },
  'core.managedDelegation.workspace.manage': {
    ...CHAT,
    delegationId: 'd-1',
    operation: 'discard',
    ...KEYED,
  },
};

beforeEach(() => {
  mockEnabledUsers.clear();
  mockChatOwners.clear();
  for (const mock of Object.values(mockService)) mock.mockReset();
});

describe('core.managedDelegation on the web core (CAN-6291)', () => {
  it('registers every catalog operation, granted to signed-in users only', async () => {
    const names = [
      ...Object.keys(CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS),
      ...Object.keys(CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS),
    ];
    expect(Object.keys(WEB_CORE_MANAGED_DELEGATION_OPERATIONS).sort()).toEqual(
      [...names].sort(),
    );
    const { WEB_CORE_HANDLERS, webCoreGrants } = await import('../manifest');
    for (const [name, operation] of Object.entries(
      WEB_CORE_MANAGED_DELEGATION_OPERATIONS,
    )) {
      expect(Object.keys(CORE_QUERY_DEFINITIONS)).not.toContain(name);
      expect(Object.keys(CORE_INSTRUCTION_DEFINITIONS)).not.toContain(name);
      expect(WEB_CORE_HANDLERS[name]).toBe(operation);
      for (const grant of operation.definition.requiredGrants) {
        expect(webCoreGrants('user:u-1').has(grant)).toBe(true);
        expect(webCoreGrants('guest:g-1').has(grant)).toBe(false);
      }
    }
  });

  it('is unavailable while the flag is off for the user', async () => {
    const { webCoreUnavailableOperations } = await import('../manifest');
    const off = await webCoreUnavailableOperations(webCoreTestSession(1));
    mockEnabledUsers.add(2);
    const on = await webCoreUnavailableOperations(webCoreTestSession(2));
    for (const name of Object.keys(WEB_CORE_MANAGED_DELEGATION_OPERATIONS)) {
      expect(off.has(name)).toBe(true);
      expect(on.has(name)).toBe(false);
    }
  });

  it('refuses a chat the caller does not own, and malformed params', async () => {
    mockEnabledUsers.add(1);
    mockChatOwners.set('chat-1', 2);
    const session = webCoreTestSession(1);
    const get =
      WEB_CORE_MANAGED_DELEGATION_OPERATIONS['core.managedDelegation.get'];
    await expect(
      outcome(
        get.handle({ session, params: PARAMS['core.managedDelegation.get'] }),
      ),
    ).resolves.toMatchObject({ ok: false, error: { kind: 'not_found' } });
    expect(mockService.getManagedDelegation).not.toHaveBeenCalled();
    await expect(
      outcome(
        WEB_CORE_MANAGED_DELEGATION_OPERATIONS[
          'core.managedDelegation.stop'
        ].handle({ session, params: { ...CHAT, ...KEYED } }),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument' },
    });
  });

  it('serves the owner and maps delegation errors onto operation codes', async () => {
    mockEnabledUsers.add(1);
    mockChatOwners.set('chat-1', 1);
    const session = webCoreTestSession(1);
    mockService.getManagedDelegation.mockResolvedValueOnce({
      ok: true,
      value: { delegationId: 'd-1', status: 'running', outputTruncated: false },
    });
    const get =
      WEB_CORE_MANAGED_DELEGATION_OPERATIONS['core.managedDelegation.get'];
    await expect(
      outcome(
        get.handle({ session, params: PARAMS['core.managedDelegation.get'] }),
      ),
    ).resolves.toMatchObject({ ok: true, result: { delegationId: 'd-1' } });
    mockService.getManagedDelegation.mockResolvedValueOnce({
      ok: false,
      error: {
        code: 'parent_unavailable',
        message: 'That delegation is not one of your descendants.',
        retryable: false,
      },
    });
    await expect(
      outcome(
        get.handle({ session, params: PARAMS['core.managedDelegation.get'] }),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'not_found',
        code: 'core.managedDelegation.parentUnavailable',
      },
    });
    mockService.stopManagedDelegation.mockResolvedValue({
      ok: true,
      value: { accepted: true },
    });
    await outcome(
      WEB_CORE_MANAGED_DELEGATION_OPERATIONS[
        'core.managedDelegation.stop'
      ].handle({
        session,
        params: PARAMS['core.managedDelegation.stop'],
      }),
    );
    // The browser stops as the user.
    expect(mockService.stopManagedDelegation).toHaveBeenLastCalledWith(
      expect.objectContaining({ user: session.user }),
      'd-1',
      'user',
    );
    // A run-generation guarded stop can't be enforced on cloud delegations,
    // so it is refused rather than stopping whatever run is current.
    mockService.stopManagedDelegation.mockClear();
    await expect(
      outcome(
        WEB_CORE_MANAGED_DELEGATION_OPERATIONS[
          'core.managedDelegation.stop'
        ].handle({
          session,
          params: {
            ...CHAT,
            delegationId: 'd-1',
            ...KEYED,
            expectedRunGeneration: 2,
          },
        }),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument' },
    });
    expect(mockService.stopManagedDelegation).not.toHaveBeenCalled();
    // Stop all runs under the chat's fence, as the user.
    mockService.stopAllManagedDelegationsUnderFence.mockResolvedValue({
      ok: true,
      value: { stopped: 2 },
    });
    await expect(
      outcome(
        WEB_CORE_MANAGED_DELEGATION_OPERATIONS[
          'core.managedDelegation.stopAll'
        ].handle({
          session,
          params: PARAMS['core.managedDelegation.stopAll'],
        }),
      ),
    ).resolves.toMatchObject({ ok: true, result: { stopped: 2 } });
    expect(
      mockService.stopAllManagedDelegationsUnderFence,
    ).toHaveBeenLastCalledWith(expect.objectContaining({ user: session.user }));
  });

  it('starts a delegate only for the chat’s own agent, from its binding', async () => {
    mockEnabledUsers.add(1);
    mockChatOwners.set('chat-1', 1);
    const spawn =
      WEB_CORE_MANAGED_DELEGATION_OPERATIONS['core.managedDelegation.spawn'];
    const browser = webCoreTestSession(1);
    await expect(
      outcome(
        spawn.handle({
          session: browser,
          params: PARAMS['core.managedDelegation.spawn'],
        }),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
    expect(mockService.spawnManagedDelegation).not.toHaveBeenCalled();
    const agent = {
      ...browser,
      auth: {
        kind: 'agent-chat' as const,
        chatId: 'chat-1',
        delegationCall: { parentTurnId: 'turn-1', callKey: 'call-1' },
      },
    };
    mockService.spawnManagedDelegation.mockResolvedValueOnce({
      ok: true,
      value: { delegationId: 'd-2', status: 'running', outputTruncated: false },
    });
    await expect(
      outcome(
        spawn.handle({
          session: agent,
          params: PARAMS['core.managedDelegation.spawn'],
        }),
      ),
    ).resolves.toMatchObject({ ok: true, result: { delegationId: 'd-2' } });
    expect(mockService.spawnManagedDelegation).toHaveBeenCalledWith(
      expect.objectContaining({ user: browser.user }),
      expect.objectContaining({
        parentTurnId: 'turn-1',
        callKey: 'call-1',
        request: expect.objectContaining({
          modelId: 'claude-opus',
          description: 'Review',
          executionMode: 'background',
        }),
      }),
    );
    // Another chat's agent can't start one for this chat.
    await expect(
      outcome(
        spawn.handle({
          session: { ...agent, auth: { ...agent.auth, chatId: 'chat-2' } },
          params: PARAMS['core.managedDelegation.spawn'],
        }),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
  });

  it('takes a steering request only from a delegate’s own agent', async () => {
    mockEnabledUsers.add(1);
    const steering =
      WEB_CORE_MANAGED_DELEGATION_OPERATIONS[
        'core.managedDelegation.steering.request'
      ];
    const browser = webCoreTestSession(1);
    await expect(
      outcome(
        steering.handle({
          session: browser,
          params: PARAMS['core.managedDelegation.steering.request'],
        }),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
    const agent = {
      ...browser,
      auth: { kind: 'agent-chat' as const, chatId: 'child-1' },
    };
    mockService.delegatedChildSession.mockResolvedValueOnce(null);
    await expect(
      outcome(
        steering.handle({
          session: agent,
          params: PARAMS['core.managedDelegation.steering.request'],
        }),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
    mockService.delegatedChildSession.mockResolvedValueOnce({
      accountId: 'acct-1',
      coreAgentSessionId: 'child-sess',
    });
    mockService.requestManagedDelegationSteering.mockResolvedValueOnce({
      ok: true,
      value: { requestId: 'req-1' },
    });
    await expect(
      outcome(
        steering.handle({
          session: agent,
          params: PARAMS['core.managedDelegation.steering.request'],
        }),
      ),
    ).resolves.toMatchObject({ ok: true, result: { requestId: 'req-1' } });
  });

  it('answers capability_unavailable for what cloud chats don’t serve yet', async () => {
    mockEnabledUsers.add(1);
    mockChatOwners.set('chat-1', 1);
    const session = webCoreTestSession(1);
    for (const name of [
      'core.managedDelegation.lifetime.get',
      'core.managedDelegation.workspace.manage',
    ] as const) {
      await expect(
        outcome(
          WEB_CORE_MANAGED_DELEGATION_OPERATIONS[name].handle({
            session,
            params: PARAMS[name],
          }),
        ),
      ).resolves.toMatchObject({
        ok: false,
        error: { kind: 'capability_unavailable' },
      });
    }
  });
});
