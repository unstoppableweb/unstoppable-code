import { baselinePolicy } from '@/lib/oauth-server/connection-policy';
import {
  evaluateSlackLink,
  resolveSlackMentionTarget,
  type SlackLinkForEvaluation,
  type SlackMentionInput,
} from '@/lib/slack/link/resolve';
import { slackLinkViewOf } from '@/lib/slack/link/link-view';

jest.mock('@/lib/prisma', () => ({ prisma: {} }));

const APP = 'A0TEST0001';
const TEAM = 'T0TESTAAAA';
const OTHER_TEAM = 'T0TESTBBBB';
const GRID = 'E0TESTGRID';
const SLACK_USER = 'U0TESTUSR1';
const REMOTE_ID = '3f0c6a52-6a4e-4c1d-9a3e-0d3f8f1e2a11';
const CONNECTION_ID = '5c4b3a29-1807-4f6e-9d5c-4b3a29180716';
const NOW = new Date('2026-11-23T12:00:00.000Z');
const PAIRED = new Date('2026-11-19T00:00:00.000Z');

type Connection = SlackLinkForEvaluation['agentConnection'];

function policyFor(remoteId: string) {
  const policy = baselinePolicy('tasks');
  return JSON.parse(
    JSON.stringify({
      ...policy,
      groups: { account: 'read' },
      organizations: { mode: 'selected', organizationIds: [], overrides: [] },
      hosts: {
        ...policy.hosts,
        managed: false,
        connected: { mode: 'selected', remoteIds: [remoteId] },
      },
    }),
  );
}

interface Patch {
  readonly enterpriseId?: string;
  readonly user?: Partial<SlackLinkForEvaluation['user']>;
  readonly connection?: Partial<Omit<Connection, 'oauthClient'>>;
  readonly client?: Partial<Connection['oauthClient']>;
  readonly computer?: Partial<SlackLinkForEvaluation['agentRemoteIdentity']>;
}

const linkWith = (patch: Patch = {}): SlackLinkForEvaluation => ({
  id: 41,
  externalId: '0e7d0b49-5d0f-4a8f-8a7c-1a2b3c4d5e6f',
  userId: 7,
  slackInstallTeamId: TEAM,
  slackUserTeamId: TEAM,
  slackUserId: SLACK_USER,
  slackEnterpriseId: patch.enterpriseId ?? null,
  slackAppId: APP,
  slackTeamName: 'Test workspace',
  linkedAt: PAIRED,
  user: {
    id: 7,
    externalId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
    email: 'person@example.test',
    name: 'Test Person',
    role: 'DEVELOPER',
    status: 'ACTIVE',
    isAnonymous: false,
    isServiceAccount: false,
    organizationUsers: [],
    organizationTeamUsers: [],
    ...patch.user,
  },
  agentConnection: {
    id: 501,
    externalId: CONNECTION_ID,
    userId: 7,
    server: 'TASKS',
    status: 'ACTIVE',
    expiresAt: null,
    policy: policyFor(REMOTE_ID),
    ...patch.connection,
    oauthClient: {
      clientId: 'canopy:slack',
      kind: 'FIRST_PARTY',
      isEnabled: true,
      ...patch.client,
    },
  },
  agentRemoteIdentity: {
    externalId: REMOTE_ID,
    userId: 7,
    relayDeviceId: 'dev_relay_0000000001',
    hostedPairedAt: PAIRED,
    hostedRemovalRequestedAt: null,
    hostedDeviceName: 'Stored laptop name',
    hostedHostPublicKey: 'k'.repeat(43),
    ...patch.computer,
  },
});

type Peers = readonly { deviceId: string; name: string }[];
interface World {
  config: { appId: string } | null;
  installs: string[];
  link: Patch | null;
  gateOn: boolean;
  presence: (timeoutMs: number) => Promise<Peers>;
  mention: Partial<SlackMentionInput>;
}

function resolve(patch: Partial<World> = {}) {
  const world: World = {
    config: { appId: APP },
    installs: [TEAM],
    link: {},
    gateOn: true,
    presence: async () => [
      { deviceId: 'dev_other', name: 'Another computer' },
      { deviceId: 'dev_relay_0000000001', name: 'Live laptop name' },
    ],
    mention: {},
    ...patch,
  };
  const link = world.link && linkWith(world.link);
  return resolveSlackMentionTarget(
    {
      appId: APP,
      installTeamId: TEAM,
      userTeamId: TEAM,
      slackUserId: SLACK_USER,
      enterpriseId: null,
      ...world.mention,
    },
    {
      now: NOW,
      presenceTimeoutMs: 20,
      deps: {
        readConfig: () => world.config,
        isInstallEnabled: async (teamId, appId) =>
          appId === APP && world.installs.includes(teamId),
        loadActiveLink: async (key) =>
          key.appId === APP &&
          key.userTeamId === TEAM &&
          key.slackUserId === SLACK_USER
            ? link
            : null,
        isGateOnFor: async (user) => world.gateOn && user.id === 7,
        readPresence: (userId, timeoutMs) =>
          userId === 7 ? world.presence(timeoutMs) : Promise.resolve([]),
      },
    },
  );
}

const ANSWER = {
  ok: true,
  userId: 7,
  linkId: 41,
  connection: { id: 501, externalId: CONNECTION_ID },
  desktop: {
    remoteId: REMOTE_ID,
    relayDeviceId: 'dev_relay_0000000001',
    name: 'Live laptop name',
    online: true,
  },
};

describe('who a Slack mention reaches', () => {
  it('answers the linked computer with its live name, or its stored one offline when presence fails, is slow or lacks it', async () => {
    expect(await resolve()).toEqual(ANSWER);
    for (const presence of [
      async () => [],
      () => Promise.reject(new Error('relay unavailable')),
      (timeoutMs: number) =>
        new Promise<Peers>((done) => setTimeout(() => done([]), timeoutMs)),
    ])
      expect(await resolve({ presence })).toEqual({
        ...ANSWER,
        desktop: {
          ...ANSWER.desktop,
          name: 'Stored laptop name',
          online: false,
        },
      });
  });

  const both = [TEAM, OTHER_TEAM];
  const from = (enterpriseId: string | null) => ({
    installTeamId: OTHER_TEAM,
    enterpriseId,
  });
  it.each<[string, Partial<World>[]]>([
    [
      'slack_unavailable',
      [{ config: null }, { mention: { appId: 'A0OTHERAPP' } }],
    ],
    [
      'not_installed',
      [
        { installs: [] },
        { installs: [], link: null },
        { installs: ['bad id'], mention: { installTeamId: 'bad id' } },
        {
          installs: [OTHER_TEAM],
          link: { enterpriseId: GRID },
          mention: from(GRID),
        },
      ],
    ],
    [
      'not_linked',
      [
        { link: null },
        { mention: { slackUserId: 'U0SOMEONE2' } },
        { mention: { userTeamId: OTHER_TEAM } },
      ],
    ],
    [
      'team_mismatch',
      [
        { installs: both, mention: from(null) },
        { installs: both, mention: from(GRID) },
        { installs: both, link: { enterpriseId: GRID }, mention: from(null) },
        {
          installs: both,
          link: { enterpriseId: GRID },
          mention: from('E0OTHERGRD'),
        },
        { installs: both, link: { enterpriseId: '' }, mention: from('') },
      ],
    ],
    [
      'not_enabled',
      [
        { gateOn: false },
        { gateOn: false, link: { connection: { status: 'PAUSED' } } },
      ],
    ],
  ])('refuses a mention as %s', async (reason, worlds) => {
    for (const world of worlds)
      expect({ world, ...(await resolve(world)) }).toEqual({
        world,
        ok: false,
        reason,
      });
  });

  it("reaches a link from another workspace of its Grid while the link's own install is on", async () => {
    expect(
      await resolve({
        installs: both,
        link: { enterpriseId: GRID },
        mention: from(GRID),
      }),
    ).toEqual(ANSWER);
  });

  const attention = (attentionReason: string) => ({
    kind: 'shown',
    status: 'needs_attention',
    attentionReason,
  });
  it.each<[string, object, Patch[]]>([
    [
      'account_inactive',
      attention('account_inactive'),
      [
        { user: { status: 'INACTIVE' } },
        { user: { status: 'PENDING' } },
        { user: { isAnonymous: true } },
        { user: { isServiceAccount: true } },
      ],
    ],
    [
      'connection_invalid',
      attention('connection_invalid'),
      [
        { connection: { userId: 8 } },
        { computer: { userId: 8 } },
        { client: { clientId: 'canopy:other' } },
        { client: { kind: 'CIMD' } },
        { connection: { policy: policyFor('another computer') } },
        { connection: { policy: { nope: true } } },
        { connection: { server: 'ACCOUNT' } },
      ],
    ],
    [
      'client_disabled',
      attention('client_disabled'),
      [{ client: { isEnabled: false }, connection: { status: 'PAUSED' } }],
    ],
    [
      'connection_paused',
      { kind: 'shown', status: 'paused', attentionReason: null },
      [{ connection: { status: 'PAUSED' } }],
    ],
    [
      'connection_revoked',
      { kind: 'hidden' },
      [{ connection: { status: 'REVOKED' } }],
    ],
    [
      'connection_expired',
      { kind: 'hidden' },
      [
        { connection: { status: 'EXPIRED' } },
        { connection: { expiresAt: NOW } },
      ],
    ],
    [
      'desktop_unpaired',
      attention('desktop_unpaired'),
      [
        { computer: { hostedPairedAt: null } },
        { computer: { hostedRemovalRequestedAt: NOW } },
        { computer: { relayDeviceId: null } },
        { computer: { hostedHostPublicKey: null } },
      ],
    ],
  ])(
    'refuses a link as %s, and settings show the same',
    async (reason, view, links) => {
      for (const link of links) {
        expect({ link, ...(await resolve({ link })) }).toEqual({
          link,
          ok: false,
          reason,
          ...(reason === 'connection_paused' && {
            connectionExternalId: CONNECTION_ID,
          }),
        });
        expect(await viewOf(true, link)).toEqual(view);
      }
    },
  );

  const viewOf = async (installed: boolean, link: Patch, gateOn = true) =>
    slackLinkViewOf(
      installed,
      await evaluateSlackLink(linkWith(link), {
        now: NOW,
        deps: { isGateOnFor: async () => gateOn },
      }),
    );

  it('shows a working link as active, and as needing attention with its install or gate gone', async () => {
    expect(await viewOf(true, {})).toEqual({
      kind: 'shown',
      status: 'active',
      attentionReason: null,
    });
    expect(await viewOf(false, {})).toEqual(attention('not_installed'));
    expect(await viewOf(true, {}, false)).toEqual(attention('not_enabled'));
  });
});
