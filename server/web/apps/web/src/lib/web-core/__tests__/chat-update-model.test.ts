const MOCK_CHAT = '00000000-0000-4000-8000-0000000000c1';
const MOCK_WORKSPACE = '00000000-0000-4000-8000-0000000000a1';
/** The task the chat's row names; null while the chat leads its own. */
let mockTaskChat: string | null = null;
jest.mock('@/lib/prisma', () => ({
  prisma: {
    cloudChat: {
      findUnique: async () => ({
        taskChatExternalId: mockTaskChat,
        createdAt: new Date(Date.UTC(2026, 10, 1)),
      }),
      findMany: async () => [],
    },
  },
}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/agent-actions/cloud-agent-backend', () => ({}));
jest.mock('@/lib/cloud/cloud-chat-actor', () => ({
  CloudChatActorInputError: class extends Error {},
}));
jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  resolveCloudChatAccess: async () => ({
    actor: { isOwner: true, capabilities: ['VIEW', 'PROMPT'] },
    chat: {
      chatId: MOCK_CHAT,
      workspaceId: MOCK_WORKSPACE,
      protocolVersion: 2,
    },
  }),
}));
const mockSetModel = jest.fn();
jest.mock('@/lib/cloud/cloud-service', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-service'),
  setChatModelInFeed: (...args: unknown[]) => mockSetModel(...args),
}));

import { CORE_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import { CloudModelLockedError } from '@/lib/cloud/model-library-error';
import { ModelPolicyDeniedError } from '@/lib/model-policy/model-policy-service';
import { WEB_CORE_CHAT_HANDLERS } from '../chat';
import { outcome, webCoreTestSession } from './outcome';

// A cloud chat's model change over core.chat.update (CAN-6092): it answers
// the model the chat now has, as PATCH /cloud/chats/<id> answers its chat,
// so /chat adopts a gateway row's new Core id and the confirmed thinking
// level and fast mode with canopy-web-core-client on.

const definition = CORE_INSTRUCTION_DEFINITIONS['core.chat.update'];
const session = webCoreTestSession(1);

function setModelParams(model: string | null, revision?: 2 | 3) {
  return {
    projectId: MOCK_WORKSPACE,
    worktreeId: MOCK_CHAT,
    commandId: 'command-1',
    _meta: { idempotencyKey: 'command-1' },
    ...(revision === undefined ? {} : { revision }),
    action: {
      type: 'chat.set_model' as const,
      tabId: MOCK_CHAT,
      model,
      providerType: 'claude' as const,
    },
  };
}

function setModel(model: string | null = 'gateway-row-1', revision?: 2 | 3) {
  const operation = WEB_CORE_CHAT_HANDLERS['core.chat.update'];
  if (!operation) throw new Error('core.chat.update is not registered');
  return outcome(
    operation.handle({
      session,
      params: definition.params.parse(setModelParams(model, revision)),
    }),
  );
}

beforeEach(() => {
  mockSetModel.mockReset();
  mockTaskChat = null;
});

describe('a cloud chat model change on core.chat.update (CAN-6092)', () => {
  it('answers the model the chat now has, its resolved id and settings', async () => {
    mockSetModel.mockResolvedValue({
      summary: {
        modelDefinitionId: 'core-model-1',
        thinkingLevel: 'high',
        fastMode: false,
      },
      feedRevision: 9,
    });
    const answer = await setModel();
    expect(answer).toEqual({
      ok: true,
      result: {
        commandId: 'command-1',
        revision: 9,
        outcome: 'applied',
        entityId: MOCK_CHAT,
        model: { id: 'core-model-1', thinkingLevel: 'high', fastMode: false },
      },
    });
    expect(
      definition.result.safeParse(answer.ok && answer.result).success,
    ).toBe(true);
    expect(mockSetModel).toHaveBeenCalledWith(
      session.user,
      MOCK_CHAT,
      'gateway-row-1',
    );
  });

  it("refuses a locked model with the cloud's own code, as the route answers it", async () => {
    mockSetModel.mockRejectedValue(new CloudModelLockedError());
    await expect(setModel()).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'permission_denied',
        details: {
          cloudCode: 'model_locked',
          code: 'model_locked',
          recovery: 'add_credits',
        },
      },
    });
  });

  it("refuses a model the organization's policy blocks under the route's code, so the page shows its sentence (CAN-6924)", async () => {
    mockSetModel.mockRejectedValue(new ModelPolicyDeniedError());
    await expect(setModel()).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'permission_denied',
        message: 'This model is blocked by your organization policy.',
        details: { reason: 'cloud_refused', cloudCode: 'model_policy_blocked' },
      },
    });
  });

  it('leaves out a setting the chat does not carry', async () => {
    mockSetModel.mockResolvedValue({
      summary: { modelDefinitionId: null, thinkingLevel: null },
      feedRevision: 2,
    });
    await expect(setModel()).resolves.toMatchObject({
      ok: true,
      result: { model: { id: null, thinkingLevel: null } },
    });
  });

  it("clears the chat's model with a null model at revision 3, as the PATCH's null does (CAN-6924)", async () => {
    // Revision 3 is the null model's: below it the request does not parse.
    expect(definition.params.safeParse(setModelParams(null)).success).toBe(
      false,
    );
    expect(definition.params.safeParse(setModelParams(null, 2)).success).toBe(
      false,
    );
    mockSetModel.mockResolvedValue({
      summary: { modelDefinitionId: null, thinkingLevel: null },
      feedRevision: 4,
    });
    await expect(setModel(null, 3)).resolves.toMatchObject({
      ok: true,
      result: { revision: 4, model: { id: null, thinkingLevel: null } },
    });
    expect(mockSetModel).toHaveBeenCalledWith(session.user, MOCK_CHAT, null);
  });

  it('clears the model of a chat another close moved to a new task, as the PATCH names the chat alone', async () => {
    // Another window closed the task's first tab: this chat now belongs to
    // the task of the tab promoted to lead, while the request names the old.
    mockTaskChat = '00000000-0000-4000-8000-0000000000c2';
    mockSetModel.mockResolvedValue({
      summary: { modelDefinitionId: null, thinkingLevel: null },
      feedRevision: 5,
    });
    await expect(setModel(null, 3)).resolves.toMatchObject({
      ok: true,
      result: { revision: 5 },
    });
    expect(mockSetModel).toHaveBeenCalledWith(session.user, MOCK_CHAT, null);
    // A model change still names the chat's own task.
    await expect(setModel('gateway-row-1')).resolves.toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
    });
  });
});
