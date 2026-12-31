jest.mock('@/lib/prisma', () => ({ prisma: {} }));
let mockOwner: number | undefined;
let mockEnabledUser: number | undefined;
jest.mock('@/lib/web-core/chat', () => ({
  WEB_CORE_CHAT_HANDLERS: {},
  chatInScope: async (
    { user }: { user: { id: number } },
    scope: unknown,
    chatId: string,
    capability: string,
  ) => ({
    chat: { scope, chatId, capability },
    actor: { isOwner: mockOwner === user.id },
  }),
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
jest.mock('@/lib/cloud/cloud-managed-delegation');
jest.mock('@/lib/feature-flags/cloud-pipelines', () => ({
  isCloudPipelinesEnabledFor: async () => false,
}));
jest.mock('@/lib/feature-flags/cloud-managed-delegation', () => ({
  isCloudManagedDelegationEnabledFor: async (user: { id: number }) => {
    if (user.id === 3) throw new Error('Flags are down.');
    return user.id === mockEnabledUser;
  },
}));

import {
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  WEB_CORE_HANDLERS,
  webCoreGrants,
  webCoreUnavailableOperations,
} from '../manifest';
import { WEB_CORE_MANAGED_DELEGATION_OPERATIONS } from '../managed-delegation-operations';
import { outcome, webCoreTestSession } from './outcome';

const service = jest.requireMock<Record<string, jest.Mock>>(
  '@/lib/cloud/cloud-managed-delegation',
);
const NAMES = Object.keys({
  ...CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
  ...CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
});

const scope = { workspaceId: 'ws-1', worktreeId: 'task-1' };
const CHAT = { scope, chatId: 'chat-1' };
const KEYED = { _meta: { idempotencyKey: 'k-1' } };
const CHILD = { ...CHAT, delegationId: 'd-1' };
const OPERATION_ID = '6f1c1f53-6c0b-4d8e-9c3a-1f0b2d3e4a5b';
const TASK = {
  modelId: 'claude-opus',
  description: 'Review',
  prompt: 'Review the diff.',
};
const browser = webCoreTestSession(1);
const agent = (chatId = 'chat-1') => ({
  ...browser,
  auth: {
    kind: 'agent-chat' as const,
    chatId,
    delegationCall: { parentTurnId: 'turn-1', callKey: 'call-1' },
  },
});
const PARENT = {
  user: browser.user,
  chat: { scope, chatId: 'chat-1', capability: 'PROMPT' },
};

const call = (
  name: string,
  params: object,
  session: typeof browser | ReturnType<typeof agent> = browser,
) => {
  const operation = WEB_CORE_HANDLERS[`core.managedDelegation.${name}`];
  if (operation === undefined) throw new Error(`No ${name}.`);
  return outcome(operation.handle({ session, params }));
};
const refusal = (kind: string) => ({ ok: false, error: { kind } });
const reached = () =>
  Object.values(service).flatMap((mock) =>
    jest.isMockFunction(mock) ? mock.mock.calls : [],
  );

beforeEach(() => {
  jest.resetAllMocks();
  mockOwner = 1;
  mockEnabledUser = 1;
});

describe('core.managedDelegation on the web core (CAN-6291)', () => {
  it('registers every operation for signed-in users only, outside the composed registries', () => {
    expect(Object.keys(WEB_CORE_MANAGED_DELEGATION_OPERATIONS).sort()).toEqual(
      [...NAMES].sort(),
    );
    const composed = {
      ...CORE_QUERY_DEFINITIONS,
      ...CORE_INSTRUCTION_DEFINITIONS,
    };
    for (const [name, operation] of Object.entries(
      WEB_CORE_MANAGED_DELEGATION_OPERATIONS,
    )) {
      expect(Object.keys(composed)).not.toContain(name);
      expect(WEB_CORE_HANDLERS[name]).toBe(operation);
      const { requiredGrants } = operation.definition;
      expect(
        requiredGrants.every((grant) => webCoreGrants('user:u-1').has(grant)),
      ).toBe(true);
      expect(
        requiredGrants.some((grant) => webCoreGrants('guest:g-1').has(grant)),
      ).toBe(false);
    }
  });

  it('is unavailable while the flag is off for the user or cannot be read', async () => {
    const unavailable = async (userId: number) => {
      const off = await webCoreUnavailableOperations(
        webCoreTestSession(userId),
      );
      return NAMES.filter((name) => off.has(name));
    };
    expect(await unavailable(1)).toEqual([]);
    expect(await unavailable(2)).toEqual(NAMES);
    expect(await unavailable(3)).toEqual(NAMES);
  });

  const page = { offset: 3, limit: 5, resultIndex: 1 };
  const message = { ...CHILD, operationId: OPERATION_ID, ...KEYED };
  it.each<[string, object, string, unknown[], unknown, unknown?]>([
    ['get', CHILD, 'getManagedDelegation', ['d-1'], { delegationId: 'd-1' }],
    [
      'list',
      { ...CHAT, underDelegationId: 'd-1', cursor: 'c-1' },
      'listManagedDelegations',
      [{ underDelegationId: 'd-1', cursor: 'c-1' }],
      { delegations: ['d-2'] },
      { items: ['d-2'], nextCursor: null },
    ],
    ['models.list', CHAT, 'listManagedDelegationModels', [], { models: [] }],
    [
      'output.read',
      { ...CHILD, ...page },
      'readManagedDelegationOutput',
      [{ delegationId: 'd-1', ...page }],
      { text: 'Done.' },
    ],
    [
      'message',
      { ...message, operation: 'interrupt' },
      'messageManagedDelegation',
      [{ delegationId: 'd-1', operation: 'interrupt' }, OPERATION_ID, 'user'],
      { accepted: true },
    ],
    [
      'message',
      {
        ...message,
        operation: 'follow_up',
        message: 'Go on.',
        ifBusy: 'queue',
      },
      'messageManagedDelegation',
      [
        {
          delegationId: 'd-1',
          operation: 'follow_up',
          message: 'Go on.',
          ifBusy: 'queue',
        },
        OPERATION_ID,
        'user',
      ],
      { accepted: true },
    ],
    [
      'stop',
      { ...CHILD, ...KEYED },
      'stopManagedDelegation',
      ['d-1', 'user'],
      { accepted: true },
    ],
    [
      'stopAll',
      { ...CHAT, ...KEYED },
      'stopAllManagedDelegationsUnderFence',
      [],
      { stopped: 2 },
    ],
  ])(
    "serves %s to the chat's owner only, and passes a refusal on",
    async (name, params, method, args, value, result = value) => {
      const mock = service[method];
      mock.mockResolvedValueOnce({ ok: true, value }).mockResolvedValue({
        ok: false,
        error: {
          code: 'parent_unavailable',
          message: 'That delegation is not one of your descendants.',
          retryable: false,
        },
      });
      expect(await call(name, params)).toEqual({ ok: true, result });
      expect(mock.mock.calls).toEqual([[PARENT, ...args]]);
      expect(await call(name, params)).toMatchObject({
        ok: false,
        error: {
          kind: 'not_found',
          code: 'core.managedDelegation.parentUnavailable',
        },
      });
      mock.mockClear();
      mockOwner = 2;
      expect(await call(name, params)).toMatchObject(refusal('not_found'));
      expect(reached()).toEqual([]);
    },
  );

  it("starts a delegate only for the chat's own agent, from the turn and call it is bound to", async () => {
    const params = { ...CHAT, ...TASK, ...KEYED };
    for (const session of [browser, agent('chat-2')])
      expect(await call('spawn', params, session)).toMatchObject(
        refusal('capability_unavailable'),
      );
    mockOwner = 2;
    expect(await call('spawn', params, agent())).toMatchObject(
      refusal('not_found'),
    );
    expect(reached()).toEqual([]);

    mockOwner = 1;
    const value = {
      delegationId: 'd-2',
      status: 'running',
      outputTruncated: false,
    };
    service.spawnManagedDelegation.mockResolvedValue({ ok: true, value });
    expect(await call('spawn', params, agent())).toEqual({
      ok: true,
      result: value,
    });
    expect(reached()).toEqual([
      [
        PARENT,
        {
          parentTurnId: 'turn-1',
          callKey: 'call-1',
          request: expect.objectContaining({
            ...TASK,
            executionMode: 'background',
          }),
        },
      ],
    ]);
  });

  it("names the chat's own agent as the one that messaged or stopped", async () => {
    service.messageManagedDelegation.mockResolvedValue({
      ok: true,
      value: { accepted: true },
    });
    service.stopManagedDelegation.mockResolvedValue({
      ok: true,
      value: { accepted: true },
    });
    for (const session of [agent(), agent('chat-2')]) {
      await call('message', { ...message, operation: 'interrupt' }, session);
      await call('stop', { ...CHILD, ...KEYED }, session);
    }
    expect(
      reached()
        .map((args) => args.at(-1))
        .sort(),
    ).toEqual(['agent', 'parent', 'user', 'user']);
  });

  it("takes a steering request only from a delegate's own agent", async () => {
    const params = { message: 'Which file?', ...KEYED };
    service.delegatedChildSession.mockResolvedValueOnce(null);
    for (const session of [browser, agent('child-1')])
      expect(await call('steering.request', params, session)).toMatchObject(
        refusal('capability_unavailable'),
      );
    expect(service.requestManagedDelegationSteering).not.toHaveBeenCalled();

    const child = { accountId: 'acct-1', coreAgentSessionId: 'child-sess' };
    const value = { requestId: 'req-1' };
    service.delegatedChildSession.mockResolvedValue(child);
    service.requestManagedDelegationSteering.mockResolvedValue({
      ok: true,
      value,
    });
    expect(await call('steering.request', params, agent('child-1'))).toEqual({
      ok: true,
      result: value,
    });
    expect(service.delegatedChildSession).toHaveBeenLastCalledWith(
      browser.user,
      'child-1',
    );
    expect(service.requestManagedDelegationSteering.mock.calls).toEqual([
      [child, 'Which file?', 'k-1'],
    ]);
  });

  it('refuses a stop it cannot guard or read, and what cloud chats do not serve yet', async () => {
    for (const params of [
      { ...CHAT, ...KEYED },
      { ...CHILD, ...KEYED, expectedRunGeneration: 2 },
    ])
      expect(await call('stop', params)).toMatchObject(
        refusal('invalid_argument'),
      );
    const discard = { ...CHILD, operation: 'discard', ...KEYED };
    for (const answer of [
      await call('lifetime.get', CHAT),
      await call('workspace.manage', discard),
    ])
      expect(answer).toMatchObject(refusal('capability_unavailable'));
    expect(reached()).toEqual([]);
  });
});
