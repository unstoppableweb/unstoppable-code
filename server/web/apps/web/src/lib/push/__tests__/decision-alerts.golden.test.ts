import type {
  TelemetryDecisionAlert,
  TelemetryIngestRequest,
} from '@canopy/protocol/telemetry';
import type { MulticastMessage } from 'firebase-admin/messaging';
import { setDecisionAlertsPreference } from '@/lib/account/notification-preferences-service';
import { deliverDecisionAlerts } from '@/lib/push/decision-notifier';
import {
  assertIngestAllowedByOrgPolicy,
  parseIngestRequest,
} from '@/lib/telemetry/telemetry-service';

interface LogRow {
  userId: number;
  dedupeKey: string;
  category: string;
  createdAt: Date;
}
interface HandoffRow {
  occurrenceIdentity: string;
  eventClass: string;
  handoffState: string;
}

const mockUser = {
  id: 7,
  status: 'ACTIVE',
  pushEnabled: true,
  decisionAlertsEnabled: true,
  organizationUsers: [],
  organizationTeamUsers: [],
};
const mockLog: LogRow[] = [];
const mockHandoffs = new Map<string, HandoffRow>();
const mockSent: MulticastMessage[] = [];

jest.mock('firebase-admin/app', () => ({
  cert: () => ({}),
  getApps: () => [],
  initializeApp: () => ({}),
}));
jest.mock('firebase-admin/messaging', () => ({
  getMessaging: () => ({
    sendEachForMulticast: (message: MulticastMessage) => {
      mockSent.push(message);
      return Promise.resolve({
        successCount: message.tokens.length,
        responses: message.tokens.map(() => ({ success: true })),
      });
    },
  }),
}));
jest.mock('@/lib/prisma', () => {
  const personal = {
    ownerType: 'USER',
    ownerUserId: 7,
    ownerOrganizationId: null,
    ownerOrganizationTeamId: null,
    ownerOrganizationTeam: null,
  };
  type HandoffWhere = {
    where: { userId_occurrenceKey: { occurrenceKey: string } };
  };
  const keyOf = ({ where }: HandoffWhere): string =>
    where.userId_occurrenceKey.occurrenceKey;
  const database = {
    $executeRaw: () => Promise.resolve(1),
    $transaction: (run: (tx: unknown) => Promise<unknown>) => run(database),
    user: {
      findUnique: () => Promise.resolve({ ...mockUser }),
      update: ({ data }: { data: Partial<typeof mockUser> }) =>
        Promise.resolve({ ...Object.assign(mockUser, data) }),
    },
    worktree: {
      findUnique: () =>
        Promise.resolve({
          ...personal,
          workspace: { ...personal, trackedBinding: null },
        }),
    },
    deviceToken: { findMany: () => Promise.resolve([{ token: 'fake-phone' }]) },
    notificationSpaceReplicaAlias: { findFirst: () => Promise.resolve(null) },
    notificationRecipientHandoff: {
      findUnique: (query: HandoffWhere) =>
        Promise.resolve(mockHandoffs.get(keyOf(query)) ?? null),
      upsert: (
        query: HandoffWhere & {
          create: HandoffRow;
          update: Partial<HandoffRow>;
        },
      ) => {
        const held = mockHandoffs.get(keyOf(query));
        mockHandoffs.set(
          keyOf(query),
          held ? { ...held, ...query.update } : query.create,
        );
        return Promise.resolve();
      },
      update: (query: HandoffWhere & { data: Partial<HandoffRow> }) => {
        const held = mockHandoffs.get(keyOf(query));
        if (held) mockHandoffs.set(keyOf(query), { ...held, ...query.data });
        return Promise.resolve();
      },
    },
    pushNotificationLog: {
      findFirst: ({
        where,
      }: {
        where: {
          category?: string;
          dedupeKey: { contains?: string; in?: string[]; not?: string };
        };
      }) =>
        Promise.resolve(
          mockLog.find(
            (row) =>
              (where.category === undefined ||
                row.category === where.category) &&
              (where.dedupeKey.contains === undefined ||
                row.dedupeKey.includes(where.dedupeKey.contains)) &&
              (where.dedupeKey.in === undefined ||
                where.dedupeKey.in.includes(row.dedupeKey)) &&
              row.dedupeKey !== where.dedupeKey.not,
          ) ?? null,
        ),
      createMany: ({ data }: { data: LogRow[] }) => {
        const fresh = data.filter(
          (row) => !mockLog.some((held) => held.dedupeKey === row.dedupeKey),
        );
        mockLog.push(...fresh);
        return Promise.resolve({ count: fresh.length });
      },
      deleteMany: ({ where }: { where: { dedupeKey: string } }) => {
        const at = mockLog.findIndex(
          (row) => row.dedupeKey === where.dedupeKey,
        );
        if (at >= 0) mockLog.splice(at, 1);
        return Promise.resolve();
      },
      count: ({
        where,
      }: {
        where: { dedupeKey: { not: string }; createdAt: { gte: Date } };
      }) =>
        Promise.resolve(
          mockLog.filter(
            (row) =>
              row.dedupeKey !== where.dedupeKey.not &&
              row.createdAt >= where.createdAt.gte,
          ).length,
        ),
    },
  };
  return { prisma: database };
});

const COMPUTER_ID = 'Ab3dEf6hIj9kLm2nOp5qRs';
const decisionId = (index: number): string =>
  `bot_decision_00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

const upload = (
  index: number,
  alert: Partial<TelemetryDecisionAlert> = {},
): TelemetryIngestRequest =>
  parseIngestRequest(
    JSON.stringify({
      shareScope: 'private',
      workspace: {
        clientLocalId: 'app-advisor',
        name: 'Orchestrator',
        workspaceType: 'cowork',
        worktrees: [
          {
            clientLocalId: 'app-advisor',
            name: 'Orchestrator',
            branchName: '',
          },
        ],
      },
      decisionAlerts: [
        {
          decisionId: decisionId(index),
          clientChatId: 'chat-1',
          clientWorktreeId: 'app-advisor',
          state: 'waiting',
          since: new Date(Date.now() - 60_000).toISOString(),
          botName: 'Release Bot',
          ...alert,
        },
      ],
    }),
  );

async function receive(
  index: number,
  alert: Partial<TelemetryDecisionAlert> = {},
): Promise<void> {
  const { decisionAlerts = [] } = upload(index, alert);
  await deliverDecisionAlerts(
    decisionAlerts.map((parsed) => ({
      userId: 7,
      worktreeExternalId: '11111111-1111-4111-8111-111111111111',
      sourceClientWorktreeId: parsed.clientWorktreeId,
      sourceRelayDeviceId: COMPUTER_ID,
      alert: parsed,
    })),
  );
}
const alerted = (): (string | undefined)[] =>
  mockSent
    .filter((message) => message.notification !== undefined)
    .map((message) => message.data?.decisionId);

describe('a Bot decision becomes one phone alert', () => {
  const serviceAccount = process.env.FCM_SERVICE_ACCOUNT_JSON;

  beforeEach(() => {
    process.env.FCM_SERVICE_ACCOUNT_JSON = JSON.stringify({
      project_id: 'fake',
      client_email: 'fake@example.test',
      private_key: 'fake',
    });
    mockLog.length = 0;
    mockSent.length = 0;
    mockHandoffs.clear();
    Object.assign(mockUser, { pushEnabled: true, decisionAlertsEnabled: true });
  });

  afterAll(() => {
    if (serviceAccount === undefined)
      delete process.env.FCM_SERVICE_ACCOUNT_JSON;
    else process.env.FCM_SERVICE_ACCOUNT_JSON = serviceAccount;
  });

  it('alerts for each decision in a chat, once each, and again when a snooze ends', async () => {
    const since = new Date(Date.now() - 60_000).toISOString();
    await receive(1, { since });
    await receive(2, { since });
    await receive(1, { since });
    expect(alerted()).toEqual([decisionId(1), decisionId(2)]);

    await receive(1, { since: new Date().toISOString() });
    expect(alerted()).toEqual([decisionId(1), decisionId(2), decisionId(1)]);
  });

  it.each([
    ['with its title', 'Which region?', 'Which region?'],
    ['with only the Bot when no title was shared', undefined, undefined],
  ])(
    'names the decision %s and opens it on its computer',
    async (_copy, title, body) => {
      const since = '2026-12-28T12:00:00.000Z';
      await receive(1, { title, since });
      expect(mockSent).toHaveLength(1);
      expect(mockSent[0]?.notification).toEqual({
        title: 'Release Bot needs a decision',
        ...(body === undefined ? {} : { body }),
      });
      expect(mockSent[0]?.data).toEqual({
        type: 'bot_decision',
        decisionId: decisionId(1),
        computerId: COMPUTER_ID,
        since: String(Date.parse(since)),
      });
    },
  );

  it('refuses a title where the organization keeps transcripts private', () => {
    const prohibited = {
      metadata: false,
      transcripts: true,
      plans: false,
      summaries: false,
    };
    const check = (title?: string): void =>
      assertIngestAllowedByOrgPolicy(upload(1, { title }), prohibited);
    expect(() => check('Which region?')).toThrow();
    expect(() => check()).not.toThrow();
  });

  it.each([
    ['decision alerts', () => setDecisionAlertsPreference({ id: 7 }, false)],
    [
      'push',
      () => Promise.resolve(Object.assign(mockUser, { pushEnabled: false })),
    ],
  ])('stays quiet with %s turned off', async (_setting, turnOff) => {
    await turnOff();
    await receive(1);
    expect(mockSent).toEqual([]);
  });

  it('stops at the hourly limit', async () => {
    for (let index = 1; index <= 25; index += 1) await receive(index);
    expect(alerted()).toHaveLength(20);
  });

  it('takes the alert down silently once the decision stops waiting', async () => {
    const since = '2026-12-28T12:00:00.000Z';
    await receive(1, { since });
    await receive(1, { state: 'clear', since });
    await receive(2, { state: 'clear' });
    expect(mockSent).toHaveLength(2);
    expect(mockSent[1]).toMatchObject({
      data: {
        type: 'bot_decision_clear',
        decisionId: decisionId(1),
        since: mockSent[0]?.data?.since,
      },
      apns: { payload: { aps: { contentAvailable: true } } },
    });
    expect(mockSent[1]?.notification).toBeUndefined();
    expect(mockSent[1]?.android?.notification).toBeUndefined();
  });
});
