const PROJECT = '00000000-0000-4000-8000-0000000000a1';
const TAB = '00000000-0000-4000-8000-0000000000b1';

// Runs the REST create services the web core delegates to, down to the
// publish. The create replays a chat that is already settled, which reaches
// the same publish as a fresh create without provisioning a Core session.

/** The rows a settled create reads back, by `model.method`. */
const mockRows: Record<string, unknown> = {};
jest.mock('@/lib/prisma', () => {
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get: (_inner, method: string) => async () => {
          const key = `${name}.${method}`;
          if (!(key in mockRows)) throw new Error(`unexpected ${key}`);
          return mockRows[key];
        },
      },
    );
  const prisma: Record<string, unknown> = new Proxy(
    {
      $transaction: async (run: unknown) =>
        typeof run === 'function' ? run(prisma) : Promise.all(run as never),
      $queryRaw: async () => [{ id: 3 }],
      $executeRaw: async () => 1,
    },
    {
      get: (target: Record<string, unknown>, name: string) =>
        name in target ? target[name] : model(name),
    },
  );
  return { prisma };
});
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/feature-flags/cloud-agent-actions', () => ({
  isCloudAgentActionsEnabledForBrowserUser: async () => false,
}));
const mockPublish = jest.fn();
jest.mock('@/lib/realtime/publish', () => ({
  publishRealtimeEvent: (...args: unknown[]) => mockPublish(...args),
}));

import { WEB_CORE_CHAT_HANDLERS } from '../chat';
import { outcome, webCoreTestSession } from './outcome';

const chatRow = {
  id: 5,
  externalId: TAB,
  title: null,
  taskChatExternalId: null,
  modelDefinitionId: null,
  modelSelectionMode: 'MANUAL',
  thinkingLevel: null,
  fastMode: null,
  coreAgentSessionId: 'session-1',
  createdAt: new Date(0),
  provisioningState: 'READY',
  archivedAt: null,
  purgedAt: null,
  workspaceId: 3,
  cloudWorktreeId: null,
  catalogBrand: null,
  activeCapabilityBundleDigest: null,
  pendingCapabilityBundleDigest: null,
  pluginSelectionOverrides: null,
  workspace: { externalId: PROJECT, account: { userId: 1 } },
};
const workspaceRow = {
  id: 3,
  externalId: PROJECT,
  name: 'Notes',
  accountId: 2,
  account: { id: 2, userId: 1, coreContextAccountId: 'core-account-1' },
  ownerOrganizationId: null,
  ownerOrganization: null,
  executionKind: 'COWORK',
  repositories: [],
  archivedAt: null,
  purgedAt: null,
  createdAt: new Date(0),
};
Object.assign(mockRows, {
  'cloudChat.findUnique': chatRow,
  'cloudWorkspace.findUnique': workspaceRow,
});

describe('core.chat.create realtime (CAN-4185)', () => {
  it('core.chat.create publishes the cloud.workspace signal the browser sidebar follows', async () => {
    const create = WEB_CORE_CHAT_HANDLERS['core.chat.create'];
    if (!create) throw new Error('core.chat.create is not registered');
    const answer = await outcome(
      create.handle({
        session: webCoreTestSession(1),
        params: {
          projectId: PROJECT,
          worktreeId: TAB,
          commandId: 'command-1',
          _meta: { idempotencyKey: 'command-1' },
          action: { type: 'chat.create_tab', tabId: TAB },
        },
      }),
    );
    expect(answer).toMatchObject({
      ok: true,
      result: { outcome: 'already_applied', entityId: TAB },
    });
    expect(mockPublish).toHaveBeenCalledWith(
      { kind: 'owner', ownerType: 'USER', ownerUserId: 1 },
      expect.objectContaining({
        type: 'cloud.workspace',
        payload: { workspaceId: PROJECT, chatId: TAB },
      }),
    );
  });
});
