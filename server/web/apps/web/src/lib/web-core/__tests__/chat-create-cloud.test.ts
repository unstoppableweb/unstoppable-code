const PROJECT = '00000000-0000-4000-8000-0000000000a1';
const TAB = '00000000-0000-4000-8000-0000000000b1';
const TASK = '00000000-0000-4000-8000-0000000000b2';
const ROW = '00000000-0000-4000-8000-0000000000d1';

jest.mock('@/lib/prisma', () => ({
  prisma: { cloudChat: { findUnique: async () => null } },
}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/agent-actions/cloud-agent-backend', () => ({}));
const mockCreate = jest.fn();
jest.mock('@/lib/cloud/cloud-chat-create-for-actor', () => ({
  createCloudChatForActor: (...args: unknown[]) => mockCreate(...args),
}));

import { CoreChatCreateParamsSchema } from '@canopy/protocol/canopy-core';
import { MAX_TRY_IT_CAPABILITIES } from '@canopy/protocol/try-it';
import {
  MAX_SELECTION_REF_LENGTH,
  MAX_SELECTION_REFS,
  parsePluginSelectionsInput,
} from '@/lib/capabilities/cloud-chat-capabilities';
import {
  CloudBillingError,
  CloudOwnKeyLimitError,
} from '@/lib/cloud/cloud-billing';
import { CloudWorkspaceProvisioningError } from '@/lib/cloud/cloud-service';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';
import { WEB_CORE_CHAT_HANDLERS } from '../chat';
import { outcome, webCoreTestSession } from './outcome';

const CHAT = {
  externalId: TAB,
  title: null,
  coreAgentSessionId: 'session-1',
  createdAtMs: 0,
};
const GROUPS = { groups: [], memberships: [] };

function create(
  action: Record<string, unknown>,
  extra: Record<string, unknown> = { revision: 2 },
  worktreeId = TAB,
) {
  const operation = WEB_CORE_CHAT_HANDLERS['core.chat.create'];
  if (!operation) throw new Error('core.chat.create is not registered');
  return outcome(
    operation.handle({
      session: webCoreTestSession(1),
      params: {
        projectId: PROJECT,
        worktreeId,
        commandId: 'create-1',
        _meta: { idempotencyKey: 'create-1' },
        action: { type: 'chat.create_tab', tabId: TAB, ...action },
        ...extra,
      },
    }),
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockCreate.mockResolvedValue({
    kind: 'created',
    chat: CHAT,
    itemGroups: GROUPS,
    warnings: [],
  });
});

describe('core.chat.create revision 2 serves the REST create (CAN-6924)', () => {
  it('creates a New Task with the REST fields and answers its chat and groups', async () => {
    await expect(
      create({
        model: 'model-1',
        modelConfig: { thinkingLevel: 'high', fastMode: true },
        pluginSelections: { collectionIds: ['collection-1'] },
        sidebarItemGroupId: 'grp-work',
      }),
    ).resolves.toEqual({
      ok: true,
      result: {
        commandId: 'create-1',
        revision: 0,
        outcome: 'applied',
        entityId: TAB,
        chat: CHAT,
        itemGroups: GROUPS,
      },
    });
    expect(mockCreate).toHaveBeenCalledWith(
      expect.anything(),
      {
        workspaceId: PROJECT,
        externalId: TAB,
        requireExternalId: true,
        modelDefinitionId: 'model-1',
        thinkingLevel: 'high',
        fastMode: true,
        pluginSelections: expect.objectContaining({
          collectionIds: ['collection-1'],
        }),
        sidebarItemGroupId: 'grp-work',
      },
      expect.anything(),
    );
  });

  it("creates Auto with the explicit default thinking, and a repository row's tab", async () => {
    await create(
      {
        modelSelectionMode: 'auto',
        modelConfig: { thinkingLevel: null },
        cloudWorktreeId: ROW.toUpperCase(),
      },
      { revision: 2 },
      TASK,
    );
    expect(mockCreate).toHaveBeenCalledWith(
      expect.anything(),
      {
        workspaceId: PROJECT,
        externalId: TAB,
        requireExternalId: true,
        modelSelectionMode: 'auto',
        thinkingLevel: null,
        worktreeId: ROW,
        taskChatExternalId: TASK,
      },
      expect.anything(),
    );
  });

  it('refuses what the REST create refuses, before creating', async () => {
    for (const [action, message] of [
      [{ modelConfig: { thinkingLevel: 'extreme' } }, 'invalid thinkingLevel'],
      [{ cloudWorktreeId: 'row-1' }, 'invalid worktreeId'],
      [
        { pluginSelections: { extra: true } },
        'pluginSelections has unknown field "extra"',
      ],
    ] as const)
      await expect(create(action)).resolves.toEqual({
        ok: false,
        error: expect.objectContaining({ kind: 'invalid_argument', message }),
      });
    await expect(
      create({ modelConfig: { contextWindow: 'maximum' } }),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'capability_unavailable',
        details: { unsupported: ['modelConfig.contextWindow'] },
      },
    });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('keeps each route code the client reads', async () => {
    for (const [error, cloudCode] of [
      [new CloudWorkspaceProvisioningError(), 'CLOUD_WORKSPACE_PROVISIONING'],
      [new CloudBillingError('No credits.'), 'INSUFFICIENT_CREDITS'],
      [
        new WorkOwnerRefusedError({
          status: 'refused',
          code: 'work_owner_not_member',
          message: 'Not a member.',
        }),
        'work_owner_not_member',
      ],
    ] as const) {
      mockCreate.mockRejectedValueOnce(error);
      await expect(create({})).resolves.toMatchObject({
        ok: false,
        error: { details: { cloudCode } },
      });
    }
    mockCreate.mockRejectedValueOnce(new CloudWorkspaceProvisioningError());
    await expect(create({})).resolves.toMatchObject({
      ok: false,
      error: { kind: 'unavailable', retry: { delayMs: 2000 } },
    });
    // The own-key cap keeps its reset date, as the route's body carries it.
    mockCreate.mockRejectedValueOnce(
      new CloudOwnKeyLimitError(new Date('2026-12-01T00:00:00.000Z')),
    );
    await expect(create({})).resolves.toMatchObject({
      ok: false,
      error: {
        details: {
          cloudCode: 'OWN_KEY_COMPUTE_LIMIT',
          resetsAt: '2026-12-01T00:00:00.000Z',
        },
      },
    });
    // An error neither the route nor its wrapper maps propagates.
    const unmapped = new Error('boom');
    mockCreate.mockRejectedValueOnce(unmapped);
    await expect(create({})).rejects.toBe(unmapped);
  });

  it('answers revision 1 as before and refuses its new fields there', async () => {
    await expect(create({}, {})).resolves.toEqual({
      ok: true,
      result: {
        commandId: 'create-1',
        revision: 0,
        outcome: 'applied',
        entityId: TAB,
      },
    });
    await expect(
      create({ modelConfig: { thinkingLevel: null } }, {}),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'capability_unavailable',
        details: { unsupported: ['modelConfig'] },
      },
    });
    mockCreate.mockRejectedValueOnce(new CloudWorkspaceProvisioningError());
    const refused = await create({}, {});
    expect(refused).toMatchObject({ ok: false });
    expect(JSON.stringify(refused)).not.toContain('cloudCode');
  });

  it("carries any selection the REST create's parser accepts, under the schema bound", () => {
    // Every list full and every string at its cap, in characters JSON
    // escapes to 6 bytes: the largest selection the parser accepts (4.13 MiB
    // at 200 entries of 256 characters). Raising a cap past the schema's
    // 8 MiB bound fails here.
    const text = (i: number, fill = '\u0001') =>
      String(i).padStart(4, '0') + fill.repeat(MAX_SELECTION_REF_LENGTH - 4);
    const owner = (i: number) => ({
      type: 'organization',
      organizationId: text(i),
    });
    const refs = Array.from({ length: MAX_SELECTION_REFS }, (_, i) => i);
    const pluginSelections = {
      collectionIds: refs.map((i) => text(i)),
      skillRefs: refs.map((i) => ({
        sourceId: text(i),
        skillName: text(i),
        owner: owner(i),
      })),
      pluginRefs: refs.map((i) => ({
        marketplaceId: text(i),
        pluginName: text(i),
        owner: owner(i),
      })),
      mcpServerRefs: refs.map((i) => ({
        serverId: text(i),
        configId: text(i),
        owner: owner(i),
      })),
      mcpHttpAuthPreferences: refs.map((i) => ({
        handler: 'account',
        target: {
          kind: 'plugin',
          marketplaceId: text(i),
          pluginName: text(i),
          serverName: text(i),
        },
      })),
      // Catalog identities refuse control characters; '"' escapes to 2 bytes.
      unresolvedCapabilities: Array.from(
        { length: MAX_TRY_IT_CAPABILITIES },
        (_, i) => ({
          kind: 'plugin',
          sourceId: text(i, '"'),
          catalogId: text(i, '"'),
          name: text(i, '"'),
        }),
      ),
    };
    expect(parsePluginSelectionsInput(pluginSelections)).toMatchObject({
      ok: true,
    });
    expect(
      CoreChatCreateParamsSchema.safeParse({
        projectId: PROJECT,
        worktreeId: TAB,
        commandId: 'create-1',
        _meta: { idempotencyKey: 'create-1' },
        revision: 2,
        action: { type: 'chat.create_tab', tabId: TAB, pluginSelections },
      }).success,
    ).toBe(true);
  });
});
