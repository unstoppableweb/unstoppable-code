/**
 * A sign-in a browser can't run (CAN-6226). The desktop opens an added
 * account's sign-in page in the person's browser and polls the pending
 * connection; when that browser is signed in to an account that isn't
 * active, owes two-factor verification or didn't start the flow, the page
 * must end the flow and record why, or the desktop waits out its timeout
 * and the person retries into duplicate rows. The page answers with the
 * usual completion page, never the session check's JSON, and reports only
 * to the tab whose attempt it ended.
 */
import { MCP_COMPLETION_DATA_ID } from '../completion-page';

interface MockFlow {
  id: number;
  state: string;
  userId: number;
  serverKey: string;
  connectionId: number;
  connectionVersion: number;
  consumedAt: Date | null;
  expiresAt: Date;
  returnTo: string | null;
  authorizationUrl: string | null;
}

interface MockConnection {
  id: number;
  externalId: string;
  userId: number;
  serverKey: string;
  configId: string;
  kind: 'CURATED' | 'CUSTOM';
  clientRegistrationId: number | null;
  version: number;
  status: string;
  displayName: string;
  lastError: string | null;
}

const mockDb: { flows: MockFlow[]; connections: MockConnection[] } = {
  flows: [],
  connections: [],
};
let mockSession:
  | { ok: true; user: { id: number } }
  | { ok: false; reason: 'inactive' | 'two_factor'; status: number } = {
  ok: false,
  reason: 'inactive',
  status: 403,
};

function mockMatches(flow: MockFlow, where: Record<string, unknown>): boolean {
  if (where.id !== undefined && where.id !== flow.id) return false;
  if (
    where.connectionId !== undefined &&
    where.connectionId !== flow.connectionId
  )
    return false;
  if (where.state !== undefined && where.state !== flow.state) return false;
  if ('consumedAt' in where && where.consumedAt === null && flow.consumedAt)
    return false;
  const expiry = where.expiresAt;
  if (
    expiry &&
    typeof expiry === 'object' &&
    'gt' in expiry &&
    expiry.gt instanceof Date &&
    flow.expiresAt <= expiry.gt
  )
    return false;
  return true;
}

function mockConnectionMatches(
  row: MockConnection,
  where: Record<string, unknown>,
): boolean {
  for (const [key, value] of Object.entries(where)) {
    const actual: unknown = Reflect.get(row, key);
    if (value && typeof value === 'object' && 'not' in value) {
      if (actual === value.not) return false;
    } else if (actual !== value) return false;
  }
  return true;
}

jest.mock('@/lib/prisma', () => {
  const client = {
    // Rolls back what the work wrote when it throws, as a transaction does.
    $transaction: async (work: (tx: unknown) => Promise<unknown>) => {
      const snapshot = structuredClone(mockDb);
      try {
        return await work(client);
      } catch (error) {
        mockDb.flows = snapshot.flows;
        mockDb.connections = snapshot.connections;
        throw error;
      }
    },
    $executeRaw: async () => 0,
    mcpOAuthPendingFlow: {
      findUnique: async ({ where }: { where: { state: string } }) => {
        const flow = mockDb.flows.find((row) => row.state === where.state);
        if (!flow) return null;
        const connection = mockDb.connections.find(
          (row) => row.id === flow.connectionId,
        );
        return { ...flow, connection };
      },
      deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
        const before = mockDb.flows.length;
        mockDb.flows = mockDb.flows.filter((row) => !mockMatches(row, where));
        return { count: before - mockDb.flows.length };
      },
    },
    mcpConnection: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        mockDb.connections.find((row) => mockConnectionMatches(row, where)) ??
        null,
      findUnique: async ({ where }: { where: { id: number } }) =>
        mockDb.connections.find((row) => row.id === where.id) ?? null,
      updateMany: async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: { lastError: string };
      }) => {
        const rows = mockDb.connections.filter((row) =>
          mockConnectionMatches(row, where),
        );
        for (const row of rows) row.lastError = data.lastError;
        return { count: rows.length };
      },
      deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
        const before = mockDb.connections.length;
        mockDb.connections = mockDb.connections.filter(
          (row) => !mockConnectionMatches(row, where),
        );
        return { count: before - mockDb.connections.length };
      },
    },
  };
  return { prisma: client };
});
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/canopy-api-auth', () => ({
  getCurrentCanopyApiUser: async () => ({ ok: true, user: { id: 1 } }),
}));
jest.mock('@/lib/brand', () => ({ requireBrandForRequest: async () => null }));
jest.mock('@/lib/feature-flags/context', () => ({
  buildBrowserUserFeatureFlagContext: async () => ({}),
}));
jest.mock('@/lib/feature-flags/mcp-account-connections', () => ({
  isMcpAccountConnectionsEnabledFor: async () => true,
}));
jest.mock('@/lib/request-origin', () => ({
  getRequestOrigin: async () => new URL('https://canopy.test'),
}));
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () =>
    mockSession.ok
      ? mockSession
      : {
          ok: false,
          reason: mockSession.reason,
          response: Response.json(
            { error: 'User account is not active' },
            { status: mockSession.status },
          ),
        },
}));

import { GET as authorize } from '@/app/api/mcp-connections/authorize/route';
import { POST as abandon } from '@/app/api/v1/mcp-connections/[id]/abandon/route';
import { refusePendingFlow, removeConnection } from '../service';

const STATE = 'S'.repeat(43);
const ATTEMPT = 'attempt_0123456789abcdef';

function seed({ attempt }: { attempt?: string } = {}): void {
  mockDb.connections = [
    {
      id: 99,
      externalId: 'b5d4c7a2-1f3e-4c55-9a1b-0d6f2e8c4a10',
      userId: 1,
      serverKey: 'slack',
      configId: 'default',
      kind: 'CURATED',
      clientRegistrationId: null,
      version: 3,
      status: 'PENDING',
      displayName: 'Acme workspace Slack',
      lastError: null,
    },
  ];
  mockDb.flows = [
    {
      id: 7,
      state: STATE,
      userId: 1,
      serverKey: 'slack',
      connectionId: 99,
      connectionVersion: 3,
      consumedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
      returnTo:
        attempt === undefined
          ? '/chat/owner-only'
          : `/chat/owner-only?mcp_attempt=${attempt}`,
      authorizationUrl: 'https://provider.test/authorize',
    },
  ];
}

async function openSignInPage(state = STATE): Promise<{
  response: Response;
  body: string;
  data: { message: unknown; next: string; stay?: boolean };
}> {
  const response = await authorize(
    new Request(
      `https://canopy.test/api/mcp-connections/authorize?state=${state}`,
    ),
  );
  const body = await response.text();
  const json = new RegExp(
    `<script[^>]*id="${MCP_COMPLETION_DATA_ID}"[^>]*>([^<]*)</script>`,
  ).exec(body)?.[1];
  if (json === undefined) throw new Error('No completion data on the page.');
  const data: { message: unknown; next: string; stay?: boolean } =
    JSON.parse(json);
  return { response, body, data };
}

describe('a sign-in the browser can’t run (CAN-6226)', () => {
  beforeEach(() => {
    mockSession = { ok: false, reason: 'inactive', status: 403 };
  });

  it('ends the flow for an inactive account and shows the completion page', async () => {
    seed();
    const { response, body, data } = await openSignInPage();
    expect(response.headers.get('content-type') ?? '').toContain('text/html');
    expect(body).not.toContain('User account is not active');
    // The desktop's poll reads this and stops at once. The owner learns only
    // that the browser's account couldn't continue, not why.
    expect(mockDb.connections[0]?.lastError).toBe('browser_account_refused');
    expect(mockDb.flows).toHaveLength(0);
    // A desktop flow names no attempt, so no other tab is told.
    expect(data.message).toBeNull();
    // Never where the owner's flow returns to.
    expect(data.next).not.toContain('owner-only');
    // Only this browser's page says why, and it stays open to say it.
    expect(data.next).toContain('mcp_error=account_inactive');
    expect(body).toContain('isn’t active');
    expect(data.stay).toBe(true);
    expect(body).not.toContain('Acme workspace Slack');
  });

  it('ends the flow when two-factor verification is still owed', async () => {
    seed();
    mockSession = { ok: false, reason: 'two_factor', status: 403 };
    const { data } = await openSignInPage();
    expect(mockDb.connections[0]?.lastError).toBe('browser_account_refused');
    expect(data.next).toContain('mcp_error=two_factor_required');
  });

  it('ends the flow for another account and reports only to its attempt', async () => {
    seed({ attempt: ATTEMPT });
    mockSession = { ok: true, user: { id: 2 } };
    const { data, body } = await openSignInPage();
    expect(mockDb.connections[0]?.lastError).toBe('account_mismatch');
    // Not the owner's name for the connection.
    expect(body).not.toContain('Acme workspace Slack');
    expect(mockDb.flows).toHaveLength(0);
    expect(data.message).toMatchObject({
      outcome: 'error',
      code: 'account_mismatch',
      server: 'slack',
      attemptId: ATTEMPT,
    });
  });

  it('posts nothing for a state that ends no flow', async () => {
    seed({ attempt: ATTEMPT });
    const { data } = await openSignInPage('U'.repeat(43));
    expect(data.message).toBeNull();
    expect(mockDb.flows).toHaveLength(1);
    expect(mockDb.connections[0]?.lastError).toBeNull();
  });

  it('never spends a flow a retry moved to a new state', async () => {
    seed();
    const flow = mockDb.flows[0];
    if (!flow) throw new Error('No flow seeded.');
    // The retry without the account chooser rotates the row's state after
    // the refusal looked it up by the old one.
    const findUnique = jest.requireMock<{
      prisma: {
        mcpOAuthPendingFlow: {
          findUnique: (args: unknown) => Promise<unknown>;
        };
      };
    }>('@/lib/prisma').prisma.mcpOAuthPendingFlow;
    const lookup = findUnique.findUnique;
    findUnique.findUnique = async (args: unknown) => {
      const found = await lookup(args);
      flow.state = 'R'.repeat(43);
      return found;
    };
    try {
      await expect(
        refusePendingFlow({ state: STATE, code: 'account_inactive' }),
      ).resolves.toBeNull();
    } finally {
      findUnique.findUnique = lookup;
    }
    expect(mockDb.flows).toHaveLength(1);
    expect(flow.consumedAt).toBeNull();
    expect(mockDb.connections[0]?.lastError).toBeNull();
  });
});

describe('a sign-in’s own cleanup (CAN-6226)', () => {
  const owner = { id: 1 } as const;

  it('removes an added account that never connected', async () => {
    seed();
    await removeConnection(
      owner as never,
      mockDb.connections[0]?.externalId ?? '',
      {
        unlessConnected: true,
      },
    );
    expect(mockDb.connections).toHaveLength(0);
  });

  it('keeps an account that connected before the cleanup ran', async () => {
    seed();
    const row = mockDb.connections[0];
    if (!row) throw new Error('No connection seeded.');
    row.status = 'CONNECTED';
    await expect(
      removeConnection(owner as never, row.externalId, {
        unlessConnected: true,
      }),
    ).rejects.toMatchObject({ code: 'connection_connected' });
    expect(mockDb.connections).toHaveLength(1);
  });
});

describe('the cleanup route (CAN-6226)', () => {
  async function abandonConnection(id: string): Promise<Response> {
    return abandon(
      new Request(`https://canopy.test/api/v1/mcp-connections/${id}/abandon`, {
        method: 'POST',
      }),
      { params: Promise.resolve({ id }) },
    );
  }

  it('removes an added account that never connected', async () => {
    seed();
    const response = await abandonConnection(
      mockDb.connections[0]?.externalId ?? '',
    );
    expect(response.status).toBe(200);
    expect(mockDb.connections).toHaveLength(0);
  });

  it('refuses for an account that connected, keeping it', async () => {
    seed();
    const row = mockDb.connections[0];
    if (!row) throw new Error('No connection seeded.');
    row.status = 'CONNECTED';
    const response = await abandonConnection(row.externalId);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: 'connection_connected',
    });
    expect(mockDb.connections).toHaveLength(1);
  });
});
