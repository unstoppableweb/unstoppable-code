/**
 * Pause and Resume for a Slack link from Settings → Connections (CAN-9004),
 * `account.slack.link.pause` (`PUT /api/v1/settings/slack-links/:id/paused`).
 *
 * Pausing a link pauses its own "Slack" connection, the transition External
 * agents ran before the design review moved it here, so the mention resolver
 * refuses a paused link's mentions and the link keeps its computer. Only the
 * caller's own active link can change; the path names the link and the body
 * can't name another. Pausing works while the Slack gate is off, like
 * Disconnect, so a person can always stop Slack; resuming needs the gate. A
 * break lets one person pause or resume another's link, or turns Slack back
 * on for an account it was switched off for.
 */
import {
  handleSlackLinkPause,
  setAccountSlackLinkPaused,
} from '@/lib/settings/slack-link-pause';

const OWNER = 7;
const LINK_ID = '7b0c9d1e-2f3a-4b5c-8d6e-0f1a2b3c4d5e';
const OTHER_LINK_ID = '0e9d8c7b-6a5f-4e3d-9c2b-1a0f9e8d7c6b';
const CONNECTION_ID = 'conn-ext-1';

interface StoredLink {
  readonly externalId: string;
  readonly userId: number;
  readonly unlinkedAt: Date | null;
  readonly agentConnection: {
    readonly externalId: string;
    readonly userId: number;
    status: 'ACTIVE' | 'PAUSED' | 'REVOKED' | 'EXPIRED';
    revision: number;
  };
}

let mockLinks: StoredLink[] = [];
let mockSlackOffered = true;
let mockSession: unknown;
const mockTransitions: {
  readonly kind: 'pause' | 'resume';
  readonly input: unknown;
}[] = [];
let mockTransitionError: string | null = null;

jest.mock('@/lib/logger', () => {
  const make = (): Record<string, unknown> => ({
    warn: () => undefined,
    info: () => undefined,
    error: () => undefined,
    debug: () => undefined,
    child: () => make(),
  });
  return { loggerFor: () => make(), logger: make() };
});
jest.mock('@/lib/prisma', () => ({
  prisma: {
    channelAccountLink: {
      findFirst: async (args: {
        where: {
          channel: 'slack';
          externalId: string;
          userId: number;
          unlinkedAt: null;
        };
      }) =>
        mockLinks.find(
          (link) =>
            args.where.channel === 'slack' &&
            link.externalId === args.where.externalId &&
            link.userId === args.where.userId &&
            link.unlinkedAt === null,
        ) ?? null,
    },
  },
}));
jest.mock('@/lib/oauth-server/connections', () => {
  const transition =
    (kind: 'pause' | 'resume') =>
    async (input: {
      connectionExternalId: string;
      expectedRevision: number;
    }) => {
      mockTransitions.push({ kind, input });
      if (mockTransitionError !== null)
        return { ok: false, error: mockTransitionError };
      const link = mockLinks.find(
        (candidate) =>
          candidate.agentConnection.externalId === input.connectionExternalId,
      );
      if (link === undefined) return { ok: false, error: 'not_found' };
      if (link.agentConnection.revision !== input.expectedRevision)
        return { ok: false, error: 'conflict' };
      link.agentConnection.status = kind === 'pause' ? 'PAUSED' : 'ACTIVE';
      link.agentConnection.revision += 1;
      return { ok: true, value: link.agentConnection };
    };
  return {
    pauseConnection: transition('pause'),
    resumeConnection: transition('resume'),
  };
});
jest.mock('@/lib/session-user', () => ({
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
  getCurrentSessionUser: async () => mockSession,
}));
jest.mock('@/lib/slack/link/offered', () => ({
  slackOffered: async () => mockSlackOffered,
}));

function link(overrides: Partial<StoredLink> = {}): StoredLink {
  return {
    externalId: LINK_ID,
    userId: OWNER,
    unlinkedAt: null,
    agentConnection: {
      externalId: CONNECTION_ID,
      userId: OWNER,
      status: 'ACTIVE',
      revision: 3,
    },
    ...overrides,
  };
}

function put(linkId: string, body: unknown): Promise<Response> {
  return handleSlackLinkPause(
    new Request(
      `https://web.test/api/v1/settings/slack-links/${linkId}/paused`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
    ),
    linkId,
  );
}

beforeEach(() => {
  mockLinks = [link()];
  mockSlackOffered = true;
  mockSession = { ok: true, user: { id: OWNER } };
  mockTransitions.length = 0;
  mockTransitionError = null;
});

describe('the service', () => {
  it("pauses the link's own connection at its current revision", async () => {
    await expect(
      setAccountSlackLinkPaused(OWNER, LINK_ID, true),
    ).resolves.toEqual({ ok: true });
    expect(mockTransitions).toEqual([
      {
        kind: 'pause',
        input: expect.objectContaining({
          connectionExternalId: CONNECTION_ID,
          ownerUserId: OWNER,
          expectedRevision: 3,
        }),
      },
    ]);
    expect(mockLinks[0]?.agentConnection.status).toBe('PAUSED');
  });

  it('resumes a paused link', async () => {
    mockLinks = [
      link({
        agentConnection: {
          externalId: CONNECTION_ID,
          userId: OWNER,
          status: 'PAUSED',
          revision: 4,
        },
      }),
    ];
    await expect(
      setAccountSlackLinkPaused(OWNER, LINK_ID, false),
    ).resolves.toEqual({ ok: true });
    expect(mockLinks[0]?.agentConnection.status).toBe('ACTIVE');
  });

  it('asks for nothing when the link is already in that state', async () => {
    mockLinks = [
      link({
        agentConnection: {
          externalId: CONNECTION_ID,
          userId: OWNER,
          status: 'PAUSED',
          revision: 4,
        },
      }),
    ];
    await expect(
      setAccountSlackLinkPaused(OWNER, LINK_ID, true),
    ).resolves.toEqual({ ok: true });
    expect(mockTransitions).toEqual([]);
  });

  it("never touches another person's link", async () => {
    await expect(setAccountSlackLinkPaused(99, LINK_ID, true)).resolves.toEqual(
      { ok: false, error: 'not_found' },
    );
    // A link whose connection belongs to someone else is not the caller's.
    mockLinks = [
      link({
        agentConnection: {
          externalId: CONNECTION_ID,
          userId: 99,
          status: 'ACTIVE',
          revision: 3,
        },
      }),
    ];
    await expect(
      setAccountSlackLinkPaused(OWNER, LINK_ID, true),
    ).resolves.toEqual({ ok: false, error: 'not_found' });
    expect(mockTransitions).toEqual([]);
  });

  it('leaves an ended link and an ended connection alone', async () => {
    mockLinks = [link({ unlinkedAt: new Date('2026-12-01T00:00:00Z') })];
    await expect(
      setAccountSlackLinkPaused(OWNER, LINK_ID, true),
    ).resolves.toEqual({ ok: false, error: 'not_found' });
    mockLinks = [
      link({
        agentConnection: {
          externalId: CONNECTION_ID,
          userId: OWNER,
          status: 'REVOKED',
          revision: 3,
        },
      }),
    ];
    await expect(
      setAccountSlackLinkPaused(OWNER, LINK_ID, false),
    ).resolves.toEqual({ ok: false, error: 'not_found' });
    expect(mockTransitions).toEqual([]);
  });

  it('reports a connection that changed meanwhile as a conflict', async () => {
    mockTransitionError = 'conflict';
    await expect(
      setAccountSlackLinkPaused(OWNER, LINK_ID, true),
    ).resolves.toEqual({ ok: false, error: 'conflict' });
  });

  it('reports a connection that can no longer resume as ended, not changed', async () => {
    // An expired connection still reads PAUSED until the sweep ends it.
    mockTransitionError = 'failed_precondition';
    await expect(
      setAccountSlackLinkPaused(OWNER, LINK_ID, true),
    ).resolves.toEqual({ ok: false, error: 'ended' });
  });
});

describe('the route', () => {
  it('pauses the link the path names', async () => {
    const response = await put(LINK_ID, { paused: true });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(mockLinks[0]?.agentConnection.status).toBe('PAUSED');
  });

  it('acts only on the path\u2019s link, whatever the body names', async () => {
    mockLinks = [
      link(),
      link({
        externalId: OTHER_LINK_ID,
        agentConnection: {
          externalId: 'conn-ext-2',
          userId: OWNER,
          status: 'ACTIVE',
          revision: 1,
        },
      }),
    ];
    const extra = await put(LINK_ID, { paused: true, userId: 99 });
    expect(extra.status).toBe(400);
    expect(mockTransitions).toEqual([]);
    const named = await put(LINK_ID, { paused: true, linkId: OTHER_LINK_ID });
    expect(named.status).toBe(200);
    expect(mockLinks[0]?.agentConnection.status).toBe('PAUSED');
    expect(mockLinks[1]?.agentConnection.status).toBe('ACTIVE');
  });

  it('answers not found for a link that is not the caller’s', async () => {
    mockSession = { ok: true, user: { id: 99 } };
    const response = await put(LINK_ID, { paused: true });
    expect(response.status).toBe(404);
    expect(mockTransitions).toEqual([]);
  });

  it('lets a person pause while the Slack gate is off, but not resume', async () => {
    mockSlackOffered = false;
    const paused = await put(LINK_ID, { paused: true });
    expect(paused.status).toBe(200);
    const resumed = await put(LINK_ID, { paused: false });
    expect(resumed.status).toBe(404);
    expect(mockLinks[0]?.agentConnection.status).toBe('PAUSED');
  });

  it('says an ended link needs connecting again, not a refresh', async () => {
    mockTransitionError = 'failed_precondition';
    const response = await put(LINK_ID, { paused: true });
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      error:
        'This Slack link has ended. Disconnect it, then connect Slack again.',
    });
  });

  it('needs a session', async () => {
    mockSession = {
      ok: false,
      response: Response.json({ error: 'Unauthorized' }, { status: 401 }),
    };
    const response = await put(LINK_ID, { paused: true });
    expect(response.status).toBe(401);
    expect(mockTransitions).toEqual([]);
  });

  it('refuses a malformed link id before any read', async () => {
    const response = await put('not-a-uuid', { paused: true });
    expect(response.status).toBe(404);
  });
});
