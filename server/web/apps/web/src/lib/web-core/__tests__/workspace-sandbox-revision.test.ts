// A cloud project's egress hosts and host settings are guarded by the project
// revision, as its name and colour are (CAN-7053): each save of them moves the
// revision, so a second writer at the revision it read is refused and writes
// nothing. Runs `core.workspace.update` through the real settings service over
// an in-memory store whose conditional update keeps Postgres's semantics.
jest.mock('server-only', () => ({}));
jest.mock('@/lib/auth', () => ({}));

interface Row {
  id: number;
  externalId: string;
  accountId: number;
  name: string;
  color: string | null;
  revision: number;
  hostModeEnabled: boolean;
  hostPorts: number[];
  egressAllowedHosts: string[];
}

const mockStore: { row: Row; writes: number } = {
  row: {} as Row,
  writes: 0,
};

function mockStoredRow(): Record<string, unknown> {
  const row = mockStore.row;
  return {
    ...row,
    description: null,
    defaultModelDefinitionId: null,
    deletionRetentionDays: 30,
    defaultAgentInstructions: null,
    defaultPluginSelections: null,
    defaultPluginSelectionsRevision: 0,
    starterPrompts: null,
    startPage: null,
    seededFromBlueprintExternalId: null,
    sharedTemplateExternalId: null,
    sharedTemplateContentHash: null,
    createdAt: new Date('2026-11-01T00:00:00.000Z'),
    executionKind: 'COWORK',
    coreSandboxId: null,
    hostPortsSyncPending: false,
    archivedAt: null,
    purgedAt: null,
    account: { id: row.accountId, userId: 7, coreContextAccountId: 'acct' },
    ownerOrganization: null,
    repositories: [],
  };
}

function mockApply(data: Record<string, unknown>): void {
  const row = mockStore.row;
  for (const [key, value] of Object.entries(data)) {
    if (key === 'revision') {
      row.revision += (value as { increment: number }).increment;
      continue;
    }
    (row as unknown as Record<string, unknown>)[key] = value;
  }
  mockStore.writes += 1;
}

jest.mock('@/lib/prisma', () => {
  const cloudWorkspace = {
    findUnique: async () => mockStoredRow(),
    findUniqueOrThrow: async () => mockStoredRow(),
    update: async ({ data }: { data: Record<string, unknown> }) => {
      mockApply(data);
      return mockStoredRow();
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: { id: number; revision: number };
      data: Record<string, unknown>;
    }) => {
      if (
        where.id !== mockStore.row.id ||
        where.revision !== mockStore.row.revision
      )
        return { count: 0 };
      mockApply(data);
      return { count: 1 };
    },
  };
  const tx = {
    cloudWorkspace,
    cloudWorktreeCombine: { findFirst: async () => null },
    $queryRaw: async () => [],
  };
  return {
    prisma: {
      ...tx,
      $transaction: async (run: (client: typeof tx) => Promise<unknown>) =>
        run(tx),
    },
  };
});

import {
  DEFAULT_DEPS,
  updateWebCoreWorkspace,
  type WebCoreWorkspaceCommandDeps,
} from '../workspace-commands';
import { webCoreTestSession } from './outcome';

const SESSION = webCoreTestSession(7);
const PROJECT = '00000000-0000-4000-8000-0000000000a7';

function reset(): void {
  mockStore.row = {
    id: 41,
    externalId: PROJECT,
    accountId: 9,
    name: 'Notes',
    color: '#336699',
    revision: 3,
    hostModeEnabled: false,
    hostPorts: [],
    egressAllowedHosts: ['old.example.com'],
  };
  mockStore.writes = 0;
}

const deps = {
  ...DEFAULT_DEPS,
  readWorkspace: async () => ({
    workspaceId: PROJECT,
    name: mockStore.row.name,
    kind: 'cowork',
    repositorySources: [],
    settings: {},
    revision: mockStore.row.revision,
  }),
  withIdempotency: async (
    _session: unknown,
    operation: { readonly result: { parse: (value: unknown) => unknown } },
    _key: unknown,
    _params: unknown,
    run: () => Promise<unknown>,
  ) => operation.result.parse(await run()),
} as unknown as WebCoreWorkspaceCommandDeps;

const update = (
  expectedRevision: number,
  patch: Record<string, unknown>,
  key: string,
) =>
  updateWebCoreWorkspace(
    SESSION,
    {
      workspaceId: PROJECT,
      expectedRevision,
      patch,
      _meta: { idempotencyKey: key },
    },
    deps,
  );

describe("a cloud project's sandbox settings move its revision (CAN-7053)", () => {
  beforeEach(reset);

  it('refuses a second sandbox-only writer at the revision it read, and it writes nothing', async () => {
    // Two clients read the project at revision 3. The web saves its egress
    // hosts first.
    await update(3, { egressAllowedHosts: ['web.example.com'] }, 'web');
    expect(mockStore.row.revision).toBe(4);
    const before = { ...mockStore.row, writes: mockStore.writes };

    // The desktop's draft, from revision 3, changes only sandbox fields.
    for (const patch of [
      { egressAllowedHosts: ['desktop.example.com'] },
      { hostModeEnabled: true },
      { hostPorts: [3000] },
    ])
      await expect(
        update(3, patch, `desktop-${Object.keys(patch)[0]}`),
      ).rejects.toMatchObject({
        payload: { kind: 'conflict', code: 'core.workspace.revisionConflict' },
      });
    expect({ ...mockStore.row, writes: mockStore.writes }).toEqual(before);
    expect(mockStore.row.egressAllowedHosts).toEqual(['web.example.com']);
  });

  it('a name save at the revision from before a sandbox edit is refused once, then lands at the current one', async () => {
    await update(3, { hostModeEnabled: true, hostPorts: [3000] }, 'host');
    expect(mockStore.row.revision).toBe(4);

    await expect(
      update(3, { name: 'Renamed' }, 'rename-stale'),
    ).rejects.toMatchObject({
      payload: { code: 'core.workspace.revisionConflict' },
    });
    expect(mockStore.row.name).toBe('Notes');

    await update(4, { name: 'Renamed' }, 'rename');
    expect(mockStore.row).toMatchObject({
      name: 'Renamed',
      revision: 5,
      hostModeEnabled: true,
      hostPorts: [3000],
    });
  });
});
