import {
  IPC_CHANNELS,
  type WorkspaceContextState,
} from '@canopy/desktop-shared/types';
import { INSTALLED_ITEM_CHANNELS } from '@canopy/desktop-shared/types/installed-items';

jest.mock('electron', () => ({
  BrowserWindow: { getAllWindows: (): never[] => [] },
}));

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();
jest.mock('../register', () => ({
  registerIpcHandler: (channel: string, handler: Handler): void => {
    handlers.set(channel, handler);
  },
}));

const scope = jest.fn();
const whenIdle = jest.fn(() => Promise.resolve());
const accountEpoch = jest.fn(() => 1);
const subscribe = jest.fn(() => (): void => undefined);
const setContext = jest.fn(() => Promise.resolve());
const contextState = jest.fn<WorkspaceContextState, []>(() => ({
  context: { kind: 'personal' as const },
  revision: 1,
  organizations: [],
}));
let savedProjectOwner:
  | { kind: 'personal' }
  | { kind: 'organization'; organizationId: string } = { kind: 'personal' };
jest.mock('../../lib/workspace-context-service', () => ({
  getWorkspaceScopingContext: (): unknown => scope(),
  getWorkspaceContextService: (): object => ({
    whenIdle,
    accountEpoch,
    getState: contextState,
    subscribe,
    setContext,
  }),
}));
jest.mock('../../lib/project-owner', () => ({
  resolveProjectSavedOwner: (): Promise<typeof savedProjectOwner> =>
    Promise.resolve(savedProjectOwner),
  isSameProjectOwner: (
    left: typeof savedProjectOwner,
    right: typeof savedProjectOwner,
  ): boolean =>
    left.kind === right.kind &&
    (left.kind === 'personal' ||
      (right.kind === 'organization' &&
        left.organizationId === right.organizationId)),
}));

const listStatus = jest.fn<Promise<{ items: never[] }>, [unknown?]>(() =>
  Promise.resolve({ items: [] }),
);
const setStatus = jest.fn<
  Promise<{
    success: true;
    removed: never[];
    errors: never[];
    snapshot: { items: never[] };
  }>,
  [
    unknown,
    {
      requestedScope?: { kind: 'personal' } | null;
      validateCurrent(): Promise<void>;
    }?,
  ]
>(async (_request, admission) => {
  await admission?.validateCurrent();
  return {
    success: true,
    removed: [],
    errors: [],
    snapshot: { items: [] },
  };
});
const uninstall = jest.fn(
  async (
    _request: unknown,
    admission?: {
      requestedScope?: { kind: 'personal' } | null;
      validateCurrent(): Promise<void>;
    },
  ) => {
    await admission?.validateCurrent();
    return {
      success: true as const,
      removed: [],
      errors: [],
      snapshot: { items: [] },
    };
  },
);
jest.mock('../../installed-items/installed-item-service', () => ({
  installedItemService: {
    listStatus: (context?: unknown): unknown => listStatus(context),
    setStatus: (
      request: unknown,
      admission?: {
        requestedScope?: { kind: 'personal' } | null;
        validateCurrent(): Promise<void>;
      },
    ): unknown => setStatus(request, admission),
    uninstall: (
      request: unknown,
      admission?: {
        requestedScope?: { kind: 'personal' } | null;
        validateCurrent(): Promise<void>;
      },
    ): unknown => uninstall(request, admission),
  },
}));
jest.mock('../../plugins/project-plugin-defaults-cache', () => ({
  subscribeWorkspaceConfigWritten: (): (() => void) => () => undefined,
}));
jest.mock('../../organization-capabilities/service', () => ({
  subscribeOrganizationLayerChanged: (): (() => void) => () => undefined,
}));
jest.mock('../../services/desktop-inventory-sync-signals', () => ({
  subscribeDesktopInventoryChanges: (): (() => void) => () => undefined,
}));
jest.mock('../../installed-items/installed-item-events', () => ({
  notifyInstalledItemSnapshotChanged: jest.fn(),
}));

import { registerInstalledItemHandlers } from '../installed-items';
import { registerWorkspaceContextHandlers } from '../workspace-context';
import { desktopInstalledItemsPort } from '../../agent-actions/desktop-installed-items-port';
import type { CanopyInjectedToolRuntime } from '../../canopy-tools/core';

function registered(channel: string): Handler {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`Missing handler ${channel}`);
  return handler;
}

beforeEach(() => {
  jest.clearAllMocks();
  handlers.clear();
  whenIdle.mockImplementation(() => Promise.resolve());
  accountEpoch.mockReturnValue(1);
  setContext.mockImplementation(() => Promise.resolve());
  contextState.mockReturnValue({
    context: { kind: 'personal' },
    revision: 1,
    organizations: [],
  });
  savedProjectOwner = { kind: 'personal' };
  registerInstalledItemHandlers();
});

function agentCall(
  host: CanopyInjectedToolRuntime = {
    requestUserAnswers: () => Promise.resolve([]),
    loadScriptOutput: () => Promise.resolve({ found: false, lines: [] }),
  },
): {
  scope: { workspaceId: string; worktreeId: string; chatId: string };
  host: CanopyInjectedToolRuntime;
} {
  return {
    scope: {
      workspaceId: 'project-1',
      worktreeId: 'worktree-1',
      chatId: 'chat-1',
    },
    host,
  };
}

it('binds agent reads and writes to the saved project owner, not the sidebar', async () => {
  const sidebarOrganization = {
    kind: 'organization' as const,
    organizationId: '11111111-1111-4111-8111-111111111111',
  };
  scope.mockReturnValue(sidebarOrganization);
  contextState.mockReturnValue({
    context: sidebarOrganization,
    revision: 4,
    organizations: [
      {
        id: sidebarOrganization.organizationId,
        name: 'Sidebar organization',
        role: 'MEMBER',
      },
    ],
  });
  const call = agentCall();

  await desktopInstalledItemsPort.listStatus(call);
  await desktopInstalledItemsPort.setStatus(
    {
      target: { kind: 'collection', collectionId: 'collection-1' },
      status: 'available',
    },
    call,
  );

  expect(listStatus).toHaveBeenCalledWith({ kind: 'personal' });
  expect(setStatus.mock.calls[0]?.[0]).toEqual({
    target: { kind: 'collection', collectionId: 'collection-1' },
    status: 'available',
    context: { kind: 'personal' },
  });
  const admission = setStatus.mock.calls[0]?.[1];
  expect(admission?.requestedScope).toEqual({ kind: 'personal' });
  expect(typeof admission?.validateCurrent).toBe('function');
});

it('refuses an agent uninstall when the saved owner changes during approval', async () => {
  const organization = {
    kind: 'organization' as const,
    organizationId: '11111111-1111-4111-8111-111111111111',
  };
  const host: CanopyInjectedToolRuntime = {
    requestUserAnswers: () => Promise.resolve([]),
    loadScriptOutput: () => Promise.resolve({ found: false, lines: [] }),
    authorizeInstalledItemUninstall: () => {
      savedProjectOwner = organization;
      return Promise.resolve(true);
    },
  };

  await expect(
    desktopInstalledItemsPort.uninstall(
      { target: { kind: 'collection', collectionId: 'collection-1' } },
      agentCall(host),
    ),
  ).rejects.toThrow('calling project owner changed');
  expect(uninstall).not.toHaveBeenCalled();
});

it('refuses an agent status read after its saved project owner changes', async () => {
  const organization = {
    kind: 'organization' as const,
    organizationId: '11111111-1111-4111-8111-111111111111',
  };
  listStatus.mockImplementationOnce(() => {
    savedProjectOwner = organization;
    return Promise.resolve({ items: [] });
  });

  await expect(
    desktopInstalledItemsPort.listStatus(agentCall()),
  ).rejects.toThrow('calling project owner changed');
  expect(listStatus).toHaveBeenCalledWith({ kind: 'personal' });
});

it('returns the main-issued account generation from workspace context GET and SET', async () => {
  accountEpoch.mockReturnValue(9);
  contextState.mockReturnValue({
    context: { kind: 'personal' },
    revision: 4,
    organizations: [],
  });
  registerWorkspaceContextHandlers();

  await expect(
    registered(IPC_CHANNELS.workspaceContextGet)(undefined),
  ).resolves.toEqual({
    context: { kind: 'personal' },
    revision: 4,
    organizations: [],
    accountEpoch: 9,
  });
  await expect(
    registered(IPC_CHANNELS.workspaceContextSet)(undefined, {
      context: { kind: 'personal' },
      expectedRevision: 4,
    }),
  ).resolves.toEqual({
    context: { kind: 'personal' },
    revision: 4,
    organizations: [],
    accountEpoch: 9,
  });
  expect(setContext).toHaveBeenCalledWith({ kind: 'personal' }, 4);
});

it('refuses a request when an account transition was already queued', async () => {
  scope.mockReturnValue({ kind: 'personal' });
  accountEpoch.mockReturnValue(1);
  whenIdle.mockImplementationOnce(() => {
    accountEpoch.mockReturnValue(2);
    return Promise.resolve();
  });

  await expect(
    registered(INSTALLED_ITEM_CHANNELS.SET_STATUS)(undefined, {
      target: { kind: 'collection', collectionId: 'personal-collection' },
      status: 'active',
      context: { kind: 'personal' },
    }),
  ).rejects.toThrow('signed-in account changed');
  expect(setStatus).not.toHaveBeenCalled();
});

it('preserves the legacy unscoped read when workspace scoping is unavailable', async () => {
  scope.mockReturnValue(undefined);

  await expect(
    registered(INSTALLED_ITEM_CHANNELS.LIST_STATUS)(undefined),
  ).resolves.toEqual({ items: [] });
  expect(listStatus).toHaveBeenCalledWith(null);
});

it('captures and revalidates the host scope for a legacy no-argument read', async () => {
  scope.mockReturnValue({ kind: 'personal' });
  listStatus.mockImplementationOnce(() => {
    accountEpoch.mockReturnValue(2);
    return Promise.resolve({ items: [] });
  });

  await expect(
    registered(INSTALLED_ITEM_CHANNELS.LIST_STATUS)(undefined),
  ).rejects.toThrow('signed-in account changed');
  expect(listStatus).toHaveBeenCalledWith({ kind: 'personal' });
});

it('binds a legacy no-argument read to the authority captured before loading the service', async () => {
  const organizationA = {
    kind: 'organization' as const,
    organizationId: '11111111-1111-4111-8111-111111111111',
  };
  const organizationB = {
    kind: 'organization' as const,
    organizationId: '22222222-2222-4222-8222-222222222222',
  };
  scope.mockReturnValue(organizationA);
  contextState.mockReturnValue({
    context: organizationA,
    revision: 1,
    organizations: [
      {
        id: organizationA.organizationId,
        name: 'Organization A',
        role: 'MEMBER',
      },
    ],
  });

  const result = registered(INSTALLED_ITEM_CHANNELS.LIST_STATUS)(undefined);
  queueMicrotask(() => {
    scope.mockReturnValue(organizationB);
    contextState.mockReturnValue({
      context: organizationB,
      revision: 2,
      organizations: [
        {
          id: organizationA.organizationId,
          name: 'Organization A',
          role: 'MEMBER',
        },
        {
          id: organizationB.organizationId,
          name: 'Organization B',
          role: 'MEMBER',
        },
      ],
    });
  });

  await expect(result).rejects.toThrow('workspace context changed');
  expect(listStatus).toHaveBeenCalledWith(organizationA);
});

it('fails closed for an explicit Personal read when workspace scoping is unavailable', async () => {
  scope.mockReturnValue(undefined);

  await expect(
    registered(INSTALLED_ITEM_CHANNELS.LIST_STATUS)(undefined, {
      context: { kind: 'personal' },
    }),
  ).rejects.toThrow('Current workspace scope could not be verified.');
  expect(listStatus).not.toHaveBeenCalled();
});

it('refuses a rendered scope read after its workspace revision is stale', async () => {
  scope.mockReturnValue({ kind: 'personal' });
  contextState.mockReturnValue({
    context: { kind: 'personal' },
    revision: 2,
    organizations: [],
  });

  await expect(
    registered(INSTALLED_ITEM_CHANNELS.LIST_STATUS)(undefined, {
      context: { kind: 'personal' },
      expectedWorkspaceRevision: 1,
    }),
  ).rejects.toThrow('workspace context changed');
  expect(listStatus).not.toHaveBeenCalled();
});

it.each([
  [
    INSTALLED_ITEM_CHANNELS.LIST_STATUS,
    { context: { kind: 'personal' }, expectedAccountEpoch: 0 },
    listStatus,
  ],
  [
    INSTALLED_ITEM_CHANNELS.SET_STATUS,
    {
      target: { kind: 'collection', collectionId: 'personal-collection' },
      status: 'available',
      context: { kind: 'personal' },
      expectedAccountEpoch: 0,
    },
    setStatus,
  ],
  [
    INSTALLED_ITEM_CHANNELS.UNINSTALL,
    {
      target: { kind: 'collection', collectionId: 'personal-collection' },
      context: { kind: 'personal' },
      expectedAccountEpoch: 0,
    },
    uninstall,
  ],
])(
  'refuses a scoped renderer request issued by an earlier account generation on %s',
  async (channel, request, call) => {
    scope.mockReturnValue({ kind: 'personal' });
    accountEpoch.mockReturnValue(1);

    await expect(registered(channel)(undefined, request)).rejects.toThrow(
      'signed-in account changed',
    );
    expect(call).not.toHaveBeenCalled();
    expect(whenIdle).not.toHaveBeenCalled();
  },
);

it.each([
  [
    INSTALLED_ITEM_CHANNELS.SET_STATUS,
    {
      target: { kind: 'collection', collectionId: 'legacy-collection' },
      status: 'available',
      expectedAccountEpoch: 0,
    },
    setStatus,
    'signed-in account changed',
  ],
  [
    INSTALLED_ITEM_CHANNELS.SET_STATUS,
    {
      target: { kind: 'collection', collectionId: 'legacy-collection' },
      status: 'available',
      expectedWorkspaceRevision: 0,
    },
    setStatus,
    'workspace context changed',
  ],
  [
    INSTALLED_ITEM_CHANNELS.UNINSTALL,
    {
      target: { kind: 'collection', collectionId: 'legacy-collection' },
      expectedAccountEpoch: 0,
    },
    uninstall,
    'signed-in account changed',
  ],
  [
    INSTALLED_ITEM_CHANNELS.UNINSTALL,
    {
      target: { kind: 'collection', collectionId: 'legacy-collection' },
      expectedWorkspaceRevision: 0,
    },
    uninstall,
    'workspace context changed',
  ],
])(
  'enforces supplied authority preconditions on legacy unscoped %s',
  async (channel, request, call, message) => {
    scope.mockReturnValue(undefined);

    await expect(registered(channel)(undefined, request)).rejects.toThrow(
      message,
    );
    expect(call).not.toHaveBeenCalled();
  },
);

it('revalidates a supplied account epoch at the terminal unscoped mutation boundary', async () => {
  scope.mockReturnValue(undefined);
  accountEpoch.mockReturnValue(1);
  setStatus.mockImplementationOnce(async (_request, admission) => {
    accountEpoch.mockReturnValue(2);
    await admission?.validateCurrent();
    return {
      success: true,
      removed: [],
      errors: [],
      snapshot: { items: [] },
    };
  });

  await expect(
    registered(INSTALLED_ITEM_CHANNELS.SET_STATUS)(undefined, {
      target: { kind: 'collection', collectionId: 'legacy-collection' },
      status: 'available',
      expectedAccountEpoch: 1,
    }),
  ).rejects.toThrow('signed-in account changed');
});

it('revalidates a legacy unscoped status write inside the service boundary', async () => {
  let enabled = false;
  scope.mockImplementation(() => (enabled ? { kind: 'personal' } : undefined));
  setStatus.mockImplementationOnce(async (_request, admission) => {
    enabled = true;
    await admission?.validateCurrent();
    return {
      success: true,
      removed: [],
      errors: [],
      snapshot: { items: [] },
    };
  });

  await expect(
    registered(INSTALLED_ITEM_CHANNELS.SET_STATUS)(undefined, {
      target: { kind: 'collection', collectionId: 'legacy-collection' },
      status: 'available',
    }),
  ).rejects.toThrow('Workspace scoping changed');
});

it('revalidates a legacy unscoped uninstall inside the service boundary', async () => {
  let enabled = false;
  scope.mockImplementation(() => (enabled ? { kind: 'personal' } : undefined));
  uninstall.mockImplementationOnce(async (_request, admission) => {
    enabled = true;
    await admission?.validateCurrent();
    return {
      success: true,
      removed: [],
      errors: [],
      snapshot: { items: [] },
    };
  });

  await expect(
    registered(INSTALLED_ITEM_CHANNELS.UNINSTALL)(undefined, {
      target: { kind: 'collection', collectionId: 'legacy-collection' },
    }),
  ).rejects.toThrow('Workspace scoping changed');
});

it('revalidates and forwards an explicit Personal status write', async () => {
  scope.mockReturnValue({ kind: 'personal' });
  const request = {
    target: { kind: 'collection', collectionId: 'personal-collection' },
    status: 'available',
    context: { kind: 'personal' },
  } as const;

  await expect(
    registered(INSTALLED_ITEM_CHANNELS.SET_STATUS)(undefined, request),
  ).resolves.toMatchObject({ success: true });
  expect(setStatus).toHaveBeenCalledTimes(1);
  const [forwardedRequest, admission] = setStatus.mock.calls[0] ?? [];
  expect(forwardedRequest).toEqual(request);
  expect(typeof admission?.validateCurrent).toBe('function');
  expect(whenIdle).toHaveBeenCalledTimes(2);
});

it('captures the current Personal scope for a legacy contextless status write', async () => {
  scope.mockReturnValue({ kind: 'personal' });
  const request = {
    target: { kind: 'collection', collectionId: 'personal-collection' },
    status: 'available',
  } as const;

  await expect(
    registered(INSTALLED_ITEM_CHANNELS.SET_STATUS)(undefined, request),
  ).resolves.toMatchObject({ success: true });
  const [forwardedRequest, admission] = setStatus.mock.calls[0] ?? [];
  expect(forwardedRequest).toEqual({
    ...request,
    context: { kind: 'personal' },
  });
  expect(typeof admission?.validateCurrent).toBe('function');
});

it('preserves the legacy contextless status write when workspace scoping is unavailable', async () => {
  scope.mockReturnValue(undefined);
  const request = {
    target: { kind: 'collection', collectionId: 'legacy-collection' },
    status: 'available',
  } as const;

  await expect(
    registered(INSTALLED_ITEM_CHANNELS.SET_STATUS)(undefined, request),
  ).resolves.toMatchObject({ success: true });
  const [forwardedRequest, admission] = setStatus.mock.calls[0] ?? [];
  expect(forwardedRequest).toEqual(request);
  expect(admission?.requestedScope).toBe(null);
  expect(typeof admission?.validateCurrent).toBe('function');
});

it.each([
  [
    INSTALLED_ITEM_CHANNELS.SET_STATUS,
    {
      target: { kind: 'collection', collectionId: 'legacy-collection' },
      status: 'available',
    },
    setStatus,
  ],
  [
    INSTALLED_ITEM_CHANNELS.UNINSTALL,
    { target: { kind: 'collection', collectionId: 'legacy-collection' } },
    uninstall,
  ],
])(
  'refuses a legacy unscoped mutation when workspace scoping turns on during admission on %s',
  async (channel, request, call) => {
    let enabled = false;
    scope.mockImplementation(() =>
      enabled ? { kind: 'personal' } : undefined,
    );
    whenIdle.mockImplementationOnce(() => {
      enabled = true;
      return Promise.resolve();
    });

    await expect(registered(channel)(undefined, request)).rejects.toThrow(
      'Workspace scoping changed',
    );
    expect(call).not.toHaveBeenCalled();
  },
);

it('refuses the transition when the account epoch changes after admission', async () => {
  scope.mockReturnValue({ kind: 'personal' });
  accountEpoch.mockReturnValueOnce(1).mockReturnValue(2);

  await expect(
    registered(INSTALLED_ITEM_CHANNELS.SET_STATUS)(undefined, {
      target: { kind: 'collection', collectionId: 'personal-collection' },
      status: 'active',
      context: { kind: 'personal' },
    }),
  ).rejects.toThrow('signed-in account changed');
});

it('does not apply the Desktop revision fence to an explicit Portal scope', async () => {
  scope.mockReturnValue({ kind: 'personal' });
  setStatus.mockImplementationOnce(async (_request, admission) => {
    contextState.mockReturnValue({
      context: { kind: 'personal' },
      revision: 2,
      organizations: [],
    });
    await admission?.validateCurrent();
    return {
      success: true,
      removed: [],
      errors: [],
      snapshot: { items: [] },
    };
  });

  await expect(
    registered(INSTALLED_ITEM_CHANNELS.SET_STATUS)(undefined, {
      target: { kind: 'collection', collectionId: 'personal-collection' },
      status: 'active',
      context: { kind: 'personal' },
    }),
  ).resolves.toMatchObject({ success: true });
});

it('keeps the Desktop revision fence for a host-derived legacy scope', async () => {
  scope.mockReturnValue({ kind: 'personal' });
  setStatus.mockImplementationOnce(async (_request, admission) => {
    contextState.mockReturnValue({
      context: { kind: 'personal' },
      revision: 2,
      organizations: [],
    });
    await admission?.validateCurrent();
    return {
      success: true,
      removed: [],
      errors: [],
      snapshot: { items: [] },
    };
  });

  await expect(
    registered(INSTALLED_ITEM_CHANNELS.SET_STATUS)(undefined, {
      target: { kind: 'collection', collectionId: 'personal-collection' },
      status: 'active',
    }),
  ).rejects.toThrow('workspace context changed');
});

it.each([
  [
    INSTALLED_ITEM_CHANNELS.SET_STATUS,
    {
      target: { kind: 'collection', collectionId: 'personal-collection' },
      status: 'available',
      context: { kind: 'personal' },
      expectedWorkspaceRevision: 1,
    },
    setStatus,
  ],
  [
    INSTALLED_ITEM_CHANNELS.UNINSTALL,
    {
      target: { kind: 'collection', collectionId: 'personal-collection' },
      context: { kind: 'personal' },
      expectedWorkspaceRevision: 1,
    },
    uninstall,
  ],
])('refuses stale rendered mutations on %s', async (channel, request, call) => {
  scope.mockReturnValue({ kind: 'personal' });
  contextState.mockReturnValue({
    context: { kind: 'personal' },
    revision: 2,
    organizations: [],
  });

  await expect(registered(channel)(undefined, request)).rejects.toThrow(
    'workspace context changed',
  );
  expect(call).not.toHaveBeenCalled();
});

it('binds every Desktop source operation to its rendered scope and account epoch', async () => {
  const list = jest.fn(() => Promise.resolve({ items: [] }));
  const mutate = jest.fn(() =>
    Promise.resolve({
      success: true as const,
      removed: [],
      errors: [],
      snapshot: { items: [] },
    }),
  );
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      installedItems: {
        listStatus: list,
        setStatus: mutate,
        uninstall: mutate,
        onChanged: (): (() => void) => () => undefined,
      },
    },
  });
  try {
    const [{ desktopInstalledItemSource }, { useWorkspaceContextStore }] =
      await Promise.all([
        import('../../../renderer/src/hooks/useDesktopInstalledItemStatuses'),
        import('../../../renderer/src/stores/workspaceContextStore'),
      ]);
    const context = {
      kind: 'organization' as const,
      organizationId: '11111111-1111-4111-8111-111111111111',
    };
    const sourceKey = JSON.stringify([context, 7]);
    useWorkspaceContextStore.setState((current) => ({
      ...current,
      state: { ...current.state, context },
      accountEpoch: 0,
      mainAccountEpoch: 7,
      pendingSwitches: 0,
    }));
    const source = desktopInstalledItemSource(context, 12, 7, sourceKey);
    if (!source) throw new Error('Missing Desktop installed-item source');

    await source.listStatus();
    await source.setStatus({
      target: { kind: 'collection', collectionId: 'collection-1' },
      status: 'available',
    });
    await source.uninstall({
      target: { kind: 'collection', collectionId: 'collection-1' },
    });
    expect(list).toHaveBeenCalledWith({
      context,
      expectedWorkspaceRevision: 12,
      expectedAccountEpoch: 7,
    });
    expect(mutate).toHaveBeenNthCalledWith(1, {
      target: { kind: 'collection', collectionId: 'collection-1' },
      status: 'available',
      context,
      expectedWorkspaceRevision: 12,
      expectedAccountEpoch: 7,
    });
    expect(mutate).toHaveBeenNthCalledWith(2, {
      target: { kind: 'collection', collectionId: 'collection-1' },
      context,
      expectedWorkspaceRevision: 12,
      expectedAccountEpoch: 7,
    });

    useWorkspaceContextStore.getState().applyBroadcast({
      context,
      revision: 12,
      organizations: [],
      accountEpoch: 8,
      reason: 'organizations',
    });
    await expect(
      source.setStatus({
        target: { kind: 'collection', collectionId: 'collection-1' },
        status: 'active',
      }),
    ).rejects.toThrow('workspace scope changed');
    expect(mutate).toHaveBeenCalledTimes(2);
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
  }
});

it('hydrates and keeps the newest main-issued account generation', async () => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      api: {
        workspaceContext: {
          get: () =>
            Promise.resolve({
              context: { kind: 'personal' as const },
              revision: 4,
              organizations: [],
              accountEpoch: 9,
            }),
        },
      },
    },
  });
  try {
    const { useWorkspaceContextStore } =
      await import('../../../renderer/src/stores/workspaceContextStore');
    useWorkspaceContextStore.setState((current) => ({
      ...current,
      hydrated: false,
      accountEpoch: 0,
      mainAccountEpoch: null,
      appliedGeneration: 0,
      state: {
        context: { kind: 'personal' },
        revision: 0,
        organizations: [],
      },
    }));

    await useWorkspaceContextStore.getState().hydrate();
    expect(useWorkspaceContextStore.getState()).toMatchObject({
      accountEpoch: 0,
      mainAccountEpoch: 9,
      state: { revision: 4 },
    });

    useWorkspaceContextStore.getState().applyBroadcast({
      context: { kind: 'personal' },
      revision: 4,
      organizations: [],
      accountEpoch: 10,
      reason: 'organizations',
    });
    useWorkspaceContextStore.getState().applyBroadcast({
      context: { kind: 'personal' },
      revision: 4,
      organizations: [],
      accountEpoch: 9,
      reason: 'organizations',
    });
    expect(useWorkspaceContextStore.getState().mainAccountEpoch).toBe(10);
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
  }
});

it('uses the legacy request shape while Desktop workspace scoping is off', async () => {
  const list = jest.fn(() => Promise.resolve({ items: [] }));
  const mutate = jest.fn(() =>
    Promise.resolve({
      success: true as const,
      removed: [],
      errors: [],
      snapshot: { items: [] },
    }),
  );
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      installedItems: {
        listStatus: list,
        setStatus: mutate,
        uninstall: mutate,
        onChanged: (): (() => void) => () => undefined,
      },
    },
  });
  try {
    const [
      { desktopInstalledItemSource },
      { useWorkspaceContextStore },
      { useFeatureFlagsStore },
      { CLIENT_FEATURE_FLAGS },
    ] = await Promise.all([
      import('../../../renderer/src/hooks/useDesktopInstalledItemStatuses'),
      import('../../../renderer/src/stores/workspaceContextStore'),
      import('../../../renderer/src/stores/featureFlagsStore'),
      import('@canopy/protocol/feature-flags'),
    ]);
    useFeatureFlagsStore.setState((current) => ({
      snapshot: {
        ...current.snapshot,
        values: {
          ...current.snapshot.values,
          [CLIENT_FEATURE_FLAGS.canopyOrgProjectsEnabled.key]: false,
        },
      },
      ipcSnapshot: current.ipcSnapshot,
      core: current.core,
    }));
    useWorkspaceContextStore.setState((current) => ({
      ...current,
      accountEpoch: 7,
      pendingSwitches: 0,
    }));
    const sourceKey = JSON.stringify([null, 7]);
    const source = desktopInstalledItemSource(
      undefined,
      undefined,
      7,
      sourceKey,
    );
    if (!source) throw new Error('Missing Desktop installed-item source');

    await source.listStatus();
    await source.setStatus({
      target: { kind: 'collection', collectionId: 'collection-1' },
      status: 'available',
    });
    await source.uninstall({
      target: { kind: 'collection', collectionId: 'collection-1' },
    });

    expect(list).toHaveBeenCalledWith();
    expect(mutate).toHaveBeenNthCalledWith(1, {
      target: { kind: 'collection', collectionId: 'collection-1' },
      status: 'available',
    });
    expect(mutate).toHaveBeenNthCalledWith(2, {
      target: { kind: 'collection', collectionId: 'collection-1' },
    });
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
  }
});

it('refuses a legacy contextless transition when its captured account epoch changes', async () => {
  scope.mockReturnValue({ kind: 'personal' });
  accountEpoch.mockReturnValueOnce(1).mockReturnValue(2);

  await expect(
    registered(INSTALLED_ITEM_CHANNELS.SET_STATUS)(undefined, {
      target: { kind: 'collection', collectionId: 'personal-collection' },
      status: 'active',
    }),
  ).rejects.toThrow('signed-in account changed');
});

it('forwards the explicit scope and admission guard to uninstall', async () => {
  scope.mockReturnValue({ kind: 'personal' });
  const request = {
    target: { kind: 'collection', collectionId: 'personal-collection' },
    context: { kind: 'personal' },
  } as const;

  await expect(
    registered(INSTALLED_ITEM_CHANNELS.UNINSTALL)(undefined, request),
  ).resolves.toMatchObject({ success: true });
  expect(uninstall).toHaveBeenCalledTimes(1);
  const [forwardedRequest, admission] = uninstall.mock.calls[0] ?? [];
  expect(forwardedRequest).toEqual(request);
  expect(typeof admission?.validateCurrent).toBe('function');
});

it('captures the current Personal scope for a legacy contextless uninstall', async () => {
  scope.mockReturnValue({ kind: 'personal' });
  const request = {
    target: { kind: 'collection', collectionId: 'personal-collection' },
  } as const;

  await expect(
    registered(INSTALLED_ITEM_CHANNELS.UNINSTALL)(undefined, request),
  ).resolves.toMatchObject({ success: true });
  const [forwardedRequest, admission] = uninstall.mock.calls[0] ?? [];
  expect(forwardedRequest).toEqual({
    ...request,
    context: { kind: 'personal' },
  });
  expect(typeof admission?.validateCurrent).toBe('function');
});

it('preserves the legacy contextless uninstall when workspace scoping is unavailable', async () => {
  scope.mockReturnValue(undefined);
  const request = {
    target: { kind: 'collection', collectionId: 'legacy-collection' },
  } as const;

  await expect(
    registered(INSTALLED_ITEM_CHANNELS.UNINSTALL)(undefined, request),
  ).resolves.toMatchObject({ success: true });
  const [forwardedRequest, admission] = uninstall.mock.calls[0] ?? [];
  expect(forwardedRequest).toEqual(request);
  expect(admission?.requestedScope).toBe(null);
  expect(typeof admission?.validateCurrent).toBe('function');
});

it('refuses a legacy contextless uninstall when its captured account epoch changes', async () => {
  scope.mockReturnValue({ kind: 'personal' });
  accountEpoch.mockReturnValueOnce(1).mockReturnValue(2);

  await expect(
    registered(INSTALLED_ITEM_CHANNELS.UNINSTALL)(undefined, {
      target: { kind: 'collection', collectionId: 'personal-collection' },
    }),
  ).rejects.toThrow('signed-in account changed');
});
