import { createHash } from 'node:crypto';
import {
  AnySharedArtifactSchema,
  CORE_LIVE_ARTIFACT_INSTRUCTIONS,
  CORE_SHARED_ARTIFACT_INSTRUCTIONS,
  CORE_SHARED_ARTIFACT_QUERIES,
  LiveArtifactSchema,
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
  restoreBackend,
  selectBackend,
  storage,
} from './storage-harness';

const mockAfter: Promise<unknown>[] = [];
const mockIdempotency = new Map<string, { digest: string; outcome: string }>();
const mockEmails: EmailSendRequested[] = [];
const mockRejectEmail = new Set<string>();
const mockFailAfterRun = { on: false };
const mockLiveFlag = { users: new Set<string>() };
const mockMobileFlag = { users: new Set<string>(), broken: false };
const mockPhoneSessions = { twoFactorPending: new Set<number>() };
const mockRenameFlag = { users: new Set<string>() };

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
    .requireActual<typeof import('../../object-storage/__tests__/fake-s3')>(
      '../../object-storage/__tests__/fake-s3',
    )
    .fakeS3Module(
      jest.requireActual<typeof import('@aws-sdk/client-s3')>(
        '@aws-sdk/client-s3',
      ),
    ),
);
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
jest.mock('@/lib/email/email-transport-composition', () => ({
  ...jest.requireActual('@/lib/email/email-transport-composition'),
  submitEmailEvent: async (event: EmailSendRequested) => {
    if (event.recipients.some((r) => mockRejectEmail.has(r.email)))
      return { status: 'failed', reason: 'error' };
    mockEmails.push(event);
    return { status: 'accepted' };
  },
}));
jest.mock('@/lib/feature-flags/server', () => ({
  ...jest.requireActual('@/lib/feature-flags/server'),
  variation: async (key: string, context: { key?: string }) =>
    context.key !== undefined &&
    ((key === 'canopy-shared-live-artifacts' &&
      mockLiveFlag.users.has(context.key)) ||
      (key === 'canopy-shared-artifact-rename' &&
        mockRenameFlag.users.has(context.key))),
  serverOnlyVariation: async (key: string, context: { key?: string }) => {
    if (mockMobileFlag.broken) throw new Error('flags are down');
    return (
      key === 'canopy-web-mobile-artifacts' &&
      context.key !== undefined &&
      mockMobileFlag.users.has(context.key)
    );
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
  getFreshSessionUser: async (request: Request) => {
    const bearer = /^Bearer phone-(\d+)$/.exec(
      request.headers.get('authorization') ?? '',
    );
    const cookie = /^session=(\d+)$/.exec(request.headers.get('cookie') ?? '');
    const id = Number((bearer ?? cookie)?.[1]);
    const user = jest
      .requireActual<typeof import('./shared-artifacts-accounts')>(
        './shared-artifacts-accounts',
      )
      .accountUser(id);
    return (
      user && {
        ...user,
        twoFactorEnabled: mockPhoneSessions.twoFactorPending.has(id),
      }
    );
  },
}));
jest.mock('@/lib/session-user', () => ({
  ...jest.requireActual('@/lib/session-user'),
  getCurrentSessionUser: async (
    request: Request,
    options?: import('@/lib/session-user').CurrentSessionUserOptions,
  ) => {
    if (options?.disableCookieCache)
      return jest
        .requireActual<typeof import('@/lib/session-user')>(
          '@/lib/session-user',
        )
        .getCurrentSessionUser(request, options);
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
    const match = /^(?:csk_)?(key|svc)-(\d+)$/.exec(token);
    if (!match) return { ok: false, status: 401, error: 'Unauthorized' };
    const { fakeStore } =
      jest.requireActual<typeof import('./fake-store')>('./fake-store');
    const id = Number(match[2]);
    return {
      ok: true,
      user: {
        id,
        organizationIds: fakeStore.t.organizationUser
          .filter((m) => m.userId === id)
          .map((m) => m.organizationId),
        personalOrganizationId:
          fakeStore.t.organization.find((org) => org.personalOwnerUserId === id)
            ?.id ?? null,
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
      if (mockFailAfterRun.on) throw new Error('commit failed');
      mockIdempotency.set(id, { digest, outcome: JSON.stringify(outcome) });
      return outcome;
    },
  };
});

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
  readAnySharedArtifactForPage,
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
  liveArtifactViewerCodeArtifactLimiter,
  liveArtifactViewerCodeIpLimiter,
  liveArtifactViewerCodeUserLimiter,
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
import { SHARED_ARTIFACT_INVITE_EMAIL_FIELDS } from '@/lib/shared-artifacts/people-email';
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
import { GET as getPhoneArtifacts } from '@/app/api/v1/mobile-artifacts/route';
import { GET as getPhoneArtifact } from '@/app/api/v1/mobile-artifacts/[artifactId]/route';
import { GET as getPhoneArtifactContent } from '@/app/api/v1/mobile-artifacts/[artifactId]/content/route';
import { GET as getPhoneArtifactPoster } from '@/app/api/v1/mobile-artifacts/[artifactId]/poster/route';
import { GET as getPhoneAvailability } from '@/app/api/v1/mobile-artifacts/availability/route';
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
import { getDefaultBrand, resolveBrandById } from '@/lib/brand';
import { buildSharedArtifactPageMetadata } from '@/lib/shared-artifacts/link-preview';
import { fakePrisma } from './fake-store';
import { accountUser } from './shared-artifacts-accounts';
import {
  handleLiveArtifactAccessCheck,
  handleLiveArtifactPresence,
  handleLiveArtifactViewerCode,
} from '@/lib/shared-artifacts/live-routes';
import { isLiveArtifactsKillSwitchOn } from '@/lib/shared-artifacts/live-config';
import {
  LIVE_ARTIFACT_ACCESS_CHECK_PATH,
  LIVE_ARTIFACT_GATEWAY_REVOKE_PATH,
  LIVE_ARTIFACT_HANDOFF_PATH,
  LIVE_ARTIFACT_HANDOFF_REFERRER_POLICY,
  LIVE_ARTIFACT_PRESENCE_PATH,
  LIVE_ARTIFACT_PRESENCE_STALE_MS,
  LIVE_ARTIFACT_PUBLIC_LINK_INACTIVITY_MS,
  LIVE_ARTIFACT_VIEWER_CODE_PATH,
  liveArtifactHandoffFormAction,
} from '@canopy/protocol/shared-artifacts';
import {
  LIVE_ARTIFACT_VIEWER_CODE_REDEEM_WINDOW_MS,
  LiveArtifactRevokeRequestSchema,
  verifyLiveArtifactConnectorToken,
  verifyLiveArtifactViewerCode,
} from '@canopy/protocol/live-artifacts';
import { buildContentSecurityPolicy } from '@/lib/security/content-security-policy';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  SharedArtifactsClientError,
  type SharedArtifactsClient,
} from '@canopy/app-core';
import {
  LIVE_ARTIFACT_COPY,
  LIVE_ARTIFACT_OFFLINE_REASON_COPY,
  SharedArtifactAccessKeys,
  LIVE_ARTIFACT_SHARE_ACCESS,
  SHARED_ARTIFACT_PANEL_COPY,
  liveArtifactShareContext,
  sharedArtifactShareUnavailable,
  SharedArtifactShareDialog,
  SharedArtifactViewer,
  SharedArtifactsHostProvider,
  applyLiveArtifactAccess,
  canRenameSharedArtifact,
  liveArtifactHandoffAction,
  liveArtifactPagePort,
  sharedArtifactAccess,
  type SharedArtifactsHost,
} from '@canopy/ui-app/shared-artifacts';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  SHARE_PANEL_COPY,
  buildShareAccessOptions,
  shareAccessOptionsFor,
} from '@canopy/ui-app/sharing';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  createWebSharedArtifactsClient,
  postSignedOutLiveArtifactViewerCode,
} from '@/lib/canopy-client/web-shared-artifacts-client';
/* eslint-enable import/first */

const ALICE = 1;
const BOB = 2;
const CAROL = 3;
const DAVE = 4;
const EVE = 5;
const PAT = 6;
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
    liveArtifactViewerCodeIpLimiter,
    liveArtifactViewerCodeUserLimiter,
    liveArtifactViewerCodeArtifactLimiter,
  ])
    limiter.reset();
  mockLiveFlag.users.clear();
  mockMobileFlag.users.clear();
  mockMobileFlag.broken = false;
  mockPhoneSessions.twoFactorPending.clear();
  mockRenameFlag.users.clear();
  for (const id of [ALICE, BOB, CAROL, DAVE, EVE, PAT])
    mockRenameFlag.users.add(uuidFor('u', id));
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

afterEach(() => expect(storage.forbidden).toEqual([]));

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
  ...CORE_LIVE_ARTIFACT_INSTRUCTIONS,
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
  if (response.body === null) return response;
  const bytes = new Uint8Array(await response.arrayBuffer());
  return new Response(bytes, {
    status: response.status,
    headers: response.headers,
  });
}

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

const PHONE_BASE = 'https://example.com/api/v1/mobile-artifacts';
type PhoneRoute = 'list' | 'artifact' | 'content' | 'poster' | 'availability';

async function phone(
  caller: number | Record<string, string>,
  route: PhoneRoute,
  id = '',
) {
  const headers =
    typeof caller === 'number'
      ? { authorization: `Bearer phone-${caller}` }
      : caller;
  const context = { params: Promise.resolve({ artifactId: id }) };
  const send = () => {
    switch (route) {
      case 'list':
        return getPhoneArtifacts(
          new Request(`${PHONE_BASE}?${id}`, { headers }),
        );
      case 'availability':
        return getPhoneAvailability(
          new Request(`${PHONE_BASE}/availability`, { headers }),
        );
      case 'artifact':
        return getPhoneArtifact(
          new Request(`${PHONE_BASE}/${id}`, { headers }),
          context,
        );
      case 'content':
        return getPhoneArtifactContent(
          new Request(`${PHONE_BASE}/${id}/content`, { headers }),
          context,
        );
      case 'poster':
        return getPhoneArtifactPoster(
          new Request(`${PHONE_BASE}/${id}/poster`, { headers }),
          context,
        );
    }
  };
  const response = await send();
  const bytes = Buffer.from(await response.arrayBuffer());
  await Promise.all(mockAfter.splice(0));
  expect(response.headers.get('cache-control')).toBe('no-store');
  return {
    status: response.status,
    headers: response.headers,
    bytes,
    json: () => JSON.parse(bytes.toString('utf8')),
  };
}

const allowOnPhones = (...users: number[]) => {
  for (const id of users) mockMobileFlag.users.add(uuidFor('u', id));
};

describeOnEveryBackend('phone reads (CAN-11169)', () => {
  const EVERYONE = [ALICE, BOB, CAROL, DAVE, EVE];

  it('answers only a signed-in phone session, never a cookie, an API key, a guest or a pending second factor', async () => {
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    const GUEST = 7;
    fakeStore.addUser({ id: GUEST, isAnonymous: true });
    allowOnPhones(...EVERYONE, GUEST);
    mockPhoneSessions.twoFactorPending.add(DAVE);
    setStatus(CAROL, 'INACTIVE');
    const refused: [string, Record<string, string>, number][] = [
      ['signed out', {}, 401],
      ['a browser cookie', { cookie: `session=${ALICE}` }, 401],
      [
        'an expired session beside a live cookie',
        { authorization: 'Bearer expired', cookie: `session=${ALICE}` },
        401,
      ],
      ['a desktop key', { authorization: `Bearer csk_key-${ALICE}` }, 401],
      ['a guest', { authorization: `Bearer phone-${GUEST}` }, 403],
      [
        'a pending second factor',
        { authorization: `Bearer phone-${DAVE}` },
        403,
      ],
      ['an inactive account', { authorization: `Bearer phone-${CAROL}` }, 403],
    ];
    for (const [who, headers, status] of refused)
      for (const [route, id] of [
        ['availability', ''],
        ['list', 'view=mine'],
        ['artifact', artifact.id],
        ['content', artifact.id],
        ['poster', artifact.id],
      ] as const) {
        const response = await phone(headers, route, id);
        expect([who, route, response.status]).toEqual([who, route, status]);
        expect(Object.keys(response.json())).toEqual(['error']);
      }
    expect((await phone(ALICE, 'content', artifact.id)).status).toBe(200);
  });

  it('is off until the flag is on for that person, and a flag failure reads as off', async () => {
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    allowOnPhones(BOB);
    const availability = async (user: number) => {
      const response = await phone(user, 'availability');
      expect(response.status).toBe(200);
      return response.json();
    };
    const statuses = async (user: number) => {
      const answers = [
        await phone(user, 'list', 'view=mine'),
        await phone(user, 'artifact', artifact.id),
        await phone(user, 'content', artifact.id),
      ];
      for (const response of answers)
        if (response.status === 404)
          expect(response.json().code).toBe('mobile_artifacts_unavailable');
      return answers.map((response) => response.status);
    };
    expect(await availability(ALICE)).toEqual({ enabled: false });
    expect(await statuses(ALICE)).toEqual([404, 404, 404]);
    expect(await availability(BOB)).toEqual({ enabled: true });
    expect(await statuses(BOB)).toEqual([200, 200, 200]);
    mockMobileFlag.broken = true;
    expect(await availability(BOB)).toEqual({ enabled: false });
    expect(await statuses(BOB)).toEqual([404, 404, 404]);
  });

  it('opens each audience to the people the web opens it to, and no one else', async () => {
    allowOnPhones(...EVERYONE);
    const mine = await publish(ALICE, PRIVATE);
    const person = await publish(ALICE, PRIVATE);
    const team = await publish(ALICE, TEAM_AUDIENCE);
    const org = await publish(ALICE, ORG_AUDIENCE);
    const open = await publish(ALICE, PRIVATE);
    ok(
      await call(ALICE, 'core.sharedArtifact.viewer.add', {
        artifactId: person.id,
        emails: ['user5@example.com'],
      }),
    );
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: open.id,
        public: true,
      }),
    );
    const readers: [string, { id: string }, number[]][] = [
      ['private', mine, [ALICE]],
      ['person', person, [ALICE, EVE]],
      ['team', team, [ALICE, BOB, DAVE]],
      ['organization', org, [ALICE, BOB, CAROL, DAVE]],
      ['public', open, EVERYONE],
    ];
    for (const [audience, { id }, allowed] of readers)
      for (const user of EVERYONE) {
        const expected = allowed.includes(user) ? 200 : 404;
        const metadata = await phone(user, 'artifact', id);
        const body = await phone(user, 'content', id);
        const onWeb = await content(id, { 'x-test-session': String(user) });
        expect([audience, user, metadata.status, body.status]).toEqual([
          audience,
          user,
          expected,
          expected,
        ]);
        expect(onWeb.status).toBe(expected);
        expect([...body.headers]).toEqual([...onWeb.headers]);
        expect(body.bytes).toEqual(Buffer.from(await onWeb.arrayBuffer()));
        if (expected === 404) continue;
        expect(body.bytes).toEqual(HTML);
        expect(AnySharedArtifactSchema.parse(metadata.json())).toEqual(
          await readAnySharedArtifactForPage(
            await resolveSharedArtifactReadViewer(accountUser(user)),
            id,
          ),
        );
        expect('viewCounts' in metadata.json()).toBe(
          metadata.json().permissions.canEdit,
        );
      }
    const ids = async (user: number, view: string) =>
      (await phone(user, 'list', `view=${view}`))
        .json()
        .artifacts.map((artifact: { id: string }) => artifact.id)
        .sort();
    const sorted = (...artifacts: { id: string }[]) =>
      artifacts.map(({ id }) => id).sort();
    expect(await ids(ALICE, 'mine')).toEqual(
      sorted(mine, person, team, org, open),
    );
    expect(await ids(ALICE, 'sharedWithMe')).toEqual([]);
    expect(await ids(BOB, 'mine')).toEqual([]);
    expect(await ids(BOB, 'sharedWithMe')).toEqual(sorted(team, org));
    expect(await ids(CAROL, 'sharedWithMe')).toEqual(sorted(org));
    expect(await ids(EVE, 'sharedWithMe')).toEqual(sorted(person));
  });

  it('pages a list, and refuses a view, cursor, limit or ID it does not serve', async () => {
    allowOnPhones(ALICE);
    const published = [];
    for (let index = 0; index < 3; index += 1)
      published.push((await publish(ALICE, PRIVATE)).id);
    const first = (await phone(ALICE, 'list', 'view=mine&limit=2')).json();
    expect(first.artifacts).toHaveLength(2);
    const second = (
      await phone(
        ALICE,
        'list',
        `view=mine&limit=2&cursor=${encodeURIComponent(first.nextCursor)}`,
      )
    ).json();
    expect(second.nextCursor).toBeNull();
    expect(
      [...first.artifacts, ...second.artifacts].map(({ id }) => id).sort(),
    ).toEqual(published.sort());
    for (const query of [
      '',
      'view=organizationPublic',
      'view=mine&limit=0',
      'view=mine&limit=51',
      'view=mine&limit=many',
      'view=mine&cursor=nope',
    ])
      expect([query, (await phone(ALICE, 'list', query)).status]).toEqual([
        query,
        400,
      ]);
    for (const route of ['artifact', 'content', 'poster'] as const)
      expect((await phone(ALICE, route, 'not-an-id')).status).toBe(404);
  });

  it('counts a view when content is served, not when the details are read', async () => {
    allowOnPhones(BOB);
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    const views = async () => {
      const got = ok(
        await call(ALICE, 'core.sharedArtifact.get', {
          artifactId: artifact.id,
        }),
      );
      return got.artifact.viewCounts.total;
    };
    await phone(BOB, 'artifact', artifact.id);
    expect(await views()).toBe(0);
    await phone(BOB, 'content', artifact.id);
    expect(await views()).toBe(1);
  });

  it('gives a phone session nothing new on the API-key routes', async () => {
    allowOnPhones(ALICE);
    const artifact = await publish(ALICE, PRIVATE);
    const bearer = { authorization: `Bearer phone-${ALICE}` };
    expect((await content(artifact.id, bearer)).status).toBe(404);
    const operation = await handleSharedArtifactOperation(
      new Request('https://example.com/api/v1/shared-artifacts/operations', {
        method: 'POST',
        headers: { ...bearer, 'content-type': 'application/json' },
        body: JSON.stringify({
          method: 'core.sharedArtifact.list',
          params: { view: 'mine' },
        }),
      }),
    );
    expect(operation.status).toBe(401);
  });
});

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
    ok(await takeDown(DAVE, artifact.id));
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
    expect((await content(artifact.id)).status).toBe(200);

    ok(await takeDown(DAVE, artifact.id));
    ok(await takeDown(PAT, artifact.id));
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
    ok(await restore(PAT, artifact.id));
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
    await content(artifact.id, { 'x-test-session': String(ALICE) });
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
    expect(storage.reads).toBe(reads);
    const head = await handleSharedArtifactContent(
      new Request(`https://example.com${sharedArtifactContentPath(pub.id)}`, {
        method: 'HEAD',
        headers: bob,
      }),
      pub.id,
    );
    expect(head.status).toBe(200);
    const carol = await openContent(pub.id, {
      'x-test-session': String(CAROL),
    });
    expect(carol.status).toBe(200);
    held.push(carol);
    await held.shift()?.arrayBuffer();
    const afterRead = await openContent(pub.id, bob);
    expect(afterRead.status).toBe(200);
    held.push(afterRead);
    expect((await openContent(pub.id, bob)).status).toBe(429);
    await held.shift()?.body?.cancel();
    const afterCancel = await openContent(pub.id, bob);
    expect(afterCancel.status).toBe(200);
    held.push(afterCancel);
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
    const reads = storage.reads;
    expect((await openContent(links[2].id, ip)).status).toBe(429);
    expect((await openContent(links[2].id, ip)).status).toBe(429);
    expect(storage.reads).toBe(reads);
    await held.shift()?.body?.cancel();
    const freed = await openContent(links[2].id, ip);
    expect(freed.status).toBe(200);
    held.push(freed);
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
      const slow = await reader();
      const taken: Uint8Array[] = [];
      for (;;) {
        const { done, value } = await slow.read();
        if (done) break;
        taken.push(value);
        if (taken.length <= 4) jest.advanceTimersByTime(60_000);
      }
      expect(Buffer.concat(taken)).toEqual(bytes);
      const stalled = await reader();
      expect((await stalled.read()).done).toBe(false);
      jest.advanceTimersByTime(3 * 60_000);
      await expect(stalled.read()).rejects.toThrow();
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
    for (let i = 0; i < 6; i += 1) expect((await head(bob)).status).toBe(200);
    const bobReads: Response[] = [];
    for (let i = 0; i < 4; i += 1) {
      const response = await openContent(pub.id, bob);
      expect(response.status).toBe(200);
      bobReads.push(response);
    }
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
    setStatus(ALICE, 'INACTIVE');
    expect((await content(pub.id)).status).toBe(404);
  });
});

describeOnEveryBackend('web content client', () => {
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
    expect((await put(HTML)).status).toBe(204);
    expect(storage.saves).toBe(1);
    expect(row()?.status).toBe('UPLOADED');
  });

  it('bounds the bytes uploads buffer per account and per pod, with Retry-After (CAN-8014)', async () => {
    const big = Buffer.from(
      `<!doctype html><p>${'u'.repeat(MAX_SHARED_ARTIFACT_BYTES - 22)}</p>`,
    );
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
        finish: (whole: boolean) => {
          if (whole) controller?.enqueue(new Uint8Array(big));
          controller?.close();
        },
      };
    }
    const held = [await holdUpload(ALICE), await holdUpload(ALICE)];
    const third = await holdUpload(ALICE);
    const refusedForAccount = await third.response;
    expect(refusedForAccount.status).toBe(429);
    expect(
      Number(refusedForAccount.headers.get('retry-after')),
    ).toBeGreaterThan(0);
    await upload(ALICE, HTML);
    for (const user of [BOB, CAROL])
      held.push(await holdUpload(user), await holdUpload(user));
    const fourth = await holdUpload(DAVE);
    const refusedForPod = await fourth.response;
    expect(refusedForPod.status).toBe(503);
    expect(Number(refusedForPod.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(storage.saves).toBe(1);
    held[0].finish(true);
    expect((await held[0].response).status).toBe(204);
    const admitted = await holdUpload(DAVE);
    admitted.finish(true);
    expect((await admitted.response).status).toBe(204);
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

    const team = await publish(ALICE, TEAM_AUDIENCE);
    expect(team.shareScope).toBe('team');
    expect(await readable(CAROL, team.id)).toBe(false);
    const org = await publish(ALICE, ORG_AUDIENCE);
    expect(org.shareScope).toBe('organization');
    expect(await readable(CAROL, org.id)).toBe(true);

    expect(
      ok(await move(ALICE, team.id, ORG_AUDIENCE)).artifact.shareScope,
    ).toBe('organization');
    expect(await readable(CAROL, team.id)).toBe(true);
    expect(
      ok(await move(ALICE, team.id, TEAM_AUDIENCE)).artifact.shareScope,
    ).toBe('team');
    expect(await readable(CAROL, team.id)).toBe(false);
    ok(await move(DAVE, team.id, ORG_AUDIENCE));
    expect(refusal(await move(CAROL, team.id, TEAM_AUDIENCE))).toEqual({
      kind: 'not_found',
    });
    ok(await move(ALICE, team.id, TEAM_AUDIENCE));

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

    ok(await setPublic(ALICE, team.id, true));
    const kept = ok(await move(ALICE, team.id, ORG_AUDIENCE)).artifact;
    expect(kept.public.enabled).toBe(true);
    expect((await content(team.id)).status).toBe(200);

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
    setOrgPublic(true);
    expect((await content(personal.id)).status).toBe(404);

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

describeOnEveryBackend('rename (CAN-11170)', () => {
  const rename = (
    userId: number,
    artifactId: string,
    title: string,
    key?: string,
  ) =>
    call(
      userId,
      'core.sharedArtifact.rename',
      { artifactId, title },
      'browser',
      key,
    );
  const titleFor = async (userId: number, artifactId: string) =>
    ok(await call(userId, 'core.sharedArtifact.get', { artifactId })).artifact
      .title;

  it('renames for the creator and an organization admin without moving, announcing or emailing the artifact', async () => {
    const first = await publish(ALICE, TEAM_AUDIENCE);
    artifactRow(first.id).lastChangedAt = new Date('2026-12-01T00:00:00.000Z');
    const second = await publish(ALICE, TEAM_AUDIENCE);
    await Promise.all(mockAfter.splice(0));
    mockEmails.length = 0;
    const events = fakeStore.t.shareEvent.length;
    const listed = async () =>
      ok(
        await call(ALICE, 'core.sharedArtifact.list', { view: 'mine' }),
      ).artifacts.map((a: { id: string }) => a.id);
    expect(await listed()).toEqual([second.id, first.id]);

    const renamed = ok(
      await rename(ALICE, first.id, '  Weekly numbers  '),
    ).artifact;
    expect(renamed).toEqual({
      ...first,
      title: 'Weekly numbers',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });
    expect(await titleFor(BOB, first.id)).toBe('Weekly numbers');
    expect(ok(await rename(DAVE, first.id, 'By an admin')).artifact.title).toBe(
      'By an admin',
    );
    ok(await rename(ALICE, first.id, 'By an admin'));

    expect(await listed()).toEqual([second.id, first.id]);
    expect(fakeStore.t.shareEvent).toHaveLength(events);
    await Promise.all(mockAfter.splice(0));
    expect(mockEmails).toEqual([]);
  });

  it('leaves an invited admin pending when they rename an artifact they have not opened', async () => {
    const { id } = await publish(ALICE, TEAM_AUDIENCE);
    ok(
      await call(ALICE, 'core.sharedArtifact.viewer.add', {
        artifactId: id,
        emails: [`user${DAVE}@example.com`],
      }),
    );
    const accepted = () => fakeStore.t.sharedArtifactGrant[0]?.acceptedAt;
    expect(accepted()).toBeNull();
    expect(ok(await rename(DAVE, id, 'By an admin')).artifact.title).toBe(
      'By an admin',
    );
    expect(accepted()).toBeNull();
    expect(await titleFor(DAVE, id)).toBe('By an admin');
    expect(accepted()).toBeInstanceOf(Date);
  });

  it('is off unless its flag is on for the account: the server refuses the rename and no menu offers it', async () => {
    expect(CLIENT_FEATURE_FLAGS.canopySharedArtifactRename).toMatchObject({
      key: 'canopy-shared-artifact-rename',
      launchDarklyDisabledDefaultValue: false,
      launchDarklyEnabledUnavailableValue: false,
      localOnlyDefaultValue: false,
    });
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    const report = artifactRow(artifact.id).title;
    mockRenameFlag.users.delete(uuidFor('u', ALICE));
    for (const auth of ['browser', 'desktop-key'] as const)
      expect(
        refusal(
          await call(
            ALICE,
            'core.sharedArtifact.rename',
            { artifactId: artifact.id, title: 'Too early' },
            auth,
            'rename-off',
          ),
        ),
      ).toEqual({ kind: 'capability_unavailable' });
    expect(artifactRow(artifact.id).title).toBe(report);
    ok(await rename(DAVE, artifact.id, 'By an admin'));
    mockRenameFlag.users.add(uuidFor('u', ALICE));
    ok(await rename(ALICE, artifact.id, 'Weekly numbers', 'rename-off'));
    expect(artifactRow(artifact.id).title).toBe('Weekly numbers');

    const read = async (userId: number) =>
      ok(
        await call(userId, 'core.sharedArtifact.get', {
          artifactId: artifact.id,
        }),
      ).artifact;
    const offered = async (userId: number, rename?: boolean) =>
      canRenameSharedArtifact(
        { capabilities: { view: true, create: true, rename } },
        await read(userId),
      );
    expect(await offered(ALICE, true)).toBe(true);
    expect(await offered(ALICE, false)).toBe(false);
    expect(await offered(ALICE)).toBe(false);
    expect(await offered(BOB, true)).toBe(false);
    ok(
      await call(DAVE, 'core.sharedArtifact.takedown', {
        artifactId: artifact.id,
        action: { type: 'take_down', reason: 'spam' },
      }),
    );
    expect(await offered(ALICE, true)).toBe(false);
  });

  it('answers not_found to anyone who cannot edit it, and refuses a taken-down artifact and an invalid title', async () => {
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    for (const userId of [BOB, CAROL, EVE, PAT])
      expect(refusal(await rename(userId, artifact.id, 'Mine now'))).toEqual({
        kind: 'not_found',
      });
    expect(
      refusal(
        await rename(ALICE, '90000000-0000-4000-8000-000000000999', 'Nothing'),
      ),
    ).toEqual({ kind: 'not_found' });
    for (const title of ['', '   ', 'x'.repeat(257)])
      expect(refusal(await rename(ALICE, artifact.id, title))).toEqual({
        kind: 'invalid_argument',
      });
    ok(
      await call(DAVE, 'core.sharedArtifact.takedown', {
        artifactId: artifact.id,
        action: { type: 'take_down', reason: 'spam' },
      }),
    );
    for (const title of ['Back again', 'Report'])
      expect(refusal(await rename(ALICE, artifact.id, title))).toEqual({
        kind: 'failed_precondition',
        code: code('takenDown'),
      });
    expect(artifactRow(artifact.id).title).toBe('Report');
  });

  it('replays a key without undoing a later rename, and refuses the key for another title', async () => {
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    ok(await rename(ALICE, artifact.id, 'First', 'rename-1'));
    ok(await rename(ALICE, artifact.id, 'Second', 'rename-2'));
    expect(
      ok(await rename(ALICE, artifact.id, 'First', 'rename-1')).artifact.title,
    ).toBe('Second');
    expect(
      refusal(await rename(ALICE, artifact.id, 'Third', 'rename-1')),
    ).toEqual({ kind: 'invalid_argument' });
    expect(artifactRow(artifact.id).title).toBe('Second');
  });

  it('keeps the new name through an update from source and a scheduled republish', async () => {
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    ok(await rename(ALICE, artifact.id, 'Weekly numbers'));
    const revision = await upload(ALICE, Buffer.from('<p>v2</p>'), {
      type: 'revision',
      artifactId: artifact.id,
    });
    expect(
      ok(
        await call(ALICE, 'core.sharedArtifact.commit', {
          uploadId: revision.id,
          mode: { type: 'revise' },
        }),
      ).artifact,
    ).toMatchObject({ title: 'Weekly numbers', revisionCount: 2 });

    const grant = ok(
      await call(ALICE, 'core.sharedArtifact.grant.create', {
        artifactId: artifact.id,
        automation: { id: 'a1', label: 'Nightly' },
      }),
    ).grant;
    const staged = await upload(ALICE, Buffer.from('<p>v3</p>'), {
      type: 'revision',
      artifactId: artifact.id,
      grantId: grant.id,
    });
    expect(
      ok(
        await call(ALICE, 'core.sharedArtifact.republish', {
          artifactId: artifact.id,
          grantId: grant.id,
          uploadId: staged.id,
          automationId: 'a1',
        }),
      ).artifact,
    ).toMatchObject({ title: 'Weekly numbers', revisionCount: 3 });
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
    const { GET: listOrganizations } = jest.requireActual<
      typeof import('@/app/api/v1/[brandNamespace]/organizations/route')
    >('@/app/api/v1/[brandNamespace]/organizations/route');
    const brandNamespace = getDefaultBrand().web.apiNamespace;
    const list = async (userId: number): Promise<unknown> => {
      const response = await listOrganizations(
        new Request(
          `https://example.com/api/v1/${brandNamespace}/organizations`,
          {
            headers: { authorization: `Bearer csk_key-${userId}` },
          },
        ),
        { params: Promise.resolve({ brandNamespace }) },
      );
      expect(response.status).toBe(200);
      return response.json();
    };
    const item = (id: number, memberCount: number) => ({
      id: uuidFor('o', id),
      name: `Org ${id}`,
      automaticPersonalProjectConversionExcluded: false,
      role: 'MEMBER',
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(1000).toISOString(),
      memberCount,
    });
    const read = async (userId: number) => {
      const response = await configRoute().GET(
        new Request('https://example.com/x', {
          headers: { 'x-test-session': String(userId) },
        }),
        params,
      );
      expect(response.status).toBe(200);
      const config = await response.json();
      const modes = orgBotModePolicyFromConfig(config);
      const expected = {
        botDefaultMode: modes.defaultMode,
        botMaxMode: modes.maxMode,
      };
      expect(config).toMatchObject(expected);
      expect(await list(userId)).toEqual({
        data: [{ ...item(ORG, 4), ...expected }],
      });
      return modes;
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

    expect(await read(CAROL)).toEqual({ defaultMode: null, maxMode: null });

    expect((await save(CAROL, { botMaxMode: 'asks-first' })).status).toBe(403);
    expect((await save(CAROL, { botDefaultMode: 'nope' })).status).toBe(403);
    expect(stored()?.botMaxMode ?? null).toBeNull();

    for (const botDefaultMode of ['autopilot-plus<b>', 7]) {
      const refused = await save(DAVE, { botDefaultMode });
      expect(refused.status).toBe(400);
      expect(JSON.parse(refused.text)).toEqual({
        error: 'Choose one of the Bot modes.',
      });
    }
    expect(stored()?.botDefaultMode ?? null).toBeNull();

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

    expect(
      (
        await save(DAVE, {
          botDefaultMode: 'autopilot',
          botMaxMode: 'read-only',
        })
      ).status,
    ).toBe(400);

    const both = await save(DAVE, {
      botDefaultMode: 'asks-first',
      botMaxMode: 'decides-small-things',
    });
    expect(both.status).toBe(200);
    expect(await list(EVE)).toEqual({
      data: [{ ...item(OTHER_ORG, 1), botDefaultMode: null, botMaxMode: null }],
    });
    expect(orgBotModePolicyFromConfig(JSON.parse(both.text))).toEqual({
      defaultMode: 'asks-first',
      maxMode: 'decides-small-things',
    });
    expect(await read(CAROL)).toEqual({
      defaultMode: 'asks-first',
      maxMode: 'decides-small-things',
    });

    expect(
      (await save(DAVE, { allowPublicArtifactSharing: true })).status,
    ).toBe(200);
    expect(await read(CAROL)).toEqual({
      defaultMode: 'asks-first',
      maxMode: 'decides-small-things',
    });

    Object.assign(stored() ?? {}, {
      botDefaultMode: 'garbled',
      botMaxMode: 'garbled',
    });
    expect(await read(CAROL)).toEqual({
      defaultMode: 'read-only',
      maxMode: 'read-only',
    });
    expect((await save(DAVE, { botDefaultMode: 'asks-first' })).status).toBe(
      400,
    );
    expect(
      (await save(DAVE, { allowPublicArtifactSharing: false })).status,
    ).toBe(200);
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

    fakeStore.t.organizationConfig = fakeStore.t.organizationConfig.filter(
      (row) => row.organizationId !== ORG,
    );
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

  it('serves a rename to the browser and the desktop, never signed out or from another origin (CAN-11170)', async () => {
    const artifact = await publish(ALICE, TEAM_AUDIENCE);
    const rename = (title: string) => keyed({ artifactId: artifact.id, title });
    for (const caller of [{ browser: ALICE }, { desktop: ALICE }]) {
      const title = `From ${Object.keys(caller)[0]}`;
      const renamed = await route(
        caller,
        'core.sharedArtifact.rename',
        rename(title),
      );
      expect(renamed.status).toBe(200);
      expect(renamed.body.result.artifact.title).toBe(title);
    }
    const signedOut = await route(
      null,
      'core.sharedArtifact.rename',
      rename('Signed out'),
    );
    expect(signedOut.status).toBe(401);
    const foreign = await route(
      { browser: ALICE },
      'core.sharedArtifact.rename',
      rename('Foreign'),
      { 'sec-fetch-site': '', origin: 'https://attacker.example' },
    );
    expect(foreign.status).toBe(403);
    expect(artifactRow(artifact.id).title).toBe('From desktop');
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

describeOnEveryBackend('posters and page counts (CAN-8231)', () => {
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

  it('serves a phone the poster under the same access, bytes and headers (CAN-11169)', async () => {
    allowOnPhones(BOB, CAROL);
    const artifact = await publishWithPoster(TEAM_AUDIENCE);
    const served = await phone(BOB, 'poster', artifact.id);
    expect(served.status).toBe(200);
    expect(served.bytes).toEqual(POSTER);
    const onWeb = await poster(artifact.id, { 'x-test-session': String(BOB) });
    expect([...served.headers]).toEqual([...onWeb.headers]);
    expect((await phone(CAROL, 'poster', artifact.id)).status).toBe(404);
    const plain = await publish(ALICE, TEAM_AUDIENCE);
    expect((await phone(BOB, 'poster', plain.id)).status).toBe(404);
  });

  it('authorizes a poster exactly as the content, and never counts a view', async () => {
    const team = await publishWithPoster(TEAM_AUDIENCE);
    const both = async (id: string, headers: Record<string, string>) => [
      (await content(id, headers)).status,
      (await poster(id, headers)).status,
    ];
    for (const viewer of [ALICE, BOB, PAT])
      expect(await both(team.id, { 'x-test-session': String(viewer) })).toEqual(
        [200, 200],
      );
    const denied: Record<string, string>[] = [
      { 'x-test-session': String(CAROL) },
      { 'x-test-session': String(EVE) },
      { 'x-test-ip': '203.0.113.7' },
      { authorization: 'Bearer nope' },
    ];
    for (const headers of denied)
      expect(await both(team.id, headers)).toEqual([404, 404]);
    expect(
      await both(team.id, { authorization: `Bearer csk_key-${BOB}` }),
    ).toEqual([200, 200]);
    setStatus(BOB, 'INACTIVE');
    expect(await both(team.id, { 'x-test-session': String(BOB) })).toEqual([
      404, 404,
    ]);
    setStatus(BOB, 'ACTIVE');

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

    const views = artifactRow(open.id).viewCount;
    await poster(open.id, { 'x-test-ip': '203.0.113.9' });
    await poster(open.id, { 'x-test-session': String(BOB) });
    expect(artifactRow(open.id).viewCount).toBe(views);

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

    const held = Array.from({ length: 32 }, () =>
      sharedArtifactContentReadPodLimiter.acquire('pod'),
    );
    const busy = await card(mine.id, { 'x-test-ip': '203.0.113.21' });
    held.forEach((release) => release?.());
    expect(busy.response.status).toBe(200);
    expect(busy.response.headers.get('cache-control')).toBe('no-store');
    expect(busy.drawn).toContain('Report');
    expect(busy.drawn).not.toContain('data:image/png');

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

    leave(HTML.byteLength + POSTER.byteLength);
    const fits = await publishWithPoster(PRIVATE);
    expect(fits.latestRevision.poster).toEqual(posterOf(POSTER));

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

    const content = ok(await stage(ALICE, HTML)).upload;
    const { posterUpload } = ok(
      await stagePoster(ALICE, content.id, POSTER, 'poster-1'),
    );
    expect(posterUpload.uploadPath).toBe(
      sharedArtifactUploadPath(posterUpload.id),
    );
    expect(posterUpload.maxBytes).toBe(POSTER.byteLength);
    expect(posterUpload.expiresAt).toBe(content.expiresAt);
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
    expect(refusal(await stagePoster(ALICE, content.id))).toEqual({
      kind: 'failed_precondition',
      code: code('uploadNotReady'),
    });

    const other = ok(await stage(ALICE, HTML)).upload;
    expect(refusal(await stagePoster(BOB, other.id)).kind).toBe('not_found');
    expect(refusal(await stagePoster(ALICE, posterUpload.id)).kind).toBe(
      'not_found',
    );
    expect(refusal(await stagePoster(ALICE, uuidFor('u', 777))).kind).toBe(
      'not_found',
    );
    const fake = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    const bad = ok(await stagePoster(ALICE, other.id, fake)).posterUpload;
    expect(await put(bad.uploadPath, fake)).toBe(422);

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

    const late = ok(await stage(ALICE, HTML)).upload;
    process.env.CANOPY_SHARED_ARTIFACT_PUBLICATION_DISABLED = 'true';
    expect(refusal(await stagePoster(ALICE, late.id))).toEqual({
      kind: 'failed_precondition',
      code: code('publicationDisabled'),
    });
  });

  it('refuses a poster that is not a small PNG or WebP, and holds no staged slot', async () => {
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

describeOnEveryBackend('share emails', () => {
  const TEAM_B = 21;
  const address = (id: number) => `user${id}@example.com`;

  async function drain(): Promise<void> {
    while (mockAfter.length > 0) await Promise.all(mockAfter.splice(0));
  }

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
    ok(await move(ALICE, artifact.id, ORG_AUDIENCE));
    expect(await emailed()).toEqual(to(CAROL, DAVE));
    ok(await move(ALICE, artifact.id, TEAM_AUDIENCE));
    expect(await emailed()).toEqual([]);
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
    fakeStore.t.organizationTeamUser.push({
      organizationTeamId: TEAM,
      userId: ORPHAN,
    });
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

describeOnEveryBackend('people (CAN-10986)', () => {
  const address = (id: number) => `user${id}@example.com`;
  const people = (userId: number, artifactId: string) =>
    call(userId, 'core.sharedArtifact.viewer.list', { artifactId });
  const add = (userId: number, artifactId: string, emails: string[]) =>
    call(userId, 'core.sharedArtifact.viewer.add', { artifactId, emails });
  const remove = (userId: number, artifactId: string, personId: string) =>
    call(userId, 'core.sharedArtifact.viewer.remove', {
      artifactId,
      personId,
    });
  const get = (userId: number, artifactId: string) =>
    call(userId, 'core.sharedArtifact.get', { artifactId });
  const sharedWithMe = async (userId: number): Promise<string[]> =>
    ok(
      await call(userId, 'core.sharedArtifact.list', { view: 'sharedWithMe' }),
    ).artifacts.map((artifact: { id: string }) => artifact.id);

  function invites(): EmailSendRequested[] {
    const sent = mockEmails.filter(
      (event) =>
        event.payload.template === 'generic-template' &&
        event.payload.templateKey === 'shared-artifact-invite',
    );
    mockEmails.length = 0;
    return sent;
  }
  const inviteData = (event: EmailSendRequested) => {
    if (event.payload.template !== 'generic-template')
      throw new Error('expected a generic email');
    return JSON.parse(event.payload.templateDataJson);
  };
  const recipients = (events: EmailSendRequested[]) =>
    events.flatMap((event) => event.recipients.map((r) => r.email)).sort();

  it('lets only managers list, add and remove, refuses each email on its own, and adds a retry once', async () => {
    const { id } = await publish(ALICE, TEAM_AUDIENCE);
    const missing = '9e000000-0000-4000-8000-000000000001';
    for (const user of [BOB, CAROL, EVE, PAT]) {
      expect(refusal(await people(user, id))).toEqual({ kind: 'not_found' });
      expect(refusal(await add(user, id, [address(CAROL)]))).toEqual({
        kind: 'not_found',
      });
      expect(refusal(await remove(user, id, missing))).toEqual({
        kind: 'not_found',
      });
    }
    expect(refusal(await people(ALICE, missing))).toEqual({
      kind: 'not_found',
    });
    expect(fakeStore.t.sharedArtifactGrant).toEqual([]);
    invites();

    const added = ok(
      await add(ALICE, id, [
        address(CAROL),
        ' User1@Example.com ',
        'not-an-email',
        'USER3@example.com',
        address(EVE),
        'nobody@example.com',
      ]),
    );
    expect(added.refused).toEqual([
      { email: 'User1@Example.com', reason: 'self' },
      { email: 'not-an-email', reason: 'invalid' },
      { email: address(EVE), reason: 'outsideOrganization' },
      { email: 'nobody@example.com', reason: 'outsideOrganization' },
    ]);
    expect(added.people).toEqual([
      {
        id: expect.any(String),
        email: address(CAROL),
        addedAt: expect.any(String),
        invitedBy: { userId: uuidFor('u', ALICE), name: `User ${ALICE}` },
      },
    ]);
    expect(added.maxPeople).toBe(50);
    expect(recipients(invites())).toEqual([address(CAROL)]);

    const again = ok(await add(ALICE, id, [address(CAROL)]));
    expect([again.people, again.refused]).toEqual([added.people, []]);
    expect(invites()).toEqual([]);
    expect(ok(await people(DAVE, id))).toEqual({
      people: added.people,
      maxPeople: 50,
    });

    ok(
      await call(
        DAVE,
        'core.sharedArtifact.takedown',
        { artifactId: id, action: { type: 'take_down', reason: 'spam' } },
        'browser',
      ),
    );
    expect(refusal(await add(ALICE, id, [address(BOB)]))).toEqual({
      kind: 'failed_precondition',
      code: code('takenDown'),
    });
    expect(refusal(await get(CAROL, id))).toEqual({ kind: 'not_found' });
  });

  it('answers the same whatever an email resolves to, emails each its invitation, and shows a profile only once opened', async () => {
    const { id } = await publish(ALICE, PRIVATE);
    const added = ok(
      await add(ALICE, id, [address(EVE), 'nobody@example.com']),
    );
    expect(added.refused).toEqual([]);
    for (const person of added.people)
      expect(Object.keys(person).sort()).toEqual([
        'addedAt',
        'email',
        'id',
        'invitedBy',
      ]);
    const personFor = (email: string) => {
      const person = added.people.find(
        (p: { email: string }) => p.email === email,
      );
      if (!person) throw new Error(`no person ${email}`);
      return person;
    };

    const sent = invites();
    expect(recipients(sent)).toEqual(['nobody@example.com', address(EVE)]);
    const renderer = createEmailRenderer({
      brandDisplayName: 'Canopy',
      publicBaseUrl: 'https://example.com',
      subjectPrefix: null,
    });
    for (const event of sent) {
      const email = event.recipients[0]?.email ?? '';
      const data = inviteData(event);
      expect(Object.keys(data)).toEqual([
        ...SHARED_ARTIFACT_INVITE_EMAIL_FIELDS,
      ]);
      expect(data).toEqual({
        inviterName: `User ${ALICE}`,
        inviterEmail: address(ALICE),
        artifactTitle: 'Report',
        organizationName: null,
        sharePath: sharedArtifactSharePath(id),
        existingAccount: email === address(EVE),
      });
      if (event.payload.template !== 'generic-template')
        throw new Error('expected a generic email');
      expect(event.payload.businessKey).toBe(
        `shared-artifact-invite:${personFor(email).id}`,
      );
      const rendered = await renderer.render(event);
      expect(rendered.subject).toBe(
        `User ${ALICE} (${address(ALICE)}) shared Report with you`,
      );
      expect(rendered.html).toContain(
        `https://example.com${sharedArtifactSharePath(id)}`,
      );
      expect(rendered.html).toContain(
        email === address(EVE) ? 'Open artifact' : 'Sign up and open',
      );
    }

    expect(fakeStore.t.sharedArtifactGrant[0]?.acceptedAt).toBeNull();
    const viewed = ok(await get(EVE, id));
    expect(
      Object.values(viewed.artifact.permissions).every((v) => v === false),
    ).toBe(true);
    const accepted = fakeStore.t.sharedArtifactGrant[0]?.acceptedAt;
    expect(accepted).toBeInstanceOf(Date);
    ok(await get(EVE, id));
    expect(fakeStore.t.sharedArtifactGrant[0]?.acceptedAt).toBe(accepted);
    const listed = ok(await people(ALICE, id)).people;
    expect(
      Object.fromEntries(
        listed.map((p: { email: string; profile?: unknown }) => [
          p.email,
          p.profile,
        ]),
      ),
    ).toEqual({
      [address(EVE)]: { name: `User ${EVE}`, external: false },
      'nobody@example.com': undefined,
    });
  });

  it('opens only for the people it is shared with, lists it as shared with them, and ends at once on removal', async () => {
    const { id } = await publish(ALICE, TEAM_AUDIENCE);
    const carol = { 'x-test-session': String(CAROL) };
    expect(refusal(await get(CAROL, id))).toEqual({ kind: 'not_found' });
    expect((await content(id, carol)).status).toBe(404);
    expect(await sharedWithMe(CAROL)).toEqual([]);

    const [person] = ok(await add(ALICE, id, [address(CAROL)])).people;
    const viewed = ok(await get(CAROL, id));
    expect(viewed.artifact.permissions.canEdit).toBe(false);
    expect('viewCounts' in viewed.artifact).toBe(false);
    expect((await content(id, carol)).status).toBe(200);
    expect(await sharedWithMe(CAROL)).toEqual([id]);
    expect((await content(id)).status).toBe(404);

    const removed = ok(await remove(ALICE, id, person.id));
    expect([removed.removed, removed.people]).toEqual([true, []]);
    expect(refusal(await get(CAROL, id))).toEqual({ kind: 'not_found' });
    expect((await content(id, carol)).status).toBe(404);
    expect(await sharedWithMe(CAROL)).toEqual([]);
    expect(ok(await remove(ALICE, id, person.id)).removed).toBe(false);
  });

  it('claims a pending invite only with a verified address that resolves to the one claiming account', async () => {
    const { id } = await publish(ALICE, PRIVATE);
    const NEW = 'new@example.com';
    const [invite] = ok(await add(ALICE, id, [NEW])).people;
    expect(fakeStore.t.sharedArtifactPendingInvite).toHaveLength(1);

    fakeStore.addUser({ id: 7, email: NEW, emailVerified: false });
    expect(await sharedWithMe(7)).toEqual([]);
    expect(refusal(await get(7, id))).toEqual({ kind: 'not_found' });
    fakeStore.addUser({ id: 8 });
    fakeStore.addVerifiedEmail(8, NEW);
    fakeStore.addUser({ id: 9 });
    fakeStore.addVerifiedEmail(9, NEW);
    expect(await sharedWithMe(8)).toEqual([]);
    expect(await sharedWithMe(9)).toEqual([]);
    expect(fakeStore.t.sharedArtifactGrant).toEqual([]);

    fakeStore.t.userVerifiedEmail = fakeStore.t.userVerifiedEmail.filter(
      (v) => v.userId !== 9,
    );
    expect(await sharedWithMe(9)).toEqual([]);
    expect(await sharedWithMe(8)).toEqual([id]);
    ok(await get(8, id));
    expect(refusal(await get(7, id))).toEqual({ kind: 'not_found' });
    expect(refusal(await get(9, id))).toEqual({ kind: 'not_found' });
    expect(fakeStore.t.sharedArtifactPendingInvite).toEqual([]);
    expect(ok(await people(ALICE, id)).people).toEqual([
      { ...invite, profile: { name: 'User 8', external: false } },
    ]);
  });

  it('lets a person outside the organization in only while it allows outside sharing, and marks them external', async () => {
    const { id } = await publish(ALICE, TEAM_AUDIENCE);
    expect(ok(await add(ALICE, id, [address(EVE)])).refused).toEqual([
      { email: address(EVE), reason: 'outsideOrganization' },
    ]);
    setOrgPublic(true);
    expect(
      ok(await add(ALICE, id, [address(EVE), address(CAROL)])).refused,
    ).toEqual([]);
    ok(await get(EVE, id));
    ok(await get(CAROL, id));
    const profiles = Object.fromEntries(
      ok(await people(ALICE, id)).people.map(
        (p: { email: string; profile?: unknown }) => [p.email, p.profile],
      ),
    );
    expect(profiles).toEqual({
      [address(EVE)]: { name: `User ${EVE}`, external: true },
      [address(CAROL)]: { name: `User ${CAROL}`, external: false },
    });

    setOrgPublic(false);
    expect(refusal(await get(EVE, id))).toEqual({ kind: 'not_found' });
    expect(await sharedWithMe(EVE)).toEqual([]);
    ok(await get(CAROL, id));
    setOrgPublic(true);
    ok(await get(EVE, id));
  });

  it('spends one hourly budget with live share, and holds back a repeat email only on the same surface', async () => {
    const { id } = await publish(ALICE, PRIVATE);
    const now = new Date();
    const attempt = (normalizedEmail: string) =>
      fakeStore.t.liveShareInviteAttempt.push({
        id: fakeStore.id(),
        ownerUserId: ALICE,
        normalizedEmail,
        surface: 'LIVE_SHARE',
        createdAt: now,
      });
    for (let i = 0; i < 48; i += 1) attempt(`live${i}@example.com`);
    attempt(address(CAROL));

    const added = ok(
      await add(ALICE, id, [address(CAROL), 'later@example.com']),
    );
    expect(added.people.map((p: { email: string }) => p.email)).toEqual([
      address(CAROL),
    ]);
    expect(added.refused).toEqual([
      { email: 'later@example.com', reason: 'rateLimited' },
    ]);
    expect(recipients(invites())).toEqual([address(CAROL)]);

    ok(await remove(ALICE, id, added.people[0].id));
    expect(ok(await add(ALICE, id, [address(CAROL)])).refused).toEqual([
      { email: address(CAROL), reason: 'rateLimited' },
    ]);
    for (const row of fakeStore.t.liveShareInviteAttempt)
      row.createdAt = new Date(now.getTime() - 2 * 60 * 60 * 1000);
    const back = ok(await add(ALICE, id, [address(CAROL)]));
    expect([back.refused, back.people.length]).toEqual([[], 1]);
    expect(invites()).toEqual([]);
    const other = await publish(ALICE, PRIVATE);
    ok(await add(ALICE, other.id, [address(CAROL)]));
    expect(recipients(invites())).toEqual([address(CAROL)]);
  });

  it('sends again an invitation email that did not go out, and only that one', async () => {
    const { id } = await publish(ALICE, PRIVATE);
    mockRejectEmail.add('nobody@example.com');
    const added = ok(
      await add(ALICE, id, ['nobody@example.com', address(CAROL)]),
    );
    expect(recipients(invites())).toEqual([address(CAROL)]);
    expect(added.people.map((p: { email: string }) => p.email).sort()).toEqual(
      [address(CAROL), 'nobody@example.com'].sort(),
    );

    mockRejectEmail.clear();
    const again = ok(
      await add(ALICE, id, ['nobody@example.com', address(CAROL)]),
    );
    expect(again.refused).toEqual([]);
    expect(again.people).toHaveLength(2);
    expect(recipients(invites())).toEqual(['nobody@example.com']);
    ok(await add(ALICE, id, ['nobody@example.com', address(CAROL)]));
    expect(invites()).toEqual([]);
  });

  it('holds at most 50 people', async () => {
    const { id } = await publish(ALICE, PRIVATE);
    for (let batch = 0; batch < 5; batch += 1)
      expect(
        ok(
          await add(
            ALICE,
            id,
            Array.from(
              { length: 10 },
              (_, i) => `p${batch * 10 + i}@example.com`,
            ),
          ),
        ).refused,
      ).toEqual([]);
    const full = ok(
      await add(ALICE, id, ['p50@example.com', 'p0@example.com']),
    );
    expect(full.refused).toEqual([
      { email: 'p50@example.com', reason: 'limit' },
    ]);
    expect(full.people).toHaveLength(50);
  });
});

describe('live artifacts (CAN-10936)', () => {
  const SHARE_DOMAIN = 'live.example.test';
  const TOKEN_SECRET = 't'.repeat(48);
  const GATEWAY_SECRET = 'g'.repeat(48);
  const GATEWAY_ORIGIN = 'http://gateway.internal';
  const DEVICE = 'AAAAAAAAAAAAAAAAAAAAAA';
  const OTHER_DEVICE = 'BBBBBBBBBBBBBBBBBBBBBB';
  const CONNECTION = '9a000000-0000-4000-8000-000000000001';
  const secretBytes = new TextEncoder().encode(TOKEN_SECRET);
  const revokes: unknown[] = [];
  let fetchSpy: jest.SpyInstance;

  const LIVE_ENV = {
    CANOPY_LIVE_ARTIFACT_SHARE_DOMAIN: SHARE_DOMAIN,
    ARTIFACT_GATEWAY_TOKEN_SECRET: TOKEN_SECRET,
    ARTIFACT_GATEWAY_ACCESS_SECRET: GATEWAY_SECRET,
    CANOPY_ARTIFACT_GATEWAY_INTERNAL_URL: GATEWAY_ORIGIN,
  };

  beforeEach(() => {
    selectBackend('local');
    Object.assign(process.env, LIVE_ENV);
    delete process.env.CANOPY_LIVE_ARTIFACTS_DISABLED;
    for (const id of [ALICE, BOB, CAROL, DAVE, EVE, PAT])
      mockLiveFlag.users.add(uuidFor('u', id));
    revokes.length = 0;
    fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (url, init) => {
        revokes.push({
          url: String(url),
          authorization: new Headers(init?.headers).get('authorization'),
          body: LiveArtifactRevokeRequestSchema.parse(
            JSON.parse(String(init?.body)),
          ),
        });
        return new Response(null, { status: 204 });
      });
  });

  afterEach(() => {
    restoreBackend();
    fetchSpy.mockRestore();
    for (const name of Object.keys(LIVE_ENV)) delete process.env[name];
    delete process.env.CANOPY_LIVE_ARTIFACTS_DISABLED;
  });

  const source = (port = 5173, taskId = 'task-1') => ({
    type: 'localPort',
    workspace: { kind: 'project', projectId: 'project-1', taskId },
    port,
  });

  async function create(
    userId: number,
    audience: Audience,
    extra: Record<string, unknown> = {},
    kind: 'desktop-key' | 'browser' | 'agent-chat' = 'desktop-key',
  ) {
    return call(
      userId,
      'core.sharedArtifact.live.create',
      {
        deviceId: DEVICE,
        source: source(),
        title: 'Dashboard',
        audience,
        ...extra,
      },
      kind,
    );
  }

  function gatewayRequest(
    path: string,
    body: unknown,
    secret = GATEWAY_SECRET,
  ) {
    return new Request(`https://example.com${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secret}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  }

  async function presence(
    artifactId: string,
    state: 'connected' | 'disconnected' = 'connected',
    connectionId = CONNECTION,
    at = new Date(),
  ): Promise<boolean> {
    const response = await handleLiveArtifactPresence(
      gatewayRequest(LIVE_ARTIFACT_PRESENCE_PATH, {
        reports: [{ artifactId, connectionId, state, at: at.toISOString() }],
      }),
    );
    expect(response.status).toBe(200);
    return (await response.json()).results[0].serve;
  }

  async function check(
    artifactId: string,
    viewerSessionId: string,
    redeem = false,
  ): Promise<{ allowed: boolean; reason?: string }> {
    const response = await handleLiveArtifactAccessCheck(
      gatewayRequest(LIVE_ARTIFACT_ACCESS_CHECK_PATH, {
        checks: [
          { artifactId, viewerSessionId, ...(redeem ? { redeem: true } : {}) },
        ],
      }),
    );
    expect(response.status).toBe(200);
    const [result] = (await response.json()).results;
    return result.allowed
      ? { allowed: true }
      : { allowed: false, reason: result.reason };
  }

  function signedOutCodeRequest(
    artifactId: string,
    headers: Record<string, string> = { 'sec-fetch-site': 'same-origin' },
  ) {
    return new Request(`https://example.com${LIVE_ARTIFACT_VIEWER_CODE_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test-ip': '203.0.113.9',
        ...headers,
      },
      body: JSON.stringify({ artifactId }),
    });
  }

  async function viewerCode(
    viewer: number | null,
    artifactId: string,
  ): Promise<Outcome> {
    if (viewer !== null)
      return call(
        viewer,
        'core.sharedArtifact.live.viewerCode',
        { artifactId },
        'browser',
      );
    const response = await handleLiveArtifactViewerCode(
      signedOutCodeRequest(artifactId),
    );
    const body = await response.json();
    return response.status === 200
      ? { ok: true, result: body.result }
      : { ok: false, error: body.error };
  }

  async function sessionOf(code: string): Promise<string> {
    const verified = await verifyLiveArtifactViewerCode(
      code,
      secretBytes,
      Date.now(),
    );
    if (!verified.ok) throw new Error(`bad code: ${verified.reason}`);
    return verified.claims.sid;
  }

  async function open(viewer: number | null, artifactId: string) {
    const handoff = ok(await viewerCode(viewer, artifactId)).handoff;
    const sid = await sessionOf(handoff.code);
    expect(await check(artifactId, sid, true)).toEqual({ allowed: true });
    return sid;
  }

  it('creates for a desktop key only, answers the same link for the same app, and re-points it in place', async () => {
    mockLiveFlag.users.clear();
    expect(refusal(await create(ALICE, TEAM_AUDIENCE))).toEqual({
      kind: 'failed_precondition',
      code: code('live.disabled'),
    });
    for (const id of [ALICE, BOB]) mockLiveFlag.users.add(uuidFor('u', id));
    expect(refusal(await create(ALICE, TEAM_AUDIENCE, {}, 'browser'))).toEqual({
      kind: 'capability_unavailable',
    });
    expect(
      refusal(await create(ALICE, TEAM_AUDIENCE, {}, 'agent-chat')).kind,
    ).toMatch(/capability_unavailable|permission_denied/);

    const first = ok(await create(ALICE, TEAM_AUDIENCE));
    expect(first.created).toBe(true);
    expect(first.artifact).toMatchObject({
      kind: 'live',
      shareScope: 'team',
      live: {
        connected: false,
        lastConnectedAt: null,
        servedByCaller: true,
        source: {
          deviceId: DEVICE,
          workspace: {
            kind: 'project',
            projectId: 'project-1',
            taskId: 'task-1',
          },
          port: 5173,
        },
      },
    });
    const row = artifactRow(first.artifact.id);
    expect([row.latestRevisionNumber, String(row.bytesUsed)]).toEqual([0, '0']);
    const again = ok(
      await create(ALICE, ORG_AUDIENCE, { title: 'Renamed', public: true }),
    );
    expect([again.created, again.artifact.id, again.artifact.title]).toEqual([
      false,
      first.artifact.id,
      'Dashboard',
    ]);
    expect(again.artifact.shareScope).toBe('team');

    const id = first.artifact.id;
    expect(
      refusal(await call(BOB, 'core.sharedArtifact.get', { artifactId: id })),
    ).toEqual({ kind: 'not_found' });
    expect(
      ok(await call(ALICE, 'core.sharedArtifact.list', { view: 'mine' }))
        .artifacts,
    ).toEqual([]);
    const listed = ok(
      await call(ALICE, 'core.sharedArtifact.list', {
        view: 'mine',
        includeLive: true,
      }),
    ).artifacts;
    expect(listed.map((a: { id: string }) => a.id)).toEqual([id]);
    expect(listed[0].live.source.port).toBe(5173);
    const inBrowser = ok(
      await call(
        ALICE,
        'core.sharedArtifact.get',
        { artifactId: id, includeLive: true },
        'browser',
      ),
    ).artifact;
    expect(inBrowser.live).toEqual({
      connected: false,
      lastConnectedAt: null,
      publicLinkOffForInactivityAt: null,
      servedByCaller: true,
    });
    const forBob = ok(
      await call(BOB, 'core.sharedArtifact.get', {
        artifactId: id,
        includeLive: true,
      }),
    ).artifact;
    expect(forBob.live).not.toHaveProperty('source');
    expect(forBob.live.servedByCaller).toBe(false);
    expect(forBob.permissions.canEdit).toBe(false);

    const repoint = (userId: number, params: Record<string, unknown>) =>
      call(userId, 'core.sharedArtifact.live.repoint', {
        artifactId: id,
        deviceId: DEVICE,
        port: 3000,
        ...params,
      });
    expect(refusal(await repoint(BOB, {}))).toEqual({ kind: 'not_found' });
    expect(refusal(await repoint(ALICE, { deviceId: OTHER_DEVICE }))).toEqual({
      kind: 'failed_precondition',
      code: code('live.otherComputer'),
    });
    const moved = ok(await repoint(ALICE, {})).artifact;
    expect([moved.id, moved.live.source.port]).toEqual([id, 3000]);
    ok(
      await call(ALICE, 'core.sharedArtifact.live.create', {
        deviceId: DEVICE,
        source: source(4000),
        title: 'Other',
        audience: PRIVATE,
      }),
    );
    expect(refusal(await repoint(ALICE, { port: 4000 }))).toEqual({
      kind: 'already_exists',
      code: code('live.portInUse'),
    });
    const page = await publish(ALICE, TEAM_AUDIENCE);
    expect(refusal(await repoint(ALICE, { artifactId: page.id }))).toEqual({
      kind: 'failed_precondition',
      code: code('live.notLive'),
    });
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.live.connectorToken', {
          artifactId: page.id,
          deviceId: DEVICE,
        }),
      ),
    ).toEqual({ kind: 'failed_precondition', code: code('live.notLive') });
  });

  it('signs a connector token for the serving computer only, and stops at the kill switch, the publication switch and the limits', async () => {
    const id = ok(await create(ALICE, TEAM_AUDIENCE)).artifact.id;
    const token = ok(
      await call(ALICE, 'core.sharedArtifact.live.connectorToken', {
        artifactId: id,
        deviceId: DEVICE,
      }),
    ).connector;
    expect(token.connectUrl).toBe(`wss://${SHARE_DOMAIN}/v1/connect`);
    const verified = await verifyLiveArtifactConnectorToken(
      token.token,
      secretBytes,
      Date.now(),
    );
    expect(verified).toMatchObject({
      ok: true,
      claims: { aid: id, did: DEVICE },
    });
    expect(
      await verifyLiveArtifactViewerCode(token.token, secretBytes, Date.now()),
    ).toEqual({ ok: false, reason: 'malformed' });
    for (const [userId, params, expected] of [
      [BOB, { deviceId: DEVICE }, { kind: 'not_found' }],
      [DAVE, { deviceId: DEVICE }, { kind: 'not_found' }],
      [
        ALICE,
        { deviceId: OTHER_DEVICE },
        { kind: 'failed_precondition', code: code('live.otherComputer') },
      ],
    ] as const)
      expect(
        refusal(
          await call(userId, 'core.sharedArtifact.live.connectorToken', {
            artifactId: id,
            ...params,
          }),
        ),
      ).toEqual(expected);

    process.env.CANOPY_LIVE_ARTIFACTS_DISABLED = '1';
    expect(isLiveArtifactsKillSwitchOn()).toBe(true);
    for (const outcome of [
      await call(ALICE, 'core.sharedArtifact.live.connectorToken', {
        artifactId: id,
        deviceId: DEVICE,
      }),
      await create(ALICE, PRIVATE, { source: source(6000) }),
    ])
      expect(refusal(outcome)).toEqual({
        kind: 'failed_precondition',
        code: code('live.disabled'),
      });
    delete process.env.CANOPY_LIVE_ARTIFACTS_DISABLED;
    delete process.env.CANOPY_LIVE_ARTIFACT_SHARE_DOMAIN;
    expect(
      refusal(await create(ALICE, PRIVATE, { source: source(6000) })),
    ).toEqual({ kind: 'failed_precondition', code: code('live.disabled') });
    process.env.CANOPY_LIVE_ARTIFACT_SHARE_DOMAIN = SHARE_DOMAIN;

    process.env.CANOPY_SHARED_ARTIFACT_PUBLICATION_DISABLED = '1';
    expect(
      refusal(await create(ALICE, PRIVATE, { source: source(6000) })),
    ).toEqual({
      kind: 'failed_precondition',
      code: code('publicationDisabled'),
    });
    delete process.env.CANOPY_SHARED_ARTIFACT_PUBLICATION_DISABLED;
    expect(
      refusal(
        await create(ALICE, ORG_AUDIENCE, {
          public: true,
          source: source(6000),
        }),
      ),
    ).toEqual({
      kind: 'failed_precondition',
      code: code('publicSharingDisabled'),
    });
    expect(
      fakeStore.t.sharedArtifact.filter((a) => a.kind === 'LIVE'),
    ).toHaveLength(1);

    for (let port = 7001; port <= 7019; port += 1)
      ok(await create(ALICE, PRIVATE, { source: source(port) }));
    expect(
      refusal(await create(ALICE, PRIVATE, { source: source(7020) })),
    ).toEqual({ kind: 'resource_exhausted', code: code('live.tooMany') });
    for (let n = 0; n < 100; n += 1)
      fakeStore.t.sharedArtifact.push({
        id: fakeStore.id(),
        externalId: `9b000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
        kind: 'LIVE',
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: ORG,
        governingOrganizationId: ORG,
      });
    expect(
      refusal(await create(BOB, ORG_AUDIENCE, { source: source(8000) })),
    ).toEqual({ kind: 'resource_exhausted', code: code('live.tooMany') });
    const bobPrivate = ok(await create(BOB, PRIVATE, { source: source(8001) }))
      .artifact.id;
    expect(
      refusal(
        await call(BOB, 'core.sharedArtifact.updateAudience', {
          artifactId: bobPrivate,
          audience: ORG_AUDIENCE,
          includeLive: true,
        }),
      ),
    ).toEqual({ kind: 'resource_exhausted', code: code('live.tooMany') });
  });

  it('decides viewer codes and access checks for every viewer exactly as static access does', async () => {
    const team = ok(await create(ALICE, TEAM_AUDIENCE)).artifact.id;
    const org = ok(await create(ALICE, ORG_AUDIENCE, { source: source(5174) }))
      .artifact.id;
    expect(refusal(await viewerCode(BOB, team))).toEqual({
      kind: 'failed_precondition',
      code: code('live.notConnected'),
    });
    expect(await presence(team)).toBe(true);
    expect(
      await presence(org, 'connected', '9a000000-0000-4000-8000-000000000002'),
    ).toBe(true);

    await open(ALICE, team);
    const bobSession = await open(BOB, team);
    for (const viewer of [CAROL, EVE, null])
      expect(refusal(await viewerCode(viewer, team))).toEqual({
        kind: 'not_found',
      });
    await open(CAROL, org);
    expect(refusal(await viewerCode(EVE, org))).toEqual({ kind: 'not_found' });
    expect(refusal(await viewerCode(PAT, team))).toEqual({ kind: 'not_found' });
    expect(await check(org, bobSession)).toEqual({
      allowed: false,
      reason: 'ended',
    });
    expect(
      await check('9e000000-0000-4000-8000-000000000001', bobSession),
    ).toEqual({ allowed: false, reason: 'gone' });
    expect(await check(team, bobSession)).toEqual({ allowed: true });
    expect(
      refusal(
        await call(BOB, 'core.sharedArtifact.live.viewerCode', {
          artifactId: team,
        }),
      ),
    ).toEqual({ kind: 'capability_unavailable' });

    setOrgPublic(true);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: org,
        public: true,
        includeLive: true,
      }),
    );
    const signedOut = await open(null, org);
    setStatus(ALICE, 'INACTIVE');
    expect(refusal(await viewerCode(EVE, org))).toEqual({ kind: 'not_found' });
    setStatus(ALICE, 'ACTIVE');
    const outsider = await open(EVE, org);
    process.env.CANOPY_SHARED_ARTIFACT_PUBLIC_LINKS_DISABLED = '1';
    expect(refusal(await viewerCode(null, org))).toEqual({ kind: 'not_found' });
    expect(await check(org, signedOut)).toEqual({
      allowed: false,
      reason: 'noAccess',
    });
    delete process.env.CANOPY_SHARED_ARTIFACT_PUBLIC_LINKS_DISABLED;
    expect(await check(org, outsider)).toEqual({ allowed: true });
    expect(await check(org, signedOut)).toEqual({
      allowed: false,
      reason: 'ended',
    });
    setOrgPublic(false);
    expect(await check(org, outsider)).toEqual({
      allowed: false,
      reason: 'noAccess',
    });

    ok(
      await call(DAVE, 'core.sharedArtifact.takedown', {
        artifactId: team,
        action: { type: 'take_down', reason: 'spam' },
        includeLive: true,
      }),
    );
    expect(refusal(await viewerCode(ALICE, team))).toEqual({
      kind: 'failed_precondition',
      code: code('takenDown'),
    });
    expect(refusal(await viewerCode(BOB, team))).toEqual({ kind: 'not_found' });
    expect(await check(team, bobSession)).toEqual({
      allowed: false,
      reason: 'ended',
    });
    expect(await presence(team)).toBe(false);

    const carolSession = await open(CAROL, org);
    ok(await call(ALICE, 'core.sharedArtifact.unshare', { artifactId: org }));
    expect(refusal(await viewerCode(CAROL, org))).toEqual({
      kind: 'not_found',
    });
    expect(await check(org, carolSession)).toEqual({
      allowed: false,
      reason: 'gone',
    });
    expect(await presence(org)).toBe(false);
  });

  it('makes a viewer code single use, short-lived and bound to its artifact, from this origin only', async () => {
    const a = ok(await create(ALICE, TEAM_AUDIENCE)).artifact.id;
    const b = ok(await create(ALICE, TEAM_AUDIENCE, { source: source(5174) }))
      .artifact.id;
    await presence(a);
    await presence(b, 'connected', '9a000000-0000-4000-8000-000000000002');
    const handoff = ok(await viewerCode(BOB, a)).handoff;
    expect(handoff.origin).toBe(`https://${a}.${SHARE_DOMAIN}`);
    expect(Date.parse(handoff.expiresAt) - Date.now()).toBeLessThanOrEqual(
      60_000,
    );
    const sid = await sessionOf(handoff.code);
    expect(await check(a, sid)).toEqual({ allowed: false, reason: 'ended' });
    expect(await check(b, sid, true)).toEqual({
      allowed: false,
      reason: 'ended',
    });
    expect(await check(a, sid, true)).toEqual({ allowed: true });
    expect(await check(a, sid, true)).toEqual({
      allowed: false,
      reason: 'ended',
    });
    expect(await check(a, sid)).toEqual({ allowed: true });
    expect(LIVE_ARTIFACT_VIEWER_CODE_REDEEM_WINDOW_MS).toBe(90_000);
    const late = await sessionOf(ok(await viewerCode(BOB, a)).handoff.code);
    const lateRow = fakeStore.t.sharedArtifactLiveViewerSession.find(
      (s) => s.externalId === late,
    );
    if (!lateRow) throw new Error('no session row');
    lateRow.createdAt = new Date(Date.now() - 91_000);
    expect(await check(a, late, true)).toEqual({
      allowed: false,
      reason: 'ended',
    });

    const crossSite = await handleSharedArtifactOperation(
      new Request('https://example.com/api/v1/shared-artifacts/operations', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-test-session': String(BOB),
          'sec-fetch-site': 'same-site',
        },
        body: JSON.stringify({
          method: 'core.sharedArtifact.live.viewerCode',
          params: { artifactId: a },
        }),
      }),
    );
    expect([crossSite.status, (await crossSite.json()).error.kind]).toEqual([
      403,
      'permission_denied',
    ]);
    const foreign: Record<string, string>[] = [
      { 'sec-fetch-site': 'cross-site', 'x-test-session': String(BOB) },
      { 'sec-fetch-site': 'same-site', 'x-test-session': String(BOB) },
      { origin: 'https://evil.example', 'x-test-session': String(BOB) },
    ];
    for (const headers of foreign) {
      const response = await handleLiveArtifactViewerCode(
        signedOutCodeRequest(a, headers),
      );
      expect(response.status).toBe(403);
    }
    for (let n = 0; n < 30; n += 1)
      await handleLiveArtifactViewerCode(signedOutCodeRequest(a));
    expect(
      (await handleLiveArtifactViewerCode(signedOutCodeRequest(a))).status,
    ).toBe(429);
    const sameOrigin = await handleLiveArtifactViewerCode(
      signedOutCodeRequest(a, {
        'sec-fetch-site': 'same-origin',
        'x-test-session': String(BOB),
      }),
    );
    expect(sameOrigin.status).toBe(200);
    const rowId = artifactRow(a).id;
    const seed = (
      redeemedAt: Date | null,
      lastCheckedAt: Date | null,
      createdAt: Date,
    ) => {
      for (let n = 0; n < 1000; n += 1)
        fakeStore.t.sharedArtifactLiveViewerSession.push({
          id: fakeStore.id(),
          externalId: `9d000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
          artifactId: rowId,
          viewerUserId: null,
          redeemedAt,
          lastCheckedAt,
          endedAt: null,
          createdAt,
        });
    };
    const minutesAgo = (minutes: number) =>
      new Date(Date.now() - minutes * 60_000);
    seed(null, null, minutesAgo(2));
    seed(minutesAgo(30), minutesAgo(5), minutesAgo(30));
    ok(await viewerCode(BOB, a));
    seed(minutesAgo(30), minutesAgo(1), minutesAgo(30));
    expect(refusal(await viewerCode(BOB, a))).toEqual({
      kind: 'resource_exhausted',
    });
    for (const secret of ['', 'g'.repeat(47), `${GATEWAY_SECRET}x`]) {
      const refused = await handleLiveArtifactAccessCheck(
        gatewayRequest(
          LIVE_ARTIFACT_ACCESS_CHECK_PATH,
          { checks: [{ artifactId: a, viewerSessionId: sid }] },
          secret,
        ),
      );
      expect(refused.status).toBe(401);
    }
  });

  it('answers no within one check after every access change, and revokes at once on unshare and takedown', async () => {
    const setup = async () => {
      const id = ok(await create(ALICE, TEAM_AUDIENCE)).artifact.id;
      await presence(id);
      return { id, sid: await open(BOB, id) };
    };
    let { id, sid } = await setup();
    ok(
      await call(ALICE, 'core.sharedArtifact.updateAudience', {
        artifactId: id,
        audience: PRIVATE,
        includeLive: true,
      }),
    );
    expect(await check(id, sid)).toEqual({
      allowed: false,
      reason: 'noAccess',
    });
    ok(await call(ALICE, 'core.sharedArtifact.unshare', { artifactId: id }));
    ({ id, sid } = await setup());
    fakeStore.t.organizationTeamUser = fakeStore.t.organizationTeamUser.filter(
      (m) => m.userId !== BOB,
    );
    expect(await check(id, sid)).toEqual({
      allowed: false,
      reason: 'noAccess',
    });
    fakeStore.t.organizationTeamUser.push({
      organizationTeamId: TEAM,
      userId: BOB,
    });
    ok(await call(ALICE, 'core.sharedArtifact.unshare', { artifactId: id }));
    ({ id, sid } = await setup());
    fakeStore.t.organizationTeamUser = fakeStore.t.organizationTeamUser.filter(
      (m) => m.userId !== ALICE,
    );
    expect(await check(id, sid)).toEqual({ allowed: false, reason: 'gone' });
    expect(await presence(id)).toBe(false);
    fakeStore.t.organizationTeamUser.push({
      organizationTeamId: TEAM,
      userId: ALICE,
    });
    ok(await call(ALICE, 'core.sharedArtifact.unshare', { artifactId: id }));
    ({ id, sid } = await setup());
    setStatus(ALICE, 'INACTIVE');
    expect(await check(id, sid)).toEqual({ allowed: false, reason: 'gone' });
    expect(await presence(id)).toBe(false);
    setStatus(ALICE, 'ACTIVE');
    ok(await call(ALICE, 'core.sharedArtifact.unshare', { artifactId: id }));
    ({ id, sid } = await setup());
    process.env.CANOPY_LIVE_ARTIFACTS_DISABLED = 'true';
    expect(await check(id, sid)).toEqual({
      allowed: false,
      reason: 'disabled',
    });
    expect(await presence(id)).toBe(false);
    expect(refusal(await viewerCode(BOB, id))).toEqual({
      kind: 'failed_precondition',
      code: code('live.disabled'),
    });
    delete process.env.CANOPY_LIVE_ARTIFACTS_DISABLED;
    expect(await check(id, sid)).toEqual({ allowed: true });

    revokes.length = 0;
    ok(
      await call(DAVE, 'core.sharedArtifact.takedown', {
        artifactId: id,
        action: { type: 'take_down', reason: 'spam' },
        includeLive: true,
      }),
    );
    ok(await call(ALICE, 'core.sharedArtifact.unshare', { artifactId: id }));
    expect(revokes).toEqual([
      {
        url: `${GATEWAY_ORIGIN}${LIVE_ARTIFACT_GATEWAY_REVOKE_PATH}`,
        authorization: `Bearer ${GATEWAY_SECRET}`,
        body: expect.objectContaining({
          artifactIds: [id],
          reason: 'takenDown',
        }),
      },
      {
        url: `${GATEWAY_ORIGIN}${LIVE_ARTIFACT_GATEWAY_REVOKE_PATH}`,
        authorization: `Bearer ${GATEWAY_SECRET}`,
        body: expect.objectContaining({
          artifactIds: [id],
          reason: 'unshared',
        }),
      },
    ]);
    const page = await publish(ALICE, TEAM_AUDIENCE);
    ok(
      await call(ALICE, 'core.sharedArtifact.unshare', { artifactId: page.id }),
    );
    expect(revokes).toHaveLength(2);

    fetchSpy.mockRejectedValue(new Error('connect ECONNREFUSED'));
    ({ id, sid } = await setup());
    expect(
      ok(await call(ALICE, 'core.sharedArtifact.unshare', { artifactId: id }))
        .unshared,
    ).toBe(true);
    expect(await check(id, sid)).toEqual({ allowed: false, reason: 'gone' });
  });

  it('keeps presence to the latest connection and reads a stale report as offline', async () => {
    const id = ok(await create(ALICE, TEAM_AUDIENCE)).artifact.id;
    const second = '9a000000-0000-4000-8000-000000000002';
    const t0 = new Date(Date.now() - 10_000);
    await presence(id, 'connected', CONNECTION, t0);
    await presence(id, 'connected', second, new Date(t0.getTime() + 5000));
    await presence(id, 'connected', CONNECTION, new Date(t0.getTime() + 1000));
    await presence(id, 'disconnected', CONNECTION, new Date());
    const read = async () =>
      ok(
        await call(BOB, 'core.sharedArtifact.get', {
          artifactId: id,
          includeLive: true,
        }),
      ).artifact.live;
    expect((await read()).connected).toBe(true);
    const source = fakeStore.t.sharedArtifactLiveSource[0];
    expect(source.connectionId).toBe(second);
    source.presenceSeenAt = new Date(
      Date.now() - LIVE_ARTIFACT_PRESENCE_STALE_MS - 1000,
    );
    expect((await read()).connected).toBe(false);
    expect(refusal(await viewerCode(BOB, id))).toEqual({
      kind: 'failed_precondition',
      code: code('live.notConnected'),
    });
    const disconnectedAt = new Date();
    await presence(id, 'disconnected', second, disconnectedAt);
    await presence(
      id,
      'connected',
      second,
      new Date(disconnectedAt.getTime() - 1000),
    );
    const live = await read();
    expect([live.connected, source.connectionId]).toEqual([false, null]);
    expect(live.lastConnectedAt).not.toBeNull();
    fakeStore.t.sharedArtifactLiveSource = [];
    expect(await read()).toEqual({
      connected: false,
      lastConnectedAt: null,
      publicLinkOffForInactivityAt: null,
      servedByCaller: false,
    });
    expect(refusal(await viewerCode(BOB, id))).toEqual({
      kind: 'failed_precondition',
      code: code('live.notConnected'),
    });
    expect(await presence(id)).toBe(false);
  });

  it('turns off only public links on live artifacts offline for 30 days, and the owner turns one back on', async () => {
    setOrgPublic(true);
    const old = new Date(
      Date.now() - LIVE_ARTIFACT_PUBLIC_LINK_INACTIVITY_MS - 60_000,
    );
    const recent = new Date(
      Date.now() - LIVE_ARTIFACT_PUBLIC_LINK_INACTIVITY_MS + 3_600_000,
    );
    const make = async (port: number, publicLink: boolean) =>
      ok(
        await create(ALICE, ORG_AUDIENCE, {
          source: source(port),
          public: publicLink,
        }),
      ).artifact.id;
    const offline = await make(5001, true);
    const neverConnected = await make(5002, true);
    const recentlyOnline = await make(5003, true);
    const privateLink = await make(5004, false);
    const staticPage = await publish(ALICE, ORG_AUDIENCE);
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: staticPage.id,
        public: true,
      }),
    );
    const sourceOf = (id: string) => {
      const row = fakeStore.t.sharedArtifactLiveSource.find(
        (s) => s.artifactId === artifactRow(id).id,
      );
      if (!row) throw new Error('no source');
      return row;
    };
    sourceOf(offline).lastConnectedAt = old;
    sourceOf(neverConnected).createdAt = old;
    sourceOf(recentlyOnline).lastConnectedAt = recent;
    sourceOf(privateLink).lastConnectedAt = old;
    for (const id of [offline, neverConnected, recentlyOnline])
      artifactRow(id).publishedAt = old;
    fakeStore.t.shareEvent.length = 0;

    const result = await runSharedArtifactGc();
    expect(result.live.publicLinksTurnedOff).toBe(2);
    for (const id of [offline, neverConnected]) {
      expect(artifactRow(id).isPublic).toBe(false);
      expect(sourceOf(id).publicLinkOffForInactivityAt).toBeInstanceOf(Date);
    }
    expect(artifactRow(recentlyOnline).isPublic).toBe(true);
    expect(artifactRow(staticPage.id).isPublic).toBe(true);
    expect(
      fakeStore.t.shareEvent.map((e) => [
        e.entityExternalId,
        e.eventType,
        e.audience,
        e.actorUserId,
      ]),
    ).toEqual(
      expect.arrayContaining([
        [offline, 'REVOKED', 'PUBLIC', null],
        [neverConnected, 'REVOKED', 'PUBLIC', null],
      ]),
    );
    expect(fakeStore.t.shareEvent).toHaveLength(2);
    const forCarol = ok(
      await call(CAROL, 'core.sharedArtifact.get', {
        artifactId: offline,
        includeLive: true,
      }),
    ).artifact;
    expect(forCarol.shareScope).toBe('organization');
    expect(forCarol.public.enabled).toBe(false);
    expect(forCarol.live.publicLinkOffForInactivityAt).not.toBeNull();
    expect((await runSharedArtifactGc()).live.publicLinksTurnedOff).toBe(0);
    const back = ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: offline,
        public: true,
        includeLive: true,
      }),
    ).artifact;
    expect([
      back.public.enabled,
      back.live.publicLinkOffForInactivityAt,
    ]).toEqual([true, null]);
    expect((await runSharedArtifactGc()).live.publicLinksTurnedOff).toBe(0);
    expect(artifactRow(offline).isPublic).toBe(true);
  });

  it('ends idle viewer sessions and deletes ended ones after a week', async () => {
    const id = ok(await create(ALICE, TEAM_AUDIENCE)).artifact.id;
    await presence(id);
    const idle = await open(BOB, id);
    const fresh = await open(BOB, id);
    const rowOf = (sid: string) => {
      const row = fakeStore.t.sharedArtifactLiveViewerSession.find(
        (s) => s.externalId === sid,
      );
      if (!row) throw new Error('no session');
      return row;
    };
    rowOf(idle).lastCheckedAt = new Date(Date.now() - 25 * 3_600_000);
    const result = await runSharedArtifactGc();
    expect(result.live.viewerSessionsEnded).toBe(1);
    expect(await check(id, idle)).toEqual({ allowed: false, reason: 'ended' });
    expect(await check(id, fresh)).toEqual({ allowed: true });
    rowOf(idle).endedAt = new Date(Date.now() - 8 * 24 * 3_600_000);
    expect((await runSharedArtifactGc()).live.viewerSessionsDeleted).toBe(1);
  });

  it('keeps static behavior, refuses content operations on a live artifact, and reads it on the share page without content', async () => {
    setOrgPublic(true);
    const id = ok(await create(ALICE, ORG_AUDIENCE, { public: true })).artifact
      .id;
    await presence(id);
    for (const handler of [
      handleSharedArtifactContent,
      handleSharedArtifactPoster,
    ]) {
      const response = await handler(
        new Request(`https://example.com${sharedArtifactContentPath(id)}`, {
          headers: { authorization: 'Bearer key-2' },
        }),
        id,
      );
      expect(response.status).toBe(404);
      expect(response.headers.get('content-type')).toBe(
        'application/octet-stream',
      );
      expect(JSON.parse(await response.text())).toEqual({
        error: { code: code('live.noContent') },
      });
    }
    expect(
      refusal(await stage(ALICE, HTML, { type: 'revision', artifactId: id })),
    ).toEqual({ kind: 'failed_precondition', code: code('live.noContent') });
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.grant.create', {
          artifactId: id,
          automation: { id: 'a1', label: 'Nightly' },
        }),
      ),
    ).toEqual({ kind: 'failed_precondition', code: code('live.noContent') });
    expect(
      refusal(
        await call(ALICE, 'core.sharedArtifact.republish', {
          artifactId: id,
          grantId: '9c000000-0000-4000-8000-000000000001',
          uploadId: '9c000000-0000-4000-8000-000000000002',
          automationId: 'a1',
        }),
      ),
    ).toEqual({ kind: 'failed_precondition', code: code('live.noContent') });
    for (const [method, params] of [
      ['core.sharedArtifact.setPublic', { public: false }],
      ['core.sharedArtifact.updateAudience', { audience: PRIVATE }],
      [
        'core.sharedArtifact.takedown',
        { action: { type: 'take_down', reason: 'spam' } },
      ],
    ] as const) {
      expect(
        refusal(
          await call(
            method === 'core.sharedArtifact.takedown' ? DAVE : ALICE,
            method,
            {
              artifactId: id,
              ...params,
            },
          ),
        ),
      ).toEqual({ kind: 'not_found' });
    }
    expect(artifactRow(id)).toMatchObject({
      isPublic: true,
      takenDownAt: null,
    });
    const page = await publish(ALICE, ORG_AUDIENCE);
    expect(
      ok(
        await call(CAROL, 'core.sharedArtifact.list', { view: 'sharedWithMe' }),
      ).artifacts.map((a: { id: string }) => a.id),
    ).toEqual([page.id]);
    expect(
      (await content(page.id, { authorization: 'Bearer key-3' })).status,
    ).toBe(200);

    expect(await readSharedArtifactForPage(null, id)).toBeNull();
    const onPage = await readAnySharedArtifactForPage(null, id);
    expect(onPage).toMatchObject({
      kind: 'live',
      live: { servedByCaller: false },
    });
    expect(onPage?.kind === 'live' && onPage.live.source).toBeFalsy();
    const brand = resolveBrandById('canopy');
    if (onPage === null || brand === null) throw new Error('no page read');
    const named = buildSharedArtifactPageMetadata({
      brand,
      origin: new URL('https://example.com'),
      artifact: onPage,
    });
    expect(named.openGraph?.title).toMatch(/^Dashboard/);
    expect(named.openGraph?.description).toMatch(/^Live app shared on /);
    expect(named.robots).toMatchObject({ index: false, follow: false });
    ok(
      await call(ALICE, 'core.sharedArtifact.setPublic', {
        artifactId: id,
        public: false,
        includeLive: true,
      }),
    );
    expect(await readAnySharedArtifactForPage(null, id)).toBeNull();
    const forMember = await readAnySharedArtifactForPage(
      await resolveSharedArtifactReadViewer(accountUser(CAROL)),
      id,
    );
    if (forMember === null) throw new Error('no member read');
    const generic = buildSharedArtifactPageMetadata({
      brand,
      origin: new URL('https://example.com'),
      artifact: forMember,
    });
    expect(generic.openGraph?.title).not.toMatch(/Dashboard/);
    expect(LIVE_ARTIFACT_HANDOFF_REFERRER_POLICY).toBe('strict-origin');
    const policy = buildContentSecurityPolicy({
      nonce: 'n',
      isDev: false,
      mode: 'enforce',
      liveArtifactFormAction: liveArtifactHandoffFormAction(SHARE_DOMAIN),
      contribution: {
        scriptSources: [],
        styleSources: [],
        fontSources: [],
        connectSources: [],
        connectSourcesTrailing: [],
        frameSources: [],
        formActionSources: [],
      },
    });
    expect(policy).toContain(`form-action 'self' https://*.${SHARE_DOMAIN};`);
  });

  class RouteRefusal extends Error {
    public constructor(public readonly payload: CanopyErrorPayload) {
      super('refused');
    }
  }

  function isMethod(name: string): name is Method {
    return name in ALL;
  }

  const routeFetch: typeof fetch = async (input, init) =>
    handleLiveArtifactViewerCode(
      new Request(`https://example.com${String(input)}`, {
        method: init?.method ?? 'POST',
        body: init?.body ?? null,
        headers: {
          'content-type': 'application/json',
          'sec-fetch-site': 'same-origin',
          'x-test-ip': '203.0.113.9',
        },
      }),
    );

  function webClient(viewer: number | null): SharedArtifactsClient {
    const operation = async (
      name: string,
      params: unknown,
    ): Promise<unknown> => {
      if (viewer === null || !isMethod(name) || typeof params !== 'object')
        throw new RouteRefusal({
          kind: 'unauthenticated',
          message: 'Signed out.',
          retry: { kind: 'never' },
        });
      const outcome = await call(viewer, name, { ...params }, 'browser');
      if (!outcome.ok) throw new RouteRefusal(outcome.error);
      return outcome.result;
    };
    return createWebSharedArtifactsClient({
      query: operation,
      instruct: operation,
      ...(viewer === null
        ? {
            viewerCodeSignedOut: (body: unknown) =>
              postSignedOutLiveArtifactViewerCode(body, routeFetch),
          }
        : {}),
      fetchContent: () =>
        Promise.reject(new SharedArtifactsClientError({ kind: 'not_found' })),
    });
  }

  function liveOf(client: SharedArtifactsClient) {
    if (client.live === undefined) throw new Error('no live client');
    return client.live;
  }

  function pageHost(
    client: SharedArtifactsClient,
    signedIn: boolean,
  ): SharedArtifactsHost {
    return {
      client,
      capabilities: { view: true, create: false },
      viewer: { signedIn, organizationIds: [] },
      frame: { network: 'web', openLink: () => undefined },
      resolvePdfAssets: resolveWebPdfPreviewAssets,
      absoluteUrl: (path) => `https://example.com${path}`,
      copyText: async () => true,
      signInHref: (path) => `/login?callbackURL=${encodeURIComponent(path)}`,
      openArtifact: () => undefined,
    };
  }

  function renderPage(
    client: SharedArtifactsClient,
    artifactId: string,
    initialLive: unknown,
    signedIn = true,
  ): string {
    const viewer = createElement(SharedArtifactViewer, {
      artifactId,
      initialLive: LiveArtifactSchema.parse(initialLive),
    });
    const props = { host: pageHost(client, signedIn), children: viewer };
    return renderToStaticMarkup(
      createElement(SharedArtifactsHostProvider, props),
    );
  }

  it("reads, lists and opens a live artifact only through the live calls, for the app's own host (CAN-10940)", async () => {
    const id = ok(await create(ALICE, TEAM_AUDIENCE)).artifact.id;
    const bob = webClient(BOB);
    const live = liveOf(bob);
    await expect(bob.get(id)).rejects.toMatchObject({ kind: 'not_found' });
    expect(
      (await bob.list({ view: 'sharedWithMe' })).artifacts.map((a) => a.id),
    ).not.toContain(id);
    expect(await live.get(id)).toMatchObject({
      kind: 'live',
      live: { connected: false },
    });
    expect(
      (await live.list({ view: 'sharedWithMe' })).artifacts.find(
        (artifact) => artifact.id === id,
      ),
    ).toMatchObject({ kind: 'live', live: { connected: false } });
    const viewerCode = live.viewerCode;
    if (viewerCode === undefined) throw new Error('no viewer code');
    await expect(viewerCode(id)).rejects.toMatchObject({
      live: 'notConnected',
    });
    expect(await presence(id)).toBe(true);
    expect(await live.get(id)).toMatchObject({ live: { connected: true } });
    const handoff = await viewerCode(id);
    expect(liveArtifactHandoffAction(id, handoff)).toBe(
      `https://${id}.${SHARE_DOMAIN}${LIVE_ARTIFACT_HANDOFF_PATH}`,
    );
    expect(
      liveArtifactHandoffAction(id, { origin: `http://${id}.${SHARE_DOMAIN}` }),
    ).toBeNull();
    expect(
      liveArtifactHandoffAction(
        '99999999-9999-4999-8999-999999999999',
        handoff,
      ),
    ).toBeNull();
    expect(await check(id, await sessionOf(handoff.code), true)).toEqual({
      allowed: true,
    });
    await expect(liveOf(webClient(EVE)).get(id)).rejects.toMatchObject({
      kind: 'not_found',
    });
  });

  it("moves a live artifact's access through the live calls, link off first, and hands a signed-out viewer of a public link a code (CAN-10940)", async () => {
    setOrgPublic(true);
    const id = ok(await create(ALICE, TEAM_AUDIENCE)).artifact.id;
    expect(await presence(id)).toBe(true);
    const live = liveOf(webClient(ALICE));
    expect(
      await live.setPublic({
        artifactId: id,
        public: true,
        idempotencyKey: 'p1',
      }),
    ).toMatchObject({ kind: 'live', public: { enabled: true } });
    const signedOut = liveOf(webClient(null)).viewerCode;
    if (signedOut === undefined) throw new Error('no viewer code');
    const handoff = await signedOut(id);
    expect(await check(id, await sessionOf(handoff.code), true)).toEqual({
      allowed: true,
    });
    const moved = await live.updateAudience({
      artifactId: id,
      audience: ORG_AUDIENCE,
      idempotencyKey: 'a1',
    });
    expect(moved).toMatchObject({ kind: 'live', shareScope: 'organization' });
    const off = await live.setPublic({
      artifactId: id,
      public: false,
      idempotencyKey: 'p2',
    });
    expect(off.public.enabled).toBe(false);
    await expect(signedOut(id)).rejects.toMatchObject({ kind: 'not_found' });
    expect(
      await liveOf(webClient(DAVE)).takedown({
        artifactId: id,
        action: { type: 'take_down', reason: 'spam' },
        idempotencyKey: 't1',
      }),
    ).toMatchObject({ kind: 'live', takedown: { reason: 'spam' } });
  });

  it('renames a live artifact through the web client, keeps the name when its app is shared again, and refuses others and a taken-down one (CAN-11170)', async () => {
    const id = ok(await create(ALICE, TEAM_AUDIENCE)).artifact.id;
    const alice = webClient(ALICE);
    const before = await liveOf(alice).get(id);
    expect(
      await alice.rename({
        artifactId: id,
        title: 'Staging dashboard',
        idempotencyKey: 'r1',
      }),
    ).toEqual({ ...before, title: 'Staging dashboard' });
    expect(ok(await create(ALICE, TEAM_AUDIENCE))).toMatchObject({
      created: false,
      artifact: { id, title: 'Staging dashboard' },
    });
    await expect(
      webClient(BOB).rename({
        artifactId: id,
        title: 'Mine now',
        idempotencyKey: 'r2',
      }),
    ).rejects.toMatchObject({ kind: 'not_found' });
    await liveOf(webClient(DAVE)).takedown({
      artifactId: id,
      action: { type: 'take_down', reason: 'spam' },
      idempotencyKey: 't3',
    });
    await expect(
      alice.rename({
        artifactId: id,
        title: 'Back again',
        idempotencyKey: 'r3',
      }),
    ).rejects.toMatchObject({ code: code('takenDown') });
    expect(artifactRow(id).title).toBe('Staging dashboard');
  });

  it("shows a live artifact's page without handing off on a plain load, offline with Try again, and taken down as a static one (CAN-10940)", async () => {
    const id = ok(await create(ALICE, TEAM_AUDIENCE)).artifact.id;
    const bob = webClient(BOB);
    const offline = renderPage(bob, id, await liveOf(bob).get(id));
    expect(offline).toContain('data-testid="live-artifact-offline"');
    expect(offline).toContain('data-testid="live-artifact-offline-retry"');
    expect(offline).toContain('data-testid="shared-artifact-more"');
    expect(offline).toContain(LIVE_ARTIFACT_COPY.offlineTitle);
    expect(await presence(id)).toBe(true);
    const online = renderPage(bob, id, await liveOf(bob).get(id));
    expect(online).toContain('data-live-connected="true"');
    expect(online).toContain('data-testid="live-artifact-waiting"');
    expect(online).toContain('role="status"');
    expect(online).toContain(LIVE_ARTIFACT_COPY.openingLabel);
    expect(online).not.toContain('data-testid="shared-artifact-more"');
    expect(online).not.toContain('shared-artifact-loading');
    expect(online).not.toContain('live-artifact-handoff');
    expect(online).not.toContain('name="code"');
    expect(online).not.toContain(SHARE_DOMAIN);
    const takenDown = await liveOf(webClient(DAVE)).takedown({
      artifactId: id,
      action: { type: 'take_down', reason: 'spam' },
      idempotencyKey: 't2',
    });
    expect(renderPage(bob, id, takenDown)).toContain(
      'data-testid="shared-artifact-taken-down"',
    );
  });

  it('shares a live artifact in the standard share panel, with whether the app is online and why its public link turned off (CAN-10940)', async () => {
    const id = ok(await create(ALICE, TEAM_AUDIENCE)).artifact.id;
    const alice = webClient(ALICE);
    const panel = (artifact: unknown): string =>
      renderToStaticMarkup(
        createElement(SharedArtifactShareDialog, {
          subject: { artifact: AnySharedArtifactSchema.parse(artifact) },
          client: alice,
          share: {
            loadAccount: async () => null,
            listTeams: async () => [],
            listOrganizations: async () => [],
            notify: () => undefined,
          },
          absoluteUrl: (path: string) => `https://example.com${path}`,
          copyText: async () => true,
          onArtifact: () => undefined,
          onReload: () => undefined,
          onUnshared: () => undefined,
          onClose: () => undefined,
        }),
      );
    const offline = panel(await liveOf(alice).get(id));
    expect(offline).toContain('data-testid="share-artifact-panel"');
    expect(offline).toContain('data-testid="share-artifact-live-status"');
    expect(offline).toContain(LIVE_ARTIFACT_COPY.panelOffline);
    expect(offline).not.toContain('share-artifact-live-public-link-off');
    expect(await presence(id)).toBe(true);
    expect(panel(await liveOf(alice).get(id))).toContain(
      LIVE_ARTIFACT_COPY.panelOnline,
    );
    const turnedOff = AnySharedArtifactSchema.parse(
      await liveOf(alice).get(id),
    );
    if (turnedOff.kind !== 'live') throw new Error('not live');
    expect(
      panel({
        ...turnedOff,
        live: {
          ...turnedOff.live,
          publicLinkOffForInactivityAt: new Date().toISOString(),
        },
      }),
    ).toContain(LIVE_ARTIFACT_COPY.publicLinkOffForInactivity);
    const staticId = (await publish(ALICE, TEAM_AUDIENCE)).id;
    const staticPanel = renderToStaticMarkup(
      createElement(SharedArtifactShareDialog, {
        subject: {
          artifact: ok(
            await call(
              ALICE,
              'core.sharedArtifact.get',
              { artifactId: staticId },
              'browser',
            ),
          ).artifact,
        },
        client: alice,
        share: {
          loadAccount: async () => null,
          listTeams: async () => [],
          listOrganizations: async () => [],
          notify: () => undefined,
        },
        absoluteUrl: (path: string) => `https://example.com${path}`,
        copyText: async () => true,
        onArtifact: () => undefined,
        onReload: () => undefined,
        onUnshared: () => undefined,
        onClose: () => undefined,
      }),
    );
    expect(staticPanel).toContain('data-testid="share-artifact-panel"');
    expect(staticPanel).not.toContain('share-artifact-live-status');
  });

  it('narrows a live artifact to just me through the live calls, link off first, so only its signed-in owner opens it (CAN-10985)', async () => {
    setOrgPublic(true);
    const id = ok(await create(ALICE, TEAM_AUDIENCE)).artifact.id;
    expect(await presence(id)).toBe(true);
    const alice = webClient(ALICE);
    const live = liveOf(alice);
    const shared = await live.setPublic({
      artifactId: id,
      public: true,
      idempotencyKey: 'jm-p1',
    });
    if (shared.kind !== 'live') throw new Error('not live');
    expect(sharedArtifactAccess(shared)).toEqual({ kind: 'public' });
    const justMeReason = (userId?: string): string | undefined =>
      sharedArtifactShareUnavailable({
        artifact: shared,
        viewer: {
          signedIn: true,
          organizationIds: [],
          ...(userId === undefined ? {} : { userId }),
        },
        personalWorkInOrganization: false,
      }).private;
    const creator = shared.createdBy.userId;
    if (creator === null) throw new Error('no creator');
    expect(justMeReason(creator)).toBeUndefined();
    expect(justMeReason('00000000-0000-4000-8000-000000000000')).toBe(
      SHARED_ARTIFACT_PANEL_COPY.justMeCreatorOnly,
    );
    expect(justMeReason()).toBe(SHARED_ARTIFACT_PANEL_COPY.justMeUnknownViewer);
    const narrowed = await applyLiveArtifactAccess({
      client: alice,
      artifact: shared,
      next: { kind: 'private' },
      keys: new SharedArtifactAccessKeys(),
    });
    expect(narrowed).toMatchObject({
      kind: 'live',
      shareScope: 'private',
      public: { enabled: false },
    });
    expect(sharedArtifactAccess(narrowed)).toEqual({ kind: 'private' });
    const viewerCode = live.viewerCode;
    if (viewerCode === undefined) throw new Error('no viewer code');
    const handoff = await viewerCode(id);
    expect(await check(id, await sessionOf(handoff.code), true)).toEqual({
      allowed: true,
    });
    await expect(liveOf(webClient(BOB)).get(id)).rejects.toMatchObject({
      kind: 'not_found',
    });
    const signedOut = liveOf(webClient(null)).viewerCode;
    if (signedOut === undefined) throw new Error('no viewer code');
    await expect(signedOut(id)).rejects.toMatchObject({ kind: 'not_found' });
    const staticId = (await publish(ALICE, PRIVATE)).id;
    const staticArtifact = ok(
      await call(
        ALICE,
        'core.sharedArtifact.get',
        { artifactId: staticId },
        'browser',
      ),
    ).artifact;
    expect(sharedArtifactAccess(staticArtifact)).toEqual({ kind: 'none' });
    const rows = (offered: readonly ('private' | 'public')[]) =>
      buildShareAccessOptions({
        offered,
        teams: [],
        organizations: [],
        current: { kind: 'none' },
      }).map((row) => row.label);
    expect(rows(['private', 'public'])).toEqual([
      SHARE_PANEL_COPY.justMe,
      SHARE_PANEL_COPY.anyoneWithLink,
    ]);
    expect(rows(['public'])).toEqual([SHARE_PANEL_COPY.anyoneWithLink]);
  });

  it("polishes the live share panel: You as owner, no repeated audience row, Stop sharing in the footer, and the connector's status with its reason (CAN-10985)", async () => {
    const id = ok(await create(ALICE, PRIVATE)).artifact.id;
    const alice = webClient(ALICE);
    const artifact = AnySharedArtifactSchema.parse(await liveOf(alice).get(id));
    if (artifact.kind !== 'live') throw new Error('not live');
    const panel = (
      liveStatus?: Parameters<
        typeof SharedArtifactShareDialog
      >[0]['liveStatus'],
    ): string =>
      renderToStaticMarkup(
        createElement(SharedArtifactShareDialog, {
          subject: { artifact },
          client: alice,
          share: {
            loadAccount: async () => null,
            listTeams: async () => [],
            listOrganizations: async () => [],
            notify: () => undefined,
          },
          absoluteUrl: (path: string) => `https://example.com${path}`,
          copyText: async () => true,
          onArtifact: () => undefined,
          onReload: () => undefined,
          onUnshared: () => undefined,
          onClose: () => undefined,
          viewer: {
            signedIn: true,
            organizationIds: [],
            ...(artifact.createdBy.userId === null
              ? {}
              : { userId: artifact.createdBy.userId }),
          },
          ...(liveStatus === undefined ? {} : { liveStatus }),
        }),
      );
    const html = panel();
    expect(html).toContain('data-access="private"');
    expect(html).toContain(SHARE_PANEL_COPY.privateStatus);
    expect(html).toContain('data-testid="share-artifact-owner"');
    expect(html).toContain('(you)');
    expect(html).not.toContain('data-testid="share-artifact-audience"');
    expect(html).toContain('data-testid="share-artifact-stop-sharing"');
    expect(html).not.toContain('data-testid="share-artifact-settings"');
    const connecting = panel({
      connected: false,
      port: 5173,
      offlineReason: null,
      lastConnectedAt: null,
    });
    expect(connecting).toContain('data-live-state="connecting"');
    expect(connecting).toContain(LIVE_ARTIFACT_COPY.panelConnecting);
    const online = panel({
      connected: true,
      port: 5173,
      offlineReason: null,
      lastConnectedAt: new Date().toISOString(),
    });
    expect(online).toContain('data-live-connected="true"');
    expect(online).toContain(LIVE_ARTIFACT_COPY.panelOnline);
    const stopped = panel({
      connected: false,
      port: 5173,
      offlineReason: 'notListening',
      lastConnectedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    });
    expect(stopped).toContain('data-live-state="offline"');
    expect(stopped).toContain('data-offline-reason="notListening"');
    expect(stopped).toContain(LIVE_ARTIFACT_COPY.panelOfflineTitle);
    expect(stopped).toContain(
      LIVE_ARTIFACT_OFFLINE_REASON_COPY.notListening(5173),
    );
    expect(stopped).toContain('Last online');
  });

  it("offers a live artifact's audiences in the organization selected in the sidebar, from any workspace, and none in Personal (CAN-10985)", () => {
    const acme = '1a2b3c4d-5e6f-4a70-8b81-9c0d1e2f3a4b';
    const globex = '6b7c8d9e-0f1a-4b2c-8d3e-4f5a6b7c8d9e';
    const personalOrganizationId = '7c8d9e0f-1a2b-4c3d-9e4f-5a6b7c8d9e0f';
    const loaded = {
      account: {
        connected: true,
        capabilities: ['teams-v1', 'organizations-v1'],
        hasTeam: true,
        hasOrganization: true,
        personalOrganizationId,
      },
      teams: [
        { id: 'team-acme', name: 'Acme support', organizationId: acme },
        { id: 'team-globex', name: 'Globex ops', organizationId: globex },
      ],
      organizations: [
        { id: acme, name: 'Acme' },
        { id: globex, name: 'Globex' },
        { id: personalOrganizationId, name: 'Personal' },
      ],
      personal: false,
    };
    const offered = (context: WorkspaceContext | undefined) => {
      const share = liveArtifactShareContext({
        context,
        personalOrganizationId,
      });
      const state = shareAccessOptionsFor({
        loaded: {
          ...loaded,
          personal: share.context?.kind === 'personal',
        },
        offered: LIVE_ARTIFACT_SHARE_ACCESS,
        current: { kind: 'none' },
        ...(share.context === undefined ? {} : { context: share.context }),
      });
      if (state.status !== 'ready') throw new Error(state.status);
      return {
        publicLinkOrganizationId: share.publicLinkOrganizationId,
        rows: state.options.map((row) =>
          row.access.kind === 'team' || row.access.kind === 'organization'
            ? `${row.access.kind}:${row.access.target.id}`
            : row.access.kind,
        ),
      };
    };
    expect(offered({ kind: 'organization', organizationId: acme })).toEqual({
      publicLinkOrganizationId: acme,
      rows: ['private', 'team:team-acme', `organization:${acme}`, 'public'],
    });
    expect(offered({ kind: 'organization', organizationId: globex })).toEqual({
      publicLinkOrganizationId: globex,
      rows: ['private', 'team:team-globex', `organization:${globex}`, 'public'],
    });
    for (const personal of [
      { kind: 'personal' } as const,
      { kind: 'organization', organizationId: personalOrganizationId } as const,
    ])
      expect(offered(personal)).toEqual({
        publicLinkOrganizationId: null,
        rows: ['private', 'public'],
      });
  });

  it("offers the in-app browser's live artifact Share for a localhost page on any port, and no other page (CAN-10940)", () => {
    expect(liveArtifactPagePort('http://localhost:5173/app')).toBe(5173);
    expect(liveArtifactPagePort('http://127.0.0.1:3000')).toBe(3000);
    expect(liveArtifactPagePort('http://[::1]:8080/')).toBe(8080);
    expect(liveArtifactPagePort('http://app.localhost:4000')).toBe(4000);
    expect(liveArtifactPagePort('http://localhost/')).toBe(80);
    expect(liveArtifactPagePort('https://example.com:5173')).toBeNull();
    expect(liveArtifactPagePort('file:///tmp/index.html')).toBeNull();
    expect(liveArtifactPagePort('http://10.0.0.2:5173')).toBeNull();
  });
  it('lists a live artifact for a phone without its port or device, and has no content for it (CAN-11169)', async () => {
    allowOnPhones(ALICE, BOB, EVE);
    const id = ok(await create(ALICE, TEAM_AUDIENCE)).artifact.id;
    await presence(id);
    for (const [user, view] of [
      [ALICE, 'mine'],
      [BOB, 'sharedWithMe'],
    ] as const) {
      const listed = (await phone(user, 'list', `view=${view}`)).json();
      const read = (await phone(user, 'artifact', id)).json();
      expect(listed.artifacts).toHaveLength(1);
      for (const seen of [listed.artifacts[0], read]) {
        const artifact = LiveArtifactSchema.parse(seen);
        expect(artifact.id).toBe(id);
        expect(artifact.live.connected).toBe(true);
        expect(artifact.live.source).toBeUndefined();
      }
    }
    for (const route of ['content', 'poster'] as const) {
      const refused = await phone(BOB, route, id);
      expect([refused.status, refused.json()]).toEqual([
        404,
        { error: { code: code('live.noContent') } },
      ]);
    }
    expect((await phone(EVE, 'artifact', id)).status).toBe(404);
  });

  it('opens a live app for a person it is shared with, and removing them ends their session (CAN-10986)', async () => {
    const id = ok(await create(ALICE, TEAM_AUDIENCE)).artifact.id;
    await presence(id);
    expect(refusal(await viewerCode(CAROL, id))).toEqual({ kind: 'not_found' });
    const [person] = ok(
      await call(ALICE, 'core.sharedArtifact.viewer.add', {
        artifactId: id,
        emails: ['user3@example.com'],
      }),
    ).people;
    const carolSession = await open(CAROL, id);
    expect(fakeStore.t.sharedArtifactGrant[0]?.acceptedAt).toBeInstanceOf(Date);
    const bobSession = await open(BOB, id);

    ok(
      await call(ALICE, 'core.sharedArtifact.viewer.remove', {
        artifactId: id,
        personId: person.id,
      }),
    );
    const endedFor = (userId: number) =>
      fakeStore.t.sharedArtifactLiveViewerSession
        .filter((s) => s.viewerUserId === userId)
        .map((s) => s.endedAt !== null);
    expect(endedFor(CAROL)).toEqual([true]);
    expect(endedFor(BOB)).toEqual([false]);
    expect((await check(id, carolSession)).allowed).toBe(false);
    expect(await check(id, bobSession)).toEqual({ allowed: true });
    expect(refusal(await viewerCode(CAROL, id))).toEqual({ kind: 'not_found' });
  });
});
