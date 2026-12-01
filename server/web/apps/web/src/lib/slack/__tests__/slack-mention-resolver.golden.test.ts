/**
 * Golden: the Slack mention resolver (CAN-7606, for CAN-7607's dispatch).
 *
 * Drives `resolveSlackMentionTarget` over injected live reads (config, bot
 * installs, the active link, the gate and relay presence) and pins the one
 * answer to "whose computer may this Slack user's mention run on?": a linked,
 * active, paired computer, or exactly one typed refusal, in the documented
 * order. Covers each refusal, the team rule (two null Enterprise Grid ids
 * never match; a shared Grid id passes only while the link's own install is
 * enabled), presence failure reading offline rather than refusing, and that
 * the settings read's per-link status agrees with the resolver for every
 * evaluation outcome. The Prisma reads are outside jest's reach (the
 * generated client is mocked); the injected loaders stand in for them.
 */

import {
  AgentConnectionStatus,
  McpServer,
  OAuthClientKind,
  UserStatus,
  type Prisma,
} from '../../../../generated/client';
import { baselinePolicy } from '@/lib/oauth-server/connection-policy';
import {
  evaluateSlackLink,
  resolveSlackMentionTarget,
  type SlackLinkForEvaluation,
  type SlackMentionInput,
  type SlackMentionResolverDeps,
} from '@/lib/slack/link/resolve';
import { slackLinkViewOf } from '@/lib/slack/link/link-view';

jest.mock('@/lib/prisma', () => ({ prisma: {} }));

// Made-up fixtures; never real Slack ids.
const APP = 'A0TEST0001';
const TEAM = 'T0TESTAAAA';
const OTHER_TEAM = 'T0TESTBBBB';
const GRID = 'E0TESTGRID';
const SLACK_USER = 'U0TESTUSR1';
const REMOTE_ID = '3f0c6a52-6a4e-4c1d-9a3e-0d3f8f1e2a11';
const OTHER_REMOTE_ID = '7b1d2c3e-4f50-4a6b-8c7d-9e0f1a2b3c4d';
const RELAY_DEVICE = 'dev_relay_0000000001';
const NOW = new Date('2026-11-23T12:00:00.000Z');

function slackPolicy(remoteIds: readonly string[]): Prisma.JsonValue {
  const policy = baselinePolicy('tasks');
  // Through JSON, as a stored policy column reads back.
  return JSON.parse(
    JSON.stringify({
      ...policy,
      groups: { account: 'read' },
      organizations: { mode: 'selected', organizationIds: [], overrides: [] },
      hosts: {
        ...policy.hosts,
        managed: false,
        connected: { mode: 'selected', remoteIds: [...remoteIds] },
      },
    }),
  );
}

type LinkOverrides = {
  readonly link?: Partial<
    Omit<
      SlackLinkForEvaluation,
      'user' | 'agentConnection' | 'agentRemoteIdentity'
    >
  >;
  readonly user?: Partial<SlackLinkForEvaluation['user']>;
  readonly connection?: Partial<SlackLinkForEvaluation['agentConnection']>;
  readonly client?: Partial<
    SlackLinkForEvaluation['agentConnection']['oauthClient']
  >;
  readonly identity?: Partial<SlackLinkForEvaluation['agentRemoteIdentity']>;
};

function linkFixture(overrides: LinkOverrides = {}): SlackLinkForEvaluation {
  return {
    id: 41,
    externalId: '0e7d0b49-5d0f-4a8f-8a7c-1a2b3c4d5e6f',
    userId: 7,
    slackInstallTeamId: TEAM,
    slackUserTeamId: TEAM,
    slackUserId: SLACK_USER,
    slackEnterpriseId: null,
    slackAppId: APP,
    slackTeamName: 'Test workspace',
    linkedAt: new Date('2026-11-20T00:00:00.000Z'),
    ...overrides.link,
    user: {
      id: 7,
      externalId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
      email: 'person@example.test',
      name: 'Test Person',
      role: 'DEVELOPER',
      status: UserStatus.ACTIVE,
      isAnonymous: false,
      isServiceAccount: false,
      organizationUsers: [],
      organizationTeamUsers: [],
      ...overrides.user,
    },
    agentConnection: {
      id: 501,
      externalId: '5c4b3a29-1807-4f6e-9d5c-4b3a29180716',
      userId: 7,
      server: McpServer.TASKS,
      status: AgentConnectionStatus.ACTIVE,
      expiresAt: null,
      policy: slackPolicy([REMOTE_ID]),
      ...overrides.connection,
      oauthClient: {
        clientId: 'canopy:slack',
        kind: OAuthClientKind.FIRST_PARTY,
        isEnabled: true,
        ...overrides.client,
      },
    },
    agentRemoteIdentity: {
      externalId: REMOTE_ID,
      userId: 7,
      relayDeviceId: RELAY_DEVICE,
      hostedPairedAt: new Date('2026-11-19T00:00:00.000Z'),
      hostedRemovalRequestedAt: null,
      hostedDeviceName: 'Stored laptop name',
      hostedHostPublicKey: 'k'.repeat(43),
      ...overrides.identity,
    },
  };
}

interface World {
  config: { appId: string } | null;
  installs: Set<string>;
  link: SlackLinkForEvaluation | null;
  gateOn: boolean;
  presence: readonly { deviceId: string; name: string }[] | 'fails' | 'never';
}

function world(overrides: Partial<World> = {}): World {
  return {
    config: { appId: APP },
    installs: new Set([`${TEAM}:${APP}`]),
    link: linkFixture(),
    gateOn: true,
    presence: [{ deviceId: RELAY_DEVICE, name: 'Live laptop name' }],
    ...overrides,
  };
}

function depsFor(state: World): SlackMentionResolverDeps {
  return {
    readConfig: () => state.config,
    isInstallEnabled: async (teamId, appId) =>
      state.installs.has(`${teamId}:${appId}`),
    loadActiveLink: async (key) =>
      state.link !== null &&
      state.link.slackAppId === key.appId &&
      state.link.slackUserTeamId === key.userTeamId &&
      state.link.slackUserId === key.slackUserId
        ? state.link
        : null,
    isGateOnFor: async () => state.gateOn,
    readPresence: async (_userId, timeoutMs) => {
      if (state.presence === 'fails') throw new Error('relay unavailable');
      if (state.presence === 'never') {
        // A read that outlives the timeout answers no peers, as the real
        // presence read does.
        return new Promise((resolve) =>
          setTimeout(() => resolve([]), timeoutMs),
        );
      }
      return state.presence;
    },
  };
}

function mention(
  overrides: Partial<SlackMentionInput> = {},
): SlackMentionInput {
  return {
    appId: APP,
    installTeamId: TEAM,
    userTeamId: TEAM,
    slackUserId: SLACK_USER,
    enterpriseId: null,
    ...overrides,
  };
}

async function resolve(
  state: World,
  input: SlackMentionInput = mention(),
): ReturnType<typeof resolveSlackMentionTarget> {
  return resolveSlackMentionTarget(input, {
    now: NOW,
    presenceTimeoutMs: 20,
    deps: depsFor(state),
  });
}

async function reasonOf(
  state: World,
  input: SlackMentionInput = mention(),
): Promise<string> {
  const result = await resolve(state, input);
  return result.ok ? 'ok' : result.reason;
}

describe('resolveSlackMentionTarget', () => {
  it('answers the linked computer, its connection and live presence', async () => {
    await expect(resolve(world())).resolves.toEqual({
      ok: true,
      userId: 7,
      linkId: 41,
      connection: {
        id: 501,
        externalId: '5c4b3a29-1807-4f6e-9d5c-4b3a29180716',
      },
      desktop: {
        remoteId: REMOTE_ID,
        relayDeviceId: RELAY_DEVICE,
        name: 'Live laptop name',
        online: true,
      },
    });
  });

  it('reads a failed or slow presence read as offline, never a refusal', async () => {
    for (const presence of ['fails', 'never'] as const) {
      const result = await resolve(world({ presence }));
      expect(result).toMatchObject({
        ok: true,
        desktop: { online: false, name: 'Stored laptop name' },
      });
    }
    await expect(resolve(world({ presence: [] }))).resolves.toMatchObject({
      ok: true,
      desktop: { online: false },
    });
  });

  it('refuses without the Slack app config, or for another app', async () => {
    expect(await reasonOf(world({ config: null }))).toBe('slack_unavailable');
    expect(await reasonOf(world(), mention({ appId: 'A0OTHERAPP' }))).toBe(
      'slack_unavailable',
    );
  });

  it('refuses when the mention’s workspace has no enabled install', async () => {
    expect(await reasonOf(world({ installs: new Set() }))).toBe(
      'not_installed',
    );
  });

  it('refuses a Slack user with no active link', async () => {
    expect(await reasonOf(world({ link: null }))).toBe('not_linked');
    expect(
      await reasonOf(world(), mention({ slackUserId: 'U0SOMEONE2' })),
    ).toBe('not_linked');
  });

  describe('team rule', () => {
    const otherInstall = (): Set<string> =>
      new Set([`${TEAM}:${APP}`, `${OTHER_TEAM}:${APP}`]);

    it('refuses a mention from another workspace with two null Grid ids', async () => {
      expect(
        await reasonOf(
          world({ installs: otherInstall() }),
          mention({ installTeamId: OTHER_TEAM, enterpriseId: null }),
        ),
      ).toBe('team_mismatch');
    });

    it('refuses another workspace when only one side has a Grid id', async () => {
      expect(
        await reasonOf(
          world({ installs: otherInstall() }),
          mention({ installTeamId: OTHER_TEAM, enterpriseId: GRID }),
        ),
      ).toBe('team_mismatch');
      expect(
        await reasonOf(
          world({
            installs: otherInstall(),
            link: linkFixture({ link: { slackEnterpriseId: GRID } }),
          }),
          mention({ installTeamId: OTHER_TEAM, enterpriseId: null }),
        ),
      ).toBe('team_mismatch');
    });

    it('refuses different Grid ids', async () => {
      expect(
        await reasonOf(
          world({
            installs: otherInstall(),
            link: linkFixture({ link: { slackEnterpriseId: GRID } }),
          }),
          mention({ installTeamId: OTHER_TEAM, enterpriseId: 'E0OTHERGRD' }),
        ),
      ).toBe('team_mismatch');
    });

    it('passes a shared Grid id while the link’s own install is enabled', async () => {
      const gridLink = linkFixture({ link: { slackEnterpriseId: GRID } });
      expect(
        await reasonOf(
          world({ installs: otherInstall(), link: gridLink }),
          mention({ installTeamId: OTHER_TEAM, enterpriseId: GRID }),
        ),
      ).toBe('ok');
      expect(
        await reasonOf(
          world({
            installs: new Set([`${OTHER_TEAM}:${APP}`]),
            link: gridLink,
          }),
          mention({ installTeamId: OTHER_TEAM, enterpriseId: GRID }),
        ),
      ).toBe('not_installed');
    });
  });

  it('refuses while the gate is off for the link’s account', async () => {
    expect(await reasonOf(world({ gateOn: false }))).toBe('not_enabled');
  });

  it('refuses an inactive, anonymous or service account', async () => {
    for (const user of [
      { status: UserStatus.INACTIVE },
      { status: UserStatus.PENDING },
      { isAnonymous: true },
      { isServiceAccount: true },
    ]) {
      expect(await reasonOf(world({ link: linkFixture({ user }) }))).toBe(
        'account_inactive',
      );
    }
  });

  it('refuses a connection or computer owned by another account', async () => {
    expect(
      await reasonOf(
        world({ link: linkFixture({ connection: { userId: 8 } }) }),
      ),
    ).toBe('connection_invalid');
    expect(
      await reasonOf(world({ link: linkFixture({ identity: { userId: 8 } }) })),
    ).toBe('connection_invalid');
  });

  it('refuses a connection whose client is not the enabled Slack client', async () => {
    expect(
      await reasonOf(
        world({ link: linkFixture({ client: { clientId: 'canopy:other' } }) }),
      ),
    ).toBe('connection_invalid');
    expect(
      await reasonOf(
        world({
          link: linkFixture({ client: { kind: OAuthClientKind.CIMD } }),
        }),
      ),
    ).toBe('connection_invalid');
    expect(
      await reasonOf(
        world({ link: linkFixture({ client: { isEnabled: false } }) }),
      ),
    ).toBe('client_disabled');
  });

  it('refuses a paused, revoked or expired connection', async () => {
    const withStatus = (status: AgentConnectionStatus): World =>
      world({ link: linkFixture({ connection: { status } }) });
    expect(await reasonOf(withStatus(AgentConnectionStatus.PAUSED))).toBe(
      'connection_paused',
    );
    // The paused refusal names the connection, for a direct link to Resume.
    expect(await resolve(withStatus(AgentConnectionStatus.PAUSED))).toEqual({
      ok: false,
      reason: 'connection_paused',
      connectionExternalId: '5c4b3a29-1807-4f6e-9d5c-4b3a29180716',
    });
    expect(await reasonOf(withStatus(AgentConnectionStatus.REVOKED))).toBe(
      'connection_revoked',
    );
    expect(await reasonOf(withStatus(AgentConnectionStatus.EXPIRED))).toBe(
      'connection_expired',
    );
    expect(
      await reasonOf(
        world({
          link: linkFixture({
            connection: { expiresAt: new Date(NOW.getTime() - 1) },
          }),
        }),
      ),
    ).toBe('connection_expired');
  });

  it('refuses a policy that no longer selects the computer, or does not parse', async () => {
    expect(
      await reasonOf(
        world({
          link: linkFixture({
            connection: { policy: slackPolicy([OTHER_REMOTE_ID]) },
          }),
        }),
      ),
    ).toBe('connection_invalid');
    expect(
      await reasonOf(
        world({
          link: linkFixture({ connection: { policy: { nope: true } } }),
        }),
      ),
    ).toBe('connection_invalid');
    expect(
      await reasonOf(
        world({
          link: linkFixture({ connection: { server: McpServer.ACCOUNT } }),
        }),
      ),
    ).toBe('connection_invalid');
  });

  it('refuses a computer no longer paired for agents', async () => {
    for (const identity of [
      { hostedPairedAt: null },
      { hostedRemovalRequestedAt: NOW },
      { relayDeviceId: null },
      { hostedHostPublicKey: null },
    ]) {
      expect(await reasonOf(world({ link: linkFixture({ identity }) }))).toBe(
        'desktop_unpaired',
      );
    }
  });

  it('checks in the documented order: install before link, gate before connection', async () => {
    expect(await reasonOf(world({ installs: new Set(), link: null }))).toBe(
      'not_installed',
    );
    expect(
      await reasonOf(
        world({
          gateOn: false,
          link: linkFixture({
            connection: { status: AgentConnectionStatus.PAUSED },
          }),
        }),
      ),
    ).toBe('not_enabled');
    expect(
      await reasonOf(
        world({
          link: linkFixture({
            client: { isEnabled: false },
            connection: { status: AgentConnectionStatus.PAUSED },
          }),
        }),
      ),
    ).toBe('client_disabled');
  });
});

describe('the settings read agrees with the resolver', () => {
  const cases: readonly LinkOverrides[] = [
    {},
    { connection: { status: AgentConnectionStatus.PAUSED } },
    { connection: { status: AgentConnectionStatus.REVOKED } },
    { connection: { status: AgentConnectionStatus.EXPIRED } },
    { client: { isEnabled: false } },
    { user: { status: UserStatus.INACTIVE } },
    { identity: { hostedPairedAt: null } },
    { connection: { policy: slackPolicy([OTHER_REMOTE_ID]) } },
  ];

  it.each(cases.map((overrides, index) => [index, overrides] as const))(
    'case %i: the link status matches the resolver answer',
    async (_index, overrides) => {
      const link = linkFixture(overrides);
      const resolved = await resolve(world({ link }));
      const evaluation = await evaluateSlackLink(link, {
        now: NOW,
        deps: { isGateOnFor: async () => true },
      });
      const view = slackLinkViewOf(true, evaluation);
      if (resolved.ok) {
        expect(view).toEqual({
          kind: 'shown',
          status: 'active',
          attentionReason: null,
        });
      } else if (resolved.reason === 'connection_paused') {
        expect(view).toMatchObject({ kind: 'shown', status: 'paused' });
      } else if (
        resolved.reason === 'connection_revoked' ||
        resolved.reason === 'connection_expired'
      ) {
        expect(view).toEqual({ kind: 'hidden' });
      } else {
        expect(view).toEqual({
          kind: 'shown',
          status: 'needs_attention',
          attentionReason: resolved.reason,
        });
      }
    },
  );

  it('shows a working link whose install is gone as needing attention', async () => {
    const evaluation = await evaluateSlackLink(linkFixture(), {
      now: NOW,
      deps: { isGateOnFor: async () => true },
    });
    expect(slackLinkViewOf(false, evaluation)).toEqual({
      kind: 'shown',
      status: 'needs_attention',
      attentionReason: 'not_installed',
    });
    expect(await reasonOf(world({ installs: new Set() }))).toBe(
      'not_installed',
    );
  });
});
