/**
 * A cloud turn's thinking level is clamped to its model's declared levels
 * (CAN-6632). Core accepts a turn whatever its level but refuses an undeclared
 * one only when its runner claims the turn, which then sits QUEUED until it is
 * reaped. Every web send (the web core, the REST route, agent and delegated
 * sends) passes `postOwnedConversationTurn`, so the level Core receives, and
 * the one the receipt reports, is checked there.
 */
import type { CoreModelDefinition } from '@/lib/agentic-core/types';
import type { OwnedChat } from '@/lib/cloud/cloud-service';

const SESSION_ID = 'session-1';

jest.mock('@/lib/prisma', () => ({ prisma: {} }));

const mockGetAgentSession = jest.fn();
const mockListModelDefinitions = jest.fn();
const mockListAccountModelDefinitions = jest.fn();
jest.mock('@/lib/agentic-core/core-facade', () => {
  class CoreApiError extends Error {
    constructor(
      readonly status: number,
      message: string,
      readonly code?: string,
    ) {
      super(message);
    }
  }
  return {
    CORE_CONTRACT_VIOLATION: 'CORE_CONTRACT_VIOLATION',
    CoreApiError,
    getCoreFacade: () => ({
      getAgentSession: mockGetAgentSession,
      listModelDefinitions: mockListModelDefinitions,
      listAccountModelDefinitions: mockListAccountModelDefinitions,
    }),
  };
});

const mockPostConversationTurn = jest.fn();
const mockResolveEffectiveModel = jest.fn();
jest.mock('@/lib/cloud/cloud-service', () => ({
  assertCloudModelSelectableForUser: async () => undefined,
  postConversationTurn: (...args: unknown[]) =>
    mockPostConversationTurn(...args),
  resolveEffectiveChatModelDefinitionId: (...args: unknown[]) =>
    mockResolveEffectiveModel(...args),
  prepareChatModelLibraryForTurn: async (chat: unknown) => chat,
  nameChatFromFirstMessage: async () => undefined,
}));
jest.mock('@/lib/model-policy/model-policy-service', () => ({
  assertCoreModelAllowedForUser: async () => undefined,
}));
jest.mock('@/lib/agentic-core/config', () => ({
  getAgenticCoreConfig: () => ({ baseUrl: 'http://core.test' }),
}));
jest.mock('@/lib/cloud/cloud-workspace-files', () => ({
  adoptCloudChatAttachments: async () => undefined,
}));
jest.mock('@/lib/feature-flags/org-projects', () => ({
  isCanopyOrgProjectsEnabledForBrowserUser: async () => false,
}));
jest.mock('@/lib/feature-flags/cloud-agent-tasks', () => ({
  isCloudAgentTasksEnabledForChat: async () => false,
}));
jest.mock('@/lib/cloud/auto-model-routing', () => ({
  resolveCloudAutoModel: async () => {
    throw new Error('auto routing is not used here');
  },
}));
jest.mock('@/lib/cloud/cloud-latency', () => ({
  measureCloudLatency: async (
    _phase: string,
    _fields: unknown,
    run: () => Promise<unknown>,
  ) => run(),
}));

import { postOwnedConversationTurn } from '@/lib/cloud/cloud-conversation-service';
import { parseConversationAcceptedTurn } from '@/lib/cloud/conversation-v2-wire';

const HAIKU = 'model-haiku';
const OPUS = 'model-opus';
const GATEWAY = 'model-gateway';
const UNDECLARED = 'model-undeclared';
const NO_LEVELS = 'model-no-levels';

const GLOBAL_DEFINITIONS: CoreModelDefinition[] = [
  { id: HAIKU, name: 'Haiku', thinkingEffortLevels: ['off'] },
  {
    id: OPUS,
    name: 'Opus',
    thinkingEffortLevels: ['off', 'low', 'medium', 'high'],
  },
  { id: UNDECLARED, name: 'Older core row' },
  { id: NO_LEVELS, name: 'No thinking', thinkingEffortLevels: [] },
];
/** An AI gateway model: an account-scoped definition, not a global one. */
const ACCOUNT_DEFINITIONS: CoreModelDefinition[] = [
  ...GLOBAL_DEFINITIONS,
  { id: GATEWAY, name: 'Gateway', thinkingEffortLevels: ['medium', 'high'] },
];

const chat = {
  workspaceId: 'workspace-1',
  workspaceCoreSandboxId: null,
  chatId: 'chat-1',
  title: 'Named already',
  coreAgentSessionId: SESSION_ID,
  accountId: 'account-1',
  userId: 7,
  ownerIsGuest: false,
  workspaceOwnerOrganization: null,
} as unknown as OwnedChat;

function sentToCore(): Record<string, unknown> {
  const call = mockPostConversationTurn.mock.calls.at(-1);
  if (call === undefined) throw new Error('nothing was posted to Core');
  return call[1] as Record<string, unknown>;
}

async function send(input: {
  readonly modelDefinitionId?: string;
  readonly thinkingEffort?: 'off' | 'low' | 'medium' | 'high' | 'xhigh' | null;
}): Promise<Record<string, unknown>> {
  const receipt = await postOwnedConversationTurn(chat, {
    clientRequestId: 'request-1',
    content: 'Hello',
    ...input,
  });
  return receipt as unknown as Record<string, unknown>;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGetAgentSession.mockResolvedValue({ id: SESSION_ID, protocolVersion: 2 });
  mockListModelDefinitions.mockResolvedValue(GLOBAL_DEFINITIONS);
  mockListAccountModelDefinitions.mockResolvedValue(ACCOUNT_DEFINITIONS);
  // The chat's model when none is requested; the requested one otherwise.
  mockResolveEffectiveModel.mockImplementation(
    async (_chat: unknown, requested: string | undefined) => requested ?? HAIKU,
  );
  mockPostConversationTurn.mockResolvedValue({
    protocolVersion: 2,
    sessionId: SESSION_ID,
    turn: { turnId: 'turn-1', status: 'QUEUED' },
    message: { id: 'message-1' },
    acceptedStateVersion: '1',
    replayed: false,
  });
});

describe('a cloud turn sends a thinking level its model declares (CAN-6632)', () => {
  it('sends Off for Low on a model that declares only Off, and says so', async () => {
    const receipt = await send({
      modelDefinitionId: HAIKU,
      thinkingEffort: 'low',
    });
    expect(sentToCore().thinkingEffort).toBe('off');
    expect(receipt.thinkingEffort).toBe('off');
  });

  it('sends a declared level unchanged', async () => {
    const receipt = await send({
      modelDefinitionId: OPUS,
      thinkingEffort: 'low',
    });
    expect(sentToCore().thinkingEffort).toBe('low');
    expect(receipt.thinkingEffort).toBe('low');
  });

  it('sends the strongest declared level below an undeclared one', async () => {
    await send({ modelDefinitionId: OPUS, thinkingEffort: 'xhigh' });
    expect(sentToCore().thinkingEffort).toBe('high');
  });

  it('sends no level when none was asked for, without reading definitions', async () => {
    const receipt = await send({ modelDefinitionId: HAIKU });
    expect('thinkingEffort' in sentToCore()).toBe(false);
    expect('thinkingEffort' in receipt).toBe(false);
    expect(mockListModelDefinitions).not.toHaveBeenCalled();
  });

  it('passes a reset (null) through', async () => {
    const receipt = await send({
      modelDefinitionId: HAIKU,
      thinkingEffort: null,
    });
    expect(sentToCore().thinkingEffort).toBeNull();
    expect(receipt.thinkingEffort).toBeNull();
  });

  it("clamps to the turn's final model, not the one requested", async () => {
    // A guest's request, say, is pinned to the chat's own model.
    mockResolveEffectiveModel.mockResolvedValue(HAIKU);
    await send({ modelDefinitionId: OPUS, thinkingEffort: 'high' });
    expect(sentToCore()).toMatchObject({
      modelDefinitionId: HAIKU,
      thinkingEffort: 'off',
    });
  });

  it("clamps to the chat's own model when the turn names none", async () => {
    await send({ thinkingEffort: 'medium' });
    expect(sentToCore()).toMatchObject({
      modelDefinitionId: HAIKU,
      thinkingEffort: 'off',
    });
  });

  it("reads an AI gateway model's levels from the account's definitions", async () => {
    await send({ modelDefinitionId: GATEWAY, thinkingEffort: 'low' });
    expect(mockListAccountModelDefinitions).toHaveBeenCalledWith('account-1');
    expect(sentToCore().thinkingEffort).toBe('medium');
  });

  it('sends no level for a model that declares none', async () => {
    const receipt = await send({
      modelDefinitionId: NO_LEVELS,
      thinkingEffort: 'high',
    });
    expect(sentToCore().thinkingEffort).toBeNull();
    expect(receipt.thinkingEffort).toBeNull();
  });

  it('sends the level as given when the model declares no level list', async () => {
    await send({ modelDefinitionId: UNDECLARED, thinkingEffort: 'high' });
    expect(sentToCore().thinkingEffort).toBe('high');
  });

  it('sends the level as given when the definitions cannot be read', async () => {
    mockListModelDefinitions.mockRejectedValue(new Error('core down'));
    await send({ modelDefinitionId: HAIKU, thinkingEffort: 'low' });
    expect(sentToCore().thinkingEffort).toBe('low');
  });
});

/** An accepted turn as Core answers it, whole enough for the wire schema. */
const CORE_RECEIPT = {
  protocolVersion: 2,
  sessionId: SESSION_ID,
  turn: {
    turnId: 'turn-1',
    queueOrder: '1',
    clientRequestId: 'request-1',
    userMessageId: 'message-1',
    inferenceRunId: null,
    assistantMessageId: null,
    status: 'QUEUED',
  },
  message: {
    id: 'message-1',
    seq: 1,
    role: 'USER',
    content: 'Hello',
    clientRequestId: 'request-1',
    createdAt: '2026-11-14T15:00:00.000Z',
    updatedAt: '2026-11-14T15:00:00.000Z',
    turnId: 'turn-1',
  },
  acceptedStateVersion: '1',
  replayed: false,
} as const;

/** The receipt as the browser reads it from the route's JSON. */
function asTheBrowserReadsIt(receipt: Record<string, unknown>) {
  return parseConversationAcceptedTurn(JSON.parse(JSON.stringify(receipt)));
}

describe("the receipt reports Core's clamp of an inherited level (CAN-6855)", () => {
  it('passes the level Core runs, and the saved level it clamped, through to the browser', async () => {
    mockPostConversationTurn.mockResolvedValue({
      ...CORE_RECEIPT,
      effectiveThinkingEffort: 'off',
      thinkingEffortClampedFrom: 'low',
    });
    const receipt = await send({ modelDefinitionId: HAIKU });
    expect('thinkingEffort' in sentToCore()).toBe(false);
    expect(asTheBrowserReadsIt(receipt)).toMatchObject({
      effectiveThinkingEffort: 'off',
      thinkingEffortClampedFrom: 'low',
    });
  });

  it('reads no clamp from a Core that reports none', async () => {
    mockPostConversationTurn.mockResolvedValue(CORE_RECEIPT);
    const browser = asTheBrowserReadsIt(
      await send({ modelDefinitionId: HAIKU }),
    );
    expect(browser.effectiveThinkingEffort).toBeUndefined();
    expect(browser.thinkingEffortClampedFrom).toBeUndefined();
  });

  it('reads a level it does not know as no clamp, without failing the send', async () => {
    mockPostConversationTurn.mockResolvedValue({
      ...CORE_RECEIPT,
      effectiveThinkingEffort: 'turbo',
      thinkingEffortClampedFrom: 'turbo',
    });
    const browser = asTheBrowserReadsIt(
      await send({ modelDefinitionId: HAIKU }),
    );
    expect(browser.turn.turnId).toBe('turn-1');
    expect(browser.effectiveThinkingEffort).toBeUndefined();
    expect(browser.thinkingEffortClampedFrom).toBeUndefined();
  });
});

// CAN-6857: a cloud run's message carries its thinking for its own turn;
// the send asks the turn's post not to save it as the chat's setting.
describe('a cloud run message keeps the chat settings (CAN-6857)', () => {
  it("asks the turn's post to keep the chat's settings", async () => {
    await postOwnedConversationTurn(
      chat,
      {
        clientRequestId: 'request-1',
        content: 'Hello',
        modelDefinitionId: OPUS,
        thinkingEffort: 'high',
      },
      { keepChatSettings: true },
    );
    expect(sentToCore().thinkingEffort).toBe('high');
    expect(mockPostConversationTurn.mock.calls.at(-1)?.[2]).toMatchObject({
      keepChatSettings: true,
    });
  });

  it("lets any other send save the turn's settings, as before", async () => {
    await send({ modelDefinitionId: OPUS, thinkingEffort: 'high' });
    const options: unknown = mockPostConversationTurn.mock.calls.at(-1)?.[2];
    expect(
      typeof options === 'object' && options !== null
        ? Reflect.get(options, 'keepChatSettings')
        : undefined,
    ).toBeUndefined();
  });
});
