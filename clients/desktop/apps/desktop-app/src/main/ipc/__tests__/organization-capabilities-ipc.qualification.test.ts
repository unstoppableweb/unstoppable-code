/**
 * The organization layer over IPC (CAN-6237): organization-capabilities:get-layer
 * answers a chat target with the layer its turn resolves, read through the same
 * service, workspace id and connector scope, so the desktop composer and pickers
 * show what the agent loads. App-managed surfaces and workspaces with no layer
 * answer null; a bad id is refused before anything is read.
 * organization-capabilities:layer-changed forwards each changed workspace to
 * every open window.
 */
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { parseOrganizationLayerView } from '@canopy/desktop-shared/lib/organization-capabilities';
import { CanopyClientError } from '@canopy/core-client';
import type { WebCoreBindingOptions } from '../../canopy-cloud/web-core-connection';

const mockHandlers = new Map<
  string,
  (event: unknown, ...args: unknown[]) => Promise<unknown>
>();
const mockSent: { channel: string; payload: unknown }[] = [];
const mockReads: { workspaceId: string; scope: unknown }[] = [];
const mockListeners: ((workspaceId: string) => void)[] = [];
const mockHasOperation = jest.fn<boolean, [string, string]>();
const mockQuery = jest.fn<Promise<unknown>, [string, unknown]>();
const mockInstruction = jest.fn<Promise<unknown>, [string, unknown]>();
const mockClientClose = jest.fn(() => Promise.resolve());
let mockAccountId = 'account-a';
const ORG = 'org-acme';
const owner = { type: 'organization' as const, organizationId: ORG };
const layer = {
  collectionIds: [],
  skillRefs: [{ sourceId: `org:${ORG}`, skillName: 'review-1a2b3c4d', owner }],
  pluginRefs: [],
  mcpServerRefs: [],
};
let mockLayer: unknown = {
  layer,
  allowed: { organizationId: ORG, selections: layer },
  items: [
    {
      name: 'Review',
      source: 'organization',
      ref: {
        kind: 'skill',
        sourceId: `org:${ORG}`,
        skillName: 'review-1a2b3c4d',
      },
    },
  ],
};

jest.mock('electron', () => ({
  app: { getVersion: (): string => 'test-version' },
  BrowserWindow: {
    getAllWindows: (): unknown[] => [
      { isDestroyed: (): boolean => false, webContents: {} },
    ],
  },
}));
jest.mock('@canopy/core-client', () => ({
  ...jest.requireActual<object>('@canopy/core-client'),
  createCanopyClient: (): Promise<unknown> =>
    Promise.resolve({
      manifest: { has: mockHasOperation },
      query: mockQuery,
      instruction: mockInstruction,
      close: mockClientClose,
    }),
}));
jest.mock('../../canopy-cloud/web-core-connection', () => ({
  connectWebCore: async (binding: WebCoreBindingOptions): Promise<object> => {
    try {
      await binding.readCredentials();
    } catch {
      throw new CanopyClientError({
        kind: 'unauthenticated',
        message: 'The cloud session ended.',
        retry: { kind: 'never' },
      });
    }
    return {};
  },
}));
jest.mock('../cloud-chats', () => ({
  desktopWebCoreBindingOptions: (): Pick<
    WebCoreBindingOptions,
    'readCredentials'
  > => ({
    readCredentials: () =>
      Promise.resolve({
        accountId: mockAccountId,
        apiKey: 'fixture-key',
        baseUrl: 'https://example.invalid',
      }),
  }),
}));
jest.mock('../register', () => ({
  registerIpcHandler: (
    channel: string,
    handler: (event: unknown, ...args: unknown[]) => Promise<unknown>,
  ): void => {
    mockHandlers.set(channel, handler);
  },
}));
jest.mock('../../lib/web-contents-send', () => ({
  sendToWebContents: (
    _contents: unknown,
    channel: string,
    payload: unknown,
  ): void => {
    mockSent.push({ channel, payload });
  },
}));
jest.mock('../../organization-capabilities/service', () => ({
  organizationLayerForWorkspace: (
    workspaceId: string,
    scope: unknown,
  ): Promise<unknown> => {
    mockReads.push({ workspaceId, scope });
    return Promise.resolve(mockLayer);
  },
  // The flag watch that removes organization Agent copies (phase 10a) is
  // started with the handlers; this test covers the layer channels only.
  watchOrganizationAgentsFlag: (): (() => void) => () => undefined,
  // Registered as the Agent gate (phase 10a); not exercised here.
  organizationAgentAllowed: (): Promise<boolean> => Promise.resolve(true),
  subscribeOrganizationLayerChanged: (
    listener: (workspaceId: string) => void,
  ): (() => void) => {
    mockListeners.push(listener);
    return () => undefined;
  },
}));
jest.mock('../../plugins/connector-scope', () => ({
  resolveCachedConnectorScope: (): Promise<unknown> =>
    Promise.resolve({
      kind: 'org-project',
      organizationId: ORG,
      orgProjectId: 'project-1',
    }),
}));
jest.mock('../../plugins/plugin-defaults-revision', () => ({
  pluginDefaultsWorkspaceId: (target: {
    projectId: string;
    worktreeId: string;
  }): string => `ws:${target.projectId}`,
}));

const mockUpdatePlugins = jest.fn<Promise<unknown>, [unknown]>();
// The account fence: runs the write only while that account is signed in.
const mockFencedAccounts: string[] = [];
let mockFenceHolds = true;
// The credential the fence reads; another one means it was replaced.
let mockFenceApiKey = 'fixture-key';
jest.mock('../../lib/canopy-cloud-account-store', () => ({
  ...jest.requireActual<object>('../../lib/canopy-cloud-account-store'),
  withSignedInCanopyCloudAccount: (
    accepts: (signedIn: { accountId: string; apiKey: string }) => boolean,
    operation: () => Promise<unknown>,
  ): Promise<unknown> => {
    const signedIn = { accountId: mockAccountId, apiKey: mockFenceApiKey };
    if (!mockFenceHolds || !accepts(signedIn))
      return Promise.resolve(undefined);
    mockFencedAccounts.push(signedIn.accountId);
    return operation();
  },
}));
jest.mock('../../canopy-runtime/workspace-guarded-dispatch', () => ({
  projectedWorkspaceGuardedCommands: (): object => ({
    updatePlugins: mockUpdatePlugins,
  }),
}));

import { registerOrganizationCapabilitiesHandlers } from '../organization-capabilities';
import { registerRecommendedConnectorsHandlers } from '../recommended-connectors';

function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = mockHandlers.get(channel);
  if (!handler) throw new Error(channel);
  return handler({}, ...args);
}

function getLayer(...args: unknown[]): Promise<unknown> {
  return invoke(IPC_CHANNELS.organizationCapabilitiesGetLayer, ...args);
}

describe('organization-capabilities IPC (CAN-6237)', () => {
  beforeAll(() => registerOrganizationCapabilitiesHandlers());

  it('answers a chat with the layer its turn resolves, in the shape the renderer reads', async () => {
    const view = await getLayer('project-1', 'worktree-1');
    expect(mockReads.at(-1)).toEqual({
      workspaceId: 'ws:project-1',
      scope: {
        kind: 'org-project',
        organizationId: ORG,
        orgProjectId: 'project-1',
      },
    });
    expect(parseOrganizationLayerView(view)).toEqual({
      organizationId: ORG,
      layer,
      items: [
        {
          name: 'Review',
          source: 'organization',
          ref: {
            kind: 'skill',
            sourceId: `org:${ORG}`,
            skillName: 'review-1a2b3c4d',
          },
        },
      ],
    });
  });

  it('answers null without a layer or on an app-managed surface', async () => {
    mockLayer = undefined;
    expect(await getLayer('project-1', 'worktree-1')).toBeNull();
    const reads = mockReads.length;
    expect(await getLayer(APP_ADVISOR_PROJECT_ID, 'worktree-1')).toBeNull();
    expect(mockReads).toHaveLength(reads);
  });

  it('refuses a bad id before reading', async () => {
    const reads = mockReads.length;
    await expect(getLayer('../escape', 'worktree-1')).rejects.toThrow();
    await expect(getLayer('project-1', 42)).rejects.toThrow();
    expect(mockReads).toHaveLength(reads);
  });

  it('organization-capabilities:layer-changed tells every window which workspace changed', () => {
    for (const listener of mockListeners) listener('ws:project-1');
    expect(mockSent).toEqual([
      {
        channel: IPC_CHANNELS.organizationCapabilitiesLayerChanged,
        payload: 'ws:project-1',
      },
    ]);
  });
});

describe('recommended connectors IPC (CAN-8460)', () => {
  const list = IPC_CHANNELS.recommendedConnectorsList;
  const dismiss = IPC_CHANNELS.recommendedConnectorsDismiss;
  const request = {
    scope: { kind: 'organization', organizationId: ORG },
    serverKey: 'linear',
    dismissed: true,
  };

  beforeAll(() =>
    registerRecommendedConnectorsHandlers({
      dispatcher: { instruction: jest.fn() },
      resolveCaller: jest.fn(),
    }),
  );

  beforeEach(() => {
    mockAccountId = 'account-a';
    mockHasOperation.mockReset().mockReturnValue(true);
    mockQuery.mockReset();
    mockInstruction.mockReset();
    mockClientClose.mockClear();
    mockUpdatePlugins.mockReset();
    mockFencedAccounts.length = 0;
    mockFenceHolds = true;
    mockFenceApiKey = 'fixture-key';
  });

  async function readAccountKey(): Promise<string> {
    mockQuery.mockResolvedValueOnce({ items: [] });
    const result = await invoke(list, { organizationId: ORG });
    expect(result).toMatchObject({ ok: true, value: { items: [] } });
    if (
      typeof result !== 'object' ||
      result === null ||
      !('accountKey' in result) ||
      typeof result.accountKey !== 'string'
    )
      throw new Error('No account key in the recommendation read.');
    return result.accountKey;
  }

  it('forwards the account recommendation read and keyed dismissal through main to the web core', async () => {
    mockInstruction.mockResolvedValue(request);
    const accountKey = await readAccountKey();
    await expect(
      invoke(dismiss, { ...request, idempotencyKey: 'not-now-1', accountKey }),
    ).resolves.toEqual({ ok: true, value: request });
    expect(mockQuery).toHaveBeenCalledWith(
      'core.catalog.recommendedConnectors.list',
      { organizationId: ORG },
    );
    expect(mockInstruction).toHaveBeenCalledWith(
      'core.catalog.recommendedConnectors.dismiss',
      { ...request, _meta: { idempotencyKey: 'not-now-1' } },
    );
    expect(mockClientClose).toHaveBeenCalledTimes(2);
  });

  it('refuses a dismissal from the previous account without writing to the active account', async () => {
    const accountKey = await readAccountKey();
    mockAccountId = 'account-b';

    await expect(
      invoke(dismiss, { ...request, idempotencyKey: 'not-now-1', accountKey }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
    expect(mockInstruction).not.toHaveBeenCalled();
    expect(mockClientClose).toHaveBeenCalledTimes(1);
  });

  it('refuses extra parameters, and distinguishes absent, refused and transient recommendation reads', async () => {
    await expect(invoke(list, { accountId: 'other' })).rejects.toThrow();
    await expect(invoke(list, {}, 'extra')).rejects.toThrow();
    await expect(
      invoke(dismiss, { ...request, idempotencyKey: 'key' }),
    ).rejects.toThrow();

    const accountKey = await readAccountKey();
    await expect(
      invoke(dismiss, {
        ...request,
        accountKey,
        idempotencyKey: 'key',
        _meta: { idempotencyKey: 'other-key' },
      }),
    ).rejects.toThrow();
    mockQuery.mockClear();
    mockHasOperation.mockReturnValue(false);
    await expect(invoke(list, {})).resolves.toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
    await expect(
      invoke(dismiss, { ...request, idempotencyKey: 'key', accountKey }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockInstruction).not.toHaveBeenCalled();

    mockHasOperation.mockReturnValue(true);
    for (const kind of ['permission_denied', 'unavailable'] as const) {
      mockQuery.mockRejectedValueOnce(
        new CanopyClientError({
          kind,
          message: 'Web core refused the read.',
          retry: { kind: kind === 'unavailable' ? 'same_request' : 'never' },
        }),
      );
      await expect(invoke(list, {})).resolves.toMatchObject({
        ok: false,
        error: { kind },
      });
    }
  });

  const useHere = IPC_CHANNELS.recommendedConnectorsUseHere;
  const add = {
    projectId: 'project-1',
    ref: { serverId: 'linear', configId: 'work' },
    replaceConfigIds: ['home'],
    expectedOwner: { organizationId: ORG, projectId: 'org-project-1' },
  };

  it("Use here adds the member's account through the guarded plugins update, never replacing a choice", async () => {
    const accountKey = await readAccountKey();
    mockUpdatePlugins.mockResolvedValueOnce({
      workspaceId: 'project-1',
      written: true,
    });
    await expect(invoke(useHere, { ...add, accountKey })).resolves.toEqual({
      ok: true,
      outcome: 'added',
    });
    expect(mockUpdatePlugins.mock.calls[0]?.[0]).toMatchObject({
      workspaceId: 'project-1',
      change: {
        kind: 'addMcpAccount',
        ref: add.ref,
        replaceConfigIds: ['home'],
        onlyIfNoneSelected: true,
        expectedOwner: add.expectedOwner,
      },
      source: 'recommended_connectors',
    });
    // The write runs inside the account fence of the account it was read for.
    expect(mockFencedAccounts).toEqual(['account-a']);
    mockUpdatePlugins.mockResolvedValueOnce({
      workspaceId: 'project-1',
      written: false,
      skipped: 'alreadySelected',
    });
    await expect(invoke(useHere, { ...add, accountKey })).resolves.toEqual({
      ok: true,
      outcome: 'skipped',
    });
    mockUpdatePlugins.mockResolvedValueOnce({
      workspaceId: 'project-1',
      written: false,
      skipped: 'ownerChanged',
    });
    await expect(invoke(useHere, { ...add, accountKey })).resolves.toEqual({
      ok: true,
      outcome: 'excluded',
    });
  });

  it('refuses Use here when the account leaves before the fence holds, without writing', async () => {
    const accountKey = await readAccountKey();
    mockFenceHolds = false;
    await expect(
      invoke(useHere, { ...add, accountKey }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
    // The same account with its credential replaced before the fence held.
    mockFenceHolds = true;
    mockFenceApiKey = 'replaced-key';
    await expect(
      invoke(useHere, { ...add, accountKey }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
    expect(mockUpdatePlugins).not.toHaveBeenCalled();
  });

  it('refuses Use here from the previous account and malformed requests without writing', async () => {
    const accountKey = await readAccountKey();
    mockAccountId = 'account-b';
    await expect(
      invoke(useHere, { ...add, accountKey }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
    await expect(
      invoke(useHere, { ...add, accountKey, onlyIfNoneSelected: false }),
    ).rejects.toThrow();
    await expect(invoke(useHere, { ...add })).rejects.toThrow();
    // Saved selections trim ids and drop a server id that is a path
    // segment, so neither would match the stored ref.
    for (const ref of [
      { ...add.ref, serverId: 'team/tracker' },
      { ...add.ref, serverId: '..' },
      // A legacy alias resolves to another id when saved.
      { ...add.ref, serverId: 'account:conn-1' },
      { ...add.ref, serverId: ' linear' },
      { ...add.ref, configId: 'work ' },
    ])
      await expect(
        invoke(useHere, { ...add, accountKey, ref }),
      ).rejects.toThrow();
    await expect(
      invoke(useHere, { ...add, accountKey, replaceConfigIds: [' home'] }),
    ).rejects.toThrow();
    expect(mockUpdatePlugins).not.toHaveBeenCalled();
  });
});
