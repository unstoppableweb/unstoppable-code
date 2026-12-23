/**
 * Live share grants (CAN-10166) through the production entry points: the
 * web core dispatcher (served handler map, session grants, availability),
 * the device relay token route and the relay's grant revocation pull. The
 * store is in memory; the triggers it imitates (a removed grant is listed
 * for the relay, a container takes its grants and invites with it, a changed
 * project binding queues its owner's live shares on that workspace for a
 * recheck) and the CHECK, unique and immutability rules are proven against
 * Postgres outside this suite.
 */
import { randomUUID } from 'node:crypto';
import {
  LIVE_SHARE_MAX_VIEWERS,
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

/**
 * The suite's wall clock. Stored times come from mockDb.now, and the service
 * prunes revocations older than its own wall clock less the 24 h retention,
 * so the wall clock is pinned here (see pinClock) rather than left to age
 * past them.
 */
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
  /** Live share per user external id, as LaunchDarkly would answer. */
  flags: new Map<string, boolean>(),
  /** The desktop key behind each bearer token. */
  keys: new Map<string, number>(),
  /** Install-to-relay-device bindings the token route recorded. */
  installs: [] as { userId: number; installId: string; deviceId: string }[],
  /** Advisory owner locks taken (one per add or claim transaction). */
  ownerLocks: 0,
  /** Warnings logged, by scope. */
  warnings: [] as { scope: string; message: unknown; context: unknown }[],
  /** Realtime signals published, by the account they reach (CAN-10738). */
  signals: [] as { userId: unknown; type: unknown; payload: unknown }[],
  /** Addresses whose account lookup throws, as a database fault would. */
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
  const tableOf: Record<string, string> = {
    user: 'user',
    organization: 'organization',
    organizationUser: 'organizationUser',
    organizationConfig: 'organizationConfig',
    sharedContainer: 'sharedContainer',
    sharedContainerGrant: 'sharedContainerGrant',
    sharedContainerPendingInvite: 'sharedContainerPendingInvite',
    liveShareGrantRevocation: 'liveShareGrantRevocation',
    liveShareInviteAttempt: 'liveShareInviteAttempt',
    workspaceInstance: 'workspaceInstance',
    trackedWorkspace: 'trackedWorkspace',
    liveShareBindingRecheck: 'liveShareBindingRecheck',
  };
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
      if (
        (name === 'sharedContainerGrant' ||
          name === 'sharedContainerPendingInvite' ||
          name === 'liveShareBindingRecheck') &&
        field === 'container'
      ) {
        const container = all('sharedContainer').find(
          (candidate) => candidate.id === row.containerId,
        );
        return (
          container !== undefined &&
          matches(
            'sharedContainer',
            container,
            expected as Record<string, unknown>,
          )
        );
      }
      if (name === 'sharedContainer' && field === 'grants') {
        const { some } = expected as { some: Record<string, unknown> };
        return all('sharedContainerGrant').some(
          (grant) =>
            grant.containerId === row.id &&
            matches('sharedContainerGrant', grant, some),
        );
      }
      if (name === 'workspaceInstance' && field === 'trackedWorkspace') {
        const project = all('trackedWorkspace').find(
          (candidate) => candidate.id === row.trackedWorkspaceId,
        );
        return (
          project !== undefined &&
          matches(
            'trackedWorkspace',
            project,
            expected as Record<string, unknown>,
          )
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
  };
  // The binding triggers on workspace_instances and tracked_workspaces: a
  // changed binding queues its owner's live shares on that workspace (every
  // live share of theirs for a re-keyed id) for a recheck. A share already
  // queued is touched and due again at once, its backoff cleared.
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
      if (name === 'trackedWorkspace') {
        remove(
          'workspaceInstance',
          all('workspaceInstance').filter(
            (instance) => instance.trackedWorkspaceId === row.id,
          ),
        );
      }
      if (name === 'sharedContainer') {
        remove(
          'liveShareBindingRecheck',
          all('liveShareBindingRecheck').filter(
            (recheck) => recheck.containerId === row.id,
          ),
        );
        remove(
          'sharedContainerGrant',
          all('sharedContainerGrant').filter((g) => g.containerId === row.id),
        );
        remove(
          'sharedContainerPendingInvite',
          all('sharedContainerPendingInvite').filter(
            (i) => i.containerId === row.id,
          ),
        );
      }
      // The AFTER DELETE trigger on shared_container_grants.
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
  const model = (name: string) => ({
    findUnique: async ({ where }: { where: Record<string, unknown> }) => {
      const row = all(name).find((candidate) =>
        matches(name, candidate, where),
      );
      return row === undefined ? null : decorate(name, row);
    },
    findFirst: async ({ where }: { where?: Record<string, unknown> }) => {
      const row = all(name).find((candidate) =>
        matches(name, candidate, where),
      );
      return row === undefined ? null : decorate(name, row);
    },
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
        // Nullable columns read as null, as Prisma returns them.
        ...(name === 'sharedContainerGrant' && {
          acceptedAt: null,
          dismissedAt: null,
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
    Object.keys(tableOf).map((name) => [name, model(name)]),
  );
  prisma.$transaction = async (run: (tx: unknown) => Promise<unknown>) =>
    run(prisma);
  // The per-owner advisory lock; the store runs one call at a time anyway.
  prisma.$executeRaw = async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    const sql = strings.join('?');
    if (sql.includes('pg_advisory_xact_lock')) mockDb.ownerLocks += 1;
    // The mint records a grant's first opening (CAN-10562), once.
    if (sql.includes('SET "accepted_at" =')) {
      const grant = all('sharedContainerGrant').find(
        (row) => row.id === values[0],
      );
      if (!grant || grant.acceptedAt != null) return 0;
      grant.acceptedAt = new Date(mockDb.now);
    }
    // The owner's activity report (CAN-10740): at most one write per share
    // every few seconds, in the database's own time.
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
    // A viewer removes a share from their own list (CAN-10738), once.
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
    // The owner adding someone again brings a removed share back (CAN-10738).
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
    // The mint's FOR SHARE read of one grant row.
    const [id] = values;
    return all('sharedContainerGrant').some((grant) => grant.id === id)
      ? [{ id }]
      : [];
  };
  return { prisma };
});

// The shared-with-me stream's publisher (CAN-10738).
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

// The public avatar store, as the hosted GCS bucket serves it.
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

// The real sender and event builder run; only the transport is replaced.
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
jest.mock('@/lib/remote-control-entitlement', () => ({
  checkRemoteControlAdmissionEntitlement: async () => 'allowed',
}));
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () => ({
    ok: false,
    response: new Response(null, { status: 401 }),
  }),
}));

// Imported after the mocks.
// eslint-disable-next-line import/first
import { GET as pullGrantRevocations } from '@/app/api/internal/device-relay/live-share-revocations/route';
// eslint-disable-next-line import/first
import { POST as mintToken } from '@/app/api/v1/device-relay/token/route';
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

/** Fakes only the clock, at the suite's start; timers and microtasks stay real. */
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

async function share(
  ownerId = OWNER,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const created = await call(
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

function sharedWithMe(userId: number) {
  return call(
    userId,
    'core.liveShare.sharedWithMe.list',
    {},
    LiveShareSharedWithMeResultSchema,
  );
}

/**
 * The owner's project binding for a local workspace: an instance of a
 * tracked workspace owned by `organizationId`, or by the owner when null.
 */
function bindWorkspace(
  ownerId: number,
  localWorkspaceId: string,
  organizationId: number | null,
  state = 'READY',
  deviceId = randomUUID(),
): Row {
  mockDb.nextId += 1;
  const project: Row = {
    id: mockDb.nextId,
    ownerType: organizationId === null ? 'USER' : 'ORGANIZATION',
    ownerUserId: organizationId === null ? ownerId : null,
    ownerOrganizationId: organizationId,
    state: 'ACTIVE',
  };
  rows('trackedWorkspace').push(project);
  mockDb.nextId += 1;
  const instance: Row = {
    id: mockDb.nextId,
    trackedWorkspaceId: project.id,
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

/** One relay pull of revoked grants, from the first page. */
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
    const create = (
      ownerId: number,
      workspaceClientLocalId: string,
      extra: Record<string, unknown> = {},
    ) =>
      call(
        ownerId,
        'core.liveShare.share.create',
        {
          kind: 'coworkEntry',
          hostDeviceId: HOST_DEVICE,
          entryId: `e-${workspaceClientLocalId}`,
          title: 'Notes',
          workspaceClientLocalId,
          ...extra,
        },
        LiveShareSchema,
      );
    // No binding: a personal workspace, which has no server record.
    const personal = await create(OUTSIDER, 'ws-personal');
    expect(personal).toMatchObject({
      ok: true,
      result: { kind: 'coworkEntry', organizationId: null },
    });
    // The same entry again returns the same share.
    const again = await create(OUTSIDER, 'ws-personal');
    expect(again.ok && personal.ok && again.result.shareId).toBe(
      personal.ok && personal.result.shareId,
    );
    // The owner's own Personal registration is personal too.
    bindWorkspace(OUTSIDER, 'ws-registered', null);
    expect(await create(OUTSIDER, 'ws-registered')).toMatchObject({
      ok: true,
      result: { organizationId: null },
    });
    // An organization's default Chats workspace, bound on two devices.
    const defaultChats = `cowork-org-${ORG_EXTERNAL_ID}`;
    bindWorkspace(OWNER, defaultChats, ORG);
    bindWorkspace(OWNER, defaultChats, ORG, 'CLAIMED');
    expect(await create(OWNER, defaultChats)).toMatchObject({
      ok: true,
      result: { organizationId: ORG_EXTERNAL_ID },
    });
    // A desktop can't name the organization at all.
    expect(
      await create(OWNER, 'ws-claimed', { organizationId: ORG_EXTERNAL_ID }),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
    expect(rows('sharedContainer')).toHaveLength(3);
  });

  it('shares an organization-bound workspace as the organization’s even when the desktop says nothing, with outside sharing applied', async () => {
    bindWorkspace(OWNER, 'ws-10', ORG);
    // The desktop sends no organization, as a personal share would.
    const shareId = await share();
    const created = rows('sharedContainer').find(
      (row) => row.externalId === shareId,
    );
    expect(created).toMatchObject({
      organizationId: ORG,
      hostWorkspaceId: 'ws-10',
    });
    rows('organizationConfig').push({
      id: 1,
      organizationId: ORG,
      allowExternalLiveSharing: false,
    });
    expect(await add(shareId, 'outsider@example.com')).toMatchObject({
      ok: false,
      error: { code: 'core.liveShare.outsideSharingDisabled' },
    });
    expect((await add(shareId, 'member@example.com')).ok).toBe(true);
    expect(rows('sharedContainerGrant')).toMatchObject([
      { recipientUserId: MEMBER, audience: 'ORGANIZATION' },
    ]);
  });

  it('refuses to share a workspace whose binding is released, someone else’s, ambiguous or in an organization the owner left', async () => {
    const refused = async (ownerId: number, workspace: string) =>
      expect(
        await call(
          ownerId,
          'core.liveShare.share.create',
          {
            kind: 'worktree',
            hostDeviceId: HOST_DEVICE,
            entryId: `wt-${workspace}`,
            title: 'Fix',
            workspaceClientLocalId: workspace,
          },
          LiveShareSchema,
        ),
      ).toMatchObject({
        ok: false,
        error: {
          kind: 'failed_precondition',
          code: 'core.liveShare.workspaceUnverified',
        },
      });
    // Detached from the organization, with nothing bound since.
    bindWorkspace(OWNER, 'ws-detached', ORG, 'DETACHED');
    await refused(OWNER, 'ws-detached');
    // Access revoked when the member left.
    bindWorkspace(OWNER, 'ws-revoked', ORG, 'ACCESS_REVOKED');
    await refused(OWNER, 'ws-revoked');
    // Released by a later claim: the id was re-keyed, then that claim ended.
    const rekeyed = bindWorkspace(OWNER, 'placeholder', ORG, 'DETACHED');
    rekeyed.localWorkspaceId = releasedLocalWorkspaceId(
      Number(rekeyed.trackedWorkspaceId),
      'ws-rekeyed',
    );
    await refused(OWNER, 'ws-rekeyed');
    // Bound on two devices to different owners.
    bindWorkspace(OWNER, 'ws-split', ORG);
    bindWorkspace(OWNER, 'ws-split', null);
    await refused(OWNER, 'ws-split');
    // Bound to someone else's Personal registration.
    const foreign = bindWorkspace(OWNER, 'ws-foreign', null);
    const project = rows('trackedWorkspace').find(
      (row) => row.id === foreign.trackedWorkspaceId,
    );
    if (project) project.ownerUserId = MEMBER;
    await refused(OWNER, 'ws-foreign');
    // An organization project of an organization the owner isn't in.
    bindWorkspace(OUTSIDER, 'ws-not-member', ORG);
    await refused(OUTSIDER, 'ws-not-member');
    // A project of someone else's personal organization.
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
    // An organization's default Chats id with no live binding names that
    // organization, so it never reads as personal.
    const defaultChats = `cowork-org-${ORG_EXTERNAL_ID}`;
    await refused(OWNER, defaultChats);
    bindWorkspace(OWNER, defaultChats, ORG, 'DETACHED');
    await refused(OWNER, defaultChats);
    // A re-keyed id is the server's own; no desktop names one.
    await refused(
      OUTSIDER,
      releasedLocalWorkspaceId(Number(rows('trackedWorkspace')[0]?.id), 'ws-x'),
    );
    expect(rows('sharedContainer')).toHaveLength(0);
    // Claimed, the default Chats id shares as its organization's.
    bindWorkspace(OWNER, defaultChats, ORG);
    expect(
      await call(
        OWNER,
        'core.liveShare.share.create',
        {
          kind: 'coworkEntry',
          hostDeviceId: HOST_DEVICE,
          entryId: 'chat-1',
          title: 'Chat',
          workspaceClientLocalId: defaultChats,
        },
        LiveShareSchema,
      ),
    ).toMatchObject({ ok: true, result: { organizationId: ORG_EXTERNAL_ID } });
    mockDb.tables.sharedContainer = [];
    // The owner's own personal organization is personal, live or released.
    for (const [workspace, state] of [
      ['ws-own-personal', 'READY'],
      ['ws-own-personal-released', 'DETACHED'],
    ] as const) {
      bindWorkspace(OUTSIDER, workspace, 4, state);
      expect(
        await call(
          OUTSIDER,
          'core.liveShare.share.create',
          {
            kind: 'worktree',
            hostDeviceId: HOST_DEVICE,
            entryId: `wt-${workspace}`,
            title: 'Fix',
            workspaceClientLocalId: workspace,
          },
          LiveShareSchema,
        ),
      ).toMatchObject({ ok: true, result: { organizationId: null } });
    }
    // A released Personal registration carries no organization.
    bindWorkspace(OUTSIDER, 'ws-old-personal', null, 'DETACHED');
    expect(
      await call(
        OUTSIDER,
        'core.liveShare.share.create',
        {
          kind: 'worktree',
          hostDeviceId: HOST_DEVICE,
          entryId: 'wt-old',
          title: 'Fix',
          workspaceClientLocalId: 'ws-old-personal',
        },
        LiveShareSchema,
      ),
    ).toMatchObject({ ok: true, result: { organizationId: null } });
  });

  it('rechecks the workspace’s organization at every mint, and never moves a share to another workspace or kind', async () => {
    bindWorkspace(OWNER, 'ws-10', ORG);
    const shareId = await share();
    const member = await add(shareId, 'member@example.com');
    const outsider = await add(shareId, 'outsider@example.com');
    const memberGrant = member.ok ? member.result.viewerId : '';
    const outsideGrant = outsider.ok ? outsider.result.viewerId : '';
    expect((await mint(MEMBER, memberGrant)).status).toBe(200);
    expect((await mint(OUTSIDER, outsideGrant)).status).toBe(200);
    // A live-share mint never rebinds the viewer's install to its device.
    expect(mockDb.installs).toEqual([]);

    // A member who left: the ORGANIZATION grant is rechecked at the mint.
    mockDb.tables.organizationUser = rows('organizationUser').filter(
      (row) => row.userId !== MEMBER,
    );
    expect((await mint(MEMBER, memberGrant)).body.code).toBe(
      'live_share_unavailable',
    );

    // The workspace detached from the organization: nothing mints.
    const binding = rows('workspaceInstance')[0];
    if (binding) binding.state = 'DETACHED';
    expect((await mint(OUTSIDER, outsideGrant)).status).toBe(403);
    // Bound to another organization now: the share's organization is stale.
    rows('organization').push({
      id: 2,
      externalId: '6f1c1b1e-0000-4000-8000-000000000002',
      name: 'Other',
      personalOwnerUserId: null,
    });
    rows('organizationUser').push({ id: 3, organizationId: 2, userId: OWNER });
    bindWorkspace(OWNER, 'ws-10', 2);
    expect((await mint(OUTSIDER, outsideGrant)).status).toBe(403);
    const recreate = (extra: Record<string, unknown> = {}) =>
      call(
        OWNER,
        'core.liveShare.share.create',
        {
          kind: 'worktree',
          hostDeviceId: HOST_DEVICE,
          entryId: `wt-${OWNER}`,
          title: 'Fix login',
          workspaceClientLocalId: 'ws-10',
          ...extra,
        },
        LiveShareSchema,
      );
    expect(await recreate()).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.liveShare.organizationChanged',
      },
    });
    // The entry can't be re-shared under another workspace or as another kind.
    expect(await recreate({ workspaceClientLocalId: 'ws-elsewhere' })).toEqual({
      ok: false,
      error: expect.objectContaining({
        kind: 'conflict',
        message: 'This entry is already shared from another workspace.',
      }),
    });
    expect(await recreate({ kind: 'coworkEntry' })).toEqual({
      ok: false,
      error: expect.objectContaining({
        kind: 'conflict',
        message: 'This entry is already shared as a different kind.',
      }),
    });
    expect(
      rows('sharedContainer').find((row) => row.externalId === shareId),
    ).toMatchObject({ organizationId: ORG, hostWorkspaceId: 'ws-10' });
  });

  describe('when the shared workspace’s binding changes', () => {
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
    const bindingOf = (workspace: string): Row =>
      only(
        rows('workspaceInstance').filter(
          (row) => row.localWorkspaceId === workspace,
        ),
        `binding of ${workspace}`,
      );
    /** A project row that exists before the binding claims it. */
    const project = (organizationId: number | null): Row => {
      mockDb.nextId += 1;
      const row: Row = {
        id: mockDb.nextId,
        ownerType: organizationId === null ? 'USER' : 'ORGANIZATION',
        ownerUserId: organizationId === null ? OWNER : null,
        ownerOrganizationId: organizationId,
        state: 'ACTIVE',
      };
      rows('trackedWorkspace').push(row);
      return row;
    };
    /** A later claim of the workspace, through the store's trigger. */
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

    /** A share with two connected viewers and one pending invite. */
    async function connectedShare(organizationId: number | null) {
      if (organizationId !== null) bindWorkspace(OWNER, 'ws-10', ORG);
      const shareId = await share(OWNER, { workspaceClientLocalId: 'ws-10' });
      const grants: [number, string][] = [];
      for (const [userId, email] of [
        [MEMBER, 'member@example.com'],
        [OUTSIDER, 'outsider@example.com'],
      ] as const) {
        const viewer = await add(shareId, email);
        if (!viewer.ok) throw new Error(viewer.error.message);
        grants.push([userId, viewer.result.viewerId]);
        // Connected: the viewer holds a relay token for the grant.
        expect((await mint(userId, viewer.result.viewerId)).status).toBe(200);
      }
      expect((await add(shareId, 'nobody@example.com')).ok).toBe(true);
      return { shareId, grants };
    }

    /**
     * A backoff counted from the failure: `delayMs` after the store's time,
     * plus the moment the recheck took.
     */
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
      // The relay's next pull lists every grant, so it closes their sockets
      // and refuses tokens minted before.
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
      // Pending invites go too, so nothing claims into the share.
      expect(
        await call(
          OWNER,
          'core.liveShare.viewer.list',
          { shareId },
          LiveShareViewerListResultSchema,
        ),
      ).toEqual({
        ok: true,
        result: { viewers: [], maxViewers: LIVE_SHARE_MAX_VIEWERS },
      });
      expect(rows('liveShareBindingRecheck')).toEqual([]);
    }

    it.each([
      [
        'detaches from the organization',
        async () =>
          prisma.workspaceInstance.updateMany({
            where: { id: bindingOf('ws-10').id },
            data: { state: 'DETACHED' },
          }),
      ],
      [
        'loses access when the owner’s project access is revoked',
        async () =>
          prisma.workspaceInstance.updateMany({
            where: { id: bindingOf('ws-10').id },
            data: { state: 'ACCESS_REVOKED' },
          }),
      ],
      [
        'is released to a later claim (re-keyed)',
        async () => {
          const binding = bindingOf('ws-10');
          await prisma.workspaceInstance.updateMany({
            where: { id: binding.id },
            data: {
              localWorkspaceId: releasedLocalWorkspaceId(
                Number(binding.trackedWorkspaceId),
                'ws-10',
              ),
              state: 'DETACHED',
            },
          });
        },
      ],
      [
        'moves its project to another organization',
        async () => {
          addOtherOrganization();
          await prisma.trackedWorkspace.updateMany({
            where: { id: Number(bindingOf('ws-10').trackedWorkspaceId) },
            data: { ownerOrganizationId: OTHER_ORG },
          });
        },
      ],
      [
        'has its project deleted',
        async () =>
          prisma.trackedWorkspace.updateMany({
            where: { id: Number(bindingOf('ws-10').trackedWorkspaceId) },
            data: { state: 'DELETED' },
          }),
      ],
      [
        'has its project removed with its bindings',
        async () =>
          prisma.trackedWorkspace.deleteMany({
            where: { id: Number(bindingOf('ws-10').trackedWorkspaceId) },
          }),
      ],
      [
        'gains a binding that disagrees',
        async () => {
          await claim(null);
        },
      ],
    ])(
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
      // Setup completes, the same project is claimed on another device, and
      // another workspace of the owner detaches.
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
      const [, outsideGrant] = only(
        grants.filter(([userId]) => userId === OUTSIDER),
        'outside grant',
      );
      await prisma.workspaceInstance.updateMany({
        where: { id: bindingOf('ws-10').id },
        data: { state: 'DETACHED' },
      });
      // No relay pull: the viewer's list rechecks the shares it holds.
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
      // The owner can't add anyone until the workspace is bound again.
      expect(await add(shareId, 'outsider@example.com')).toMatchObject({
        ok: false,
        error: {
          kind: 'failed_precondition',
          code: 'core.liveShare.workspaceUnverified',
        },
      });
      addOtherOrganization();
      await claim(OTHER_ORG);
      expect(await add(shareId, 'outsider@example.com')).toMatchObject({
        ok: false,
        error: {
          kind: 'failed_precondition',
          code: 'core.liveShare.organizationChanged',
        },
      });
      expect(rows('sharedContainerGrant')).toHaveLength(0);
      expect(rows('sharedContainerPendingInvite')).toHaveLength(0);
    });

    it('backs off a failing recheck without failing the pull, and rechecks it at once when its binding changes again', async () => {
      const { shareId, grants } = await connectedShare(ORG);
      const binding = bindingOf('ws-10');
      await prisma.workspaceInstance.updateMany({
        where: { id: binding.id },
        data: { state: 'DETACHED' },
      });
      const containerId = rows('sharedContainer')[0]?.id;
      const store = prisma as unknown as Record<string, unknown>;
      const transaction = store.$transaction;
      store.$transaction = async () => {
        throw new Error('connection lost');
      };
      try {
        expect(await pullRevocations()).toEqual({
          revocations: [],
          nextAfter: null,
        });
        // Backed off: the next pull doesn't try it again.
        expect(await pullRevocations()).toEqual({
          revocations: [],
          nextAfter: null,
        });
      } finally {
        store.$transaction = transaction;
      }
      expect(rows('liveShareBindingRecheck')).toEqual([
        expect.objectContaining({
          containerId,
          failedAttempts: 1,
          retryAt: retryWithin(LIVE_SHARE_BINDING_RECHECK_FIRST_RETRY_MS),
        }),
      ]);
      expect(
        mockDb.warnings.filter(
          ({ message }) => message === 'Live share binding recheck failed',
        ),
      ).toEqual([
        {
          scope: 'live-share/binding',
          message: 'Live share binding recheck failed',
          context: {
            containerId,
            failedAttempts: 1,
            retryInMs: LIVE_SHARE_BINDING_RECHECK_FIRST_RETRY_MS,
            errorName: 'Error',
          },
        },
      ]);
      expect(await pullRevocations()).toEqual({
        revocations: [],
        nextAfter: null,
      });
      expect(rows('liveShareBindingRecheck')).toHaveLength(1);
      // Another change to the binding makes it due again at once.
      await prisma.workspaceInstance.updateMany({
        where: { id: binding.id },
        data: { state: 'ACCESS_REVOKED' },
      });
      await expectRevoked(shareId, grants);
    });

    it('keeps a share due when its binding changes again while its recheck fails, even within the same millisecond', async () => {
      const { shareId, grants } = await connectedShare(ORG);
      const binding = bindingOf('ws-10');
      await prisma.workspaceInstance.updateMany({
        where: { id: binding.id },
        data: { state: 'DETACHED' },
      });
      const store = prisma as unknown as Record<string, unknown>;
      const transaction = store.$transaction;
      store.$transaction = async () => {
        // Another change commits while this recheck runs; the store's clock
        // doesn't move, so the row's stamp is unchanged.
        await prisma.workspaceInstance.updateMany({
          where: { id: binding.id },
          data: { state: 'ACCESS_REVOKED' },
        });
        throw new Error('cannot derive');
      };
      try {
        await pullRevocations();
      } finally {
        store.$transaction = transaction;
      }
      expect(rows('liveShareBindingRecheck')).toEqual([
        expect.objectContaining({ failedAttempts: 0, retryAt: null }),
      ]);
      await expectRevoked(shareId, grants);
    });

    it('leaves the shares due, without backing them off, when the database is unreachable', async () => {
      const { shareId, grants } = await connectedShare(ORG);
      await prisma.workspaceInstance.updateMany({
        where: { id: bindingOf('ws-10').id },
        data: { state: 'DETACHED' },
      });
      const store = prisma as unknown as Record<string, unknown>;
      const transaction = store.$transaction;
      store.$transaction = async () => {
        throw new Error('Connection terminated unexpectedly');
      };
      try {
        expect(await pullRevocations()).toEqual({
          revocations: [],
          nextAfter: null,
        });
      } finally {
        store.$transaction = transaction;
      }
      expect(rows('liveShareBindingRecheck')).toEqual([
        expect.objectContaining({ failedAttempts: 0, retryAt: null }),
      ]);
      expect(mockDb.warnings).toContainEqual({
        scope: 'live-share/binding',
        message: 'Live share binding rechecks stopped: database unavailable',
        context: {
          containerId: rows('sharedContainer')[0]?.id,
          classification: 'database_connection_dead',
        },
      });
      // Once it is back, the very next pull revokes.
      await expectRevoked(shareId, grants);
    });

    it.each([
      // [case, shares queued ahead, each lock wait in turn (the last repeats;
      // null never ends), whether the connected share's recheck is backed off]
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
        // Shares queued ahead of the connected one, each recheck slow.
        bindWorkspace(OWNER, 'ws-11', ORG);
        for (let entry = 0; entry < before; entry += 1) {
          await share(OWNER, {
            entryId: `wt-ahead-${entry}`,
            workspaceClientLocalId: 'ws-11',
          });
        }
        await prisma.workspaceInstance.updateMany({
          where: { id: bindingOf('ws-11').id },
          data: { state: 'DETACHED' },
        });
        const { shareId, grants } = await connectedShare(ORG);
        const [[, removed], kept] = grants as [
          [number, string],
          [number, string],
        ];
        expect(
          await call(
            OWNER,
            'core.liveShare.viewer.remove',
            { shareId, viewerId: removed },
            LiveShareViewerRemoveResultSchema,
          ),
        ).toMatchObject({ ok: true });
        await prisma.workspaceInstance.updateMany({
          where: { id: bindingOf('ws-10').id },
          data: { state: 'DETACHED' },
        });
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
        // The connected share waits for a later pull, which revokes the rest.
        const connected = rows('liveShareBindingRecheck').find(
          (row) => row.containerId === rows('sharedContainer').at(-1)?.id,
        );
        if (backedOff) {
          // It held the whole budget, so it is backed off from then.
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
          // Shares the budget didn't reach, or that ran out of a partial
          // slice of it, are due again at once: nothing failed.
          expect(connected).toMatchObject({ failedAttempts: 0, retryAt: null });
          expect(
            rows('liveShareBindingRecheck').filter(
              (row) => row.failedAttempts !== 0,
            ),
          ).toEqual([]);
          expect(
            mockDb.warnings.filter(
              ({ message }) => message === 'Live share binding recheck failed',
            ),
          ).toEqual([]);
        }
        await expectRevoked(shareId, [kept]);
      },
    );

    it('backs off rechecks that keep failing, so the shares queued behind them are still rechecked', async () => {
      // A full batch of shares whose recheck always fails, queued first.
      bindWorkspace(OWNER, 'ws-11', ORG);
      for (
        let entry = 0;
        entry < LIVE_SHARE_BINDING_RECHECK_BATCH;
        entry += 1
      ) {
        await share(OWNER, {
          entryId: `wt-failing-${entry}`,
          workspaceClientLocalId: 'ws-11',
        });
      }
      const failing = new Set(rows('sharedContainer').map((row) => row.id));
      await prisma.workspaceInstance.updateMany({
        where: { id: bindingOf('ws-11').id },
        data: { state: 'DETACHED' },
      });
      const { grants } = await connectedShare(ORG);
      await prisma.workspaceInstance.updateMany({
        where: { id: bindingOf('ws-10').id },
        data: { state: 'DETACHED' },
      });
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
        // The first pull fills its batch with the failing shares.
        expect(await pullRevocations()).toEqual({
          revocations: [],
          nextAfter: null,
        });
        expect(mockDb.warnings).toHaveLength(LIVE_SHARE_BINDING_RECHECK_BATCH);
        // The next one passes them over for the share behind them.
        expect((await pullRevocations()).revocations).toEqual(
          grants.map(([, grantId]) => ({ grantId, revokedAt: mockDb.now })),
        );
        expect(rows('sharedContainerGrant')).toEqual([]);
        expect(rows('liveShareBindingRecheck')).toHaveLength(
          LIVE_SHARE_BINDING_RECHECK_BATCH,
        );
        // Once due, each is tried again and waits twice as long.
        mockDb.now += LIVE_SHARE_BINDING_RECHECK_FIRST_RETRY_MS + 1_000;
        await pullRevocations();
        expect(rows('liveShareBindingRecheck')).toEqual(
          [...failing].map((containerId) =>
            expect.objectContaining({
              containerId,
              failedAttempts: 2,
              retryAt: retryWithin(
                2 * LIVE_SHARE_BINDING_RECHECK_FIRST_RETRY_MS,
              ),
            }),
          ),
        );
      } finally {
        store.findFirst = findFirst;
      }
    });
  });

  it('keeps a share from before workspace verification unusable until its owner shares it again from a matching workspace', async () => {
    // A live row created before host workspaces were recorded.
    mockDb.nextId += 1;
    const legacy: Row = {
      id: mockDb.nextId,
      externalId: randomUUID(),
      containerType: 'LIVE_WORKTREE',
      title: 'Old',
      organizationId: ORG,
      ownerUserId: OWNER,
      hostDeviceId: HOST_DEVICE,
      hostEntryId: `wt-${OWNER}`,
      hostWorkspaceId: null,
      createdAt: new Date(mockDb.now),
      updatedAt: new Date(mockDb.now),
    };
    rows('sharedContainer').push(legacy);
    mockDb.nextId += 1;
    const grant: Row = {
      id: mockDb.nextId,
      externalId: randomUUID(),
      containerId: legacy.id,
      audience: 'ORGANIZATION',
      organizationId: ORG,
      recipientUserId: MEMBER,
      recipientEmail: 'member@example.com',
      createdAt: new Date(mockDb.now),
    };
    rows('sharedContainerGrant').push(grant);
    const grantId = String(grant.externalId);
    expect((await mint(MEMBER, grantId)).status).toBe(403);
    expect(await sharedWithMe(MEMBER)).toEqual({
      ok: true,
      result: { shares: [], nextCursor: null },
    });
    // Shared again from a personal workspace: the organization doesn't match.
    expect(
      await call(
        OWNER,
        'core.liveShare.share.create',
        {
          kind: 'worktree',
          hostDeviceId: HOST_DEVICE,
          entryId: `wt-${OWNER}`,
          title: 'Old',
          workspaceClientLocalId: 'ws-unbound',
        },
        LiveShareSchema,
      ),
    ).toMatchObject({
      ok: false,
      error: { code: 'core.liveShare.organizationChanged' },
    });
    expect(legacy.hostWorkspaceId).toBeNull();
    bindWorkspace(OWNER, 'ws-10', ORG);
    bindWorkspace(OWNER, 'ws-11', ORG);
    // A concurrent call recorded another workspace after this one read the
    // row: this one gets a conflict and changes nothing.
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
    expect(
      await call(
        OWNER,
        'core.liveShare.share.create',
        {
          kind: 'worktree',
          hostDeviceId: HOST_DEVICE,
          entryId: `wt-${OWNER}`,
          title: 'Old',
          workspaceClientLocalId: 'ws-10',
        },
        LiveShareSchema,
      ),
    ).toMatchObject({ ok: false, error: { kind: 'conflict' } });
    expect(legacy.hostWorkspaceId).toBe('ws-11');
    legacy.hostWorkspaceId = null;
    // From the organization's workspace it is recorded once and mints again.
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

  it('answers the owner identically whether or not an email has an account, and never grants a guest, a service account or an unverified address', async () => {
    const shareId = await share();
    const known = await add(shareId, 'Outsider@Example.com');
    const unknown = await add(shareId, 'nobody@example.com');
    const guest = await add(shareId, 'guest@example.com');
    const service = await add(shareId, 'bot@example.com');
    const unverified = await add(shareId, 'later@example.com');
    const shape = (answer: typeof known) =>
      answer.ok ? Object.keys(answer.result).sort() : answer;
    for (const answer of [unknown, guest, service, unverified]) {
      expect(shape(answer)).toEqual(shape(known));
    }
    expect(known).toMatchObject({
      ok: true,
      result: { email: 'outsider@example.com' },
    });
    // Only the verified, registered account became a grant.
    expect(rows('sharedContainerGrant').map((g) => g.recipientUserId)).toEqual([
      OUTSIDER,
    ]);
    expect(
      rows('sharedContainerPendingInvite').map((i) => i.normalizedEmail),
    ).toEqual([
      'nobody@example.com',
      'guest@example.com',
      'bot@example.com',
      'later@example.com',
    ]);
    // Every new person gets the invitation, with the account variant hidden
    // from the owner.
    expect(mockDb.emails.map((email) => email.to)).toEqual([
      'outsider@example.com',
      'nobody@example.com',
      'guest@example.com',
      'bot@example.com',
      'later@example.com',
    ]);
    expect(mockDb.emails[0]).toMatchObject({
      templateKey: 'live-share-invite',
      data: {
        existingAccount: true,
        ownerName: 'User 10',
        title: 'Fix login',
        shareId,
      },
    });
    expect(mockDb.emails[1]).toMatchObject({
      data: { existingAccount: false },
    });
    // The worker's own template renders it (CAN-10741). The owner picks
    // their name and the title, so the subject also names their account
    // email.
    const renderer = createEmailRenderer({
      brandDisplayName: 'Canopy',
      publicBaseUrl: 'https://example.com',
      subjectPrefix: null,
    });
    const invitedWithAccount = await renderer.render(
      mockDb.events[0] as EmailSendRequested,
    );
    const subject =
      'User 10 (owner@example.com) invited you to collaborate live on Fix login';
    expect(invitedWithAccount.subject).toBe(subject);
    // An account: one Join button that opens the entry in the app. No
    // download and no onboarding.
    expect(invitedWithAccount.html).toContain(
      `https://example.com/share/live/${shareId}`,
    );
    expect(invitedWithAccount.text).toContain('Join');
    expect(invitedWithAccount.html).not.toContain('/download');
    expect(invitedWithAccount.text).not.toContain('Download');
    // No account: the onboarding email, its Download button first, then the
    // steps that end where the invite waits.
    const invitedWithoutAccount = await renderer.render(
      mockDb.events[1] as EmailSendRequested,
    );
    expect(invitedWithoutAccount.subject).toBe(subject);
    expect(invitedWithoutAccount.html).toContain(
      'https://example.com/download',
    );
    expect(invitedWithoutAccount.html).not.toContain('/share/live/');
    const onboarding = invitedWithoutAccount.text;
    expect(onboarding).toContain('Download Canopy');
    for (const step of [
      'Install Canopy.',
      'Log in with this email address.',
      `Find “Fix login” under ${LIVE_COLLABORATION_SECTION_LABEL}.`,
    ])
      expect(onboarding).toContain(step);
    expect(onboarding.indexOf('Download Canopy')).toBeLessThan(
      onboarding.indexOf('Install Canopy.'),
    );
    for (const rendered of [invitedWithAccount, invitedWithoutAccount])
      expect(rendered.text).toContain(
        "You'll see their work as it happens and can message them.",
      );
    // Adding the same email again changes nothing and sends nothing.
    const repeat = await add(shareId, 'outsider@example.com');
    expect(repeat.ok && known.ok && repeat.result.viewerId).toBe(
      known.ok && known.result.viewerId,
    );
    expect(mockDb.emails).toHaveLength(5);
    // The list shows exactly what the owner entered.
    const listed = await call(
      OWNER,
      'core.liveShare.viewer.list',
      { shareId },
      LiveShareViewerListResultSchema,
    );
    expect(
      listed.ok && listed.result.viewers.map((v) => v.email).sort(),
    ).toEqual([
      'bot@example.com',
      'guest@example.com',
      'later@example.com',
      'nobody@example.com',
      'outsider@example.com',
    ]);
    expect(await add(shareId, 'owner@example.com')).toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument' },
    });
  });

  it('sends the onboarding email when the account lookup fails, answers the owner the same, and the invite still reaches the account', async () => {
    const shareId = await share();
    const known = await add(shareId, 'member@example.com');
    mockDb.lookupFails.add('outsider@example.com');
    const failed = await add(shareId, 'outsider@example.com');
    const shape = (answer: typeof known) =>
      answer.ok ? Object.keys(answer.result).sort() : answer;
    expect(shape(failed)).toEqual(shape(known));
    // The lookup failed, so nothing became a grant: the address holds a
    // pending invite and got the email that works with or without an
    // account.
    expect(
      rows('sharedContainerPendingInvite').map((i) => i.normalizedEmail),
    ).toEqual(['outsider@example.com']);
    expect(mockDb.emails.map(({ to, data }) => [to, data])).toEqual([
      [
        'member@example.com',
        expect.objectContaining({ existingAccount: true }),
      ],
      [
        'outsider@example.com',
        expect.objectContaining({ existingAccount: false }),
      ],
    ]);
    const rendered = await createEmailRenderer({
      brandDisplayName: 'Canopy',
      publicBaseUrl: 'https://example.com',
      subjectPrefix: null,
    }).render(mockDb.events[1] as EmailSendRequested);
    expect(rendered.html).toContain('https://example.com/download');
    expect(rendered.html).not.toContain('/share/live/');
    // The account behind the address claims the invite at its next list.
    mockDb.lookupFails.clear();
    const listed = await sharedWithMe(OUTSIDER);
    expect(listed.ok && listed.result.shares.map((row) => row.shareId)).toEqual(
      [shareId],
    );
  });

  it('gives a member the same organization grant after a failed lookup, once their next list claims the invite', async () => {
    bindWorkspace(OWNER, 'ws-10', ORG);
    const shareId = await share();
    mockDb.lookupFails.add('member@example.com');
    expect((await add(shareId, 'member@example.com')).ok).toBe(true);
    expect(rows('sharedContainerGrant')).toHaveLength(0);
    expect(
      rows('sharedContainerPendingInvite').map((i) => i.normalizedEmail),
    ).toEqual(['member@example.com']);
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
    bindWorkspace(OWNER, 'ws-10', ORG);
    const shareId = await share();
    rows('organizationConfig').push({
      id: 1,
      organizationId: ORG,
      allowExternalLiveSharing: false,
    });
    // The address may be a member's, so it is neither refused nor invited.
    mockDb.lookupFails.add('member@example.com');
    const failed = await add(shareId, 'member@example.com');
    expect(failed.ok).toBe(false);
    expect(failed).not.toMatchObject({
      error: { code: 'core.liveShare.outsideSharingDisabled' },
    });
    expect(rows('sharedContainerPendingInvite')).toHaveLength(0);
    expect(rows('sharedContainerGrant')).toHaveLength(0);
    expect(mockDb.emails).toHaveLength(0);
    // Once the lookup works, the member is added.
    mockDb.lookupFails.clear();
    expect((await add(shareId, 'member@example.com')).ok).toBe(true);
  });

  it(`refuses the ${LIVE_SHARE_MAX_VIEWERS + 1}th person, pending invites included`, async () => {
    const shareId = await share();
    await add(shareId, 'outsider@example.com');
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
    // Removing one frees a place, and the removal is revoked on the relay.
    const listed = await call(
      OWNER,
      'core.liveShare.viewer.list',
      { shareId },
      LiveShareViewerListResultSchema,
    );
    const grantRow = rows('sharedContainerGrant')[0];
    const removed = await call(
      OWNER,
      'core.liveShare.viewer.remove',
      { shareId, viewerId: grantRow?.externalId },
      LiveShareViewerRemoveResultSchema,
    );
    expect(listed.ok && listed.result.viewers).toHaveLength(
      LIVE_SHARE_MAX_VIEWERS,
    );
    expect(removed).toEqual({ ok: true, result: { removed: true } });
    expect((await add(shareId, 'one-more@example.com')).ok).toBe(true);
  });

  it('claims a pending invite only for an account that has verified that address, keeping the viewer id', async () => {
    const shareId = await share();
    const invited = await add(shareId, 'later@example.com');
    // Signed up but not verified: nothing is claimed.
    expect(await sharedWithMe(UNVERIFIED)).toEqual({
      ok: true,
      result: { shares: [], nextCursor: null },
    });
    expect(rows('sharedContainerGrant')).toHaveLength(0);
    // Someone else who merely registered the address claims nothing either.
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
    bindWorkspace(OWNER, 'ws-10', ORG);
    const shareId = await share();
    await add(shareId, 'member@example.com');
    await add(shareId, 'outsider@example.com');
    await add(shareId, 'nobody@example.com');
    expect(
      rows('sharedContainerGrant').map((g) => [g.recipientUserId, g.audience]),
    ).toEqual([
      [MEMBER, 'ORGANIZATION'],
      [OUTSIDER, 'DIRECT'],
    ]);
    const outsideGrant = rows('sharedContainerGrant')[1]?.externalId;

    rows('organizationConfig').push({
      id: 1,
      organizationId: ORG,
      allowExternalLiveSharing: false,
    });
    await revokeOutsideLiveShares(ORG, prisma as never);
    expect(rows('sharedContainerGrant').map((g) => g.recipientUserId)).toEqual([
      MEMBER,
    ]);
    expect(rows('sharedContainerPendingInvite')).toHaveLength(0);
    expect(
      rows('liveShareGrantRevocation').map((r) => r.grantExternalId),
    ).toEqual([outsideGrant]);
    // New outside invites are refused; members can still be added.
    expect(await add(shareId, 'someone@example.com')).toMatchObject({
      ok: false,
      error: { code: 'core.liveShare.outsideSharingDisabled' },
    });
    await call(
      OWNER,
      'core.liveShare.viewer.remove',
      { shareId, viewerId: rows('sharedContainerGrant')[0]?.externalId },
      LiveShareViewerRemoveResultSchema,
    );
    expect((await add(shareId, 'member@example.com')).ok).toBe(true);
  });

  it('sweeps again after the settings save only while outside sharing is still off, and never fails the save', async () => {
    bindWorkspace(OWNER, 'ws-10', ORG);
    const shareId = await share();
    await add(shareId, 'outsider@example.com');
    // Turned back on before the sweep ran: nothing is revoked.
    await sweepOutsideLiveShares(ORG);
    expect(rows('sharedContainerGrant')).toHaveLength(1);
    rows('organizationConfig').push({
      id: 1,
      organizationId: ORG,
      allowExternalLiveSharing: false,
    });
    await sweepOutsideLiveShares(ORG);
    expect(rows('sharedContainerGrant')).toHaveLength(0);
    // A failing sweep is logged, not thrown into the committed save.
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
    // The log is the only signal, so it names the organization.
    expect(mockDb.warnings).toContainEqual({
      scope: 'live-share/organization',
      message: 'Live share outside-sharing sweep failed',
      context: { organizationId: ORG, errorName: 'Error' },
    });
  });

  it('claims lazily only live invites the account can still claim, without taking the owner lock for the rest', async () => {
    const shareId = await share();
    await add(shareId, 'outsider@example.com');
    // A second verified address of someone already on the share stays an
    // invite, so the owner can't tell the two belong to one person.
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
    const viewer = await add(shareId, 'outsider@example.com');
    const grantId = viewer.ok ? viewer.result.viewerId : '';
    // The viewer's own flag is off: their list and token still work.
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
    // The owner's flag off: owner operations and the mint are refused.
    mockDb.flags.set(externalIdOf(OWNER), false);
    expect(await add(shareId, 'p@example.com')).toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
    expect(
      await call(
        OWNER,
        'core.liveShare.share.create',
        {
          kind: 'worktree',
          hostDeviceId: HOST_DEVICE,
          entryId: 'x',
          title: 'X',
          workspaceClientLocalId: 'ws-x',
        },
        LiveShareSchema,
      ),
    ).toMatchObject({ ok: false, error: { kind: 'capability_unavailable' } });
    expect(await mint(OUTSIDER, grantId)).toEqual({
      status: 403,
      body: expect.objectContaining({ code: 'live_share_unavailable' }),
    });
    // The owner can still see and revoke who has access.
    const listed = await call(
      OWNER,
      'core.liveShare.viewer.list',
      { shareId },
      LiveShareViewerListResultSchema,
    );
    expect(listed.ok && listed.result.viewers.map((v) => v.viewerId)).toEqual([
      grantId,
    ]);
    expect(
      await call(
        OWNER,
        'core.liveShare.viewer.remove',
        { shareId, viewerId: grantId },
        LiveShareViewerRemoveResultSchema,
      ),
    ).toEqual({ ok: true, result: { removed: true } });
    expect(
      await call(
        OWNER,
        'core.liveShare.share.delete',
        { shareId },
        LiveShareDeleteResultSchema,
      ),
    ).toEqual({ ok: true, result: { deleted: true } });
    // Both defaults match the decision: on without LaunchDarkly, off when
    // it is configured but unavailable.
    expect(CLIENT_FEATURE_FLAGS.canopyLiveShare).toMatchObject({
      key: 'canopy-live-share',
      launchDarklyDisabledDefaultValue: true,
      launchDarklyEnabledUnavailableValue: false,
    });
  });

  it('keeps the hourly limit and the per-address email cooldown when people are removed or a share ends', async () => {
    // Only the clock is faked; timers and microtasks stay real.
    jest.useFakeTimers({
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
    const start = Date.parse('2026-12-14T09:00:00Z');
    jest.setSystemTime(start);
    let shareId = await share();
    // Adding, removing and adding one address again emails it once.
    for (let round = 0; round < 3; round += 1) {
      const added = await add(shareId, 'target@example.com');
      expect(added.ok).toBe(true);
      await call(
        OWNER,
        'core.liveShare.viewer.remove',
        { shareId, viewerId: added.ok ? added.result.viewerId : '' },
        LiveShareViewerRemoveResultSchema,
      );
    }
    expect(mockDb.emails.map((email) => email.to)).toEqual([
      'target@example.com',
    ]);
    // Ending the share and starting again frees nothing either.
    await call(
      OWNER,
      'core.liveShare.share.delete',
      { shareId },
      LiveShareDeleteResultSchema,
    );
    shareId = await share();
    for (let index = 3; index < 50; index += 1) {
      const added = await add(shareId, `p${index}@example.com`);
      expect(added.ok).toBe(true);
      await call(
        OWNER,
        'core.liveShare.viewer.remove',
        { shareId, viewerId: added.ok ? added.result.viewerId : '' },
        LiveShareViewerRemoveResultSchema,
      );
    }
    expect(await add(shareId, 'one-more@example.com')).toMatchObject({
      ok: false,
      error: { kind: 'resource_exhausted', code: 'core.liveShare.rateLimited' },
    });
    // An hour later there is room again; the address emailed a day ago is
    // emailed again only after its cooldown.
    jest.setSystemTime(start + 61 * 60_000);
    expect((await add(shareId, 'one-more@example.com')).ok).toBe(true);
    expect(mockDb.emails.at(-1)?.to).toBe('one-more@example.com');
    const again = await add(shareId, 'target@example.com');
    expect(again.ok).toBe(true);
    expect(mockDb.emails.at(-1)?.to).toBe('one-more@example.com');
    jest.setSystemTime(start + 26 * 60 * 60_000);
    await call(
      OWNER,
      'core.liveShare.viewer.remove',
      { shareId, viewerId: again.ok ? again.result.viewerId : '' },
      LiveShareViewerRemoveResultSchema,
    );
    expect((await add(shareId, 'target@example.com')).ok).toBe(true);
    expect(mockDb.emails.at(-1)?.to).toBe('target@example.com');
    jest.useRealTimers();
  });

  it('shows a person’s name, avatar and whether they’re outside only once they opened the share (never from a token alone), and only to a read that asks (CAN-10562)', async () => {
    bindWorkspace(OWNER, 'ws-10', ORG);
    const shareId = await share();
    const avatar = `https://storage.example.test/assets/canopy/avatars/user/${externalIdOf(MEMBER)}/a.png`;
    Object.assign(rows('user').find((row) => row.id === MEMBER) ?? {}, {
      name: 'Priya Member',
      image: avatar,
    });
    // A sign-in provider's picture, or another account's upload, never goes
    // out: a viewer's computer loads only the web's own account avatars.
    // Control and bidirectional-override characters never reach anyone.
    Object.assign(rows('user').find((row) => row.id === OUTSIDER) ?? {}, {
      name: ' Sergii\u202e Outside\u0007 ',
      image: `https://storage.example.test/assets/canopy/avatars/user/${externalIdOf(MEMBER)}/a.png`,
    });
    const member = await add(shareId, 'member@example.com');
    const outsider = await add(shareId, 'outsider@example.com');
    const invite = await add(shareId, 'nobody@example.com');
    const id = (answer: typeof member): string =>
      answer.ok ? answer.result.viewerId : '';
    const list = (params: Record<string, unknown>) =>
      call(
        OWNER,
        'core.liveShare.viewer.list',
        { shareId, ...params },
        LiveShareViewerListResultSchema,
      );
    const profiles = async (): Promise<Record<string, unknown>> => {
      const listed = await list({ features: ['identity', 'later-feature'] });
      if (!listed.ok) throw new Error(listed.error.message);
      return Object.fromEntries(
        listed.result.viewers.map((viewer) => [
          viewer.email,
          viewer.profile ?? null,
        ]),
      );
    };

    // Added but not opened: a grant reads like an invite, so the owner can't
    // tell which emails have an account.
    expect(await profiles()).toEqual({
      'member@example.com': null,
      'outsider@example.com': null,
      'nobody@example.com': null,
    });

    // A token alone accepts nothing: a recipient's desktop mints one for
    // the owner's online dot without anyone opening the share.
    expect((await mint(MEMBER, id(member))).status).toBe(200);
    expect((await mint(OUTSIDER, id(outsider))).status).toBe(200);
    expect(rows('sharedContainerGrant').map((g) => g.acceptedAt)).toEqual([
      null,
      null,
    ]);
    expect(await profiles()).toEqual({
      'member@example.com': null,
      'outsider@example.com': null,
      'nobody@example.com': null,
    });

    // Only the grant's own holder opens it; anyone else reads not_found.
    const open = (userId: number, grantId: string) =>
      call(
        userId,
        'core.liveShare.sharedWithMe.open',
        { grantId },
        LiveShareSharedWithMeOpenResultSchema,
      );
    expect(await open(OUTSIDER, id(member))).toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
    });
    expect(await open(OWNER, id(member))).toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
    });
    expect(await open(MEMBER, id(member))).toEqual({
      ok: true,
      result: { accepted: true },
    });
    expect(await open(OUTSIDER, id(outsider))).toEqual({
      ok: true,
      result: { accepted: true },
    });
    const acceptedAt = rows('sharedContainerGrant').map((g) => g.acceptedAt);
    expect(acceptedAt.every((at) => at instanceof Date)).toBe(true);
    // Opening again keeps the first opening.
    mockDb.now += 60_000;
    expect(await open(MEMBER, id(member))).toEqual({
      ok: true,
      result: { accepted: false },
    });
    expect(rows('sharedContainerGrant').map((g) => g.acceptedAt)).toEqual(
      acceptedAt,
    );

    expect(await profiles()).toEqual({
      'member@example.com': {
        name: 'Priya Member',
        image: avatar,
        external: false,
      },
      'outsider@example.com': { name: 'Sergii Outside', external: true },
      'nobody@example.com': null,
    });
    expect(id(invite)).not.toBe('');

    // A desktop on an earlier version never asks, and its strict schema
    // reads the list as before.
    const earlier = await list({});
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

    // A personal share marks nobody external.
    const personal = await share(OWNER, {
      entryId: 'wt-personal',
      workspaceClientLocalId: 'ws-personal',
    });
    const personalGrant = await add(personal, 'outsider@example.com');
    expect((await open(OUTSIDER, id(personalGrant))).ok).toBe(true);
    const personalList = await call(
      OWNER,
      'core.liveShare.viewer.list',
      { shareId: personal, features: ['identity'] },
      LiveShareViewerListResultSchema,
    );
    expect(personalList.ok && personalList.result.viewers).toMatchObject([
      { profile: { name: 'Sergii Outside', external: false } },
    ]);

    // A viewer learns where account avatars live only when it asks.
    expect((await sharedWithMe(MEMBER)).ok).toBe(true);
    const plain = await sharedWithMe(MEMBER);
    expect(plain.ok && 'accountAvatarUrlPrefix' in plain.result).toBe(false);
    const withIdentity = await call(
      MEMBER,
      'core.liveShare.sharedWithMe.list',
      { features: ['identity'] },
      LiveShareSharedWithMeResultSchema,
    );
    expect(withIdentity.ok && withIdentity.result.accountAvatarUrlPrefix).toBe(
      'https://storage.example.test/assets/canopy/avatars/user/',
    );
  });

  it('records activity only from a share’s owner, at most every 10 seconds, and tells only a viewer’s read that asks which shares are new or active (CAN-10740)', async () => {
    const shareId = await share();
    const member = await add(shareId, 'member@example.com');
    const grantId = member.ok ? member.result.viewerId : '';
    const touch = (userId: number) =>
      call(
        userId,
        'core.liveShare.share.touch',
        { shareId },
        LiveShareTouchResultSchema,
      );
    const news = async () => {
      const listed = await call(
        MEMBER,
        'core.liveShare.sharedWithMe.list',
        { features: ['activity', 'later-feature'] },
        LiveShareSharedWithMeResultSchema,
      );
      if (!listed.ok) throw new Error(listed.error.message);
      // In the web's own time, to compare activity with.
      expect(listed.result.readAt).toBe(new Date(mockDb.now).toISOString());
      return listed.result.shares.map(({ activityAt, opened }) => ({
        activityAt,
        opened,
      }));
    };

    // A new invite: never opened, nothing happened yet.
    expect(await news()).toEqual([{ activityAt: null, opened: false }]);

    // Only the owner reports activity; a viewer or anyone else reads
    // not_found, and nothing is recorded.
    for (const userId of [MEMBER, OUTSIDER])
      expect(await touch(userId)).toMatchObject({
        ok: false,
        error: { kind: 'not_found' },
      });
    expect(await news()).toEqual([{ activityAt: null, opened: false }]);

    expect(await touch(OWNER)).toEqual({ ok: true, result: { touched: true } });
    const first = new Date(mockDb.now).toISOString();
    expect(await news()).toEqual([{ activityAt: first, opened: false }]);

    // A burst writes once: the next report within 10 seconds is dropped.
    mockDb.now += 5_000;
    expect(await touch(OWNER)).toEqual({
      ok: true,
      result: { touched: false },
    });
    expect(await news()).toEqual([{ activityAt: first, opened: false }]);
    mockDb.now += 5_000;
    expect(await touch(OWNER)).toEqual({ ok: true, result: { touched: true } });
    const second = new Date(mockDb.now).toISOString();

    // Opening the share makes it no longer a new invite.
    expect(
      (
        await call(
          MEMBER,
          'core.liveShare.sharedWithMe.open',
          { grantId },
          LiveShareSharedWithMeOpenResultSchema,
        )
      ).ok,
    ).toBe(true);
    expect(await news()).toEqual([{ activityAt: second, opened: true }]);

    // A desktop on an earlier version never asks, and its strict schema
    // reads the list as before.
    const earlier = await sharedWithMe(MEMBER);
    expect(
      earlier.ok &&
        !('readAt' in earlier.result) &&
        earlier.result.shares.every(
          (row) => !('activityAt' in row) && !('opened' in row),
        ),
    ).toBe(true);

    // The owner's flag gates the report, as it gates creating shares.
    mockDb.flags.set(externalIdOf(OWNER), false);
    mockDb.now += 60_000;
    expect(await touch(OWNER)).toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
    expect(await news()).toEqual([{ activityAt: second, opened: true }]);
  });

  it('mints a live-share token only for the caller’s own standing grant, and lists each removed grant for the relay', async () => {
    const shareId = await share();
    const viewer = await add(shareId, 'outsider@example.com');
    const pending = await add(shareId, 'nobody@example.com');
    const grantId = viewer.ok ? viewer.result.viewerId : '';
    // Someone else's grant, a pending invite, and a browser-kind request.
    expect((await mint(MEMBER, grantId)).body.code).toBe(
      'live_share_unavailable',
    );
    expect(
      (await mint(OUTSIDER, pending.ok ? pending.result.viewerId : '')).body
        .code,
    ).toBe('live_share_unavailable');
    expect((await mint(OUTSIDER, grantId, 'browser')).status).toBe(400);
    // An inactive owner's shares stand no more.
    const owner = rows('user').find((row) => row.id === OWNER);
    if (owner) owner.status = 'INACTIVE';
    expect((await mint(OUTSIDER, grantId)).status).toBe(403);
    if (owner) owner.status = 'ACTIVE';
    expect((await mint(OUTSIDER, grantId)).status).toBe(200);

    // Ending the share revokes every grant on it.
    const deleted = await call(
      OWNER,
      'core.liveShare.share.delete',
      { shareId },
      LiveShareDeleteResultSchema,
    );
    expect(deleted).toEqual({ ok: true, result: { deleted: true } });
    expect((await mint(OUTSIDER, grantId)).status).toBe(403);
    const pulled = await pullGrantRevocations(
      new Request(
        'https://web.example.test/api/internal/device-relay/live-share-revocations?after=0',
        { headers: { authorization: `Bearer ${'r'.repeat(40)}` } },
      ),
    );
    expect(pulled.status).toBe(200);
    expect(
      DeviceRelayLiveShareRevocationsResponseSchema.parse(await pulled.json()),
    ).toEqual({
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
    // An invite to an account reaches its desktops at once.
    await add(shareId, 'outsider@example.com');
    expect(signalsTo(OUTSIDER)).toEqual([
      {
        userId: OUTSIDER,
        type: 'sharedcontainer.detail',
        payload: { containerId: shareId, revision: expect.any(Number) },
      },
    ]);
    // An address with no account has no desktop to tell.
    await add(shareId, 'nobody@example.com');
    const member = await add(shareId, 'member@example.com');
    expect(mockDb.signals).toHaveLength(2);

    // Removing a person tells only them.
    await call(
      OWNER,
      'core.liveShare.viewer.remove',
      { shareId, viewerId: member.ok ? member.result.viewerId : '' },
      LiveShareViewerRemoveResultSchema,
    );
    expect(signalsTo(MEMBER)).toHaveLength(2);
    expect(signalsTo(OUTSIDER)).toHaveLength(1);

    // Ending the share, as archiving or deleting its entry does, tells
    // everyone still on it.
    await call(
      OWNER,
      'core.liveShare.share.delete',
      { shareId },
      LiveShareDeleteResultSchema,
    );
    expect(signalsTo(OUTSIDER)).toHaveLength(2);
    expect(signalsTo(OWNER)).toEqual([]);
    const listed = await sharedWithMe(OUTSIDER);
    expect(listed.ok && listed.result.shares).toEqual([]);
  });

  it('lets a viewer remove a share from their own list only, leaving the owner’s grant, and the owner adding them again brings it back (CAN-10738)', async () => {
    const shareId = await share();
    const viewer = await add(shareId, 'outsider@example.com');
    const grantId = viewer.ok ? viewer.result.viewerId : '';
    const dismiss = (userId: number, id = grantId) =>
      call(
        userId,
        'core.liveShare.sharedWithMe.dismiss',
        { grantId: id },
        LiveShareSharedWithMeDismissResultSchema,
      );
    // Nobody else's grant, not even the owner's own share's.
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
    // Their other desktops drop it too.
    expect(mockDb.signals.map((signal) => signal.userId)).toEqual([OUTSIDER]);
    const listed = await sharedWithMe(OUTSIDER);
    expect(listed.ok && listed.result.shares).toEqual([]);
    // The owner's grant and view are unchanged, and tell them nothing.
    const people = await call(
      OWNER,
      'core.liveShare.viewer.list',
      { shareId },
      LiveShareViewerListResultSchema,
    );
    expect(
      people.ok && people.result.viewers.map((person) => person.viewerId),
    ).toEqual([grantId]);
    expect((await mint(OUTSIDER, grantId)).status).toBe(200);

    // The owner adds them again: same answer, and the share is back.
    expect(await add(shareId, 'outsider@example.com')).toEqual(viewer);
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
