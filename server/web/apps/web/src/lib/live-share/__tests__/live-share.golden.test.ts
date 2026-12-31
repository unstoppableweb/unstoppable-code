import { randomUUID } from 'node:crypto';
import {
  LIVE_SHARE_MAX_VIEWERS,
  LiveShareAudienceSetResultSchema,
  LiveShareSchema,
  LiveShareSharedWithMeDismissResultSchema,
  LiveShareSharedWithMeOpenResultSchema,
  LiveShareSharedWithMeResultSchema,
  LiveShareTouchResultSchema,
  LiveShareViewerListResultSchema,
  LiveShareViewerRemoveResultSchema,
  LiveShareViewerSchema,
  LiveShareDeleteResultSchema,
} from '@canopy/protocol/canopy-core';
import {
  DEVICE_RELAY_REVOCATIONS_PULL_TIMEOUT_MS,
  DeviceRelayLiveShareRevocationsResponseSchema,
  DeviceRelayLiveShareTokenClaimsSchema,
} from '@canopy/protocol/device-relay';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { EmailSendRequested } from '@canopy/email-events';
import { createEmailRenderer } from '@canopy/email-templates';
import { LIVE_COLLABORATION_SECTION_LABEL } from '@canopy/ui-app/sharing/live-collaboration-copy';
import { z, type ZodType } from 'zod';

type Row = Record<string, unknown> & { id: number };
type SortOrder = 'asc' | 'desc';
type OrderBy = Record<
  string,
  SortOrder | { sort: SortOrder; nulls: 'first' | 'last' }
>;

const CLOCK_START_MS = Date.parse('2026-12-14T10:00:00Z');

const mockDb = {
  now: CLOCK_START_MS,
  nextId: 1000,
  tables: {} as Record<string, Row[]>,
  emails: [] as {
    to: string;
    templateKey: unknown;
    data: unknown;
    key: unknown;
  }[],
  events: [] as EmailSendRequested[],
  flags: new Map<string, boolean>(),
  keys: new Map<string, number>(),
  installs: [] as { userId: number; installId: string; deviceId: string }[],
  ownerLocks: 0,
  warnings: [] as { scope: string; message: unknown; context: unknown }[],
  signals: [] as { userId: unknown; type: unknown; payload: unknown }[],
  lookupFails: new Set<string>(),
};

function rows(name: string): Row[] {
  return (mockDb.tables[name] ??= []);
}

jest.mock('server-only', () => ({}));
jest.mock('@/lib/logger', () => {
  const actual =
    jest.requireActual<typeof import('@/lib/logger')>('@/lib/logger');
  return {
    ...actual,
    loggerFor: (scope: string, meta?: Record<string, unknown>) =>
      new Proxy(actual.loggerFor(scope, meta), {
        get: (target, property, receiver) =>
          property === 'warn'
            ? (message: unknown, context: unknown) => {
                mockDb.warnings.push({ scope, message, context });
              }
            : Reflect.get(target, property, receiver),
      }),
  };
});
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/observability/api-route', () => ({
  v1Route: (_name: string, handler: unknown) => handler,
  internalRoute: (_name: string, handler: unknown) => handler,
}));

jest.mock('@/lib/prisma', () => {
  const value = (v: unknown): unknown => (v instanceof Date ? v.getTime() : v);
  const tables = [
    'user',
    'organization',
    'organizationUser',
    'organizationConfig',
    'sharedContainer',
    'sharedContainerGrant',
    'sharedContainerPendingInvite',
    'liveShareGrantRevocation',
    'liveShareInviteAttempt',
    'workspaceInstance',
    'trackedWorkspace',
    'liveShareBindingRecheck',
    'liveShareAudience',
    'organizationTeam',
    'organizationTeamUser',
  ];
  const all = (name: string): Row[] => (mockDb.tables[name] ??= []);
  const matches = (
    name: string,
    row: Row,
    where: Record<string, unknown> = {},
  ): boolean =>
    Object.entries(where).every(([field, expected]) => {
      if (field === 'OR') {
        return (expected as Record<string, unknown>[]).some((branch) =>
          matches(name, row, branch),
        );
      }
      if (field === 'NOT') {
        return !matches(name, row, expected as Record<string, unknown>);
      }
      const belongsTo = (table: string, id: unknown) => {
        const target = all(table).find((item) => item.id === id);
        return (
          target !== undefined &&
          matches(table, target, expected as Record<string, unknown>)
        );
      };
      if (
        field === 'container' &&
        [
          'sharedContainerGrant',
          'sharedContainerPendingInvite',
          'liveShareBindingRecheck',
        ].includes(name)
      )
        return belongsTo('sharedContainer', row.containerId);
      if (name === 'liveShareAudience' && field === 'team')
        return belongsTo('organizationTeam', row.teamId);
      if (name === 'sharedContainerGrant' && field === 'recipientUser')
        return belongsTo('user', row.recipientUserId);
      if (name === 'workspaceInstance' && field === 'trackedWorkspace')
        return belongsTo('trackedWorkspace', row.trackedWorkspaceId);
      const related = (
        table: string,
        owns: (other: Row) => boolean,
      ): boolean => {
        const { some, none } = expected as {
          some?: Record<string, unknown>;
          none?: Record<string, unknown>;
        };
        const others = all(table).filter(owns);
        if (none !== undefined)
          return !others.some((other) => matches(table, other, none));
        return others.some((other) => matches(table, other, some));
      };
      if (name === 'sharedContainer' && field === 'grants') {
        return related(
          'sharedContainerGrant',
          (grant) => grant.containerId === row.id,
        );
      }
      if (name === 'sharedContainer' && field === 'liveShareAudiences') {
        return related(
          'liveShareAudience',
          (audience) => audience.containerId === row.id,
        );
      }
      if (name === 'user' && field === 'organizationTeamUsers') {
        return related(
          'organizationTeamUser',
          (member) => member.userId === row.id,
        );
      }
      if (name === 'organizationTeam' && field === 'users') {
        return related(
          'organizationTeamUser',
          (member) => member.organizationTeamId === row.id,
        );
      }
      const actual = value(row[field]);
      if (expected === null) return actual === null || actual === undefined;
      if (
        typeof expected === 'object' &&
        expected !== null &&
        !(expected instanceof Date)
      ) {
        const op = expected as Record<string, unknown>;
        if ('not' in op && op.not === null) {
          if (actual === null || actual === undefined) return false;
        }
        if ('not' in op && op.not !== null && actual === value(op.not))
          return false;
        if ('in' in op && !(op.in as unknown[]).includes(actual)) return false;
        if (
          'startsWith' in op &&
          !String(actual).startsWith(String(op.startsWith))
        )
          return false;
        if ('startsWith' in op) return true;
        if ('notIn' in op && (op.notIn as unknown[]).includes(actual))
          return false;
        const n = Number(actual);
        return (
          (op.lt === undefined || n < Number(value(op.lt))) &&
          (op.gt === undefined || n > Number(value(op.gt))) &&
          (op.gte === undefined || n >= Number(value(op.gte))) &&
          (op.lte === undefined || n <= Number(value(op.lte)))
        );
      }
      return actual === value(expected);
    });
  const decorate = (name: string, row: Row): Row => {
    if (name === 'sharedContainerGrant') {
      return {
        ...row,
        container: all('sharedContainer').find(
          (container) => container.id === row.containerId,
        ),
      };
    }
    if (name === 'workspaceInstance') {
      const project = all('trackedWorkspace').find(
        (candidate) => candidate.id === row.trackedWorkspaceId,
      );
      return {
        ...row,
        trackedWorkspace: project && {
          ...project,
          ownerOrganization:
            all('organization').find(
              (organization) => organization.id === project.ownerOrganizationId,
            ) ?? null,
        },
      };
    }
    if (name === 'user') {
      return {
        ...row,
        verifiedEmails: all('userVerifiedEmail')
          .filter((entry) => entry.userId === row.id)
          .map((entry) => ({ email: entry.email })),
      };
    }
    return { ...row };
  };
  const uniqueKeys: Record<string, string[][]> = {
    sharedContainer: [['ownerUserId', 'hostDeviceId', 'hostEntryId']],
    sharedContainerGrant: [['containerId', 'recipientUserId']],
    sharedContainerPendingInvite: [['containerId', 'normalizedEmail']],
    liveShareAudience: [['containerId']],
  };
  const queueRechecks = (ownerUserId: unknown, workspaceId: unknown): void => {
    const everyShare = String(workspaceId).startsWith('released_');
    for (const container of all('sharedContainer')) {
      if (
        container.ownerUserId !== ownerUserId ||
        container.hostWorkspaceId == null ||
        (!everyShare && container.hostWorkspaceId !== workspaceId)
      ) {
        continue;
      }
      const queued = all('liveShareBindingRecheck').find(
        (recheck) => recheck.containerId === container.id,
      );
      if (queued !== undefined) {
        Object.assign(queued, {
          updatedAt: new Date(mockDb.now),
          version: Number(queued.version) + 1,
          failedAttempts: 0,
          retryAt: null,
        });
        continue;
      }
      mockDb.nextId += 1;
      all('liveShareBindingRecheck').push({
        id: mockDb.nextId,
        containerId: container.id,
        version: 0,
        failedAttempts: 0,
        retryAt: null,
        createdAt: new Date(mockDb.now),
        updatedAt: new Date(mockDb.now),
      });
    }
  };
  const bindingChanged = (name: string, row: Row): void => {
    if (name === 'workspaceInstance') {
      queueRechecks(row.actorUserId, row.localWorkspaceId);
    }
    if (name === 'trackedWorkspace') {
      for (const instance of all('workspaceInstance')) {
        if (instance.trackedWorkspaceId === row.id) {
          queueRechecks(instance.actorUserId, instance.localWorkspaceId);
        }
      }
    }
  };
  const remove = (name: string, doomed: Row[]): void => {
    mockDb.tables[name] = all(name).filter((row) => !doomed.includes(row));
    for (const row of doomed) {
      if (name === 'workspaceInstance') bindingChanged(name, row);
      const cascade = (child: string, match: (r: Row) => boolean) =>
        remove(child, all(child).filter(match));
      if (name === 'trackedWorkspace')
        cascade(
          'workspaceInstance',
          (item) => item.trackedWorkspaceId === row.id,
        );
      if (name === 'organizationTeamUser')
        cascade(
          'sharedContainerGrant',
          (g) =>
            g.teamId === row.organizationTeamId &&
            g.recipientUserId === row.userId,
        );
      if (name === 'organizationTeam') {
        cascade('organizationTeamUser', (m) => m.organizationTeamId === row.id);
        cascade('liveShareAudience', (a) => a.teamId === row.id);
      }
      if (name === 'organizationUser')
        cascade(
          'sharedContainerGrant',
          (g) =>
            g.organizationId === row.organizationId &&
            g.recipientUserId === row.userId,
        );
      if (name === 'sharedContainer')
        for (const child of [
          'liveShareAudience',
          'liveShareBindingRecheck',
          'sharedContainerGrant',
          'sharedContainerPendingInvite',
        ])
          cascade(child, (r) => r.containerId === row.id);
      if (name === 'sharedContainerGrant') {
        mockDb.nextId += 1;
        all('liveShareGrantRevocation').push({
          id: mockDb.nextId,
          grantExternalId: row.externalId,
          revokedAt: new Date(mockDb.now),
        });
      }
    }
  };
  const first =
    (name: string) =>
    async ({ where }: { where?: Record<string, unknown> }) => {
      const row = all(name).find((candidate) =>
        matches(name, candidate, where),
      );
      return row === undefined ? null : decorate(name, row);
    };
  const model = (name: string) => ({
    findFirst: first(name),
    findUnique: first(name),
    findMany: async ({
      where,
      orderBy,
      take,
    }: {
      where?: Record<string, unknown>;
      orderBy?: OrderBy | readonly OrderBy[];
      take?: number;
    }) => {
      const keys = (
        Array.isArray(orderBy) ? orderBy : [orderBy ?? { id: 'asc' }]
      ).flatMap((entry: OrderBy) => Object.entries(entry));
      const compare = (a: Row, b: Row): number => {
        for (const [field, order] of keys) {
          const { sort, nulls } =
            typeof order === 'string' ? { sort: order, nulls: 'last' } : order;
          const [x, y] = [a[field], b[field]];
          if (x == null || y == null) {
            if (x == null && y == null) continue;
            return (x == null) === (nulls === 'first') ? -1 : 1;
          }
          const d = Number(value(x)) - Number(value(y));
          if (d !== 0) return sort === 'asc' ? d : -d;
        }
        return 0;
      };
      return all(name)
        .filter((row) => matches(name, row, where))
        .sort(compare)
        .slice(0, take)
        .map((row) => decorate(name, row));
    },
    count: async ({ where }: { where?: Record<string, unknown> }) =>
      all(name).filter((row) => matches(name, row, where)).length,
    create: async ({ data }: { data: Record<string, unknown> }) => {
      mockDb.nextId += 1;
      const row: Row = {
        externalId: randomUUID(),
        createdAt: new Date(mockDb.now),
        updatedAt: new Date(mockDb.now),
        ...(name === 'sharedContainerGrant' && {
          acceptedAt: null,
          dismissedAt: null,
          viaAudience: false,
          teamId: null,
        }),
        ...(name === 'sharedContainer' && { activityAt: null }),
        ...data,
        id: mockDb.nextId,
      };
      for (const key of uniqueKeys[name] ?? []) {
        if (
          all(name).some((other) =>
            key.every((field) => other[field] === row[field]),
          )
        ) {
          throw Object.assign(new Error('Unique constraint failed'), {
            code: 'P2002',
          });
        }
      }
      all(name).push(row);
      bindingChanged(name, row);
      return decorate(name, row);
    },
    update: async ({
      where,
      data,
    }: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }) => {
      const row = all(name).find((candidate) =>
        matches(name, candidate, where),
      );
      if (row === undefined) throw new Error('Record to update not found');
      bindingChanged(name, { ...row });
      Object.assign(row, data);
      bindingChanged(name, row);
      return decorate(name, row);
    },
    updateMany: async ({
      where,
      data,
    }: {
      where?: Record<string, unknown>;
      data: Record<string, unknown>;
    }) => {
      const matched = all(name).filter((row) => matches(name, row, where));
      for (const row of matched) {
        bindingChanged(name, { ...row });
        Object.assign(row, data);
        if ('updatedAt' in row) row.updatedAt = new Date(mockDb.now);
        bindingChanged(name, row);
      }
      return { count: matched.length };
    },
    deleteMany: async ({ where }: { where?: Record<string, unknown> }) => {
      const doomed = all(name).filter((row) => matches(name, row, where));
      remove(name, doomed);
      return { count: doomed.length };
    },
  });
  const prisma: Record<string, unknown> = Object.fromEntries(
    tables.map((name) => [name, model(name)]),
  );
  prisma.$transaction = async (run: (tx: unknown) => Promise<unknown>) =>
    run(prisma);
  prisma.$executeRaw = async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    const sql = strings.join('?');
    if (sql.includes('pg_advisory_xact_lock')) mockDb.ownerLocks += 1;
    if (sql.includes('SET "accepted_at" =')) {
      const grant = all('sharedContainerGrant').find(
        (row) => row.id === values[0],
      );
      if (!grant || grant.acceptedAt != null) return 0;
      grant.acceptedAt = new Date(mockDb.now);
    }
    if (sql.includes('SET "activity_at" =')) {
      const container = all('sharedContainer').find(
        (row) => row.id === values[0],
      );
      const last = container?.activityAt;
      if (
        !container ||
        (last instanceof Date &&
          last.getTime() > mockDb.now - Number(values[1]) * 1_000)
      )
        return 0;
      container.activityAt = new Date(mockDb.now);
    }
    if (sql.includes('SET "dismissed_at" = (')) {
      const grant = all('sharedContainerGrant').find(
        (row) => row.id === values[0],
      );
      if (!grant || grant.dismissedAt != null) return 0;
      grant.dismissedAt = new Date(mockDb.now);
    }
    return 1;
  };
  prisma.$queryRaw = async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    if (strings.join('?').includes('SET "dismissed_at" = NULL')) {
      const [containerId, externalId] = values;
      return all('sharedContainerGrant')
        .filter(
          (grant) =>
            grant.containerId === containerId &&
            grant.externalId === externalId &&
            grant.dismissedAt != null,
        )
        .map((grant) => {
          grant.dismissedAt = null;
          return { recipient_user_id: grant.recipientUserId };
        });
    }
    const [id] = values;
    return all('sharedContainerGrant').some((grant) => grant.id === id)
      ? [{ id }]
      : [];
  };
  return { prisma };
});

jest.mock('@/lib/realtime/publish', () => ({
  publishRealtimeEvent: async (
    scope: { ownerUserId: unknown },
    input: { type: unknown; payload: unknown },
  ) => {
    mockDb.signals.push({
      userId: scope.ownerUserId,
      type: input.type,
      payload: input.payload,
    });
    return { id: mockDb.signals.length, published: true };
  },
}));

jest.mock('@/lib/object-storage', () => {
  const base = 'https://storage.example.test/assets/';
  return {
    getObjectStore: async () => ({
      publicUrl: (key: string) => `${base}${key}`,
      keyFromPublicUrl: (url: string) =>
        url.startsWith(base) ? url.slice(base.length) : null,
    }),
  };
});

jest.mock('@/lib/verified-email-user', () => ({
  findActiveUserByVerifiedEmail: async (email: string) => {
    const lower = email.toLowerCase();
    if (mockDb.lookupFails.has(lower)) throw new Error('lookup failed');
    const owners = (mockDb.tables.user ?? []).filter(
      (user) =>
        user.status === 'ACTIVE' &&
        user.isAnonymous !== true &&
        ((user.emailVerified === true && user.email === lower) ||
          (mockDb.tables.userVerifiedEmail ?? []).some(
            (entry) => entry.userId === user.id && entry.email === lower,
          )),
    );
    return owners.length === 1 ? owners[0] : null;
  },
}));

jest.mock('@/lib/teams/team-service', () => {
  class TeamServiceError extends Error {
    constructor(
      readonly status: number,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    TeamServiceError,
    requireMembership: async (userId: number, orgExternalId: string) => {
      const organization = (mockDb.tables.organization ?? []).find(
        (row) => row.externalId === orgExternalId,
      );
      const member =
        organization !== undefined &&
        (mockDb.tables.organizationUser ?? []).some(
          (row) =>
            row.organizationId === organization.id && row.userId === userId,
        );
      if (!organization || !member)
        throw new TeamServiceError(404, 'Organization not found');
      return {
        orgId: organization.id,
        orgExternalId,
        orgName: organization.name,
        isPersonal: organization.personalOwnerUserId != null,
        personalOwnerUserId: organization.personalOwnerUserId ?? null,
        role: 'MEMBER',
      };
    },
  };
});

jest.mock('@/lib/brand', () => ({
  ...jest.requireActual('@/lib/brand'),
  requireBrandForRequest: async () => ({ id: 'canopy' }),
}));
jest.mock('@/lib/email/email-transport-composition', () => ({
  ...jest.requireActual('@/lib/email/email-transport-composition'),
  submitEmailEvent: async (event: EmailSendRequested) => {
    mockDb.events.push(event);
    for (const recipient of event.recipients) {
      const payload = event.payload as {
        templateKey?: unknown;
        templateDataJson?: string;
        businessKey?: unknown;
      };
      mockDb.emails.push({
        to: recipient.email,
        templateKey: payload.templateKey,
        data: JSON.parse(payload.templateDataJson ?? '{}'),
        key: payload.businessKey,
      });
    }
    return { status: 'accepted' };
  },
}));

jest.mock('@/lib/feature-flags/context', () => ({
  normalizeFeatureFlagEmail: (value: string) => value.trim().toLowerCase(),
  buildBrowserUserFeatureFlagContext: async (user: {
    externalId?: string;
    email: string;
  }) => ({ kind: 'user', key: user.externalId ?? user.email }),
}));
jest.mock('@/lib/feature-flags/server', () => ({
  variation: async (key: string, context: { key: string }) => {
    if (key !== 'canopy-live-share') throw new Error(`unexpected ${key}`);
    return mockDb.flags.get(context.key) ?? true;
  },
}));

jest.mock('@/lib/canopy-api-auth', () => ({
  isGuestPrincipal: (user: { isGuest?: boolean }) => user.isGuest === true,
  getCurrentCanopyApiUser: async (request: Request) => {
    const token = (request.headers.get('authorization') ?? '').replace(
      /^Bearer /,
      '',
    );
    const userId = mockDb.keys.get(token);
    const user = (mockDb.tables.user ?? []).find((row) => row.id === userId);
    if (!user) return { ok: false, status: 401, error: 'Unauthorized' };
    return {
      ok: true,
      user: {
        id: user.id,
        externalId: user.externalId,
        apiKeyId: 1,
        isServiceAccount: user.isServiceAccount === true,
      },
    };
  },
}));
jest.mock('@/lib/device-relay/config', () => ({
  readDeviceRelayConfig: () => ({
    secret: 's'.repeat(40),
    relayUrl: 'wss://relay.example.test/v2/connect',
  }),
  readDeviceRelayRevocationsSecret: () => 'r'.repeat(40),
}));
jest.mock('@/lib/device-relay/revocations', () => ({
  DEVICE_RELAY_REVOCATION_RETENTION_MS: 24 * 60 * 60_000,
  readDatabaseTimeMs: async () => mockDb.now,
  readDesktopMintTimeMs: async () => mockDb.now,
}));
jest.mock('@/lib/device-relay/install-binding', () => ({
  rememberRelayInstall: async (
    userId: number,
    installId: string,
    deviceId: string,
  ) => {
    mockDb.installs.push({ userId, installId, deviceId });
  },
}));
let mockRemoteControlEntitlement = 'allowed';
jest.mock('@/lib/remote-control-entitlement', () => ({
  checkRemoteControlAdmissionEntitlement: async () =>
    mockRemoteControlEntitlement,
}));
jest.mock('@/lib/session-user', () => ({
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
  getCurrentSessionUser: async (request: Request) => {
    const match = /^Bearer session-(\d+)$/.exec(
      request.headers.get('authorization') ?? '',
    );
    const user = (mockDb.tables.user ?? []).find(
      (row) => match !== null && row.id === Number(match[1]),
    );
    if (!user || user.status !== 'ACTIVE')
      return { ok: false, response: new Response(null, { status: 401 }) };
    return {
      ok: true,
      user: {
        id: user.id,
        externalId: user.externalId,
        isAnonymous: user.isAnonymous === true,
      },
    };
  },
}));

// eslint-disable-next-line import/first
import { GET as pullGrantRevocations } from '@/app/api/internal/device-relay/live-share-revocations/route';
// eslint-disable-next-line import/first
import { POST as mintToken } from '@/app/api/v1/device-relay/token/route';
// eslint-disable-next-line import/first
import { GET as listForPhone } from '@/app/api/v1/live-share/shared-with-me/route';
// eslint-disable-next-line import/first
import {
  revokeOutsideLiveShares,
  sweepOutsideLiveShares,
} from '@/lib/live-share/live-share-organization';
// eslint-disable-next-line import/first
import {
  LIVE_SHARE_BINDING_RECHECK_BATCH,
  LIVE_SHARE_BINDING_RECHECK_BUDGET_MS,
  LIVE_SHARE_BINDING_RECHECK_FIRST_RETRY_MS,
} from '@/lib/live-share/live-share-binding-rechecks';
// eslint-disable-next-line import/first
import { releasedLocalWorkspaceId } from '@/lib/tracked-workspaces/local-checkout-binding';
// eslint-disable-next-line import/first
import { prisma } from '@/lib/prisma';
// eslint-disable-next-line import/first
import type { WebCoreSession } from '@/lib/web-core/connections';
// eslint-disable-next-line import/first
import { callWebCoreOperation } from '@/lib/web-core/in-process';
// eslint-disable-next-line import/first
import { webCoreGrants } from '@/lib/web-core/manifest';
// eslint-disable-next-line import/first
import { outcome, webCoreTestSession } from '../../web-core/__tests__/outcome';

const ORG = 1;
const ORG_EXTERNAL_ID = '6f1c1b1e-0000-4000-8000-000000000001';
const OWNER = 10;
const MEMBER = 11;
const OUTSIDER = 12;
const GUEST = 13;
const SERVICE = 14;
const UNVERIFIED = 15;
const HOST_DEVICE = 'AAAAAAAAAAAAAAAAAAAAAA';
const VIEWER_DEVICE = 'BBBBBBBBBBBBBBBBBBBBBB';

function addUser(
  id: number,
  email: string,
  overrides: Record<string, unknown> = {},
): void {
  rows('user').push({
    id,
    externalId: `00000000-0000-4000-8000-0000000000${id}`,
    name: `User ${id}`,
    image: null,
    email,
    emailVerified: true,
    status: 'ACTIVE',
    isAnonymous: false,
    isServiceAccount: false,
    role: 'user',
    ...overrides,
  });
  mockDb.keys.set(`key-${id}`, id);
}

function externalIdOf(id: number): string {
  return `00000000-0000-4000-8000-0000000000${id}`;
}

function pinClock(): void {
  jest.useFakeTimers({
    now: CLOCK_START_MS,
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  });
}

afterEach(() => {
  jest.useRealTimers();
});

beforeEach(() => {
  pinClock();
  mockDb.tables = {};
  mockDb.emails = [];
  mockDb.events = [];
  mockDb.flags = new Map();
  mockDb.keys = new Map();
  mockDb.installs = [];
  mockDb.ownerLocks = 0;
  mockDb.warnings = [];
  mockDb.signals = [];
  mockDb.lookupFails = new Set();
  addUser(OWNER, 'owner@example.com');
  addUser(MEMBER, 'member@example.com');
  addUser(OUTSIDER, 'outsider@example.com');
  addUser(GUEST, 'guest@example.com', { isAnonymous: true });
  addUser(SERVICE, 'bot@example.com', { isServiceAccount: true });
  addUser(UNVERIFIED, 'later@example.com', { emailVerified: false });
  rows('organization').push({
    id: ORG,
    externalId: ORG_EXTERNAL_ID,
    name: 'Acme',
    personalOwnerUserId: null,
  });
  rows('organizationUser').push(
    { id: 1, organizationId: ORG, userId: OWNER },
    { id: 2, organizationId: ORG, userId: MEMBER },
  );
});

function desktopSession(userId: number): WebCoreSession {
  const base = webCoreTestSession(userId);
  const user = rows('user').find((row) => row.id === userId);
  return {
    ...base,
    auth: { kind: 'desktop-key', userApiKeyId: userId },
    principalId: `user:${externalIdOf(userId)}`,
    user: {
      ...base.user,
      externalId: externalIdOf(userId),
      name: String(user?.name ?? 'User'),
      email: String(user?.email ?? 'user@example.com'),
    },
  };
}

function call<T extends ZodType>(
  userId: number,
  method: string,
  params: unknown,
  result: T,
  session: WebCoreSession = desktopSession(userId),
) {
  return outcome(callWebCoreOperation(session, method, params, result));
}

function createShare(ownerId = OWNER, extra: Record<string, unknown> = {}) {
  return call(
    ownerId,
    'core.liveShare.share.create',
    {
      kind: 'worktree',
      hostDeviceId: HOST_DEVICE,
      entryId: `wt-${ownerId}`,
      title: 'Fix login',
      workspaceClientLocalId: `ws-${ownerId}`,
      ...extra,
    },
    LiveShareSchema,
  );
}
async function share(ownerId = OWNER, extra: Record<string, unknown> = {}) {
  const created = await createShare(ownerId, extra);
  if (!created.ok) throw new Error(created.error.message);
  return created.result.shareId;
}

function add(shareId: string, email: string, ownerId = OWNER) {
  return call(
    ownerId,
    'core.liveShare.viewer.add',
    { shareId, email },
    LiveShareViewerSchema,
  );
}

async function invite(shareId: string, email = 'outsider@example.com') {
  const viewer = await add(shareId, email);
  if (!viewer.ok) throw new Error(viewer.error.message);
  return viewer.result.viewerId;
}
function person(id: number) {
  return only(
    rows('user').filter((row) => row.id === id),
    'user',
  );
}
const memberEmail = 'member@example.com',
  outsideEmail = 'outsider@example.com',
  pendingEmail = 'nobody@example.com';
async function orgShare(): Promise<string> {
  bindWorkspace(OWNER, 'ws-10', ORG);
  return share();
}

function open(userId: number, grantId: string) {
  return call(
    userId,
    'core.liveShare.sharedWithMe.open',
    { grantId },
    LiveShareSharedWithMeOpenResultSchema,
  );
}

function disableOutsideSharing() {
  rows('organizationConfig').push({
    id: 1,
    organizationId: ORG,
    allowExternalLiveSharing: false,
  });
}

function removeViewer(shareId: string, viewerId: unknown) {
  return call(
    OWNER,
    'core.liveShare.viewer.remove',
    { shareId, viewerId },
    LiveShareViewerRemoveResultSchema,
  );
}

function listViewers(shareId: string, features?: string[]) {
  return call(
    OWNER,
    'core.liveShare.viewer.list',
    { shareId, ...(features && { features }) },
    LiveShareViewerListResultSchema,
  );
}

function endShare(shareId: string) {
  return call(
    OWNER,
    'core.liveShare.share.delete',
    { shareId },
    LiveShareDeleteResultSchema,
  );
}

function sharedWithMe(userId: number, features?: string[]) {
  return call(
    userId,
    'core.liveShare.sharedWithMe.list',
    features ? { features } : {},
    LiveShareSharedWithMeResultSchema,
  );
}

function project(organizationId: number | null, ownerId = OWNER) {
  mockDb.nextId += 1;
  const project: Row = {
    id: mockDb.nextId,
    ownerType: organizationId === null ? 'USER' : 'ORGANIZATION',
    ownerUserId: organizationId === null ? ownerId : null,
    ownerOrganizationId: organizationId,
    state: 'ACTIVE',
  };
  rows('trackedWorkspace').push(project);
  return project;
}
function bindWorkspace(
  ownerId: number,
  localWorkspaceId: string,
  organizationId: number | null,
  state = 'READY',
  deviceId = randomUUID(),
): Row {
  const tracked = project(organizationId, ownerId);
  mockDb.nextId += 1;
  const instance: Row = {
    id: mockDb.nextId,
    trackedWorkspaceId: tracked.id,
    actorUserId: ownerId,
    deviceId,
    installationGeneration: 1,
    localWorkspaceId,
    state,
  };
  rows('workspaceInstance').push(instance);
  return instance;
}

async function mint(userId: number, grantId: string, kind?: string) {
  const response = await mintToken(
    new Request('https://web.example.test/api/v1/device-relay/token', {
      method: 'POST',
      headers: { authorization: `Bearer key-${userId}` },
      body: JSON.stringify({
        deviceId: VIEWER_DEVICE,
        installId: '7d1f0c52-0000-4000-8000-000000000042',
        ...(kind === undefined ? {} : { kind }),
        liveShare: { grantId },
      }),
    }),
  );
  return {
    status: response.status,
    body: (await response.json()) as { token?: string; code?: string },
  };
}

async function phoneMint(
  userId: number,
  grantId: string,
  headers: Record<string, string> = {
    authorization: `Bearer session-${userId}`,
  },
) {
  const response = await mintToken(
    new Request('https://web.example.test/api/v1/device-relay/token', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        deviceId: VIEWER_DEVICE,
        kind: 'mobile',
        liveShare: { grantId },
      }),
    }),
  );
  return {
    status: response.status,
    body: (await response.json()) as { token?: string; code?: string },
  };
}

async function phoneList(authorization: string) {
  const response = await listForPhone(
    new Request('https://web.example.test/api/v1/live-share/shared-with-me', {
      headers: { authorization, cookie: 'session=browser' },
    }),
  );
  return {
    status: response.status,
    body: (await response.json()) as {
      shares?: { grantId: string; hostDeviceId: string }[];
    },
  };
}

async function pullRevocations() {
  const response = await pullGrantRevocations(
    new Request(
      'https://web.example.test/api/internal/device-relay/live-share-revocations?after=0',
      { headers: { authorization: `Bearer ${'r'.repeat(40)}` } },
    ),
  );
  expect(response.status).toBe(200);
  return DeviceRelayLiveShareRevocationsResponseSchema.parse(
    await response.json(),
  );
}

function only<T>(items: readonly T[], what: string): T {
  const [item, ...rest] = items;
  if (item === undefined || rest.length > 0)
    throw new Error(`Expected exactly one ${what}.`);
  return item;
}

function claimsOf(token: string) {
  const [payload] = token.split('.');
  return DeviceRelayLiveShareTokenClaimsSchema.parse(
    JSON.parse(Buffer.from(payload ?? '', 'base64url').toString('utf8')),
  );
}

describe('live share on the web core', () => {
  it('serves only desktop keys, never browsers or agent sessions', () => {
    const owner = desktopSession(OWNER);
    for (const auth of [
      { kind: 'browser', sessionId: 1 } as const,
      { kind: 'agent-chat', chatId: 'c' } as const,
    ]) {
      const grants = webCoreGrants(owner.principalId, auth as never);
      expect(grants.has('core.liveShare.owner')).toBe(false);
      expect(grants.has('core.liveShare.viewer')).toBe(false);
    }
    const desktop = webCoreGrants(owner.principalId, owner.auth);
    expect(desktop.has('core.liveShare.owner')).toBe(true);
    expect(desktop.has('core.liveShare.viewer')).toBe(true);
  });

  it('takes the organization from the owner’s project binding, never from the desktop, and shares an unbound workspace as personal', async () => {
    const create = (id: number, workspaceClientLocalId: string, extra = {}) =>
      createShare(id, {
        kind: 'coworkEntry',
        entryId: 'e-' + workspaceClientLocalId,
        title: 'Notes',
        workspaceClientLocalId,
        ...extra,
      });
    const personal = await create(OUTSIDER, 'ws-personal');
    expect(personal).toMatchObject({
      ok: true,
      result: { kind: 'coworkEntry', organizationId: null },
    });
    const again = await create(OUTSIDER, 'ws-personal');
    expect(again.ok && personal.ok && again.result.shareId).toBe(
      personal.ok && personal.result.shareId,
    );
    bindWorkspace(OUTSIDER, 'ws-registered', null);
    expect(await create(OUTSIDER, 'ws-registered')).toMatchObject({
      ok: true,
      result: { organizationId: null },
    });
    const defaultChats = `cowork-org-${ORG_EXTERNAL_ID}`;
    bindWorkspace(OWNER, defaultChats, ORG);
    bindWorkspace(OWNER, defaultChats, ORG, 'CLAIMED');
    expect(await create(OWNER, defaultChats)).toMatchObject({
      ok: true,
      result: { organizationId: ORG_EXTERNAL_ID },
    });
    expect(
      await create(OWNER, 'ws-claimed', { organizationId: ORG_EXTERNAL_ID }),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
    expect(rows('sharedContainer')).toHaveLength(3);
  });

  it('shares an organization-bound workspace as the organization’s even when the desktop says nothing, with outside sharing applied', async () => {
    const shareId = await orgShare();
    const created = rows('sharedContainer').find(
      (row) => row.externalId === shareId,
    );
    expect(created).toMatchObject({
      organizationId: ORG,
      hostWorkspaceId: 'ws-10',
    });
    disableOutsideSharing();
    expect(await add(shareId, outsideEmail)).toMatchObject({
      ok: false,
      error: { code: 'core.liveShare.outsideSharingDisabled' },
    });
    expect((await add(shareId, memberEmail)).ok).toBe(true);
    expect(rows('sharedContainerGrant')).toMatchObject([
      { recipientUserId: MEMBER, audience: 'ORGANIZATION' },
    ]);
  });

  it('refuses to share a workspace whose binding is released, someone else’s, ambiguous or in an organization the owner left', async () => {
    const create = (user: number, workspaceClientLocalId: string) =>
      createShare(user, {
        workspaceClientLocalId,
        entryId: 'wt-' + workspaceClientLocalId,
      });
    const refused = async (user: number, ws: string) =>
      expect(await create(user, ws)).toMatchObject({
        ok: false,
        error: {
          kind: 'failed_precondition',
          code: 'core.liveShare.workspaceUnverified',
        },
      });
    for (const state of ['DETACHED', 'ACCESS_REVOKED']) {
      bindWorkspace(OWNER, state, ORG, state);
      await refused(OWNER, state);
    }
    const rekeyed = bindWorkspace(OWNER, 'placeholder', ORG, 'DETACHED');
    rekeyed.localWorkspaceId = releasedLocalWorkspaceId(
      Number(rekeyed.trackedWorkspaceId),
      'ws-rekeyed',
    );
    await refused(OWNER, 'ws-rekeyed');
    bindWorkspace(OWNER, 'ws-split', ORG);
    bindWorkspace(OWNER, 'ws-split', null);
    await refused(OWNER, 'ws-split');
    const foreign = bindWorkspace(OWNER, 'ws-foreign', null);
    const project = rows('trackedWorkspace').find(
      (row) => row.id === foreign.trackedWorkspaceId,
    );
    if (project) project.ownerUserId = MEMBER;
    await refused(OWNER, 'ws-foreign');
    bindWorkspace(OUTSIDER, 'ws-not-member', ORG);
    await refused(OUTSIDER, 'ws-not-member');
    rows('organization').push(
      {
        id: 3,
        externalId: '6f1c1b1e-0000-4000-8000-000000000003',
        name: 'Member (personal)',
        personalOwnerUserId: MEMBER,
      },
      {
        id: 4,
        externalId: '6f1c1b1e-0000-4000-8000-000000000004',
        name: 'Outsider (personal)',
        personalOwnerUserId: OUTSIDER,
      },
    );
    bindWorkspace(OUTSIDER, 'ws-their-personal', 3);
    await refused(OUTSIDER, 'ws-their-personal');
    const defaultChats = `cowork-org-${ORG_EXTERNAL_ID}`;
    await refused(OWNER, defaultChats);
    bindWorkspace(OWNER, defaultChats, ORG, 'DETACHED');
    await refused(OWNER, defaultChats);
    await refused(
      OUTSIDER,
      releasedLocalWorkspaceId(Number(rows('trackedWorkspace')[0]?.id), 'ws-x'),
    );
    expect(rows('sharedContainer')).toHaveLength(0);
    bindWorkspace(OWNER, defaultChats, ORG);
    expect(
      await createShare(OWNER, {
        kind: 'coworkEntry',
        entryId: 'chat-1',
        title: 'Chat',
        workspaceClientLocalId: defaultChats,
      }),
    ).toMatchObject({ ok: true, result: { organizationId: ORG_EXTERNAL_ID } });
    mockDb.tables.sharedContainer = [];
    for (const [workspace, organization, state] of [
      ['ws-own-personal', 4, 'READY'],
      ['ws-own-personal-released', 4, 'DETACHED'],
      ['ws-old-personal', null, 'DETACHED'],
    ] as const) {
      bindWorkspace(OUTSIDER, workspace, organization, state);
      expect(await create(OUTSIDER, workspace)).toMatchObject({
        ok: true,
        result: { organizationId: null },
      });
    }
  });

  const OTHER_ORG = 2;
  const addOtherOrganization = (): void => {
    rows('organization').push({
      id: OTHER_ORG,
      externalId: '6f1c1b1e-0000-4000-8000-000000000002',
      name: 'Other',
      personalOwnerUserId: null,
    });
    rows('organizationUser').push({
      id: 3,
      organizationId: OTHER_ORG,
      userId: OWNER,
    });
  };
  it('rechecks the workspace’s organization at every mint, and never moves a share to another workspace or kind', async () => {
    const shareId = await orgShare();
    const memberGrant = await invite(shareId, memberEmail);
    const outsideGrant = await invite(shareId);
    expect((await mint(MEMBER, memberGrant)).status).toBe(200);
    expect((await mint(OUTSIDER, outsideGrant)).status).toBe(200);
    expect(mockDb.installs).toEqual([]);

    mockDb.tables.organizationUser = rows('organizationUser').filter(
      (row) => row.userId !== MEMBER,
    );
    expect((await mint(MEMBER, memberGrant)).body.code).toBe(
      'live_share_unavailable',
    );

    const binding = rows('workspaceInstance')[0];
    if (binding) binding.state = 'DETACHED';
    expect((await mint(OUTSIDER, outsideGrant)).status).toBe(403);
    addOtherOrganization();
    bindWorkspace(OWNER, 'ws-10', OTHER_ORG);
    expect((await mint(OUTSIDER, outsideGrant)).status).toBe(403);
    expect(await createShare()).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.liveShare.organizationChanged',
      },
    });
    for (const [change, message] of [
      [
        { workspaceClientLocalId: 'ws-elsewhere' },
        'This entry is already shared from another workspace.',
      ],
      [
        { kind: 'coworkEntry' },
        'This entry is already shared as a different kind.',
      ],
    ] as const)
      expect(await createShare(OWNER, change)).toMatchObject({
        ok: false,
        error: { kind: 'conflict', message },
      });
    expect(
      rows('sharedContainer').find((row) => row.externalId === shareId),
    ).toMatchObject({ organizationId: ORG, hostWorkspaceId: 'ws-10' });
  });

  describe('when the shared workspace’s binding changes', () => {
    const bindingOf = (workspace: string): Row =>
      only(
        rows('workspaceInstance').filter(
          (row) => row.localWorkspaceId === workspace,
        ),
        `binding of ${workspace}`,
      );
    const claim = (organizationId: number | null, workspace = 'ws-10') =>
      prisma.workspaceInstance.create({
        data: {
          trackedWorkspaceId: project(organizationId).id,
          actorUserId: OWNER,
          deviceId: randomUUID(),
          installationGeneration: 1,
          bindingGeneration: 1,
          location: 'LOCAL',
          localWorkspaceId: workspace,
          state: 'READY',
        },
      });

    type Grant = [number, string];
    async function connectedShare(organizationId: number | null) {
      const shareId =
        organizationId === null ? await share() : await orgShare();
      const grants: [Grant, Grant] = [
        [MEMBER, await invite(shareId, memberEmail)],
        [OUTSIDER, await invite(shareId)],
      ];
      for (const [id, grant] of grants)
        expect((await mint(id, grant)).status).toBe(200);
      await invite(shareId, pendingEmail);
      return { shareId, grants };
    }

    const retryWithin = (delayMs: number) => ({
      asymmetricMatch: (actual: unknown) =>
        actual instanceof Date &&
        actual.getTime() >= mockDb.now + delayMs &&
        actual.getTime() < mockDb.now + delayMs + 1_000,
      toString: () => `a retry about ${delayMs} ms from now`,
    });

    async function expectRevoked(
      shareId: string,
      grants: readonly [number, string][],
    ) {
      const pulled = await pullRevocations();
      expect(pulled.revocations).toEqual(
        expect.arrayContaining(
          grants.map(([, grantId]) => ({ grantId, revokedAt: mockDb.now })),
        ),
      );
      for (const [userId, grantId] of grants) {
        expect((await mint(userId, grantId)).body.code).toBe(
          'live_share_unavailable',
        );
        expect(await sharedWithMe(userId)).toEqual({
          ok: true,
          result: { shares: [], nextCursor: null },
        });
      }
      expect(await listViewers(shareId)).toEqual({
        ok: true,
        result: { viewers: [], maxViewers: LIVE_SHARE_MAX_VIEWERS },
      });
      expect(rows('liveShareBindingRecheck')).toEqual([]);
    }

    const workspace = 'ws-10';
    const binding = () => bindingOf(workspace);
    const projectWhere = () => ({ id: Number(binding().trackedWorkspaceId) });
    const detach = (ws = workspace) =>
      prisma.workspaceInstance.updateMany({
        where: { id: bindingOf(ws).id },
        data: { state: 'DETACHED' },
      });
    const revoke = () =>
      prisma.workspaceInstance.updateMany({
        where: { id: binding().id },
        data: { state: 'ACCESS_REVOKED' },
      });
    it.each([
      ['detaches', () => detach()],
      ['loses access', revoke],
      [
        'is re-keyed',
        () =>
          prisma.workspaceInstance.updateMany({
            where: { id: binding().id },
            data: {
              localWorkspaceId: releasedLocalWorkspaceId(
                projectWhere().id,
                workspace,
              ),
              state: 'DETACHED',
            },
          }),
      ],
      [
        'changes organization',
        () => {
          addOtherOrganization();
          return prisma.trackedWorkspace.updateMany({
            where: projectWhere(),
            data: { ownerOrganizationId: OTHER_ORG },
          });
        },
      ],
      [
        'has a deleted project',
        () =>
          prisma.trackedWorkspace.updateMany({
            where: projectWhere(),
            data: { state: 'DELETED' },
          }),
      ],
      [
        'loses its project and bindings',
        () => prisma.trackedWorkspace.deleteMany({ where: projectWhere() }),
      ],
      ['gains a conflicting binding', () => claim(null)],
    ] as const)(
      'revokes every connected viewer of an organization share whose workspace %s',
      async (_change, change) => {
        const { shareId, grants } = await connectedShare(ORG);
        await change();
        await expectRevoked(shareId, grants);
      },
    );

    it('revokes every connected viewer of a personal share whose workspace an organization claims', async () => {
      const { shareId, grants } = await connectedShare(null);
      await claim(ORG);
      await expectRevoked(shareId, grants);
    });

    it('keeps viewers through binding changes that leave the share’s organization standing', async () => {
      const { grants } = await connectedShare(ORG);
      const binding = bindingOf('ws-10');
      await prisma.workspaceInstance.updateMany({
        where: { id: binding.id },
        data: { state: 'CLAIMED' },
      });
      await prisma.workspaceInstance.updateMany({
        where: { id: binding.id },
        data: { state: 'READY' },
      });
      await prisma.workspaceInstance.create({
        data: {
          trackedWorkspaceId: Number(binding.trackedWorkspaceId),
          actorUserId: OWNER,
          deviceId: randomUUID(),
          installationGeneration: 1,
          bindingGeneration: 1,
          location: 'LOCAL',
          localWorkspaceId: 'ws-10',
          state: 'READY',
        },
      });
      const elsewhere = bindWorkspace(OWNER, 'ws-elsewhere', ORG);
      await prisma.workspaceInstance.updateMany({
        where: { id: elsewhere.id },
        data: { state: 'DETACHED' },
      });
      expect(await pullRevocations()).toEqual({
        revocations: [],
        nextAfter: null,
      });
      expect(rows('liveShareBindingRecheck')).toEqual([]);
      expect(rows('sharedContainerGrant')).toHaveLength(2);
      for (const [userId, grantId] of grants) {
        expect((await mint(userId, grantId)).status).toBe(200);
      }
    });

    it('revokes on the viewer’s own list read while the relay isn’t pulling, and refuses new people on the changed share', async () => {
      const { shareId, grants } = await connectedShare(ORG);
      const outsideGrant = grants[1][1];
      await detach();
      expect(await sharedWithMe(OUTSIDER)).toEqual({
        ok: true,
        result: { shares: [], nextCursor: null },
      });
      expect(rows('liveShareGrantRevocation')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ grantExternalId: outsideGrant }),
        ]),
      );
      expect(
        rows('sharedContainerGrant').map((grant) => grant.externalId),
      ).not.toContain(outsideGrant);
      expect(await add(shareId, outsideEmail)).toMatchObject({
        ok: false,
        error: {
          kind: 'failed_precondition',
          code: 'core.liveShare.workspaceUnverified',
        },
      });
      addOtherOrganization();
      await claim(OTHER_ORG);
      expect(await add(shareId, outsideEmail)).toMatchObject({
        ok: false,
        error: {
          kind: 'failed_precondition',
          code: 'core.liveShare.organizationChanged',
        },
      });
      expect(rows('sharedContainerGrant')).toHaveLength(0);
      expect(rows('sharedContainerPendingInvite')).toHaveLength(0);
    });

    const due = () => rows('liveShareBindingRecheck');
    const emptyPull = { revocations: [], nextAfter: null };
    async function failingPull(message: string, change = false) {
      const store = prisma as unknown as Record<string, unknown>;
      const transaction = store.$transaction;
      store.$transaction = async () => {
        if (change) await revoke();
        throw new Error(message);
      };
      try {
        expect(await pullRevocations()).toEqual(emptyPull);
      } finally {
        store.$transaction = transaction;
      }
    }
    it('backs off a failing recheck without failing the pull, and rechecks it at once when its binding changes again', async () => {
      const { shareId, grants } = await connectedShare(ORG);
      await detach();
      await failingPull('connection lost');
      await failingPull('connection lost');
      expect(due()).toMatchObject([
        {
          containerId: rows('sharedContainer')[0]?.id,
          failedAttempts: 1,
          retryAt: retryWithin(30_000),
        },
      ]);
      expect(
        mockDb.warnings.filter(({ scope }) => scope === 'live-share/binding'),
      ).toHaveLength(1);
      expect(mockDb.warnings).toContainEqual(
        expect.objectContaining({
          context: {
            containerId: rows('sharedContainer')[0]?.id,
            failedAttempts: 1,
            retryInMs: LIVE_SHARE_BINDING_RECHECK_FIRST_RETRY_MS,
            errorName: 'Error',
          },
        }),
      );
      expect(await pullRevocations()).toEqual(emptyPull);
      expect(due()).toHaveLength(1);
      await revoke();
      await expectRevoked(shareId, grants);
    });
    it.each([
      ['another change in the same millisecond', true],
      ['a lost database connection', false],
    ] as const)(
      'keeps rechecks due on %s and revokes both grants when the database recovers',
      async (_reason, change) => {
        const { shareId, grants } = await connectedShare(ORG);
        await detach();
        await failingPull(
          change ? 'cannot derive' : 'Connection terminated unexpectedly',
          change,
        );
        expect(due()).toMatchObject([{ failedAttempts: 0, retryAt: null }]);
        if (!change)
          expect(mockDb.warnings).toContainEqual(
            expect.objectContaining({
              context: {
                containerId: rows('sharedContainer')[0]?.id,
                classification: 'database_connection_dead',
              },
            }),
          );
        await expectRevoked(shareId, grants);
      },
    );

    async function queueAhead(count: number) {
      bindWorkspace(OWNER, 'ws-11', ORG);
      for (let i = 0; i < count; i++)
        await share(OWNER, {
          entryId: 'wt-ahead-' + i,
          workspaceClientLocalId: 'ws-11',
        });
      await detach('ws-11');
    }
    it.each([
      ['waits on its owner’s lock without end', 0, [null], true],
      [
        'comes after many that each wait on their owner’s lock',
        29,
        [250],
        false,
      ],
      [
        'waits without end after one that held most of the budget',
        1,
        [1_200, null],
        false,
      ],
    ] as const)(
      'lists an explicit removal on the same pull, inside the relay’s first-page timeout, while a recheck %s',
      async (_case, before, lockWaits, backedOff) => {
        await queueAhead(before);
        const {
          shareId,
          grants: [[, removed], kept],
        } = await connectedShare(ORG);
        expect(await removeViewer(shareId, removed)).toMatchObject({
          ok: true,
        });
        await detach();
        expect(rows('liveShareBindingRecheck')).toHaveLength(before + 1);

        jest.useFakeTimers({
          now: Date.now(),
          doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'],
        });
        const store = prisma as unknown as Record<string, unknown>;
        let locks = 0;
        const executeRaw = store.$executeRaw as (
          strings: TemplateStringsArray,
          ...values: unknown[]
        ) => Promise<number>;
        store.$executeRaw = async (
          strings: TemplateStringsArray,
          ...values: unknown[]
        ) => {
          if (strings.join('?').includes('pg_advisory_xact_lock')) {
            const waitMs = lockWaits[Math.min(locks, lockWaits.length - 1)];
            locks += 1;
            await new Promise((resolve) => {
              if (waitMs !== null) setTimeout(resolve, waitMs);
            });
          }
          return executeRaw(strings, ...values);
        };
        let pulled: { revocations: unknown[] } | undefined;
        try {
          const pull = pullRevocations().then((page) => {
            pulled = page;
          });
          await jest.advanceTimersByTimeAsync(
            DEVICE_RELAY_REVOCATIONS_PULL_TIMEOUT_MS - 1,
          );
          expect(pulled?.revocations).toEqual([
            { grantId: removed, revokedAt: mockDb.now },
          ]);
          await pull;
        } finally {
          store.$executeRaw = executeRaw;
          pinClock();
        }
        const connected = rows('liveShareBindingRecheck').find(
          (row) => row.containerId === rows('sharedContainer').at(-1)?.id,
        );
        if (backedOff) {
          expect(connected).toMatchObject({
            failedAttempts: 1,
            retryAt: retryWithin(
              LIVE_SHARE_BINDING_RECHECK_BUDGET_MS +
                LIVE_SHARE_BINDING_RECHECK_FIRST_RETRY_MS,
            ),
          });
          mockDb.now +=
            LIVE_SHARE_BINDING_RECHECK_BUDGET_MS +
            LIVE_SHARE_BINDING_RECHECK_FIRST_RETRY_MS;
        } else {
          expect(connected).toMatchObject({ failedAttempts: 0, retryAt: null });
          expect(
            rows('liveShareBindingRecheck').filter(
              (row) => row.failedAttempts !== 0,
            ),
          ).toEqual([]);
        }
        await expectRevoked(shareId, [kept]);
      },
    );

    it('backs off rechecks that keep failing, so the shares queued behind them are still rechecked', async () => {
      await queueAhead(LIVE_SHARE_BINDING_RECHECK_BATCH);
      const failing = new Set(rows('sharedContainer').map((row) => row.id));
      const { grants } = await connectedShare(ORG);
      await detach();
      const store = prisma.sharedContainer as unknown as Record<
        string,
        unknown
      >;
      const findFirst = store.findFirst as (args: {
        where?: Record<string, unknown>;
      }) => Promise<unknown>;
      store.findFirst = async (args: { where?: Record<string, unknown> }) => {
        if (failing.has(Number(args.where?.id))) {
          throw new Error('cannot derive');
        }
        return findFirst(args);
      };
      try {
        expect(await pullRevocations()).toEqual(emptyPull);
        expect((await pullRevocations()).revocations).toEqual(
          grants.map(([, grantId]) => ({ grantId, revokedAt: mockDb.now })),
        );
        expect(rows('sharedContainerGrant')).toEqual([]);
        expect(rows('liveShareBindingRecheck')).toHaveLength(
          LIVE_SHARE_BINDING_RECHECK_BATCH,
        );
        expect(mockDb.warnings).toHaveLength(LIVE_SHARE_BINDING_RECHECK_BATCH);
        mockDb.now += 31_000;
        await pullRevocations();
        expect(rows('liveShareBindingRecheck')).toEqual(
          [...failing].map((containerId) =>
            expect.objectContaining({
              containerId,
              failedAttempts: 2,
              retryAt: retryWithin(60_000),
            }),
          ),
        );
      } finally {
        store.findFirst = findFirst;
      }
    });
  });

  it('keeps a share from before workspace verification unusable until its owner shares it again from a matching workspace', async () => {
    const shareId = await orgShare();
    const grantId = await invite(shareId, memberEmail);
    const legacy = only(rows('sharedContainer'), 'legacy share');
    legacy.hostWorkspaceId = null;
    mockDb.tables.workspaceInstance = [];
    mockDb.tables.trackedWorkspace = [];
    expect((await mint(MEMBER, grantId)).status).toBe(403);
    expect(await sharedWithMe(MEMBER)).toEqual({
      ok: true,
      result: { shares: [], nextCursor: null },
    });
    expect(
      await createShare(OWNER, { workspaceClientLocalId: 'ws-unbound' }),
    ).toMatchObject({
      ok: false,
      error: { code: 'core.liveShare.organizationChanged' },
    });
    expect(legacy.hostWorkspaceId).toBeNull();
    bindWorkspace(OWNER, 'ws-10', ORG);
    bindWorkspace(OWNER, 'ws-11', ORG);
    const containers = (
      prisma as unknown as Record<string, Record<string, unknown>>
    ).sharedContainer;
    const findFirst = containers.findFirst as (
      args: unknown,
    ) => Promise<Row | null>;
    containers.findFirst = async (args: unknown) => {
      const row = await findFirst(args);
      containers.findFirst = findFirst;
      legacy.hostWorkspaceId = 'ws-11';
      return row && { ...row, hostWorkspaceId: null };
    };
    expect(await createShare()).toMatchObject({
      ok: false,
      error: { kind: 'conflict' },
    });
    expect(legacy.hostWorkspaceId).toBe('ws-11');
    legacy.hostWorkspaceId = null;
    expect(await share()).toBe(legacy.externalId);
    expect(legacy.hostWorkspaceId).toBe('ws-10');
    expect((await mint(MEMBER, grantId)).status).toBe(200);
  });
  it('lets only the owner add, list and remove people', async () => {
    const shareId = await share();
    for (const [method, params, schema] of [
      [
        'core.liveShare.viewer.add',
        { shareId, email: 'x@example.com' },
        LiveShareViewerSchema,
      ],
      [
        'core.liveShare.viewer.list',
        { shareId },
        LiveShareViewerListResultSchema,
      ],
      [
        'core.liveShare.viewer.remove',
        { shareId, viewerId: randomUUID() },
        LiveShareViewerRemoveResultSchema,
      ],
      ['core.liveShare.share.delete', { shareId }, LiveShareDeleteResultSchema],
    ] as const) {
      const answer = await call(MEMBER, method, params, schema);
      if (method === 'core.liveShare.share.delete') {
        expect(answer).toEqual({ ok: true, result: { deleted: false } });
      } else {
        expect(answer).toMatchObject({
          ok: false,
          error: { kind: 'not_found' },
        });
      }
    }
    expect(rows('sharedContainerGrant')).toHaveLength(0);
    expect(rows('sharedContainer')).toHaveLength(1);
  });

  async function invitation(index: number) {
    const event = mockDb.events[index];
    if (!event) throw new Error('Missing invitation');
    return createEmailRenderer({
      brandDisplayName: 'Canopy',
      publicBaseUrl: 'https://example.com',
      subjectPrefix: null,
    }).render(event);
  }
  const inviteSubject =
    'User 10 (owner@example.com) invited you to collaborate live on Fix login';
  async function onboarding(index: number) {
    const { subject, html, text } = await invitation(index);
    expect(subject).toBe(inviteSubject);
    for (const step of [
      'Download Canopy',
      'Install Canopy.',
      'Log in with this email address.',
      `Find “Fix login” under ${LIVE_COLLABORATION_SECTION_LABEL}.`,
    ])
      expect(text).toContain(step);
    expect(text).not.toContain('/share/live/');
    expect(html).toContain('https://example.com/download');
    expect(html).not.toContain('/share/live/');
  }
  const shape = (answer: Awaited<ReturnType<typeof add>>) =>
    answer.ok ? Object.keys(answer.result).sort() : answer;
  it('answers the owner identically whether or not an email has an account, and never grants a guest, a service account or an unverified address', async () => {
    const shareId = await share();
    const known = await add(shareId, 'Outsider@Example.com');
    const pending = [
      pendingEmail,
      'guest@example.com',
      'bot@example.com',
      'later@example.com',
    ];
    for (const email of pending)
      expect(shape(await add(shareId, email))).toEqual(shape(known));
    expect(known).toMatchObject({ ok: true, result: { email: outsideEmail } });
    expect(rows('sharedContainerGrant').map((g) => g.recipientUserId)).toEqual([
      OUTSIDER,
    ]);
    expect(
      rows('sharedContainerPendingInvite').map((i) => i.normalizedEmail),
    ).toEqual(pending);
    expect(mockDb.emails).toHaveLength(5);
    const { subject, html, text } = await invitation(0);
    expect(subject).toBe(inviteSubject);
    expect(text).not.toContain('/download');
    expect(text).toContain('Join');
    expect(html).toContain('https://example.com/share/live/' + shareId);
    expect(html).not.toContain('/download');
    await onboarding(1);
    expect(await invite(shareId)).toBe(known.ok && known.result.viewerId);
    const emails = [outsideEmail, ...pending];
    expect(mockDb.emails.map((email) => email.to)).toEqual(emails);
    const list = await listViewers(shareId);
    expect(list.ok && list.result.viewers.map((v) => v.email).sort()).toEqual(
      emails.sort(),
    );
    expect(await add(shareId, 'owner@example.com')).toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument' },
    });
  });

  it('sends the onboarding email when the account lookup fails, answers the owner the same, and the invite still reaches the account', async () => {
    const shareId = await share();
    const known = await add(shareId, memberEmail);
    mockDb.lookupFails.add(outsideEmail);
    const failed = await add(shareId, outsideEmail);
    expect(shape(failed)).toEqual(shape(known));
    expect(
      rows('sharedContainerPendingInvite').map((i) => i.normalizedEmail),
    ).toEqual([outsideEmail]);
    expect(mockDb.emails.map(({ to, data }) => [to, data])).toEqual([
      [memberEmail, expect.objectContaining({ existingAccount: true })],
      [outsideEmail, expect.objectContaining({ existingAccount: false })],
    ]);
    await onboarding(1);
    mockDb.lookupFails.clear();
    const listed = await sharedWithMe(OUTSIDER);
    expect(listed.ok && listed.result.shares.map((row) => row.shareId)).toEqual(
      [shareId],
    );
  });

  it('gives a member the same organization grant after a failed lookup, once their next list claims the invite', async () => {
    const shareId = await orgShare();
    mockDb.lookupFails.add(memberEmail);
    expect((await add(shareId, memberEmail)).ok).toBe(true);
    expect(rows('sharedContainerGrant')).toHaveLength(0);
    expect(
      rows('sharedContainerPendingInvite').map((i) => i.normalizedEmail),
    ).toEqual([memberEmail]);
    mockDb.lookupFails.clear();
    const listed = await sharedWithMe(MEMBER);
    expect(listed.ok && listed.result.shares.map((row) => row.shareId)).toEqual(
      [shareId],
    );
    expect(
      rows('sharedContainerGrant').map((g) => [g.recipientUserId, g.audience]),
    ).toEqual([[MEMBER, 'ORGANIZATION']]);
    expect(rows('sharedContainerPendingInvite')).toHaveLength(0);
  });

  it('fails retryably, never with an outside-sharing refusal, when the lookup fails on a share only members may join', async () => {
    const shareId = await orgShare();
    disableOutsideSharing();
    mockDb.lookupFails.add(memberEmail);
    const failed = await add(shareId, memberEmail);
    expect(failed.ok).toBe(false);
    expect(failed).not.toMatchObject({
      error: { code: 'core.liveShare.outsideSharingDisabled' },
    });
    expect(rows('sharedContainerPendingInvite')).toHaveLength(0);
    expect(rows('sharedContainerGrant')).toHaveLength(0);
    expect(mockDb.emails).toHaveLength(0);
    mockDb.lookupFails.clear();
    expect((await add(shareId, memberEmail)).ok).toBe(true);
  });

  it(`refuses the ${LIVE_SHARE_MAX_VIEWERS + 1}th person, pending invites included`, async () => {
    const shareId = await share();
    await add(shareId, outsideEmail);
    for (let index = 1; index < LIVE_SHARE_MAX_VIEWERS; index += 1) {
      expect((await add(shareId, `p${index}@example.com`)).ok).toBe(true);
    }
    expect(await add(shareId, 'one-more@example.com')).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.liveShare.viewerLimit',
      },
    });
    const listed = await listViewers(shareId);
    const grantRow = rows('sharedContainerGrant')[0];
    const removed = await removeViewer(shareId, grantRow?.externalId);
    expect(listed.ok && listed.result.viewers).toHaveLength(
      LIVE_SHARE_MAX_VIEWERS,
    );
    expect(removed).toEqual({ ok: true, result: { removed: true } });
    expect((await add(shareId, 'one-more@example.com')).ok).toBe(true);
  });

  it('claims a pending invite only for an account that has verified that address, keeping the viewer id', async () => {
    const shareId = await share();
    const invited = await add(shareId, 'later@example.com');
    expect(await sharedWithMe(UNVERIFIED)).toEqual({
      ok: true,
      result: { shares: [], nextCursor: null },
    });
    expect(rows('sharedContainerGrant')).toHaveLength(0);
    addUser(16, 'squatter@example.com');
    rows('userVerifiedEmail').push({
      id: 1,
      userId: 16,
      email: 'other@example.com',
    });
    expect(
      (await sharedWithMe(16)).ok && rows('sharedContainerGrant'),
    ).toHaveLength(0);

    const user = rows('user').find((row) => row.id === UNVERIFIED);
    if (user) user.emailVerified = true;
    const listed = await sharedWithMe(UNVERIFIED);
    expect(listed).toMatchObject({
      ok: true,
      result: {
        shares: [
          {
            shareId,
            grantId: invited.ok ? invited.result.viewerId : 'missing',
            kind: 'worktree',
            title: 'Fix login',
            owner: { userId: externalIdOf(OWNER), name: 'User 10' },
            organization: null,
            hostDeviceId: HOST_DEVICE,
          },
        ],
      },
    });
    expect(rows('sharedContainerPendingInvite')).toHaveLength(0);
  });

  it('keeps members in and outside people out while the organization turns outside sharing off, revoking outside grants and every invite', async () => {
    const shareId = await orgShare();
    await add(shareId, memberEmail);
    await add(shareId, outsideEmail);
    await add(shareId, pendingEmail);
    expect(
      rows('sharedContainerGrant').map((g) => [g.recipientUserId, g.audience]),
    ).toEqual([
      [MEMBER, 'ORGANIZATION'],
      [OUTSIDER, 'DIRECT'],
    ]);
    const outsideGrant = rows('sharedContainerGrant')[1]?.externalId;

    disableOutsideSharing();
    await revokeOutsideLiveShares(ORG, prisma as never);
    expect(rows('sharedContainerGrant').map((g) => g.recipientUserId)).toEqual([
      MEMBER,
    ]);
    expect(rows('sharedContainerPendingInvite')).toHaveLength(0);
    expect(
      rows('liveShareGrantRevocation').map((r) => r.grantExternalId),
    ).toEqual([outsideGrant]);
    expect(await add(shareId, 'someone@example.com')).toMatchObject({
      ok: false,
      error: { code: 'core.liveShare.outsideSharingDisabled' },
    });
    await removeViewer(shareId, rows('sharedContainerGrant')[0]?.externalId);
    expect((await add(shareId, memberEmail)).ok).toBe(true);
  });

  it('sweeps again after the settings save only while outside sharing is still off, and never fails the save', async () => {
    const shareId = await orgShare();
    await add(shareId, outsideEmail);
    await sweepOutsideLiveShares(ORG);
    expect(rows('sharedContainerGrant')).toHaveLength(1);
    disableOutsideSharing();
    await sweepOutsideLiveShares(ORG);
    expect(rows('sharedContainerGrant')).toHaveLength(0);
    const store = prisma as unknown as Record<string, unknown>;
    const transaction = store.$transaction;
    store.$transaction = async () => {
      throw new Error('connection lost');
    };
    try {
      await expect(sweepOutsideLiveShares(ORG)).resolves.toBeUndefined();
    } finally {
      store.$transaction = transaction;
    }
    expect(mockDb.warnings).toContainEqual({
      scope: 'live-share/organization',
      message: 'Live share outside-sharing sweep failed',
      context: { organizationId: ORG, errorName: 'Error' },
    });
  });

  it('claims lazily only live invites the account can still claim, without taking the owner lock for the rest', async () => {
    const shareId = await share();
    await add(shareId, outsideEmail);
    rows('userVerifiedEmail').push({
      id: 2,
      userId: OUTSIDER,
      email: 'outsider2@example.com',
    });
    await add(shareId, 'outsider2@example.com');
    expect(rows('sharedContainerPendingInvite')).toHaveLength(1);
    mockDb.ownerLocks = 0;
    expect((await sharedWithMe(OUTSIDER)).ok).toBe(true);
    expect((await sharedWithMe(OUTSIDER)).ok).toBe(true);
    expect(mockDb.ownerLocks).toBe(0);
    expect(rows('sharedContainerPendingInvite')).toHaveLength(1);
  });

  it('gates the owner operations and the token mint on the owner’s flag, and never on the viewer’s', async () => {
    const shareId = await share();
    const grantId = await invite(shareId);
    mockDb.flags.set(externalIdOf(OUTSIDER), false);
    expect((await sharedWithMe(OUTSIDER)).ok).toBe(true);
    const minted = await mint(OUTSIDER, grantId);
    expect(minted.status).toBe(200);
    expect(claimsOf(minted.body.token ?? '')).toMatchObject({
      v: 2,
      userId: externalIdOf(OUTSIDER),
      deviceId: VIEWER_DEVICE,
      kind: 'desktop',
      liveShare: {
        grantId,
        hostUserId: externalIdOf(OWNER),
        hostDeviceId: HOST_DEVICE,
      },
    });
    mockDb.flags.set(externalIdOf(OWNER), false);
    const disabled = { ok: false, error: { kind: 'capability_unavailable' } };
    expect(await add(shareId, 'p@example.com')).toMatchObject(disabled);
    expect(
      await createShare(OWNER, {
        entryId: 'x',
        workspaceClientLocalId: 'ws-x',
      }),
    ).toMatchObject(disabled);
    expect(await mint(OUTSIDER, grantId)).toEqual({
      status: 403,
      body: expect.objectContaining({ code: 'live_share_unavailable' }),
    });
    const listed = await listViewers(shareId);
    expect(listed.ok && listed.result.viewers.map((v) => v.viewerId)).toEqual([
      grantId,
    ]);
    expect(await removeViewer(shareId, grantId)).toEqual({
      ok: true,
      result: { removed: true },
    });
    expect(await endShare(shareId)).toEqual({
      ok: true,
      result: { deleted: true },
    });
    expect(CLIENT_FEATURE_FLAGS.canopyLiveShare).toMatchObject({
      key: 'canopy-live-share',
      launchDarklyDisabledDefaultValue: true,
      launchDarklyEnabledUnavailableValue: false,
    });
  });

  it('keeps the hourly limit and the per-address email cooldown when people are removed or a share ends', async () => {
    const start = Date.parse('2026-12-14T09:00:00Z');
    jest.setSystemTime(start);
    let shareId = await share();
    for (let round = 0; round < 3; round += 1) {
      const added = await add(shareId, 'target@example.com');
      expect(added.ok).toBe(true);
      await removeViewer(shareId, added.ok ? added.result.viewerId : '');
    }
    expect(mockDb.emails.map((email) => email.to)).toEqual([
      'target@example.com',
    ]);
    await endShare(shareId);
    shareId = await share();
    for (let index = 3; index < 50; index += 1) {
      const added = await add(shareId, `p${index}@example.com`);
      expect(added.ok).toBe(true);
      await removeViewer(shareId, added.ok ? added.result.viewerId : '');
    }
    expect(await add(shareId, 'one-more@example.com')).toMatchObject({
      ok: false,
      error: { kind: 'resource_exhausted', code: 'core.liveShare.rateLimited' },
    });
    jest.setSystemTime(start + 61 * 60_000);
    expect((await add(shareId, 'one-more@example.com')).ok).toBe(true);
    expect(mockDb.emails.at(-1)?.to).toBe('one-more@example.com');
    const again = await add(shareId, 'target@example.com');
    expect(again.ok).toBe(true);
    expect(mockDb.emails.at(-1)?.to).toBe('one-more@example.com');
    jest.setSystemTime(start + 26 * 60 * 60_000);
    await removeViewer(shareId, again.ok ? again.result.viewerId : '');
    expect((await add(shareId, 'target@example.com')).ok).toBe(true);
    expect(mockDb.emails.at(-1)?.to).toBe('target@example.com');
  });

  it('shows a person’s name, avatar and whether they’re outside only once they opened the share (never from a token alone), and only to a read that asks (CAN-10562)', async () => {
    const shareId = await orgShare();
    const avatar = `https://storage.example.test/assets/canopy/avatars/user/${externalIdOf(MEMBER)}/a.png`;
    Object.assign(person(MEMBER), { name: 'Priya Member', image: avatar });
    Object.assign(person(OUTSIDER), {
      name: ' Sergii\u202e Outside\u0007 ',
      image: avatar,
    });
    const member = await invite(shareId, memberEmail);
    const outsider = await invite(shareId);
    const pending = await invite(shareId, pendingEmail);
    const profiles = async () => {
      const list = await listViewers(shareId, ['identity', 'later-feature']);
      if (!list.ok) throw new Error(list.error.message);
      return Object.fromEntries(
        list.result.viewers.map((v) => [v.email, v.profile ?? null]),
      );
    };
    const hidden = {
      [memberEmail]: null,
      [outsideEmail]: null,
      [pendingEmail]: null,
    };
    expect(await profiles()).toEqual(hidden);
    for (const [user, id] of [
      [MEMBER, member],
      [OUTSIDER, outsider],
    ] as const)
      expect((await mint(user, id)).status).toBe(200);
    const opened = () => rows('sharedContainerGrant').map((g) => g.acceptedAt);
    expect(opened()).toEqual([null, null]);
    expect(await profiles()).toEqual(hidden);
    for (const user of [OWNER, OUTSIDER])
      expect(await open(user, member)).toMatchObject({
        ok: false,
        error: { kind: 'not_found' },
      });
    for (const [user, id] of [
      [MEMBER, member],
      [OUTSIDER, outsider],
    ] as const)
      expect(await open(user, id)).toEqual({
        ok: true,
        result: { accepted: true },
      });
    const accepted = opened();
    expect(accepted.every((at) => at instanceof Date)).toBe(true);
    mockDb.now += 60000;
    expect(await open(MEMBER, member)).toEqual({
      ok: true,
      result: { accepted: false },
    });
    expect(opened()).toEqual(accepted);
    expect(await profiles()).toEqual({
      [memberEmail]: { name: 'Priya Member', image: avatar, external: false },
      [outsideEmail]: { name: 'Sergii Outside', external: true },
      [pendingEmail]: null,
    });
    expect(pending).not.toBe('');
    const earlier = await listViewers(shareId);
    const strictEarlierViewer = z.strictObject({
      viewerId: z.uuid(),
      email: z.string(),
      addedAt: z.string(),
    });
    expect(
      earlier.ok &&
        earlier.result.viewers.every(
          (viewer) => strictEarlierViewer.safeParse(viewer).success,
        ),
    ).toBe(true);

    const personal = await share(OWNER, {
      entryId: 'wt-personal',
      workspaceClientLocalId: 'ws-personal',
    });
    const personalGrant = await invite(personal);
    expect((await open(OUTSIDER, personalGrant)).ok).toBe(true);
    const personalList = await listViewers(personal, ['identity']);
    expect(personalList.ok && personalList.result.viewers).toMatchObject([
      { profile: { name: 'Sergii Outside', external: false } },
    ]);

    const plain = await sharedWithMe(MEMBER);
    expect(plain.ok && 'accountAvatarUrlPrefix' in plain.result).toBe(false);
    const withIdentity = await sharedWithMe(MEMBER, ['identity']);
    expect(withIdentity.ok && withIdentity.result.accountAvatarUrlPrefix).toBe(
      'https://storage.example.test/assets/canopy/avatars/user/',
    );
  });

  it('records activity only from a share’s owner, at most every 10 seconds, and tells only a viewer’s read that asks which shares are new or active (CAN-10740)', async () => {
    const shareId = await share();
    const grantId = await invite(shareId, memberEmail);
    const touch = (userId: number) =>
      call(
        userId,
        'core.liveShare.share.touch',
        { shareId },
        LiveShareTouchResultSchema,
      );
    const news = async () => {
      const listed = await sharedWithMe(MEMBER, ['activity', 'later-feature']);
      if (!listed.ok) throw new Error(listed.error.message);
      expect(listed.result.readAt).toBe(new Date(mockDb.now).toISOString());
      return listed.result.shares.map(({ activityAt, opened }) => ({
        activityAt,
        opened,
      }));
    };

    expect(await news()).toEqual([{ activityAt: null, opened: false }]);

    for (const userId of [MEMBER, OUTSIDER])
      expect(await touch(userId)).toMatchObject({
        ok: false,
        error: { kind: 'not_found' },
      });
    expect(await news()).toEqual([{ activityAt: null, opened: false }]);

    expect(await touch(OWNER)).toEqual({ ok: true, result: { touched: true } });
    const first = new Date(mockDb.now).toISOString();
    expect(await news()).toEqual([{ activityAt: first, opened: false }]);

    mockDb.now += 5_000;
    expect(await touch(OWNER)).toEqual({
      ok: true,
      result: { touched: false },
    });
    expect(await news()).toEqual([{ activityAt: first, opened: false }]);
    mockDb.now += 5_000;
    expect(await touch(OWNER)).toEqual({ ok: true, result: { touched: true } });
    const second = new Date(mockDb.now).toISOString();

    expect((await open(MEMBER, grantId)).ok).toBe(true);
    expect(await news()).toEqual([{ activityAt: second, opened: true }]);

    const earlier = await sharedWithMe(MEMBER);
    expect(
      earlier.ok &&
        !('readAt' in earlier.result) &&
        earlier.result.shares.every(
          (row) => !('activityAt' in row) && !('opened' in row),
        ),
    ).toBe(true);

    mockDb.flags.set(externalIdOf(OWNER), false);
    mockDb.now += 60_000;
    expect(await touch(OWNER)).toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
    expect(await news()).toEqual([{ activityAt: second, opened: true }]);
  });

  it('mints a live-share token only for the caller’s own standing grant, from a desktop key or a phone’s session, and lists each removed grant for the relay', async () => {
    const shareId = await share();
    const grantId = await invite(shareId);
    const pending = await invite(shareId, pendingEmail);
    const denied = 'live_share_unavailable';
    for (const issue of [mint, phoneMint]) {
      expect((await issue(MEMBER, grantId)).body.code).toBe(denied);
      expect((await issue(OUTSIDER, pending)).body.code).toBe(denied);
    }
    expect((await mint(OUTSIDER, grantId, 'browser')).status).toBe(400);
    expect(await phoneList(`Bearer session-${OUTSIDER}`)).toMatchObject({
      status: 200,
      body: { shares: [{ grantId, hostDeviceId: HOST_DEVICE }] },
    });
    expect((await phoneList(`Bearer session-${MEMBER}`)).body.shares).toEqual(
      [],
    );
    expect((await phoneList('')).status).toBe(401);
    mockRemoteControlEntitlement = 'denied';
    const phone = await phoneMint(OUTSIDER, grantId);
    mockRemoteControlEntitlement = 'allowed';
    expect(phone.status).toBe(200);
    expect(claimsOf(phone.body.token ?? '')).toMatchObject({
      v: 2,
      userId: externalIdOf(OUTSIDER),
      deviceId: VIEWER_DEVICE,
      liveShare: { grantId, hostDeviceId: HOST_DEVICE },
    });
    const credentials: Record<string, string>[] = [
      { cookie: 'session=' + OUTSIDER },
      { authorization: 'Bearer key-' + OUTSIDER },
    ];
    for (const headers of credentials) {
      expect((await phoneMint(OUTSIDER, grantId, headers)).status).toBe(401);
    }
    expect((await phoneList(`Bearer key-${OUTSIDER}`)).status).toBe(401);
    expect(
      (await phoneMint(OUTSIDER, '00000000-0000-4000-8000-0000000000aa')).body
        .code,
    ).toBe('live_share_unavailable');
    expect((await phoneMint(GUEST, grantId)).body.code).toBe(
      'personal_account_required',
    );
    person(OWNER).status = 'INACTIVE';
    expect((await mint(OUTSIDER, grantId)).status).toBe(403);
    expect((await phoneMint(OUTSIDER, grantId)).body.code).toBe(denied);
    person(OWNER).status = 'ACTIVE';
    expect((await mint(OUTSIDER, grantId)).status).toBe(200);
    mockDb.flags.set(externalIdOf(OWNER), false);
    expect((await phoneMint(OUTSIDER, grantId)).body.code).toBe(
      'live_share_unavailable',
    );
    mockDb.flags.delete(externalIdOf(OWNER));

    const deleted = await endShare(shareId);
    expect(deleted).toEqual({ ok: true, result: { deleted: true } });
    expect((await mint(OUTSIDER, grantId)).status).toBe(403);
    expect((await phoneMint(OUTSIDER, grantId)).status).toBe(403);
    expect((await phoneList(`Bearer session-${OUTSIDER}`)).body.shares).toEqual(
      [],
    );
    expect(await pullRevocations()).toEqual({
      revocations: [{ grantId, revokedAt: mockDb.now }],
      nextAfter: null,
    });
    const refused = await pullGrantRevocations(
      new Request(
        'https://web.example.test/api/internal/device-relay/live-share-revocations',
        { headers: { authorization: 'Bearer wrong' } },
      ),
    );
    expect(refused.status).toBe(401);
  });

  it('tells a person’s desktops to read their list when a share reaches them, when they lose it and when it ends, and never tells the owner (CAN-10738)', async () => {
    const shareId = await share();
    const signalsTo = (userId: number) =>
      mockDb.signals.filter((signal) => signal.userId === userId);
    await add(shareId, outsideEmail);
    expect(signalsTo(OUTSIDER)).toEqual([
      {
        userId: OUTSIDER,
        type: 'sharedcontainer.detail',
        payload: { containerId: shareId, revision: expect.any(Number) },
      },
    ]);
    await add(shareId, pendingEmail);
    const member = await add(shareId, memberEmail);
    expect(mockDb.signals).toHaveLength(2);

    await removeViewer(shareId, member.ok ? member.result.viewerId : '');
    expect(signalsTo(MEMBER)).toHaveLength(2);
    expect(signalsTo(OUTSIDER)).toHaveLength(1);

    await endShare(shareId);
    expect(signalsTo(OUTSIDER)).toHaveLength(2);
    expect(signalsTo(OWNER)).toEqual([]);
    const listed = await sharedWithMe(OUTSIDER);
    expect(listed.ok && listed.result.shares).toEqual([]);
  });

  it('lets a viewer remove a share from their own list only, leaving the owner’s grant, and the owner adding them again brings it back (CAN-10738)', async () => {
    const shareId = await share();
    const viewer = await add(shareId, outsideEmail);
    const grantId = viewer.ok ? viewer.result.viewerId : '';
    const dismiss = (userId: number, id = grantId) =>
      call(
        userId,
        'core.liveShare.sharedWithMe.dismiss',
        { grantId: id },
        LiveShareSharedWithMeDismissResultSchema,
      );
    for (const userId of [OWNER, MEMBER])
      expect(await dismiss(userId)).toMatchObject({
        ok: false,
        error: { kind: 'not_found' },
      });
    expect(await dismiss(OUTSIDER, randomUUID())).toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
    });

    mockDb.signals = [];
    expect(await dismiss(OUTSIDER)).toEqual({
      ok: true,
      result: { dismissed: true },
    });
    expect(await dismiss(OUTSIDER)).toEqual({
      ok: true,
      result: { dismissed: false },
    });
    expect(mockDb.signals.map((signal) => signal.userId)).toEqual([OUTSIDER]);
    const listed = await sharedWithMe(OUTSIDER);
    expect(listed.ok && listed.result.shares).toEqual([]);
    const people = await listViewers(shareId);
    expect(
      people.ok && people.result.viewers.map((person) => person.viewerId),
    ).toEqual([grantId]);
    expect((await mint(OUTSIDER, grantId)).status).toBe(200);

    expect(await add(shareId, outsideEmail)).toEqual(viewer);
    const back = await sharedWithMe(OUTSIDER);
    expect(
      back.ok && back.result.shares.map((listedShare) => listedShare.grantId),
    ).toEqual([grantId]);
    expect(mockDb.signals.map((signal) => signal.userId)).toEqual([
      OUTSIDER,
      OUTSIDER,
    ]);
  });
});

describe('organization and team audiences (CAN-10986)', () => {
  const organization = { scope: 'organization' };

  const invitedOnly = { scope: 'invited' };
  const TEAMMATE = 16;

  const TEAM = 50;
  const TEAM_EXTERNAL_ID = '6f1c1b1e-0000-4000-8000-000000000050';
  const OTHER_TEAM_EXTERNAL_ID = '6f1c1b1e-0000-4000-8000-000000000051';
  const FOREIGN_TEAM_EXTERNAL_ID = '6f1c1b1e-0000-4000-8000-000000000052';
  const teamAudience = { scope: 'team', teamId: TEAM_EXTERNAL_ID };
  const AUDIENCE = ['audience'];

  const ORGANIZATION_AUDIENCE = {
    scope: 'organization',
    organization: { id: ORG_EXTERNAL_ID, name: 'Acme' },
  };

  beforeEach(() => {
    addUser(TEAMMATE, 'teammate@example.com');
    rows('organizationUser').push(
      { id: 3, organizationId: ORG, userId: TEAMMATE },
      { id: 4, organizationId: ORG, userId: SERVICE },
    );
    rows('organization').push({
      id: 2,
      externalId: '6f1c1b1e-0000-4000-8000-000000000002',
      name: 'Elsewhere',
      personalOwnerUserId: null,
    });
    rows('organizationTeam').push(
      {
        id: TEAM,
        externalId: TEAM_EXTERNAL_ID,
        name: 'Web',
        organizationId: ORG,
      },
      {
        id: 51,
        externalId: OTHER_TEAM_EXTERNAL_ID,
        name: 'Ops',
        organizationId: ORG,
      },
      {
        id: 52,
        externalId: FOREIGN_TEAM_EXTERNAL_ID,
        name: 'Abroad',
        organizationId: 2,
      },
    );
    rows('organizationTeamUser').push(
      { id: 61, organizationTeamId: TEAM, userId: OWNER },
      { id: 62, organizationTeamId: TEAM, userId: TEAMMATE },
      { id: 63, organizationTeamId: 51, userId: MEMBER },
      { id: 64, organizationTeamId: 52, userId: OWNER },
    );
  });

  function setAudience(
    shareId: string,
    audience: Record<string, unknown>,
    ownerId = OWNER,
  ) {
    return call(
      ownerId,
      'core.liveShare.share.audience.set',
      { shareId, audience },
      LiveShareAudienceSetResultSchema,
    );
  }

  const reach = (id: number, features = AUDIENCE) => sharedWithMe(id, features);

  async function joined(userId: number): Promise<string> {
    const listed = await reach(userId);
    if (!listed.ok) throw new Error(listed.error.message);
    return only(listed.result.shares, 'share').grantId;
  }

  const grantOf = (userId: number) =>
    rows('sharedContainerGrant').find((row) => row.recipientUserId === userId);

  async function expectHidden(userId: number) {
    const result = await reach(userId);
    expect(result.ok && result.result.shares).toEqual([]);
  }
  it('lets a member reach an organization share only by asking, shows them to the owner only once they open it, and mints only then', async () => {
    const shareId = await orgShare();
    expect(await setAudience(shareId, organization)).toEqual({
      ok: true,
      result: { audience: ORGANIZATION_AUDIENCE },
    });
    const earlier = await sharedWithMe(MEMBER);
    expect(earlier.ok && earlier.result.shares).toEqual([]);
    expect(rows('sharedContainerGrant')).toEqual([]);
    for (const user of [OUTSIDER, SERVICE, OWNER]) await expectHidden(user);
    expect(rows('sharedContainerGrant')).toEqual([]);

    mockDb.signals = [];
    const listed = await reach(MEMBER);
    expect(listed.ok && listed.result.shares).toMatchObject([
      { shareId, access: 'organization' },
    ]);
    const grantId = await joined(MEMBER);
    expect(rows('sharedContainerGrant')).toMatchObject([
      {
        externalId: grantId,
        viaAudience: true,
        audience: 'ORGANIZATION',
        organizationId: ORG,
        teamId: null,
        recipientEmail: memberEmail,
        acceptedAt: null,
      },
    ]);
    expect(mockDb.signals).toEqual([]);
    expect(mockDb.emails).toEqual([]);
    const stillEarlier = await sharedWithMe(MEMBER);
    expect(stillEarlier.ok && stillEarlier.result.shares).toEqual([]);

    expect(await listViewers(shareId, AUDIENCE)).toEqual({
      ok: true,
      result: {
        viewers: [],
        maxViewers: LIVE_SHARE_MAX_VIEWERS,
        audience: ORGANIZATION_AUDIENCE,
        organizationId: ORG_EXTERNAL_ID,
      },
    });
    expect((await mint(MEMBER, grantId)).status).toBe(403);

    expect(await open(MEMBER, grantId)).toEqual({
      ok: true,
      result: { accepted: true },
    });
    expect(mockDb.signals.map((signal) => signal.userId)).toEqual([OWNER]);
    const seen = await listViewers(shareId, AUDIENCE);
    expect(seen.ok && seen.result.viewers).toMatchObject([
      { viewerId: grantId, email: memberEmail, access: 'organization' },
    ]);
    expect(await listViewers(shareId)).toEqual({
      ok: true,
      result: { viewers: [], maxViewers: LIVE_SHARE_MAX_VIEWERS },
    });
    expect((await mint(MEMBER, grantId)).status).toBe(200);
    expect(await removeViewer(shareId, grantId)).toEqual({
      ok: true,
      result: { removed: false },
    });
    expect(grantOf(MEMBER)).toBeDefined();
    expect(await setAudience(shareId, organization)).toEqual({
      ok: true,
      result: { audience: ORGANIZATION_AUDIENCE },
    });
    expect(rows('liveShareAudience')).toHaveLength(1);
  });

  it('admits only a team’s members to a team audience, and only a team of the share’s organization the owner is on', async () => {
    const shareId = await orgShare();
    for (const teamId of [
      OTHER_TEAM_EXTERNAL_ID,
      FOREIGN_TEAM_EXTERNAL_ID,
      randomUUID(),
    ]) {
      expect(
        await setAudience(shareId, { scope: 'team', teamId }),
      ).toMatchObject({
        ok: false,
        error: {
          kind: 'failed_precondition',
          code: 'core.liveShare.audienceUnavailable',
        },
      });
    }
    expect(rows('liveShareAudience')).toEqual([]);
    expect(await setAudience(shareId, teamAudience)).toEqual({
      ok: true,
      result: {
        audience: {
          scope: 'team',
          team: { id: TEAM_EXTERNAL_ID, name: 'Web' },
        },
      },
    });
    await expectHidden(MEMBER);
    const teammate = await reach(TEAMMATE);
    expect(teammate.ok && teammate.result.shares).toMatchObject([
      { shareId, access: 'team' },
    ]);
    const grantId = await joined(TEAMMATE);
    expect(grantOf(TEAMMATE)).toMatchObject({ audience: 'TEAM', teamId: TEAM });
    await open(TEAMMATE, grantId);
    expect((await mint(TEAMMATE, grantId)).status).toBe(200);

    await prisma.organizationTeamUser.deleteMany({
      where: { organizationTeamId: TEAM, userId: TEAMMATE },
    });
    expect(grantOf(TEAMMATE)).toBeUndefined();
    expect((await mint(TEAMMATE, grantId)).status).toBe(403);
    expect((await pullRevocations()).revocations).toEqual([
      { grantId, revokedAt: mockDb.now },
    ]);
    await expectHidden(TEAMMATE);
  });

  it('stops a team audience reaching, listing and minting once its owner leaves the team', async () => {
    const shareId = await orgShare();
    await setAudience(shareId, teamAudience);
    const grantId = await joined(TEAMMATE);
    await open(TEAMMATE, grantId);
    expect((await mint(TEAMMATE, grantId)).status).toBe(200);
    await prisma.organizationTeamUser.deleteMany({
      where: { organizationTeamId: TEAM, userId: OWNER },
    });
    expect((await mint(TEAMMATE, grantId)).status).toBe(403);
    await expectHidden(TEAMMATE);
    addUser(17, 'newcomer@example.com');
    rows('organizationUser').push({ id: 5, organizationId: ORG, userId: 17 });
    rows('organizationTeamUser').push({
      id: 65,
      organizationTeamId: TEAM,
      userId: 17,
    });
    await expectHidden(17);
    expect(grantOf(17)).toBeUndefined();
  });

  function seedAudienceShares(
    ownerUserId: number,
    prefix: string,
    firstId: number,
    teamId: number | null,
  ) {
    const template = only(rows('sharedContainer'), 'container');
    for (let index = 0; index < 30; index += 1) {
      const id = 9000 + index;
      rows('sharedContainer').push({
        ...template,
        id,
        externalId: randomUUID(),
        ownerUserId,
        hostEntryId: `${prefix}-entry-${index}`,
      });
      rows('liveShareAudience').push({
        id: firstId + index,
        containerId: id,
        organizationId: ORG,
        scope: teamId === null ? 'ORGANIZATION' : 'TEAM',
        teamId,
      });
    }
  }

  it('reaches another owner’s share however many audience shares the caller owns', async () => {
    const shareId = await orgShare();
    seedAudienceShares(MEMBER, 'member', 100, null);
    await setAudience(shareId, organization);
    const listed = await reach(MEMBER);
    expect(listed.ok && listed.result.shares).toMatchObject([
      { shareId, access: 'organization' },
    ]);
    expect(
      rows('sharedContainerGrant').filter(
        (row) => row.recipientUserId === MEMBER,
      ),
    ).toHaveLength(1);
  });

  it('reaches past newer team shares whose owners left the team, without locking for them', async () => {
    const shareId = await orgShare();
    await setAudience(shareId, organization);
    addUser(18, 'former@example.com');
    rows('organizationUser').push({ id: 6, organizationId: ORG, userId: 18 });
    seedAudienceShares(18, 'former', 200, TEAM);
    const locks = mockDb.ownerLocks;
    const listed = await reach(TEAMMATE);
    expect(listed.ok && listed.result.shares).toMatchObject([
      { shareId, access: 'organization' },
    ]);
    expect(mockDb.ownerLocks - locks).toBe(1);
    expect(
      rows('sharedContainerGrant').filter(
        (row) => row.recipientUserId === TEAMMATE,
      ),
    ).toHaveLength(1);
  });

  it('narrowing revokes every audience person who no longer fits at once, keeps people invited by email, and works with the owner’s flag off', async () => {
    const shareId = await orgShare();
    await setAudience(shareId, organization);
    const memberGrant = await joined(MEMBER);
    const teammateGrant = await joined(TEAMMATE);
    await open(MEMBER, memberGrant);
    await open(TEAMMATE, teammateGrant);
    const invitedId = await invite(shareId);
    expect((await mint(MEMBER, memberGrant)).status).toBe(200);

    mockDb.signals = [];
    await setAudience(shareId, teamAudience);
    expect(grantOf(MEMBER)).toBeUndefined();
    expect(grantOf(TEAMMATE)).toMatchObject({
      externalId: teammateGrant,
      audience: 'TEAM',
      teamId: TEAM,
    });
    expect((await mint(MEMBER, memberGrant)).status).toBe(403);
    expect((await pullRevocations()).revocations).toEqual([
      { grantId: memberGrant, revokedAt: mockDb.now },
    ]);
    expect(mockDb.signals.map((signal) => signal.userId)).toEqual([MEMBER]);
    await expectHidden(MEMBER);

    await setAudience(shareId, organization);
    expect(grantOf(TEAMMATE)).toMatchObject({
      externalId: teammateGrant,
      audience: 'ORGANIZATION',
      teamId: null,
    });

    mockDb.flags.set(externalIdOf(OWNER), false);
    expect(await setAudience(shareId, teamAudience)).toMatchObject({
      ok: true,
    });
    expect(await setAudience(shareId, invitedOnly)).toEqual({
      ok: true,
      result: { audience: invitedOnly },
    });
    expect(await setAudience(shareId, organization)).toMatchObject({
      ok: false,
      error: { code: 'core.liveShare.audienceUnavailable' },
    });
    expect(rows('liveShareAudience')).toEqual([]);
    expect(
      rows('sharedContainerGrant').map((grant) => grant.externalId),
    ).toEqual([invitedId]);
    mockDb.flags.delete(externalIdOf(OWNER));
    expect((await mint(OUTSIDER, invitedId)).status).toBe(200);
    const listed = await listViewers(shareId, AUDIENCE);
    expect(listed.ok && listed.result).toMatchObject({
      audience: invitedOnly,
      viewers: [{ viewerId: invitedId, access: 'invited' }],
    });
  });

  it('keeps someone the owner invites by email through a narrowing', async () => {
    const shareId = await orgShare();
    await setAudience(shareId, organization);
    const grantId = await joined(MEMBER);
    await open(MEMBER, grantId);
    expect(await add(shareId, memberEmail)).toMatchObject({
      ok: true,
      result: { viewerId: grantId, email: memberEmail },
    });
    expect(grantOf(MEMBER)).toMatchObject({
      viaAudience: false,
      audience: 'ORGANIZATION',
    });
    await setAudience(shareId, invitedOnly);
    expect(grantOf(MEMBER)).toMatchObject({ externalId: grantId });
    expect((await mint(MEMBER, grantId)).status).toBe(200);
  });

  it('refuses an organization or team audience on a personal share', async () => {
    const shareId = await share();
    for (const audience of [organization, teamAudience]) {
      expect(await setAudience(shareId, audience)).toMatchObject({
        ok: false,
        error: { code: 'core.liveShare.audienceUnavailable' },
      });
    }
    expect(await setAudience(shareId, invitedOnly)).toEqual({
      ok: true,
      result: { audience: invitedOnly },
    });
    const listed = await listViewers(shareId, AUDIENCE);
    expect(listed.ok && listed.result).toMatchObject({
      audience: invitedOnly,
      organizationId: null,
    });
    expect(await setAudience(shareId, invitedOnly, MEMBER)).toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
    });
  });

  it(`counts an audience person against the ${LIVE_SHARE_MAX_VIEWERS}-person limit only once they open the share`, async () => {
    const shareId = await orgShare();
    await setAudience(shareId, organization);
    for (let index = 0; index < LIVE_SHARE_MAX_VIEWERS; index += 1) {
      expect((await add(shareId, `p${index}@example.com`)).ok).toBe(true);
    }
    const grantId = await joined(MEMBER);
    expect(await open(MEMBER, grantId)).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.liveShare.viewerLimit',
      },
    });
    expect(grantOf(MEMBER)).toMatchObject({ acceptedAt: null });
    expect((await mint(MEMBER, grantId)).status).toBe(403);
    const invite = rows('sharedContainerPendingInvite')[0];
    await removeViewer(shareId, invite?.externalId);
    expect(await open(MEMBER, grantId)).toEqual({
      ok: true,
      result: { accepted: true },
    });
    expect(await add(shareId, 'one-more@example.com')).toMatchObject({
      ok: false,
      error: { code: 'core.liveShare.viewerLimit' },
    });
  });

  it('keeps audience grants when the organization turns outside sharing off, which still refuses outsiders', async () => {
    const shareId = await orgShare();
    await setAudience(shareId, organization);
    const grantId = await joined(MEMBER);
    await open(MEMBER, grantId);
    disableOutsideSharing();
    await revokeOutsideLiveShares(ORG, prisma);
    expect(grantOf(MEMBER)).toMatchObject({ externalId: grantId });
    expect((await mint(MEMBER, grantId)).status).toBe(200);
    expect(await add(shareId, outsideEmail)).toMatchObject({
      ok: false,
      error: { code: 'core.liveShare.outsideSharingDisabled' },
    });
    await prisma.organizationUser.deleteMany({
      where: { organizationId: ORG, userId: MEMBER },
    });
    expect(grantOf(MEMBER)).toBeUndefined();
    expect((await mint(MEMBER, grantId)).status).toBe(403);
  });

  it('drops a share’s audience with its grants when its workspace leaves the organization', async () => {
    const shareId = await orgShare();
    await setAudience(shareId, organization);
    const grantId = await joined(MEMBER);
    await open(MEMBER, grantId);
    const instance = rows('workspaceInstance')[0];
    await prisma.workspaceInstance.update({
      where: { id: instance?.id },
      data: { state: 'DETACHED' },
    });
    const listed = await reach(MEMBER);
    expect(listed.ok && listed.result.shares).toEqual([]);
    expect(rows('liveShareAudience')).toEqual([]);
    expect(rows('sharedContainerGrant')).toEqual([]);
    expect((await mint(MEMBER, grantId)).status).toBe(403);
  });
});
