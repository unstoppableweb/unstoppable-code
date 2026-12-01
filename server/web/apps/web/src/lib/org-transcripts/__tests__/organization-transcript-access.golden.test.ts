/**
 * Organization transcript access (docs/organization-transcripts.md).
 *
 * Owners of a non-Personal organization with the release flag on can read
 * the transcripts members share with it; admins and members get 403, and a
 * Personal org, a non-member and a flag-off org get 404. Agent sessions never
 * hold the grant. A session view records its access event before any content
 * leaves the server, fails closed when that write fails, records nothing on a
 * paged read that follows a recorded view (and records one for a hand-built
 * cursor that doesn't), and shows a turn missing from its cold-storage archive as
 * unavailable without failing the session. Export objects are encrypted per
 * export, and a tampered, truncated or foreign stream never decrypts. The
 * export worker's disabled switch stops claiming but keeps sweeping, a run
 * that lost its lease can't mark an export Ready, a read that fails inside
 * the ZIP requeues the attempt instead of crashing the worker, and the
 * orphan sweep keeps
 * a Ready object while deleting a stale attempt of the same export. The
 * compat and download routes refuse the same way, refuse cross-site
 * downloads, answer 404 for another org's export and 410 for an expired one,
 * and stream a Ready export decrypted only after recording the download.
 * Export requests are rate limited, one active per org (also under a racing
 * insert), refused when too large, and a replayed key creates no second row
 * or event on either path. Feed cards link a session by its canonical ID for
 * owners only.
 */
import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { PassThrough, Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const ORG_ID = 3;
const ORG_EXTERNAL_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const OWNER_ID = 7;
const MEMBER_ID = 8;
const SESSION_ID = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
const SECOND_TURN_ID = '3c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f';
const EXPORT_ID = '4d5e6f7a-8b9c-4d0e-9f2a-3b4c5d6e7f8a';
const MEMBER_EXTERNAL_ID = '5e6f7a8b-9c0d-4e1f-8a3b-4c5d6e7f8a9b';
const PROJECT_ID = '6f7a8b9c-0d1e-4f2a-9b4c-5d6e7f8a9b0c';
const OTHER_EXPORT_ID = '7a8b9c0d-1e2f-4a3b-8c5d-6e7f8a9b0c1d';
const WORKTREE_EXTERNAL_ID = '8b9c0d1e-2f3a-4b4c-9d6e-7f8a9b0c1d2e';
const OWNER_EXTERNAL_ID = '9c0d1e2f-3a4b-4c5d-8e7f-8a9b0c1d2e3f';

type Role = 'OWNER' | 'ADMIN' | 'MEMBER';
type Args = { where?: Record<string, unknown> };
const state = {
  membership: null as null | { role: Role; personal: boolean },
  flagOn: true,
  accessWrites: [] as unknown[],
  accessWriteFails: false,
  priorView: null as null | { id: number },
  archive: new Map<string, { externalId: string; encryptedBody: string }[]>(),
  archiveError: null as null | Error,
  turns: [] as Record<string, unknown>[],
  /** `worktreeId:clientChatId` of each session turn page read. */
  turnReads: [] as string[],
  /** Archive object keys read, in order. */
  archiveReads: [] as string[],
  updateManyCounts: [] as number[],
  calls: [] as string[],
  exportFindFirst: null as null | ((args: Args) => unknown),
  exportFindMany: null as null | ((args: Args) => unknown[]),
  exportCount: 0,
  exportCreates: [] as unknown[],
  exportCreateError: null as null | Error,
  queryRaw: null as null | (() => unknown[]),
  storedExport: Buffer.alloc(0),
  idempotency: new Map<string, { params: string; outcome: unknown }>(),
};

jest.mock('server-only', () => ({}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/feature-flags/organization-transcripts', () => ({
  isOrganizationTranscriptBrowserEnabled: () => Promise.resolve(state.flagOn),
}));
jest.mock('@/lib/teams/team-service', () => {
  const { TeamServiceError } = jest.requireActual<
    typeof import('@canopy/protocol/settings/organization-permissions')
  >('@canopy/protocol/settings/organization-permissions');
  return {
    TeamServiceError,
    requireMembership: (_userId: number, orgExternalId: string) => {
      if (state.membership === null || orgExternalId !== ORG_EXTERNAL_ID)
        return Promise.reject(
          new TeamServiceError(404, 'Organization not found'),
        );
      return Promise.resolve({
        orgId: ORG_ID,
        orgExternalId: ORG_EXTERNAL_ID,
        orgName: 'Acme Labs',
        role: state.membership.role,
        isPersonal: state.membership.personal,
        personalOwnerUserId: state.membership.personal ? OWNER_ID : null,
      });
    },
  };
});
jest.mock('@/lib/telemetry/transcript-archive-storage', () => ({
  readTranscriptArchiveObject: (key: string) => {
    state.archiveReads.push(key);
    return state.archiveError === null
      ? Promise.resolve(state.archive.get(key) ?? [])
      : Promise.reject(state.archiveError);
  },
}));
jest.mock('@/lib/telemetry/transcript-export-storage', () => {
  const { Readable } =
    jest.requireActual<typeof import('node:stream')>('node:stream');
  return {
    ...jest.requireActual<
      typeof import('@/lib/telemetry/transcript-export-storage')
    >('@/lib/telemetry/transcript-export-storage'),
    createTranscriptExportReadStream: () => {
      state.calls.push('storage.read');
      return Promise.resolve(Readable.from([state.storedExport]));
    },
  };
});
// The keyed store, in memory: one outcome per principal, operation and key,
// replayed without running the effect again; other params under a used key
// are refused, as the real store does.
jest.mock('@/lib/web-core/idempotency', () => {
  const { prisma } =
    jest.requireMock<typeof import('@/lib/prisma')>('@/lib/prisma');
  const { WebCoreError } = jest.requireActual<
    typeof import('@/lib/web-core/operations')
  >('@/lib/web-core/operations');
  return {
    withTransactionalIdempotency: async (
      session: { principalId: string },
      operation: { name: string },
      key: string,
      params: unknown,
      run: (tx: unknown) => Promise<unknown>,
    ) => {
      const id = `${session.principalId}|${operation.name}|${key}`;
      const fingerprint = JSON.stringify(params);
      const stored = state.idempotency.get(id);
      if (stored !== undefined) {
        if (stored.params !== fingerprint)
          throw new WebCoreError({
            kind: 'invalid_argument',
            message: 'Key reused with other params.',
            retry: { kind: 'never' },
          });
        return stored.outcome;
      }
      const outcome = await run(prisma);
      state.idempotency.set(id, { params: fingerprint, outcome });
      return outcome;
    },
  };
});
jest.mock('@/lib/session-user', () => ({
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
  getCurrentSessionUser: () =>
    Promise.resolve({
      ok: true,
      user: { id: OWNER_ID, externalId: OWNER_EXTERNAL_ID, isAnonymous: false },
    }),
}));
jest.mock('@/lib/canopy-api-auth', () => ({
  getCurrentCanopyApiUser: () =>
    Promise.resolve({ ok: false, status: 401, error: 'Unauthorized' }),
}));
jest.mock('@/lib/prisma', () => {
  const sessionRow = () => ({
    worktree_id: 11,
    worktree_external_id: WORKTREE_EXTERNAL_ID,
    client_chat_id: 'chat-1',
    canonical_id: 101,
    session_id: SESSION_ID,
    first_at: new Date('2026-11-20T09:00:00Z'),
    last_at: new Date('2026-11-20T09:48:00Z'),
    turn_count: 2,
    total_cost: null,
    body_bytes: BigInt(100),
    member_user_id: MEMBER_ID,
    member_external_id: MEMBER_EXTERNAL_ID,
    member_name: 'Priya Shah',
    member_present: false,
    branch_name: 'feature/login',
    project_id: PROJECT_ID,
    project_name: 'Web',
    latest_model: 'claude-opus',
    latest_status: 'SUCCESS',
  });
  const client = {
    transcriptTurn: {
      findFirst: () =>
        Promise.resolve({ worktreeId: 11, clientChatId: 'chat-1' }),
      // A page read names its session; turns that carry a session key are
      // filtered to it, and turns without one answer every read.
      findMany: (args?: {
        where?: { AND?: Record<string, unknown>[] };
        take?: number;
      }) => {
        const key = args?.where?.AND?.find(
          (clause) => 'worktreeId' in clause && 'clientChatId' in clause,
        );
        if (key === undefined) return Promise.resolve(state.turns);
        state.turnReads.push(
          `${String(key.worktreeId)}:${String(key.clientChatId)}`,
        );
        // Keyset pages: after the cursor's (startedAt, id), `take` rows.
        const cursor = args?.where?.AND?.find((clause) => 'OR' in clause) as
          | { OR: [unknown, { startedAt: Date; id: { gt: number } }] }
          | undefined;
        const after = cursor?.OR[1];
        const position = (turn: Record<string, unknown>): [number, number] => [
          turn.startedAt instanceof Date ? turn.startedAt.getTime() : 0,
          typeof turn.id === 'number' ? turn.id : 0,
        ];
        return Promise.resolve(
          state.turns
            .filter(
              (turn) =>
                turn.worktreeId === undefined ||
                (turn.worktreeId === key.worktreeId &&
                  turn.clientChatId === key.clientChatId),
            )
            .filter((turn) => {
              if (after === undefined) return true;
              const [at, id] = position(turn);
              const afterAt = after.startedAt.getTime();
              return at > afterAt || (at === afterAt && id > after.id.gt);
            })
            .sort((a, b) => {
              const [aAt, aId] = position(a);
              const [bAt, bId] = position(b);
              return aAt - bAt || aId - bId;
            })
            .slice(0, args?.take ?? state.turns.length),
        );
      },
    },
    organizationTranscriptAccessEvent: {
      findFirst: () => Promise.resolve(state.priorView),
      create: (args: unknown) => {
        state.calls.push('access.create');
        if (state.accessWriteFails)
          return Promise.reject(new Error('write failed'));
        state.accessWrites.push(args);
        return Promise.resolve({});
      },
    },
    organizationTranscriptExport: {
      updateMany: (args: unknown) => {
        state.calls.push(
          `export.updateMany:${JSON.stringify(args, (_key, value: unknown) =>
            typeof value === 'bigint' ? value.toString() : value,
          )}`,
        );
        return Promise.resolve({ count: state.updateManyCounts.shift() ?? 1 });
      },
      findMany: (args: Args) =>
        Promise.resolve(state.exportFindMany?.(args) ?? []),
      findFirst: (args: Args) =>
        Promise.resolve(state.exportFindFirst?.(args) ?? null),
      count: () => Promise.resolve(state.exportCount),
      create: (args: { data: Record<string, unknown> }) => {
        state.calls.push('export.create');
        if (state.exportCreateError !== null)
          return Promise.reject(state.exportCreateError);
        state.exportCreates.push(args);
        return Promise.resolve(
          exportRow({
            externalId: `0000000${state.exportCreates.length}-0000-4000-8000-000000000000`,
            status: 'QUEUED',
            filtersJson: args.data.filtersJson,
          }),
        );
      },
    },
    $executeRaw: () => Promise.resolve(1),
    organization: {
      findUnique: () =>
        Promise.resolve({
          externalId: ORG_EXTERNAL_ID,
          name: 'Acme Labs',
          deletedAt: null,
        }),
    },
    organizationUser: { findMany: () => Promise.resolve([]) },
    // While archive reads fail, the export's plan listing never answers: the
    // ZIP's failure has to end the attempt without waiting for it.
    plan: {
      findMany: () =>
        state.archiveError === null
          ? Promise.resolve([])
          : new Promise(() => undefined),
    },
    worktreeSummary: { groupBy: () => Promise.resolve([]) },
    user: { findUnique: () => Promise.resolve(null) },
    $queryRaw: () => {
      state.calls.push('$queryRaw');
      return Promise.resolve(
        state.queryRaw === null ? [sessionRow()] : state.queryRaw(),
      );
    },
  };
  return { prisma: client };
});

import { Prisma } from '../../../../generated/client';
import { encryptSecret } from '@/lib/crypto/envelope-encryption';
import { authorizeOrgTranscriptAccess } from '../authz';
import {
  createExportDataKey,
  ExportSegmentDecryptor,
  ExportSegmentEncryptor,
  unwrapExportDataKey,
} from '../export-crypto';
import { getOrgTranscriptSession } from '../session-read';
import { webCoreGrants } from '@/lib/web-core/manifest';
import { ORG_TRANSCRIPTS_GRANT } from '@canopy/protocol/canopy-core';
import { runTranscriptExportWorker } from '../../../worker/transcript-export-worker';
import type { ExportWorkerDependencies } from '../export-worker-service';
import { processClaimedExport } from '../export-worker-service';
import { writeExportZip } from '../export-zip';
import { parseExportFilters } from '../export-filters';
import yauzl from 'yauzl';
import { buildOrganizationSettingsNavModel } from '@/lib/settings-nav/load-organization-settings-nav-model';
import { bootstrapOrganizationTabs } from '@/lib/settings-nav/bootstrap-organization-tabs';
import {
  handleOrgTranscriptExportDownload,
  handleOrgTranscriptExports,
  handleOrgTranscriptSessionDownload,
  handleOrgTranscriptSessions,
} from '../routes';
import {
  createOrgTranscriptExport,
  estimateOrgTranscriptExport,
} from '../export-service';
import { sweepExports } from '../export-worker-service';
import {
  startTranscriptLinkAccess,
  withFeedTranscriptLinks,
} from '../entry-points';
import { WEB_CORE_ORGANIZATION_TRANSCRIPT_OPERATIONS } from '@/lib/web-core/organization-transcripts';
import { transcriptExportObjectKey } from '@/lib/telemetry/transcript-export-storage';

const ENV = {
  SECRET_ENCRYPTION_KEY_V1: Buffer.alloc(32, 1).toString('base64'),
  SECRET_ENCRYPTION_ACTIVE_VERSION: '1',
};

const ACCESS = {
  userId: OWNER_ID,
  orgId: ORG_ID,
  orgExternalId: ORG_EXTERNAL_ID,
  orgName: 'Acme Labs',
};

function transcriptLine(text: string): string {
  return JSON.stringify({
    type: 'user',
    message: { role: 'user', content: text },
    timestamp: '2026-11-20T09:00:00Z',
  });
}

/** An assistant reply: the parser renders these, while a user line is the prompt. */
function assistantLine(text: string): string {
  return JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
    timestamp: '2026-11-20T09:00:01Z',
  });
}

function turn(
  externalId: string,
  id: number,
  body: string | null,
  archiveKey: string | null,
) {
  return {
    id,
    externalId,
    encryptedBody: body,
    bodyArchiveKey: archiveKey,
    keyVersion: 'v1',
    provider: 'CLAUDE',
    status: 'SUCCESS',
    model: 'claude-opus',
    startedAt: new Date(`2026-11-20T09:0${id % 10}:00Z`),
    completedAt: new Date(`2026-11-20T09:1${id % 10}:00Z`),
    bodyPlaintextBytes: 10,
    ownerType: 'ORGANIZATION',
    ownerUserId: null,
    ownerOrganizationTeamId: null,
    ownerOrganizationId: ORG_ID,
  };
}

/** An export row as `EXPORT_SELECT` and the download select read it. */
function exportRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    externalId: EXPORT_ID,
    status: 'READY',
    createdAt: new Date('2026-11-24T10:00:00Z'),
    filtersJson: {
      version: 1,
      from: '2026-10-25T00:00:00.000Z',
      to: '2026-11-24T00:00:00.000Z',
      includePlans: false,
      includeSummaries: false,
    },
    sessionCount: 1,
    sizeBytes: null,
    readyAt: new Date('2026-11-24T10:05:00Z'),
    expiresAt: new Date('2099-01-01T00:00:00Z'),
    failureReason: null,
    objectKey: null,
    wrappedDataKey: null,
    keyVersion: null,
    requestedBy: null,
    ...overrides,
  };
}

const EXPORT_FILTERS = {
  from: '2026-10-25T00:00:00.000Z',
  to: '2026-11-24T00:00:00.000Z',
  includePlans: false,
  includeSummaries: false,
};

/** Every entry of a ZIP, by path, in order. */
function unzipEntries(zip: Buffer): Promise<Map<string, string>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(zip, { lazyEntries: true }, (error, file) => {
      if (error !== null || file === undefined) {
        reject(error ?? new Error('no zip'));
        return;
      }
      const entries = new Map<string, string>();
      file.on('entry', (entry: yauzl.Entry) => {
        file.openReadStream(entry, (streamError, stream) => {
          if (streamError !== null || stream === undefined) {
            reject(streamError ?? new Error('no stream'));
            return;
          }
          const parts: Buffer[] = [];
          stream.on('data', (part: Buffer) => parts.push(part));
          stream.on('end', () => {
            entries.set(entry.fileName, Buffer.concat(parts).toString('utf8'));
            file.readEntry();
          });
        });
      });
      file.on('end', () => resolve(entries));
      file.on('error', reject);
      file.readEntry();
    });
  });
}

function estimateRows(sessionCount: number, bodyBytes = 1000) {
  return () => [{ session_count: sessionCount, body_bytes: BigInt(bodyBytes) }];
}

beforeEach(() => {
  Object.assign(process.env, ENV);
  process.env.GCS_TRANSCRIPT_ARCHIVE_BUCKET = 'bucket';
  state.membership = { role: 'OWNER', personal: false };
  state.flagOn = true;
  state.accessWrites = [];
  state.accessWriteFails = false;
  state.priorView = null;
  state.archive = new Map();
  state.archiveError = null;
  state.turns = [];
  state.turnReads = [];
  state.archiveReads = [];
  state.updateManyCounts = [];
  state.calls = [];
  state.exportFindFirst = null;
  state.exportFindMany = null;
  state.exportCount = 0;
  state.exportCreates = [];
  state.exportCreateError = null;
  state.queryRaw = null;
  state.storedExport = Buffer.alloc(0);
  state.idempotency = new Map();
});

describe('access', () => {
  it('allows owners only, and hides the feature from everyone else', async () => {
    await expect(
      authorizeOrgTranscriptAccess(OWNER_ID, ORG_EXTERNAL_ID),
    ).resolves.toMatchObject({ orgId: ORG_ID });

    for (const role of ['ADMIN', 'MEMBER'] as const) {
      state.membership = { role, personal: false };
      await expect(
        authorizeOrgTranscriptAccess(OWNER_ID, ORG_EXTERNAL_ID),
      ).rejects.toMatchObject({ status: 403 });
    }

    state.membership = { role: 'OWNER', personal: true };
    await expect(
      authorizeOrgTranscriptAccess(OWNER_ID, ORG_EXTERNAL_ID),
    ).rejects.toMatchObject({ status: 404 });

    state.membership = null;
    await expect(
      authorizeOrgTranscriptAccess(OWNER_ID, ORG_EXTERNAL_ID),
    ).rejects.toMatchObject({ status: 404 });

    state.membership = { role: 'OWNER', personal: false };
    state.flagOn = false;
    await expect(
      authorizeOrgTranscriptAccess(OWNER_ID, ORG_EXTERNAL_ID),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('never grants transcripts to an agent session', () => {
    const principal = 'user:0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e';
    expect(
      webCoreGrants(principal, { kind: 'browser' } as never).has(
        ORG_TRANSCRIPTS_GRANT,
      ),
    ).toBe(true);
    expect(
      webCoreGrants(principal, { kind: 'agent-chat' } as never).has(
        ORG_TRANSCRIPTS_GRANT,
      ),
    ).toBe(false);
  });
});

describe('settings bootstrap compatibility', () => {
  // Frozen: the tab names shipped desktops accept. Parsing with the current
  // schema proves nothing, because it now accepts `transcripts`.
  const PRE_CHANGE_TABS = [
    'feed',
    'statistics',
    'digests',
    'members',
    'groups',
    'projects',
    'memory',
    'settings',
  ];

  function navData(role: Role, overrides: { orgLapsed?: boolean } = {}) {
    return {
      detail: {
        id: ORG_EXTERNAL_ID,
        name: 'Acme Labs',
        viewerRole: role,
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
      orgLapsed: overrides.orgLapsed ?? false,
      orgTrialEndedAt: null,
      orgLapseReason: null,
      requiredPlanName: null,
    } as never;
  }

  it('sends Transcripts as its own field, never as a tab shipped desktops reject', () => {
    for (const orgLapsed of [false, true]) {
      const model = buildOrganizationSettingsNavModel(
        navData('OWNER', { orgLapsed }),
      );
      // The web rail draws the tab directly from the model.
      expect(model.visibleTabs).toContain('transcripts');
      const tabs = bootstrapOrganizationTabs(model);
      expect(tabs.transcriptsEnabled).toBe(true);
      for (const tab of [...tabs.visibleTabs, ...tabs.disabledTabs])
        expect(PRE_CHANGE_TABS).toContain(tab);
    }
    for (const role of ['ADMIN', 'MEMBER'] as const) {
      const tabs = bootstrapOrganizationTabs(
        buildOrganizationSettingsNavModel(navData(role)),
      );
      expect(tabs.transcriptsEnabled).toBe(false);
    }
  });
});

describe('session view', () => {
  function seedSplitSession() {
    const hot = encryptSecret(
      transcriptLine('hello from hot'),
      SESSION_ID,
      ENV,
    );
    state.turns = [
      turn(SESSION_ID, 101, hot.envelope, null),
      // Archived, but missing from its archive object.
      turn(SECOND_TURN_ID, 102, null, 'transcripts/org/archive-1.ndjson'),
    ];
    state.archive.set('transcripts/org/archive-1.ndjson', []);
  }

  it('records the view first, and shows a missing archived turn as unavailable', async () => {
    seedSplitSession();
    const result = await getOrgTranscriptSession(
      ACCESS,
      SESSION_ID,
      undefined,
      ENV,
    );
    expect(result.session).toMatchObject({
      id: SESSION_ID,
      member: { name: 'Priya Shah', formerMember: true },
    });
    expect(result.turns).toHaveLength(2);
    expect(result.turns[0]?.unavailable).toBeUndefined();
    expect(result.turns[1]?.unavailable).toBe('missing');
    expect(state.accessWrites).toEqual([
      {
        data: expect.objectContaining({
          organizationId: ORG_ID,
          actorUserId: OWNER_ID,
          subjectUserId: MEMBER_ID,
          eventType: 'SESSION_VIEWED',
          sessionRef: SESSION_ID,
          sessionBranchName: 'feature/login',
        }),
      },
    ]);
  });

  it('returns no content when the access event cannot be written', async () => {
    seedSplitSession();
    state.accessWriteFails = true;
    await expect(
      getOrgTranscriptSession(ACCESS, SESSION_ID, undefined, ENV),
    ).rejects.toThrow('write failed');
  });

  it('records nothing on a paged read, but a hand-built cursor still records the view', async () => {
    seedSplitSession();
    const cursor = Buffer.from(
      JSON.stringify({
        v: 1,
        asOf: '2026-11-24T00:00:00.000Z',
        startedAt: '2026-11-20T09:00:00.000Z',
        id: 100,
      }),
    ).toString('base64url');
    state.priorView = { id: 1 };
    await getOrgTranscriptSession(ACCESS, SESSION_ID, cursor, ENV);
    expect(state.accessWrites).toEqual([]);

    // No view was recorded for this cursor's snapshot, so a first request
    // carrying it can't skip the access log.
    state.priorView = null;
    await getOrgTranscriptSession(ACCESS, SESSION_ID, cursor, ENV);
    expect(state.accessWrites).toEqual([
      {
        data: expect.objectContaining({
          actorUserId: OWNER_ID,
          eventType: 'SESSION_VIEWED',
          sessionRef: SESSION_ID,
        }),
      },
    ]);
  });
});

describe('export objects', () => {
  async function encrypt(plaintext: Buffer, exportId: string, dataKey: Buffer) {
    const chunks: Buffer[] = [];
    const encryptor = new ExportSegmentEncryptor(dataKey, exportId);
    await pipeline(
      Readable.from([plaintext]),
      encryptor,
      new Writable({
        write(chunk: Buffer, _encoding, callback) {
          chunks.push(chunk);
          callback();
        },
      }),
    );
    return {
      stored: Buffer.concat(chunks),
      plaintextBytes: encryptor.plaintextBytes,
    };
  }

  async function decrypt(stored: Buffer, exportId: string, dataKey: Buffer) {
    const chunks: Buffer[] = [];
    await pipeline(
      Readable.from([stored]),
      new ExportSegmentDecryptor(dataKey, exportId),
      new Writable({
        write(chunk: Buffer, _encoding, callback) {
          chunks.push(chunk);
          callback();
        },
      }),
    );
    return Buffer.concat(chunks);
  }

  it('is not a readable ZIP, and only its own key and export decrypt it', async () => {
    const key = createExportDataKey(EXPORT_ID, ENV);
    const plaintext = Buffer.concat([
      Buffer.from('PK\u0003\u0004'),
      Buffer.alloc(5 * 1024 * 1024, 7),
    ]);
    const { stored, plaintextBytes } = await encrypt(
      plaintext,
      EXPORT_ID,
      key.dataKey,
    );
    expect(plaintextBytes).toBe(plaintext.length);
    expect(stored.subarray(0, 4).toString()).not.toBe('PK\u0003\u0004');
    expect(stored.includes(plaintext.subarray(0, 64))).toBe(false);

    const unwrapped = unwrapExportDataKey(
      EXPORT_ID,
      key.wrappedDataKey,
      key.keyVersion,
      ENV,
    );
    expect(
      (await decrypt(stored, EXPORT_ID, unwrapped)).equals(plaintext),
    ).toBe(true);

    const tampered = Buffer.from(stored);
    tampered[tampered.length - 20] ^= 1;
    await expect(decrypt(tampered, EXPORT_ID, unwrapped)).rejects.toThrow();
    // Truncated after the first (non-final) segment.
    await expect(
      decrypt(
        stored.subarray(0, 5 + 17 + 4 * 1024 * 1024 + 16),
        EXPORT_ID,
        unwrapped,
      ),
    ).rejects.toThrow('truncated');
    await expect(decrypt(stored, SESSION_ID, unwrapped)).rejects.toThrow();
  });

  it('decrypts storage-sized reads without re-copying what it holds', async () => {
    const key = createExportDataKey(EXPORT_ID, ENV);
    const plaintext = randomBytes(9 * 1024 * 1024);
    const { stored } = await encrypt(plaintext, EXPORT_ID, key.dataKey);
    // Storage reads arrive in small pieces (on staging mostly 16 KiB, with
    // 1.2 KiB TLS remainders), split across the header, a segment's prefix
    // and its tag. Re-copying everything held for each read was quadratic:
    // about 26 GiB for a 193 MB export, which hung web pods until their
    // liveness probes restarted them (2026-11-28 and 2026-11-29).
    const sizes = [1, 3, 7, 1186, 16384, 16384, 16384];
    const reads: Buffer[] = [];
    for (let offset = 0, i = 0; offset < stored.length; i += 1) {
      const size = sizes[i % sizes.length] ?? 16384;
      reads.push(stored.subarray(offset, offset + size));
      offset += size;
    }
    const concat = Buffer.concat.bind(Buffer);
    let copiedBytes = 0;
    const spy = jest
      .spyOn(Buffer, 'concat')
      .mockImplementation((list, totalLength) => {
        const joined = concat(list, totalLength);
        copiedBytes += joined.length;
        return joined;
      });
    const out: Buffer[] = [];
    try {
      await pipeline(
        Readable.from(reads),
        new ExportSegmentDecryptor(key.dataKey, EXPORT_ID),
        new Writable({
          write(chunk: Buffer, _encoding, callback) {
            out.push(chunk);
            callback();
          },
        }),
      );
    } finally {
      spy.mockRestore();
    }
    expect(Buffer.concat(out).equals(plaintext)).toBe(true);
    // Each segment is joined once and its plaintext once: about twice the
    // stream, against hundreds of times before.
    expect(copiedBytes).toBeLessThanOrEqual(3 * stored.length);
  });
});

describe('export worker', () => {
  function deps(
    overrides: Partial<ExportWorkerDependencies> = {},
  ): Partial<ExportWorkerDependencies> {
    return {
      createWriteStream: () => Promise.resolve(new PassThrough().resume()),
      deleteObject: jest.fn(() => Promise.resolve()),
      listObjects: () => Promise.resolve([]),
      sendEmail: jest.fn(() => Promise.resolve('sent' as const)),
      env: ENV,
      heartbeatMs: 60_000,
      deadlineMs: 60_000,
      ...overrides,
    };
  }

  it('claims nothing while disabled but still sweeps', async () => {
    const result = await runTranscriptExportWorker(
      {
        ...process.env,
        GCS_TRANSCRIPT_ARCHIVE_BUCKET: 'bucket',
        CANOPY_ORG_TRANSCRIPT_EXPORT_DISABLED: 'true',
      },
      () => Date.parse('2026-11-24T12:30:00Z'),
      { dependencies: deps(), orphanSweep: false },
    );
    expect(result.error).toBeNull();
    expect(result.disabled).toBe(true);
    expect(result.sweep).not.toBeNull();
    expect(result.outcomes).toEqual([]);
    // The sweep expired Ready rows; nothing was claimed.
    expect(state.calls.some((call) => call.includes('"status":"READY"'))).toBe(
      true,
    );
    expect(state.calls.filter((call) => call === '$queryRaw')).toHaveLength(0);
  });

  it('cannot mark an export Ready after losing its lease', async () => {
    // The fenced READY write updates no row.
    state.updateManyCounts = [0];
    const deleteObject = jest.fn(() => Promise.resolve());
    const writeZip = jest.fn(async (_input: unknown, output: Writable) => {
      output.end(Buffer.from('zip'));
      return {
        sessionCount: 1,
        turnCount: 1,
        planCount: 0,
        summaryCount: 0,
        unavailableTurns: [],
        unavailablePlans: [],
      };
    });
    const outcome = await processClaimedExport(
      {
        id: 1,
        externalId: EXPORT_ID,
        organizationId: ORG_ID,
        requestedByUserId: null,
        filtersJson: {
          version: 1,
          from: '2026-10-25T00:00:00.000Z',
          to: '2026-11-24T00:00:00.000Z',
          includePlans: false,
          includeSummaries: false,
        },
        asOf: new Date('2026-11-24T00:00:00Z'),
        attempts: 1,
      },
      'run-a',
      {
        ...(deps({ deleteObject }) as ExportWorkerDependencies),
        writeZip,
        listObjects: () => Promise.resolve([]),
      },
    );
    expect(outcome).toBe('lease_lost');
    // Exactly one write: the fenced READY write, and nothing after it.
    expect(
      state.calls.filter((call) => call.startsWith('export.updateMany')),
    ).toHaveLength(1);
    expect(deleteObject).toHaveBeenCalledWith(
      `organization-transcript-exports/${ORG_EXTERNAL_ID}/${EXPORT_ID}-1.zip.enc`,
    );
    const readyWrite = state.calls.find((call) => call.includes('"READY"'));
    expect(readyWrite).toContain('"lockedBy":"run-a"');
    expect(readyWrite).toContain('"status":"RUNNING"');
  });

  it('puts a running export back at once, without spending its attempt, when the worker is told to stop', async () => {
    // A node scale-down stops the pod with SIGTERM mid-export. Waiting out
    // the stale lease would cost minutes and an attempt.
    const stop = new AbortController();
    const deleteObject = jest.fn(() => {
      state.calls.push('storage.delete');
      return Promise.resolve();
    });
    const writeZip = jest.fn(
      (input: { signal: AbortSignal }, output: Writable) =>
        new Promise<never>((_, reject) => {
          output.write(Buffer.from('partial zip'));
          input.signal.addEventListener('abort', () =>
            reject(new Error('Export aborted')),
          );
          stop.abort();
        }),
    );
    const outcome = await processClaimedExport(
      {
        id: 1,
        externalId: EXPORT_ID,
        organizationId: ORG_ID,
        requestedByUserId: null,
        filtersJson: {
          version: 1,
          from: '2026-10-25T00:00:00.000Z',
          to: '2026-11-24T00:00:00.000Z',
          includePlans: false,
          includeSummaries: false,
        },
        asOf: new Date('2026-11-24T00:00:00Z'),
        attempts: 2,
      },
      'run-a',
      {
        ...(deps({
          deleteObject,
          stop: stop.signal,
        }) as ExportWorkerDependencies),
        writeZip: writeZip as never,
      },
    );
    expect(outcome).toBe('released');
    const release = state.calls.find((call) => call.includes('"QUEUED"'));
    expect(release).toContain('"attempts":{"decrement":1}');
    expect(release).toContain('"lastError":"ShutdownError"');
    expect(release).not.toContain('notBefore');
    expect(deleteObject).toHaveBeenCalledWith(
      `organization-transcript-exports/${ORG_EXTERNAL_ID}/${EXPORT_ID}-2.zip.enc`,
    );
    // Released first, inside the grace period; the delete can wait.
    expect(state.calls.indexOf('storage.delete')).toBeGreaterThan(
      state.calls.findIndex((call) => call.includes('"QUEUED"')),
    );
  });

  it('spends the attempt when an export is stopped twice in a row', async () => {
    const stop = new AbortController();
    stop.abort();
    const outcome = await processClaimedExport(
      {
        id: 1,
        externalId: EXPORT_ID,
        organizationId: ORG_ID,
        requestedByUserId: null,
        filtersJson: {
          version: 1,
          from: '2026-10-25T00:00:00.000Z',
          to: '2026-11-24T00:00:00.000Z',
          includePlans: false,
          includeSummaries: false,
        },
        asOf: new Date('2026-11-24T00:00:00Z'),
        attempts: 2,
        lastError: 'ShutdownError',
      },
      'run-a',
      {
        ...(deps({ stop: stop.signal }) as ExportWorkerDependencies),
        writeZip: writeExportZip,
      },
    );
    expect(outcome).toBe('requeued');
    const requeue = state.calls.find((call) => call.includes('"QUEUED"'));
    expect(requeue).not.toContain('decrement');
    expect(requeue).toContain('notBefore');
    expect(requeue).toContain('"lastError":"ShutdownError"');
  });

  it('requeues an attempt whose large session fails mid-read, leaving no spool behind', async () => {
    // A session over the read-ahead size spools its JSONL to disk. When its
    // archive read fails, the attempt requeues with the read error, and the
    // export's spool directory is gone.
    const spools = () =>
      readdirSync(tmpdir()).filter((name) =>
        name.startsWith('org-transcript-export-'),
      ).length;
    const before = spools();
    state.queryRaw = () => [
      {
        worktree_id: 30,
        worktree_external_id: '8b9c0d1e-2f3a-4b4c-9d6e-7f8a9b0c1d30',
        client_chat_id: 'chat-large',
        canonical_id: 500,
        session_id: '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d30',
        first_at: new Date('2026-11-20T09:00:00Z'),
        last_at: new Date('2026-11-20T09:48:00Z'),
        turn_count: 2,
        total_cost: null,
        body_bytes: BigInt(32 * 1024 ** 2),
        member_user_id: MEMBER_ID,
        member_external_id: MEMBER_EXTERNAL_ID,
        member_name: 'Priya Shah',
        member_present: true,
        branch_name: 'feature-large',
        project_id: PROJECT_ID,
        project_name: 'Web',
        latest_model: 'claude-opus',
        latest_status: 'SUCCESS',
      },
    ];
    state.turns = [
      {
        ...turn(SESSION_ID, 501, null, 'transcripts/org/large.ndjson'),
        worktreeId: 30,
        clientChatId: 'chat-large',
      },
    ];
    state.archiveError = new Error('archive unavailable');
    const outcome = await processClaimedExport(
      {
        id: 1,
        externalId: EXPORT_ID,
        organizationId: ORG_ID,
        requestedByUserId: null,
        filtersJson: {
          version: 1,
          from: '2026-10-25T00:00:00.000Z',
          to: '2026-11-24T00:00:00.000Z',
          includePlans: false,
          includeSummaries: false,
        },
        asOf: new Date('2026-11-24T00:00:00Z'),
        attempts: 1,
      },
      'run-a',
      {
        ...(deps({ deadlineMs: 5_000 }) as ExportWorkerDependencies),
        writeZip: writeExportZip,
      },
    );
    expect(outcome).toBe('requeued');
    expect(state.calls.find((call) => call.includes('"QUEUED"'))).toContain(
      '"lastError":"OrgTranscriptError"',
    );
    expect(spools()).toBe(before);
  });

  it('reads every session once, ahead of the ZIP or spooled when too large to hold', async () => {
    // Two small sessions are read ahead of the ZIP. The middle one is over the
    // read-ahead size: 40 archived turns over three archive objects, read once
    // in pages while its Markdown streams and its JSONL spools to disk, each
    // archive object read once.
    const sessions = [100, 32 * 1024 ** 2, 100].map((bodyBytes, index) => ({
      worktree_id: 20 + index,
      worktree_external_id: `8b9c0d1e-2f3a-4b4c-9d6e-7f8a9b0c1d${20 + index}`,
      client_chat_id: `chat-${index}`,
      canonical_id: 300 + index * 10,
      session_id: `2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d${20 + index}`,
      first_at: new Date(`2026-11-2${index}T09:00:00Z`),
      last_at: new Date(`2026-11-2${index}T09:48:00Z`),
      turn_count: index === 1 ? 40 : 2,
      total_cost: null,
      body_bytes: BigInt(bodyBytes),
      member_user_id: MEMBER_ID,
      member_external_id: MEMBER_EXTERNAL_ID,
      member_name: 'Priya Shah',
      member_present: true,
      branch_name: `feature-${index}`,
      project_id: PROJECT_ID,
      project_name: 'Web',
      latest_model: 'claude-opus',
      latest_status: 'SUCCESS',
    }));
    state.queryRaw = () => sessions;
    const turnCounts = [2, 40, 2];
    state.turns = sessions.flatMap((session, index) =>
      Array.from({ length: turnCounts[index] ?? 0 }, (_, page) => {
        const id = 400 + index * 100 + page;
        const externalId = `3c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6${id}`;
        const envelope = encryptSecret(
          assistantLine(`session ${index} turn ${page}`),
          externalId,
          ENV,
        ).envelope;
        if (index !== 1) {
          return {
            ...turn(externalId, id, envelope, null),
            worktreeId: session.worktree_id,
            clientChatId: session.client_chat_id,
          };
        }
        // The large session is archived, 16 turns per object.
        const archiveKey = `transcripts/org/large-${Math.floor(page / 16)}.ndjson`;
        state.archive.set(archiveKey, [
          ...(state.archive.get(archiveKey) ?? []),
          { externalId, encryptedBody: envelope },
        ]);
        return {
          ...turn(externalId, id, null, archiveKey),
          worktreeId: session.worktree_id,
          clientChatId: session.client_chat_id,
        };
      }),
    );
    const filters = parseExportFilters({
      version: 1,
      from: '2026-10-25T00:00:00.000Z',
      to: '2026-11-24T00:00:00.000Z',
      includePlans: false,
      includeSummaries: false,
    });
    if (filters === null) throw new Error('filters did not parse');
    const chunks: Buffer[] = [];
    const result = await writeExportZip(
      {
        orgId: ORG_ID,
        orgExternalId: ORG_EXTERNAL_ID,
        orgName: 'Acme Labs',
        exportExternalId: EXPORT_ID,
        requester: null,
        filters,
        asOf: new Date('2026-11-24T00:00:00Z'),
        env: ENV,
        signal: new AbortController().signal,
      },
      new Writable({
        write(chunk: Buffer, _encoding, callback) {
          chunks.push(chunk);
          callback();
        },
      }),
    );
    expect(result).toMatchObject({ sessionCount: 3, turnCount: 44 });
    const entries = await unzipEntries(Buffer.concat(chunks));
    const transcripts = [...entries.keys()].filter((path) =>
      /transcript\.(md|jsonl)$/.test(path),
    );
    // In session order, both formats each.
    expect(transcripts.map((path) => path.replace(/^.*\//, ''))).toEqual([
      'transcript.md',
      'transcript.jsonl',
      'transcript.md',
      'transcript.jsonl',
      'transcript.md',
      'transcript.jsonl',
    ]);
    transcripts.forEach((path, position) => {
      const index = Math.floor(position / 2);
      expect(path).toContain(`feature-${index}`);
      for (let page = 0; page < (turnCounts[index] ?? 0); page += 1) {
        // Not followed by a digit, so turn 1 can't match turn 10.
        expect(entries.get(path)).toMatch(
          new RegExp(`session ${index} turn ${page}(?!\\d)`),
        );
      }
    });
    // One read per session: the large one in two pages (32, then 8).
    expect(state.turnReads.sort()).toEqual([
      '20:chat-0',
      '21:chat-1',
      '21:chat-1',
      '22:chat-2',
    ]);
    expect(state.archiveReads).toEqual([
      'transcripts/org/large-0.ndjson',
      'transcripts/org/large-1.ndjson',
      'transcripts/org/large-2.ndjson',
    ]);
  });

  it('requeues an attempt whose read fails inside the ZIP, without waiting on the rest', async () => {
    // An entry's read runs inside a ZIP stream while the plan listing is
    // still loading. Its failure must end the attempt through the normal
    // outcome, promptly and with its own error, not escape the worker or
    // wait out the deadline.
    state.turns = [
      turn(SESSION_ID, 101, null, 'transcripts/org/archive-1.ndjson'),
    ];
    state.archiveError = new Error('archive unavailable');
    const outcome = await processClaimedExport(
      {
        id: 1,
        externalId: EXPORT_ID,
        organizationId: ORG_ID,
        requestedByUserId: null,
        filtersJson: {
          version: 1,
          from: '2026-10-25T00:00:00.000Z',
          to: '2026-11-24T00:00:00.000Z',
          includePlans: true,
          includeSummaries: true,
        },
        asOf: new Date('2026-11-24T00:00:00Z'),
        attempts: 1,
      },
      'run-a',
      {
        ...(deps({ deadlineMs: 5_000 }) as ExportWorkerDependencies),
        writeZip: writeExportZip,
      },
    );
    expect(outcome).toBe('requeued');
    const requeue = state.calls.find((call) => call.includes('"QUEUED"'));
    expect(requeue).toContain('"lastError":"OrgTranscriptError"');
  });
});

describe('routes', () => {
  const BASE = `https://canopy.test/api/v1/settings/organization/${ORG_EXTERNAL_ID}/transcripts`;

  function get(path: string, headers: Record<string, string> = {}) {
    return new Request(`${BASE}${path}`, { headers });
  }

  function sessionDownload(headers: Record<string, string> = {}) {
    return handleOrgTranscriptSessionDownload(
      get(`/sessions/${SESSION_ID}/download?format=md`, headers),
      ORG_EXTERNAL_ID,
      SESSION_ID,
    );
  }

  function exportDownload(exportId = EXPORT_ID) {
    return handleOrgTranscriptExportDownload(
      get(`/exports/${exportId}/download`),
      ORG_EXTERNAL_ID,
      exportId,
    );
  }

  /** Only this org's export, as the service's `organizationId` scope finds it. */
  function scopedExport(row: Record<string, unknown>) {
    state.exportFindFirst = (args) =>
      args.where?.externalId === row.externalId &&
      args.where?.organizationId === ORG_ID
        ? row
        : null;
  }

  it('refuses the way the service does, and refuses cross-site downloads', async () => {
    const crossSite = await sessionDownload({ 'sec-fetch-site': 'cross-site' });
    expect(crossSite.status).toBe(403);
    expect(state.accessWrites).toEqual([]);

    for (const role of ['ADMIN', 'MEMBER'] as const) {
      state.membership = { role, personal: false };
      expect(
        (
          await handleOrgTranscriptSessions(
            get(
              '/sessions?from=2026-10-25T00:00:00.000Z&to=2026-11-24T00:00:00.000Z',
            ),
            ORG_EXTERNAL_ID,
          )
        ).status,
      ).toBe(403);
      expect((await sessionDownload()).status).toBe(403);
      expect((await exportDownload()).status).toBe(403);
    }
    state.membership = { role: 'OWNER', personal: true };
    expect((await sessionDownload()).status).toBe(404);
    state.membership = null;
    expect((await exportDownload()).status).toBe(404);
    state.membership = { role: 'OWNER', personal: false };
    state.flagOn = false;
    expect((await sessionDownload()).status).toBe(404);
    expect((await exportDownload()).status).toBe(404);
    expect(state.accessWrites).toEqual([]);
  });

  it("answers 404 for another org's export and 410 once an export expired", async () => {
    scopedExport(exportRow({ externalId: OTHER_EXPORT_ID }));
    state.exportFindFirst = (args) =>
      args.where?.organizationId === ORG_ID ? null : exportRow();
    expect((await exportDownload(OTHER_EXPORT_ID)).status).toBe(404);

    scopedExport(exportRow({ status: 'EXPIRED' }));
    expect((await exportDownload()).status).toBe(410);
    // Ready, but past its expiry before the sweep reached it.
    scopedExport(
      exportRow({
        objectKey: 'k',
        wrappedDataKey: 'w',
        keyVersion: 'v1',
        sizeBytes: BigInt(3),
        expiresAt: new Date('2026-01-01T00:00:00Z'),
      }),
    );
    expect((await exportDownload()).status).toBe(410);
    scopedExport(exportRow({ status: 'DELETED' }));
    expect((await exportDownload()).status).toBe(410);
    expect(state.accessWrites).toEqual([]);
  });

  it('streams a Ready export decrypted, after recording the download', async () => {
    const plaintext = Buffer.concat([
      Buffer.from('PK\u0003\u0004'),
      Buffer.alloc(64 * 1024, 3),
    ]);
    const key = createExportDataKey(EXPORT_ID, ENV);
    const chunks: Buffer[] = [];
    await pipeline(
      Readable.from([plaintext]),
      new ExportSegmentEncryptor(key.dataKey, EXPORT_ID),
      new Writable({
        write(chunk: Buffer, _encoding, callback) {
          chunks.push(chunk);
          callback();
        },
      }),
    );
    state.storedExport = Buffer.concat(chunks);
    scopedExport(
      exportRow({
        objectKey: transcriptExportObjectKey(ORG_EXTERNAL_ID, EXPORT_ID, 1),
        wrappedDataKey: key.wrappedDataKey,
        keyVersion: key.keyVersion,
        sizeBytes: BigInt(plaintext.length),
      }),
    );

    const response = await exportDownload();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/zip');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('accept-ranges')).toBe('none');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-disposition')).toMatch(
      /^attachment; filename="[^"/\\]+\.zip"$/,
    );
    expect(response.headers.get('content-length')).toBe(
      String(plaintext.length),
    );
    const body = Buffer.from(await response.arrayBuffer());
    expect(body.equals(plaintext)).toBe(true);
    // The event is written before the object is read.
    expect(
      state.calls.filter(
        (call) => call === 'access.create' || call === 'storage.read',
      ),
    ).toEqual(['access.create', 'storage.read']);
    expect(state.accessWrites).toEqual([
      {
        data: expect.objectContaining({
          organizationId: ORG_ID,
          actorUserId: OWNER_ID,
          eventType: 'EXPORT_DOWNLOADED',
          exportId: 1,
        }),
      },
    ]);
  });
});

describe('export requests', () => {
  const CALLER = { principalId: `user:${OWNER_EXTERNAL_ID}` };

  function request(key: string) {
    return createOrgTranscriptExport(
      ACCESS,
      { organizationId: ORG_EXTERNAL_ID, ...EXPORT_FILTERS },
      { ...CALLER, idempotencyKey: key },
    );
  }

  function post(key: string) {
    return handleOrgTranscriptExports(
      new Request(
        `https://canopy.test/api/v1/settings/organization/${ORG_EXTERNAL_ID}/transcripts/exports`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...EXPORT_FILTERS, idempotencyKey: key }),
        },
      ),
      ORG_EXTERNAL_ID,
    );
  }

  it('replays a key without a second export or event, on the compat route and the web core', async () => {
    state.queryRaw = estimateRows(214);
    const first = await post('key-1');
    const replay = await post('key-1');
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    const firstBody: unknown = await first.json();
    expect(await replay.json()).toEqual(firstBody);
    expect(firstBody).toMatchObject({ status: 'preparing' });

    const create =
      WEB_CORE_ORGANIZATION_TRANSCRIPT_OPERATIONS[
        'core.organizationTranscripts.exports.create'
      ];
    const context = {
      session: {
        auth: { kind: 'browser' },
        principalId: CALLER.principalId,
        user: { id: OWNER_ID, isAnonymous: false },
      },
      params: {
        organizationId: ORG_EXTERNAL_ID,
        ...EXPORT_FILTERS,
        _meta: { idempotencyKey: 'key-2' },
      },
    } as never;
    const viaCore = await create.handle(context);
    expect(await create.handle(context)).toEqual(viaCore);

    expect(state.exportCreates).toHaveLength(2);
    expect(state.accessWrites).toEqual([
      {
        data: expect.objectContaining({
          eventType: 'EXPORT_REQUESTED',
          sessionCount: 214,
        }),
      },
      {
        data: expect.objectContaining({
          eventType: 'EXPORT_REQUESTED',
          sessionCount: 214,
        }),
      },
    ]);
  });

  it('refuses a sixth request in a day, a second active export, a racing insert, and too large', async () => {
    state.queryRaw = estimateRows(214);
    state.exportCount = 5;
    await expect(request('rate')).rejects.toMatchObject({
      kind: 'rate_limited',
    });

    state.exportCount = 0;
    state.exportFindFirst = (args) =>
      args.where?.organizationId === ORG_ID
        ? exportRow({ status: 'RUNNING' })
        : null;
    await expect(request('active')).rejects.toMatchObject({
      kind: 'active_export_exists',
    });

    // Two requesters race past the check; the partial unique index aborts
    // the second insert's transaction.
    state.exportFindFirst = () => null;
    state.exportCreateError = new Prisma.PrismaClientKnownRequestError(
      'Unique constraint failed on organization_transcript_exports_one_active_per_org_key',
      { code: 'P2002', clientVersion: 'test' },
    );
    await expect(request('race')).rejects.toMatchObject({
      kind: 'active_export_exists',
    });

    state.exportCreateError = null;
    state.queryRaw = estimateRows(20_001);
    await expect(request('large')).rejects.toMatchObject({
      kind: 'too_large',
      details: { sessionCount: 20_001, sessionLimit: 20_000 },
    });
    // Under the session cap, but more transcript bytes than one export reads.
    state.queryRaw = estimateRows(214, 25 * 1024 ** 3);
    await expect(request('heavy')).rejects.toMatchObject({
      kind: 'too_large',
      details: { sessionCount: 214, sessionLimit: 20_000 },
    });
    expect(state.exportCreates).toEqual([]);
    expect(state.accessWrites).toEqual([]);
  });

  it('estimates the compressed download, so a gigabyte of transcripts is not too large', async () => {
    // Staging's 7-day export: 937 MB of transcripts made a 40 MB ZIP.
    state.queryRaw = estimateRows(1_044, 937_000_000);
    await expect(
      estimateOrgTranscriptExport(ACCESS, {
        organizationId: ORG_EXTERNAL_ID,
        ...EXPORT_FILTERS,
      }),
    ).resolves.toEqual({
      sessionCount: 1_044,
      approximateBytes: 46_850_000,
      tooLarge: false,
      sessionLimit: 20_000,
    });
  });
});

describe('orphan sweep', () => {
  it('keeps a Ready object and deletes a stale attempt of the same export', async () => {
    const now = new Date('2026-11-24T12:00:00Z');
    const hoursAgo = (hours: number) =>
      new Date(now.getTime() - hours * 60 * 60 * 1000);
    const staleAttempt = transcriptExportObjectKey(
      ORG_EXTERNAL_ID,
      EXPORT_ID,
      1,
    );
    const ready = transcriptExportObjectKey(ORG_EXTERNAL_ID, EXPORT_ID, 2);
    const running = transcriptExportObjectKey(
      ORG_EXTERNAL_ID,
      OTHER_EXPORT_ID,
      1,
    );
    const fresh = transcriptExportObjectKey(
      ORG_EXTERNAL_ID,
      OTHER_EXPORT_ID,
      2,
    );
    state.exportFindMany = (args) => {
      if (args.where?.status === 'READY') return [{ objectKey: ready }];
      if (args.where?.status === 'RUNNING')
        return [
          {
            externalId: OTHER_EXPORT_ID,
            attempts: 1,
            organization: { externalId: ORG_EXTERNAL_ID },
          },
        ];
      return [];
    };
    const deleteObject = jest.fn(() => Promise.resolve());
    const result = await sweepExports(
      now,
      {
        deleteObject,
        listObjects: () =>
          Promise.resolve([
            { objectKey: staleAttempt, updatedAt: hoursAgo(3) },
            { objectKey: ready, updatedAt: hoursAgo(3) },
            { objectKey: running, updatedAt: hoursAgo(3) },
            // Under an hour old: a write may still be landing.
            { objectKey: fresh, updatedAt: hoursAgo(0.5) },
          ]),
      } as unknown as ExportWorkerDependencies,
      { orphanSweep: true },
    );
    expect(deleteObject.mock.calls).toEqual([[staleAttempt]]);
    expect(result.orphansDeleted).toBe(1);
  });
});

describe('entry points', () => {
  const items = [
    {
      type: 'agent_session',
      id: 'feed-1',
      worktreeId: WORKTREE_EXTERNAL_ID,
      clientChatId: 'chat-1',
    },
    { type: 'member_joined', id: 'feed-2' },
  ] as never[];

  it('links a feed session by its canonical ID for owners only', async () => {
    const linked = await withFeedTranscriptLinks(
      startTranscriptLinkAccess(OWNER_ID, ORG_EXTERNAL_ID),
      items,
    );
    expect(linked[0]).toMatchObject({ transcriptSessionId: SESSION_ID });
    expect(linked[1]).not.toHaveProperty('transcriptSessionId');

    for (const role of ['ADMIN', 'MEMBER'] as const) {
      state.membership = { role, personal: false };
      state.calls = [];
      const unlinked = await withFeedTranscriptLinks(
        startTranscriptLinkAccess(OWNER_ID, ORG_EXTERNAL_ID),
        items,
      );
      expect(unlinked[0]).not.toHaveProperty('transcriptSessionId');
      // A refused viewer costs no session lookup.
      expect(state.calls).not.toContain('$queryRaw');
    }
  });
});
