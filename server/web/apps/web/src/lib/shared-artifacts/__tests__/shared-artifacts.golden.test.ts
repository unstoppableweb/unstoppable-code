/**
 * The hosted shared artifact service (CAN-8016): every core.sharedArtifact.*
 * operation through the web core gates, the upload, content and report
 * routes, and readSharedArtifactForPage, over the real authorization, quota
 * and state logic. The store is in memory (fake-store.ts); row locks, the
 * CHECK constraints and the delete triggers are proven against Postgres
 * outside this suite. Every case runs on the gcs, local and s3 object storage
 * backends (storage-harness.ts, CAN-8115) and fails if anything asks for a
 * client-reachable storage URL.
 */
import { createHash } from 'node:crypto';
import {
  CORE_SHARED_ARTIFACT_INSTRUCTIONS,
  CORE_SHARED_ARTIFACT_QUERIES,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import {
  MAX_SHARED_ARTIFACT_BYTES,
  SHARED_ARTIFACT_MEDIA_TYPE_HEADER,
  SHARED_ARTIFACT_SITE_MEDIA_TYPE,
  serializeSharedArtifactSiteBundle,
  sharedArtifactContentPath,
  sharedArtifactPosterPath,
  sharedArtifactSharePath,
  sharedArtifactUploadPath,
} from '@canopy/protocol/shared-artifacts';
import type { EmailSendRequested } from '@canopy/email-events';
import { createEmailRenderer } from '@canopy/email-templates';
import type { WebCoreAuth, WebCoreSession } from '@/lib/web-core/connections';
import { fakeStore, uuidFor } from './fake-store';
import {
  BACKENDS,
  activeBackend,
  describeOnEveryBackend,
  landed,
  resetStorage,
  storage,
} from './storage-harness';

const mockAfter: Promise<unknown>[] = [];
const mockIdempotency = new Map<string, { digest: string; outcome: string }>();
const mockEmails: EmailSendRequested[] = [];
const mockRejectEmail = new Set<string>();
const mockFailAfterRun = { on: false };

jest.mock('server-only', () => ({}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/prisma', () => ({
  prisma: jest.requireActual('./fake-store').fakePrisma,
}));
jest.mock('@/lib/gcp/runtime-storage', () => ({
  getStorageClient: async () => ({
    bucket: () => jest.requireActual('./fake-store').fakeBucket,
  }),
}));
jest.mock('@aws-sdk/client-s3', () =>
  jest
    .requireActual<
      typeof import('../../object-storage/__tests__/fake-s3')
    >('../../object-storage/__tests__/fake-s3')
    .fakeS3Module(
      jest.requireActual<typeof import('@aws-sdk/client-s3')>(
        '@aws-sdk/client-s3',
      ),
    ),
);
// Counted at the port, so the S3 conditional-write probe stays out of the
// counts, and every URL-issuing method refuses (storage-harness.ts).
jest.mock('@/lib/object-storage', () => {
  const actual = jest.requireActual<typeof import('@/lib/object-storage')>(
    '@/lib/object-storage',
  );
  const { observe } =
    jest.requireActual<typeof import('./storage-harness')>('./storage-harness');
  return {
    ...actual,
    getObjectStore: async (...args: Parameters<typeof actual.getObjectStore>) =>
      observe(await actual.getObjectStore(...args)),
  };
});
// Catches artifact code that mints a relay URL around the port.
jest.mock('@/lib/object-storage/transfer-token', () => {
  const { forbid } =
    jest.requireActual<typeof import('./storage-harness')>('./storage-harness');
  return {
    ...jest.requireActual<typeof import('@/lib/object-storage/transfer-token')>(
      '@/lib/object-storage/transfer-token',
    ),
    createRelayUploadTarget: (store: string, key: string) =>
      forbid(`createRelayUploadTarget ${store} ${key}`),
    createRelayDownloadTarget: (store: string, key: string) =>
      forbid(`createRelayDownloadTarget ${store} ${key}`),
  };
});
jest.mock('@/lib/brand', () => ({
  ...jest.requireActual('@/lib/brand'),
  requireBrandForRequest: async () => ({ id: 'canopy' }),
  getBrandForCurrentRequest: async () =>
    jest.requireActual('@/lib/brand').resolveBrandById('canopy'),
}));
// The link preview card's tree and headers, captured instead of rasterized
// (next/og needs ESM dynamic import, which this suite runs without).
const mockCards: { element: unknown; headers: Record<string, string> }[] = [];
jest.mock('next/og', () => ({
  ImageResponse: class extends Response {
    constructor(
      element: unknown,
      options: { headers?: Record<string, string> } = {},
    ) {
      const headers = { 'content-type': 'image/png', ...options.headers };
      super('png', { headers });
      mockCards.push({ element, headers });
    }
  },
}));
// The real sender and event builder run; only the transport is replaced.
jest.mock('@/lib/email/email-transport-composition', () => ({
  ...jest.requireActual('@/lib/email/email-transport-composition'),
  submitEmailEvent: async (event: EmailSendRequested) => {
    if (event.recipients.some((r) => mockRejectEmail.has(r.email)))
      return { status: 'failed', reason: 'error' };
    mockEmails.push(event);
    return { status: 'accepted' };
  },
}));
jest.mock('next/server', () => ({
  ...jest.requireActual('next/server'),
  after: (task: () => Promise<unknown>) => {
    mockAfter.push(task());
  },
}));
jest.mock('@/lib/client-ip', () => ({
  ...jest.requireActual('@/lib/client-ip'),
  resolveTrustedClientIp: (request: Request) =>
    request.headers.get('x-test-ip'),
}));
jest.mock('@/lib/api-keys', () => ({
  ...jest.requireActual('@/lib/api-keys'),
  getBearerToken: (request: Request) =>
    request.headers.get('authorization')?.replace(/^Bearer /, '') ?? null,
}));
jest.mock('@/lib/account/auth-gate-service', () => ({
  ...jest.requireActual('@/lib/account/auth-gate-service'),
  loadCurrentAccountUser: async (id: number) =>
    jest.requireActual('./shared-artifacts-accounts').accountUser(id),
}));
jest.mock('@/lib/session-user', () => ({
  ...jest.requireActual('@/lib/session-user'),
  getCurrentSessionUser: async (request: Request) => {
    const id = Number(request.headers.get('x-test-session'));
    const user = id
      ? jest.requireActual('./shared-artifacts-accounts').accountUser(id)
      : null;
    return user ? { ok: true, user } : { ok: false, response: new Response() };
  },
  getCurrentBrowserSessionRowId: async () => 1,
}));
jest.mock('@/lib/canopy-api-auth', () => ({
  ...jest.requireActual('@/lib/canopy-api-auth'),
  getCurrentCanopyApiUser: async (request: Request) => {
    const token =
      request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
    // `csk_` is the desktop key prefix the operations route requires.
    const match = /^(?:csk_)?(key|svc)-(\d+)$/.exec(token);
    if (!match) return { ok: false, status: 401, error: 'Unauthorized' };
    return {
      ok: true,
      user: {
        id: Number(match[2]),
        apiKeyId: 1,
        apiKeySource: 'OAUTH_DESKTOP',
        isServiceAccount: match[1] === 'svc',
      },
    };
  },
}));
jest.mock('@/lib/web-core/idempotency', () => {
  const actual = jest.requireActual('@/lib/web-core/idempotency');
  const { refuse } = jest.requireActual('@/lib/web-core/operations');
  const { fakePrisma } = jest.requireActual('./fake-store');
  return {
    ...actual,
    withTransactionalIdempotency: async (
      session: { principalId: string },
      operation: { name: string; result: { parse(v: unknown): unknown } },
      key: string,
      params: Record<string, unknown>,
      run: (tx: unknown) => Promise<unknown>,
    ) => {
      const id = `${session.principalId}|${operation.name}|${key}`;
      const digest = JSON.stringify({ ...params, _meta: undefined });
      const stored = mockIdempotency.get(id);
      if (stored) {
        if (stored.digest !== digest)
          throw refuse(
            'invalid_argument',
            'The idempotency key was used with different params.',
          );
        return operation.result.parse(JSON.parse(stored.outcome));
      }
      const outcome = await fakePrisma.$transaction(run);
      // A transaction that fails after its writes ran (and their hooks).
      if (mockFailAfterRun.on) throw new Error('commit failed');
      mockIdempotency.set(id, { digest, outcome: JSON.stringify(outcome) });
      return outcome;
    },
  };
});

// Imported after the mocks.
/* eslint-disable import/first */
import { webCoreGrants } from '@/lib/web-core/manifest';
import { GET as getChatVisualFrame } from '@/app/api/v1/chat-visual-frame/route';
import { GET as getSharedArtifactFrame } from '@/app/api/v1/shared-artifact-frame/route';
import {
  CHAT_VISUAL_FRAME_PATH,
  SHARED_ARTIFACT_FRAME_PATH,
  isAllowedArtifactImage,
} from '@/lib/canopy-client/chat-visual-links';
import { callWebCoreOperation } from '@/lib/web-core/in-process';
import { WebCoreError } from '@/lib/web-core/operations';
import {
  handleSharedArtifactCard,
  handleSharedArtifactContent,
  handleSharedArtifactGenericCard,
  handleSharedArtifactOperation,
  handleSharedArtifactPoster,
  handleSharedArtifactReport,
  handleSharedArtifactUpload,
} from '@/lib/shared-artifacts/routes';
import {
  readSharedArtifactForPage,
  resolveSharedArtifactReadViewer,
} from '@/lib/shared-artifacts/reads';
import {
  sharedArtifactCardArtifactLimiter,
  sharedArtifactCardIpLimiter,
  sharedArtifactCardRenderPodLimiter,
  sharedArtifactContentReadIpLimiter,
  sharedArtifactContentReadPodLimiter,
  sharedArtifactContentReadViewerLimiter,
  sharedArtifactPublicReadArtifactLimiter,
  sharedArtifactPublicReadIpLimiter,
  sharedArtifactReportArtifactLimiter,
  sharedArtifactReportIpLimiter,
  sharedArtifactReportUserLimiter,
} from '@/lib/shared-artifacts/rate-limit';
import {
  revokeSharedArtifactGrantsOnOrganizationDeparture,
  revokeSharedArtifactGrantsOnTeamDeparture,
} from '@/lib/shared-artifacts/departure';
import { runSharedArtifactGc } from '@/lib/shared-artifacts/gc';
import {
  deliverSharedArtifactShared,
  type SharedArtifactShareNotice,
} from '@/lib/shared-artifacts/share-notify-service';
import { SHARED_ARTIFACT_SHARED_EMAIL_FIELDS } from '@/lib/shared-artifacts/share-email';
import * as artifactShareEmailsSessionRoute from '@/app/api/account/notification-preferences/artifact-share-emails/route';
import * as artifactShareEmailsV1Route from '@/app/api/v1/account/notification-preferences/artifact-share-emails/route';
import {
  sharedArtifactBudgetShortfalls,
  sharedArtifactReadBudget,
  sharedArtifactReadReservationBytes,
  sharedArtifactUploadBudget,
} from '@/lib/shared-artifacts/memory-budget';
import {
  isSharedArtifactPublicationDisabled,
  isSharedArtifactPublicLinksDisabled,
} from '@/lib/shared-artifacts/config';
import { isSharedContainerGcDisabled } from '@/lib/shared-containers/publication-config';
import { fetchSharedArtifactContent } from '@/lib/canopy-client/web-shared-artifacts-client';
import { resolveWebPdfPreviewAssets } from '@/components/remote-control/pdf-preview-assets';
import { NextRequest } from 'next/server';
import { proxy } from '@/proxy';
import {
  createSharedArtifactDataKey,
  deleteSharedArtifactObject,
  readSharedArtifactObject,
  sharedArtifactObjectKey,
  writeSharedArtifactObject,
} from '@/lib/shared-artifacts/storage';
import { resolveBrandById } from '@/lib/brand';
import { buildSharedArtifactPageMetadata } from '@/lib/shared-artifacts/link-preview';
import { fakePrisma } from './fake-store';
import { accountUser } from './shared-artifacts-accounts';
/* eslint-enable import/first */

// ---------------------------------------------------------------------------
// World
// ---------------------------------------------------------------------------

const ALICE = 1; // creator, on team 20
const BOB = 2; // teammate on team 20
const CAROL = 3; // org member, not on the team
const DAVE = 4; // org ADMIN, not on the team
const EVE = 5; // another organization only
const PAT = 6; // platform administrator, no membership
const ORG = 10;
const ALICE_PERSONAL = 11;
const OTHER_ORG = 30;
const TEAM = 20;

function seed(): void {
  fakeStore.reset();
  resetStorage();
  mockIdempotency.clear();
  mockAfter.length = 0;
  mockEmails.length = 0;
  mockRejectEmail.clear();
  mockFailAfterRun.on = false;
  // Every read cap is reset, so a case that fails or times out holding read
  // slots can't answer later cases 503.
  sharedArtifactContentReadPodLimiter.reset();
  sharedArtifactContentReadViewerLimiter.reset();
  sharedArtifactContentReadIpLimiter.reset();
  sharedArtifactCardRenderPodLimiter.reset();
  sharedArtifactUploadBudget.reset();
  sharedArtifactReadBudget.reset();
  for (const limiter of [
    sharedArtifactCardArtifactLimiter,
    sharedArtifactCardIpLimiter,
    sharedArtifactPublicReadArtifactLimiter,
    sharedArtifactPublicReadIpLimiter,
    sharedArtifactReportArtifactLimiter,
    sharedArtifactReportIpLimiter,
    sharedArtifactReportUserLimiter,
  ])
    limiter.reset();
  for (const id of [ALICE, BOB, CAROL, DAVE, EVE]) fakeStore.addUser({ id });
  fakeStore.addUser({ id: PAT, role: 'ADMIN' });
  fakeStore.addOrganization({ id: ORG });
  fakeStore.addOrganization({ id: ALICE_PERSONAL, personalOwnerUserId: ALICE });
  fakeStore.addOrganization({ id: OTHER_ORG, allowPublic: true });
  fakeStore.addMember(ORG, ALICE);
  fakeStore.addMember(ORG, BOB);
  fakeStore.addMember(ORG, CAROL);
  fakeStore.addMember(ORG, DAVE, 'ADMIN');
  fakeStore.addMember(ALICE_PERSONAL, ALICE, 'OWNER');
  fakeStore.addMember(OTHER_ORG, EVE);
  fakeStore.addTeam({ id: TEAM, organizationId: ORG, members: [ALICE, BOB] });
}

process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 7).toString('base64');
process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = 'v1';

beforeEach(() => {
  seed();
  delete process.env.CANOPY_SHARED_ARTIFACT_PUBLICATION_DISABLED;
  delete process.env.CANOPY_SHARED_ARTIFACT_PUBLIC_LINKS_DISABLED;
});

// No exercised path may ask for a client-reachable storage URL, even when
// production code would catch the refusal.
afterEach(() => expect(storage.forbidden).toEqual([]));

/** Sets a seeded account's status, as a deactivation does. */
function setStatus(userId: number, status: 'ACTIVE' | 'INACTIVE'): void {
  const user = fakeStore.t.user.find((u) => u.id === userId);
  if (!user) throw new Error(`no user ${userId}`);
  user.status = status;
}

function session(
  userId: number,
  kind: 'desktop-key' | 'browser' | 'agent-chat' = 'desktop-key',
): WebCoreSession {
  const user = accountUser(userId);
  if (user === null) throw new Error(`no user ${userId}`);
  const auth: WebCoreAuth =
    kind === 'desktop-key'
      ? { kind: 'desktop-key', userApiKeyId: 1 }
      : kind === 'browser'
        ? { kind: 'browser', sessionId: 1 }
        : { kind: 'agent-chat', chatId: 'chat-1' };
  return {
    auth,
    brandId: 'canopy',
    principalId: `user:${user.externalId}`,
    user,
    request: new Request('https://example.com'),
  };
}

const ALL = {
  ...CORE_SHARED_ARTIFACT_QUERIES,
  ...CORE_SHARED_ARTIFACT_INSTRUCTIONS,
};
type Method = keyof typeof ALL;

type Outcome =
  | { ok: true; result: any } // eslint-disable-line @typescript-eslint/no-explicit-any -- each operation's own result schema parses it
  | { ok: false; error: CanopyErrorPayload };

const serialized: string[] = [];
let keyCounter = 0;

async function call(
  userId: number,
  method: Method,
  params: Record<string, unknown>,
  kind: 'desktop-key' | 'browser' | 'agent-chat' = 'desktop-key',
  key?: string,
): Promise<Outcome> {
  const definition = ALL[method];
  const withKey =
    definition.idempotency === 'keyed'
      ? { ...params, _meta: { idempotencyKey: key ?? `k-${++keyCounter}` } }
      : params;
  try {
    const result = await callWebCoreOperation(
      session(userId, kind),
      method,
      withKey,
      definition.result,
    );
    serialized.push(JSON.stringify(result));
    return { ok: true, result };
  } catch (error) {
    if (error instanceof WebCoreError) {
      serialized.push(JSON.stringify(error.payload));
      return { ok: false, error: error.payload };
    }
    throw error;
  }
}

function ok(outcome: Outcome) {
  if (!outcome.ok)
    throw new Error(`expected success, got ${JSON.stringify(outcome.error)}`);
  return outcome.result;
}

function refusal(outcome: Outcome): { kind: string; code?: string } {
  if (outcome.ok)
    throw new Error(
      `expected a refusal, got ${JSON.stringify(outcome.result)}`,
    );
  return {
    kind: outcome.error.kind,
    ...(outcome.error.code ? { code: outcome.error.code } : {}),
  };
}

const code = (name: string) => `core.sharedArtifact.${name}`;

const HTML = Buffer.from('<!doctype html><p>Hello</p>');
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function uploadRequest(
  uploadPath: string,
  bytes: Buffer,
  token: string,
  length = bytes.byteLength,
) {
  return new Request(`https://example.com${uploadPath}`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${token}`,
      'content-length': String(length),
    },
    body: new Uint8Array(bytes),
  });
}

async function stage(
  userId: number,
  bytes: Buffer,
  target: Record<string, unknown> = { type: 'new' },
  extra: Record<string, unknown> = {},
) {
  return call(userId, 'core.sharedArtifact.stage', {
    target,
    kind: 'html',
    mediaType: 'text/html',
    byteLength: bytes.byteLength,
    sha256: sha(bytes),
    ...extra,
  });
}

async function upload(
  userId: number,
  bytes: Buffer,
  target?: Record<string, unknown>,
) {
  const staged = ok(await stage(userId, bytes, target)).upload;
  const id = staged.uploadPath.split('/').at(-1);
  const response = await handleSharedArtifactUpload(
    uploadRequest(staged.uploadPath, bytes, `key-${userId}`),
    id,
  );
  expect(response.status).toBe(204);
  return staged;
}

type Audience =
  | { scope: 'private' }
  | { scope: 'team'; teamId: string }
  | { scope: 'organization'; organizationId: string };
const TEAM_AUDIENCE: Audience = { scope: 'team', teamId: uuidFor('t', TEAM) };
const ORG_AUDIENCE: Audience = {
  scope: 'organization',
  organizationId: uuidFor('o', ORG),
};
const PRIVATE: Audience = { scope: 'private' };

async function publish(userId: number, audience: Audience, bytes = HTML) {
  const staged = await upload(userId, bytes);
  return ok(
    await call(userId, 'core.sharedArtifact.commit', {
      uploadId: staged.id,
      mode: { type: 'create', title: 'Report', audience },
    }),
  ).artifact;
}

function contentRequest(
  artifactId: string,
  headers: Record<string, string> = {},
) {
  return new Request(
    `https://example.com${sharedArtifactContentPath(artifactId)}`,
    { headers },
  );
}

async function content(
  artifactId: string,
  headers: Record<string, string> = {},
) {
  const response = await handleSharedArtifactContent(
    contentRequest(artifactId, headers),
    artifactId,
  );
  await Promise.all(mockAfter.splice(0));
  // Take the body so the route frees its read slot (32 per module), then
  // hand it back for the tests that read it.
  if (response.body === null) return response;
  const bytes = new Uint8Array(await response.arrayBuffer());
  return new Response(bytes, {
    status: response.status,
    headers: response.headers,
  });
}

/**
 * The route's own response with its body unread, so its read slots stay
 * held until the test reads or cancels it (CAN-8014's per-viewer caps).
 */
async function openContent(
  artifactId: string,
  headers: Record<string, string> = {},
) {
  const response = await handleSharedArtifactContent(
    contentRequest(artifactId, headers),
    artifactId,
  );
  await Promise.all(mockAfter.splice(0));
  return response;
}

/** The object key of an artifact's revision. */
function objectKeyOf(artifactId: string): string {
  const revision = fakeStore.t.sharedArtifactRevision.find(
    (r) => r.artifactId === artifactRow(artifactId).id,
  );
  if (typeof revision?.objectKey !== 'string')
    throw new Error('no revision object key');
  return revision.objectKey;
}

function artifactRow(id: string) {
  const row = fakeStore.t.sharedArtifact.find((a) => a.externalId === id);
  if (!row) throw new Error('no artifact row');
  return row;
}

function setOrgPublic(allowed: boolean) {
  const config = fakeStore.t.organizationConfig.find(
    (c) => c.organizationId === ORG,
  );
  if (config) config.allowPublicArtifactSharing = allowed;
}

// ---------------------------------------------------------------------------
// Access matrix
// ---------------------------------------------------------------------------

describeOnEveryBackend('access matrix', () => {
  it('answers get, list and canTakedown per caller for a team artifact', async () => {
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    const cases: [
      number,
      'manager' | 'reader' | 'platform' | 'none',
      boolean,
    ][] = [
      [ALICE, 'manager', false],
      [BOB, 'reader', false],
      [CAROL, 'none', false],
      [DAVE, 'manager', true],
      [EVE, 'none', false],
      [PAT, 'platform', true],
    ];
    for (const [user, expected, canTakedown] of cases) {
      const got = await call(user, 'core.sharedArtifact.get', {
        artifactId: artifact.id,
      });
      if (expected === 'none') {
        expect(refusal(got)).toEqual({ kind: 'not_found' });
        continue;
      }
      const result = ok(got);
      expect(result.artifact.permissions.canEdit).toBe(expected === 'manager');
      expect(result.artifact.permissions.canTakedown).toBe(canTakedown);
      expect('viewCounts' in result.artifact).toBe(expected === 'manager');
      expect('revisions' in result).toBe(expected === 'manager');
    }
  });

  it('serves a public artifact to signed-in non-members with every permission false, and pauses it', async () => {
    const artifact = await publish(ALICE, PRIVATE);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: artifact.id,
        public: true,
      }),
    );
    const viewed = ok(
      await call(EVE, 'core.sharedArtifact.get', { artifactId: artifact.id }),
    );
    expect(
      Object.values(viewed.artifact.permissions).every((v) => v === false),
    ).toBe(true);
    expect(viewed.artifact.viewCounts).toBeUndefined();

    process.env.CANOPY_SHARED_ARTIFACT_PUBLIC_LINKS_DISABLED = 'true';
    expect(
      refusal(
        await call(EVE, 'core.sharedArtifact.get', { artifactId: artifact.id }),
      ),
    ).toEqual({ kind: 'not_found' });
    const paused = ok(
      await call(ALICE, 'core.sharedArtifact.get', { artifactId: artifact.id }),
    );
    expect(paused.artifact.public.enabled).toBe(true);
    expect(paused.artifact.publicSharingAllowed).toBe(false);
    delete process.env.CANOPY_SHARED_ARTIFACT_PUBLIC_LINKS_DISABLED;
    expect(
      (await call(EVE, 'core.sharedArtifact.get', { artifactId: artifact.id }))
        .ok,
    ).toBe(true);
  });

  it('pauses an org public link when the org setting is off and resumes it', async () => {
    setOrgPublic(true);
    const artifact = await publish(ALICE, ORG_AUDIENCE);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: artifact.id,
        public: true,
      }),
    );
    expect((await content(artifact.id)).status).toBe(200);
    setOrgPublic(false);
    expect((await content(artifact.id)).status).toBe(404);
    expect(artifactRow(artifact.id).isPublic).toBe(true);
    setOrgPublic(true);
    expect((await content(artifact.id)).status).toBe(200);
  });

  it('reads a tombstoned organization and its public links as not_found', async () => {
    setOrgPublic(true);
    const artifact = await publish(ALICE, ORG_AUDIENCE);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: artifact.id,
        public: true,
      }),
    );
    const org = fakeStore.t.organization.find((o) => o.id === ORG);
    if (org) org.deletedAt = new Date();
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.get', {
          artifactId: artifact.id,
        }),
      ),
    ).toEqual({ kind: 'not_found' });
    expect((await content(artifact.id)).status).toBe(404);
  });

  it('ends a departed creator’s rights', async () => {
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    fakeStore.t.organizationTeamUser = fakeStore.t.organizationTeamUser.filter(
      (m) => m.userId !== ALICE,
    );
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.get', {
          artifactId: artifact.id,
        }),
      ),
    ).toEqual({ kind: 'not_found' });
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.setPublic', {
          artifactId: artifact.id,
          public: false,
        }),
      ),
    ).toEqual({ kind: 'not_found' });
  });

  it('keeps every listed item readable and never leaks another organization', async () => {
    setOrgPublic(true);
    const team = await publish(ALICE, TEAM_AUDIENCE);
    const org = await publish(BOB, ORG_AUDIENCE);
    const mine = await publish(ALICE, PRIVATE);
    ok(
      await call(BOB, 'core.sharedArtifact.setPublic', {
        artifactId: org.id,
        public: true,
      }),
    );
    const other = await publish(EVE, {
      scope: 'organization',
      organizationId: uuidFor('o', OTHER_ORG),
    });
    const views: [number, string, string | undefined][] = [];
    for (const user of [ALICE, BOB, CAROL, DAVE, EVE, PAT])
      for (const view of ['mine', 'sharedWithMe'])
        views.push([user, view, undefined]);
    views.push([DAVE, 'organizationPublic', uuidFor('o', ORG)]);
    for (const [user, view, organizationId] of views) {
      const listed = ok(
        await call(
          user,
          'core.sharedArtifact.list',
          { view, ...(organizationId ? { organizationId } : {}) },
          'browser',
        ),
      ).artifacts;
      for (const item of listed) {
        expect(
          (await call(user, 'core.sharedArtifact.get', { artifactId: item.id }))
            .ok,
        ).toBe(true);
        if (user !== EVE) expect(item.id).not.toBe(other.id);
      }
      if (view === 'sharedWithMe') {
        // P11: the caller's own artifacts are in mine, never sharedWithMe.
        expect(
          listed.every(
            (item: { createdBy: { userId: string } }) =>
              item.createdBy.userId !== uuidFor('u', user),
          ),
        ).toBe(true);
      }
    }
    const aliceMine = ok(
      await call(ALICE, 'core.sharedArtifact.list', { view: 'mine' }),
    ).artifacts.map((a: { id: string }) => a.id);
    expect(aliceMine.sort()).toEqual([team.id, mine.id].sort());
    expect(
      ok(
        await call(BOB, 'core.sharedArtifact.list', { view: 'sharedWithMe' }),
      ).artifacts.map((a: { id: string }) => a.id),
    ).toEqual([team.id]);
    expect(
      refusal(
        await call(CAROL, 'core.sharedArtifact.list', {
          view: 'organizationPublic',
          organizationId: uuidFor('o', ORG),
        }),
      ),
    ).toEqual({ kind: 'not_found' });
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.list', {
          view: 'mine',
          organizationId: uuidFor('o', ORG),
        }),
      ),
    ).toEqual({ kind: 'invalid_argument' });
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.list', {
          view: 'mine',
          cursor: 'not-a-cursor',
        }),
      ),
    ).toEqual({ kind: 'invalid_argument' });
  });

  it('gives agent sessions no grant, browser sessions no writer, and answers capability_unavailable to a guest', async () => {
    const agentGrants = webCoreGrants(`user:${uuidFor('u', ALICE)}`, {
      kind: 'agent-chat',
      chatId: 'c',
    });
    expect(
      [...agentGrants].some((grant) =>
        grant.startsWith('core.sharedArtifact.'),
      ),
    ).toBe(false);
    for (const kind of ['browser', 'desktop-key'] as const) {
      const grants = webCoreGrants(
        `user:${uuidFor('u', ALICE)}`,
        kind === 'browser' ? { kind, sessionId: 1 } : { kind, userApiKeyId: 1 },
      );
      expect(
        ['read', 'write', 'moderate'].every((g) =>
          grants.has(`core.sharedArtifact.${g}`),
        ),
      ).toBe(true);
    }
    expect(
      refusal(
        await call(
          ALICE,
          'core.sharedArtifact.get',
          { artifactId: uuidFor('u', 1) },
          'agent-chat',
        ),
      ),
    ).toEqual({ kind: 'permission_denied' });
    expect(
      refusal(
        await stage(ALICE, HTML).then(() =>
          call(
            ALICE,
            'core.sharedArtifact.stage',
            {
              target: { type: 'new' },
              kind: 'html',
              mediaType: 'text/html',
              byteLength: 1,
              sha256: sha(Buffer.from('a')),
            },
            'browser',
          ),
        ),
      ),
    ).toEqual({ kind: 'capability_unavailable' });
    fakeStore.addUser({ id: 50, isAnonymous: true });
    expect(
      refusal(await call(50, 'core.sharedArtifact.list', { view: 'mine' })),
    ).toEqual({ kind: 'capability_unavailable' });
  });

  it('serves platform administrators any artifact with only canTakedown (P3), and lists none of it', async () => {
    const artifact = await publish(ALICE, PRIVATE);
    const result = ok(
      await call(PAT, 'core.sharedArtifact.get', { artifactId: artifact.id }),
    );
    expect(result.artifact.permissions).toEqual({
      canEdit: false,
      canChangeAudience: false,
      canSetPublic: false,
      canUnshare: false,
      canViewAnalytics: false,
      canTakedown: true,
    });
    expect(result.revisions).toBeUndefined();
    expect(
      ok(await call(PAT, 'core.sharedArtifact.list', { view: 'sharedWithMe' }))
        .artifacts,
    ).toEqual([]);
    expect(
      (await content(artifact.id, { 'x-test-session': String(PAT) })).status,
    ).toBe(200);
    expect(artifactRow(artifact.id).viewCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Takedown (P1, P2)
// ---------------------------------------------------------------------------

describeOnEveryBackend('takedown', () => {
  const takeDown = (user: number, id: string, key?: string) =>
    call(
      user,
      'core.sharedArtifact.takedown',
      { artifactId: id, action: { type: 'take_down', reason: 'spam' } },
      'browser',
      key,
    );
  const restore = (user: number, id: string) =>
    call(
      user,
      'core.sharedArtifact.takedown',
      { artifactId: id, action: { type: 'restore' } },
      'browser',
    );

  it('holds every row of the authority table', async () => {
    setOrgPublic(true);
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: artifact.id,
        public: true,
      }),
    );
    // Neither platform nor org admin: not_found, even for a reader.
    expect(refusal(await takeDown(BOB, artifact.id))).toEqual({
      kind: 'not_found',
    });
    expect(refusal(await takeDown(ALICE, artifact.id))).toEqual({
      kind: 'not_found',
    });

    expect(
      ok(await takeDown(DAVE, artifact.id)).artifact.takedown?.reason,
    ).toBe('spam');
    expect(artifactRow(artifact.id).takedownAuthority).toBe('ORGANIZATION');
    ok(await takeDown(DAVE, artifact.id)); // unchanged
    expect(
      refusal(
        await call(BOB, 'core.sharedArtifact.get', { artifactId: artifact.id }),
      ),
    ).toEqual({ kind: 'not_found' });
    expect((await content(artifact.id)).status).toBe(404);
    expect(
      ok(
        await call(ALICE, 'core.sharedArtifact.get', {
          artifactId: artifact.id,
        }),
      ).artifact.takedown,
    ).not.toBeNull();

    ok(await restore(DAVE, artifact.id));
    expect(artifactRow(artifact.id).takedownAuthority).toBeNull();
    expect((await content(artifact.id)).status).toBe(200); // restore resumes the link

    ok(await takeDown(DAVE, artifact.id));
    ok(await takeDown(PAT, artifact.id)); // raised
    expect(artifactRow(artifact.id).takedownAuthority).toBe('PLATFORM');
    expect(
      ok(
        await call(DAVE, 'core.sharedArtifact.get', {
          artifactId: artifact.id,
        }),
      ).artifact.permissions.canTakedown,
    ).toBe(false);
    expect(refusal(await restore(DAVE, artifact.id))).toEqual({
      kind: 'failed_precondition',
      code: code('takenDown'),
    });
    ok(await restore(PAT, artifact.id));
    expect(artifactRow(artifact.id).takenDownAt).toBeNull();
    ok(await restore(PAT, artifact.id)); // live: unchanged
    ok(await takeDown(PAT, artifact.id));
    expect(artifactRow(artifact.id).takedownAuthority).toBe('PLATFORM');
  });

  it('refuses writes on a taken-down artifact except unshare and setPublic(false)', async () => {
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    const grant = ok(
      await call(ALICE, 'core.sharedArtifact.grant.create', {
        artifactId: artifact.id,
        automation: { id: 'a1', label: 'Nightly' },
      }),
    ).grant;
    const staged = await upload(ALICE, HTML, {
      type: 'revision',
      artifactId: artifact.id,
    });
    const grantUpload = ok(
      await stage(ALICE, HTML, {
        type: 'revision',
        artifactId: artifact.id,
        grantId: grant.id,
      }),
    ).upload;
    ok(await takeDown(DAVE, artifact.id));
    const takenDown = { kind: 'failed_precondition', code: code('takenDown') };
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.commit', {
          uploadId: staged.id,
          mode: { type: 'revise' },
        }),
      ),
    ).toEqual(takenDown);
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.republish', {
          artifactId: artifact.id,
          grantId: grant.id,
          uploadId: grantUpload.id,
          automationId: 'a1',
        }),
      ),
    ).toEqual(takenDown);
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.updateAudience', {
          artifactId: artifact.id,
          audience: ORG_AUDIENCE,
        }),
      ),
    ).toEqual(takenDown);
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.setPublic', {
          artifactId: artifact.id,
          public: true,
        }),
      ),
    ).toEqual(takenDown);
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.grant.create', {
          artifactId: artifact.id,
          automation: { id: 'a2', label: 'Other' },
        }),
      ),
    ).toEqual(takenDown);
    expect(
      refusal(
        await stage(ALICE, HTML, { type: 'revision', artifactId: artifact.id }),
      ),
    ).toEqual(takenDown);
    expect(
      ok(
        await call(ALICE, 'core.sharedArtifact.setPublic', {
          artifactId: artifact.id,
          public: false,
        }),
      ).artifact.public.enabled,
    ).toBe(false);
    expect(
      ok(
        await call(ALICE, 'core.sharedArtifact.grant.revoke', {
          artifactId: artifact.id,
          grantId: grant.id,
        }),
      ).grant.revokedAt,
    ).not.toBeNull();
    expect(
      ok(
        await call(ALICE, 'core.sharedArtifact.unshare', {
          artifactId: artifact.id,
        }),
      ),
    ).toEqual({ unshared: true });
  });
});

// ---------------------------------------------------------------------------
// Content route
// ---------------------------------------------------------------------------

describeOnEveryBackend('content route', () => {
  const INERT = {
    'content-type': 'application/octet-stream',
    'x-content-type-options': 'nosniff',
    'content-disposition': 'attachment',
    'content-security-policy': 'sandbox',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-robots-tag': 'noindex',
  };
  const expectInert = (response: Response) => {
    for (const [name, value] of Object.entries(INERT))
      expect(response.headers.get(name)).toBe(value);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  };

  it('serves inert bytes, 304 on a matching ETag, and counts views', async () => {
    const artifact = await publish(ALICE, PRIVATE);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: artifact.id,
        public: true,
      }),
    );
    const first = await content(artifact.id, { 'x-test-ip': '203.0.113.1' });
    expect(first.status).toBe(200);
    expectInert(first);
    expect(first.headers.get(SHARED_ARTIFACT_MEDIA_TYPE_HEADER)).toBe(
      'text/html',
    );
    expect(Buffer.from(await first.arrayBuffer())).toEqual(HTML);
    const etag = first.headers.get('etag') ?? '';
    expect(etag).toBe(`"${sha(HTML)}"`);
    const cached = await content(artifact.id, {
      'x-test-ip': '203.0.113.1',
      'if-none-match': etag,
    });
    expect(cached.status).toBe(304);
    expectInert(cached);
    await content(artifact.id, { 'x-test-ip': '203.0.113.2' });
    await content(artifact.id, { 'x-test-session': String(ALICE) }); // the editor: not a view
    expect(artifactRow(artifact.id).viewCount).toBe(3);
    expect(artifactRow(artifact.id).uniqueViewCount).toBe(2);
    const missing = await content(uuidFor('u', 999));
    expect(missing.status).toBe(404);
    expectInert(missing);
  });

  it('refuses a document fetch before any lookup and limits public reads without a storage call', async () => {
    const artifact = await publish(ALICE, PRIVATE);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: artifact.id,
        public: true,
      }),
    );
    const forged = await content(artifact.id, { 'sec-fetch-dest': 'document' });
    expect(forged.status).toBe(403);
    expectInert(forged);
    for (let i = 0; i < 600; i += 1)
      sharedArtifactPublicReadArtifactLimiter.consume(
        `artifact:${artifact.id}`,
      );
    const reads = storage.reads;
    const limited = await content(artifact.id, { 'x-test-ip': '203.0.113.9' });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(storage.reads).toBe(reads);
  });

  it('answers 503 for a missing object and survives a failing view write', async () => {
    const artifact = await publish(ALICE, PRIVATE);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: artifact.id,
        public: true,
      }),
    );
    fakeStore.failViewWrites = true;
    expect(
      (await content(artifact.id, { 'x-test-ip': '203.0.113.1' })).status,
    ).toBe(200);
    await deleteSharedArtifactObject(objectKeyOf(artifact.id));
    const broken = await content(artifact.id);
    expect(broken.status).toBe(503);
    expectInert(broken);
  });

  async function publicArtifact() {
    const artifact = await publish(ALICE, PRIVATE);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: artifact.id,
        public: true,
      }),
    );
    return artifact;
  }

  it('caps one viewer at 4 concurrent reads until a body is read or cancelled; HEAD holds none', async () => {
    const pub = await publicArtifact();
    const other = await publicArtifact();
    const team = await publish(ALICE, TEAM_AUDIENCE);
    const bob = { 'x-test-session': String(BOB) };
    // A signed-in viewer is keyed by the user, across artifacts.
    const held: Response[] = [];
    for (const id of [pub.id, team.id, other.id, pub.id]) {
      const response = await openContent(id, bob);
      expect(response.status).toBe(200);
      held.push(response);
    }
    const reads = storage.reads;
    const capped = await openContent(team.id, bob);
    expect(capped.status).toBe(429);
    expect(capped.headers.get('retry-after')).toBe('1');
    expectInert(capped);
    expect(storage.reads).toBe(reads); // refused before decryption
    const head = await handleSharedArtifactContent(
      new Request(`https://example.com${sharedArtifactContentPath(pub.id)}`, {
        method: 'HEAD',
        headers: bob,
      }),
      pub.id,
    );
    expect(head.status).toBe(200);
    // Another viewer has a cap of its own.
    const carol = await openContent(pub.id, {
      'x-test-session': String(CAROL),
    });
    expect(carol.status).toBe(200);
    held.push(carol);
    // Taking the last chunk frees the slot, and so does cancelling.
    await held.shift()?.arrayBuffer();
    const afterRead = await openContent(pub.id, bob);
    expect(afterRead.status).toBe(200);
    held.push(afterRead);
    expect((await openContent(pub.id, bob)).status).toBe(429);
    await held.shift()?.body?.cancel();
    const afterCancel = await openContent(pub.id, bob);
    expect(afterCancel.status).toBe(200);
    held.push(afterCancel);
    // Signed out: keyed by the client IP with the artifact.
    const ip = { 'x-test-ip': '203.0.113.7' };
    for (let i = 0; i < 4; i += 1) {
      const response = await openContent(pub.id, ip);
      expect(response.status).toBe(200);
      held.push(response);
    }
    expect((await openContent(pub.id, ip)).status).toBe(429);
    for (const [id, headers] of [
      [other.id, ip],
      [pub.id, { 'x-test-ip': '203.0.113.8' }],
    ] as const) {
      const response = await openContent(id, headers);
      expect(response.status).toBe(200);
      held.push(response);
    }
    await Promise.all(held.map((response) => response.body?.cancel()));
  });

  it('caps one signed-out IP at 8 reads across artifacts; an unresolved IP gets only the per-artifact cap', async () => {
    const links = [
      await publicArtifact(),
      await publicArtifact(),
      await publicArtifact(),
    ];
    const ip = { 'x-test-ip': '203.0.113.20' };
    const held: Response[] = [];
    for (const link of links.slice(0, 2))
      for (let i = 0; i < 4; i += 1) {
        const response = await openContent(link.id, ip);
        expect(response.status).toBe(200);
        held.push(response);
      }
    // A third link buys no more slots, and the refusal frees its artifact
    // slot, so the same IP's next read on it is still refused by the IP cap.
    const reads = storage.reads;
    expect((await openContent(links[2].id, ip)).status).toBe(429);
    expect((await openContent(links[2].id, ip)).status).toBe(429);
    expect(storage.reads).toBe(reads);
    await held.shift()?.body?.cancel();
    const freed = await openContent(links[2].id, ip);
    expect(freed.status).toBe(200);
    held.push(freed);
    // No resolvable IP: 4 per artifact under one shared key, no IP-wide cap.
    for (const link of links)
      for (let i = 0; i < 4; i += 1) {
        const response = await openContent(link.id);
        expect(response.status).toBe(200);
        held.push(response);
      }
    expect((await openContent(links[0].id)).status).toBe(429);
    await Promise.all(held.map((response) => response.body?.cancel()));
  });

  it('frees a viewer slot when the cutoff fails an unread body', async () => {
    const pub = await publicArtifact();
    const bob = { 'x-test-session': String(BOB) };
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    try {
      for (let i = 0; i < 4; i += 1)
        expect((await openContent(pub.id, bob)).status).toBe(200);
      expect((await openContent(pub.id, bob)).status).toBe(429);
      jest.advanceTimersByTime(3 * 60_000);
      const freed = await openContent(pub.id, bob);
      expect(freed.status).toBe(200);
      await freed.body?.cancel();
    } finally {
      jest.advanceTimersByTime(3 * 60_000);
      jest.useRealTimers();
    }
  });

  it('restarts the read cutoff on each chunk taken, and still cuts off a reader that stalls or drips (CAN-8014)', async () => {
    // 2 MiB: 32 chunks, held at most 3 minutes plus a second per 16 KiB.
    const bytes = Buffer.from(
      `<!doctype html><p>${'a'.repeat(2 * 1024 * 1024 - 22)}</p>`,
    );
    const ceilingMs = 3 * 60_000 + 128 * 1000;
    const pub = await publish(ALICE, PRIVATE, bytes);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: pub.id,
        public: true,
      }),
    );
    const bob = { 'x-test-session': String(BOB) };
    const reader = async () => {
      const response = await openContent(pub.id, bob);
      expect(response.status).toBe(200);
      const opened = response.body?.getReader();
      if (opened === undefined) throw new Error('no body');
      return opened;
    };
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    try {
      // A slow reader still taking chunks is not cut off at 3 minutes.
      const slow = await reader();
      const taken: Uint8Array[] = [];
      for (;;) {
        const { done, value } = await slow.read();
        if (done) break;
        taken.push(value);
        if (taken.length <= 4) jest.advanceTimersByTime(60_000);
      }
      expect(Buffer.concat(taken)).toEqual(bytes);
      // A reader that stops for the idle cutoff is failed.
      const stalled = await reader();
      expect((await stalled.read()).done).toBe(false);
      jest.advanceTimersByTime(3 * 60_000);
      await expect(stalled.read()).rejects.toThrow();
      // A reader that drips a chunk every 2 minutes is failed at the ceiling.
      // Its last pull is under 2 minutes before the ceiling, so only the
      // ceiling can fail it.
      const drip = await reader();
      expect((await drip.read()).done).toBe(false);
      let elapsed = 0;
      while (elapsed + 2 * 60_000 < ceilingMs) {
        jest.advanceTimersByTime(2 * 60_000);
        elapsed += 2 * 60_000;
        expect((await drip.read()).done).toBe(false);
      }
      jest.advanceTimersByTime(ceilingMs - elapsed);
      await expect(drip.read()).rejects.toThrow();
      // Both cut-off reads freed their slots.
      const held: Response[] = [];
      for (let i = 0; i < 4; i += 1) {
        const response = await openContent(pub.id, bob);
        expect(response.status).toBe(200);
        held.push(response);
      }
      await Promise.all(held.map((response) => response.body?.cancel()));
    } finally {
      jest.advanceTimersByTime(ceilingMs);
      jest.useRealTimers();
    }
  });

  it('takes no pod or viewer read slot for HEAD, and frees both when a read is cancelled (CAN-8014)', async () => {
    const pub = await publicArtifact();
    const bob = { 'x-test-session': String(BOB) };
    const head = async (headers: Record<string, string>) =>
      handleSharedArtifactContent(
        new Request(`https://example.com${sharedArtifactContentPath(pub.id)}`, {
          method: 'HEAD',
          headers,
        }),
        pub.id,
      );
    // More HEADs than the viewer's cap of 4, then all 4 of its reads.
    for (let i = 0; i < 6; i += 1) expect((await head(bob)).status).toBe(200);
    const bobReads: Response[] = [];
    for (let i = 0; i < 4; i += 1) {
      const response = await openContent(pub.id, bob);
      expect(response.status).toBe(200);
      bobReads.push(response);
    }
    // Seven more viewers fill the pod's 32 read slots.
    const held: Response[] = [];
    for (let ip = 1; ip <= 7; ip += 1)
      for (let i = 0; i < 4; i += 1) {
        const response = await openContent(pub.id, {
          'x-test-ip': `198.51.100.${ip}`,
        });
        expect(response.status).toBe(200);
        held.push(response);
      }
    const fresh = { 'x-test-ip': '198.51.100.99' };
    const full = await openContent(pub.id, fresh);
    expect(full.status).toBe(503);
    expect(full.headers.get('retry-after')).toBe('1');
    for (let i = 0; i < 6; i += 1) {
      const answered = await head(fresh);
      expect(answered.status).toBe(200);
      expect(answered.headers.get('content-length')).toBe(
        String(HTML.byteLength),
      );
    }
    expect((await openContent(pub.id, fresh)).status).toBe(503);
    // One cancelled read frees its pod slot and its viewer slot: Bob reads
    // again at his cap on a full pod, and nobody else gets in after him.
    await bobReads.shift()?.body?.cancel();
    const again = await openContent(pub.id, bob);
    expect(again.status).toBe(200);
    bobReads.push(again);
    expect((await openContent(pub.id, fresh)).status).toBe(503);
    await Promise.all(
      [...bobReads, ...held].map((response) => response.body?.cancel()),
    );
  });

  it('bounds the plaintext a pod holds for reads in bytes, before any storage read (CAN-8014)', async () => {
    const big = Buffer.from(
      `<!doctype html><p>${'b'.repeat(MAX_SHARED_ARTIFACT_BYTES - 22)}</p>`,
    );
    expect(big.byteLength).toBe(MAX_SHARED_ARTIFACT_BYTES);
    const pub = await publish(ALICE, PRIVATE, big);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: pub.id,
        public: true,
      }),
    );
    // Ten 8 MiB reads fit the pod's read budget, well under its 32 slots.
    // Nine are reserved directly, so the case decrypts 8 MiB twice, not
    // eleven times: holding ten real bodies timed out on a busy runner.
    const perRead = sharedArtifactReadReservationBytes(big.byteLength);
    const releases: (() => void)[] = [];
    for (let i = 0; i < 9; i += 1) {
      const reservation = sharedArtifactReadBudget.reserve('pod', perRead);
      if (!reservation.ok) throw new Error(`read ${i + 1} of ten was refused`);
      releases.push(reservation.release);
    }
    const held: Response[] = [];
    const tenth = await openContent(pub.id, { 'x-test-ip': '192.0.2.1' });
    expect(tenth.status).toBe(200);
    held.push(tenth);
    // A client IP at seven of its eight slots (four on one small link, three
    // on another) is refused the eleventh, before any storage read.
    const small = await publicArtifact();
    const other = await publicArtifact();
    const viewer = { 'x-test-ip': '192.0.2.3' };
    for (const [artifactId, count] of [
      [small.id, 4],
      [other.id, 3],
    ] as const)
      for (let i = 0; i < count; i += 1) {
        const response = await openContent(artifactId, viewer);
        expect(response.status).toBe(200);
        held.push(response);
      }
    const reads = storage.reads;
    const over = await openContent(pub.id, viewer);
    expect(over.status).toBe(503);
    expect(over.headers.get('retry-after')).toBe('1');
    expectInert(over);
    expect(storage.reads).toBe(reads);
    // The refusal released the IP slot it took, and a small read still fits
    // beside the big ones.
    const fits = await openContent(other.id, viewer);
    expect(fits.status).toBe(200);
    held.push(fits);
    releases.shift()?.();
    const freed = await openContent(pub.id, { 'x-test-ip': '192.0.2.4' });
    expect(freed.status).toBe(200);
    expect((await freed.arrayBuffer()).byteLength).toBe(big.byteLength);
    await Promise.all(held.map((response) => response.body?.cancel()));
    for (const release of releases) release();
  });

  it('never gives a signed-in viewer less than a signed-out one (P13)', async () => {
    const pub = await publish(ALICE, PRIVATE);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: pub.id,
        public: true,
      }),
    );
    const team = await publish(ALICE, TEAM_AUDIENCE);
    fakeStore.addUser({ id: 50, isAnonymous: true });
    fakeStore.addUser({ id: 51, status: 'INACTIVE' });
    for (const viewer of [51, 50]) {
      expect(
        (await content(pub.id, { 'x-test-session': String(viewer) })).status,
      ).toBe(200);
      expect(
        (await content(team.id, { 'x-test-session': String(viewer) })).status,
      ).toBe(404);
    }
    setStatus(BOB, 'INACTIVE');
    expect(
      await readSharedArtifactForPage(
        await resolveSharedArtifactReadViewer(accountUser(BOB)),
        team.id,
      ),
    ).toBeNull();
    const page = await readSharedArtifactForPage(null, pub.id);
    expect(page?.permissions.canEdit).toBe(false);
    // A publisher whose account is no longer active ends signed-out reads (P5).
    setStatus(ALICE, 'INACTIVE');
    expect((await content(pub.id)).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Web content client (CAN-8014)
// ---------------------------------------------------------------------------

describeOnEveryBackend('web content client', () => {
  /** The web client's fetch, answered by the real content route as `headers`. */
  function viaRoute(headers: Record<string, string>) {
    const calls: string[] = [];
    const fetchImpl = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const path = String(input);
      calls.push(path);
      const artifactId = path.split('/').at(-2) ?? '';
      const response = await handleSharedArtifactContent(
        new Request(`https://example.com${path}`, { ...init, headers }),
        artifactId,
      );
      await Promise.all(mockAfter.splice(0));
      return response;
    };
    return { calls, fetchImpl };
  }

  async function publicLink() {
    const artifact = await publish(ALICE, PRIVATE);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: artifact.id,
        public: true,
      }),
    );
    return artifact;
  }

  async function holdFour(artifactId: string, headers: Record<string, string>) {
    const held: Response[] = [];
    for (let i = 0; i < 4; i += 1) {
      const response = await openContent(artifactId, headers);
      expect(response.status).toBe(200);
      held.push(response);
    }
    return held;
  }

  it('waits as Retry-After asks on a 429 and reads once a slot frees', async () => {
    const pub = await publicLink();
    const bob = { 'x-test-session': String(BOB) };
    const held = await holdFour(pub.id, bob);
    const { calls, fetchImpl } = viaRoute(bob);
    const waits: number[] = [];
    const read = await fetchSharedArtifactContent(
      pub.id,
      new AbortController().signal,
      fetchImpl,
      async (ms) => {
        waits.push(ms);
        await held.shift()?.body?.cancel();
      },
      () => 0,
    );
    expect(Buffer.from(read.bytes)).toEqual(HTML);
    expect(read.mediaType).toBe('text/html');
    expect(calls).toHaveLength(2);
    // Retry-After: 1, never sooner than the first backoff step.
    expect(waits).toEqual([1_000]);
    await Promise.all(held.map((response) => response.body?.cancel()));
  });

  it('retries a refused read at most twice with growing backoff, then fails as before', async () => {
    const pub = await publicLink();
    const bob = { 'x-test-session': String(BOB) };
    const held = await holdFour(pub.id, bob);
    const capped = viaRoute(bob);
    const waits: number[] = [];
    await expect(
      fetchSharedArtifactContent(
        pub.id,
        new AbortController().signal,
        capped.fetchImpl,
        async (ms) => {
          waits.push(ms);
        },
        () => 0,
      ),
    ).rejects.toMatchObject({ kind: 'resource_exhausted' });
    expect(capped.calls).toHaveLength(3);
    expect(waits).toEqual([1_000, 2_000]);
    await Promise.all(held.map((response) => response.body?.cancel()));
    // A 503 that names no Retry-After (a storage failure) is not retried.
    await deleteSharedArtifactObject(objectKeyOf(pub.id));
    const broken = viaRoute(bob);
    await expect(
      fetchSharedArtifactContent(
        pub.id,
        new AbortController().signal,
        broken.fetchImpl,
        async (ms) => {
          waits.push(ms);
        },
      ),
    ).rejects.toMatchObject({ kind: 'unavailable' });
    expect(broken.calls).toHaveLength(1);
    expect(waits).toEqual([1_000, 2_000]);
  });

  it('spreads retry waits with jitter above what Retry-After asks (CAN-8220)', async () => {
    const busy = async () =>
      new Response(null, { status: 429, headers: { 'retry-after': '1' } });
    async function waitsWith(random: () => number): Promise<number[]> {
      const waits: number[] = [];
      await expect(
        fetchSharedArtifactContent(
          uuidFor('u', 991),
          new AbortController().signal,
          busy,
          async (ms) => {
            waits.push(ms);
          },
          random,
        ),
      ).rejects.toMatchObject({ kind: 'resource_exhausted' });
      return waits;
    }
    // Viewers refused at once retry apart, never sooner than asked, and
    // the spread is bounded.
    const low = await waitsWith(() => 0);
    const high = await waitsWith(() => 0.999);
    expect(low).toEqual([1_000, 2_000]);
    expect(high[0]).toBeGreaterThan(1_000);
    expect(high[1]).toBeGreaterThan(2_000);
    expect(high[0]).toBeLessThanOrEqual(1_500);
    expect(high[1]).toBeLessThanOrEqual(3_000);
  });

  it('does not wait out a Retry-After past its bound, and stops when aborted', async () => {
    const tooLong = async () =>
      new Response(null, { status: 503, headers: { 'retry-after': '120' } });
    const waits: number[] = [];
    await expect(
      fetchSharedArtifactContent(
        uuidFor('u', 990),
        new AbortController().signal,
        tooLong,
        async (ms) => {
          waits.push(ms);
        },
      ),
    ).rejects.toMatchObject({ kind: 'unavailable' });
    expect(waits).toEqual([]);
    const busy = async () =>
      new Response(null, { status: 503, headers: { 'retry-after': '1' } });
    const controller = new AbortController();
    await expect(
      fetchSharedArtifactContent(
        uuidFor('u', 990),
        controller.signal,
        busy,
        () => {
          controller.abort();
          return Promise.reject(new DOMException('Aborted', 'AbortError'));
        },
      ),
    ).rejects.toMatchObject({ kind: 'cancelled' });
  });
});

// ---------------------------------------------------------------------------
// Upload route
// ---------------------------------------------------------------------------

describeOnEveryBackend('upload route', () => {
  it('stores nothing for a wrong length, hash or content, and refuses other callers', async () => {
    const staged = ok(await stage(ALICE, HTML)).upload;
    const id = staged.uploadPath.split('/').at(-1);
    const row = () =>
      fakeStore.t.sharedArtifactUpload.find((u) => u.externalId === id);
    const put = (bytes: Buffer, token = `key-${ALICE}`, length?: number) =>
      handleSharedArtifactUpload(
        uploadRequest(staged.uploadPath, bytes, token, length),
        id,
      );
    expect((await put(HTML, `key-${ALICE}`, HTML.byteLength + 1)).status).toBe(
      422,
    );
    expect((await put(Buffer.from('<!doctype html><p>Hellx</p>'))).status).toBe(
      422,
    );
    expect((await put(HTML, `key-${BOB}`)).status).toBe(404);
    expect((await put(HTML, `svc-${ALICE}`)).status).toBe(403);
    expect(
      (
        await handleSharedArtifactUpload(
          new Request(`https://example.com${staged.uploadPath}`, {
            method: 'PUT',
            headers: { 'x-test-session': String(ALICE) },
            body: new Uint8Array(HTML),
          }),
          id,
        )
      ).status,
    ).toBe(401);
    expect(row()?.status).toBe('OPEN');
    expect(storage.saves).toBe(0);

    const png = Buffer.from('not a png at all');
    const pngStaged = ok(
      await call(ALICE, 'core.sharedArtifact.stage', {
        target: { type: 'new' },
        kind: 'image',
        mediaType: 'image/png',
        byteLength: png.byteLength,
        sha256: sha(png),
      }),
    ).upload;
    expect(
      (
        await handleSharedArtifactUpload(
          uploadRequest(pngStaged.uploadPath, png, `key-${ALICE}`),
          pngStaged.id,
        )
      ).status,
    ).toBe(422);

    expect((await put(HTML)).status).toBe(204);
    expect((await put(HTML)).status).toBe(204); // a repeat: the same success, one object
    expect(storage.saves).toBe(1);
    expect(row()?.status).toBe('UPLOADED');
  });

  it('bounds the bytes uploads buffer per account and per pod, with Retry-After (CAN-8014)', async () => {
    const big = Buffer.from(
      `<!doctype html><p>${'u'.repeat(MAX_SHARED_ARTIFACT_BYTES - 22)}</p>`,
    );
    /**
     * Starts an upload whose body sends nothing until `finish`, so it holds
     * its buffer; resolves once the route is waiting for the body.
     */
    async function holdUpload(userId: number) {
      const staged = ok(await stage(userId, big)).upload;
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      let reading: () => void = () => undefined;
      const waiting = new Promise<void>((resolve) => {
        reading = resolve;
      });
      const body = new ReadableStream<Uint8Array>(
        {
          start(c) {
            controller = c;
          },
          pull() {
            reading();
          },
        },
        { highWaterMark: 0 },
      );
      const init = {
        method: 'PUT',
        headers: {
          authorization: `Bearer key-${userId}`,
          'content-length': String(big.byteLength),
        },
        body,
        duplex: 'half',
      };
      const response = handleSharedArtifactUpload(
        new Request(`https://example.com${staged.uploadPath}`, init),
        staged.id,
      );
      await Promise.race([waiting, response]);
      return {
        response,
        /** Sends the whole body, or ends it short. */
        finish: (whole: boolean) => {
          if (whole) controller?.enqueue(new Uint8Array(big));
          controller?.close();
        },
      };
    }
    const held = [await holdUpload(ALICE), await holdUpload(ALICE)];
    // A third 8 MiB upload passes the account's byte budget though not its
    // count of 3; a small one still fits.
    const third = await holdUpload(ALICE);
    const refusedForAccount = await third.response;
    expect(refusedForAccount.status).toBe(429);
    expect(
      Number(refusedForAccount.headers.get('retry-after')),
    ).toBeGreaterThan(0);
    await upload(ALICE, HTML);
    for (const user of [BOB, CAROL])
      held.push(await holdUpload(user), await holdUpload(user));
    // Six 8 MiB uploads fill the pod's budget, far under its count of 16.
    const fourth = await holdUpload(DAVE);
    const refusedForPod = await fourth.response;
    expect(refusedForPod.status).toBe(503);
    expect(Number(refusedForPod.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(storage.saves).toBe(1);
    // A finished upload frees its bytes for the next one.
    held[0].finish(true);
    expect((await held[0].response).status).toBe(204);
    const admitted = await holdUpload(DAVE);
    admitted.finish(true);
    expect((await admitted.response).status).toBe(204);
    // A body that ends short is refused and frees its bytes too.
    for (const upload of held.slice(1)) upload.finish(false);
    for (const upload of held.slice(1))
      expect((await upload.response).status).toBe(422);
    expect(storage.saves).toBe(3);
  });

  it('answers 409 for an expired or committed upload, and refuses tooLarge and the staged cap at stage', async () => {
    const staged = await upload(ALICE, HTML);
    ok(
      await call(ALICE, 'core.sharedArtifact.commit', {
        uploadId: staged.id,
        mode: { type: 'create', title: 'T', audience: PRIVATE },
      }),
    );
    expect(
      (
        await handleSharedArtifactUpload(
          uploadRequest(staged.uploadPath, HTML, `key-${ALICE}`),
          staged.id,
        )
      ).status,
    ).toBe(409);
    const expired = ok(await stage(ALICE, HTML)).upload;
    const expiredRow = fakeStore.t.sharedArtifactUpload.find(
      (u) => u.externalId === expired.id,
    );
    if (expiredRow) expiredRow.expiresAt = new Date(Date.now() - 1000);
    expect(
      (
        await handleSharedArtifactUpload(
          uploadRequest(expired.uploadPath, HTML, `key-${ALICE}`),
          expired.id,
        )
      ).status,
    ).toBe(409);

    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.stage', {
          target: { type: 'new' },
          kind: 'html',
          mediaType: 'text/html',
          byteLength: 8 * 1024 * 1024 + 1,
          sha256: sha(HTML),
        }),
      ),
    ).toEqual({ kind: 'failed_precondition', code: code('tooLarge') });
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.stage', {
          target: { type: 'new' },
          kind: 'html',
          mediaType: 'text/html; charset=utf-8',
          byteLength: 1,
          sha256: sha(HTML),
        }),
      ),
    ).toEqual({ kind: 'invalid_argument', code: code('unsupportedContent') });
    for (let i = 0; i < 20; i += 1) ok(await stage(ALICE, HTML));
    expect(refusal(await stage(ALICE, HTML))).toEqual({
      kind: 'resource_exhausted',
    });
    process.env.CANOPY_SHARED_ARTIFACT_PUBLICATION_DISABLED = 'true';
    expect(refusal(await stage(BOB, HTML))).toEqual({
      kind: 'failed_precondition',
      code: code('publicationDisabled'),
    });
  });
});

describe('viewer frame shells (CAN-8411)', () => {
  // The artifact viewer's frame loads its shell from SHARED_ARTIFACT_FRAME_PATH
  // and inherits the shell's policy, so this header is what lets a published
  // page reach https. The chat visual shell must keep its strict policy: CDN
  // scripts, styles and fonts only, no images from the network and no fetch.
  const FRAME_TAIL = "sandbox allow-scripts; frame-ancestors 'self'";
  const CDN =
    'https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com';
  const shell = async (
    get: (request: Request) => Promise<Response>,
    path: string,
  ) => get(new Request(`https://example.com${path}`));

  it('serves the chat visual shell with the CDN-only policy', async () => {
    const response = await shell(getChatVisualFrame, CHAT_VISUAL_FRAME_PATH);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toBe(
      [
        "default-src 'none'",
        `script-src 'unsafe-inline' 'unsafe-eval' ${CDN}`,
        `style-src 'unsafe-inline' ${CDN}`,
        `font-src data: ${CDN}`,
        'img-src data: blob:',
        'media-src data: blob:',
        'worker-src blob:',
        "connect-src 'none'",
        "frame-src 'none'",
        "object-src 'none'",
        "manifest-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        FRAME_TAIL,
      ].join('; '),
    );
  });

  it('serves the artifact shell with https loads, and nothing else widened', async () => {
    expect(SHARED_ARTIFACT_FRAME_PATH).not.toBe(CHAT_VISUAL_FRAME_PATH);
    const response = await shell(
      getSharedArtifactFrame,
      SHARED_ARTIFACT_FRAME_PATH,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toBe(
      [
        "default-src 'none'",
        "script-src 'unsafe-inline' 'unsafe-eval' https:",
        "style-src 'unsafe-inline' https:",
        'font-src data: https:',
        'img-src data: blob: https:',
        'media-src data: blob: https:',
        'worker-src blob:',
        'connect-src https:',
        "frame-src 'none'",
        "object-src 'none'",
        "manifest-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        FRAME_TAIL,
      ].join('; '),
    );
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });
});

describe('signed-out PDF viewing', () => {
  // A public PDF opens for a signed-out viewer, whose requests carry no
  // session. PDF.js fetches its worker, fonts, cmaps and wasm from these
  // same-origin paths, so the proxy must serve them without a sign-in bounce.
  it('serves the PDF.js assets to a request without a session', async () => {
    const assets = resolveWebPdfPreviewAssets('5.7.284');
    for (const path of [
      assets.workerSrc,
      `${assets.assetBaseUrl}standard_fonts/FoxitSans.pfb`,
      `${assets.assetBaseUrl}cmaps/Adobe-Japan1-UCS2.bcmap`,
    ]) {
      const response = await proxy(
        new NextRequest(`https://canopy.example.com${path}`),
      );
      expect({
        path,
        location: response.headers.get('location'),
        next: response.headers.get('x-middleware-next'),
      }).toEqual({ path, location: null, next: '1' });
    }
  });
});

describe('markdown artifact images (CAN-8411)', () => {
  // Markdown images load in the app page, so a request to any Canopy host
  // would carry the viewer's cookies. Only https images off Canopy's sites
  // (this page's, the API's, each brand's) load.
  const PAGE = 'https://www.canopy.dev/share/artifacts/a';
  const allowed = (url: string) => isAllowedArtifactImage(url, PAGE);

  it('loads an https image from another site', () => {
    expect(allowed('https://images.example.org/a.png')).toBe(true);
    expect(allowed('https://notcanopy.dev/a.png')).toBe(true);
  });

  it('refuses every host on a Canopy site, however it is written', () => {
    for (const url of [
      'https://www.canopy.dev/invite/x/accept',
      'https://api.canopy.dev/a.png',
      'https://canopy.dev/a.png',
      'https://CANOPY.DEV./a.png',
      'https://cdn.unstoppable.ai/a.png',
      'https://app.unstoppable.ai/a.png',
    ])
      expect(allowed(url)).toBe(false);
  });

  it('refuses http, credentials and anything that is not a URL', () => {
    for (const url of [
      'http://images.example.org/a.png',
      'https://user:pass@images.example.org/a.png',
      'data:image/png;base64,AAAA',
      'images/a.png',
    ])
      expect(allowed(url)).toBe(false);
  });
});

describe('memory budgets and the artifact size limit (CAN-8220)', () => {
  it('fit the documented number of largest artifacts, and say so when the limit outgrows them', () => {
    // The budgets are fixed bytes; the size limit lives in the protocol. A
    // raised limit must fail here, not starve uploads and reads in prod.
    expect(sharedArtifactBudgetShortfalls(MAX_SHARED_ARTIFACT_BYTES)).toEqual(
      [],
    );
    expect(
      sharedArtifactBudgetShortfalls(2 * MAX_SHARED_ARTIFACT_BYTES),
    ).toEqual([
      expect.stringContaining('upload account budget'),
      expect.stringContaining('upload pod budget'),
      expect.stringContaining('read pod budget'),
    ]);
  });
});

describe('kill switches (CAN-8014)', () => {
  it('reads every artifact and shared-container switch with the env schema’s true values', () => {
    const switches = [
      [
        'CANOPY_SHARED_ARTIFACT_PUBLICATION_DISABLED',
        isSharedArtifactPublicationDisabled,
      ],
      [
        'CANOPY_SHARED_ARTIFACT_PUBLIC_LINKS_DISABLED',
        isSharedArtifactPublicLinksDisabled,
      ],
      ['CANOPY_SHARED_CONTAINER_GC_DISABLED', isSharedContainerGcDisabled],
    ] as const;
    try {
      for (const [name, read] of switches) {
        for (const value of ['1', 'true', 'TRUE', 'yes', 'On']) {
          process.env[name] = value;
          expect([name, value, read()]).toEqual([name, value, true]);
        }
        for (const value of ['0', 'false', 'off', 'no', '']) {
          process.env[name] = value;
          expect([name, value, read()]).toEqual([name, value, false]);
        }
        delete process.env[name];
        expect(read()).toBe(false);
      }
    } finally {
      for (const [name] of switches) delete process.env[name];
    }
  });
});

describeOnEveryBackend('artifact object storage', () => {
  const objectKey = sharedArtifactObjectKey(uuidFor('u', 801));
  const sha256 = sha(HTML);
  const readBack = (encryptedDataKey: string, encryptionKeyVersion: string) =>
    readSharedArtifactObject({
      objectKey,
      encryptedDataKey,
      encryptionKeyVersion,
      byteLength: HTML.byteLength,
      sha256,
    });

  it('writes create-only, sequentially and concurrently, and lands only in the active backend', async () => {
    const key = createSharedArtifactDataKey(objectKey);
    const write = () =>
      writeSharedArtifactObject({
        objectKey,
        plaintext: HTML,
        dataKey: key.dataKey,
      });
    await write();
    await write();
    expect(storage.saves).toBe(1);
    const backend = activeBackend();
    expect(landed(backend, objectKey)).toBe(true);
    for (const other of BACKENDS.filter((b) => b !== backend))
      expect(landed(other, objectKey)).toBe(false);
    await expect(
      readBack(key.encryptedDataKey, key.encryptionKeyVersion),
    ).resolves.toEqual(HTML);

    await deleteSharedArtifactObject(objectKey);
    storage.saves = 0;
    await Promise.all([write(), write()]);
    expect(storage.saves).toBe(1);
    await expect(
      readBack(key.encryptedDataKey, key.encryptionKeyVersion),
    ).resolves.toEqual(HTML);
  });

  it('deletes idempotently', async () => {
    const key = createSharedArtifactDataKey(objectKey);
    await writeSharedArtifactObject({
      objectKey,
      plaintext: HTML,
      dataKey: key.dataKey,
    });
    await deleteSharedArtifactObject(objectKey);
    await deleteSharedArtifactObject(objectKey);
    expect(landed(activeBackend(), objectKey)).toBe(false);
    await expect(
      readBack(key.encryptedDataKey, key.encryptionKeyVersion),
    ).rejects.toMatchObject({ reason: 'missing' });
  });
});

// ---------------------------------------------------------------------------
// Commit, quota, replay
// ---------------------------------------------------------------------------

describeOnEveryBackend('commit and quota', () => {
  it('refuses over quota with nothing stored', async () => {
    const staged = await upload(ALICE, HTML);
    const big = {
      governingOrganizationId: null,
      ownerType: 'USER',
      ownerUserId: ALICE,
      bytesUsed: BigInt(100 * 1024 * 1024),
    };
    fakeStore.t.sharedArtifact.push({
      id: 1,
      externalId: uuidFor('u', 777),
      ...big,
    });
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.commit', {
          uploadId: staged.id,
          mode: { type: 'create', title: 'T', audience: PRIVATE },
        }),
      ),
    ).toEqual({ kind: 'resource_exhausted', code: code('quotaExceeded') });
    expect(fakeStore.t.sharedArtifact).toHaveLength(1);
    expect(fakeStore.t.sharedArtifactRevision).toHaveLength(0);
    expect(
      fakeStore.t.sharedArtifactUpload.find((u) => u.externalId === staged.id)
        ?.status,
    ).toBe('UPLOADED');
  });

  it('retires the oldest revision past 20 and queues its object', async () => {
    const artifact = await publish(ALICE, PRIVATE);
    for (let i = 2; i <= 21; i += 1) {
      const bytes = Buffer.from(`<p>${i}</p>`);
      const staged = await upload(ALICE, bytes, {
        type: 'revision',
        artifactId: artifact.id,
      });
      ok(
        await call(ALICE, 'core.sharedArtifact.commit', {
          uploadId: staged.id,
          mode: { type: 'revise' },
        }),
      );
    }
    const revisions = fakeStore.t.sharedArtifactRevision.filter(
      (r) => r.artifactId === artifactRow(artifact.id).id,
    );
    expect(
      revisions.map((r) => r.revisionNumber).sort((a, b) => a - b)[0],
    ).toBe(2);
    expect(revisions).toHaveLength(20);
    expect(Number(artifactRow(artifact.id).bytesUsed)).toBe(
      revisions.reduce((s, r) => s + r.byteLength, 0),
    );
    expect(fakeStore.t.sharedArtifactObjectDeletion).toHaveLength(1);
    const got = ok(
      await call(ALICE, 'core.sharedArtifact.get', { artifactId: artifact.id }),
    );
    expect(got.revisions[0].revisionNumber).toBe(21);
    expect(got.artifact.revisionCount).toBe(20);
  });

  it('replays a keyed commit with no second event, refuses key reuse, and refuses a second commit of one upload', async () => {
    const staged = await upload(ALICE, HTML);
    const params = {
      uploadId: staged.id,
      mode: { type: 'create', title: 'T', audience: TEAM_AUDIENCE },
    };
    const first = ok(
      await call(
        ALICE,
        'core.sharedArtifact.commit',
        params,
        'desktop-key',
        'same',
      ),
    );
    const again = ok(
      await call(
        ALICE,
        'core.sharedArtifact.commit',
        params,
        'desktop-key',
        'same',
      ),
    );
    expect(again.artifact.id).toBe(first.artifact.id);
    expect(fakeStore.t.shareEvent).toHaveLength(1);
    expect(
      refusal(
        await call(
          ALICE,
          'core.sharedArtifact.commit',
          { ...params, mode: { ...params.mode, title: 'Other' } },
          'desktop-key',
          'same',
        ),
      ),
    ).toEqual({ kind: 'invalid_argument' });
    expect(
      refusal(await call(ALICE, 'core.sharedArtifact.commit', params)),
    ).toEqual({ kind: 'failed_precondition', code: code('uploadNotReady') });
  });

  it('rechecks authorization at commit', async () => {
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    const staged = await upload(ALICE, HTML, {
      type: 'revision',
      artifactId: artifact.id,
    });
    fakeStore.t.organizationTeamUser = fakeStore.t.organizationTeamUser.filter(
      (m) => m.userId !== ALICE,
    );
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.commit', {
          uploadId: staged.id,
          mode: { type: 'revise' },
        }),
      ),
    ).toEqual({ kind: 'not_found' });
  });
});

// ---------------------------------------------------------------------------
// updateAudience, grants, reports, events
// ---------------------------------------------------------------------------

describeOnEveryBackend('updateAudience', () => {
  it('moves both ways, no-ops, refuses P12 and P14, and clears a restricted public move', async () => {
    const artifact = await publish(ALICE, PRIVATE);
    expect(
      ok(
        await call(ALICE, 'core.sharedArtifact.updateAudience', {
          artifactId: artifact.id,
          audience: TEAM_AUDIENCE,
        }),
      ).artifact.shareScope,
    ).toBe('team');
    const events = fakeStore.t.shareEvent.length;
    ok(
      await call(ALICE, 'core.sharedArtifact.updateAudience', {
        artifactId: artifact.id,
        audience: TEAM_AUDIENCE,
      }),
    );
    expect(fakeStore.t.shareEvent).toHaveLength(events);
    expect(
      refusal(
        await call(DAVE, 'core.sharedArtifact.updateAudience', {
          artifactId: artifact.id,
          audience: PRIVATE,
        }),
      ),
    ).toEqual({ kind: 'invalid_argument' });
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.updateAudience', {
          artifactId: artifact.id,
          audience: {
            scope: 'organization',
            organizationId: uuidFor('o', ALICE_PERSONAL),
          },
        }),
      ),
    ).toEqual({ kind: 'invalid_argument' });
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.updateAudience', {
          artifactId: artifact.id,
          audience: {
            scope: 'organization',
            organizationId: uuidFor('o', OTHER_ORG),
          },
        }),
      ),
    ).toEqual({ kind: 'not_found' });
    expect(
      ok(
        await call(ALICE, 'core.sharedArtifact.updateAudience', {
          artifactId: artifact.id,
          audience: PRIVATE,
        }),
      ).artifact.shareScope,
    ).toBe('private');
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: artifact.id,
        public: true,
      }),
    );
    // CAN-8225: a move to an owner that disallows public links clears the
    // public flag instead of refusing the move.
    const moved = ok(
      await call(ALICE, 'core.sharedArtifact.updateAudience', {
        artifactId: artifact.id,
        audience: ORG_AUDIENCE,
      }),
    ).artifact;
    expect(moved.shareScope).toBe('organization');
    expect(moved.public.enabled).toBe(false);
  });

  it('enforces the new owner’s quota and revokes grants of a granter who loses edit', async () => {
    const artifact = await publish(ALICE, ORG_AUDIENCE);
    const grant = ok(
      await call(DAVE, 'core.sharedArtifact.grant.create', {
        artifactId: artifact.id,
        automation: { id: 'a1', label: 'Nightly' },
      }),
    ).grant;
    ok(
      await call(ALICE, 'core.sharedArtifact.updateAudience', {
        artifactId: artifact.id,
        audience: PRIVATE,
      }),
    );
    expect(
      fakeStore.t.sharedArtifactRepublishGrant.find(
        (g) => g.externalId === grant.id,
      )?.revokedAt,
    ).not.toBeNull();
    fakeStore.t.sharedArtifact.push({
      id: 2,
      externalId: uuidFor('u', 778),
      governingOrganizationId: OTHER_ORG,
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: OTHER_ORG,
      ownerUserId: null,
      bytesUsed: BigInt(1024 * 1024 * 1024),
    });
    fakeStore.addMember(OTHER_ORG, ALICE);
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.updateAudience', {
          artifactId: artifact.id,
          audience: {
            scope: 'organization',
            organizationId: uuidFor('o', OTHER_ORG),
          },
        }),
      ),
    ).toEqual({ kind: 'resource_exhausted', code: code('quotaExceeded') });
    expect(artifactRow(artifact.id).ownerType).toBe('USER');
  });
});

describeOnEveryBackend('General access (CAN-8225)', () => {
  /** Publishes a draft straight to a public link under `audience`'s owner. */
  async function publishPublic(userId: number, audience: Audience) {
    const staged = await upload(userId, HTML);
    return call(userId, 'core.sharedArtifact.commit', {
      uploadId: staged.id,
      mode: { type: 'create', title: 'Report', audience, public: true },
    });
  }
  const adminPublicList = async () =>
    ok(
      await call(
        DAVE,
        'core.sharedArtifact.list',
        { view: 'organizationPublic', organizationId: uuidFor('o', ORG) },
        'browser',
      ),
    ).artifacts.map((a: { id: string }) => a.id);
  const takeDown = (userId: number, artifactId: string) =>
    call(
      userId,
      'core.sharedArtifact.takedown',
      { artifactId, action: { type: 'take_down', reason: 'spam' } },
      'browser',
    );

  it('creates an org-work draft public link under the org: the org setting gates it, the admin list shows it and an admin takes it down', async () => {
    setOrgPublic(false);
    expect(refusal(await publishPublic(ALICE, ORG_AUDIENCE))).toEqual({
      kind: 'failed_precondition',
      code: code('publicSharingDisabled'),
    });
    // D3: a refused draft publishes nothing, not even to the organization.
    expect(fakeStore.t.sharedArtifact).toHaveLength(0);
    expect(fakeStore.t.shareEvent).toHaveLength(0);

    setOrgPublic(true);
    const artifact = ok(await publishPublic(ALICE, ORG_AUDIENCE)).artifact;
    expect(artifact.shareScope).toBe('organization');
    expect(artifact.owner).toEqual(
      expect.objectContaining({ type: 'organization' }),
    );
    expect(artifact.public.enabled).toBe(true);
    expect(artifact.public.publishedAt).not.toBeNull();
    expect(artifactRow(artifact.id).governingOrganizationId).toBe(ORG);
    expect(
      fakeStore.t.shareEvent.map((e) => `${e.eventType}:${e.audience}`),
    ).toEqual(['PUBLISHED:ORGANIZATION', 'PUBLISHED:PUBLIC']);
    expect((await content(artifact.id)).status).toBe(200);
    expect(await adminPublicList()).toEqual([artifact.id]);

    // The org setting pauses the link, as for any org-owned artifact.
    setOrgPublic(false);
    expect((await content(artifact.id)).status).toBe(404);
    setOrgPublic(true);
    expect((await content(artifact.id)).status).toBe(200);

    expect(refusal(await takeDown(CAROL, artifact.id))).toEqual({
      kind: 'not_found',
    });
    expect(ok(await takeDown(DAVE, artifact.id)).artifact.takedown).not.toBe(
      null,
    );
    expect(artifactRow(artifact.id).takedownAuthority).toBe('ORGANIZATION');
    expect((await content(artifact.id)).status).toBe(404);
  });

  it('keeps a personal-work draft public link personal, outside the org setting and admin reach', async () => {
    setOrgPublic(false);
    // Today's draft path: create private, then turn the link on.
    const artifact = await publish(ALICE, PRIVATE);
    const linked = ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: artifact.id,
        public: true,
      }),
    ).artifact;
    expect(linked.shareScope).toBe('private');
    expect(linked.public.enabled).toBe(true);
    expect(linked.publicSharingAllowed).toBe(true);
    expect(artifactRow(artifact.id).governingOrganizationId).toBeNull();
    // The one-step create gives the same personal owner.
    const direct = ok(await publishPublic(ALICE, PRIVATE)).artifact;
    expect(direct.shareScope).toBe('private');
    expect(direct.public.enabled).toBe(true);
    expect((await content(artifact.id)).status).toBe(200);
    expect((await content(direct.id)).status).toBe(200);
    setOrgPublic(true);
    expect(await adminPublicList()).toEqual([]);
    expect(refusal(await takeDown(DAVE, artifact.id))).toEqual({
      kind: 'not_found',
    });
  });

  it('moves every General access transition at once, clearing a public link the new owner disallows', async () => {
    const move = (userId: number, artifactId: string, audience: Audience) =>
      call(userId, 'core.sharedArtifact.updateAudience', {
        artifactId,
        audience,
      });
    const setPublic = (userId: number, artifactId: string, on: boolean) =>
      call(userId, 'core.sharedArtifact.setPublic', {
        artifactId,
        public: on,
      });
    const readable = async (userId: number, artifactId: string) =>
      (await call(userId, 'core.sharedArtifact.get', { artifactId })).ok;

    // None to team and none to organization.
    const team = await publish(ALICE, TEAM_AUDIENCE);
    expect(team.shareScope).toBe('team');
    expect(await readable(CAROL, team.id)).toBe(false);
    const org = await publish(ALICE, ORG_AUDIENCE);
    expect(org.shareScope).toBe('organization');
    expect(await readable(CAROL, org.id)).toBe(true);

    // Team to organization and back, each visible at once.
    expect(
      ok(await move(ALICE, team.id, ORG_AUDIENCE)).artifact.shareScope,
    ).toBe('organization');
    expect(await readable(CAROL, team.id)).toBe(true);
    expect(
      ok(await move(ALICE, team.id, TEAM_AUDIENCE)).artifact.shareScope,
    ).toBe('team');
    expect(await readable(CAROL, team.id)).toBe(false);
    // An org admin may move it too; a reader may not.
    ok(await move(DAVE, team.id, ORG_AUDIENCE));
    expect(refusal(await move(CAROL, team.id, TEAM_AUDIENCE))).toEqual({
      kind: 'not_found',
    });
    ok(await move(ALICE, team.id, TEAM_AUDIENCE));

    // To and from public.
    setOrgPublic(true);
    expect(
      ok(await setPublic(ALICE, team.id, true)).artifact.public.enabled,
    ).toBe(true);
    expect((await content(team.id)).status).toBe(200);
    expect(refusal(await setPublic(CAROL, team.id, false))).toEqual({
      kind: 'not_found',
    });
    expect(
      ok(await setPublic(ALICE, team.id, false)).artifact.public.enabled,
    ).toBe(false);
    expect((await content(team.id)).status).toBe(404);

    // A public link survives a move to an owner that allows it.
    ok(await setPublic(ALICE, team.id, true));
    const kept = ok(await move(ALICE, team.id, ORG_AUDIENCE)).artifact;
    expect(kept.public.enabled).toBe(true);
    expect((await content(team.id)).status).toBe(200);

    // A move to an owner that disallows public links clears the flag.
    const personal = await publish(ALICE, PRIVATE);
    ok(await setPublic(ALICE, personal.id, true));
    setOrgPublic(false);
    const events = fakeStore.t.shareEvent.length;
    const cleared = ok(await move(ALICE, personal.id, ORG_AUDIENCE)).artifact;
    expect(cleared.shareScope).toBe('organization');
    expect(cleared.public.enabled).toBe(false);
    expect(cleared.public.unpublishedAt).not.toBeNull();
    expect(artifactRow(personal.id).isPublic).toBe(false);
    expect(
      fakeStore.t.shareEvent
        .slice(events)
        .map((e) => `${e.eventType}:${e.audience}`),
    ).toEqual(['REVOKED:PUBLIC', 'PUBLISHED:ORGANIZATION']);
    // Turning the setting back on does not bring a cleared link back.
    setOrgPublic(true);
    expect((await content(personal.id)).status).toBe(404);

    // Back to private keeps it private, and the creator can turn it on again.
    ok(await move(ALICE, personal.id, PRIVATE));
    expect(
      ok(await setPublic(ALICE, personal.id, true)).artifact.public.enabled,
    ).toBe(true);
  });

  it('refuses a public create under the global links switch even where the org allows it, and the switch alone never clears a link on a move (CAN-8234)', async () => {
    const refusedPublic = {
      kind: 'failed_precondition',
      code: code('publicSharingDisabled'),
    };
    setOrgPublic(true);
    process.env.CANOPY_SHARED_ARTIFACT_PUBLIC_LINKS_DISABLED = 'true';
    expect(refusal(await publishPublic(ALICE, ORG_AUDIENCE))).toEqual(
      refusedPublic,
    );
    expect(refusal(await publishPublic(ALICE, PRIVATE))).toEqual(refusedPublic);
    // A refused create publishes nothing, as setPublic would refuse it.
    expect(fakeStore.t.sharedArtifact).toHaveLength(0);
    expect(fakeStore.t.shareEvent).toHaveLength(0);
    delete process.env.CANOPY_SHARED_ARTIFACT_PUBLIC_LINKS_DISABLED;

    const artifact = ok(await publishPublic(ALICE, TEAM_AUDIENCE)).artifact;
    expect(artifact.public.enabled).toBe(true);
    process.env.CANOPY_SHARED_ARTIFACT_PUBLIC_LINKS_DISABLED = 'true';
    const events = fakeStore.t.shareEvent.length;
    const moved = ok(
      await call(ALICE, 'core.sharedArtifact.updateAudience', {
        artifactId: artifact.id,
        audience: ORG_AUDIENCE,
      }),
    ).artifact;
    // The new owner allows public links, so the switch only pauses this one.
    expect(moved.shareScope).toBe('organization');
    expect(moved.public.enabled).toBe(true);
    expect(moved.public.unpublishedAt).toBeNull();
    expect(moved.publicSharingAllowed).toBe(false);
    expect(artifactRow(artifact.id).isPublic).toBe(true);
    expect(
      fakeStore.t.shareEvent
        .slice(events)
        .map((e) => `${e.eventType}:${e.audience}`),
    ).not.toContain('REVOKED:PUBLIC');
    expect((await content(artifact.id)).status).toBe(404);
    delete process.env.CANOPY_SHARED_ARTIFACT_PUBLIC_LINKS_DISABLED;
    expect((await content(artifact.id)).status).toBe(200);
  });
});

describeOnEveryBackend('grants and republish', () => {
  it('keeps one active grant per automation and refuses invalid republishes', async () => {
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    const other = await publish(ALICE, TEAM_AUDIENCE);
    const grant = ok(
      await call(ALICE, 'core.sharedArtifact.grant.create', {
        artifactId: artifact.id,
        automation: { id: 'a1', label: 'Nightly' },
      }),
    ).grant;
    expect(
      ok(
        await call(ALICE, 'core.sharedArtifact.grant.create', {
          artifactId: artifact.id,
          automation: { id: 'a1', label: 'Again' },
        }),
      ).grant.id,
    ).toBe(grant.id);
    const otherGrant = ok(
      await call(ALICE, 'core.sharedArtifact.grant.create', {
        artifactId: other.id,
        automation: { id: 'a1', label: 'Nightly' },
      }),
    ).grant;

    const plain = await upload(ALICE, HTML, {
      type: 'revision',
      artifactId: artifact.id,
    });
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.republish', {
          artifactId: artifact.id,
          grantId: grant.id,
          uploadId: plain.id,
          automationId: 'a1',
        }),
      ),
    ).toEqual({ kind: 'invalid_argument' });
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.republish', {
          artifactId: artifact.id,
          grantId: otherGrant.id,
          uploadId: plain.id,
          automationId: 'a1',
        }),
      ),
    ).toEqual({ kind: 'permission_denied', code: code('grantRequired') });

    const bytes = Buffer.from('<p>auto</p>');
    const staged = ok(
      await stage(ALICE, bytes, {
        type: 'revision',
        artifactId: artifact.id,
        grantId: grant.id,
      }),
    ).upload;
    expect(
      (
        await handleSharedArtifactUpload(
          uploadRequest(staged.uploadPath, bytes, `key-${ALICE}`),
          staged.id,
        )
      ).status,
    ).toBe(204);
    const republished = ok(
      await call(ALICE, 'core.sharedArtifact.republish', {
        artifactId: artifact.id,
        grantId: grant.id,
        uploadId: staged.id,
        automationId: 'a1',
      }),
    );
    expect(republished.artifact.latestRevision.republish).toEqual({
      grantId: grant.id,
      automationLabel: 'Nightly',
    });

    ok(
      await call(ALICE, 'core.sharedArtifact.grant.revoke', {
        artifactId: artifact.id,
        grantId: grant.id,
      }),
    );
    // A revoked grant refuses before the upload is even looked at.
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.republish', {
          artifactId: artifact.id,
          grantId: grant.id,
          uploadId: plain.id,
          automationId: 'a1',
        }),
      ),
    ).toEqual({ kind: 'permission_denied', code: code('grantRequired') });

    const fresh = ok(
      await call(ALICE, 'core.sharedArtifact.grant.create', {
        artifactId: artifact.id,
        automation: { id: 'a1', label: 'Nightly' },
      }),
    ).grant;
    fakeStore.t.organizationTeamUser = fakeStore.t.organizationTeamUser.filter(
      (m) => m.userId !== ALICE,
    );
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.republish', {
          artifactId: artifact.id,
          grantId: fresh.id,
          uploadId: staged.id,
          automationId: 'a1',
        }),
      ),
    ).toEqual({ kind: 'permission_denied', code: code('grantRequired') });
  });

  it('keeps each manager\u2019s grant for one automation id separate (D5)', async () => {
    const artifact = await publish(ALICE, ORG_AUDIENCE);
    const create = (userId: number) =>
      call(userId, 'core.sharedArtifact.grant.create', {
        artifactId: artifact.id,
        automation: { id: 'shared-id', label: `Run ${userId}` },
      });
    const alices = ok(await create(ALICE)).grant;
    const daves = ok(await create(DAVE)).grant;
    expect(daves.id).not.toBe(alices.id);
    expect(daves.automation.label).toBe(`Run ${DAVE}`);
    expect(ok(await create(DAVE)).grant.id).toBe(daves.id);
    expect(ok(await create(ALICE)).grant.id).toBe(alices.id);

    // Neither manager can stage or republish with the other's grant.
    const bytes = Buffer.from('<p>cross</p>');
    expect(
      refusal(
        await stage(ALICE, bytes, {
          type: 'revision',
          artifactId: artifact.id,
          grantId: daves.id,
        }),
      ),
    ).toEqual({ kind: 'permission_denied', code: code('grantRequired') });
    const alicesUpload = ok(
      await stage(ALICE, bytes, {
        type: 'revision',
        artifactId: artifact.id,
        grantId: alices.id,
      }),
    ).upload;
    expect(
      (
        await handleSharedArtifactUpload(
          uploadRequest(alicesUpload.uploadPath, bytes, `key-${ALICE}`),
          alicesUpload.id,
        )
      ).status,
    ).toBe(204);
    expect(
      refusal(
        await call(DAVE, 'core.sharedArtifact.republish', {
          artifactId: artifact.id,
          grantId: alices.id,
          uploadId: alicesUpload.id,
          automationId: 'shared-id',
        }),
      ),
    ).toEqual({ kind: 'permission_denied', code: code('grantRequired') });

    // Revoking one leaves the other active.
    ok(
      await call(DAVE, 'core.sharedArtifact.grant.revoke', {
        artifactId: artifact.id,
        grantId: daves.id,
      }),
    );
    const active = ok(
      await call(ALICE, 'core.sharedArtifact.get', { artifactId: artifact.id }),
    ).republishGrants.map((grant: { id: string }) => grant.id);
    expect(active).toEqual([alices.id]);
    expect(
      ok(
        await call(ALICE, 'core.sharedArtifact.republish', {
          artifactId: artifact.id,
          grantId: alices.id,
          uploadId: alicesUpload.id,
          automationId: 'shared-id',
        }),
      ).artifact.latestRevision.republish,
    ).toEqual({ grantId: alices.id, automationLabel: `Run ${ALICE}` });
  });

  // Concurrent creates serialize on the artifact row lock, which this
  // in-memory store does not model; shared-artifact-store.spec.mjs proves it
  // against Postgres.
  it('ends with one active grant when one manager creates twice', async () => {
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    const create = () =>
      call(ALICE, 'core.sharedArtifact.grant.create', {
        artifactId: artifact.id,
        automation: { id: 'a-twice', label: 'Twice' },
      });
    const first = ok(await create()).grant;
    expect(ok(await create()).grant.id).toBe(first.id);
    const active = ok(
      await call(ALICE, 'core.sharedArtifact.get', { artifactId: artifact.id }),
    ).republishGrants;
    expect(active).toHaveLength(1);
  });

  // docs/shared-artifacts.md "Known gaps": a disable doesn't always revoke
  // a grant, so an inactive granter's grant must refuse until re-enable.
  it('refuses a grant while its granter is inactive and honors it after re-enable', async () => {
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    const grant = ok(
      await call(ALICE, 'core.sharedArtifact.grant.create', {
        artifactId: artifact.id,
        automation: { id: 'a-off', label: 'Paused' },
      }),
    ).grant;
    const bytes = Buffer.from('<p>paused</p>');
    const staged = ok(
      await stage(ALICE, bytes, {
        type: 'revision',
        artifactId: artifact.id,
        grantId: grant.id,
      }),
    ).upload;
    expect(
      (
        await handleSharedArtifactUpload(
          uploadRequest(staged.uploadPath, bytes, `key-${ALICE}`),
          staged.id,
        )
      ).status,
    ).toBe(204);
    const republish = () =>
      call(ALICE, 'core.sharedArtifact.republish', {
        artifactId: artifact.id,
        grantId: grant.id,
        uploadId: staged.id,
        automationId: 'a-off',
      });
    const alice = fakeStore.t.user.find((user) => user.id === ALICE);
    if (alice === undefined) throw new Error('no Alice');
    alice.status = 'INACTIVE';
    // A new call from an inactive account stops at the account gate; one
    // already past it re-reads the granter under the locks (grantRequired).
    expect(refusal(await republish())).toEqual({
      kind: 'capability_unavailable',
    });
    expect(artifactRow(artifact.id).latestRevisionNumber).toBe(1);
    alice.status = 'ACTIVE';
    expect(ok(await republish()).artifact.latestRevision.republish).toEqual({
      grantId: grant.id,
      automationLabel: 'Paused',
    });
  });

  it('refuses grant.create to a caller who cannot edit the artifact', async () => {
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    for (const userId of [BOB, CAROL, EVE, PAT]) {
      expect(
        refusal(
          await call(userId, 'core.sharedArtifact.grant.create', {
            artifactId: artifact.id,
            automation: { id: 'a-x', label: 'Nope' },
          }),
        ),
      ).toEqual({ kind: 'not_found' });
    }
  });

  it('shows a grant id only to managers, on every read, and keeps the label', async () => {
    setOrgPublic(true);
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: artifact.id,
        public: true,
      }),
    );
    const grant = ok(
      await call(ALICE, 'core.sharedArtifact.grant.create', {
        artifactId: artifact.id,
        automation: { id: 'a-label', label: 'Weekly' },
      }),
    ).grant;
    const bytes = Buffer.from('<p>weekly</p>');
    const staged = ok(
      await stage(ALICE, bytes, {
        type: 'revision',
        artifactId: artifact.id,
        grantId: grant.id,
      }),
    ).upload;
    expect(
      (
        await handleSharedArtifactUpload(
          uploadRequest(staged.uploadPath, bytes, `key-${ALICE}`),
          staged.id,
        )
      ).status,
    ).toBe(204);
    ok(
      await call(ALICE, 'core.sharedArtifact.republish', {
        artifactId: artifact.id,
        grantId: grant.id,
        uploadId: staged.id,
        automationId: 'a-label',
      }),
    );
    const hidden = { grantId: null, automationLabel: 'Weekly' };

    // Signed out, a signed-in non-member, an audience member and a
    // platform administrator with no membership.
    expect(
      (await readSharedArtifactForPage(null, artifact.id))?.latestRevision
        .republish,
    ).toEqual(hidden);
    for (const userId of [EVE, BOB, PAT]) {
      const read = ok(
        await call(
          userId,
          'core.sharedArtifact.get',
          { artifactId: artifact.id },
          'browser',
        ),
      );
      expect(read.artifact.latestRevision.republish).toEqual(hidden);
      expect(read.revisions).toBeUndefined();
      expect(
        (
          await readSharedArtifactForPage(
            await resolveSharedArtifactReadViewer(accountUser(userId)),
            artifact.id,
          )
        )?.latestRevision.republish,
      ).toEqual(hidden);
    }
    const bobsList = ok(
      await call(
        BOB,
        'core.sharedArtifact.list',
        { view: 'sharedWithMe' },
        'browser',
      ),
    ).artifacts.find((item: { id: string }) => item.id === artifact.id);
    expect(bobsList.latestRevision.republish).toEqual(hidden);

    // Managers see it: the creator and an organization admin.
    const shown = { grantId: grant.id, automationLabel: 'Weekly' };
    for (const userId of [ALICE, DAVE]) {
      const read = ok(
        await call(userId, 'core.sharedArtifact.get', {
          artifactId: artifact.id,
        }),
      );
      expect(read.artifact.latestRevision.republish).toEqual(shown);
      expect(read.revisions[0].republish).toEqual(shown);
    }
    const alicesList = ok(
      await call(ALICE, 'core.sharedArtifact.list', { view: 'mine' }),
    ).artifacts.find((item: { id: string }) => item.id === artifact.id);
    expect(alicesList.latestRevision.republish).toEqual(shown);
  });
});

describeOnEveryBackend('reports', () => {
  const report = (artifactId: string, headers: Record<string, string> = {}) =>
    handleSharedArtifactReport(
      new Request('https://example.com/api/v1/shared-artifacts/reports', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({
          artifactId,
          reason: 'spam',
          detail: 'Looks off',
        }),
      }),
    );

  it('stores signed-out reports on a public artifact without IP or user agent, and bounds them', async () => {
    const artifact = await publish(ALICE, PRIVATE);
    const hidden = await publish(ALICE, TEAM_AUDIENCE);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: artifact.id,
        public: true,
      }),
    );
    expect(
      (
        await report(artifact.id, {
          'x-test-ip': '203.0.113.5',
          'user-agent': 'Browser',
        })
      ).status,
    ).toBe(202);
    expect((await report(hidden.id)).status).toBe(404);
    expect(
      (await report(artifact.id, { 'sec-fetch-site': 'cross-site' })).status,
    ).toBe(403);
    const stored = fakeStore.t.sharedArtifactReport;
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toMatch(/203\.0\.113|Browser/);
    expect(stored[0]?.reporterUserId).toBeNull();
    const row = artifactRow(artifact.id);
    for (let i = 0; i < 999; i += 1)
      fakeStore.t.sharedArtifactReport.push({
        id: 5000 + i,
        artifactId: row.id,
      });
    sharedArtifactReportIpLimiter.reset();
    sharedArtifactReportArtifactLimiter.reset();
    expect((await report(artifact.id)).status).toBe(202);
    expect(fakeStore.t.sharedArtifactReport).toHaveLength(1000);
    expect(
      ok(
        await call(BOB, 'core.sharedArtifact.report', {
          artifactId: hidden.id,
          reason: 'spam',
        }),
      ).report.artifactId,
    ).toBe(hidden.id);
  });
});

describeOnEveryBackend('share events (P10)', () => {
  it('maps audience, public and takedown changes to events, and none for a private artifact', async () => {
    setOrgPublic(true);
    const priv = await publish(ALICE, PRIVATE);
    expect(fakeStore.t.shareEvent).toHaveLength(0);
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: artifact.id,
        public: true,
      }),
    );
    ok(
      await call(ALICE, 'core.sharedArtifact.updateAudience', {
        artifactId: artifact.id,
        audience: ORG_AUDIENCE,
      }),
    );
    ok(
      await call(DAVE, 'core.sharedArtifact.takedown', {
        artifactId: artifact.id,
        action: { type: 'take_down', reason: 'spam' },
      }),
    );
    ok(
      await call(DAVE, 'core.sharedArtifact.takedown', {
        artifactId: artifact.id,
        action: { type: 'restore' },
      }),
    );
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: priv.id,
        public: false,
      }),
    );
    expect(
      fakeStore.t.shareEvent.map((e) => `${e.eventType}:${e.audience}`),
    ).toEqual([
      'PUBLISHED:TEAM',
      'PUBLISHED:PUBLIC',
      'REVOKED:TEAM',
      'PUBLISHED:ORGANIZATION',
      'REVOKED:ORGANIZATION',
      'REVOKED:PUBLIC',
      'PUBLISHED:ORGANIZATION',
      'PUBLISHED:PUBLIC',
    ]);
    expect(
      fakeStore.t.shareEvent.every((e) => e.entityType === 'SHARED_ARTIFACT'),
    ).toBe(true);
  });
});

describeOnEveryBackend('no secrets leave the server', () => {
  it('never serializes a storage key, data key, URL or numeric id', async () => {
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    ok(
      await call(ALICE, 'core.sharedArtifact.grant.create', {
        artifactId: artifact.id,
        automation: { id: 'a1', label: 'Nightly' },
      }),
    );
    ok(
      await call(ALICE, 'core.sharedArtifact.get', { artifactId: artifact.id }),
    );
    ok(await call(BOB, 'core.sharedArtifact.list', { view: 'sharedWithMe' }));
    const all = serialized.join('\n');
    for (const row of [
      ...fakeStore.t.sharedArtifactRevision,
      ...fakeStore.t.sharedArtifactUpload,
    ]) {
      if (row.objectKey) expect(all).not.toContain(row.objectKey);
      if (row.encryptedDataKey) expect(all).not.toContain(row.encryptedDataKey);
    }
    expect(all).not.toMatch(/"artifacts\//);
    expect(all).not.toMatch(/https?:\/\//);
    expect(all).not.toMatch(
      /"(objectKey|encryptedDataKey|encryptionKeyVersion|bytesUsed|viewerKey)"/,
    );
  });
});

describeOnEveryBackend('organization setting and purge', () => {
  const teamService = () =>
    jest.requireActual<typeof import('@/lib/teams/team-service')>(
      '@/lib/teams/team-service',
    );

  it('lets only Owners and Admins write allowPublicArtifactSharing, and pauses links without clearing them', async () => {
    const { updateOrganizationConfig } = teamService();
    setOrgPublic(true);
    const artifact = await publish(ALICE, ORG_AUDIENCE);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: artifact.id,
        public: true,
      }),
    );
    const orgId = uuidFor('o', ORG);

    await expect(
      updateOrganizationConfig({ id: CAROL }, orgId, {
        allowPublicArtifactSharing: false,
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect((await content(artifact.id)).status).toBe(200);

    const config = await updateOrganizationConfig({ id: DAVE }, orgId, {
      allowPublicArtifactSharing: false,
    });
    expect(config.allowPublicArtifactSharing).toBe(false);
    expect((await content(artifact.id)).status).toBe(404);
    const paused = ok(
      await call(ALICE, 'core.sharedArtifact.get', { artifactId: artifact.id }),
    ).artifact;
    expect([paused.public.enabled, paused.publicSharingAllowed]).toEqual([
      true,
      false,
    ]);

    await updateOrganizationConfig({ id: DAVE }, orgId, {
      allowPublicArtifactSharing: true,
    });
    expect((await content(artifact.id)).status).toBe(200);
  });

  // CAN-10152: the organization's Bot modes ride the same config row, route
  // and Owner/Admin gate. The store runs transactions one after another, so a
  // "concurrent" second admin is modelled by the state production's
  // serialization retry leaves: the second write is checked against the
  // first's committed value.
  it('stores Bot modes for Owners and Admins only, refuses unknown ids and a default above the maximum', async () => {
    const orgId = uuidFor('o', ORG);
    const params = { params: Promise.resolve({ orgId }) };
    const configRoute = () =>
      jest.requireActual<
        typeof import('@/app/api/account/organizations/[orgId]/config/route')
      >('@/app/api/account/organizations/[orgId]/config/route');
    const { orgBotModePolicyFromConfig } = jest.requireActual<
      typeof import('@canopy/protocol/bots')
    >('@canopy/protocol/bots');
    const read = async (userId: number) => {
      const response = await configRoute().GET(
        new Request('https://example.com/x', {
          headers: { 'x-test-session': String(userId) },
        }),
        params,
      );
      expect(response.status).toBe(200);
      return orgBotModePolicyFromConfig(await response.json());
    };
    const save = async (userId: number, body: unknown) => {
      const response = await configRoute().PATCH(
        new Request('https://example.com/x', {
          method: 'PATCH',
          headers: {
            'x-test-session': String(userId),
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        }),
        params,
      );
      return { status: response.status, text: await response.text() };
    };
    const stored = () =>
      fakeStore.t.organizationConfig.find((c) => c.organizationId === ORG);

    // Nothing set: a member reads both as not set.
    expect(await read(CAROL)).toEqual({ defaultMode: null, maxMode: null });

    // A member can't write either value, known or not; nothing is stored.
    expect((await save(CAROL, { botMaxMode: 'asks-first' })).status).toBe(403);
    expect((await save(CAROL, { botDefaultMode: 'nope' })).status).toBe(403);
    expect(stored()?.botMaxMode ?? null).toBeNull();

    // An unknown id or a non-string is refused with a fixed message that
    // never echoes the input.
    for (const botDefaultMode of ['autopilot-plus<b>', 7]) {
      const refused = await save(DAVE, { botDefaultMode });
      expect(refused.status).toBe(400);
      expect(JSON.parse(refused.text)).toEqual({
        error: 'Choose one of the Bot modes.',
      });
    }
    expect(stored()?.botDefaultMode ?? null).toBeNull();

    // An Admin sets the default; a second save that lowers the maximum below
    // that stored default is refused and changes nothing.
    expect((await save(DAVE, { botDefaultMode: 'autopilot' })).status).toBe(
      200,
    );
    const above = await save(DAVE, { botMaxMode: 'asks-first' });
    expect(above.status).toBe(400);
    expect(JSON.parse(above.text).error).toBe(
      "The default Bot mode can't be higher than the highest mode members can use. Choose a lower default or a higher maximum.",
    );
    expect(await read(CAROL)).toEqual({
      defaultMode: 'autopilot',
      maxMode: null,
    });

    // Both in one save, default above maximum: refused.
    expect(
      (
        await save(DAVE, {
          botDefaultMode: 'autopilot',
          botMaxMode: 'read-only',
        })
      ).status,
    ).toBe(400);

    // Both in one save, valid together; the response carries them and a
    // member reads them back.
    const both = await save(DAVE, {
      botDefaultMode: 'asks-first',
      botMaxMode: 'decides-small-things',
    });
    expect(both.status).toBe(200);
    expect(orgBotModePolicyFromConfig(JSON.parse(both.text))).toEqual({
      defaultMode: 'asks-first',
      maxMode: 'decides-small-things',
    });
    expect(await read(CAROL)).toEqual({
      defaultMode: 'asks-first',
      maxMode: 'decides-small-things',
    });

    // An older client's save that doesn't send the fields leaves them alone.
    expect(
      (await save(DAVE, { allowPublicArtifactSharing: true })).status,
    ).toBe(200);
    expect(await read(CAROL)).toEqual({
      defaultMode: 'asks-first',
      maxMode: 'decides-small-things',
    });

    // Validated at read time: a garbled default reads as not set and a
    // garbled maximum as the lowest mode, never as autopilot. An unrelated
    // save still succeeds, and `null` clears a value.
    Object.assign(stored() ?? {}, {
      botDefaultMode: 'garbled',
      botMaxMode: 'garbled',
    });
    expect(await read(CAROL)).toEqual({
      defaultMode: null,
      maxMode: 'read-only',
    });
    // The garbled maximum caps like the lowest mode.
    expect((await save(DAVE, { botDefaultMode: 'asks-first' })).status).toBe(
      400,
    );
    expect(
      (await save(DAVE, { allowPublicArtifactSharing: false })).status,
    ).toBe(200);
    // Nothing read through validation is written back unasked.
    expect([stored()?.botDefaultMode, stored()?.botMaxMode]).toEqual([
      'garbled',
      'garbled',
    ]);
    expect((await save(DAVE, { botMaxMode: null })).status).toBe(200);
    expect((await save(DAVE, { botDefaultMode: null })).status).toBe(200);
    expect([stored()?.botDefaultMode, stored()?.botMaxMode]).toEqual([
      null,
      null,
    ]);
    expect(await read(CAROL)).toEqual({ defaultMode: null, maxMode: null });
  });

  it('purges the artifacts a deleted organization governs and queues their objects', async () => {
    const team = await publish(ALICE, TEAM_AUDIENCE);
    const org = await publish(BOB, ORG_AUDIENCE);
    const mine = await publish(ALICE, PRIVATE);
    const keys = fakeStore.t.sharedArtifactRevision
      .filter((r) =>
        [team.id, org.id].includes(
          fakeStore.t.sharedArtifact.find((a) => a.id === r.artifactId)
            ?.externalId,
        ),
      )
      .map((r) => r.objectKey);
    fakeStore.addMember(ORG, 7, 'OWNER');
    fakeStore.addUser({ id: 7 });
    // The purge steps outside shared artifacts touch models this store does
    // not model; they answer as empty tables.
    const empty = {
      findUnique: async () => null,
      deleteMany: async () => ({ count: 0 }),
      updateMany: async () => ({ count: 0 }),
    };
    const client = fakePrisma as Record<string, unknown>;
    const added: string[] = [];
    for (const model of [
      'billingAccount',
      'sharedContainerOwnerDepartureNotice',
      'userInvite',
      'organizationBranding',
      'digestPreference',
      'organizationGitHubConnection',
      'providerSubscriptionAccount',
      'organizationPlanPriceOverride',
      'billingBusinessBootstrap',
      'realtimeEvent',
      'ledgerScopeAudience',
      'ledgerGlobalScopeAudience',
    ])
      if (!(model in client)) {
        client[model] = empty;
        added.push(model);
      }
    try {
      await teamService().deleteOrganization({ id: 7 }, uuidFor('o', ORG));
    } finally {
      for (const model of added) delete client[model];
    }

    const left = fakeStore.t.sharedArtifact.map((a) => a.externalId);
    expect(left).toEqual([mine.id]);
    const queued = fakeStore.t.sharedArtifactObjectDeletion.map(
      (d) => d.objectKey,
    );
    expect(keys).toHaveLength(2);
    for (const key of keys) expect(queued).toContain(key);
  });
});

describeOnEveryBackend('departure and collection', () => {
  it('revokes only the departing person\u2019s grants, sparing organization admins on a team change', async () => {
    const team = await publish(ALICE, TEAM_AUDIENCE);
    const bobs = await publish(BOB, TEAM_AUDIENCE);
    const org = await publish(ALICE, ORG_AUDIENCE);
    const mine = await publish(ALICE, PRIVATE);
    const grant = (user: number, id: string, automation: string) =>
      call(user, 'core.sharedArtifact.grant.create', {
        artifactId: id,
        automation: { id: automation, label: automation },
      }).then((o) => ok(o).grant.id);
    const aliceTeam = await grant(ALICE, team.id, 'a');
    const daveTeam = await grant(DAVE, team.id, 'd');
    const aliceOrg = await grant(ALICE, org.id, 'a');
    const aliceMine = await grant(ALICE, mine.id, 'a');
    const bobTeam = await grant(BOB, bobs.id, 'b');
    const revoked = (id: string) =>
      fakeStore.t.sharedArtifactRepublishGrant.find((g) => g.externalId === id)
        ?.revokedAt !== null;

    // setSubTeamMembership to [ALICE]: Bob leaves the team; Dave is an admin.
    await revokeSharedArtifactGrantsOnTeamDeparture(fakePrisma, {
      organizationId: ORG,
      organizationTeamId: TEAM,
      memberUserIds: [ALICE],
    });
    expect([revoked(bobTeam), revoked(daveTeam), revoked(aliceTeam)]).toEqual([
      true,
      false,
      false,
    ]);

    // Alice leaves the organization: her grants on what it governs go; her personal grant stays.
    await revokeSharedArtifactGrantsOnOrganizationDeparture(fakePrisma, {
      organizationId: ORG,
      userId: ALICE,
    });
    expect([revoked(aliceTeam), revoked(aliceOrg), revoked(aliceMine)]).toEqual(
      [true, true, false],
    );
  });

  it('collects expired uploads and queues their objects, sparing committed keys', async () => {
    const committed = await publish(ALICE, PRIVATE);
    const expired = await upload(ALICE, Buffer.from('<p>late</p>'));
    const row = fakeStore.t.sharedArtifactUpload.find(
      (u) => u.externalId === expired.id,
    );
    if (row) row.expiresAt = new Date(Date.now() - 1000);
    const result = await runSharedArtifactGc();
    expect(result.expiredUploadsDeleted).toBe(1);
    expect(
      fakeStore.t.sharedArtifactObjectDeletion.map((d) => d.objectKey),
    ).toEqual([`artifacts/${expired.id}`]);
    ok(
      await call(ALICE, 'core.sharedArtifact.unshare', {
        artifactId: committed.id,
      }),
    );
    expect(fakeStore.t.sharedArtifactObjectDeletion).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Operations route (CAN-8018)
// ---------------------------------------------------------------------------

describeOnEveryBackend('operations route', () => {
  type Caller =
    | { readonly browser: number }
    | { readonly desktop: number }
    | { readonly bearer: string }
    | null;

  async function route(
    caller: Caller,
    method: string,
    params: Record<string, unknown>,
    headers: Record<string, string> = {},
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each case reads its own result shape
  ): Promise<{ status: number; body: any }> {
    const auth: Record<string, string> =
      caller === null
        ? {}
        : 'browser' in caller
          ? { 'x-test-session': String(caller.browser) }
          : 'desktop' in caller
            ? { authorization: `Bearer csk_key-${caller.desktop}` }
            : { authorization: `Bearer ${caller.bearer}` };
    const response = await handleSharedArtifactOperation(
      new Request('https://example.com/api/v1/shared-artifacts/operations', {
        method: 'POST',
        // An empty override drops the header.
        headers: Object.fromEntries(
          Object.entries({
            'content-type': 'application/json',
            'sec-fetch-site': 'same-origin',
            'x-test-ip': '203.0.113.9',
            ...auth,
            ...headers,
          }).filter(([, value]) => value !== ''),
        ),
        body: JSON.stringify({ method, params }),
      }),
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    return { status: response.status, body: await response.json() };
  }

  const keyed = (params: Record<string, unknown>) => ({
    ...params,
    _meta: { idempotencyKey: `route-${++keyCounter}` },
  });

  it('serves browser reads and audience changes, desktop stage and commit, and refuses a browser stage', async () => {
    const staged = await route(
      { desktop: ALICE },
      'core.sharedArtifact.stage',
      keyed({
        target: { type: 'new' },
        kind: 'html',
        mediaType: 'text/html',
        byteLength: HTML.byteLength,
        sha256: sha(HTML),
      }),
    );
    expect(staged.status).toBe(200);
    const uploadPath: string = staged.body.result.upload.uploadPath;
    expect(
      (
        await handleSharedArtifactUpload(
          uploadRequest(uploadPath, HTML, `key-${ALICE}`),
          uploadPath.split('/').at(-1) ?? '',
        )
      ).status,
    ).toBe(204);
    const committed = await route(
      { desktop: ALICE },
      'core.sharedArtifact.commit',
      keyed({
        uploadId: staged.body.result.upload.id,
        mode: { type: 'create', title: 'Report', audience: TEAM_AUDIENCE },
      }),
    );
    expect(committed.status).toBe(200);
    const artifactId: string = committed.body.result.artifact.id;

    const read = await route({ browser: BOB }, 'core.sharedArtifact.get', {
      artifactId,
    });
    expect(read.status).toBe(200);
    expect(read.body.result.artifact.shareScope).toBe('team');

    const moved = await route(
      { browser: ALICE },
      'core.sharedArtifact.updateAudience',
      keyed({ artifactId, audience: ORG_AUDIENCE }),
    );
    expect(moved.status).toBe(200);
    expect(moved.body.result.artifact.shareScope).toBe('organization');

    const browserStage = await route(
      { browser: ALICE },
      'core.sharedArtifact.stage',
      keyed({
        target: { type: 'new' },
        kind: 'html',
        mediaType: 'text/html',
        byteLength: HTML.byteLength,
        sha256: sha(HTML),
      }),
    );
    expect(browserStage.status).toBe(404);
    expect(browserStage.body.error.kind).toBe('capability_unavailable');
  });

  it('serves a signed-out caller only a public get, and never serves a bad key as signed out', async () => {
    setOrgPublic(true);
    const team = await publish(ALICE, TEAM_AUDIENCE);
    const shown = await publish(ALICE, TEAM_AUDIENCE);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: shown.id,
        public: true,
      }),
    );

    const open = await route(null, 'core.sharedArtifact.get', {
      artifactId: shown.id,
    });
    expect(open.status).toBe(200);
    expect(open.body.result.artifact.permissions.canEdit).toBe(false);
    expect(open.body.result).toEqual({
      artifact: await readSharedArtifactForPage(null, shown.id),
    });
    const hidden = await route(null, 'core.sharedArtifact.get', {
      artifactId: team.id,
    });
    expect(hidden.status).toBe(404);
    expect(hidden.body.error.kind).toBe('not_found');
    // Indistinguishable from an artifact that does not exist.
    const missing = await route(null, 'core.sharedArtifact.get', {
      artifactId: '90000000-0000-4000-8000-000000000999',
    });
    expect(missing).toEqual(hidden);

    const write = await route(
      null,
      'core.sharedArtifact.setPublic',
      keyed({ artifactId: shown.id, public: false }),
    );
    expect(write.status).toBe(401);
    expect(write.body.error.kind).toBe('unauthenticated');
    expect(artifactRow(shown.id).isPublic).toBe(true);

    for (const bearer of ['csk_bogus', 'not-a-desktop-key']) {
      const dead = await route({ bearer }, 'core.sharedArtifact.get', {
        artifactId: shown.id,
      });
      expect(dead.status).toBe(401);
      expect(dead.body.error.kind).toBe('unauthenticated');
    }
  });

  it('refuses a cross-site request, a foreign-origin cookie write and an unlisted method', async () => {
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    const crossSite = await route(
      { browser: ALICE },
      'core.sharedArtifact.get',
      { artifactId: artifact.id },
      { 'sec-fetch-site': 'cross-site' },
    );
    expect(crossSite.status).toBe(403);
    const foreign = await route(
      { browser: ALICE },
      'core.sharedArtifact.unshare',
      keyed({ artifactId: artifact.id }),
      { 'sec-fetch-site': '', origin: 'https://attacker.example' },
    );
    expect(foreign.status).toBe(403);
    expect(foreign.body.error.kind).toBe('permission_denied');
    expect(artifactRow(artifact.id)).toBeDefined();

    const unlisted = await route({ desktop: ALICE }, 'core.chat.list', {
      artifactId: artifact.id,
    });
    expect(unlisted.status).toBe(404);
    expect(unlisted.body.error.kind).toBe('capability_unavailable');
  });

  it('admits republish and grants for a desktop key only (CAN-8019, D4)', async () => {
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    // A cookie session still answers capability_unavailable for all three.
    for (const [method, params] of [
      [
        'core.sharedArtifact.grant.create',
        { artifactId: artifact.id, automation: { id: 'r1', label: 'Route' } },
      ],
      [
        'core.sharedArtifact.grant.revoke',
        { artifactId: artifact.id, grantId: uuidFor('u', 998) },
      ],
      [
        'core.sharedArtifact.republish',
        {
          artifactId: artifact.id,
          grantId: uuidFor('u', 998),
          uploadId: uuidFor('u', 999),
          automationId: 'r1',
        },
      ],
    ] as const) {
      const refused = await route({ browser: ALICE }, method, keyed(params));
      expect(refused.status).toBe(404);
      expect(refused.body.error.kind).toBe('capability_unavailable');
    }

    const created = await route(
      { desktop: ALICE },
      'core.sharedArtifact.grant.create',
      keyed({
        artifactId: artifact.id,
        automation: { id: 'r1', label: 'Route' },
      }),
    );
    expect(created.status).toBe(200);
    const grantId: string = created.body.result.grant.id;
    const bytes = Buffer.from('<p>route</p>');
    const stageParams = {
      target: { type: 'revision', artifactId: artifact.id, grantId },
      kind: 'html',
      mediaType: 'text/html',
      byteLength: bytes.byteLength,
      sha256: sha(bytes),
    };
    const staged = await route(
      { desktop: ALICE },
      'core.sharedArtifact.stage',
      keyed(stageParams),
    );
    expect(staged.status).toBe(200);
    const uploadPath: string = staged.body.result.upload.uploadPath;
    expect(
      (
        await handleSharedArtifactUpload(
          uploadRequest(uploadPath, bytes, `key-${ALICE}`),
          uploadPath.split('/').at(-1) ?? '',
        )
      ).status,
    ).toBe(204);
    const republished = await route(
      { desktop: ALICE },
      'core.sharedArtifact.republish',
      keyed({
        artifactId: artifact.id,
        grantId,
        uploadId: staged.body.result.upload.id,
        automationId: 'r1',
      }),
    );
    expect(republished.status).toBe(200);
    expect(republished.body.result.artifact.latestRevision.republish).toEqual({
      grantId,
      automationLabel: 'Route',
    });

    const revoked = await route(
      { desktop: ALICE },
      'core.sharedArtifact.grant.revoke',
      keyed({ artifactId: artifact.id, grantId }),
    );
    expect(revoked.status).toBe(200);
    expect(revoked.body.result.grant.revokedAt).not.toBeNull();
    // Refused at stage, so nothing is uploaded.
    const saves = storage.saves;
    const refusedStage = await route(
      { desktop: ALICE },
      'core.sharedArtifact.stage',
      keyed(stageParams),
    );
    expect(refusedStage.status).toBe(403);
    expect(refusedStage.body.error).toMatchObject({
      kind: 'permission_denied',
      code: code('grantRequired'),
    });
    expect(storage.saves).toBe(saves);
  });

  it('takes down only for a caller with canTakedown', async () => {
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    const action = { type: 'take_down', reason: 'spam' };
    const refused = await route(
      { browser: BOB },
      'core.sharedArtifact.takedown',
      keyed({ artifactId: artifact.id, action }),
    );
    expect(refused.status).toBe(404);
    expect(artifactRow(artifact.id).takenDownAt).toBeNull();
    const taken = await route(
      { browser: DAVE },
      'core.sharedArtifact.takedown',
      keyed({ artifactId: artifact.id, action }),
    );
    expect(taken.status).toBe(200);
    expect(taken.body.result.artifact.takedown.reason).toBe('spam');
  });
});

// ---------------------------------------------------------------------------
// Site artifacts (CAN-8079)
// ---------------------------------------------------------------------------

describeOnEveryBackend('site artifacts (CAN-8079)', () => {
  const SITE_TYPE = SHARED_ARTIFACT_SITE_MEDIA_TYPE;
  const bundle = (
    pages: readonly { path: string; html: string }[] = [
      { path: 'index.html', html: '<a href="about.html">About</a>' },
      { path: 'about.html', html: '<p>About</p>' },
    ],
  ) => Buffer.from(serializeSharedArtifactSiteBundle(pages), 'utf8');

  const stageSite = (
    bytes: Buffer,
    target: Record<string, unknown> = { type: 'new' },
    kind = 'site',
    mediaType: string = SITE_TYPE,
  ) =>
    call(ALICE, 'core.sharedArtifact.stage', {
      target,
      kind,
      mediaType,
      byteLength: bytes.byteLength,
      sha256: sha(bytes),
    });

  const putSite = async (bytes: Buffer): Promise<number> => {
    const staged = ok(await stageSite(bytes)).upload;
    return (
      await handleSharedArtifactUpload(
        uploadRequest(staged.uploadPath, bytes, `key-${ALICE}`),
        staged.uploadPath.split('/').at(-1),
      )
    ).status;
  };

  it('stages, uploads, commits and serves a site bundle inert', async () => {
    const bytes = bundle();
    const staged = ok(await stageSite(bytes)).upload;
    const put = await handleSharedArtifactUpload(
      uploadRequest(staged.uploadPath, bytes, `key-${ALICE}`),
      staged.uploadPath.split('/').at(-1),
    );
    expect(put.status).toBe(204);
    const { artifact } = ok(
      await call(ALICE, 'core.sharedArtifact.commit', {
        uploadId: staged.id,
        mode: { type: 'create', title: 'Site', audience: PRIVATE },
      }),
    );
    expect(artifact).toMatchObject({ kind: 'site', mediaType: SITE_TYPE });
    expect(artifactRow(artifact.id).kind).toBe('SITE');
    const response = await content(artifact.id, {
      'x-test-session': String(ALICE),
    });
    expect(response.status).toBe(200);
    // Never text/html: the bundle is served as inert bytes like every kind.
    expect(response.headers.get('content-type')).toBe(
      'application/octet-stream',
    );
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-security-policy')).toBe('sandbox');
    expect(response.headers.get(SHARED_ARTIFACT_MEDIA_TYPE_HEADER)).toBe(
      SITE_TYPE,
    );
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  });

  it('refuses a bundle the contract parser refuses, with 422 and nothing stored', async () => {
    const valid = { version: 1, entry: 'index.html' };
    const index = { path: 'index.html', html: 'i' };
    const bodies: Buffer[] = [
      Buffer.from('<!doctype html><p>not a bundle</p>'),
      Buffer.from([0x7b, 0xff, 0xfe, 0x7d]),
      Buffer.from(JSON.stringify({ ...valid, pages: [] })),
      Buffer.from(
        JSON.stringify({
          ...valid,
          pages: [
            index,
            ...Array.from({ length: 50 }, (_, i) => ({
              path: `p${String(i)}.html`,
              html: 'p',
            })),
          ],
        }),
      ),
      Buffer.from(
        JSON.stringify({
          ...valid,
          pages: [index, { path: '../x.html', html: '' }],
        }),
      ),
      Buffer.from(
        JSON.stringify({
          ...valid,
          pages: [
            index,
            { path: 'A.html', html: '' },
            { path: 'a.html', html: '' },
          ],
        }),
      ),
      Buffer.from(JSON.stringify({ ...valid, pages: [index], extra: 1 })),
      Buffer.from(JSON.stringify({ ...valid, version: 2, pages: [index] })),
      Buffer.from(
        JSON.stringify({ ...valid, pages: [{ path: 'a.html', html: '' }] }),
      ),
    ];
    for (const body of bodies) expect(await putSite(body)).toBe(422);
    expect(storage.saves).toBe(0);
    expect(await putSite(bundle())).toBe(204);
    expect(storage.saves).toBe(1);
  });

  it('refuses an oversized bundle and mismatched kind and media type at stage', async () => {
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.stage', {
          target: { type: 'new' },
          kind: 'site',
          mediaType: SITE_TYPE,
          byteLength: 8 * 1024 * 1024 + 1,
          sha256: sha(bundle()),
        }),
      ),
    ).toEqual({ kind: 'failed_precondition', code: code('tooLarge') });
    expect(
      refusal(await stageSite(bundle(), { type: 'new' }, 'site', 'text/html')),
    ).toEqual({ kind: 'invalid_argument', code: code('unsupportedContent') });
    expect(
      refusal(await stageSite(bundle(), { type: 'new' }, 'html', SITE_TYPE)),
    ).toEqual({ kind: 'invalid_argument', code: code('unsupportedContent') });
  });

  it("keeps an artifact's kind: a site can't revise an html artifact, or the reverse", async () => {
    const html = await publish(ALICE, PRIVATE);
    expect(
      refusal(
        await stageSite(bundle(), { type: 'revision', artifactId: html.id }),
      ),
    ).toEqual({ kind: 'invalid_argument', code: code('unsupportedContent') });
    const bytes = bundle();
    const staged = ok(await stageSite(bytes)).upload;
    await handleSharedArtifactUpload(
      uploadRequest(staged.uploadPath, bytes, `key-${ALICE}`),
      staged.uploadPath.split('/').at(-1),
    );
    const { artifact: site } = ok(
      await call(ALICE, 'core.sharedArtifact.commit', {
        uploadId: staged.id,
        mode: { type: 'create', title: 'Site', audience: PRIVATE },
      }),
    );
    expect(
      refusal(
        await stage(ALICE, HTML, { type: 'revision', artifactId: site.id }),
      ),
    ).toEqual({ kind: 'invalid_argument', code: code('unsupportedContent') });
  });
});

// ---------------------------------------------------------------------------
// Posters and page counts (CAN-8231)
// ---------------------------------------------------------------------------

describeOnEveryBackend('posters and page counts (CAN-8231)', () => {
  /** A PNG whose IHDR declares `width` by `height`; the route reads only the header. */
  const png = (width = 640, height = 400, fill = 0) => {
    const header = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
    header.writeUInt32BE(13, 8);
    header.write('IHDR', 12, 'latin1');
    header.writeUInt32BE(width, 16);
    header.writeUInt32BE(height, 20);
    header.writeUInt8(8, 24);
    header.writeUInt8(6, 25);
    return Buffer.concat([header, Buffer.alloc(64, fill)]);
  };
  /** A lossless WebP (VP8L) declaring `width` by `height`. */
  const webp = (width = 640, height = 400) => {
    const bytes = Buffer.alloc(40);
    bytes.write('RIFF', 0, 'latin1');
    bytes.writeUInt32LE(32, 4);
    bytes.write('WEBP', 8, 'latin1');
    bytes.write('VP8L', 12, 'latin1');
    bytes.writeUInt32LE(20, 16);
    bytes.writeUInt8(0x2f, 20);
    const bits = (width - 1) | ((height - 1) << 14);
    bytes.writeUInt32LE(bits >>> 0, 21);
    return bytes;
  };
  const POSTER = png();
  const posterOf = (bytes: Buffer, mediaType = 'image/png') => ({
    mediaType,
    byteLength: bytes.byteLength,
    sha256: sha(bytes),
  });

  const put = async (uploadPath: string, bytes: Buffer, userId = ALICE) =>
    (
      await handleSharedArtifactUpload(
        uploadRequest(uploadPath, bytes, `key-${userId}`),
        uploadPath.split('/').at(-1) ?? '',
      )
    ).status;

  /**
   * Stages `bytes`, then `poster` against that upload: `stage` never takes
   * a poster (CAN-8247). Answers the first refusal, or both uploads.
   */
  const stageAndPoster = async (
    userId: number,
    bytes: Buffer,
    target: Record<string, unknown> | undefined,
    poster: Record<string, unknown>,
  ): Promise<Outcome> => {
    const staged = await stage(userId, bytes, target);
    if (!staged.ok) return staged;
    const posted = await call(userId, 'core.sharedArtifact.stagePoster', {
      uploadId: staged.result.upload.id,
      poster,
    });
    if (!posted.ok) return posted;
    return { ok: true, result: { ...staged.result, ...posted.result } };
  };

  /** Stages `bytes` and `poster`, uploads both (the poster unless `skipPoster`). */
  const stageWithPoster = async (
    bytes: Buffer,
    poster: Buffer,
    options: {
      target?: Record<string, unknown>;
      skipPoster?: boolean;
      mediaType?: string;
      userId?: number;
    } = {},
  ) => {
    const userId = options.userId ?? ALICE;
    const result = ok(
      await stageAndPoster(
        userId,
        bytes,
        options.target,
        posterOf(poster, options.mediaType),
      ),
    );
    expect(await put(result.upload.uploadPath, bytes, userId)).toBe(204);
    if (options.skipPoster !== true)
      expect(await put(result.posterUpload.uploadPath, poster, userId)).toBe(
        204,
      );
    return result;
  };

  const publishWithPoster = async (
    audience: Audience,
    poster: Buffer = POSTER,
    userId = ALICE,
  ) => {
    const staged = await stageWithPoster(HTML, poster, { userId });
    return ok(
      await call(userId, 'core.sharedArtifact.commit', {
        uploadId: staged.upload.id,
        mode: { type: 'create', title: 'Report', audience },
      }),
    ).artifact;
  };

  const posterRequest = (
    artifactId: string,
    headers: Record<string, string> = {},
  ) =>
    new Request(`https://example.com${sharedArtifactPosterPath(artifactId)}`, {
      headers,
    });

  const poster = async (
    artifactId: string,
    headers: Record<string, string> = {},
  ) => {
    const response = await handleSharedArtifactPoster(
      posterRequest(artifactId, headers),
      artifactId,
    );
    await Promise.all(mockAfter.splice(0));
    if (response.body === null) return response;
    const bytes = new Uint8Array(await response.arrayBuffer());
    return new Response(bytes, {
      status: response.status,
      headers: response.headers,
    });
  };

  const expectInert = (response: Response) => {
    expect(response.headers.get('content-type')).toBe(
      'application/octet-stream',
    );
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-disposition')).toBe('attachment');
    expect(response.headers.get('content-security-policy')).toBe('sandbox');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('cross-origin-resource-policy')).toBe(
      'same-origin',
    );
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  };

  it('stages a poster for the revision, describes it on the DTO and serves it inert', async () => {
    const staged = ok(
      await stageAndPoster(ALICE, HTML, { type: 'new' }, posterOf(POSTER)),
    );
    expect(staged.posterUpload.uploadPath).toBe(
      sharedArtifactUploadPath(staged.posterUpload.id),
    );
    expect(staged.posterUpload.maxBytes).toBe(POSTER.byteLength);
    expect(staged.posterUpload.id).not.toBe(staged.upload.id);
    // `stage` answers no poster upload and refuses a declared poster
    // (CAN-8247): posters are staged only with `stagePoster`.
    expect(ok(await stage(ALICE, HTML)).posterUpload).toBeUndefined();
    expect(
      refusal(
        await stage(ALICE, HTML, { type: 'new' }, { poster: posterOf(POSTER) }),
      ).kind,
    ).toBe('invalid_argument');

    const artifact = await publishWithPoster(TEAM_AUDIENCE);
    expect(artifact.latestRevision.poster).toEqual(posterOf(POSTER));
    const listed = ok(
      await call(BOB, 'core.sharedArtifact.list', { view: 'sharedWithMe' }),
    ).artifacts.find((a: { id: string }) => a.id === artifact.id);
    expect(listed.latestRevision.poster).toEqual(posterOf(POSTER));

    const served = await poster(artifact.id, {
      'x-test-session': String(BOB),
    });
    expect(served.status).toBe(200);
    expectInert(served);
    expect(served.headers.get(SHARED_ARTIFACT_MEDIA_TYPE_HEADER)).toBe(
      'image/png',
    );
    expect(served.headers.get('etag')).toBe(`"${sha(POSTER)}"`);
    expect(Buffer.from(await served.arrayBuffer())).toEqual(POSTER);
  });

  it('authorizes a poster exactly as the content, and never counts a view', async () => {
    const team = await publishWithPoster(TEAM_AUDIENCE);
    const both = async (id: string, headers: Record<string, string>) => [
      (await content(id, headers)).status,
      (await poster(id, headers)).status,
    ];
    // The creator, a teammate, a platform administrator (P3): both readable.
    for (const viewer of [ALICE, BOB, PAT])
      expect(await both(team.id, { 'x-test-session': String(viewer) })).toEqual(
        [200, 200],
      );
    // Org member off the team, another org, signed out, a bad desktop key.
    const denied: Record<string, string>[] = [
      { 'x-test-session': String(CAROL) },
      { 'x-test-session': String(EVE) },
      { 'x-test-ip': '203.0.113.7' },
      { authorization: 'Bearer nope' },
    ];
    for (const headers of denied)
      expect(await both(team.id, headers)).toEqual([404, 404]);
    // A desktop key reads as its account, as on the content route.
    expect(
      await both(team.id, { authorization: `Bearer csk_key-${BOB}` }),
    ).toEqual([200, 200]);
    // A signed-in viewer whose account is inactive is treated as signed out
    // (P13).
    setStatus(BOB, 'INACTIVE');
    expect(await both(team.id, { 'x-test-session': String(BOB) })).toEqual([
      404, 404,
    ]);
    setStatus(BOB, 'ACTIVE');

    // A public link: signed-out readers get both; a publisher whose account
    // is no longer active, or a paused link, takes both away.
    const open = await publishWithPoster(PRIVATE);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: open.id,
        public: true,
      }),
    );
    expect(await both(open.id, { 'x-test-ip': '203.0.113.8' })).toEqual([
      200, 200,
    ]);
    setStatus(ALICE, 'INACTIVE');
    expect(await both(open.id, { 'x-test-ip': '203.0.113.8' })).toEqual([
      404, 404,
    ]);
    setStatus(ALICE, 'ACTIVE');

    // Taken down: only managers (and the platform) still read either.
    ok(
      await call(DAVE, 'core.sharedArtifact.takedown', {
        artifactId: team.id,
        action: { type: 'take_down', reason: 'spam' },
      }),
    );
    expect(await both(team.id, { 'x-test-session': String(BOB) })).toEqual([
      404, 404,
    ]);
    expect(await both(team.id, { 'x-test-session': String(ALICE) })).toEqual([
      200, 200,
    ]);

    // Poster reads above were never views; only the content reads count.
    const views = artifactRow(open.id).viewCount;
    await poster(open.id, { 'x-test-ip': '203.0.113.9' });
    await poster(open.id, { 'x-test-session': String(BOB) });
    expect(artifactRow(open.id).viewCount).toBe(views);

    // A document or image navigation is refused before any lookup.
    for (const destination of ['document', 'image', 'iframe'])
      expect(
        (await poster(open.id, { 'sec-fetch-dest': destination })).status,
      ).toBe(403);
    expect((await poster(uuidFor('u', 999))).status).toBe(404);
  });

  it('limits signed-out poster reads like content reads, before storage', async () => {
    const open = await publishWithPoster(PRIVATE);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: open.id,
        public: true,
      }),
    );
    for (let i = 0; i < 600; i += 1)
      sharedArtifactPublicReadArtifactLimiter.consume(`artifact:${open.id}`);
    const reads = storage.reads;
    const limited = await poster(open.id, { 'x-test-ip': '203.0.113.10' });
    expect(limited.status).toBe(429);
    expectInert(limited);
    expect(storage.reads).toBe(reads);
  });

  it('replaces the poster with each revision; a revision without one has none', async () => {
    const artifact = await publishWithPoster(PRIVATE);
    const next = Buffer.from('<!doctype html><p>Second</p>');
    const second = png(640, 400, 9);
    const staged = await stageWithPoster(next, second, {
      target: { type: 'revision', artifactId: artifact.id },
    });
    const revised = ok(
      await call(ALICE, 'core.sharedArtifact.commit', {
        uploadId: staged.upload.id,
        mode: { type: 'revise' },
      }),
    ).artifact;
    expect(revised.latestRevision.poster).toEqual(posterOf(second));
    const served = await poster(artifact.id, {
      'x-test-session': String(ALICE),
    });
    expect(Buffer.from(await served.arrayBuffer())).toEqual(second);

    // A failed capture: a revision with no poster shows none, and doesn't
    // inherit the previous one.
    const third = Buffer.from('<!doctype html><p>Third</p>');
    const plain = await upload(ALICE, third, {
      type: 'revision',
      artifactId: artifact.id,
    });
    const bare = ok(
      await call(ALICE, 'core.sharedArtifact.commit', {
        uploadId: plain.id,
        mode: { type: 'revise' },
      }),
    ).artifact;
    expect(bare.latestRevision.poster).toBeUndefined();
    expect(
      (await poster(artifact.id, { 'x-test-session': String(ALICE) })).status,
    ).toBe(404);
  });

  it('names only a public artifact in its unfurl, and draws its card signed out from the poster', async () => {
    const brand = resolveBrandById('canopy');
    if (brand === null) throw new Error('no canopy brand');
    const origin = new URL('https://example.com');
    const card = async (id: string, headers: Record<string, string> = {}) => {
      mockCards.length = 0;
      const response = await handleSharedArtifactCard(
        new Request(`https://example.com/api/v1/shared-artifacts/${id}/card`, {
          headers,
        }),
        id,
      );
      await Promise.all(mockAfter.splice(0));
      return { response, drawn: JSON.stringify(mockCards[0]?.element ?? null) };
    };
    const metadataFor = async (id: string, userId: number | null) =>
      buildSharedArtifactPageMetadata({
        brand,
        origin,
        artifact: await readSharedArtifactForPage(
          userId === null
            ? null
            : await resolveSharedArtifactReadViewer(accountUser(userId)),
          id,
        ),
      });

    // A team artifact: its teammate's tab names it, but no unfurl tag does,
    // and they match a missing artifact's; its card is 404 even with the
    // teammate's cookies, so the card never shows more than a public link.
    const team = await publishWithPoster(TEAM_AUDIENCE);
    const teammate = await metadataFor(team.id, BOB);
    const missing = await metadataFor(uuidFor('u', 998), null);
    expect(teammate.title).toEqual({ absolute: 'Report · Canopy' });
    for (const field of ['openGraph', 'twitter', 'description'] as const)
      expect(teammate[field]).toEqual(missing[field]);
    expect(JSON.stringify(teammate.openGraph)).not.toContain('Report');
    expect(JSON.stringify(teammate.openGraph)).not.toContain(team.id);
    expect(
      (await card(team.id, { 'x-test-session': String(BOB) })).response.status,
    ).toBe(404);

    // Public: the unfurl names it, links its own card, and the card draws
    // the decrypted poster. Reading it is never a view.
    const mine = await publishWithPoster(PRIVATE);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: mine.id,
        public: true,
      }),
    );
    const open = await metadataFor(mine.id, null);
    const og = JSON.stringify(open.openGraph);
    expect(og).toContain('"title":"Report · Canopy"');
    expect(og).toContain(`/api/v1/shared-artifacts/${mine.id}/card?v=`);
    expect(open.robots).toEqual({ index: false, follow: false });
    const views = artifactRow(mine.id).viewCount;
    const drawn = await card(mine.id, { 'x-test-ip': '203.0.113.20' });
    expect(drawn.response.status).toBe(200);
    expect(drawn.response.headers.get('content-type')).toBe('image/png');
    expect(drawn.response.headers.get('cache-control')).toBe(
      'public, max-age=300',
    );
    expect(drawn.drawn).toContain(
      `data:image/png;base64,${POSTER.toString('base64')}`,
    );
    expect(artifactRow(mine.id).viewCount).toBe(views);

    // At the pod's read cap the poster isn't read: the text card, uncached,
    // so the next fetch can draw it whole.
    const held = Array.from({ length: 32 }, () =>
      sharedArtifactContentReadPodLimiter.acquire('pod'),
    );
    const busy = await card(mine.id, { 'x-test-ip': '203.0.113.21' });
    held.forEach((release) => release?.());
    expect(busy.response.status).toBe(200);
    expect(busy.response.headers.get('cache-control')).toBe('no-store');
    expect(busy.drawn).toContain('Report');
    expect(busy.drawn).not.toContain('data:image/png');

    // A WebP poster isn't decoded: the card is the text card, not an error.
    const second = await stageWithPoster(
      Buffer.from('<!doctype html><p>Second</p>'),
      webp(),
      {
        target: { type: 'revision', artifactId: mine.id },
        mediaType: 'image/webp',
      },
    );
    ok(
      await call(ALICE, 'core.sharedArtifact.commit', {
        uploadId: second.upload.id,
        mode: { type: 'revise' },
      }),
    );
    const text = await card(mine.id, { 'x-test-ip': '203.0.113.20' });
    expect(text.response.status).toBe(200);
    expect(text.drawn).toContain('Report');
    expect(text.drawn).not.toContain('data:image/webp');

    // The link turned off: back to generic tags and a 404 card, even for
    // the owner's own cookies.
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: mine.id,
        public: false,
      }),
    );
    expect(
      JSON.stringify((await metadataFor(mine.id, ALICE)).openGraph),
    ).not.toContain('Report');
    expect(
      (await card(mine.id, { 'x-test-session': String(ALICE) })).response
        .status,
    ).toBe(404);
    expect((await card('not-a-uuid')).response.status).toBe(404);

    // The generic card names no artifact and is drawn at most once per
    // brand, then served from memory.
    mockCards.length = 0;
    for (let i = 0; i < 2; i += 1) {
      const generic = await handleSharedArtifactGenericCard(
        new Request('https://example.com/api/v1/shared-artifacts/card'),
      );
      expect(generic.status).toBe(200);
      expect(generic.headers.get('content-type')).toBe('image/png');
      expect(generic.headers.get('cache-control')).toBe('public, max-age=3600');
    }
    expect(mockCards.length).toBeLessThanOrEqual(1);
    for (const drawn of mockCards)
      expect(JSON.stringify(drawn.element)).not.toContain('Report');
  });

  it('publishes without a poster whose bytes never arrived, and discards its upload', async () => {
    const staged = await stageWithPoster(HTML, POSTER, { skipPoster: true });
    const { artifact } = ok(
      await call(ALICE, 'core.sharedArtifact.commit', {
        uploadId: staged.upload.id,
        mode: { type: 'create', title: 'No poster', audience: PRIVATE },
      }),
    );
    expect(artifact.latestRevision.poster).toBeUndefined();
    expect(artifactRow(artifact.id).bytesUsed).toBe(BigInt(HTML.byteLength));
    // The poster's upload is gone, so a late PUT finds nothing open.
    expect(await put(staged.posterUpload.uploadPath, POSTER)).not.toBe(204);
    expect(
      fakeStore.t.sharedArtifactUpload.some(
        (u) => u.externalId === staged.posterUpload.id,
      ),
    ).toBe(false);
  });

  it('binds a poster through republish too', async () => {
    const artifact = await publishWithPoster(PRIVATE);
    const { grant } = ok(
      await call(ALICE, 'core.sharedArtifact.grant.create', {
        artifactId: artifact.id,
        automation: { id: 'nightly', label: 'Nightly' },
      }),
    );
    const next = Buffer.from('<!doctype html><p>Nightly</p>');
    const second = webp();
    const staged = await stageWithPoster(next, second, {
      target: { type: 'revision', artifactId: artifact.id, grantId: grant.id },
      mediaType: 'image/webp',
    });
    const republished = ok(
      await call(ALICE, 'core.sharedArtifact.republish', {
        artifactId: artifact.id,
        grantId: grant.id,
        uploadId: staged.upload.id,
        automationId: 'nightly',
      }),
    ).artifact;
    expect(republished.latestRevision.poster).toEqual(
      posterOf(second, 'image/webp'),
    );
  });

  it('counts posters toward quota and queues their objects with the revision', async () => {
    const artifact = await publishWithPoster(PRIVATE);
    expect(artifactRow(artifact.id).bytesUsed).toBe(
      BigInt(HTML.byteLength + POSTER.byteLength),
    );
    // The early refusal at stage counts the content alone (CAN-8238): with
    // room for a revision but not its poster, both stages go ahead, and one
    // without room for the content is refused.
    const padding = await publish(ALICE, PRIVATE);
    const quota = 100 * 1024 * 1024;
    artifactRow(padding.id).bytesUsed = BigInt(
      quota - HTML.byteLength - 1 - Number(artifactRow(artifact.id).bytesUsed),
    );
    const revision = { type: 'revision', artifactId: artifact.id };
    ok(await stageAndPoster(ALICE, HTML, revision, posterOf(POSTER)));
    ok(await stage(ALICE, HTML, revision));
    artifactRow(padding.id).bytesUsed =
      artifactRow(padding.id).bytesUsed + BigInt(2);
    expect(
      refusal(await stageAndPoster(ALICE, HTML, revision, posterOf(POSTER))),
    ).toEqual({ kind: 'resource_exhausted', code: code('quotaExceeded') });
    artifactRow(padding.id).bytesUsed = BigInt(HTML.byteLength);
    const posterKey = fakeStore.t.sharedArtifactRevision.find(
      (r) => r.artifactId === artifactRow(artifact.id).id,
    )?.posterObjectKey;
    expect(typeof posterKey).toBe('string');
    expect(posterKey).not.toBe(objectKeyOf(artifact.id));
    ok(
      await call(ALICE, 'core.sharedArtifact.unshare', {
        artifactId: artifact.id,
      }),
    );
    const queued = fakeStore.t.sharedArtifactObjectDeletion.map(
      (d) => d.objectKey,
    );
    expect(queued).toContain(posterKey);
  });

  it('publishes without a poster that would only put it over quota, on create, revise and republish (CAN-8238)', async () => {
    const quota = 100 * 1024 * 1024;
    const padding = await publish(ALICE, PRIVATE);
    /** Leaves `headroom` bytes of Alice's personal quota free. */
    const leave = (headroom: number) => {
      const others = fakeStore.t.sharedArtifact
        .filter((row) => row.ownerUserId === ALICE && row.ownerType === 'USER')
        .reduce(
          (sum, row) =>
            row.externalId === padding.id ? sum : sum + Number(row.bytesUsed),
          0,
        );
      artifactRow(padding.id).bytesUsed = BigInt(quota - others - headroom);
    };
    const posterKeyOf = (posterUploadId: string) =>
      fakeStore.t.sharedArtifactUpload.find(
        (u) => u.externalId === posterUploadId,
      )?.objectKey;

    // Create: room for the content and not its poster publishes the content
    // alone, charges only the content, and discards the poster's upload and
    // queues its stored object.
    leave(HTML.byteLength);
    const staged = await stageWithPoster(HTML, POSTER);
    const posterKey = posterKeyOf(staged.posterUpload.id);
    expect(typeof posterKey).toBe('string');
    const created = ok(
      await call(ALICE, 'core.sharedArtifact.commit', {
        uploadId: staged.upload.id,
        mode: { type: 'create', title: 'Near quota', audience: PRIVATE },
      }),
    ).artifact;
    expect(created.latestRevision.poster).toBeUndefined();
    expect(artifactRow(created.id).bytesUsed).toBe(BigInt(HTML.byteLength));
    expect(
      fakeStore.t.sharedArtifactUpload.some(
        (u) => u.externalId === staged.posterUpload.id,
      ),
    ).toBe(false);
    expect(
      fakeStore.t.sharedArtifactObjectDeletion.map((d) => d.objectKey),
    ).toContain(posterKey);
    expect(
      (await poster(created.id, { 'x-test-session': String(ALICE) })).status,
    ).toBe(404);

    // Exactly enough room keeps the poster.
    leave(HTML.byteLength + POSTER.byteLength);
    const fits = await publishWithPoster(PRIVATE);
    expect(fits.latestRevision.poster).toEqual(posterOf(POSTER));

    // Revise: the same, with the artifact's existing usage counted.
    const next = Buffer.from('<!doctype html><p>Next</p>');
    leave(next.byteLength);
    const revising = await stageWithPoster(next, POSTER, {
      target: { type: 'revision', artifactId: fits.id },
    });
    const revised = ok(
      await call(ALICE, 'core.sharedArtifact.commit', {
        uploadId: revising.upload.id,
        mode: { type: 'revise' },
      }),
    ).artifact;
    expect(revised.latestRevision.revisionNumber).toBe(2);
    expect(revised.latestRevision.poster).toBeUndefined();
    expect(artifactRow(fits.id).bytesUsed).toBe(
      BigInt(HTML.byteLength + POSTER.byteLength + next.byteLength),
    );

    // Republish through a grant: the same.
    const { grant } = ok(
      await call(ALICE, 'core.sharedArtifact.grant.create', {
        artifactId: fits.id,
        automation: { id: 'nightly', label: 'Nightly' },
      }),
    );
    const nightly = Buffer.from('<!doctype html><p>Nightly</p>');
    leave(nightly.byteLength);
    const granted = await stageWithPoster(nightly, POSTER, {
      target: { type: 'revision', artifactId: fits.id, grantId: grant.id },
    });
    const republished = ok(
      await call(ALICE, 'core.sharedArtifact.republish', {
        artifactId: fits.id,
        grantId: grant.id,
        uploadId: granted.upload.id,
        automationId: 'nightly',
      }),
    ).artifact;
    expect(republished.latestRevision.revisionNumber).toBe(3);
    expect(republished.latestRevision.poster).toBeUndefined();

    // Content that doesn't fit on its own is still refused, nothing stored.
    leave(HTML.byteLength - 1);
    const over = await stageWithPoster(HTML, POSTER);
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.commit', {
          uploadId: over.upload.id,
          mode: { type: 'create', title: 'Over', audience: PRIVATE },
        }),
      ),
    ).toEqual({ kind: 'resource_exhausted', code: code('quotaExceeded') });
    expect(fakeStore.t.sharedArtifact.some((row) => row.title === 'Over')).toBe(
      false,
    );
  });

  it('stages a poster after its content, for that content upload only (CAN-8238)', async () => {
    const stagePoster = (
      userId: number,
      uploadId: string,
      bytes: Buffer = POSTER,
      key?: string,
    ) =>
      call(
        userId,
        'core.sharedArtifact.stagePoster',
        { uploadId, poster: posterOf(bytes) },
        'desktop-key',
        key,
      );

    // Staged while the content is still open, then both uploaded: the
    // commit binds it as one staged with the content.
    const content = ok(await stage(ALICE, HTML)).upload;
    const { posterUpload } = ok(
      await stagePoster(ALICE, content.id, POSTER, 'poster-1'),
    );
    expect(posterUpload.uploadPath).toBe(
      sharedArtifactUploadPath(posterUpload.id),
    );
    expect(posterUpload.maxBytes).toBe(POSTER.byteLength);
    expect(posterUpload.expiresAt).toBe(content.expiresAt);
    // The same key replays it; another key finds the upload's poster taken.
    expect(
      ok(await stagePoster(ALICE, content.id, POSTER, 'poster-1')).posterUpload,
    ).toEqual(posterUpload);
    expect(refusal(await stagePoster(ALICE, content.id))).toEqual({
      kind: 'failed_precondition',
      code: code('uploadNotReady'),
    });
    expect(await put(posterUpload.uploadPath, POSTER)).toBe(204);
    expect(await put(content.uploadPath, HTML)).toBe(204);
    const artifact = ok(
      await call(ALICE, 'core.sharedArtifact.commit', {
        uploadId: content.id,
        mode: { type: 'create', title: 'Report', audience: TEAM_AUDIENCE },
      }),
    ).artifact;
    expect(artifact.latestRevision.poster).toEqual(posterOf(POSTER));
    const served = await poster(artifact.id, {
      'x-test-session': String(BOB),
    });
    expect(served.status).toBe(200);
    expectInert(served);
    expect(Buffer.from(await served.arrayBuffer())).toEqual(POSTER);
    // Once the content is published, no poster can be added.
    expect(refusal(await stagePoster(ALICE, content.id))).toEqual({
      kind: 'failed_precondition',
      code: code('uploadNotReady'),
    });

    // Another account's upload, a poster's upload and an unknown id all
    // read as missing.
    const other = ok(await stage(ALICE, HTML)).upload;
    expect(refusal(await stagePoster(BOB, other.id)).kind).toBe('not_found');
    expect(refusal(await stagePoster(ALICE, posterUpload.id)).kind).toBe(
      'not_found',
    );
    expect(refusal(await stagePoster(ALICE, uuidFor('u', 777))).kind).toBe(
      'not_found',
    );
    // The poster upload route still refuses bytes that aren't the format.
    const fake = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    const bad = ok(await stagePoster(ALICE, other.id, fake)).posterUpload;
    expect(await put(bad.uploadPath, fake)).toBe(422);

    // Republish binds a poster staged against a grant's upload.
    const { grant } = ok(
      await call(ALICE, 'core.sharedArtifact.grant.create', {
        artifactId: artifact.id,
        automation: { id: 'nightly', label: 'Nightly' },
      }),
    );
    const next = Buffer.from('<!doctype html><p>Nightly</p>');
    const granted = await upload(ALICE, next, {
      type: 'revision',
      artifactId: artifact.id,
      grantId: grant.id,
    });
    const second = png(640, 400, 9);
    const grantedPoster = ok(
      await stagePoster(ALICE, granted.id, second),
    ).posterUpload;
    expect(await put(grantedPoster.uploadPath, second)).toBe(204);
    const republished = ok(
      await call(ALICE, 'core.sharedArtifact.republish', {
        artifactId: artifact.id,
        grantId: grant.id,
        uploadId: granted.id,
        automationId: 'nightly',
      }),
    ).artifact;
    expect(republished.latestRevision.poster).toEqual(posterOf(second));

    // The publication kill switch refuses it like stage.
    const late = ok(await stage(ALICE, HTML)).upload;
    process.env.CANOPY_SHARED_ARTIFACT_PUBLICATION_DISABLED = 'true';
    expect(refusal(await stagePoster(ALICE, late.id))).toEqual({
      kind: 'failed_precondition',
      code: code('publicationDisabled'),
    });
  });

  it('refuses a poster that is not a small PNG or WebP, and holds no staged slot', async () => {
    // At stagePoster: another type, or past the byte cap, is invalid.
    const content = ok(await stage(ALICE, HTML)).upload;
    for (const declared of [
      { ...posterOf(POSTER), mediaType: 'image/jpeg' },
      { ...posterOf(POSTER), mediaType: 'image/svg+xml' },
      { ...posterOf(POSTER), byteLength: 512 * 1024 + 1 },
    ])
      expect(
        refusal(
          await call(ALICE, 'core.sharedArtifact.stagePoster', {
            uploadId: content.id,
            poster: declared,
          }),
        ).kind,
      ).toBe('invalid_argument');
    // At upload: bytes that aren't the declared format, or too many pixels.
    const saves = storage.saves;
    for (const [bytes, mediaType] of [
      [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/png'],
      [png(4000, 400), 'image/png'],
      [png(640, 2000), 'image/png'],
      [png(0, 400), 'image/png'],
      [webp(2000, 300), 'image/webp'],
      [POSTER, 'image/webp'],
    ] as const) {
      const staged = ok(
        await stageAndPoster(
          ALICE,
          HTML,
          { type: 'new' },
          posterOf(bytes, mediaType),
        ),
      );
      expect(await put(staged.posterUpload.uploadPath, bytes)).toBe(422);
    }
    expect(storage.saves).toBe(saves);
    // A poster never takes one of the account's staged-upload slots (P15):
    // the seven content uploads above and 13 more fill the 20, posters aside.
    for (let i = 0; i < 13; i += 1)
      ok(await stageAndPoster(ALICE, HTML, { type: 'new' }, posterOf(POSTER)));
    expect(refusal(await stage(ALICE, HTML)).kind).toBe('resource_exhausted');
  });

  it("counts a site's pages on its revision; other kinds have no count", async () => {
    const pages = [
      { path: 'index.html', html: '<a href="a.html">A</a>' },
      { path: 'a.html', html: '<p>A</p>' },
      { path: 'b/c.html', html: '<p>C</p>' },
    ];
    const bytes = Buffer.from(serializeSharedArtifactSiteBundle(pages), 'utf8');
    const staged = ok(
      await call(ALICE, 'core.sharedArtifact.stage', {
        target: { type: 'new' },
        kind: 'site',
        mediaType: SHARED_ARTIFACT_SITE_MEDIA_TYPE,
        byteLength: bytes.byteLength,
        sha256: sha(bytes),
      }),
    ).upload;
    expect(await put(staged.uploadPath, bytes)).toBe(204);
    const { artifact } = ok(
      await call(ALICE, 'core.sharedArtifact.commit', {
        uploadId: staged.id,
        mode: { type: 'create', title: 'Site', audience: TEAM_AUDIENCE },
      }),
    );
    expect(artifact.latestRevision.pageCount).toBe(3);
    const listed = ok(
      await call(BOB, 'core.sharedArtifact.list', { view: 'sharedWithMe' }),
    ).artifacts.find((a: { id: string }) => a.id === artifact.id);
    expect(listed.latestRevision.pageCount).toBe(3);
    const html = await publish(ALICE, PRIVATE);
    expect(html.latestRevision.pageCount).toBeUndefined();
  });

  it('never serializes a poster storage key or data key', async () => {
    const artifact = await publishWithPoster(TEAM_AUDIENCE);
    ok(
      await call(ALICE, 'core.sharedArtifact.get', { artifactId: artifact.id }),
    );
    ok(await call(BOB, 'core.sharedArtifact.list', { view: 'sharedWithMe' }));
    const all = serialized.join('\n');
    for (const row of fakeStore.t.sharedArtifactRevision) {
      if (row.posterObjectKey) expect(all).not.toContain(row.posterObjectKey);
      if (row.posterEncryptedDataKey)
        expect(all).not.toContain(row.posterEncryptedDataKey);
    }
    expect(all).not.toMatch(/"poster(ObjectKey|EncryptedDataKey|Hash)"/);
  });
});

// ---------------------------------------------------------------------------
// Share emails: a create for, or a move to, a team or organization emails
// the people who did not reach the previous owner. Nothing else does.
// ---------------------------------------------------------------------------

describeOnEveryBackend('share emails', () => {
  const TEAM_B = 21;
  const address = (id: number) => `user${id}@example.com`;

  async function drain(): Promise<void> {
    while (mockAfter.length > 0) await Promise.all(mockAfter.splice(0));
  }

  /** Every recipient emailed since the last call, sorted, then forgotten. */
  async function emailed(): Promise<string[]> {
    await drain();
    for (const event of mockEmails) expect(event.recipients).toHaveLength(1);
    const recipients = mockEmails
      .flatMap((event) => event.recipients.map((r) => r.email))
      .sort();
    mockEmails.length = 0;
    return recipients;
  }

  const to = (...ids: number[]) => ids.map(address).sort();

  function noticeFor(
    artifactId: string,
    previousOwner: SharedArtifactShareNotice['previousOwner'] = null,
  ): SharedArtifactShareNotice {
    const row = artifactRow(artifactId);
    return {
      artifactId,
      actorUserId: ALICE,
      newOwner: {
        ownerType: row.ownerType,
        ownerUserId: row.ownerUserId,
        ownerOrganizationTeamId: row.ownerOrganizationTeamId,
        ownerOrganizationId: row.ownerOrganizationId,
        governingOrganizationId: row.governingOrganizationId,
      },
      previousOwner,
    };
  }

  const move = (
    userId: number,
    artifactId: string,
    audience: Audience,
    key?: string,
  ) =>
    call(
      userId,
      'core.sharedArtifact.updateAudience',
      { artifactId, audience },
      'desktop-key',
      key,
    );

  it('emails the other members of a new team or organization artifact, one event each, and renders', async () => {
    const teamArtifact = await publish(ALICE, TEAM_AUDIENCE);
    await drain();
    expect(mockEmails.map((e) => e.recipients[0]?.email)).toEqual(to(BOB));
    const [event] = mockEmails;
    if (event === undefined || event.payload.template !== 'generic-template')
      throw new Error('expected a generic email');
    expect(event.payload.templateKey).toBe('shared-artifact-shared');
    const data = JSON.parse(event.payload.templateDataJson);
    // Contract pin: exactly the worker's four fields, a path its schema takes.
    expect(Object.keys(data)).toEqual([...SHARED_ARTIFACT_SHARED_EMAIL_FIELDS]);
    expect(data).toEqual({
      sharerName: `User ${ALICE}`,
      artifactTitle: 'Report',
      audienceName: `Team ${TEAM}`,
      sharePath: sharedArtifactSharePath(teamArtifact.id),
    });
    expect(data.sharePath).toMatch(/^\/share\/artifacts\/[0-9a-f-]{36}$/);
    expect(event.payload.businessKey).toBe(
      `shared-artifact-shared:${teamArtifact.id}:team:${uuidFor('t', TEAM)}:${uuidFor('u', BOB)}`,
    );
    expect(event.payload.businessKey.length).toBeLessThan(200);
    // The worker's own generic template resolver renders the payload.
    const rendered = await createEmailRenderer({
      brandDisplayName: 'Canopy',
      publicBaseUrl: 'https://example.com',
      subjectPrefix: null,
    }).render(event);
    expect(rendered.subject).toContain(`shared Report with Team ${TEAM}`);
    expect(rendered.html).toContain(
      `https://example.com${sharedArtifactSharePath(teamArtifact.id)}`,
    );
    expect(rendered.html).toContain(
      'https://example.com/account/notifications',
    );
    expect(await emailed()).toEqual(to(BOB));

    const orgArtifact = await publish(ALICE, ORG_AUDIENCE);
    expect(await emailed()).toEqual(to(BOB, CAROL, DAVE));
    expect(orgArtifact.shareScope).toBe('organization');
  });

  it('emails the organization for an org-owned public link (D14)', async () => {
    setOrgPublic(true);
    const staged = await upload(ALICE, HTML);
    ok(
      await call(ALICE, 'core.sharedArtifact.commit', {
        uploadId: staged.id,
        mode: {
          type: 'create',
          title: 'Report',
          audience: ORG_AUDIENCE,
          public: true,
        },
      }),
    );
    expect(await emailed()).toEqual(to(BOB, CAROL, DAVE));
  });

  it('emails only the newly reached on every move, and nobody on a no-op', async () => {
    const artifact = await publish(ALICE, PRIVATE);
    expect(await emailed()).toEqual([]);
    ok(await move(ALICE, artifact.id, TEAM_AUDIENCE));
    expect(await emailed()).toEqual(to(BOB));
    ok(await move(ALICE, artifact.id, TEAM_AUDIENCE));
    expect(await emailed()).toEqual([]);
    // Team → organization: outside the team, the org Admin included.
    ok(await move(ALICE, artifact.id, ORG_AUDIENCE));
    expect(await emailed()).toEqual(to(CAROL, DAVE));
    // Organization → team: everyone in the team reached the organization.
    ok(await move(ALICE, artifact.id, TEAM_AUDIENCE));
    expect(await emailed()).toEqual([]);
    // Team A → team B: members of B who were not in A.
    fakeStore.addTeam({
      id: TEAM_B,
      organizationId: ORG,
      members: [ALICE, CAROL],
    });
    ok(
      await move(ALICE, artifact.id, {
        scope: 'team',
        teamId: uuidFor('t', TEAM_B),
      }),
    );
    expect(await emailed()).toEqual(to(CAROL));
  });

  it('emails nobody on a replay or on a write that fails after its hook ran', async () => {
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    await emailed();
    ok(await move(ALICE, artifact.id, ORG_AUDIENCE, 'same-key'));
    expect(await emailed()).toEqual(to(CAROL, DAVE));
    ok(await move(ALICE, artifact.id, ORG_AUDIENCE, 'same-key'));
    expect(await emailed()).toEqual([]);

    const failing = await publish(ALICE, PRIVATE);
    mockFailAfterRun.on = true;
    await expect(move(ALICE, failing.id, ORG_AUDIENCE)).rejects.toThrow();
    const staged = await upload(ALICE, HTML).catch(() => null);
    expect(staged).toBeNull();
    mockFailAfterRun.on = false;
    expect(await emailed()).toEqual([]);
  });

  it('emails nobody on a revise, a republish, setPublic, a takedown or a restore', async () => {
    setOrgPublic(true);
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    await emailed();
    const revision = await upload(ALICE, HTML, {
      type: 'revision',
      artifactId: artifact.id,
    });
    ok(
      await call(ALICE, 'core.sharedArtifact.commit', {
        uploadId: revision.id,
        mode: { type: 'revise', title: 'Renamed' },
      }),
    );
    const grant = ok(
      await call(ALICE, 'core.sharedArtifact.grant.create', {
        artifactId: artifact.id,
        automation: { id: 'a1', label: 'Nightly' },
      }),
    ).grant;
    const bytes = Buffer.from('<p>auto</p>');
    const staged = ok(
      await stage(ALICE, bytes, {
        type: 'revision',
        artifactId: artifact.id,
        grantId: grant.id,
      }),
    ).upload;
    expect(
      (
        await handleSharedArtifactUpload(
          uploadRequest(staged.uploadPath, bytes, `key-${ALICE}`),
          staged.id,
        )
      ).status,
    ).toBe(204);
    ok(
      await call(ALICE, 'core.sharedArtifact.republish', {
        artifactId: artifact.id,
        grantId: grant.id,
        uploadId: staged.id,
        automationId: 'a1',
      }),
    );
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: artifact.id,
        public: true,
      }),
    );
    ok(
      await call(
        DAVE,
        'core.sharedArtifact.takedown',
        {
          artifactId: artifact.id,
          action: { type: 'take_down', reason: 'spam' },
        },
        'browser',
      ),
    );
    ok(
      await call(
        DAVE,
        'core.sharedArtifact.takedown',
        { artifactId: artifact.id, action: { type: 'restore' } },
        'browser',
      ),
    );
    expect(await emailed()).toEqual([]);
  });

  it('opts out through either preference route and skips the opted out', async () => {
    const v1 = (userId: number, method: 'GET' | 'PATCH', body?: string) =>
      (method === 'GET'
        ? artifactShareEmailsV1Route.GET
        : artifactShareEmailsV1Route.PATCH)(
        new Request('https://example.com/x', {
          method,
          headers: {
            authorization: `Bearer key-${userId}`,
            'content-type': 'application/json',
          },
          body,
        }),
      );
    const web = (userId: number, method: 'GET' | 'PATCH', body?: string) =>
      (method === 'GET'
        ? artifactShareEmailsSessionRoute.GET
        : artifactShareEmailsSessionRoute.PATCH)(
        new Request('https://example.com/x', {
          method,
          headers: { 'x-test-session': String(userId) },
          body,
        }),
      );

    expect(await (await v1(BOB, 'GET')).json()).toEqual({ enabled: true });
    const saved = await v1(BOB, 'PATCH', '{"enabled":false}');
    expect(await saved.json()).toEqual({ enabled: false });
    expect(await (await web(BOB, 'GET')).json()).toEqual({ enabled: false });
    expect((await web(BOB, 'PATCH', '{"enabled":"no"}')).status).toBe(400);
    expect((await v1(BOB, 'PATCH', '{nope')).status).toBe(400);

    await publish(ALICE, ORG_AUDIENCE);
    expect(await emailed()).toEqual(to(CAROL, DAVE));
    expect(await (await web(BOB, 'PATCH', '{"enabled":true}')).json()).toEqual({
      enabled: true,
    });
    await publish(ALICE, ORG_AUDIENCE);
    expect(await emailed()).toEqual(to(BOB, CAROL, DAVE));
  });

  it('skips every excluded member and sends one email per person', async () => {
    const INACTIVE = 41;
    const SERVICE = 42;
    const ANONYMOUS = 43;
    const OPTED_OUT = 44;
    const NO_EMAIL = 45;
    const ORPHAN = 47;
    fakeStore.addUser({ id: INACTIVE, status: 'INACTIVE' });
    fakeStore.addUser({ id: SERVICE, isServiceAccount: true });
    fakeStore.addUser({ id: ANONYMOUS, isAnonymous: true });
    fakeStore.addUser({ id: OPTED_OUT, artifactShareEmailsEnabled: false });
    fakeStore.addUser({ id: NO_EMAIL, email: '' });
    fakeStore.addUser({ id: ORPHAN });
    for (const id of [INACTIVE, SERVICE, ANONYMOUS, OPTED_OUT, NO_EMAIL]) {
      fakeStore.addMember(ORG, id);
      fakeStore.t.organizationTeamUser.push({
        organizationTeamId: TEAM,
        userId: id,
      });
    }
    // A refunded seat: still on the team, no longer in the organization.
    fakeStore.t.organizationTeamUser.push({
      organizationTeamId: TEAM,
      userId: ORPHAN,
    });
    // A second membership row for the same person.
    fakeStore.addMember(ORG, BOB);

    await publish(ALICE, TEAM_AUDIENCE);
    expect(await emailed()).toEqual(to(BOB));
    await publish(ALICE, ORG_AUDIENCE);
    expect(await emailed()).toEqual(to(BOB, CAROL, DAVE));
  });

  it('emails nobody in an organization that is no longer visible', async () => {
    const artifact = await publish(ALICE, ORG_AUDIENCE);
    await emailed();
    const org = fakeStore.t.organization.find((o) => o.id === ORG);
    if (!org) throw new Error('no org');
    org.deletedAt = new Date();
    const counts = await deliverSharedArtifactShared(noticeFor(artifact.id));
    expect(counts.sent).toBe(0);
    expect(await emailed()).toEqual([]);
  });

  it('pages recipients and keeps going past a failed send', async () => {
    for (const id of [50, 51, 52, 53]) {
      fakeStore.addUser({ id });
      fakeStore.addMember(ORG, id);
    }
    const artifact = await publish(ALICE, ORG_AUDIENCE);
    expect(await emailed()).toEqual(to(BOB, CAROL, DAVE, 50, 51, 52, 53));

    mockRejectEmail.add(address(CAROL));
    const counts = await deliverSharedArtifactShared(noticeFor(artifact.id), {
      pageSize: 2,
    });
    expect(counts).toMatchObject({ sent: 6, failed: 1 });
    expect(await emailed()).toEqual(to(BOB, DAVE, 50, 51, 52, 53));

    // The commit still answers normally when a send fails.
    expect((await publish(ALICE, ORG_AUDIENCE)).shareScope).toBe(
      'organization',
    );
    expect(await emailed()).toEqual(to(BOB, DAVE, 50, 51, 52, 53));
  });

  it('sends nothing for a share that was taken down, unshared or moved again', async () => {
    const takenDown = await publish(ALICE, ORG_AUDIENCE);
    const unshared = await publish(ALICE, ORG_AUDIENCE);
    const moved = await publish(ALICE, ORG_AUDIENCE);
    await emailed();
    ok(
      await call(
        DAVE,
        'core.sharedArtifact.takedown',
        {
          artifactId: takenDown.id,
          action: { type: 'take_down', reason: 'spam' },
        },
        'browser',
      ),
    );
    ok(
      await call(ALICE, 'core.sharedArtifact.unshare', {
        artifactId: unshared.id,
      }),
    );
    const movedNotice = noticeFor(moved.id);
    ok(await move(ALICE, moved.id, TEAM_AUDIENCE));
    await emailed();
    for (const notice of [
      noticeFor(takenDown.id),
      { ...noticeFor(moved.id), artifactId: unshared.id },
      movedNotice,
    ])
      expect((await deliverSharedArtifactShared(notice)).sent).toBe(0);
    expect(await emailed()).toEqual([]);
  });

  it('falls back for a nameless sharer and an empty title, and caps a long title', async () => {
    const artifact = await publish(ALICE, ORG_AUDIENCE);
    await emailed();
    const alice = fakeStore.t.user.find((u) => u.id === ALICE);
    if (!alice) throw new Error('no alice');
    alice.name = '   ';
    artifactRow(artifact.id).title = '';
    await deliverSharedArtifactShared(noticeFor(artifact.id));
    await drain();
    const fallback = mockEmails.map((e) =>
      e.payload.template === 'generic-template'
        ? JSON.parse(e.payload.templateDataJson)
        : null,
    );
    expect(fallback[0]).toMatchObject({
      sharerName: 'A teammate',
      artifactTitle: 'Untitled',
    });
    mockEmails.length = 0;

    artifactRow(artifact.id).title = `${'x'.repeat(300)}`;
    await deliverSharedArtifactShared(noticeFor(artifact.id));
    const [event] = mockEmails;
    if (event === undefined || event.payload.template !== 'generic-template')
      throw new Error('expected a generic email');
    expect(
      JSON.parse(event.payload.templateDataJson).artifactTitle,
    ).toHaveLength(256);
  });
});
