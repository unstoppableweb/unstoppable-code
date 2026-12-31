import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';
import { ORG_TRANSCRIPTS_GRANT } from '@canopy/protocol/canopy-core';
import { encryptSecret } from '@/lib/crypto/envelope-encryption';
import { bootstrapOrganizationTabs } from '@/lib/settings-nav/bootstrap-organization-tabs';
import { buildOrganizationSettingsNavModel } from '@/lib/settings-nav/load-organization-settings-nav-model';
import { transcriptExportObjectKey } from '@/lib/telemetry/transcript-export-storage';
import { webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import { webCoreGrants } from '@/lib/web-core/manifest';
import { WEB_CORE_ORGANIZATION_TRANSCRIPT_OPERATIONS } from '@/lib/web-core/organization-transcripts';
import { Prisma } from '../../../../generated/client';
import { runTranscriptExportWorker } from '../../../worker/transcript-export-worker';
import {
  startTranscriptLinkAccess,
  withFeedTranscriptLinks,
} from '../entry-points';
import {
  createExportDataKey,
  ExportSegmentDecryptor,
  ExportSegmentEncryptor,
  unwrapExportDataKey,
} from '../export-crypto';
import * as routes from '../routes';

const uuid = (n: number): string =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ORG = uuid(900);
const OWNER = uuid(901);
const HOUR = 3_600_000;

type Role = 'OWNER' | 'ADMIN' | 'MEMBER';
type Row = Record<string, unknown>;
interface Operators {
  readonly in?: readonly unknown[];
  readonly not?: unknown;
  readonly lte?: unknown;
  readonly gt?: unknown;
  readonly gte?: unknown;
  readonly startsWith?: string;
}
interface Owner {
  readonly type: 'ORGANIZATION' | 'TEAM';
  readonly organizationId: number;
}
const OURS: Owner = { type: 'ORGANIZATION', organizationId: 3 };

interface State {
  role: Role | null;
  personal: boolean;
  flagOn: boolean;
  apiKeySource: string | null;
  events: Row[];
  recordFails: boolean;
  exports: Row[];
  createFails: Error | null;
  estimate: { session_count: number; body_bytes: bigint };
  sessions: { owner: Owner; row: Row }[];
  turns: Row[];
  archive: Map<string, { externalId: string; encryptedBody: string }[]>;
  onArchiveRead: () => void;
  objects: Map<string, { bytes: Buffer; updatedAt: Date }>;
  replies: Map<string, unknown>;
  emails: string[];
}
const freshState = (): State => ({
  role: 'OWNER',
  personal: false,
  flagOn: true,
  apiKeySource: null,
  events: [],
  recordFails: false,
  exports: [],
  createFails: null,
  estimate: { session_count: 3, body_bytes: BigInt(1000) },
  sessions: [],
  turns: [],
  archive: new Map(),
  onArchiveRead: (): void => undefined,
  objects: new Map(),
  replies: new Map(),
  emails: [],
});
let state = freshState();

const RELATIONS = ['organization', 'ownerOrganizationTeam'];

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([field, want]) => {
    if (Array.isArray(want))
      return field === 'OR'
        ? want.some((part) => matches(row, part))
        : want.every((part) => matches(row, part));
    const value = row[field];
    if (typeof want !== 'object' || want === null) return value === want;
    if (field === 'NOT') return !matches(row, { ...want });
    if (want instanceof Date) return Number(value) === Number(want);
    if (RELATIONS.includes(field))
      return typeof value === 'object' && value !== null
        ? matches({ ...value }, { ...want })
        : false;
    const test: Operators = want;
    if (test.in !== undefined) return test.in.includes(value);
    if (test.startsWith !== undefined)
      return String(value).startsWith(test.startsWith);
    if (test.lte !== undefined) return Number(value) <= Number(test.lte);
    if (test.gt !== undefined) return Number(value) > Number(test.gt);
    if (test.gte !== undefined) return Number(value) >= Number(test.gte);
    return value !== test.not;
  });
}

function sessionsAskedFor(text: readonly string[], values: unknown[]): Row[] {
  const query = Prisma.sql(text, ...values);
  const after = (condition: string): unknown[] =>
    query.values.filter((_, n) => query.strings[n]?.endsWith(condition));
  const limits = {
    ORGANIZATION: after('owner_organization_id = '),
    TEAM: after('ot.organization_id = '),
  };
  const worktrees = query.values.filter((_, n) =>
    query.strings[n + 1]?.startsWith('::int'),
  );
  return state.sessions
    .filter(({ owner }) =>
      limits[owner.type].every((limit) => limit === owner.organizationId),
    )
    .map(({ row }) => row)
    .filter(
      (row) => worktrees.length === 0 || worktrees.includes(row.worktree_id),
    );
}

const linkedFeed = (items: object[]): Promise<unknown> =>
  Reflect.apply(withFeedTranscriptLinks, undefined, [
    startTranscriptLinkAccess(7, ORG),
    items,
  ]);

function addExport(overrides: Row = {}): Row {
  const id = state.exports.length + 1;
  const row = {
    id,
    externalId: uuid(id),
    organizationId: 3,
    organization: { externalId: ORG, deletedAt: null },
    requestedByUserId: 7,
    requestedBy: null,
    status: 'QUEUED',
    createdAt: new Date(),
    notBefore: new Date(0),
    asOf: new Date(),
    attempts: 0,
    lockedBy: null,
    lastError: null,
    filtersJson: { version: 1, ...FILTERS },
    sessionCount: null,
    sizeBytes: null,
    readyAt: null,
    expiresAt: null,
    failureReason: null,
    objectKey: null,
    wrappedDataKey: null,
    keyVersion: null,
    ...overrides,
  };
  state.exports.push(row);
  return row;
}

function claimExport(runId: unknown): Row[] {
  const row = state.exports.find(
    ({ status, notBefore }) =>
      status === 'QUEUED' &&
      notBefore instanceof Date &&
      +notBefore <= Date.now(),
  );
  if (row === undefined) return [];
  Object.assign(row, {
    status: 'RUNNING',
    lockedBy: runId,
    attempts: Number(row.attempts) + 1,
  });
  return [
    {
      id: row.id,
      external_id: row.externalId,
      organization_id: row.organizationId,
      requested_by_user_id: row.requestedByUserId,
      filters_json: row.filtersJson,
      as_of: row.asOf,
      attempts: row.attempts,
      last_error: row.lastError,
    },
  ];
}

jest.mock('server-only', () => ({}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/feature-flags/organization-transcripts', () => ({
  isOrganizationTranscriptBrowserEnabled: async () => state.flagOn,
}));
jest.mock('@/lib/teams/team-service', () => {
  const { TeamServiceError } = jest.requireActual<
    typeof import('@canopy/protocol/settings/organization-permissions')
  >('@canopy/protocol/settings/organization-permissions');
  return {
    TeamServiceError,
    requireMembership: async (_userId: number, organization: string) => {
      if (state.role === null || organization !== ORG)
        throw new TeamServiceError(404, 'Organization not found');
      return {
        orgId: 3,
        orgExternalId: ORG,
        orgName: 'Acme Labs',
        role: state.role,
        isPersonal: state.personal,
        personalOwnerUserId: state.personal ? 7 : null,
      };
    },
  };
});
jest.mock('@/lib/telemetry/transcript-archive-storage', () => ({
  readTranscriptArchiveObject: async (key: string) => {
    state.onArchiveRead();
    return state.archive.get(key) ?? [];
  },
}));
jest.mock('@/lib/telemetry/transcript-export-storage', () => ({
  ...jest.requireActual<
    typeof import('@/lib/telemetry/transcript-export-storage')
  >('@/lib/telemetry/transcript-export-storage'),
  createTranscriptExportWriteStream: async (key: string) => {
    const object = { bytes: Buffer.alloc(0), updatedAt: new Date() };
    state.objects.set(key, object);
    return new Writable({
      write(chunk: Buffer, _encoding, done) {
        object.bytes = Buffer.concat([object.bytes, chunk]);
        done();
      },
    });
  },
  createTranscriptExportReadStream: async (key: string) =>
    Readable.from([state.objects.get(key)?.bytes ?? Buffer.alloc(0)]),
  deleteTranscriptExportObject: async (key: string) => {
    state.objects.delete(key);
  },
  listTranscriptExportObjects: async () =>
    [...state.objects].map(([objectKey, { updatedAt }]) => ({
      objectKey,
      updatedAt,
    })),
}));
jest.mock('@/lib/web-core/idempotency', () => ({
  withTransactionalIdempotency: async (
    session: { principalId: string },
    operation: { name: string },
    key: string,
    _params: unknown,
    run: (tx: unknown) => Promise<unknown>,
  ) => {
    const id = [session.principalId, operation.name, key].join('|');
    const { prisma } =
      jest.requireMock<typeof import('@/lib/prisma')>('@/lib/prisma');
    if (!state.replies.has(id)) state.replies.set(id, await run(prisma));
    return state.replies.get(id);
  },
}));
jest.mock('@/lib/session-user', () => ({
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
  getCurrentSessionUser: async () => ({
    ok: true,
    user: { id: 7, externalId: OWNER, isAnonymous: false },
  }),
}));
jest.mock('@/lib/canopy-api-auth', () => ({
  getCurrentCanopyApiUser: async () => ({
    ok: true,
    user: {
      id: 7,
      externalId: OWNER,
      isAnonymous: false,
      apiKeySource: state.apiKeySource,
    },
  }),
}));
jest.mock('@/lib/prisma', () => {
  const find = ({ where }: { where: Row }): Row[] =>
    state.exports.filter((row) => matches(row, where));
  return {
    prisma: {
      transcriptTurn: {
        findFirst: async ({ where }: { where: Row }) =>
          state.turns.find((turn) => matches(turn, where)) ?? null,
        findMany: async ({ where, take }: { where: Row; take: number }) =>
          state.turns.filter((turn) => matches(turn, where)).slice(0, take),
      },
      organizationTranscriptAccessEvent: {
        findFirst: async ({ where }: { where: Row }) =>
          state.events.find((event) => matches(event, where)) ?? null,
        create: async ({ data }: { data: Row }) => {
          if (state.recordFails) throw new Error('write failed');
          state.events.push({
            externalId: uuid(700 + state.events.length),
            createdAt: new Date(),
            ...data,
          });
        },
        findMany: async ({ where }: { where: Row }) =>
          state.events
            .filter((event) => matches(event, where))
            .map((event) => ({ actor: null, subject: null, ...event })),
      },
      organizationTranscriptExport: {
        findMany: async (query: { where: Row }) => find(query),
        findFirst: async (query: { where: Row }) => find(query)[0] ?? null,
        count: async (query: { where: Row }) => find(query).length,
        create: async ({ data }: { data: Row }) => {
          if (state.createFails !== null) throw state.createFails;
          return addExport(data);
        },
        update: async ({ data, ...query }: { where: Row; data: Row }) =>
          Object.assign(find(query)[0] ?? {}, data),
        updateMany: async ({ data, ...query }: { where: Row; data: Row }) => {
          const rows = find(query);
          for (const row of rows)
            Object.assign(row, data, {
              attempts:
                Number(row.attempts) - (data.attempts === undefined ? 0 : 1),
            });
          return { count: rows.length };
        },
      },
      organization: {
        findUnique: async ({ where }: { where: Row }) =>
          where.id === 3
            ? { externalId: ORG, name: 'Acme Labs', deletedAt: null }
            : null,
      },
      user: { findUnique: async () => null },
      $executeRaw: async () => 1,
      $queryRaw: async (sql: readonly string[], ...values: unknown[]) => {
        const text = sql.join('?');
        if (text.includes("'StaleLease'")) return [];
        if (text.includes("status = 'RUNNING'")) return claimExport(values[0]);
        if (text.includes('AS session_count')) return [state.estimate];
        return sessionsAskedFor(sql, values);
      },
    },
  };
});

const FILTERS = {
  from: '2026-10-25T00:00:00.000Z',
  to: '2026-11-24T00:00:00.000Z',
  includePlans: false,
  includeSummaries: false,
};
const EXPORT = uuid(1);
const RANGE = `from=${FILTERS.from}&to=${FILTERS.to}`;

function call(
  path: string,
  handle: (request: Request) => Promise<Response>,
  init: RequestInit = {},
): Promise<Response> {
  return handle(new Request(`https://canopy.test/${path}`, init));
}
const post = (body: unknown, headers = {}): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});
const viewSession = (id: string, query = '', headers = {}) =>
  call(
    `session${query}`,
    (r) => routes.handleOrgTranscriptSession(r, ORG, id),
    {
      headers,
    },
  );
const downloadSession = (id: string, headers = {}) =>
  call(
    'session/download?format=md',
    (r) => routes.handleOrgTranscriptSessionDownload(r, ORG, id),
    { headers },
  );
const downloadExport = (id = EXPORT, headers = {}) =>
  call(
    'download',
    (r) => routes.handleOrgTranscriptExportDownload(r, ORG, id),
    {
      headers,
    },
  );
const requestExport = (idempotencyKey: string, headers = {}) =>
  call(
    'exports',
    (r) => routes.handleOrgTranscriptExports(r, ORG),
    post({ ...FILTERS, idempotencyKey }, headers),
  );
const deleteExport = (id = EXPORT, headers = {}) =>
  call(
    'delete',
    (r) => routes.handleOrgTranscriptExportDelete(r, ORG, id),
    post({ idempotencyKey: `delete-${id}` }, headers),
  );
const estimate = () =>
  call(`estimate?${RANGE}`, (r) =>
    routes.handleOrgTranscriptExportEstimate(r, ORG),
  );
const eventTypes = (): unknown[] =>
  state.events.map((event) => event.eventType);

const work = (stop = new AbortController().signal, env = {}) =>
  runTranscriptExportWorker({ ...process.env, ...env }, Date.now, {
    orphanSweep: true,
    stop,
    dependencies: {
      sendEmail: async ({ kind }) => {
        state.emails.push(kind);
        return 'sent';
      },
    },
  });

function addSession(turnCount: number, archived = false, owner = OURS): string {
  const session = state.sessions.length + 1;
  const ids = Array.from({ length: turnCount }, (_, n) => session * 1000 + n);
  for (const id of ids) {
    const externalId = uuid(id);
    const { envelope, keyVersion } = encryptSecret(
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: `said in turn ${id}` }],
        },
        timestamp: '2026-11-20T09:00:00Z',
      }),
      externalId,
    );
    const key = `transcripts/${session}-${Math.floor((id % 1000) / 16)}.ndjson`;
    if (archived)
      state.archive.set(key, [
        ...(state.archive.get(key) ?? []),
        { externalId, encryptedBody: envelope },
      ]);
    state.turns.push({
      id,
      externalId,
      clientTurnId: `turn-${id}`,
      worktreeId: session,
      clientChatId: `chat-${session}`,
      encryptedBody: archived ? null : envelope,
      bodyArchiveKey: archived ? key : null,
      keyVersion,
      provider: 'CLAUDE',
      status: 'SUCCESS',
      model: 'claude-opus',
      startedAt: new Date(Date.parse('2026-11-20T09:00:00Z') + id),
      completedAt: new Date(Date.parse('2026-11-20T10:00:00Z') + id),
      bodyPlaintextBytes: 10,
      ownerType: owner.type,
      ownerUserId: null,
      ...(owner.type === 'TEAM'
        ? {
            ownerOrganizationId: null,
            ownerOrganizationTeamId: 5,
            ownerOrganizationTeam: { organizationId: owner.organizationId },
          }
        : {
            ownerOrganizationId: owner.organizationId,
            ownerOrganizationTeamId: null,
          }),
    });
  }
  const row = {
    worktree_id: session,
    worktree_external_id: uuid(800 + session),
    client_chat_id: `chat-${session}`,
    canonical_id: session * 1000,
    session_id: uuid(session * 1000),
    first_at: new Date('2026-11-20T09:00:00Z'),
    last_at: new Date('2026-11-20T10:00:00Z'),
    turn_count: turnCount,
    total_cost: null,
    body_bytes: BigInt(archived ? 32 * 1024 ** 2 : 100),
    member_user_id: 8,
    member_external_id: uuid(902),
    member_name: 'Priya Shah',
    member_present: false,
    branch_name: `feature-${session}`,
    project_id: uuid(903),
    project_name: 'Web',
    latest_model: 'claude-opus',
    latest_status: 'SUCCESS',
  };
  state.sessions.push({ owner, row });
  return uuid(session * 1000);
}

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function unzip(zip: Buffer): Promise<Map<string, string>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(zip, { lazyEntries: true }, (error, file) => {
      if (error !== null) return reject(error);
      const entries = new Map<string, string>();
      file.on('entry', (entry: yauzl.Entry) =>
        file.openReadStream(entry, (failed, stream) => {
          if (failed !== null) return reject(failed);
          collect(stream).then((body) => {
            entries.set(entry.fileName, body.toString('utf8'));
            file.readEntry();
          }, reject);
        }),
      );
      file.on('end', () => resolve(entries));
      file.readEntry();
    });
  });
}

const originalTmp = process.env.TMPDIR;
let spool = '';
beforeEach(() => {
  state = freshState();
  spool = mkdtempSync(join(tmpdir(), 'org-transcripts-'));
  Object.assign(process.env, {
    TMPDIR: spool,
    SECRET_ENCRYPTION_KEY_V1: Buffer.alloc(32, 1).toString('base64'),
    SECRET_ENCRYPTION_ACTIVE_VERSION: '1',
    GCS_TRANSCRIPT_ARCHIVE_BUCKET: 'bucket',
  });
});
afterEach(() => {
  rmSync(spool, { recursive: true, force: true });
  if (originalTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = originalTmp;
});

describe("who may read an organization's transcripts", () => {
  const requests: Record<string, (headers?: object) => Promise<Response>> = {
    'list sessions': () =>
      call(`sessions?${RANGE}`, (r) =>
        routes.handleOrgTranscriptSessions(r, ORG),
      ),
    'list exports': () =>
      call('exports', (r) => routes.handleOrgTranscriptExports(r, ORG)),
    'list access': () =>
      call('access', (r) => routes.handleOrgTranscriptAccessEvents(r, ORG)),
    estimate,
    'view a session': (headers) => viewSession(uuid(1000), '', headers),
    'download a session': (headers) => downloadSession(uuid(1000), headers),
    'download an export': (headers) => downloadExport(EXPORT, headers),
    'request an export': (headers) => requestExport('key', headers),
    'delete an export': (headers) => deleteExport(EXPORT, headers),
  };

  it.each<[string, Partial<typeof state>, number]>([
    ['an admin', { role: 'ADMIN' }, 403],
    ['a member', { role: 'MEMBER' }, 403],
    ['a personal organization', { personal: true }, 404],
    ['someone outside the organization', { role: null }, 404],
    ['an owner without the feature', { flagOn: false }, 404],
  ])('refuses %s everywhere', async (_who, change, status) => {
    addSession(1);
    addExport({ status: 'READY' });
    Object.assign(state, change);
    for (const [name, send] of Object.entries(requests))
      expect([name, (await send()).status]).toEqual([name, status]);
    expect(state.events).toEqual([]);
    expect(state.exports).toMatchObject([{ status: 'READY' }]);
  });

  it("refuses other sites, and API keys other than the desktop app's", async () => {
    const session = addSession(1);
    addExport({ status: 'READY' });
    for (const name of Object.keys(requests).slice(4))
      expect([
        name,
        (await requests[name]?.({ 'sec-fetch-site': 'cross-site' }))?.status,
      ]).toEqual([name, 403]);
    for (const change of [requestExport, deleteExport])
      expect(
        (await change(EXPORT, { origin: 'https://evil.test' })).status,
      ).toBe(403);
    const key = { authorization: 'Bearer key' };
    state.apiKeySource = 'API';
    expect((await downloadSession(session, key)).status).toBe(403);
    expect((await downloadExport(EXPORT, key)).status).toBe(403);
    expect(state.events).toEqual([]);
    state.apiKeySource = 'OAUTH_DESKTOP';
    expect((await downloadSession(session, key)).status).toBe(200);
  });

  it('shows an organization only its own access log', async () => {
    await viewSession(addSession(1));
    const [viewed] = state.events;
    state.events.push({ ...viewed, organizationId: 4, externalId: uuid(799) });
    const log = await (await requests['list access']?.())?.json();
    expect(log.events).toMatchObject([
      { id: viewed?.externalId, type: 'session_viewed' },
    ]);
    expect(log.events).toHaveLength(1);
  });

  it('never grants transcripts to an agent session', () => {
    const granted = (auth: Parameters<typeof webCoreGrants>[1]): boolean =>
      webCoreGrants(`user:${OWNER}`, auth).has(ORG_TRANSCRIPTS_GRANT);
    expect([
      granted({ kind: 'browser', sessionId: 1 }),
      granted({ kind: 'agent-chat', chatId: 'chat-1' }),
    ]).toEqual([true, false]);
  });

  it('links feed sessions to their transcript for owners only', async () => {
    const id = addSession(1);
    const items = [
      { type: 'agent_session', worktreeId: uuid(801), clientChatId: 'chat-1' },
      { type: 'member_joined' },
    ];
    const links = () => linkedFeed(items);
    expect(await links()).toEqual([
      { ...items[0], transcriptSessionId: id },
      items[1],
    ]);
    state.role = 'ADMIN';
    expect(await links()).toEqual(items);
  });

  it('tells desktops about Transcripts in its own field, never as a tab shipped versions reject', () => {
    const tabsFor = (viewerRole: Role, orgLapsed = false) =>
      bootstrapOrganizationTabs(
        Reflect.apply(buildOrganizationSettingsNavModel, undefined, [
          {
            detail: {
              id: ORG,
              name: 'Acme Labs',
              viewerRole,
              logoUrl: null,
              isPersonal: false,
              canViewUsageStats: true,
              githubConnection: { connected: false },
            },
            billingEnabled: true,
            memoryEnabled: true,
            digestsEnabled: true,
            projectsEnabled: true,
            transcriptsEnabled: true,
            billingNeedsAttention: false,
            freeAccess: true,
            orgLapsed,
            orgTrialEndedAt: null,
            orgLapseReason: null,
            requiredPlanName: null,
          },
        ]),
      );
    const known =
      /^(feed|statistics|digests|members|groups|projects|memory|settings)$/;
    for (const tabs of [tabsFor('OWNER'), tabsFor('OWNER', true)]) {
      expect(tabs.transcriptsEnabled).toBe(true);
      for (const tab of [...tabs.visibleTabs, ...tabs.disabledTabs])
        expect(tab).toMatch(known);
    }
    expect(tabsFor('ADMIN').transcriptsEnabled).toBe(false);
    expect(tabsFor('MEMBER').transcriptsEnabled).toBe(false);
  });
});

describe('reading a session', () => {
  it.each(['ORGANIZATION', 'TEAM'] as const)(
    "never reads another organization's session, even in a chat both have used (owned by its %s)",
    async (type) => {
      const own = addSession(1);
      const theirs = { type, organizationId: 4 };
      const apart = addSession(1, false, theirs);
      const inOurChat = addSession(1, false, theirs);
      Object.assign(state.turns[2] ?? {}, {
        worktreeId: 1,
        clientChatId: 'chat-1',
      });
      for (const id of [apart, inOurChat])
        for (const response of [
          await viewSession(id),
          await downloadSession(id),
        ]) {
          expect(response.status).toBe(404);
          expect(await response.text()).not.toContain('said in');
        }
      expect(state.events).toEqual([]);

      const list = await call(`sessions?${RANGE}`, (r) =>
        routes.handleOrgTranscriptSessions(r, ORG),
      );
      expect(await list.json()).toMatchObject({ sessions: [{ id: own }] });
      const feed = [1, 2, 3].map((n) => ({
        type: 'agent_session',
        worktreeId: uuid(800 + n),
        clientChatId: `chat-${n}`,
      }));
      expect(await linkedFeed(feed)).toEqual([
        { ...feed[0], transcriptSessionId: own },
        ...feed.slice(1),
      ]);
      expect(await (await viewSession(own)).json()).toMatchObject({
        turns: [{ id: own }],
      });
      const file = await (await downloadSession(own)).text();
      expect(file.match(/said in turn \d+/g)).toEqual(['said in turn 1000']);
    },
  );

  it('shows every turn a page at a time and records one view, even for a cursor nobody was given', async () => {
    const id = addSession(26);
    Object.assign(state.turns[1] ?? {}, {
      encryptedBody: null,
      bodyArchiveKey: 'transcripts/gone.ndjson',
    });
    const first = await (await viewSession(id)).json();
    expect(first.session).toMatchObject({
      id,
      member: { name: 'Priya Shah', formerMember: true },
    });
    expect(first.turns).toHaveLength(25);
    expect(first.turns[0].messages[0].content).toBe('said in turn 1000');
    expect(first.turns[0].unavailable).toBeUndefined();
    expect(first.turns[1].unavailable).toBe('missing');
    const view = {
      organizationId: 3,
      actorUserId: 7,
      subjectUserId: 8,
      eventType: 'SESSION_VIEWED',
      sessionRef: id,
      sessionBranchName: 'feature-1',
    };
    expect(state.events).toMatchObject([view]);

    const next = `?turnsCursor=${first.nextTurnsCursor}`;
    const last = await (await viewSession(id, next)).json();
    expect(last).toMatchObject({
      turns: [{ id: uuid(1025) }],
      nextTurnsCursor: null,
    });
    expect(state.events).toHaveLength(1);
    state.events = [];
    await viewSession(id, next);
    expect(state.events).toMatchObject([view]);
  });

  it('downloads the whole session as a private attachment', async () => {
    const response = await downloadSession(addSession(26));
    expect(Object.fromEntries(response.headers)).toMatchObject({
      'content-disposition': expect.stringMatching(/^attachment; .*\.md"$/),
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    });
    const body = await response.text();
    for (const { id } of state.turns) expect(body).toContain(`turn ${id}`);
    expect(state.events).toMatchObject([
      { eventType: 'SESSION_DOWNLOADED', subjectUserId: 8, format: 'md' },
    ]);
  });

  it('gives nothing away when the access cannot be recorded or the archive cannot be read', async () => {
    const id = addSession(1);
    state.recordFails = true;
    for (const response of [await viewSession(id), await downloadSession(id)]) {
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain('said in');
    }
    state = freshState();
    addSession(1, true);
    state.onArchiveRead = () => {
      throw new Error('archive unavailable');
    };
    expect((await viewSession(id)).status).toBe(503);
    expect(state.events).toEqual([]);
  });
});

describe('requesting an export', () => {
  it('starts one export when a request is repeated, from the app or an older client', async () => {
    const create =
      WEB_CORE_ORGANIZATION_TRANSCRIPT_OPERATIONS[
        'core.organizationTranscripts.exports.create'
      ];
    const viaCore = () =>
      create.handle({
        session: {
          ...webCoreTestSession(7),
          principalId: `user:${OWNER}`,
        },
        params: {
          organizationId: ORG,
          ...FILTERS,
          _meta: { idempotencyKey: 'core' },
        },
      });
    const viaRoute = async (): Promise<unknown> => {
      const response = await requestExport('route');
      expect(response.status).toBe(201);
      return response.json();
    };
    for (const send of [viaCore, viaRoute]) {
      state = freshState();
      const first = await send();
      expect(first).toMatchObject({ id: EXPORT, status: 'preparing' });
      expect(await send()).toEqual(first);
      expect(state.exports).toHaveLength(1);
      expect(state.events).toMatchObject([
        { eventType: 'EXPORT_REQUESTED', sessionCount: 3 },
      ]);
    }
  });

  it('refuses a second active export, a sixth in a day and one that is too large', async () => {
    const refusal = async (key: string): Promise<unknown[]> => {
      const response = await requestExport(key);
      const { code } = await response.json();
      return [
        response.status,
        code.replace('core.organizationTranscripts.exports.', ''),
      ];
    };
    const yesterday = new Date(Date.now() - 25 * HOUR);
    const running = addExport({ status: 'RUNNING', createdAt: yesterday });
    expect(await refusal('active')).toEqual([409, 'activeExportExists']);
    running.status = 'FAILED';
    state.createFails = new Prisma.PrismaClientKnownRequestError('one active', {
      code: 'P2002',
      clientVersion: 'test',
    });
    expect(await refusal('race')).toEqual([409, 'activeExportExists']);
    state.createFails = null;

    state.estimate = { session_count: 20_001, body_bytes: BigInt(1) };
    expect(await refusal('sessions')).toEqual([422, 'tooLarge']);
    state.estimate = { session_count: 1, body_bytes: BigInt(25 * 1024 ** 3) };
    expect(await refusal('bytes')).toEqual([422, 'tooLarge']);
    state.estimate = { session_count: 1_044, body_bytes: BigInt(937_000_000) };
    expect(await (await estimate()).json()).toEqual({
      sessionCount: 1_044,
      approximateBytes: 46_850_000,
      tooLarge: false,
      sessionLimit: 20_000,
    });

    for (let n = 0; n < 4; n += 1) addExport({ status: 'FAILED' });
    expect((await requestExport('fifth')).status).toBe(201);
    Object.assign(state.exports.at(-1) ?? {}, { status: 'FAILED' });
    expect(await refusal('sixth')).toEqual([429, 'rateLimited']);
    expect(eventTypes()).toEqual(['EXPORT_REQUESTED']);
  });
});

describe('an export', () => {
  it('holds every turn of every session, is encrypted at rest, and can be downloaded until deleted', async () => {
    addSession(2);
    addSession(40, true);
    addSession(1);
    const ours = [...state.turns];
    addSession(1, false, { type: 'ORGANIZATION', organizationId: 4 });
    await requestExport('key');
    expect((await downloadExport()).status).toBe(404);
    expect((await deleteExport()).status).toBe(409);
    expect((await work()).outcomes).toEqual(['ready']);
    expect(state.emails).toEqual(['ready']);
    expect(readdirSync(spool)).toEqual([]);

    const [object] = state.objects.values();
    expect(object?.bytes.includes('feature-1')).toBe(false);
    const response = await downloadExport();
    const zip = Buffer.from(await response.arrayBuffer());
    expect(Object.fromEntries(response.headers)).toMatchObject({
      'content-type': 'application/zip',
      'content-length': String(zip.length),
      'content-disposition': expect.stringMatching(
        /^attachment; filename="[^"/\\]+\.zip"$/,
      ),
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    });
    const entries = await unzip(zip);
    expect([...entries.values()].join()).not.toContain('said in turn 4000');
    for (const { worktreeId, id } of ours)
      for (const name of ['transcript.md', 'transcript.jsonl'])
        expect(
          [...entries]
            .filter(([path]) => path.endsWith(name))
            .filter(([, body]) => body.includes(`said in turn ${id}`))
            .map(([path]) => path.includes(`feature-${worktreeId}`)),
        ).toEqual([true]);
    expect(state.events.at(-1)).toMatchObject({
      organizationId: 3,
      actorUserId: 7,
      eventType: 'EXPORT_DOWNLOADED',
      exportId: 1,
    });

    state.recordFails = true;
    expect((await downloadExport()).status).toBe(500);
    state.recordFails = false;
    expect(await (await deleteExport()).json()).toMatchObject({
      status: 'deleted',
    });
    expect(state.exports[0]?.wrappedDataKey).toBeNull();
    expect((await downloadExport()).status).toBe(410);
    expect(eventTypes()).toEqual([
      'EXPORT_REQUESTED',
      'EXPORT_DOWNLOADED',
      'EXPORT_DELETED',
    ]);
  });

  it('is hidden from other organizations and gone once it expires', async () => {
    addExport({ status: 'READY', organizationId: 4 });
    expect((await downloadExport()).status).toBe(404);
    expect((await deleteExport()).status).toBe(404);
    const list = await call('exports', (r) =>
      routes.handleOrgTranscriptExports(r, ORG),
    );
    expect(await list.json()).toMatchObject({ exports: [] });
    const { dataKey: _dataKey, ...key } = createExportDataKey(uuid(2));
    const row = addExport({
      ...key,
      status: 'READY',
      objectKey: 'object',
      sizeBytes: BigInt(3),
      expiresAt: new Date(Date.now() - 1),
    });
    expect((await downloadExport(uuid(2))).status).toBe(410);
    row.status = 'EXPIRED';
    expect((await downloadExport(uuid(2))).status).toBe(410);
    expect(state.events).toEqual([]);
  });

  it('decrypts only whole, unaltered and with its own key', async () => {
    const key = createExportDataKey(EXPORT);
    const plaintext = Buffer.alloc(5 * 1024 ** 2, 'secret words ');
    const encryptor = new ExportSegmentEncryptor(key.dataKey, EXPORT);
    const [stored] = await Promise.all([
      collect(encryptor),
      pipeline(Readable.from([plaintext]), encryptor),
    ]);
    expect(stored.includes('secret words')).toBe(false);
    const open = (bytes: Buffer, id = EXPORT): Promise<Buffer> => {
      const reads = [0, 1, 4, 11, 1200, 70_000, 4_200_000, bytes.length];
      const { wrappedDataKey, keyVersion } = key;
      const decryptor = new ExportSegmentDecryptor(
        unwrapExportDataKey(EXPORT, wrappedDataKey, keyVersion),
        id,
      );
      return Promise.all([
        collect(decryptor),
        pipeline(
          Readable.from(
            reads.slice(1).map((end, n) => bytes.subarray(reads[n], end)),
          ),
          decryptor,
        ),
      ]).then(([opened]) => opened);
    };
    expect((await open(stored)).equals(plaintext)).toBe(true);
    const altered = Buffer.from(stored);
    altered[altered.length - 20] ^= 1;
    await expect(open(altered)).rejects.toThrow();
    const firstSegment = stored.subarray(0, 5 + 17 + 4 * 1024 ** 2 + 16);
    await expect(open(firstSegment)).rejects.toThrow('truncated');
    await expect(open(Buffer.concat([stored, stored]))).rejects.toThrow();
    await expect(open(stored, uuid(2))).rejects.toThrow();
    expect(() =>
      unwrapExportDataKey(uuid(2), key.wrappedDataKey, key.keyVersion),
    ).toThrow();
  });
});

describe('preparing exports in the background', () => {
  it('leaves an export alone once another worker holds it', async () => {
    addSession(1, true);
    const row = addExport();
    state.onArchiveRead = () => {
      row.lockedBy = 'another worker';
    };
    expect((await work()).outcomes).toEqual(['lease_lost']);
    expect(row).toMatchObject({
      status: 'RUNNING',
      lockedBy: 'another worker',
    });
    expect([state.objects.size, state.emails]).toEqual([0, []]);
  });

  it('puts an export back at once when told to stop, but counts a second stop as an attempt', async () => {
    addSession(1, true);
    const row = addExport();
    const interrupted = async (): Promise<unknown> => {
      const stop = new AbortController();
      state.onArchiveRead = () => stop.abort();
      return (await work(stop.signal)).outcomes;
    };
    expect(await interrupted()).toEqual(['released']);
    expect(state.objects.size).toBe(0);
    expect(row).toMatchObject({
      status: 'QUEUED',
      attempts: 0,
      lockedBy: null,
    });
    expect(row.notBefore).toEqual(new Date(0));
    expect(await interrupted()).toEqual(['requeued']);
    expect(row).toMatchObject({ status: 'QUEUED', attempts: 1 });
    expect(Number(row.notBefore)).toBeGreaterThan(Date.now());
    expect(state.objects.size).toBe(0);
  });

  it('retries unreadable transcripts later, then fails and says so, leaving no copies behind', async () => {
    addSession(2, true);
    const row = addExport();
    state.onArchiveRead = () => {
      throw new Error('archive unavailable');
    };
    for (const attempts of [1, 2]) {
      expect((await work()).outcomes).toEqual(['requeued']);
      expect(row).toMatchObject({ status: 'QUEUED', attempts });
      expect(Number(row.notBefore)).toBeGreaterThan(Date.now());
      row.notBefore = new Date(0);
    }
    expect((await work()).outcomes).toEqual(['failed']);
    expect(row).toMatchObject({
      status: 'FAILED',
      failureReason: 'unreadable',
    });
    expect(state.emails).toEqual(['failed']);
    expect([state.objects.size, readdirSync(spool)]).toEqual([0, []]);
  });

  it('still clears expired, deleted and abandoned files while exports are switched off', async () => {
    const file = (id: number, attempt: number, hours: number): string => {
      const key = transcriptExportObjectKey(ORG, uuid(id), attempt);
      const updatedAt = new Date(Date.now() - hours * HOUR);
      state.objects.set(key, { bytes: Buffer.from('zip'), updatedAt });
      return key;
    };
    const ready = (id: number, days: number, organization = {}): string => {
      const objectKey = file(id, 2, 3);
      addExport({
        status: 'READY',
        objectKey,
        wrappedDataKey: 'key',
        expiresAt: new Date(Date.now() + days * 24 * HOUR),
        organization: { externalId: ORG, deletedAt: null, ...organization },
      });
      return objectKey;
    };
    const kept = [ready(1, 1)];
    ready(2, -1);
    ready(3, 1, { deletedAt: new Date() });
    addExport({ status: 'RUNNING', attempts: 1 });
    addExport();
    kept.push(file(4, 1, 3), file(4, 2, 0.5));
    file(1, 1, 3);
    const result = await work(undefined, {
      CANOPY_ORG_TRANSCRIPT_EXPORT_DISABLED: 'true',
    });
    expect(result).toMatchObject({ error: null, disabled: true, outcomes: [] });
    expect([...state.objects.keys()].sort()).toEqual(kept.sort());
    expect(
      state.exports.map((row) => [row.status, row.wrappedDataKey]),
    ).toEqual([
      ['READY', 'key'],
      ['EXPIRED', null],
      ['DELETED', null],
      ['RUNNING', null],
      ['QUEUED', null],
    ]);
  });
});
