import { createHash } from 'node:crypto';
import {
  AnySharedArtifactSchema,
  CORE_LIVE_ARTIFACT_INSTRUCTIONS,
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
import type { WebCoreAuth } from '@/lib/web-core/connections';
import { fakeStore, uuidFor } from './fake-store';
import {
  BACKENDS,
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
const mockPhoneFlag = { users: new Set<string>(), broken: false };
const mockRenameFlag = { users: new Set<string>() };
const mockSecondFactorPending = new Set<number>();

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
    if (mockPhoneFlag.broken) throw new Error('flags are down');
    return (
      key === 'canopy-web-mobile-artifacts' &&
      context.key !== undefined &&
      mockPhoneFlag.users.has(context.key)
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
  getFreshSessionUser: async ({ headers }: Request) => {
    const session =
      /^Bearer phone-(\d+)$/.exec(headers.get('authorization') ?? '') ??
      /^session=(\d+)$/.exec(headers.get('cookie') ?? '');
    const id = Number(session?.[1]);
    const user = jest
      .requireActual<typeof import('./shared-artifacts-accounts')>(
        './shared-artifacts-accounts',
      )
      .accountUser(id);
    return (
      user && { ...user, twoFactorEnabled: mockSecondFactorPending.has(id) }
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
    const { fakeStore: store } =
      jest.requireActual<typeof import('./fake-store')>('./fake-store');
    const id = Number(match[2]);
    return {
      ok: true,
      user: {
        id,
        organizationIds: store.t.organizationUser
          .filter((m) => m.userId === id)
          .map((m) => m.organizationId),
        personalOrganizationId: null,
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
import { GET as getChatVisualFrame } from '@/app/api/v1/chat-visual-frame/route';
import { GET as getSharedArtifactFrame } from '@/app/api/v1/shared-artifact-frame/route';
import { isAllowedArtifactImage } from '@/lib/canopy-client/chat-visual-links';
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
import * as rateLimits from '@/lib/shared-artifacts/rate-limit';
import {
  revokeSharedArtifactGrantsOnOrganizationDeparture,
  revokeSharedArtifactGrantsOnTeamDeparture,
} from '@/lib/shared-artifacts/departure';
import { runSharedArtifactGc } from '@/lib/shared-artifacts/gc';
import {
  deliverSharedArtifactShared,
  shareNoticeOwnerOf,
  type SharedArtifactShareNotice,
} from '@/lib/shared-artifacts/share-notify-service';
import { SHARED_ARTIFACT_SHARED_EMAIL_FIELDS } from '@/lib/shared-artifacts/share-email';
import { SHARED_ARTIFACT_INVITE_EMAIL_FIELDS } from '@/lib/shared-artifacts/people-email';
import * as sessionPreference from '@/app/api/account/notification-preferences/artifact-share-emails/route';
import * as v1Preference from '@/app/api/v1/account/notification-preferences/artifact-share-emails/route';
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
import { GET as listOnPhone } from '@/app/api/v1/mobile-artifacts/route';
import { GET as getOnPhone } from '@/app/api/v1/mobile-artifacts/[artifactId]/route';
import { GET as contentOnPhone } from '@/app/api/v1/mobile-artifacts/[artifactId]/content/route';
import { GET as posterOnPhone } from '@/app/api/v1/mobile-artifacts/[artifactId]/poster/route';
import { GET as phoneAvailability } from '@/app/api/v1/mobile-artifacts/availability/route';
import { isSharedContainerGcDisabled } from '@/lib/shared-containers/publication-config';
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
import {
  LIVE_ARTIFACT_ACCESS_CHECK_PATH,
  LIVE_ARTIFACT_GATEWAY_REVOKE_PATH,
  LIVE_ARTIFACT_HANDOFF_PATH,
  LIVE_ARTIFACT_PRESENCE_PATH,
  LIVE_ARTIFACT_PRESENCE_STALE_MS,
  LIVE_ARTIFACT_PUBLIC_LINK_INACTIVITY_MS,
  LIVE_ARTIFACT_VIEWER_CODE_PATH,
  liveArtifactHandoffFormAction,
} from '@canopy/protocol/shared-artifacts';
import {
  LiveArtifactRevokeRequestSchema,
  verifyLiveArtifactConnectorToken,
  verifyLiveArtifactViewerCode,
} from '@canopy/protocol/live-artifacts';
import { buildContentSecurityPolicy } from '@/lib/security/content-security-policy';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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
} from '@canopy/ui-app/shared-artifacts';
import {
  SHARE_PANEL_COPY,
  shareAccessOptionsFor,
} from '@canopy/ui-app/sharing';
import { orgBotModePolicyFromConfig } from '@canopy/protocol/bots';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  createWebSharedArtifactsClient,
  fetchSharedArtifactContent,
  postSignedOutLiveArtifactViewerCode,
} from '@/lib/canopy-client/web-shared-artifacts-client';
import { deleteOrganization } from '@/lib/teams/team-service';
import * as configRoute from '@/app/api/account/organizations/[orgId]/config/route';
import { GET as listOrganizations } from '@/app/api/v1/[brandNamespace]/organizations/route';
/* eslint-enable import/first */

const [ALICE, BOB, CAROL, DAVE, EVE, PAT] = [1, 2, 3, 4, 5, 6];
const PEOPLE = [ALICE, BOB, CAROL, DAVE, EVE, PAT];
const [ORG, ALICE_PERSONAL, TEAM, OTHER_ORG] = [10, 11, 20, 30];

process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 7).toString('base64');
process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = 'v1';
const SWITCHES = [
  'CANOPY_SHARED_ARTIFACT_PUBLICATION_DISABLED',
  'CANOPY_SHARED_ARTIFACT_PUBLIC_LINKS_DISABLED',
  'CANOPY_SHARED_CONTAINER_GC_DISABLED',
];

const serialized: string[] = [];
const held: Response[] = [];
const readTimeout = 'The shared artifact body was not read in time.';

beforeEach(() => {
  selectBackend('gcs');
  fakeStore.reset();
  resetStorage();
  mockIdempotency.clear();
  mockAfter.length = 0;
  mockEmails.length = 0;
  mockRejectEmail.clear();
  mockFailAfterRun.on = false;
  mockLiveFlag.users.clear();
  mockPhoneFlag.users.clear();
  mockPhoneFlag.broken = false;
  mockSecondFactorPending.clear();
  for (const id of PEOPLE) mockRenameFlag.users.add(uuidFor('u', id));
  serialized.length = 0;
  for (const limiter of [
    ...Object.values(rateLimits).filter((v) => typeof v === 'object'),
    sharedArtifactUploadBudget,
    sharedArtifactReadBudget,
  ])
    limiter.reset();
  for (const id of PEOPLE)
    fakeStore.addUser({ id, ...(id === PAT && { role: 'ADMIN' }) });
  fakeStore.addOrganization({ id: ORG });
  fakeStore.addOrganization({ id: ALICE_PERSONAL, personalOwnerUserId: ALICE });
  fakeStore.addOrganization({ id: OTHER_ORG, allowPublic: true });
  for (const id of [ALICE, BOB, CAROL]) fakeStore.addMember(ORG, id);
  fakeStore.addMember(ORG, DAVE, 'ADMIN');
  fakeStore.addMember(ALICE_PERSONAL, ALICE, 'OWNER');
  fakeStore.addMember(OTHER_ORG, EVE);
  fakeStore.addTeam({ id: TEAM, organizationId: ORG, members: [ALICE, BOB] });
});

afterEach(async () => {
  const cancellations = await Promise.allSettled(
    held
      .splice(0)
      .map(({ body }) => (body?.locked === false ? body.cancel() : undefined)),
  );
  for (const name of SWITCHES) delete process.env[name];
  restoreBackend();
  for (const result of cancellations)
    if (result.status === 'rejected')
      expect(result.reason).toEqual(new Error(readTimeout));
  expect(storage.forbidden).toEqual([]);
  const answers = serialized.join('\n');
  expect(answers).not.toMatch(
    /"artifacts\/|"(objectKey|encryptedDataKey|encryptionKeyVersion|bytesUsed|viewerKey|poster(ObjectKey|EncryptedDataKey|Hash))"/,
  );
  for (const row of [
    ...fakeStore.t.sharedArtifactRevision,
    ...fakeStore.t.sharedArtifactUpload,
  ])
    for (const secret of [
      row.objectKey,
      row.encryptedDataKey,
      row.posterObjectKey,
      row.posterEncryptedDataKey,
    ])
      if (secret) expect(answers).not.toContain(secret);
});

const ALL = {
  ...CORE_SHARED_ARTIFACT_QUERIES,
  ...CORE_SHARED_ARTIFACT_INSTRUCTIONS,
  ...CORE_LIVE_ARTIFACT_INSTRUCTIONS,
};
type Method = keyof typeof ALL;
type NameOf<M> = M extends `core.sharedArtifact.${infer Name}` ? Name : never;
type Op = NameOf<Method>;
type Params = Record<string, unknown>;
type Client = 'desktop-key' | 'browser' | 'agent-chat';
type Outcome =
  | { ok: true; result: any } // eslint-disable-line @typescript-eslint/no-explicit-any -- each operation's own result schema parses it
  | { ok: false; error: CanopyErrorPayload };

let keys = 0;
const keyed = (params: Params, key = `k-${++keys}`): Params => ({
  ...params,
  _meta: { idempotencyKey: key },
});

async function call(
  userId: number,
  op: Op,
  params: Params = {},
  client: Client = 'desktop-key',
  key?: string,
): Promise<Outcome> {
  const method: Method = `core.sharedArtifact.${op}`;
  const definition = ALL[method];
  const user = accountUser(userId);
  if (user === null) throw new Error(`no user ${userId}`);
  const auth: Record<Client, WebCoreAuth> = {
    'desktop-key': { kind: 'desktop-key', userApiKeyId: 1 },
    browser: { kind: 'browser', sessionId: 1 },
    'agent-chat': { kind: 'agent-chat', chatId: 'chat-1' },
  };
  try {
    const result = await callWebCoreOperation(
      {
        auth: auth[client],
        brandId: 'canopy',
        principalId: `user:${user.externalId}`,
        user,
        request: new Request('https://example.com'),
      },
      method,
      definition.idempotency === 'keyed' ? keyed(params, key) : params,
      definition.result,
    );
    serialized.push(JSON.stringify(result));
    return { ok: true, result };
  } catch (error) {
    if (!(error instanceof WebCoreError)) throw error;
    serialized.push(JSON.stringify(error.payload));
    return { ok: false, error: error.payload };
  }
}

async function did(...args: Parameters<typeof call>) {
  const outcome = await call(...args);
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
  return outcome.result;
}

function refusalOf(outcome: Outcome): string {
  if (outcome.ok) return 'allowed';
  const { kind, code } = outcome.error;
  return code ? `${kind} ${code.replace('core.sharedArtifact.', '')}` : kind;
}
const denied = async (...args: Parameters<typeof call>) =>
  refusalOf(await call(...args));
const TAKEN_DOWN = 'failed_precondition takenDown';
const NO_PUBLIC = 'failed_precondition publicSharingDisabled';
const NO_GRANT = 'permission_denied grantRequired';
const OVER_QUOTA = 'resource_exhausted quotaExceeded';
const BAD_CONTENT = 'invalid_argument unsupportedContent';

type Audience =
  | { scope: 'private' }
  | { scope: 'team'; teamId: string }
  | { scope: 'organization'; organizationId: string };
const organization = (id: number): Audience => ({
  scope: 'organization',
  organizationId: uuidFor('o', id),
});
const TEAM_AUDIENCE: Audience = { scope: 'team', teamId: uuidFor('t', TEAM) };
const ORG_AUDIENCE = organization(ORG);
const PRIVATE: Audience = { scope: 'private' };

const HTML = Buffer.from('<!doctype html><p>Hello</p>');
const page = (text: string, bytes = 0) =>
  Buffer.from(`<!doctype html><p>${text.padEnd(bytes - 22, '.')}</p>`);
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const described = (bytes: Buffer, mediaType = 'image/png') => ({
  mediaType,
  byteLength: bytes.byteLength,
  sha256: sha(bytes),
});

const png = (width = 640, height = 400, fill = 0) => {
  const bytes = Buffer.alloc(97, fill);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(bytes);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
};
const POSTER = png();

const stage = (
  userId: number,
  bytes: Buffer,
  target: Params = { type: 'new' },
  extra: Params = {},
) =>
  call(userId, 'stage', {
    target,
    kind: 'html',
    ...described(bytes, 'text/html'),
    ...extra,
  });

async function stageOk(...args: Parameters<typeof stage>) {
  const outcome = await stage(...args);
  if (!outcome.ok) throw new Error(refusalOf(outcome));
  return outcome.result.upload;
}

const put = (
  staged: { id: string; uploadPath: string },
  bytes: Buffer,
  token = `key-${ALICE}`,
  length = bytes.byteLength,
) =>
  handleSharedArtifactUpload(
    new Request(`https://example.com${staged.uploadPath}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token}`,
        'content-length': String(length),
      },
      body: new Uint8Array(bytes),
    }),
    staged.id,
  );

async function upload(
  userId: number,
  bytes: Buffer,
  target?: Params,
  options: { extra?: Params; poster?: Buffer; posterType?: string } = {},
) {
  const staged = await stageOk(userId, bytes, target, options.extra);
  expect((await put(staged, bytes, `key-${userId}`)).status).toBe(204);
  if (options.poster) {
    const { posterUpload } = await did(userId, 'stagePoster', {
      uploadId: staged.id,
      poster: described(options.poster, options.posterType),
    });
    expect(
      (await put(posterUpload, options.poster, `key-${userId}`)).status,
    ).toBe(204);
  }
  return staged;
}

async function publish(
  userId: number,
  audience: Audience,
  options: Parameters<typeof upload>[3] & {
    bytes?: Buffer;
    link?: boolean;
  } = {},
) {
  const { bytes = HTML, link } = options;
  const { id } = await upload(userId, bytes, undefined, options);
  const mode = { type: 'create', title: 'Report', audience };
  return (
    await did(userId, 'commit', {
      uploadId: id,
      mode: { ...mode, ...(link && { public: true }) },
    })
  ).artifact;
}

const revisionOf = (artifactId: string, grantId?: string) => ({
  type: 'revision',
  artifactId,
  ...(grantId && { grantId }),
});
async function revise(
  artifactId: string,
  bytes: Buffer,
  options?: Parameters<typeof upload>[3],
) {
  const { id } = await upload(ALICE, bytes, revisionOf(artifactId), options);
  return (
    await did(ALICE, 'commit', { uploadId: id, mode: { type: 'revise' } })
  ).artifact;
}

const setPublic = (user: number, artifactId: string, on: boolean) =>
  call(user, 'setPublic', { artifactId, public: on });
const move = (user: number, artifactId: string, audience: Audience) =>
  call(user, 'updateAudience', { artifactId, audience });
const takeDown = (user: number, artifactId: string) =>
  call(
    user,
    'takedown',
    { artifactId, action: { type: 'take_down', reason: 'spam' } },
    'browser',
  );
const restore = (user: number, artifactId: string) =>
  call(
    user,
    'takedown',
    { artifactId, action: { type: 'restore' } },
    'browser',
  );
const automation = (id: string, label = id) => ({ automation: { id, label } });

const as = (userId: number) => ({ 'x-test-session': String(userId) });
const from = (ip: string) => ({ 'x-test-ip': ip });
const KEY_FOR_BOB = { authorization: `Bearer csk_key-${BOB}` };

async function open(
  artifactId: string,
  headers: Record<string, string> = {},
  { method = 'GET', poster = false } = {},
) {
  const [handle, path] = poster
    ? [handleSharedArtifactPoster, sharedArtifactPosterPath(artifactId)]
    : [handleSharedArtifactContent, sharedArtifactContentPath(artifactId)];
  const response = await handle(
    new Request(`https://example.com${path}`, { method, headers }),
    artifactId,
  );
  await Promise.all(mockAfter.splice(0));
  held.push(response);
  return response;
}
async function read(...args: Parameters<typeof open>) {
  const response = await open(...args);
  held.pop();
  const { status, headers } = response;
  const bytes = Buffer.from(await response.arrayBuffer());
  return { status, headers, bytes };
}
const statuses = async (
  artifactId: string,
  callers: readonly Record<string, string>[],
  options?: Parameters<typeof open>[2],
) => {
  const seen: number[] = [];
  for (const caller of callers)
    seen.push((await read(artifactId, caller, options)).status);
  return seen;
};

function rowOf(artifactId: string) {
  const row = fakeStore.t.sharedArtifact.find(
    (a) => a.externalId === artifactId,
  );
  if (!row) throw new Error('no artifact row');
  return row;
}
const uploadRow = (id: string) =>
  fakeStore.t.sharedArtifactUpload.find((u) => u.externalId === id);
const setStatus = (userId: number, status: 'ACTIVE' | 'INACTIVE') =>
  Object.assign(fakeStore.t.user.find((u) => u.id === userId) ?? {}, {
    status,
  });
const setOrgPublic = (allowed: boolean) =>
  Object.assign(
    fakeStore.t.organizationConfig.find((c) => c.organizationId === ORG) ?? {},
    { allowPublicArtifactSharing: allowed },
  );
const leaveTeam = (userId: number) => {
  fakeStore.t.organizationTeamUser = fakeStore.t.organizationTeamUser.filter(
    (m) => m.userId !== userId,
  );
};
const events = () =>
  fakeStore.t.shareEvent.map((e) => `${e.eventType}:${e.audience}`);
const idsOf = (artifacts: { id: string }[]) => artifacts.map((a) => a.id);
const list = async (user: number, view: string, extra: Params = {}) =>
  idsOf((await did(user, 'list', { view, ...extra }, 'browser')).artifacts);

const INERT = {
  'content-type': 'application/octet-stream',
  'x-content-type-options': 'nosniff',
  'content-disposition': 'attachment',
  'content-security-policy': 'sandbox',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex',
  'cross-origin-resource-policy': 'same-origin',
};
const expectInert = ({ headers }: { headers: Headers }) => {
  expect(Object.fromEntries(headers)).toMatchObject(INERT);
  expect(headers.has('access-control-allow-origin')).toBe(false);
};

async function roleOf(userId: number, artifactId: string): Promise<string> {
  const got = await call(userId, 'get', { artifactId });
  if (!got.ok) return refusalOf(got);
  const { artifact, revisions } = got.result;
  const { canTakedown, ...editing } = artifact.permissions;
  const manages = editing.canEdit;
  expect(new Set(Object.values(editing))).toEqual(new Set([manages]));
  expect(artifact.viewCounts !== undefined).toBe(manages);
  expect(revisions !== undefined).toBe(manages);
  return `${manages ? 'manages' : 'reads'}${canTakedown ? ', may take down' : ''}`;
}

const NONE = 'not_found';
const PLATFORM = 'reads, may take down';
it.each<[string, Audience, boolean, string[]]>([
  ['just me', PRIVATE, false, ['manages', NONE, NONE, NONE, NONE, PLATFORM]],
  [
    'a team',
    TEAM_AUDIENCE,
    false,
    ['manages', 'reads', NONE, 'manages, may take down', NONE, PLATFORM],
  ],
  [
    'an organization',
    ORG_AUDIENCE,
    false,
    ['manages', 'reads', 'reads', 'manages, may take down', NONE, PLATFORM],
  ],
  [
    'anyone with the link',
    PRIVATE,
    true,
    ['manages', 'reads', 'reads', 'reads', 'reads', PLATFORM],
  ],
])(
  'shared with %s, an artifact and its poster open for exactly those people',
  async (_name, audience, link, roles) => {
    const { id } = await publish(ALICE, audience, { link, poster: POSTER });
    const seen: string[] = [];
    for (const user of PEOPLE) seen.push(await roleOf(user, id));
    expect(seen).toEqual(roles);
    fakeStore.addUser({ id: 50, isAnonymous: true });
    fakeStore.addUser({ id: 51, status: 'INACTIVE' });
    const callers = [
      ...PEOPLE.map(as),
      KEY_FOR_BOB,
      {},
      { authorization: 'Bearer nope' },
      { authorization: `Bearer svc-${ALICE}` },
      as(50),
      as(51),
    ];
    const expected = [
      ...roles.map((role) => (role === NONE ? 404 : 200)),
      roles[1] === NONE ? 404 : 200,
      ...Array.from({ length: 5 }, () => (link ? 200 : 404)),
    ];
    expect(await statuses(id, callers)).toEqual(expected);
    expect(await statuses(id, callers, { poster: true })).toEqual(expected);
    expect((await readSharedArtifactForPage(null, id)) !== null).toBe(link);
  },
);

type PhoneRoute = 'availability' | 'list' | 'artifact' | 'content' | 'poster';
async function phone(
  caller: number | Record<string, string>,
  route: PhoneRoute,
  target = '',
) {
  const headers =
    typeof caller === 'number'
      ? { authorization: `Bearer phone-${caller}` }
      : caller;
  const request = new Request(
    `https://example.com/api/v1/mobile-artifacts?${route === 'list' ? target : ''}`,
    { headers },
  );
  const context = { params: Promise.resolve({ artifactId: target }) };
  const answers: Record<PhoneRoute, () => Promise<Response>> = {
    availability: () => phoneAvailability(request),
    list: () => listOnPhone(request),
    artifact: () => getOnPhone(request, context),
    content: () => contentOnPhone(request, context),
    poster: () => posterOnPhone(request, context),
  };
  const response = await answers[route]();
  const bytes = Buffer.from(await response.arrayBuffer());
  await Promise.all(mockAfter.splice(0));
  expect(response.headers.get('cache-control')).toBe('no-store');
  const json = () => {
    serialized.push(bytes.toString());
    return JSON.parse(bytes.toString());
  };
  return { status: response.status, headers: response.headers, bytes, json };
}
const allowOnPhones = (...users: number[]) => {
  for (const id of users) mockPhoneFlag.users.add(uuidFor('u', id));
};

describe('on a phone', () => {
  const READS = ['artifact', 'content', 'poster'] as const;

  it('nothing answers without a signed-in phone session', async () => {
    const { id } = await publish(ALICE, TEAM_AUDIENCE, { poster: POSTER });
    fakeStore.addUser({ id: 50, isAnonymous: true });
    allowOnPhones(...PEOPLE, 50);
    mockSecondFactorPending.add(DAVE);
    setStatus(CAROL, 'INACTIVE');
    const cookie = `session=${ALICE}`;
    const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
    const refused: [string, Record<string, string>, number][] = [
      ['signed out', {}, 401],
      ['a browser cookie', { cookie }, 401],
      ['an expired session', { ...bearer('expired'), cookie }, 401],
      ['a desktop key', bearer(`csk_key-${ALICE}`), 401],
      ['a guest', bearer('phone-50'), 403],
      ['a pending second factor', bearer(`phone-${DAVE}`), 403],
      ['an inactive account', bearer(`phone-${CAROL}`), 403],
    ];
    for (const [who, headers, status] of refused)
      for (const route of ['availability', 'list', ...READS] as const) {
        const target = route === 'list' ? 'view=mine' : id;
        const answer = await phone(headers, route, target);
        expect([who, route, answer.status]).toEqual([who, route, status]);
        expect(Object.keys(answer.json())).toEqual(['error']);
      }
    expect((await phone(ALICE, 'content', id)).status).toBe(200);
  });

  it('is off until switched on for that person, and when the switch can’t be read', async () => {
    const { id } = await publish(ALICE, TEAM_AUDIENCE, { poster: POSTER });
    allowOnPhones(BOB);
    const expectOn = async (user: number, enabled: boolean) => {
      expect((await phone(user, 'availability')).json()).toEqual({ enabled });
      for (const route of ['list', ...READS] as const) {
        const target = route === 'list' ? 'view=mine' : id;
        const answer = await phone(user, route, target);
        expect([route, answer.status]).toEqual([route, enabled ? 200 : 404]);
        if (!enabled)
          expect(answer.json().code).toBe('mobile_artifacts_unavailable');
      }
    };
    await expectOn(ALICE, false);
    await expectOn(BOB, true);
    mockPhoneFlag.broken = true;
    await expectOn(BOB, false);
  });

  it('opens and lists for each person exactly what the web does', async () => {
    allowOnPhones(...PEOPLE);
    const poster = POSTER;
    const mine = await publish(ALICE, PRIVATE, { poster });
    const invited = await publish(ALICE, PRIVATE, { poster });
    const team = await publish(ALICE, TEAM_AUDIENCE, { poster });
    const org = await publish(ALICE, ORG_AUDIENCE, { poster });
    const link = await publish(ALICE, PRIVATE, { poster, link: true });
    await did(ALICE, 'viewer.add', {
      artifactId: invited.id,
      emails: [`user${EVE}@example.com`],
    });
    const readers: [string, { id: string }, number[]][] = [
      ['private', mine, [ALICE]],
      ['person', invited, [ALICE, EVE]],
      ['team', team, [ALICE, BOB, DAVE]],
      ['organization', org, [ALICE, BOB, CAROL, DAVE]],
      ['link', link, [ALICE, BOB, CAROL, DAVE, EVE]],
    ];
    for (const [audience, { id }, allowed] of readers)
      for (const user of [ALICE, BOB, CAROL, DAVE, EVE]) {
        const status = allowed.includes(user) ? 200 : 404;
        for (const route of ['content', 'poster'] as const) {
          const shown = await phone(user, route, id);
          const onWeb = await read(id, as(user), {
            poster: route === 'poster',
          });
          expect([audience, user, route, shown.status]).toEqual([
            audience,
            user,
            route,
            status,
          ]);
          expect(onWeb.status).toBe(status);
          expect([...shown.headers]).toEqual([...onWeb.headers]);
          expect(shown.bytes).toEqual(onWeb.bytes);
        }
        const details = await phone(user, 'artifact', id);
        expect(details.status).toBe(status);
        if (status === 404) continue;
        const artifact = AnySharedArtifactSchema.parse(details.json());
        expect(artifact).toEqual(
          await readAnySharedArtifactForPage(
            await resolveSharedArtifactReadViewer(accountUser(user)),
            id,
          ),
        );
        expect('viewCounts' in artifact).toBe(artifact.permissions.canEdit);
      }
    const listed = async (user: number, view: string) =>
      idsOf((await phone(user, 'list', `view=${view}`)).json().artifacts);
    for (const user of [ALICE, BOB, CAROL, EVE])
      for (const view of ['mine', 'sharedWithMe'])
        expect(await listed(user, view)).toEqual(await list(user, view));
    expect(await listed(ALICE, 'mine')).toHaveLength(5);
    expect(await listed(EVE, 'sharedWithMe')).toEqual([invited.id]);
    const plain = await publish(ALICE, TEAM_AUDIENCE);
    expect((await phone(BOB, 'poster', plain.id)).status).toBe(404);
  });

  it('lists a page at a time, and refuses what it doesn’t serve', async () => {
    allowOnPhones(ALICE);
    const published: string[] = [];
    for (let index = 0; index < 3; index += 1)
      published.push((await publish(ALICE, PRIVATE)).id);
    const first = (await phone(ALICE, 'list', 'view=mine&limit=2')).json();
    expect(first.artifacts).toHaveLength(2);
    const cursor = encodeURIComponent(first.nextCursor);
    const rest = (
      await phone(ALICE, 'list', `view=mine&limit=2&cursor=${cursor}`)
    ).json();
    expect(rest.nextCursor).toBeNull();
    expect(idsOf([...first.artifacts, ...rest.artifacts]).sort()).toEqual(
      published.sort(),
    );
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
    for (const route of READS)
      expect((await phone(ALICE, route, 'not-an-id')).status).toBe(404);
  });

  it('counts a view when content is served, not when details are read', async () => {
    allowOnPhones(BOB);
    const { id } = await publish(ALICE, TEAM_AUDIENCE);
    const views = async () =>
      (await did(ALICE, 'get', { artifactId: id })).artifact.viewCounts.total;
    await phone(BOB, 'artifact', id);
    expect(await views()).toBe(0);
    await phone(BOB, 'content', id);
    expect(await views()).toBe(1);
  });

  it('gets nothing new from the desktop’s routes', async () => {
    allowOnPhones(ALICE);
    const { id } = await publish(ALICE, PRIVATE);
    const session = { authorization: `Bearer phone-${ALICE}` };
    expect(await statuses(id, [session])).toEqual([404]);
    const answer = await handleSharedArtifactOperation(
      new Request('https://example.com/api/v1/shared-artifacts/operations', {
        method: 'POST',
        headers: { ...session, 'content-type': 'application/json' },
        body: JSON.stringify({
          method: 'core.sharedArtifact.list',
          params: { view: 'mine' },
        }),
      }),
    );
    expect(answer.status).toBe(401);
  });
});

describe('a team artifact with a public link', () => {
  const READERS = [as(ALICE), as(BOB), as(EVE), {}];
  const tombstone = (deletedAt: Date | null) =>
    Object.assign(fakeStore.t.organization.find((o) => o.id === ORG) ?? {}, {
      deletedAt,
    });
  const linksOff = (off: boolean) => {
    if (off) process.env[SWITCHES[1]] = 'true';
    else delete process.env[SWITCHES[1]];
  };
  it.each<
    [
      string,
      (id: string) => unknown,
      number[],
      ((id: string) => unknown) | null,
    ]
  >([
    [
      'the organization turns public links off',
      () => setOrgPublic(false),
      [200, 200, 404, 404],
      () => setOrgPublic(true),
    ],
    [
      'public links are switched off everywhere',
      () => linksOff(true),
      [200, 200, 404, 404],
      () => linksOff(false),
    ],
    [
      'an admin takes it down',
      (id) => takeDown(DAVE, id),
      [200, 404, 404, 404],
      (id) => restore(DAVE, id),
    ],
    [
      'the publisher’s account is disabled',
      () => setStatus(ALICE, 'INACTIVE'),
      [404, 200, 200, 404],
      () => setStatus(ALICE, 'ACTIVE'),
    ],
    [
      'the organization is deleted',
      () => tombstone(new Date()),
      [404, 404, 404, 404],
      () => tombstone(null),
    ],
    [
      'its link is turned off',
      (id) => setPublic(ALICE, id, false),
      [200, 200, 404, 404],
      (id) => setPublic(ALICE, id, true),
    ],
    [
      'it is made private',
      (id) => move(ALICE, id, PRIVATE).then(() => setPublic(ALICE, id, false)),
      [200, 404, 404, 404],
      null,
    ],
    [
      'it is unshared',
      (id) => did(ALICE, 'unshare', { artifactId: id }),
      [404, 404, 404, 404],
      null,
    ],
  ])('closes when %s', async (_name, change, after, undo) => {
    setOrgPublic(true);
    const { id } = await publish(ALICE, TEAM_AUDIENCE, { link: true });
    expect(await statuses(id, READERS)).toEqual([200, 200, 200, 200]);
    await change(id);
    expect(await statuses(id, READERS)).toEqual(after);
    if (undo === null) return;
    await undo(id);
    expect(await statuses(id, READERS)).toEqual([200, 200, 200, 200]);
  });

  it('tells its owner when the link is on but paused', async () => {
    setOrgPublic(true);
    const { id } = await publish(ALICE, TEAM_AUDIENCE, { link: true });
    const link = async () => {
      const { artifact } = await did(ALICE, 'get', { artifactId: id });
      return [artifact.public.enabled, artifact.publicSharingAllowed];
    };
    expect(await link()).toEqual([true, true]);
    setOrgPublic(false);
    expect(await link()).toEqual([true, false]);
    setOrgPublic(true);
    linksOff(true);
    expect(await link()).toEqual([true, false]);
  });
});

it('takes every right away from a creator who left the team, and leaves the admin in charge', async () => {
  const { id } = await publish(ALICE, TEAM_AUDIENCE);
  const { id: uploadId } = await upload(ALICE, HTML, revisionOf(id));
  leaveTeam(ALICE);
  expect(await roleOf(ALICE, id)).toBe(NONE);
  expect(refusalOf(await setPublic(ALICE, id, false))).toBe(NONE);
  expect(
    await denied(ALICE, 'commit', { uploadId, mode: { type: 'revise' } }),
  ).toBe(NONE);
  expect(await roleOf(DAVE, id)).toBe('manages, may take down');
});

it('lists what is mine, what others shared with me, and an organization’s public links to its admins', async () => {
  setOrgPublic(true);
  const team = await publish(ALICE, TEAM_AUDIENCE);
  const org = await publish(BOB, ORG_AUDIENCE, { link: true });
  const mine = await publish(ALICE, PRIVATE);
  const elsewhere = await publish(EVE, organization(OTHER_ORG));
  const sorted = async (user: number, view: string) =>
    (await list(user, view)).sort();
  expect(await sorted(ALICE, 'mine')).toEqual([team.id, mine.id].sort());
  expect(await sorted(ALICE, 'sharedWithMe')).toEqual([org.id]);
  expect(await sorted(BOB, 'mine')).toEqual([org.id]);
  expect(await sorted(BOB, 'sharedWithMe')).toEqual([team.id]);
  expect(await sorted(CAROL, 'sharedWithMe')).toEqual([org.id]);
  expect(await sorted(DAVE, 'sharedWithMe')).toEqual(
    await sorted(CAROL, 'sharedWithMe'),
  );
  expect(await sorted(EVE, 'mine')).toEqual([elsewhere.id]);
  expect(await sorted(EVE, 'sharedWithMe')).toEqual([]);
  expect(await sorted(PAT, 'sharedWithMe')).toEqual([]);
  const ours = { organizationId: uuidFor('o', ORG) };
  expect(await list(DAVE, 'organizationPublic', ours)).toEqual([org.id]);
  expect(
    await denied(CAROL, 'list', { view: 'organizationPublic', ...ours }),
  ).toBe(NONE);
  for (const bad of [ours, { cursor: 'not-a-cursor' }])
    expect(await denied(ALICE, 'list', { view: 'mine', ...bad })).toBe(
      'invalid_argument',
    );
});

it('gives agent sessions nothing, browsers no publishing, and guests nothing', async () => {
  const { id } = await publish(ALICE, TEAM_AUDIENCE);
  const agentCalls: [Op, Params][] = [
    ['get', {}],
    ['setPublic', { public: true }],
    ['takedown', { action: { type: 'take_down', reason: 'spam' } }],
  ];
  for (const [op, input] of agentCalls)
    expect([
      op,
      await denied(DAVE, op, { artifactId: id, ...input }, 'agent-chat'),
    ]).toEqual([op, 'permission_denied']);
  const params: [Op, Params][] = [
    [
      'stage',
      {
        target: { type: 'new' },
        kind: 'html',
        ...described(HTML, 'text/html'),
      },
    ],
    ['grant.create', { artifactId: id, ...automation('a') }],
    ['grant.revoke', { artifactId: id, grantId: uuidFor('u', 998) }],
    [
      'republish',
      {
        artifactId: id,
        grantId: uuidFor('u', 998),
        uploadId: uuidFor('u', 999),
        automationId: 'a',
      },
    ],
  ];
  for (const [op, input] of params)
    expect([op, await denied(ALICE, op, input, 'browser')]).toEqual([
      op,
      'capability_unavailable',
    ]);
  fakeStore.addUser({ id: 50, isAnonymous: true });
  expect(await denied(50, 'list', { view: 'mine' })).toBe(
    'capability_unavailable',
  );
});

it('lets an organization admin take down and restore, and a platform takedown outrank them', async () => {
  const { id } = await publish(ALICE, TEAM_AUDIENCE);
  for (const user of [ALICE, BOB, CAROL])
    expect(refusalOf(await takeDown(user, id))).toBe(NONE);
  const state = async () => [
    rowOf(id).takedownAuthority,
    await roleOf(ALICE, id),
    await roleOf(BOB, id),
    await roleOf(DAVE, id),
  ];
  const steps: [typeof takeDown, number, string, unknown[]][] = [
    [
      takeDown,
      DAVE,
      'allowed',
      ['ORGANIZATION', 'manages', NONE, 'manages, may take down'],
    ],
    [
      takeDown,
      DAVE,
      'allowed',
      ['ORGANIZATION', 'manages', NONE, 'manages, may take down'],
    ],
    [
      restore,
      DAVE,
      'allowed',
      [null, 'manages', 'reads', 'manages, may take down'],
    ],
    [
      takeDown,
      DAVE,
      'allowed',
      ['ORGANIZATION', 'manages', NONE, 'manages, may take down'],
    ],
    [takeDown, PAT, 'allowed', ['PLATFORM', 'manages', NONE, 'manages']],
    [restore, DAVE, TAKEN_DOWN, ['PLATFORM', 'manages', NONE, 'manages']],
    [
      restore,
      PAT,
      'allowed',
      [null, 'manages', 'reads', 'manages, may take down'],
    ],
    [
      restore,
      PAT,
      'allowed',
      [null, 'manages', 'reads', 'manages, may take down'],
    ],
    [takeDown, PAT, 'allowed', ['PLATFORM', 'manages', NONE, 'manages']],
  ];
  for (const [act, user, answer, after] of steps) {
    expect(refusalOf(await act(user, id))).toBe(answer);
    expect(await state()).toEqual(after);
  }
  const { artifact } = await did(ALICE, 'get', { artifactId: id });
  expect(artifact.takedown).toMatchObject({ reason: 'spam' });
});

it('lets the owner of a taken-down artifact only narrow it', async () => {
  const { id } = await publish(ALICE, TEAM_AUDIENCE);
  const { grant } = await did(ALICE, 'grant.create', {
    artifactId: id,
    ...automation('a1'),
  });
  const revision = await upload(ALICE, HTML, revisionOf(id));
  const automatic = await upload(ALICE, HTML, revisionOf(id, grant.id));
  await takeDown(DAVE, id);
  const widening: [Op, Params][] = [
    ['commit', { uploadId: revision.id, mode: { type: 'revise' } }],
    [
      'republish',
      {
        artifactId: id,
        grantId: grant.id,
        uploadId: automatic.id,
        automationId: 'a1',
      },
    ],
    ['updateAudience', { artifactId: id, audience: ORG_AUDIENCE }],
    ['setPublic', { artifactId: id, public: true }],
    ['grant.create', { artifactId: id, ...automation('a2') }],
    ['viewer.add', { artifactId: id, emails: ['x@example.com'] }],
  ];
  for (const [op, params] of widening)
    expect([op, await denied(ALICE, op, params)]).toEqual([op, TAKEN_DOWN]);
  expect(refusalOf(await stage(ALICE, HTML, revisionOf(id)))).toBe(TAKEN_DOWN);
  await did(ALICE, 'setPublic', { artifactId: id, public: false });
  await did(ALICE, 'grant.revoke', { artifactId: id, grantId: grant.id });
  expect(await did(ALICE, 'unshare', { artifactId: id })).toEqual({
    unshared: true,
  });
});

it('serves a public artifact as inert bytes and counts its viewers, not its editors', async () => {
  const { id } = await publish(ALICE, PRIVATE, { link: true, poster: POSTER });
  const one = from('203.0.113.1');
  const first = await read(id, one);
  expect(first.status).toBe(200);
  expectInert(first);
  expect(first.bytes).toEqual(HTML);
  expect(first.headers.get(SHARED_ARTIFACT_MEDIA_TYPE_HEADER)).toBe(
    'text/html',
  );
  const etag = `"${sha(HTML)}"`;
  expect(first.headers.get('etag')).toBe(etag);
  const cached = await read(id, { ...one, 'if-none-match': `"x", W/${etag}` });
  expect(cached.status).toBe(304);
  expectInert(cached);
  expect((await read(id, { ...one, 'if-none-match': '"x"' })).status).toBe(200);
  await read(id, from('203.0.113.2'));
  await statuses(id, [as(ALICE)]);
  const poster = await read(id, one, { poster: true });
  expect(poster.status).toBe(200);
  expectInert(poster);
  expect(poster.headers.get(SHARED_ARTIFACT_MEDIA_TYPE_HEADER)).toBe(
    'image/png',
  );
  expect(poster.headers.get('etag')).toBe(`"${sha(POSTER)}"`);
  expect(poster.bytes).toEqual(POSTER);
  const head = await read(id, one, { method: 'HEAD' });
  expect([head.status, head.headers.get('content-length')]).toEqual([
    200,
    String(HTML.byteLength),
  ]);
  expect(rowOf(id)).toMatchObject({ viewCount: 4, uniqueViewCount: 2 });
  const { artifact } = await did(ALICE, 'get', { artifactId: id });
  expect(artifact.viewCounts).toEqual({ total: 4, unique: 2 });
  const hidden = await publish(ALICE, PRIVATE);
  await statuses(hidden.id, [as(PAT)]);
  expect(rowOf(hidden.id).viewCount).toBe(0);
});

it.each([false, true])(
  'refuses an embedded, missing, broken or overused read inertly (poster: %s)',
  async (poster) => {
    const { id } = await publish(ALICE, PRIVATE, {
      link: true,
      poster: POSTER,
    });
    const answer = async (
      artifactId: string,
      headers: Record<string, string> = {},
    ) => {
      const response = await read(artifactId, headers, { poster });
      if (response.status !== 200) expectInert(response);
      return response;
    };
    for (const destination of ['document', 'image', 'iframe'])
      expect((await answer(id, { 'sec-fetch-dest': destination })).status).toBe(
        403,
      );
    expect((await answer(id, { 'sec-fetch-dest': 'empty' })).status).toBe(200);
    expect((await answer(uuidFor('u', 999))).status).toBe(404);
    expect((await answer('not-a-uuid')).status).toBe(404);

    const reads = storage.reads;
    const limited = async (artifactId: string, ip: string) => {
      const response = await answer(artifactId, from(ip));
      expect(response.status).toBe(429);
      expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    };
    for (let i = 0; i < 600; i += 1)
      rateLimits.sharedArtifactPublicReadArtifactLimiter.consume(
        `artifact:${id}`,
      );
    await limited(id, '203.0.113.9');
    for (let i = 0; i < 120; i += 1)
      rateLimits.sharedArtifactPublicReadIpLimiter.consume('ip:203.0.113.10');
    await limited(uuidFor('u', 999), '203.0.113.10');
    expect(storage.reads).toBe(reads);
    expect((await answer(id, as(BOB))).status).toBe(429);
    expect((await answer(id, as(ALICE))).status).toBe(200);

    if (!poster) {
      const other = await publish(ALICE, PRIVATE, { link: true });
      fakeStore.failViewWrites = true;
      expect((await answer(other.id, from('203.0.113.1'))).status).toBe(200);
    }
    for (const row of fakeStore.t.sharedArtifactRevision)
      for (const key of [row.objectKey, row.posterObjectKey])
        if (key) await deleteSharedArtifactObject(key);
    expect((await answer(id, as(ALICE))).status).toBe(503);
  },
);

describe('holding reads open', () => {
  const link = (bytes?: Buffer) =>
    publish(ALICE, PRIVATE, { link: true, ...(bytes && { bytes }) });
  const openMany = async (
    id: string,
    headers: Record<string, string> = {},
    most = 40,
  ) => {
    for (let opened = 0; opened < most; opened += 1)
      if ((await open(id, headers)).status !== 200) return opened;
    return most;
  };

  it('allows one signed-in viewer 4 at a time across artifacts, until a body is taken or dropped', async () => {
    const [pub, team] = [await link(), await publish(ALICE, TEAM_AUDIENCE)];
    const first = await open(pub.id, as(BOB));
    const second = await open(team.id, as(BOB));
    expect(await openMany(pub.id, as(BOB))).toBe(2);
    const reads = storage.reads;
    const refused = await open(team.id, as(BOB));
    expect([refused.status, refused.headers.get('retry-after')]).toEqual([
      429,
      '1',
    ]);
    expectInert(refused);
    expect(storage.reads).toBe(reads);
    expect((await open(pub.id, as(CAROL))).status).toBe(200);
    for (let i = 0; i < 6; i += 1)
      expect((await open(pub.id, as(BOB), { method: 'HEAD' })).status).toBe(
        200,
      );
    await first.arrayBuffer();
    expect(await openMany(pub.id, as(BOB))).toBe(1);
    await second.body?.cancel();
    expect(await openMany(pub.id, as(BOB))).toBe(1);
  });

  it('allows one address 4 of an artifact and 8 in all; unknown addresses share only the first', async () => {
    const [a, b, c] = [await link(), await link(), await link()];
    const ip = from('203.0.113.20');
    expect(await openMany(a.id, ip)).toBe(4);
    expect(await openMany(b.id, ip)).toBe(4);
    expect(await openMany(c.id, ip)).toBe(0);
    expect(await openMany(c.id, ip)).toBe(0);
    await held[0]?.body?.cancel();
    expect(await openMany(c.id, ip)).toBe(1);
    expect(await openMany(a.id, from('203.0.113.21'), 1)).toBe(1);
    for (const { id } of [a, b, c]) expect(await openMany(id)).toBe(4);
  });

  it('allows a server 32 at once, and one more as each ends', async () => {
    const { id } = await link();
    expect(await openMany(id, as(BOB))).toBe(4);
    const release = Array.from({ length: 28 }, () =>
      rateLimits.sharedArtifactContentReadPodLimiter.acquire('pod'),
    );
    const full = await open(id, from('198.51.100.1'));
    expect([full.status, full.headers.get('retry-after')]).toEqual([503, '1']);
    await held[0]?.body?.cancel();
    expect(await openMany(id, as(BOB))).toBe(1);
    release.forEach((free) => free?.());
    expect(await openMany(id, from('198.51.100.1'))).toBe(4);
  });

  it('allows a server ten of the largest artifacts, and still small ones beside them', async () => {
    const [big, small] = [
      await link(page('b', MAX_SHARED_ARTIFACT_BYTES)),
      await link(),
    ];
    const largest = sharedArtifactReadReservationBytes(
      MAX_SHARED_ARTIFACT_BYTES,
    );
    const taken = Array.from({ length: 10 }, () =>
      sharedArtifactReadBudget.reserve('pod', largest),
    );
    expect(taken.every((one) => one.ok)).toBe(true);
    const reads = storage.reads;
    for (let i = 0; i < 9; i += 1) {
      const over = await open(big.id, from('192.0.2.1'));
      expect([over.status, over.headers.get('retry-after')]).toEqual([
        503,
        '1',
      ]);
    }
    expect(storage.reads).toBe(reads);
    expect(await openMany(small.id, from('192.0.2.1'))).toBe(4);
    const [first] = taken;
    if (first?.ok) first.release();
    expect((await read(big.id, from('192.0.2.2'))).bytes).toHaveLength(
      MAX_SHARED_ARTIFACT_BYTES,
    );
  });

  it('lets a slow reader finish, and cuts off one that stalls or drips', async () => {
    const MINUTE = 60_000;
    const bytes = page('a', 2 * 1024 * 1024);
    const ceiling = 3 * MINUTE + 128_000;
    const { id } = await link(bytes);
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    try {
      const readEvery = async (
        pause: number,
        chunks: number,
        wait = 0,
      ): Promise<Buffer> => {
        const reader = (await open(id, as(BOB))).body?.getReader();
        if (!reader) throw new Error('Missing artifact body');
        const got: Uint8Array[] = [];
        try {
          for (let i = 0; i <= Math.ceil(bytes.byteLength / 65_536); i += 1) {
            if (i === chunks) jest.advanceTimersByTime(wait);
            const next = await reader.read();
            if (next.done) return Buffer.concat(got);
            got.push(next.value);
            if (i < chunks) jest.advanceTimersByTime(pause);
          }
          throw new Error('The stream did not finish');
        } finally {
          reader.releaseLock();
        }
      };
      expect(await readEvery(MINUTE, 4)).toEqual(bytes);
      await expect(readEvery(0, 1, 3 * MINUTE)).rejects.toThrow(readTimeout);
      await expect(
        readEvery(2 * MINUTE, 2, ceiling - 4 * MINUTE),
      ).rejects.toThrow(readTimeout);
      expect(await openMany(id, as(BOB))).toBe(4);
      jest.advanceTimersByTime(3 * MINUTE);
      expect(await openMany(id, as(BOB))).toBe(4);
    } finally {
      jest.advanceTimersByTime(ceiling);
      jest.useRealTimers();
    }
  });
});

describe('the web viewer reading a busy artifact', () => {
  const answer = (status: number, retryAfter?: string) => () =>
    new Response(status === 200 ? new Uint8Array(HTML) : null, {
      status,
      headers: {
        [SHARED_ARTIFACT_MEDIA_TYPE_HEADER]: 'text/html',
        ...(retryAfter && { 'retry-after': retryAfter }),
      },
    });
  async function view(answers: (() => Response)[], random = 0, abort = false) {
    const waits: number[] = [];
    const controller = new AbortController();
    const queue = [...answers];
    const outcome = await fetchSharedArtifactContent(
      uuidFor('u', 990),
      controller.signal,
      async () => {
        const next = queue.shift();
        if (next === undefined) throw new Error('one read too many');
        return next();
      },
      async (ms) => {
        waits.push(ms);
        if (!abort) return;
        controller.abort();
        throw new DOMException('Aborted', 'AbortError');
      },
      () => random,
    ).then(
      ({ bytes, mediaType }) => [mediaType, Buffer.from(bytes).toString()],
      (error: { kind?: string }) => error.kind,
    );
    return { waits, outcome };
  }
  const busy = answer(429, '1');
  it.each([
    [
      'waits as asked, then shows it',
      [busy, answer(200)],
      [1_000],
      ['text/html', HTML.toString()],
    ],
    [
      'stops after two retries',
      [busy, busy, busy],
      [1_000, 2_000],
      'resource_exhausted',
    ],
    ['does not retry a plain failure', [answer(503)], [], 'unavailable'],
    ['does not wait two minutes', [answer(503, '120')], [], 'unavailable'],
  ])('%s', async (_name, answers, waits, outcome) => {
    expect(await view(answers)).toEqual({ waits, outcome });
  });

  it('spreads its retries, and stops when the page is left', async () => {
    const { waits } = await view([busy, busy, busy], 0.999);
    expect(waits[0]).toBeGreaterThan(1_000);
    expect(waits[0]).toBeLessThanOrEqual(1_500);
    expect(waits[1]).toBeGreaterThan(2_000);
    expect(waits[1]).toBeLessThanOrEqual(3_000);
    expect((await view([busy], 0, true)).outcome).toBe('cancelled');
  });
});

describe('what the viewer page may load', () => {
  const CDN =
    'https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com';
  it.each([
    ['a chat visual', getChatVisualFrame, CDN, '', "'none'"],
    ['an artifact', getSharedArtifactFrame, 'https:', ' https:', 'https:'],
  ])(
    'sandboxes %s and limits its network',
    async (_name, get, code, media, connect) => {
      const { status, headers } = await get(
        new Request('https://example.com/frame'),
      );
      expect(status).toBe(200);
      expect(headers.get('content-security-policy')?.split('; ')).toEqual([
        "default-src 'none'",
        `script-src 'unsafe-inline' 'unsafe-eval' ${code}`,
        `style-src 'unsafe-inline' ${code}`,
        `font-src data: ${code}`,
        `img-src data: blob:${media}`,
        `media-src data: blob:${media}`,
        'worker-src blob:',
        `connect-src ${connect}`,
        "frame-src 'none'",
        "object-src 'none'",
        "manifest-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        'sandbox allow-scripts',
        "frame-ancestors 'self'",
      ]);
      expect(headers.get('referrer-policy')).toBe('no-referrer');
      expect(headers.get('x-content-type-options')).toBe('nosniff');
    },
  );

  it.each([
    ['https://images.example.org/a.png', true],
    ['https://notcanopy.dev/a.png', true],
    ['https://www.canopy.dev/invite/x/accept', false],
    ['https://api.canopy.dev/a.png', false],
    ['https://canopy.dev/a.png', false],
    ['https://CANOPY.DEV./a.png', false],
    ['https://cdn.unstoppable.ai/a.png', false],
    ['http://images.example.org/a.png', false],
    ['https://user:pass@images.example.org/a.png', false],
    ['data:image/png;base64,AAAA', false],
    ['images/a.png', false],
  ])('a Markdown image from %s: %s', (url, allowed) => {
    expect(
      isAllowedArtifactImage(url, 'https://www.canopy.dev/share/artifacts/a'),
    ).toBe(allowed);
  });

  it('serves the PDF viewer’s files to a signed-out reader', async () => {
    const { workerSrc, assetBaseUrl } = resolveWebPdfPreviewAssets('5.7.284');
    for (const path of [
      workerSrc,
      `${assetBaseUrl}standard_fonts/FoxitSans.pfb`,
      `${assetBaseUrl}cmaps/Adobe-Japan1-UCS2.bcmap`,
    ]) {
      const { headers } = await proxy(
        new NextRequest(`https://canopy.example.com${path}`),
      );
      expect([
        headers.get('location'),
        headers.get('x-middleware-next'),
      ]).toEqual([null, '1']);
    }
  });
});

it.each(BACKENDS)(
  'publishes, reads back and deletes on %s storage only',
  async (backend) => {
    restoreBackend();
    selectBackend(backend);
    const { id } = await publish(ALICE, PRIVATE);
    const key = fakeStore.t.sharedArtifactRevision[0]?.objectKey;
    const places = () => BACKENDS.filter((other) => landed(other, key));
    expect(places()).toEqual([backend]);
    expect((await read(id, as(ALICE))).bytes).toEqual(HTML);
    const { dataKey, encryptedDataKey, encryptionKeyVersion } =
      createSharedArtifactDataKey(key);
    const write = () =>
      writeSharedArtifactObject({ objectKey: key, plaintext: HTML, dataKey });
    await write();
    expect(storage.saves).toBe(1);
    await deleteSharedArtifactObject(key);
    await deleteSharedArtifactObject(key);
    expect(places()).toEqual([]);
    expect((await read(id, as(ALICE))).status).toBe(503);
    await Promise.all([write(), write()]);
    expect(storage.saves).toBe(2);
    expect(
      await readSharedArtifactObject({
        objectKey: key,
        encryptedDataKey,
        encryptionKeyVersion,
        byteLength: HTML.byteLength,
        sha256: sha(HTML),
      }),
    ).toEqual(HTML);
  },
);

describe('uploading', () => {
  it('stores nothing unless the sender, length and bytes match what was staged', async () => {
    const staged = await stageOk(ALICE, HTML);
    const refusals: [string, () => Promise<Response>, number][] = [
      ['a longer length', () => put(staged, HTML, undefined, 99), 422],
      ['other bytes', () => put(staged, page('Hellx')), 422],
      ['another person', () => put(staged, HTML, `key-${BOB}`), 404],
      ['a service account', () => put(staged, HTML, `svc-${ALICE}`), 403],
      ['a dead key', () => put(staged, HTML, 'nope'), 401],
      [
        'a browser',
        () =>
          handleSharedArtifactUpload(
            new Request('https://example.com', {
              method: 'PUT',
              headers: as(ALICE),
              body: new Uint8Array(HTML),
            }),
            staged.id,
          ),
        401,
      ],
      ['no such upload', () => put({ ...staged, id: 'x' }, HTML), 404],
    ];
    for (const [name, send, status] of refusals)
      expect([name, (await send()).status]).toEqual([name, status]);
    process.env[SWITCHES[0]] = 'true';
    expect((await put(staged, HTML)).status).toBe(403);
    expect(refusalOf(await stage(BOB, HTML))).toBe(
      'failed_precondition publicationDisabled',
    );
    delete process.env[SWITCHES[0]];
    expect(uploadRow(staged.id)?.status).toBe('OPEN');
    expect(storage.saves).toBe(0);
    for (let i = 0; i < 2; i += 1)
      expect((await put(staged, HTML)).status).toBe(204);
    expect(storage.saves).toBe(1);
    await did(ALICE, 'commit', {
      uploadId: staged.id,
      mode: { type: 'create', title: 'T', audience: PRIVATE },
    });
    expect((await put(staged, HTML)).status).toBe(409);
    const late = await stageOk(ALICE, HTML);
    Object.assign(uploadRow(late.id) ?? {}, { expiresAt: new Date(0) });
    expect((await put(late, HTML)).status).toBe(409);
  });

  const SITE = SHARED_ARTIFACT_SITE_MEDIA_TYPE;
  const site = (
    pages = [
      { path: 'index.html', html: '<a href="about.html">About</a>' },
      { path: 'about.html', html: '<p>About</p>' },
    ],
  ) => Buffer.from(serializeSharedArtifactSiteBundle(pages));
  const asSite = { kind: 'site', mediaType: SITE };

  it('accepts only content that is what it says it is', async () => {
    const index = { path: 'index.html', html: 'i' };
    const bundle = (fields: object) =>
      Buffer.from(
        JSON.stringify({
          version: 1,
          entry: 'index.html',
          pages: [index],
          ...fields,
        }),
      );
    const many = Array.from({ length: 50 }, (_, i) => ({
      path: `p${i}.html`,
      html: '',
    }));
    const cases: [string, Params, Buffer, number][] = [
      ['text as a PNG', { kind: 'image', mediaType: 'image/png' }, HTML, 422],
      ['a PNG', { kind: 'image', mediaType: 'image/png' }, POSTER, 204],
      ['a page as a site', asSite, HTML, 422],
      ['broken UTF-8', asSite, Buffer.from([0x7b, 0xff, 0xfe, 0x7d]), 422],
      ['a site with no pages', asSite, bundle({ pages: [] }), 422],
      ['51 pages', asSite, bundle({ pages: [index, ...many] }), 422],
      [
        'a path outside the site',
        asSite,
        bundle({ pages: [index, { path: '../x.html', html: '' }] }),
        422,
      ],
      [
        'two paths that differ in case',
        asSite,
        bundle({
          pages: [
            index,
            { path: 'A.html', html: '' },
            { path: 'a.html', html: '' },
          ],
        }),
        422,
      ],
      ['an unknown field', asSite, bundle({ extra: 1 }), 422],
      ['a newer version', asSite, bundle({ version: 2 }), 422],
      ['no entry page', asSite, bundle({ pages: [many[0]] }), 422],
      ['a site', asSite, site(), 204],
    ];
    for (const [name, extra, bytes, status] of cases) {
      const staged = await stageOk(ALICE, bytes, undefined, extra);
      expect([name, (await put(staged, bytes)).status]).toEqual([name, status]);
    }
    expect(storage.saves).toBe(2);
    const refused: [Params, string][] = [
      [
        { byteLength: MAX_SHARED_ARTIFACT_BYTES + 1 },
        'failed_precondition tooLarge',
      ],
      [{ mediaType: 'text/html; charset=utf-8' }, BAD_CONTENT],
      [{ kind: 'site' }, BAD_CONTENT],
      [{ mediaType: SITE }, BAD_CONTENT],
    ];
    for (const [extra, answer] of refused)
      expect(refusalOf(await stage(ALICE, HTML, undefined, extra))).toBe(
        answer,
      );
  });

  it('publishes a site as inert bytes with its page count, and never changes an artifact’s kind', async () => {
    const artifact = await publish(ALICE, PRIVATE, {
      bytes: site(),
      extra: asSite,
    });
    expect(artifact).toMatchObject({ kind: 'site', mediaType: SITE });
    expect(artifact.latestRevision.pageCount).toBe(2);
    const served = await read(artifact.id, as(ALICE));
    expectInert(served);
    expect(served.headers.get(SHARED_ARTIFACT_MEDIA_TYPE_HEADER)).toBe(SITE);
    expect(served.bytes).toEqual(site());
    const html = await publish(ALICE, PRIVATE);
    expect(html.latestRevision.pageCount).toBeUndefined();
    expect(
      refusalOf(await stage(ALICE, site(), revisionOf(html.id), asSite)),
    ).toBe(BAD_CONTENT);
    expect(refusalOf(await stage(ALICE, HTML, revisionOf(artifact.id)))).toBe(
      BAD_CONTENT,
    );
  });

  it('allows 20 staged uploads a person', async () => {
    for (let i = 0; i < 20; i += 1) await stageOk(ALICE, HTML);
    expect(refusalOf(await stage(ALICE, HTML))).toBe('resource_exhausted');
    await stageOk(BOB, HTML);
  });

  it('bounds the large uploads one account and one server hold, and frees them after', async () => {
    const big = page('u', MAX_SHARED_ARTIFACT_BYTES);
    async function hold(userId: number) {
      const staged = await stageOk(userId, big);
      let body: ReadableStreamDefaultController<Uint8Array> | undefined;
      let reading = () => {};
      const waiting = new Promise<void>((resolve) => (reading = resolve));
      const init = {
        method: 'PUT',
        headers: {
          authorization: `Bearer key-${userId}`,
          'content-length': String(big.byteLength),
        },
        body: new ReadableStream<Uint8Array>(
          { start: (c) => void (body = c), pull: () => reading() },
          { highWaterMark: 0 },
        ),
        duplex: 'half',
      };
      const response = handleSharedArtifactUpload(
        new Request('https://example.com', init),
        staged.id,
      );
      const readingBody = await Promise.race([
        waiting.then(() => true),
        response.then(() => false),
      ]);
      const finish = async (whole: boolean) => {
        if (whole) body?.enqueue(new Uint8Array(big));
        body?.close();
        return (await response).status;
      };
      return { response, finish, readingBody };
    }
    const busy = async (userId: number): Promise<number> => {
      const pending = await hold(userId);
      if (pending.readingBody) await pending.finish(false);
      expect(pending.readingBody).toBe(false);
      const { status, headers } = await pending.response;
      expect(Number(headers.get('retry-after'))).toBeGreaterThan(0);
      return status;
    };
    const uploads = [await hold(ALICE), await hold(ALICE)];
    expect(await busy(ALICE)).toBe(429);
    await upload(ALICE, HTML);
    for (const user of [BOB, BOB, CAROL, CAROL]) uploads.push(await hold(user));
    expect(await busy(DAVE)).toBe(503);
    expect(await uploads[0].finish(true)).toBe(204);
    expect(await (await hold(DAVE)).finish(true)).toBe(204);
    for (const cut of uploads.slice(1))
      expect(await cut.finish(false)).toBe(422);
    expect(await (await hold(ALICE)).finish(true)).toBe(204);
    expect(storage.saves).toBe(4);
  });

  it('has memory for its documented number of largest artifacts', () => {
    expect(sharedArtifactBudgetShortfalls(MAX_SHARED_ARTIFACT_BYTES)).toEqual(
      [],
    );
    expect(
      sharedArtifactBudgetShortfalls(2 * MAX_SHARED_ARTIFACT_BYTES),
    ).toHaveLength(3);
  });

  it('reads every off switch the way operators write one', () => {
    const readers = [
      isSharedArtifactPublicationDisabled,
      isSharedArtifactPublicLinksDisabled,
      isSharedContainerGcDisabled,
    ];
    readers.forEach((isOff, i) => {
      const reads = (value: string) => {
        process.env[SWITCHES[i]] = value;
        return isOff();
      };
      expect(['1', 'true', 'TRUE', 'yes', 'On'].filter(reads)).toHaveLength(5);
      expect(['0', 'false', 'off', 'no', ''].filter(reads)).toEqual([]);
      delete process.env[SWITCHES[i]];
      expect(isOff()).toBe(false);
    });
  });
});

const fill = (megabytes: number, owner: Params) =>
  fakeStore.t.sharedArtifact.push({
    id: 7_000,
    externalId: uuidFor('u', 777),
    governingOrganizationId: null,
    ownerType: 'USER',
    ownerUserId: null,
    bytesUsed: BigInt(megabytes * 1024 * 1024),
    ...owner,
  });

describe('committing', () => {
  const create = (
    uploadId: string,
    title = 'T',
    audience: Audience = TEAM_AUDIENCE,
  ) => ({
    uploadId,
    mode: { type: 'create', title, audience },
  });

  it('refuses to pass the storage limit and publishes nothing', async () => {
    const staged = await upload(ALICE, HTML);
    fill(100, { ownerUserId: ALICE });
    expect(await denied(ALICE, 'commit', create(staged.id, 'T', PRIVATE))).toBe(
      OVER_QUOTA,
    );
    expect(fakeStore.t.sharedArtifact).toHaveLength(1);
    expect(fakeStore.t.sharedArtifactRevision).toHaveLength(0);
    await did(ALICE, 'commit', create(staged.id));
  });

  it('publishes once however often a commit is retried', async () => {
    const { id } = await upload(ALICE, HTML);
    const commit = (title: string, key?: string) =>
      call(ALICE, 'commit', create(id, title), 'desktop-key', key);
    const [first, again] = [
      await commit('T', 'same'),
      await commit('T', 'same'),
    ];
    expect(again).toEqual(first);
    expect(events()).toEqual(['PUBLISHED:TEAM']);
    expect(refusalOf(await commit('Other', 'same'))).toBe('invalid_argument');
    expect(refusalOf(await commit('T'))).toBe(
      'failed_precondition uploadNotReady',
    );
    const unsent = await stageOk(ALICE, HTML);
    expect(await denied(ALICE, 'commit', create(unsent.id))).toBe(
      'failed_precondition uploadNotReady',
    );
    expect(await denied(BOB, 'commit', create(unsent.id))).toBe(NONE);
    expect(fakeStore.t.sharedArtifact).toHaveLength(1);
  });

  it('keeps the last 20 revisions and queues the rest for deletion', async () => {
    const { id } = await publish(ALICE, PRIVATE);
    for (let i = 2; i <= 21; i += 1) await revise(id, page(String(i)));
    const { artifact, revisions } = await did(ALICE, 'get', { artifactId: id });
    expect(artifact.revisionCount).toBe(20);
    expect(
      revisions.map((r: { revisionNumber: number }) => r.revisionNumber),
    ).toEqual(Array.from({ length: 20 }, (_, i) => 21 - i));
    expect(fakeStore.t.sharedArtifactObjectDeletion).toHaveLength(1);
    expect(Number(rowOf(id).bytesUsed)).toBe(
      fakeStore.t.sharedArtifactRevision.reduce((n, r) => n + r.byteLength, 0),
    );
    expect((await read(id, as(ALICE))).bytes).toEqual(page('21'));
  });

  it('records who gained and lost access in the organization’s history', async () => {
    setOrgPublic(true);
    const mine = await publish(ALICE, PRIVATE);
    await setPublic(ALICE, mine.id, false);
    expect(events()).toEqual([]);
    const { id } = await publish(ALICE, TEAM_AUDIENCE);
    await setPublic(ALICE, id, true);
    await setPublic(ALICE, id, true);
    await move(ALICE, id, ORG_AUDIENCE);
    await move(ALICE, id, ORG_AUDIENCE);
    await takeDown(DAVE, id);
    await restore(DAVE, id);
    expect(events()).toEqual([
      'PUBLISHED:TEAM',
      'PUBLISHED:PUBLIC',
      'REVOKED:TEAM',
      'PUBLISHED:ORGANIZATION',
      'REVOKED:ORGANIZATION',
      'REVOKED:PUBLIC',
      'PUBLISHED:ORGANIZATION',
      'PUBLISHED:PUBLIC',
    ]);
  });
});

describe('renaming', () => {
  const rename = (
    user: number,
    artifactId: string,
    title: string,
    key?: string,
    client: Client = 'browser',
  ) => call(user, 'rename', { artifactId, title }, client, key);
  const refusedRename = async (...args: Parameters<typeof rename>) =>
    refusalOf(await rename(...args));
  const titleFor = async (user: number, artifactId: string) =>
    (await did(user, 'get', { artifactId })).artifact.title;

  it('is for the creator and an organization admin, and moves, announces and emails nothing', async () => {
    const first = await publish(ALICE, TEAM_AUDIENCE);
    const changed = new Date('2026-12-01T00:00:00.000Z');
    rowOf(first.id).lastChangedAt = changed;
    const second = await publish(ALICE, TEAM_AUDIENCE);
    await emails();
    mockEmails.length = 0;
    const before = events();
    expect(await rename(ALICE, first.id, '  Weekly numbers  ')).toEqual({
      ok: true,
      result: {
        artifact: {
          ...first,
          title: 'Weekly numbers',
          updatedAt: changed.toISOString(),
        },
      },
    });
    expect(await titleFor(BOB, first.id)).toBe('Weekly numbers');
    for (const user of [DAVE, ALICE])
      expect(await refusedRename(user, first.id, 'By an admin')).toBe(
        'allowed',
      );
    for (const user of [BOB, CAROL, EVE, PAT])
      expect(await refusedRename(user, first.id, 'Mine now')).toBe(NONE);
    expect(await refusedRename(ALICE, uuidFor('u', 999), 'Nothing')).toBe(NONE);
    expect(await titleFor(BOB, first.id)).toBe('By an admin');
    expect(await list(ALICE, 'mine')).toEqual([second.id, first.id]);
    expect(events()).toEqual(before);
    expect(await emailed()).toEqual([]);
  });

  it('doesn’t count as an invited admin opening it', async () => {
    const { id } = await publish(ALICE, TEAM_AUDIENCE);
    await did(ALICE, 'viewer.add', {
      artifactId: id,
      emails: [`user${DAVE}@example.com`],
    });
    const [invite] = fakeStore.t.sharedArtifactGrant;
    expect(await refusedRename(DAVE, id, 'By an admin')).toBe('allowed');
    expect(invite.acceptedAt).toBeNull();
    expect(await titleFor(DAVE, id)).toBe('By an admin');
    expect(invite.acceptedAt).toBeInstanceOf(Date);
  });

  it('is off unless switched on for the account: refused, and not offered', async () => {
    expect(CLIENT_FEATURE_FLAGS.canopySharedArtifactRename).toMatchObject({
      key: 'canopy-shared-artifact-rename',
      launchDarklyDisabledDefaultValue: false,
      launchDarklyEnabledUnavailableValue: false,
      localOnlyDefaultValue: false,
    });
    const { id } = await publish(ALICE, TEAM_AUDIENCE);
    mockRenameFlag.users.delete(uuidFor('u', ALICE));
    for (const client of ['browser', 'desktop-key'] as const)
      expect(await refusedRename(ALICE, id, 'Early', 'k', client)).toBe(
        'capability_unavailable',
      );
    expect(rowOf(id).title).toBe('Report');
    mockRenameFlag.users.add(uuidFor('u', ALICE));
    expect(await refusedRename(ALICE, id, 'In time', 'k')).toBe('allowed');
    expect(rowOf(id).title).toBe('In time');

    const offered = async (user: number, on?: boolean) =>
      canRenameSharedArtifact(
        { capabilities: { view: true, create: true, rename: on } },
        (await did(user, 'get', { artifactId: id })).artifact,
      );
    expect([
      await offered(ALICE, true),
      await offered(ALICE, false),
      await offered(ALICE),
      await offered(BOB, true),
    ]).toEqual([true, false, false, false]);
    await takeDown(DAVE, id);
    expect(await offered(ALICE, true)).toBe(false);
  });

  it('refuses an unusable name, and any name once taken down', async () => {
    const { id } = await publish(ALICE, TEAM_AUDIENCE);
    for (const title of ['', '   ', 'x'.repeat(257)])
      expect(await refusedRename(ALICE, id, title)).toBe('invalid_argument');
    await takeDown(DAVE, id);
    for (const title of ['Back again', 'Report'])
      expect(await refusedRename(ALICE, id, title)).toBe(TAKEN_DOWN);
    expect(rowOf(id).title).toBe('Report');
  });

  it('retried, doesn’t undo a later rename', async () => {
    const { id } = await publish(ALICE, TEAM_AUDIENCE);
    await rename(ALICE, id, 'First', 'k1');
    await rename(ALICE, id, 'Second', 'k2');
    expect(await rename(ALICE, id, 'First', 'k1')).toMatchObject({
      result: { artifact: { title: 'Second' } },
    });
    expect(await refusedRename(ALICE, id, 'Third', 'k1')).toBe(
      'invalid_argument',
    );
    expect(rowOf(id).title).toBe('Second');
  });

  it('outlasts an update from source and a scheduled republish', async () => {
    const { id } = await publish(ALICE, TEAM_AUDIENCE);
    await rename(ALICE, id, 'Weekly numbers');
    expect(await revise(id, page('Second'))).toMatchObject({
      title: 'Weekly numbers',
      revisionCount: 2,
    });
    const { grant } = await did(ALICE, 'grant.create', {
      artifactId: id,
      ...automation('a1'),
    });
    const staged = await upload(ALICE, page('Third'), revisionOf(id, grant.id));
    const { artifact } = await did(ALICE, 'republish', {
      artifactId: id,
      grantId: grant.id,
      uploadId: staged.id,
      automationId: 'a1',
    });
    expect(artifact).toMatchObject({
      title: 'Weekly numbers',
      revisionCount: 3,
    });
  });
});

describe('changing the audience', () => {
  it('takes effect at once, for a manager only, and only toward a real audience', async () => {
    const { id } = await publish(ALICE, PRIVATE);
    const steps: [number, Audience, string, string][] = [
      [ALICE, TEAM_AUDIENCE, 'allowed', NONE],
      [ALICE, ORG_AUDIENCE, 'allowed', 'reads'],
      [CAROL, TEAM_AUDIENCE, NONE, 'reads'],
      [ALICE, organization(ALICE_PERSONAL), 'invalid_argument', 'reads'],
      [ALICE, organization(OTHER_ORG), NONE, 'reads'],
      [DAVE, PRIVATE, 'invalid_argument', 'reads'],
      [DAVE, TEAM_AUDIENCE, 'allowed', NONE],
      [ALICE, TEAM_AUDIENCE, 'allowed', NONE],
      [DAVE, ORG_AUDIENCE, 'allowed', 'reads'],
      [ALICE, PRIVATE, 'allowed', NONE],
    ];
    for (const [user, audience, answer, carol] of steps) {
      expect([refusalOf(await move(user, id, audience))]).toEqual([answer]);
      expect(await roleOf(CAROL, id)).toBe(carol);
    }
    const { artifact } = await did(ALICE, 'get', { artifactId: id });
    expect(artifact.shareScope).toBe('private');
    const { id: carols } = await publish(CAROL, PRIVATE);
    expect(refusalOf(await move(CAROL, carols, TEAM_AUDIENCE))).toBe(NONE);
  });

  it('counts against the new owner’s storage', async () => {
    const { id } = await publish(ALICE, PRIVATE);
    fakeStore.addMember(OTHER_ORG, ALICE);
    const target = organization(OTHER_ORG);
    fill(1024, {
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: OTHER_ORG,
      governingOrganizationId: OTHER_ORG,
    });
    expect(refusalOf(await move(ALICE, id, target))).toBe(OVER_QUOTA);
    expect(rowOf(id).ownerType).toBe('USER');
  });

  it('drops a public link the new owner forbids, for good, and keeps one it allows', async () => {
    const { id } = await publish(ALICE, PRIVATE, { link: true });
    const before = events().length;
    const { artifact } = await did(ALICE, 'updateAudience', {
      artifactId: id,
      audience: ORG_AUDIENCE,
    });
    expect(artifact.shareScope).toBe('organization');
    expect(artifact.public).toMatchObject({
      enabled: false,
      unpublishedAt: expect.any(String),
    });
    expect(events().slice(before)).toEqual([
      'REVOKED:PUBLIC',
      'PUBLISHED:ORGANIZATION',
    ]);
    expect(refusalOf(await setPublic(ALICE, id, true))).toBe(NO_PUBLIC);
    setOrgPublic(true);
    expect(await statuses(id, [{}])).toEqual([404]);
    expect(refusalOf(await setPublic(CAROL, id, true))).toBe(NONE);
    const reopened = await did(ALICE, 'setPublic', {
      artifactId: id,
      public: true,
    });
    process.env[SWITCHES[1]] = 'true';
    const moved = await did(ALICE, 'updateAudience', {
      artifactId: id,
      audience: TEAM_AUDIENCE,
    });
    expect(moved.artifact.public).toEqual(reopened.artifact.public);
    delete process.env[SWITCHES[1]];
    expect(await statuses(id, [{}])).toEqual([200]);
  });

  it('publishes straight to a link only where links are allowed, or not at all', async () => {
    const { id } = await upload(ALICE, HTML);
    const straight = (audience: Audience) => ({
      uploadId: id,
      mode: { type: 'create', title: 'Report', audience, public: true },
    });
    expect(await denied(ALICE, 'commit', straight(ORG_AUDIENCE))).toBe(
      NO_PUBLIC,
    );
    setOrgPublic(true);
    process.env[SWITCHES[1]] = 'true';
    for (const audience of [ORG_AUDIENCE, PRIVATE])
      expect(await denied(ALICE, 'commit', straight(audience))).toBe(NO_PUBLIC);
    delete process.env[SWITCHES[1]];
    expect([fakeStore.t.sharedArtifact, events()]).toEqual([[], []]);
    const { artifact } = await did(ALICE, 'commit', straight(ORG_AUDIENCE));
    expect(artifact).toMatchObject({
      shareScope: 'organization',
      owner: { type: 'organization' },
      public: { enabled: true, publishedAt: expect.any(String) },
    });
    expect(events()).toEqual(['PUBLISHED:ORGANIZATION', 'PUBLISHED:PUBLIC']);
    const mine = await publish(ALICE, PRIVATE, { link: true });
    const ours = { organizationId: uuidFor('o', ORG) };
    expect(await list(DAVE, 'organizationPublic', ours)).toEqual([artifact.id]);
    expect(refusalOf(await takeDown(DAVE, mine.id))).toBe(NONE);
  });
});

describe('letting an automation republish', () => {
  const BYTES = page('auto');
  const grantTo = async (user: number, artifactId: string, id = 'a1') =>
    (
      await did(user, 'grant.create', {
        artifactId,
        ...automation(id, `Run ${user}`),
      })
    ).grant.id;
  const republish = (
    user: number,
    artifactId: string,
    grantId: string,
    uploadId: string,
    automationId = 'a1',
  ) => call(user, 'republish', { artifactId, grantId, uploadId, automationId });

  it('takes a manager’s own active grant for that artifact and automation', async () => {
    const { id } = await publish(ALICE, ORG_AUDIENCE);
    const other = await publish(ALICE, ORG_AUDIENCE);
    for (const user of [BOB, CAROL, EVE, PAT])
      expect(
        await denied(user, 'grant.create', {
          artifactId: id,
          ...automation('a1'),
        }),
      ).toBe(NONE);
    const mine = await grantTo(ALICE, id);
    expect(await grantTo(ALICE, id)).toBe(mine);
    const daves = await grantTo(DAVE, id);
    expect(daves).not.toBe(mine);
    const elsewhere = await grantTo(ALICE, other.id);
    const plain = await upload(ALICE, BYTES, revisionOf(id));
    const staged = await upload(ALICE, BYTES, revisionOf(id, mine));
    expect(refusalOf(await stage(ALICE, BYTES, revisionOf(id, daves)))).toBe(
      NO_GRANT,
    );
    const refusals: [string, Promise<Outcome>, string][] = [
      [
        'a plain upload',
        republish(ALICE, id, mine, plain.id),
        'invalid_argument',
      ],
      [
        'another artifact’s',
        republish(ALICE, id, elsewhere, staged.id),
        NO_GRANT,
      ],
      ['another manager’s', republish(DAVE, id, mine, staged.id), NO_GRANT],
      [
        'another automation',
        republish(ALICE, id, mine, staged.id, 'a2'),
        NO_GRANT,
      ],
    ];
    for (const [name, answer, expected] of refusals)
      expect([name, refusalOf(await answer)]).toEqual([name, expected]);
    expect(rowOf(id).latestRevisionNumber).toBe(1);

    await did(DAVE, 'grant.revoke', { artifactId: id, grantId: daves });
    const { republishGrants } = await did(ALICE, 'get', { artifactId: id });
    expect(idsOf(republishGrants)).toEqual([mine]);
    await did(ALICE, 'republish', {
      artifactId: id,
      grantId: mine,
      uploadId: staged.id,
      automationId: 'a1',
    });
    expect((await read(id, as(BOB))).bytes).toEqual(BYTES);

    const shown = async (user: number | null) =>
      (
        await readSharedArtifactForPage(
          user === null
            ? null
            : await resolveSharedArtifactReadViewer(accountUser(user)),
          id,
        )
      )?.latestRevision.republish;
    for (const [user, grantId] of [
      [ALICE, mine],
      [DAVE, mine],
      [BOB, null],
      [PAT, null],
    ] as const) {
      const expected = { grantId, automationLabel: `Run ${ALICE}` };
      expect(await shown(user)).toEqual(expected);
      const got = await did(user, 'get', { artifactId: id });
      expect(got.artifact.latestRevision.republish).toEqual(expected);
      if (got.revisions) expect(got.revisions[0].republish).toEqual(expected);
    }
    const [listed] = (await did(BOB, 'list', { view: 'sharedWithMe' }))
      .artifacts;
    expect(listed.latestRevision.republish.grantId).toBeNull();
  });

  it.each<[string, (id: string, grantId: string) => unknown, string]>([
    [
      'the grant is revoked',
      (artifactId, grantId) =>
        did(ALICE, 'grant.revoke', { artifactId, grantId }),
      NO_GRANT,
    ],
    ['they leave the team', () => leaveTeam(ALICE), NO_GRANT],
    [
      'their account is disabled',
      () => setStatus(ALICE, 'INACTIVE'),
      'capability_unavailable',
    ],
  ])('stops when %s', async (_name, change, answer) => {
    const { id } = await publish(ALICE, TEAM_AUDIENCE);
    const grantId = await grantTo(ALICE, id);
    const staged = await upload(ALICE, BYTES, revisionOf(id, grantId));
    await change(id, grantId);
    expect(refusalOf(await republish(ALICE, id, grantId, staged.id))).toBe(
      answer,
    );
    expect(rowOf(id).latestRevisionNumber).toBe(1);
    setStatus(ALICE, 'ACTIVE');
    if (answer === NO_GRANT) return;
    await republish(ALICE, id, grantId, staged.id);
    expect(rowOf(id).latestRevisionNumber).toBe(2);
  });

  it('ends grants of whoever stops managing the artifact, and no others', async () => {
    const team = await publish(ALICE, TEAM_AUDIENCE);
    const bobs = await publish(BOB, TEAM_AUDIENCE);
    const org = await publish(ALICE, ORG_AUDIENCE);
    const mine = await publish(ALICE, PRIVATE);
    const grants = {
      aliceTeam: await grantTo(ALICE, team.id),
      daveTeam: await grantTo(DAVE, team.id),
      bobTeam: await grantTo(BOB, bobs.id),
      aliceOrg: await grantTo(ALICE, org.id),
      daveOrg: await grantTo(DAVE, org.id),
      aliceMine: await grantTo(ALICE, mine.id),
    };
    const ended = () =>
      Object.entries(grants)
        .filter(
          ([, id]) =>
            fakeStore.t.sharedArtifactRepublishGrant.find(
              (g) => g.externalId === id,
            )?.revokedAt !== null,
        )
        .map(([name]) => name);
    expect(ended()).toEqual([]);
    await revokeSharedArtifactGrantsOnTeamDeparture(fakePrisma, {
      organizationId: ORG,
      organizationTeamId: TEAM,
      memberUserIds: [ALICE],
    });
    expect(ended()).toEqual(['bobTeam']);
    await move(ALICE, org.id, PRIVATE);
    expect(ended()).toEqual(['bobTeam', 'daveOrg']);
    await revokeSharedArtifactGrantsOnOrganizationDeparture(fakePrisma, {
      organizationId: ORG,
      userId: ALICE,
    });
    expect(ended()).toEqual(['aliceTeam', 'bobTeam', 'daveOrg']);
  });
});

it('takes reports from anyone who can see the artifact and keeps nothing about their device', async () => {
  const open = await publish(ALICE, PRIVATE, { link: true });
  const hidden = await publish(ALICE, TEAM_AUDIENCE);
  const report = async (
    artifactId: string,
    headers: Record<string, string> = {},
    body: Params = {},
  ) =>
    (
      await handleSharedArtifactReport(
        new Request('https://example.com/api/v1/shared-artifacts/reports', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ artifactId, reason: 'spam', ...body }),
        }),
      )
    ).status;
  const reports = fakeStore.t.sharedArtifactReport;
  const browser = { ...from('203.0.113.5'), 'user-agent': 'Browser' };
  expect(await report(open.id, browser, { detail: 'Looks off' })).toBe(202);
  expect(await report(hidden.id)).toBe(404);
  expect(await report(open.id, { 'sec-fetch-site': 'cross-site' })).toBe(403);
  expect(await report(open.id, { 'content-type': 'text/plain' })).toBe(415);
  expect(await report(open.id, {}, { reason: 'nope' })).toBe(400);
  expect(fakeStore.t.sharedArtifactReport).toHaveLength(1);
  expect(fakeStore.t.sharedArtifactReport[0]?.reporterUserId).toBeNull();
  expect(JSON.stringify(reports)).not.toMatch(/203\.0\.113|Browser/);
  await did(BOB, 'report', { artifactId: hidden.id, reason: 'spam' });
  expect(
    await denied(EVE, 'report', { artifactId: hidden.id, reason: 'spam' }),
  ).toBe(NONE);
  const artifactId = rowOf(open.id).id;
  for (let id = 5_000; id < 5_999; id += 1)
    fakeStore.t.sharedArtifactReport.push({ id, artifactId });
  expect(await report(open.id, from('203.0.113.6'))).toBe(202);
  expect(
    fakeStore.t.sharedArtifactReport.filter((r) => r.artifactId === artifactId),
  ).toHaveLength(1_000);
  for (let i = 0; i < 10; i += 1) await report(hidden.id, from('203.0.113.7'));
  expect(await report(open.id, from('203.0.113.7'))).toBe(429);
});

describe('an organization’s sharing settings', () => {
  const { GET, PATCH } = configRoute;
  const context = { params: Promise.resolve({ orgId: uuidFor('o', ORG) }) };
  const stored = () =>
    fakeStore.t.organizationConfig.find((c) => c.organizationId === ORG);
  const save = async (userId: number, body: Params) => {
    const response = await PATCH(
      new Request('https://example.com/x', {
        method: 'PATCH',
        headers: { ...as(userId), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      context,
    );
    const { error } = await response.json();
    return error === undefined ? response.status : [response.status, error];
  };
  const modes = async () => {
    const response = await GET(
      new Request('https://example.com/x', { headers: as(CAROL) }),
      context,
    );
    const policy = orgBotModePolicyFromConfig(await response.json());
    const brandNamespace = getDefaultBrand().web.apiNamespace;
    const listed = await listOrganizations(
      new Request(
        `https://example.com/api/v1/${brandNamespace}/organizations`,
        {
          headers: { authorization: `Bearer csk_key-${CAROL}` },
        },
      ),
      { params: Promise.resolve({ brandNamespace }) },
    );
    expect(await listed.json()).toEqual({
      data: [
        {
          id: uuidFor('o', ORG),
          name: `Org ${ORG}`,
          role: 'MEMBER',
          createdAt: new Date(0).toISOString(),
          updatedAt: new Date(1000).toISOString(),
          memberCount: 4,
          botDefaultMode: policy.defaultMode,
          botMaxMode: policy.maxMode,
        },
      ],
    });
    return [policy.defaultMode, policy.maxMode];
  };

  it('are changed by its admins only, and pause links at once', async () => {
    setOrgPublic(true);
    const { id } = await publish(ALICE, ORG_AUDIENCE, { link: true });
    const off = { allowPublicArtifactSharing: false };
    expect(await save(CAROL, off)).toEqual([403, expect.any(String)]);
    expect(await statuses(id, [{}])).toEqual([200]);
    expect(await save(DAVE, off)).toBe(200);
    expect(await statuses(id, [{}])).toEqual([404]);
    expect(await save(DAVE, { allowPublicArtifactSharing: true })).toBe(200);
    expect(await statuses(id, [{}])).toEqual([200]);
  });

  it('keep the default Bot mode within the highest one members may use', async () => {
    const unknown = [400, 'Choose one of the Bot modes.'];
    const above = [400, expect.stringContaining("can't be higher than")];
    const forbidden = [403, expect.any(String)];
    const both = {
      botDefaultMode: 'asks-first',
      botMaxMode: 'decides-small-things',
    };
    const steps: [number, Params, unknown, unknown[]][] = [
      [CAROL, { botMaxMode: 'asks-first' }, forbidden, [null, null]],
      [CAROL, { botDefaultMode: 'nope' }, forbidden, [null, null]],
      [DAVE, { botDefaultMode: 'autopilot-plus<b>' }, unknown, [null, null]],
      [DAVE, { botDefaultMode: 7 }, unknown, [null, null]],
      [DAVE, { botDefaultMode: 'autopilot' }, 200, ['autopilot', null]],
      [DAVE, { botMaxMode: 'asks-first' }, above, ['autopilot', null]],
      [
        DAVE,
        { botDefaultMode: 'autopilot', botMaxMode: 'read-only' },
        above,
        ['autopilot', null],
      ],
      [DAVE, both, 200, Object.values(both)],
      [DAVE, { allowPublicArtifactSharing: true }, 200, Object.values(both)],
    ];
    for (const [user, body, answer, after] of steps) {
      expect(await save(user, body)).toEqual(answer);
      expect(await modes()).toEqual(after);
    }
    const garbled = { botDefaultMode: 'garbled', botMaxMode: 'garbled' };
    Object.assign(stored() ?? {}, garbled);
    expect(await modes()).toEqual(['read-only', 'read-only']);
    expect(await save(DAVE, { botDefaultMode: 'asks-first' })).toEqual(above);
    expect(await save(DAVE, { allowPublicArtifactSharing: false })).toBe(200);
    expect(stored()).toMatchObject(garbled);
    expect(await save(DAVE, { botMaxMode: null })).toBe(200);
    expect(await save(DAVE, { botDefaultMode: null })).toBe(200);
    expect(stored()).toMatchObject({ botDefaultMode: null, botMaxMode: null });
    fakeStore.t.organizationConfig = [];
    expect(await modes()).toEqual([null, null]);
  });
});

it('deletes a deleted organization’s artifacts and their files, and nobody else’s', async () => {
  const gone = [
    await publish(ALICE, TEAM_AUDIENCE, { poster: POSTER }),
    await publish(BOB, ORG_AUDIENCE),
  ].map(({ id }) => rowOf(id).id);
  const files = fakeStore.t.sharedArtifactRevision
    .filter((r) => gone.includes(r.artifactId))
    .flatMap((r) => [r.objectKey, r.posterObjectKey ?? []].flat());
  const mine = await publish(ALICE, PRIVATE);
  fakeStore.addUser({ id: 7 });
  fakeStore.addMember(ORG, 7, 'OWNER');
  const client: Params = fakePrisma;
  const absent = [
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
  ].filter((model) => !(model in client));
  for (const model of absent)
    client[model] = {
      findUnique: async () => null,
      deleteMany: async () => ({ count: 0 }),
      updateMany: async () => ({ count: 0 }),
    };
  try {
    await deleteOrganization({ id: 7 }, uuidFor('o', ORG));
  } finally {
    for (const model of absent) delete client[model];
  }
  expect(fakeStore.t.sharedArtifact.map((a) => a.externalId)).toEqual([
    mine.id,
  ]);
  expect(files).toHaveLength(3);
  expect(
    fakeStore.t.sharedArtifactObjectDeletion.map((d) => d.objectKey).sort(),
  ).toEqual(files.sort());
});

it('collects uploads nobody finished, never a published file', async () => {
  const kept = await publish(ALICE, PRIVATE);
  const late = await upload(ALICE, page('late'));
  Object.assign(uploadRow(late.id) ?? {}, { expiresAt: new Date(0) });
  expect(
    (await runSharedArtifactGc({ dryRun: true })).expiredUploadsDeleted,
  ).toBe(0);
  expect((await runSharedArtifactGc()).expiredUploadsDeleted).toBe(1);
  const queued = () =>
    fakeStore.t.sharedArtifactObjectDeletion.map((d) => d.objectKey);
  expect(queued()).toEqual([sharedArtifactObjectKey(late.id)]);
  expect(await statuses(kept.id, [as(ALICE)])).toEqual([200]);
  await did(ALICE, 'unshare', { artifactId: kept.id });
  expect(queued()).toHaveLength(2);
});

describe('the operations route', () => {
  const DESKTOP = { authorization: `Bearer csk_key-${ALICE}` };
  async function route(
    caller: Record<string, string>,
    op: string,
    params: Params,
    headers: Record<string, string> = {},
  ) {
    const response = await handleSharedArtifactOperation(
      new Request('https://example.com/api/v1/shared-artifacts/operations', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(!('origin' in headers) && { 'sec-fetch-site': 'same-origin' }),
          ...from('203.0.113.9'),
          ...caller,
          ...headers,
        },
        body: JSON.stringify({ method: `core.sharedArtifact.${op}`, params }),
      }),
    );
    expect(Object.fromEntries(response.headers)).toMatchObject({
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    const body = await response.json();
    serialized.push(JSON.stringify(body));
    return { status: response.status, ...body };
  }
  const summary = async (...args: Parameters<typeof route>) => {
    const { status, error } = await route(...args);
    return error ? `${status} ${error.kind}` : `${status}`;
  };

  it('publishes from a desktop, reads and reshares from a browser', async () => {
    const staged = await route(
      DESKTOP,
      'stage',
      keyed({
        target: { type: 'new' },
        kind: 'html',
        ...described(HTML, 'text/html'),
      }),
    );
    expect((await put(staged.result.upload, HTML)).status).toBe(204);
    const committed = await route(
      DESKTOP,
      'commit',
      keyed({
        uploadId: staged.result.upload.id,
        mode: { type: 'create', title: 'Report', audience: TEAM_AUDIENCE },
      }),
    );
    const artifactId = committed.result.artifact.id;
    const shown = await route(as(BOB), 'get', { artifactId });
    expect(shown).toMatchObject({
      status: 200,
      result: { artifact: { shareScope: 'team' } },
    });
    const moved = await route(
      as(ALICE),
      'updateAudience',
      keyed({ artifactId, audience: ORG_AUDIENCE }),
    );
    expect(moved.result.artifact.shareScope).toBe('organization');
    expect(
      await summary(
        as(ALICE),
        'grant.create',
        keyed({ artifactId, ...automation('a1') }),
      ),
    ).toBe('404 capability_unavailable');
    const { result } = await route(
      DESKTOP,
      'grant.create',
      keyed({ artifactId, ...automation('a1') }),
    );
    const grantId = result.grant.id;
    const revision = await upload(
      ALICE,
      page('Updated'),
      revisionOf(artifactId, grantId),
    );
    const run = {
      artifactId,
      grantId,
      uploadId: revision.id,
      automationId: 'a1',
    };
    expect(await summary(as(ALICE), 'republish', keyed(run))).toBe(
      '404 capability_unavailable',
    );
    expect(await route(DESKTOP, 'republish', keyed(run))).toMatchObject({
      status: 200,
      result: {
        artifact: {
          latestRevision: { republish: { grantId, automationLabel: 'a1' } },
        },
      },
    });
    expect(
      await summary(as(ALICE), 'grant.revoke', keyed({ artifactId, grantId })),
    ).toBe('404 capability_unavailable');
    expect(
      (await route(DESKTOP, 'grant.revoke', keyed({ artifactId, grantId })))
        .status,
    ).toBe(200);
    const again = await route(
      DESKTOP,
      'stage',
      keyed({
        target: revisionOf(artifactId, grantId),
        kind: 'html',
        ...described(HTML, 'text/html'),
      }),
    );
    expect(again).toMatchObject({
      status: 403,
      error: { code: 'core.sharedArtifact.grantRequired' },
    });
  });

  it('renames for a browser and a desktop', async () => {
    const { id: artifactId } = await publish(ALICE, TEAM_AUDIENCE);
    for (const [title, caller] of [
      ['From a browser', as(ALICE)],
      ['From a desktop', DESKTOP],
    ] as const)
      expect(
        await route(caller, 'rename', keyed({ artifactId, title })),
      ).toMatchObject({ status: 200, result: { artifact: { title } } });
  });

  it('gives a signed-out caller public artifacts only, and never a dead key', async () => {
    const hidden = await publish(ALICE, TEAM_AUDIENCE);
    const open = await publish(ALICE, PRIVATE, { link: true });
    const shown = await route({}, 'get', { artifactId: open.id });
    expect(shown).toEqual({
      status: 200,
      result: { artifact: await readSharedArtifactForPage(null, open.id) },
    });
    expect(shown.result.artifact.permissions.canEdit).toBe(false);
    const refused = await route({}, 'get', { artifactId: hidden.id });
    expect(refused).toMatchObject({ status: 404, error: { kind: NONE } });
    expect(await route({}, 'get', { artifactId: uuidFor('u', 999) })).toEqual(
      refused,
    );
    const close = keyed({ artifactId: open.id, public: false });
    const cases: [Record<string, string>, string, Params, string][] = [
      [{}, 'setPublic', close, '401 unauthenticated'],
      [{}, 'get', { artifactId: 'x' }, '400 invalid_argument'],
      [{}, 'takedown', close, '401 unauthenticated'],
      [
        {},
        'rename',
        keyed({ artifactId: open.id, title: 'Mine' }),
        '401 unauthenticated',
      ],
      ...['csk_bogus', 'not-a-desktop-key'].map(
        (key): [Record<string, string>, string, Params, string] => [
          { authorization: `Bearer ${key}` },
          'get',
          { artifactId: open.id },
          '401 unauthenticated',
        ],
      ),
    ];
    for (const [caller, op, params, answer] of cases)
      expect([op, await summary(caller, op, params)]).toEqual([op, answer]);
    expect(rowOf(open.id).isPublic).toBe(true);
    for (let i = 0; i < 120; i += 1)
      rateLimits.sharedArtifactPublicReadIpLimiter.consume('ip:203.0.113.9');
    expect(await summary({}, 'get', { artifactId: open.id })).toBe(
      '429 resource_exhausted',
    );
  });

  it('refuses other sites, other methods and oversized or malformed requests', async () => {
    const { id: artifactId } = await publish(ALICE, TEAM_AUDIENCE);
    const drop = keyed({ artifactId });
    const cases: [string, Params, Record<string, string>, string][] = [
      [
        'get',
        { artifactId },
        { 'sec-fetch-site': 'cross-site' },
        '403 permission_denied',
      ],
      [
        'unshare',
        drop,
        { 'sec-fetch-site': 'same-site' },
        '403 permission_denied',
      ],
      [
        'unshare',
        drop,
        { origin: 'https://attacker.example' },
        '403 permission_denied',
      ],
      ['unshare', drop, { origin: 'null' }, '403 permission_denied'],
      [
        'rename',
        keyed({ artifactId, title: 'Mine' }),
        { origin: 'https://attacker.example' },
        '403 permission_denied',
      ],
      ['chats', {}, {}, '404 capability_unavailable'],
      ['get', { artifactId: 'x' }, {}, '400 invalid_argument'],
      [
        'get',
        { artifactId },
        { 'content-type': 'text/plain' },
        '415 invalid_argument',
      ],
      [
        'get',
        { artifactId, pad: 'x'.repeat(17_000) },
        {},
        '413 invalid_argument',
      ],
    ];
    for (const [op, params, headers, answer] of cases)
      expect(await summary(as(ALICE), op, params, headers)).toBe(answer);
    const spam = keyed({
      artifactId,
      action: { type: 'take_down', reason: 'spam' },
    });
    expect(await summary(as(BOB), 'takedown', spam)).toBe('404 not_found');
    expect(rowOf(artifactId).takenDownAt).toBeNull();
    expect(await summary(as(DAVE), 'takedown', spam)).toBe('200');
    expect(
      await summary(as(ALICE), 'unshare', drop, {
        origin: 'http://localhost:3000',
        'x-forwarded-host': 'localhost:3000',
      }),
    ).toBe('200');
  });
});

const webp = (width = 640, height = 400) => {
  const bytes = Buffer.alloc(40);
  Buffer.from('5249464620000000574542505650384c140000002f', 'hex').copy(bytes);
  bytes.writeUInt32LE(((width - 1) | ((height - 1) << 14)) >>> 0, 21);
  return bytes;
};

describe('posters', () => {
  const stagePoster = (
    user: number,
    uploadId: string,
    poster: Params = described(POSTER),
    key?: string,
  ) => call(user, 'stagePoster', { uploadId, poster }, 'desktop-key', key);
  const posterOf = async (id: string) => {
    const { status, bytes } = await read(id, as(ALICE), { poster: true });
    return status === 200 ? bytes : status;
  };

  it('belongs to one revision and one unpublished upload of its owner', async () => {
    const NOT_READY = 'failed_precondition uploadNotReady';
    const first = await stageOk(ALICE, HTML);
    expect(
      refusalOf(
        await stage(ALICE, HTML, undefined, { poster: described(POSTER) }),
      ),
    ).toBe('invalid_argument');
    const staged = await stagePoster(ALICE, first.id, undefined, 'once');
    if (!staged.ok) throw new Error(refusalOf(staged));
    const { posterUpload } = staged.result;
    expect(posterUpload).toMatchObject({
      uploadPath: sharedArtifactUploadPath(posterUpload.id),
      maxBytes: POSTER.byteLength,
      expiresAt: first.expiresAt,
    });
    expect(await stagePoster(ALICE, first.id, undefined, 'once')).toEqual(
      staged,
    );
    expect(refusalOf(await stagePoster(ALICE, first.id))).toBe(NOT_READY);
    expect(refusalOf(await stagePoster(BOB, first.id))).toBe(NONE);
    expect(refusalOf(await stagePoster(ALICE, posterUpload.id))).toBe(NONE);
    expect(refusalOf(await stagePoster(ALICE, uuidFor('u', 777)))).toBe(NONE);
    await put(posterUpload, POSTER);
    await put(first, HTML);
    const { artifact } = await did(ALICE, 'commit', {
      uploadId: first.id,
      mode: { type: 'create', title: 'T', audience: PRIVATE },
    });
    expect(artifact.latestRevision.poster).toEqual(described(POSTER));
    expect(refusalOf(await stagePoster(ALICE, first.id))).toBe(NOT_READY);
    process.env[SWITCHES[0]] = 'true';
    expect(refusalOf(await stagePoster(ALICE, first.id))).toBe(
      'failed_precondition publicationDisabled',
    );
  });

  it('must be a small PNG or WebP, and costs no staged upload', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    const content = await stageOk(ALICE, HTML);
    for (const declared of [
      described(POSTER, 'image/jpeg'),
      described(POSTER, 'image/svg+xml'),
      { ...described(POSTER), byteLength: 512 * 1024 + 1 },
    ])
      expect(refusalOf(await stagePoster(ALICE, content.id, declared))).toBe(
        'invalid_argument',
      );
    for (const [name, bytes, type, status] of [
      ['an SVG', svg, 'image/png', 422],
      ['too wide', png(4000, 400), 'image/png', 422],
      ['too tall', png(640, 2000), 'image/png', 422],
      ['no width', png(0, 400), 'image/png', 422],
      ['a wide WebP', webp(2000, 300), 'image/webp', 422],
      ['a PNG as a WebP', POSTER, 'image/webp', 422],
      ['a WebP', webp(), 'image/webp', 204],
    ] as const) {
      const { id } = await stageOk(ALICE, HTML);
      const { posterUpload } = await did(ALICE, 'stagePoster', {
        uploadId: id,
        poster: described(bytes, type),
      });
      expect([name, (await put(posterUpload, bytes)).status]).toEqual([
        name,
        status,
      ]);
    }
    for (let i = 0; i < 12; i += 1) {
      const { id } = await stageOk(ALICE, HTML);
      expect(refusalOf(await stagePoster(ALICE, id))).toBe('allowed');
    }
    expect(refusalOf(await stage(ALICE, HTML))).toBe('resource_exhausted');
  });

  it('is replaced with each revision, and one without a poster shows none', async () => {
    const { id } = await publish(ALICE, PRIVATE, { poster: POSTER });
    const second = png(640, 400, 9);
    await revise(id, page('Second'), { poster: second });
    expect(await posterOf(id)).toEqual(second);
    const bare = await revise(id, page('Third'));
    expect(bare.latestRevision.poster).toBeUndefined();
    expect(await posterOf(id)).toBe(404);
    const { id: uploadId } = await upload(ALICE, HTML, revisionOf(id));
    const { posterUpload } = await did(ALICE, 'stagePoster', {
      uploadId,
      poster: described(POSTER),
    });
    await did(ALICE, 'commit', { uploadId, mode: { type: 'revise' } });
    expect(await posterOf(id)).toBe(404);
    expect((await put(posterUpload, POSTER)).status).toBe(404);
  });

  it('counts toward storage, and is dropped rather than block a publish', async () => {
    const LIMIT = 100 * 1024 * 1024;
    const padding = rowOf((await publish(ALICE, PRIVATE)).id);
    const leave = (bytes: number) => {
      padding.bytesUsed = BigInt(0);
      const used = fakeStore.t.sharedArtifact
        .filter((row) => row.ownerUserId === ALICE)
        .reduce((sum, row) => sum + Number(row.bytesUsed), 0);
      padding.bytesUsed = BigInt(LIMIT - used - bytes);
    };
    const withPoster = { poster: POSTER };
    const size = HTML.byteLength;
    leave(size + POSTER.byteLength);
    const { id } = await publish(ALICE, PRIVATE, withPoster);
    expect(await posterOf(id)).toEqual(POSTER);
    expect(Number(rowOf(id).bytesUsed)).toBe(size + POSTER.byteLength);

    leave(size);
    const tight = await publish(ALICE, PRIVATE, withPoster);
    expect(await posterOf(tight.id)).toBe(404);
    expect(Number(rowOf(tight.id).bytesUsed)).toBe(size);
    expect(fakeStore.t.sharedArtifactObjectDeletion).toHaveLength(1);
    leave(size);
    expect((await revise(id, HTML, withPoster)).latestRevision).toMatchObject({
      revisionNumber: 2,
    });
    expect(await posterOf(id)).toBe(404);

    const { grant } = await did(ALICE, 'grant.create', {
      artifactId: id,
      ...automation('nightly'),
    });
    const republish = async () =>
      did(ALICE, 'republish', {
        artifactId: id,
        grantId: grant.id,
        uploadId: (
          await upload(ALICE, HTML, revisionOf(id, grant.id), withPoster)
        ).id,
        automationId: 'nightly',
      });
    leave(size);
    await republish();
    expect(await posterOf(id)).toBe(404);
    leave(size + POSTER.byteLength);
    await republish();
    expect(await posterOf(id)).toEqual(POSTER);

    leave(size - 1);
    expect(refusalOf(await stage(ALICE, HTML, revisionOf(id)))).toBe(
      OVER_QUOTA,
    );
    fakeStore.t.sharedArtifactObjectDeletion.length = 0;
    await did(ALICE, 'unshare', { artifactId: id });
    expect(fakeStore.t.sharedArtifactObjectDeletion).toHaveLength(6);
  });
});

describe('link previews', () => {
  const CANOPY = resolveBrandById('canopy');
  const preview = async (id: string, userId?: number) => {
    if (CANOPY === null) throw new Error('no brand');
    const viewer =
      userId === undefined
        ? null
        : await resolveSharedArtifactReadViewer(accountUser(userId));
    return buildSharedArtifactPageMetadata({
      brand: CANOPY,
      origin: new URL('https://example.com'),
      artifact: await readSharedArtifactForPage(viewer, id),
    });
  };
  const card = async (id: string, headers: Record<string, string> = {}) => {
    mockCards.length = 0;
    const { status, headers: answer } = await handleSharedArtifactCard(
      new Request('https://example.com/card', { headers }),
      id,
    );
    return {
      status,
      type: answer.get('content-type'),
      cache: answer.get('cache-control'),
      retry: answer.get('retry-after'),
      drawn: JSON.stringify(mockCards),
    };
  };

  it('name and draw a public artifact, and never anything else', async () => {
    const team = await publish(ALICE, TEAM_AUDIENCE, { poster: POSTER });
    const missing = await preview(uuidFor('u', 998));
    const teammate = await preview(team.id, BOB);
    expect(teammate.title).toEqual({ absolute: 'Report · Canopy' });
    for (const field of ['openGraph', 'twitter', 'description'] as const)
      expect(teammate[field]).toEqual(missing[field]);
    for (const [id, headers] of [
      [team.id, as(BOB)],
      [uuidFor('u', 998), {}],
      ['not-a-uuid', {}],
    ] as const)
      expect((await card(id, headers)).status).toBe(404);

    const { id } = await publish(ALICE, PRIVATE, {
      link: true,
      poster: POSTER,
    });
    const open = await preview(id);
    expect(open.robots).toEqual({ index: false, follow: false });
    const tags = JSON.stringify(open.openGraph);
    expect(tags).toContain('"title":"Report · Canopy"');
    expect(tags).toContain(`/api/v1/shared-artifacts/${id}/card?v=`);
    const drawn = await card(id);
    expect(drawn).toMatchObject({
      status: 200,
      type: 'image/png',
      cache: 'public, max-age=300',
    });
    expect(drawn.drawn).toContain(
      `data:image/png;base64,${POSTER.toString('base64')}`,
    );
    expect(rowOf(id).viewCount).toBe(0);

    await setPublic(ALICE, id, false);
    expect(JSON.stringify((await preview(id, ALICE)).openGraph)).not.toContain(
      'Report',
    );
    expect((await card(id, as(ALICE))).status).toBe(404);
  });

  it('fall back to the title when the poster can’t be drawn, and are limited', async () => {
    const { id } = await publish(ALICE, PRIVATE, {
      link: true,
      poster: POSTER,
    });
    const text = async (cache: string) => {
      const { status, drawn, cache: kept } = await card(id);
      expect([status, kept]).toEqual([200, cache]);
      expect(drawn).toContain('Report');
      expect(drawn).not.toMatch(/data:image.(png|webp)/);
    };
    const all = Array.from({ length: 32 }, () =>
      rateLimits.sharedArtifactContentReadPodLimiter.acquire('pod'),
    );
    await text('no-store');
    all.forEach((release) => release?.());
    await deleteSharedArtifactObject(
      fakeStore.t.sharedArtifactRevision[0]?.posterObjectKey,
    );
    await text('no-store');
    await revise(id, page('Second'), {
      poster: webp(),
      posterType: 'image/webp',
    });
    await text('public, max-age=300');

    const renders = Array.from({ length: 4 }, () =>
      rateLimits.sharedArtifactCardRenderPodLimiter.acquire('pod'),
    );
    expect(await card(id)).toMatchObject({ status: 503, retry: '1' });
    renders.forEach((release) => release?.());
    expect((await card(id)).status).toBe(200);
    for (let i = 0; i < 60; i += 1)
      rateLimits.sharedArtifactCardArtifactLimiter.consume(`artifact:${id}`);
    expect((await card(id)).status).toBe(429);
    for (let i = 0; i < 600; i += 1)
      rateLimits.sharedArtifactCardIpLimiter.consume('ip:203.0.113.9');
    expect((await card(id, from('203.0.113.9'))).status).toBe(429);
  });

  it('use one shared card for every link that isn’t public', async () => {
    mockCards.length = 0;
    for (let i = 0; i < 2; i += 1) {
      const { status, headers } = await handleSharedArtifactGenericCard(
        new Request('https://example.com/card'),
      );
      expect([status, headers.get('cache-control')]).toEqual([
        200,
        'public, max-age=3600',
      ]);
    }
    expect(mockCards).toHaveLength(1);
  });
});

const address = (id: number) => `user${id}@example.com`;
async function emails() {
  for (let batch = 0; batch < 10 && mockAfter.length > 0; batch += 1)
    await Promise.all(mockAfter.splice(0));
  expect(mockAfter).toHaveLength(0);
  return mockEmails.splice(0).map((event) => {
    if (event.payload.template !== 'generic-template')
      throw new Error('expected a generic email');
    expect(event.recipients).toHaveLength(1);
    const { templateKey, businessKey, templateDataJson } = event.payload;
    const data: Params = JSON.parse(templateDataJson);
    return {
      to: event.recipients[0]?.email,
      templateKey,
      businessKey,
      data,
      event,
    };
  });
}
const emailed = async () => (await emails()).map(({ to }) => to).sort();
const to = (...ids: number[]) => ids.map(address).sort();

describe('share emails', () => {
  it('tell a teammate who shared what, with a link and a way to stop them', async () => {
    const { id } = await publish(ALICE, TEAM_AUDIENCE);
    const [sent, ...others] = await emails();
    expect(others).toEqual([]);
    if (sent === undefined) throw new Error('no email');
    expect(sent).toMatchObject({
      to: address(BOB),
      templateKey: 'shared-artifact-shared',
      businessKey: `shared-artifact-shared:${id}:team:${uuidFor('t', TEAM)}:${uuidFor('u', BOB)}`,
    });
    expect(Object.keys(sent.data)).toEqual([
      ...SHARED_ARTIFACT_SHARED_EMAIL_FIELDS,
    ]);
    expect(sent.data).toEqual({
      sharerName: `User ${ALICE}`,
      artifactTitle: 'Report',
      audienceName: `Team ${TEAM}`,
      sharePath: sharedArtifactSharePath(id),
    });
    const { subject, html } = await createEmailRenderer({
      brandDisplayName: 'Canopy',
      publicBaseUrl: 'https://example.com',
      subjectPrefix: null,
    }).render(sent.event);
    expect(subject).toContain(`shared Report with Team ${TEAM}`);
    expect(html).toContain(`https://example.com${sharedArtifactSharePath(id)}`);
    expect(html).toContain('https://example.com/account/notifications');
  });

  it('go once to each person newly reached, and to nobody for any other change', async () => {
    setOrgPublic(true);
    const TEAM_B = 21;
    fakeStore.addTeam({
      id: TEAM_B,
      organizationId: ORG,
      members: [ALICE, CAROL],
    });
    const teamB: Audience = { scope: 'team', teamId: uuidFor('t', TEAM_B) };
    const { id } = await publish(ALICE, PRIVATE);
    expect(await emailed()).toEqual([]);
    for (const [audience, reached] of [
      [TEAM_AUDIENCE, to(BOB)],
      [TEAM_AUDIENCE, []],
      [ORG_AUDIENCE, to(CAROL, DAVE)],
      [TEAM_AUDIENCE, []],
      [teamB, to(CAROL)],
    ] as const) {
      await did(ALICE, 'updateAudience', { artifactId: id, audience });
      expect(await emailed()).toEqual(reached);
    }
    await publish(ALICE, ORG_AUDIENCE, { link: true });
    expect(await emailed()).toEqual(to(BOB, CAROL, DAVE));

    const again = { artifactId: id, audience: ORG_AUDIENCE };
    for (const expected of [to(BOB, DAVE), []]) {
      await did(ALICE, 'updateAudience', again, 'desktop-key', 'same');
      expect(await emailed()).toEqual(expected);
    }
    const { id: unsaved } = await publish(ALICE, PRIVATE);
    mockFailAfterRun.on = true;
    await expect(move(ALICE, unsaved, teamB)).rejects.toThrow('commit failed');
    mockFailAfterRun.on = false;
    await revise(id, HTML);
    const { grant } = await did(ALICE, 'grant.create', {
      artifactId: id,
      ...automation('a1'),
    });
    const { id: uploadId } = await upload(
      ALICE,
      HTML,
      revisionOf(id, grant.id),
    );
    await did(ALICE, 'republish', {
      artifactId: id,
      grantId: grant.id,
      uploadId,
      automationId: 'a1',
    });
    await did(ALICE, 'setPublic', { artifactId: id, public: true });
    await takeDown(DAVE, id);
    await restore(DAVE, id);
    expect(await emailed()).toEqual([]);
  });

  it('skip people who opted out or can’t open it', async () => {
    const extra: [number, Params][] = [
      [41, { status: 'INACTIVE' }],
      [42, { isServiceAccount: true }],
      [43, { isAnonymous: true }],
      [44, { artifactShareEmailsEnabled: false }],
      [45, { email: '' }],
      [47, {}],
    ];
    for (const [id, fields] of extra) {
      fakeStore.addUser({ id, ...fields });
      if (id !== 47) fakeStore.addMember(ORG, id);
      fakeStore.t.organizationTeamUser.push({
        organizationTeamId: TEAM,
        userId: id,
      });
    }
    fakeStore.addMember(ORG, BOB);
    await publish(ALICE, TEAM_AUDIENCE);
    expect(await emailed()).toEqual(to(BOB));
    await publish(ALICE, ORG_AUDIENCE);
    expect(await emailed()).toEqual(to(BOB, CAROL, DAVE));
  });

  it('are turned off and on from a browser or a desktop', async () => {
    const setting = async (
      { GET, PATCH }: typeof sessionPreference | typeof v1Preference,
      headers: Record<string, string>,
      body?: string,
    ) => {
      const response = await (body === undefined ? GET : PATCH)(
        new Request('https://example.com/x', {
          method: body === undefined ? 'GET' : 'PATCH',
          headers: { ...headers, 'content-type': 'application/json' },
          body,
        }),
      );
      return response.status === 200
        ? (await response.json()).enabled
        : response.status;
    };
    const desktop = [
      v1Preference,
      { authorization: `Bearer key-${BOB}` },
    ] as const;
    const browser = [sessionPreference, as(BOB)] as const;
    expect(await setting(...desktop)).toBe(true);
    expect(await setting(...desktop, '{"enabled":false}')).toBe(false);
    expect(await setting(...browser)).toBe(false);
    expect(await setting(...browser, '{"enabled":"no"}')).toBe(400);
    expect(await setting(...desktop, '{nope')).toBe(400);
    await publish(ALICE, TEAM_AUDIENCE);
    expect(await emailed()).toEqual([]);
    expect(await setting(...browser, '{"enabled":true}')).toBe(true);
    await publish(ALICE, TEAM_AUDIENCE);
    expect(await emailed()).toEqual(to(BOB));
  });

  describe('sent after the share', () => {
    const noticeFor = (artifactId: string): SharedArtifactShareNotice => {
      const row = rowOf(artifactId);
      return {
        artifactId,
        actorUserId: ALICE,
        newOwner: shareNoticeOwnerOf({
          ownerType: row.ownerType,
          ownerUserId: row.ownerUserId,
          ownerOrganizationTeamId: row.ownerOrganizationTeamId,
          ownerOrganizationId: row.ownerOrganizationId,
          governingOrganizationId: row.governingOrganizationId,
        }),
        previousOwner: null,
      };
    };

    it('reach everyone in a large organization, past one that fails', async () => {
      for (const id of [50, 51, 52, 53]) {
        fakeStore.addUser({ id });
        fakeStore.addMember(ORG, id);
      }
      mockRejectEmail.add(address(CAROL));
      const { id } = await publish(ALICE, ORG_AUDIENCE);
      const reached = to(BOB, DAVE, 50, 51, 52, 53);
      expect(await emailed()).toEqual(reached);
      const counts = await deliverSharedArtifactShared(noticeFor(id), {
        pageSize: 2,
      });
      expect(counts).toMatchObject({ sent: 6, failed: 1 });
      expect(await emailed()).toEqual(reached);
    });

    it.each<[string, (id: string) => unknown]>([
      ['taken down', (id) => takeDown(DAVE, id)],
      ['unshared', (id) => did(ALICE, 'unshare', { artifactId: id })],
      ['moved again', (id) => move(ALICE, id, TEAM_AUDIENCE)],
      [
        'in a deleted organization',
        () =>
          Object.assign(
            fakeStore.t.organization.find((o) => o.id === ORG) ?? {},
            { deletedAt: new Date() },
          ),
      ],
    ])('stay unsent once the artifact is %s', async (_name, change) => {
      const { id } = await publish(ALICE, ORG_AUDIENCE);
      const notice = noticeFor(id);
      await change(id);
      await emails();
      expect((await deliverSharedArtifactShared(notice)).sent).toBe(0);
      expect(await emailed()).toEqual([]);
    });

    it('read sensibly without a name or title, and with a very long one', async () => {
      const { id } = await publish(ALICE, TEAM_AUDIENCE);
      await emails();
      Object.assign(fakeStore.t.user.find((u) => u.id === ALICE) ?? {}, {
        name: '   ',
      });
      const sentFor = async (title: string) => {
        rowOf(id).title = title;
        await deliverSharedArtifactShared(noticeFor(id));
        return (await emails())[0]?.data;
      };
      expect(await sentFor('')).toMatchObject({
        sharerName: 'A teammate',
        artifactTitle: 'Untitled',
      });
      expect((await sentFor('x'.repeat(300)))?.artifactTitle).toHaveLength(256);
    });
  });
});

describe('sharing with people by email', () => {
  const NOBODY = 'nobody@example.com';
  const add = (artifactId: string, ...emails: string[]) =>
    did(ALICE, 'viewer.add', { artifactId, emails });
  const remove = (artifactId: string, personId: string) =>
    did(ALICE, 'viewer.remove', { artifactId, personId });
  const reasons = (answer: { refused: { email: string; reason: string }[] }) =>
    answer.refused.map(({ email, reason }) => `${email}: ${reason}`);
  const emailsOf = (answer: { people: { email: string }[] }) =>
    answer.people.map(({ email }) => email).sort();
  const profiles = async (artifactId: string) => {
    const { people } = await did(ALICE, 'viewer.list', { artifactId });
    return Object.fromEntries(
      people.map((p: { email: string; profile?: unknown }) => [
        p.email,
        p.profile,
      ]),
    );
  };

  it('is for managers, who all see the same list', async () => {
    const { id: artifactId } = await publish(ALICE, TEAM_AUDIENCE);
    const personId = uuidFor('u', 998);
    const emails = [address(CAROL)];
    for (const user of [BOB, CAROL, EVE, PAT])
      expect([
        await denied(user, 'viewer.list', { artifactId }),
        await denied(user, 'viewer.add', { artifactId, emails }),
        await denied(user, 'viewer.remove', { artifactId, personId }),
      ]).toEqual([NONE, NONE, NONE]);
    const added = await did(DAVE, 'viewer.add', { artifactId, emails });
    expect(added).toEqual({
      people: [
        {
          id: expect.any(String),
          email: address(CAROL),
          addedAt: expect.any(String),
          invitedBy: { userId: uuidFor('u', DAVE), name: `User ${DAVE}` },
        },
      ],
      maxPeople: 50,
      refused: [],
    });
    const { people, maxPeople } = added;
    expect(await did(ALICE, 'viewer.list', { artifactId })).toEqual({
      people,
      maxPeople,
    });
  });

  it('refuses each bad address on its own, and adds a repeated one once', async () => {
    const { id } = await publish(ALICE, TEAM_AUDIENCE);
    await emails();
    const answer = await add(
      id,
      address(CAROL),
      ' User1@Example.com ',
      'not-an-email',
      'USER3@example.com',
      address(EVE),
      NOBODY,
    );
    expect(reasons(answer)).toEqual([
      'User1@Example.com: self',
      'not-an-email: invalid',
      `${address(EVE)}: outsideOrganization`,
      `${NOBODY}: outsideOrganization`,
    ]);
    expect(emailsOf(answer)).toEqual([address(CAROL)]);
    expect(await emailed()).toEqual([address(CAROL)]);
    expect(await add(id, address(CAROL))).toEqual({ ...answer, refused: [] });
    expect(await emailed()).toEqual([]);
  });

  it('opens it for that person at once, only as a reader, until they are removed or it is taken down', async () => {
    const { id } = await publish(ALICE, TEAM_AUDIENCE);
    const seen = async () => [
      await roleOf(CAROL, id),
      ...(await statuses(id, [as(CAROL), {}])),
      ...(await list(CAROL, 'sharedWithMe')),
    ];
    expect(await seen()).toEqual([NONE, 404, 404]);
    const [person] = (await add(id, address(CAROL))).people;
    expect(await seen()).toEqual(['reads', 200, 404, id]);
    await takeDown(DAVE, id);
    expect(await seen()).toEqual([NONE, 404, 404]);
    await restore(DAVE, id);
    expect(await remove(id, person.id)).toMatchObject({
      removed: true,
      people: [],
    });
    expect(await seen()).toEqual([NONE, 404, 404]);
    expect((await remove(id, person.id)).removed).toBe(false);
  });

  it('invites them by email, and shows who they are only once they open it', async () => {
    const { id } = await publish(ALICE, PRIVATE);
    const { people } = await add(id, address(EVE), NOBODY);
    expect(people).toHaveLength(2);
    expect(fakeStore.t.sharedArtifactGrant[0]?.acceptedAt).toBeNull();
    for (const person of people)
      expect(Object.keys(person).sort()).toEqual([
        'addedAt',
        'email',
        'id',
        'invitedBy',
      ]);
    const sent = await emails();
    expect(sent.map(({ to }) => to).sort()).toEqual(
      [address(EVE), NOBODY].sort(),
    );
    for (const { to, templateKey, businessKey, data, event } of sent) {
      const existingAccount = to === address(EVE);
      expect(templateKey).toBe('shared-artifact-invite');
      const person = people.find((p: { email: string }) => p.email === to);
      expect(businessKey).toBe(`shared-artifact-invite:${person?.id}`);
      expect(Object.keys(data)).toEqual([
        ...SHARED_ARTIFACT_INVITE_EMAIL_FIELDS,
      ]);
      expect(data).toEqual({
        inviterName: `User ${ALICE}`,
        inviterEmail: address(ALICE),
        artifactTitle: 'Report',
        organizationName: null,
        sharePath: sharedArtifactSharePath(id),
        existingAccount,
      });
      const { subject, html } = await createEmailRenderer({
        brandDisplayName: 'Canopy',
        publicBaseUrl: 'https://example.com',
        subjectPrefix: null,
      }).render(event);
      expect(subject).toBe(
        `User ${ALICE} (${address(ALICE)}) shared Report with you`,
      );
      expect(html).toContain(
        `https://example.com${sharedArtifactSharePath(id)}`,
      );
      expect(html).toContain(
        existingAccount ? 'Open artifact' : 'Sign up and open',
      );
    }
    expect(await roleOf(EVE, id)).toBe('reads');
    const accepted = fakeStore.t.sharedArtifactGrant[0]?.acceptedAt;
    expect(accepted).toBeInstanceOf(Date);
    await roleOf(EVE, id);
    expect(fakeStore.t.sharedArtifactGrant[0]?.acceptedAt).toBe(accepted);
    expect(await profiles(id)).toEqual({
      [address(EVE)]: { name: `User ${EVE}`, external: false },
      [NOBODY]: undefined,
    });
  });

  it('is claimed at sign-up only by the one account that verified the address', async () => {
    const { id } = await publish(ALICE, PRIVATE);
    const NEW = 'new@example.com';
    const [invite] = (await add(id, NEW)).people;
    const [unverified, second, third] = [7, 8, 9];
    fakeStore.addUser({ id: unverified, email: NEW, emailVerified: false });
    for (const user of [second, third]) {
      fakeStore.addUser({ id: user });
      fakeStore.addVerifiedEmail(user, NEW);
    }
    const openTo = async () => {
      const users: number[] = [];
      for (const user of [unverified, second, third])
        if ((await list(user, 'sharedWithMe')).includes(id)) users.push(user);
      return users;
    };
    expect(await openTo()).toEqual([]);
    fakeStore.t.userVerifiedEmail = fakeStore.t.userVerifiedEmail.filter(
      (v) => v.userId !== third,
    );
    expect(await openTo()).toEqual([second]);
    expect(await roleOf(second, id)).toBe('reads');
    expect(await roleOf(third, id)).toBe(NONE);
    const { people } = await did(ALICE, 'viewer.list', { artifactId: id });
    expect(people).toEqual([
      { ...invite, profile: { name: 'User 8', external: false } },
    ]);
  });

  it('reaches outside the organization only while it allows that', async () => {
    const { id } = await publish(ALICE, TEAM_AUDIENCE);
    expect(reasons(await add(id, address(EVE)))).toEqual([
      `${address(EVE)}: outsideOrganization`,
    ]);
    setOrgPublic(true);
    expect(reasons(await add(id, address(EVE), address(CAROL)))).toEqual([]);
    const [reads, hidden] = [
      ['reads', 'reads', [id]],
      [NONE, 'reads', []],
    ];
    const seen = async () => [
      await roleOf(EVE, id),
      await roleOf(CAROL, id),
      await list(EVE, 'sharedWithMe'),
    ];
    expect(await seen()).toEqual(reads);
    expect(await profiles(id)).toEqual({
      [address(EVE)]: { name: `User ${EVE}`, external: true },
      [address(CAROL)]: { name: `User ${CAROL}`, external: false },
    });
    setOrgPublic(false);
    expect(await seen()).toEqual(hidden);
    setOrgPublic(true);
    expect(await seen()).toEqual(reads);
  });

  it('spends one hourly limit with live share, and doesn’t email the same person twice a day', async () => {
    const { id } = await publish(ALICE, PRIVATE);
    const attempts = fakeStore.t.liveShareInviteAttempt;
    const spend = (normalizedEmail: string) =>
      attempts.push({
        id: fakeStore.id(),
        ownerUserId: ALICE,
        normalizedEmail,
        surface: 'LIVE_SHARE',
        createdAt: new Date(),
      });
    for (let i = 0; i < 48; i += 1) spend(`live${i}@example.com`);
    spend(address(CAROL));
    const answer = await add(id, address(CAROL), 'later@example.com');
    expect(emailsOf(answer)).toEqual([address(CAROL)]);
    expect(reasons(answer)).toEqual(['later@example.com: rateLimited']);
    expect(await emailed()).toEqual([address(CAROL)]);
    await remove(id, answer.people[0].id);
    expect(reasons(await add(id, address(CAROL)))).toEqual([
      `${address(CAROL)}: rateLimited`,
    ]);
    for (const row of fakeStore.t.liveShareInviteAttempt)
      row.createdAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    expect(emailsOf(await add(id, address(CAROL)))).toEqual([address(CAROL)]);
    expect(await emailed()).toEqual([]);
    const other = await publish(ALICE, PRIVATE);
    await add(other.id, address(CAROL));
    expect(await emailed()).toEqual([address(CAROL)]);
  });

  it('sends again only the invitation that didn’t go out', async () => {
    const { id } = await publish(ALICE, PRIVATE);
    mockRejectEmail.add(NOBODY);
    const both = [address(CAROL), NOBODY];
    for (const reached of [[address(CAROL)], [NOBODY], []]) {
      const answer = await add(id, ...both);
      expect([emailsOf(answer), reasons(answer)]).toEqual([both.sort(), []]);
      expect(await emailed()).toEqual(reached);
      mockRejectEmail.clear();
    }
  });

  it('holds 50 people', async () => {
    const { id } = await publish(ALICE, PRIVATE);
    const batch = (from: number) =>
      Array.from({ length: 10 }, (_, i) => `p${from + i}@example.com`);
    for (const from of [0, 10, 20, 30, 40])
      expect(reasons(await add(id, ...batch(from)))).toEqual([]);
    const full = await add(id, 'p50@example.com', 'p0@example.com');
    expect(reasons(full)).toEqual(['p50@example.com: limit']);
    expect(full.people).toHaveLength(50);
  });
});

describe('live artifacts', () => {
  const DOMAIN = 'live.example.test';
  const TOKEN_SECRET = 't'.repeat(48);
  const GATEWAY_SECRET = 'g'.repeat(48);
  const [DEVICE, OTHER_DEVICE] = ['A'.repeat(22), 'B'.repeat(22)];
  const connection = (n: number) => `9a000000-0000-4000-8000-00000000000${n}`;
  const LIVE_ENV = {
    CANOPY_LIVE_ARTIFACT_SHARE_DOMAIN: DOMAIN,
    ARTIFACT_GATEWAY_TOKEN_SECRET: TOKEN_SECRET,
    ARTIFACT_GATEWAY_ACCESS_SECRET: GATEWAY_SECRET,
    CANOPY_ARTIFACT_GATEWAY_INTERNAL_URL: 'http://gateway.internal',
  };
  const OFF = 'CANOPY_LIVE_ARTIFACTS_DISABLED';
  const DISABLED = 'failed_precondition live.disabled';
  const NOT_LIVE = 'failed_precondition live.notLive';
  const NO_CONTENT = 'failed_precondition live.noContent';
  const OFFLINE = 'failed_precondition live.notConnected';
  const OTHER_COMPUTER = 'failed_precondition live.otherComputer';
  const TOO_MANY = 'resource_exhausted live.tooMany';
  const secretBytes = new TextEncoder().encode(TOKEN_SECRET);
  const revoked: unknown[] = [];
  let gateway: jest.SpyInstance;

  beforeEach(() => {
    Object.assign(process.env, LIVE_ENV);
    for (const id of PEOPLE) mockLiveFlag.users.add(uuidFor('u', id));
    revoked.length = 0;
    gateway = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (url, init) => {
        expect(String(url)).toBe(
          `http://gateway.internal${LIVE_ARTIFACT_GATEWAY_REVOKE_PATH}`,
        );
        expect(new Headers(init?.headers).get('authorization')).toBe(
          `Bearer ${GATEWAY_SECRET}`,
        );
        const { artifactIds, reason } = LiveArtifactRevokeRequestSchema.parse(
          JSON.parse(String(init?.body)),
        );
        revoked.push([...artifactIds, reason]);
        return new Response(null, { status: 204 });
      });
  });
  afterEach(() => {
    gateway.mockRestore();
    for (const name of [...Object.keys(LIVE_ENV), OFF])
      delete process.env[name];
  });

  const app = (port = 5173, taskId = 'task-1') => ({
    type: 'localPort',
    workspace: { kind: 'project', projectId: 'project-1', taskId },
    port,
  });
  const share = (
    userId: number,
    audience: Audience,
    port?: number,
    extra: Params = {},
    client?: Client,
  ) =>
    call(
      userId,
      'live.create',
      {
        deviceId: DEVICE,
        source: app(port),
        title: 'Dashboard',
        audience,
        ...extra,
      },
      client,
    );
  const shareOk = async (...args: Parameters<typeof share>) => {
    const outcome = await share(...args);
    if (!outcome.ok) throw new Error(refusalOf(outcome));
    return outcome.result.artifact;
  };
  const live = (userId: number, op: Op, artifactId: string, params?: Params) =>
    did(userId, op, { artifactId, includeLive: true, ...params });
  const spam = { action: { type: 'take_down', reason: 'spam' } };

  const fromGateway = (path: string, body: unknown, secret = GATEWAY_SECRET) =>
    (path === LIVE_ARTIFACT_PRESENCE_PATH
      ? handleLiveArtifactPresence
      : handleLiveArtifactAccessCheck)(
      new Request(`https://example.com${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${secret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
    );
  async function report(
    artifactId: string,
    { state = 'connected', by = 1, at = new Date() } = {},
  ): Promise<boolean> {
    const response = await fromGateway(LIVE_ARTIFACT_PRESENCE_PATH, {
      reports: [
        {
          artifactId,
          connectionId: connection(by),
          state,
          at: at.toISOString(),
        },
      ],
    });
    return (await response.json()).results[0].serve;
  }
  async function check(
    artifactId: string,
    viewerSessionId: string,
    redeem = false,
  ): Promise<string> {
    const response = await fromGateway(LIVE_ARTIFACT_ACCESS_CHECK_PATH, {
      checks: [{ artifactId, viewerSessionId, ...(redeem && { redeem }) }],
    });
    const [result] = (await response.json()).results;
    return result.allowed ? 'allowed' : result.reason;
  }
  const askForCode = (
    artifactId: string,
    headers: Record<string, string> = { 'sec-fetch-site': 'same-origin' },
  ) =>
    handleLiveArtifactViewerCode(
      new Request(`https://example.com${LIVE_ARTIFACT_VIEWER_CODE_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...from('203.0.113.9'),
          ...headers,
        },
        body: JSON.stringify({ artifactId }),
      }),
    );
  async function code(
    viewer: number | null,
    artifactId: string,
  ): Promise<Outcome> {
    if (viewer !== null)
      return call(viewer, 'live.viewerCode', { artifactId }, 'browser');
    const { result, error } = await (await askForCode(artifactId)).json();
    return error ? { ok: false, error } : { ok: true, result };
  }
  const noCode = async (viewer: number | null, artifactId: string) =>
    refusalOf(await code(viewer, artifactId));
  async function sessionOf(outcome: Outcome): Promise<string> {
    if (!outcome.ok) throw new Error(refusalOf(outcome));
    const verified = await verifyLiveArtifactViewerCode(
      outcome.result.handoff.code,
      secretBytes,
      Date.now(),
    );
    if (!verified.ok) throw new Error(verified.reason);
    return verified.claims.sid;
  }
  async function enter(viewer: number | null, artifactId: string) {
    const session = await sessionOf(await code(viewer, artifactId));
    expect(await check(artifactId, session, true)).toBe('allowed');
    return session;
  }
  const sessionRow = (id: string) =>
    fakeStore.t.sharedArtifactLiveViewerSession.find(
      (s) => s.externalId === id,
    ) ?? {};
  const sourceRow = (artifactId: string) =>
    fakeStore.t.sharedArtifactLiveSource.find(
      (s) => s.artifactId === rowOf(artifactId).id,
    ) ?? {};

  it('shares one link per app, and shows where it runs only to the computer’s owner', async () => {
    const { id, ...shared } = await shareOk(ALICE, TEAM_AUDIENCE);
    expect(shared).toMatchObject({
      kind: 'live',
      shareScope: 'team',
      live: {
        connected: false,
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
    expect(rowOf(id)).toMatchObject({
      latestRevisionNumber: 0,
      bytesUsed: BigInt(0),
    });
    const again = await share(ALICE, ORG_AUDIENCE, 5173, { title: 'Renamed' });
    expect(again).toMatchObject({
      ok: true,
      result: {
        created: false,
        artifact: { id, title: 'Dashboard', shareScope: 'team' },
      },
    });
    expect(events()).toEqual(['PUBLISHED:TEAM']);
    expect(await emailed()).toEqual(to(BOB));
    expect(await roleOf(ALICE, id)).toBe(NONE);
    expect(await list(ALICE, 'mine')).toEqual([]);
    expect(await list(ALICE, 'mine', { includeLive: true })).toEqual([id]);
    const inBrowser = await did(
      ALICE,
      'get',
      { artifactId: id, includeLive: true },
      'browser',
    );
    expect(inBrowser.artifact.live).toEqual({
      connected: false,
      lastConnectedAt: null,
      publicLinkOffForInactivityAt: null,
      servedByCaller: true,
    });
    const { artifact } = await live(BOB, 'get', id);
    expect(artifact.live.servedByCaller).toBe(false);
    expect(artifact.live.source).toBeUndefined();
    for (const elsewhere of [
      { deviceId: OTHER_DEVICE },
      { source: app(5173, 'task-2') },
    ])
      expect(await share(ALICE, PRIVATE, 5173, elsewhere)).toMatchObject({
        result: { created: true },
      });
  });

  it('follows its app to another port, for its own computer only', async () => {
    const { id } = await shareOk(ALICE, TEAM_AUDIENCE);
    await shareOk(ALICE, PRIVATE, 4000);
    const page = await publish(ALICE, TEAM_AUDIENCE);
    const repoint = (user: number, params: Params = {}) =>
      call(user, 'live.repoint', {
        artifactId: id,
        deviceId: DEVICE,
        port: 3000,
        ...params,
      });
    const moved = await repoint(ALICE);
    expect(moved).toMatchObject({
      result: { artifact: { id, live: { source: { port: 3000 } } } },
    });
    expect(await repoint(ALICE)).toEqual(moved);
    for (const [user, params, answer] of [
      [BOB, {}, NONE],
      [DAVE, {}, NONE],
      [ALICE, { deviceId: OTHER_DEVICE }, OTHER_COMPUTER],
      [ALICE, { port: 4000 }, 'already_exists live.portInUse'],
      [ALICE, { artifactId: page.id }, NOT_LIVE],
    ] as const)
      expect(refusalOf(await repoint(user, params))).toBe(answer);
  });

  it('lets only the serving computer connect', async () => {
    const { id } = await shareOk(ALICE, TEAM_AUDIENCE);
    const page = await publish(ALICE, TEAM_AUDIENCE);
    const connect = (user: number, params: Params = {}) =>
      call(user, 'live.connectorToken', {
        artifactId: id,
        deviceId: DEVICE,
        ...params,
      });
    const granted = await connect(ALICE);
    if (!granted.ok) throw new Error(refusalOf(granted));
    const { token, connectUrl } = granted.result.connector;
    expect(connectUrl).toBe(`wss://${DOMAIN}/v1/connect`);
    expect(
      await verifyLiveArtifactConnectorToken(token, secretBytes, Date.now()),
    ).toMatchObject({ ok: true, claims: { aid: id, did: DEVICE } });
    expect(
      await verifyLiveArtifactViewerCode(token, secretBytes, Date.now()),
    ).toMatchObject({ ok: false });
    for (const [user, params, answer] of [
      [BOB, {}, NONE],
      [DAVE, {}, NONE],
      [ALICE, { deviceId: OTHER_DEVICE }, OTHER_COMPUTER],
      [ALICE, { artifactId: page.id }, NOT_LIVE],
    ] as const)
      expect(refusalOf(await connect(user, params))).toBe(answer);
    await takeDown(DAVE, id);
    process.env[OFF] = '1';
    expect(refusalOf(await connect(ALICE))).toBe(DISABLED);
    delete process.env[OFF];
    await live(DAVE, 'takedown', id, spam);
    expect(refusalOf(await connect(ALICE))).toBe(TAKEN_DOWN);
  });

  it('is shared from an allowed desktop only, within every switch and limit', async () => {
    mockLiveFlag.users.delete(uuidFor('u', ALICE));
    expect(refusalOf(await share(ALICE, PRIVATE))).toBe(DISABLED);
    mockLiveFlag.users.add(uuidFor('u', ALICE));
    expect(refusalOf(await share(ALICE, PRIVATE, 1, {}, 'browser'))).toBe(
      'capability_unavailable',
    );
    expect(refusalOf(await share(ALICE, PRIVATE, 1, {}, 'agent-chat'))).toMatch(
      /capability_unavailable|permission_denied/,
    );
    process.env[OFF] = '1';
    expect(refusalOf(await share(ALICE, PRIVATE))).toBe(DISABLED);
    delete process.env[OFF];
    delete process.env.CANOPY_LIVE_ARTIFACT_SHARE_DOMAIN;
    expect(refusalOf(await share(ALICE, PRIVATE))).toBe(DISABLED);
    process.env.CANOPY_LIVE_ARTIFACT_SHARE_DOMAIN = DOMAIN;
    process.env[SWITCHES[0]] = '1';
    expect(refusalOf(await share(ALICE, PRIVATE))).toBe(
      'failed_precondition publicationDisabled',
    );
    delete process.env[SWITCHES[0]];
    expect(
      refusalOf(await share(ALICE, ORG_AUDIENCE, 1, { public: true })),
    ).toBe(NO_PUBLIC);
    expect(fakeStore.t.sharedArtifact).toEqual([]);

    for (let port = 7001; port <= 7020; port += 1)
      await shareOk(ALICE, PRIVATE, port);
    expect(refusalOf(await share(ALICE, PRIVATE, 7021))).toBe(TOO_MANY);
    for (let id = 80_000; id < 80_100; id += 1)
      fakeStore.t.sharedArtifact.push({
        id,
        externalId: uuidFor('u', id),
        kind: 'LIVE',
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: ORG,
        governingOrganizationId: ORG,
      });
    expect(refusalOf(await share(BOB, ORG_AUDIENCE))).toBe(TOO_MANY);
    const { id: artifactId } = await shareOk(BOB, PRIVATE);
    expect(
      await denied(BOB, 'updateAudience', {
        artifactId,
        audience: ORG_AUDIENCE,
        includeLive: true,
      }),
    ).toBe(TOO_MANY);
  });

  it('opens for the people it is shared with while online, and never for the platform', async () => {
    setOrgPublic(true);
    const team = await shareOk(ALICE, TEAM_AUDIENCE);
    const org = await shareOk(ALICE, ORG_AUDIENCE, 5174);
    const open = await shareOk(ALICE, PRIVATE, 5175, { public: true });
    expect(await noCode(BOB, team.id)).toBe(OFFLINE);
    const viewers = [...PEOPLE, null];
    for (const [{ id }, opens] of [
      [team, [ALICE, BOB, DAVE]],
      [org, [ALICE, BOB, CAROL, DAVE]],
      [open, viewers],
    ] as const) {
      expect(await report(id)).toBe(true);
      for (const viewer of viewers) {
        const allowed = opens.some((one) => one === viewer);
        if (allowed) await enter(viewer, id);
        else expect([viewer, await noCode(viewer, id)]).toEqual([viewer, NONE]);
      }
    }
    await read(open.id);
    expect(rowOf(open.id).viewCount).toBe(viewers.length - 1);
    expect(rowOf(team.id).viewCount).toBe(1);
    setStatus(ALICE, 'INACTIVE');
    for (const viewer of [EVE, null])
      expect(await noCode(viewer, open.id)).toBe(NONE);
    setStatus(ALICE, 'ACTIVE');
    expect(await denied(BOB, 'live.viewerCode', { artifactId: team.id })).toBe(
      'capability_unavailable',
    );
    const page = await publish(ALICE, TEAM_AUDIENCE);
    expect(await noCode(BOB, page.id)).toBe(NOT_LIVE);
  });

  it('opens for a person added by email, and shuts them out when removed', async () => {
    const { id } = await shareOk(ALICE, TEAM_AUDIENCE);
    await report(id);
    expect(await noCode(CAROL, id)).toBe(NONE);
    await did(ALICE, 'viewer.add', {
      artifactId: id,
      emails: [address(CAROL), address(BOB)],
    });
    const [carols, bobs] = [await enter(CAROL, id), await enter(BOB, id)];
    expect(
      fakeStore.t.sharedArtifactGrant.map((grant) => grant.acceptedAt),
    ).toEqual([expect.any(Date), expect.any(Date)]);
    const { people } = await did(ALICE, 'viewer.list', { artifactId: id });
    for (const { id: personId } of people)
      await did(ALICE, 'viewer.remove', { artifactId: id, personId });
    expect(people).toHaveLength(2);
    expect(sessionRow(carols).endedAt).toBeInstanceOf(Date);
    expect(sessionRow(bobs).endedAt).toBeNull();
    expect([await check(id, carols), await check(id, bobs)]).toEqual([
      'ended',
      'allowed',
    ]);
    expect(await noCode(CAROL, id)).toBe(NONE);
  });

  it('opens once per code, for a minute, for that app only', async () => {
    const { id } = await shareOk(ALICE, TEAM_AUDIENCE);
    const { id: other } = await shareOk(ALICE, TEAM_AUDIENCE, 5174);
    await report(id);
    await report(other, { by: 2 });
    const issued = await code(BOB, id);
    const session = await sessionOf(issued);
    if (!issued.ok) return;
    const { origin, expiresAt } = issued.result.handoff;
    expect(origin).toBe(`https://${id}.${DOMAIN}`);
    expect(Date.parse(expiresAt) - Date.now()).toBeLessThanOrEqual(60_000);
    expect(await check(id, session)).toBe('ended');
    expect(await check(other, session, true)).toBe('ended');
    expect(await check(id, session, true)).toBe('allowed');
    expect(await check(id, session, true)).toBe('ended');
    expect(await check(other, session)).toBe('ended');
    expect(await check(uuidFor('u', 998), session)).toBe('gone');
    expect(await check(id, session)).toBe('allowed');
    const late = await sessionOf(await code(BOB, id));
    Object.assign(sessionRow(late), {
      createdAt: new Date(Date.now() - 91_000),
    });
    expect(await check(id, late, true)).toBe('ended');
  });

  it('gives codes to its own site only, and not without limit', async () => {
    const { id } = await shareOk(ALICE, TEAM_AUDIENCE);
    await report(id);
    const ask = async (headers?: Record<string, string>) =>
      (await askForCode(id, headers)).status;
    const SAME = { 'sec-fetch-site': 'same-origin' };
    const elsewhere: Record<string, string>[] = [
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' },
      { origin: 'https://evil.example' },
    ];
    for (const headers of elsewhere)
      expect(await ask({ ...headers, ...as(BOB) })).toBe(403);
    expect(await ask({ ...SAME, ...KEY_FOR_BOB })).toBe(404);
    expect(await ask({ ...SAME, 'content-type': 'text/plain' })).toBe(400);
    expect(await ask({ ...SAME, ...as(BOB) })).toBe(200);
    for (let n = 0; n < 30; n += 1) expect(await ask()).toBe(404);
    expect(await ask()).toBe(429);
    expect(await ask({ ...SAME, ...as(BOB) })).toBe(200);
    for (let n = 0; n < 30; n += 1)
      rateLimits.liveArtifactViewerCodeUserLimiter.consume(`user:${BOB}`);
    expect(await ask({ ...SAME, ...as(BOB) })).toBe(429);
    for (let n = 0; n < 300; n += 1)
      rateLimits.liveArtifactViewerCodeArtifactLimiter.consume(
        `artifact:${id}`,
      );
    expect(await ask({ ...SAME, ...as(ALICE) })).toBe(429);
    rateLimits.liveArtifactViewerCodeArtifactLimiter.reset();

    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    const crowd = (
      redeemedAt: Date | null,
      lastCheckedAt: Date | null,
      createdAt: Date,
    ) => {
      for (let n = 0; n < 1_000; n += 1)
        fakeStore.t.sharedArtifactLiveViewerSession.push({
          id: fakeStore.id(),
          externalId: uuidFor('u', 90_000 + n),
          artifactId: rowOf(id).id,
          viewerUserId: null,
          redeemedAt,
          lastCheckedAt,
          endedAt: null,
          createdAt,
        });
    };
    crowd(null, null, ago(2));
    crowd(ago(30), ago(5), ago(30));
    expect(await noCode(ALICE, id)).toBe('allowed');
    crowd(ago(30), ago(1), ago(30));
    expect(await noCode(ALICE, id)).toBe('resource_exhausted');
  });

  it('answers the gateway only, and only when asked properly', async () => {
    const { id } = await shareOk(ALICE, TEAM_AUDIENCE);
    const checks = [{ artifactId: id, viewerSessionId: uuidFor('u', 1) }];
    const asks: [string, unknown][] = [
      [LIVE_ARTIFACT_ACCESS_CHECK_PATH, { checks }],
      [
        LIVE_ARTIFACT_PRESENCE_PATH,
        {
          reports: [
            {
              artifactId: id,
              connectionId: connection(1),
              state: 'connected',
              at: new Date().toISOString(),
            },
          ],
        },
      ],
    ];
    for (const [path, body] of asks) {
      for (const secret of ['', 'g'.repeat(47), `${GATEWAY_SECRET}x`])
        expect((await fromGateway(path, body, secret)).status).toBe(401);
      expect((await fromGateway(path, { nope: 1 })).status).toBe(400);
      expect((await fromGateway(path, body)).status).toBe(200);
    }
  });

  it.each<
    [
      string,
      (id: string) => unknown,
      { viewer: string; serve: boolean; again?: string },
      ((id: string) => unknown) | null,
    ]
  >([
    [
      'it is narrowed past the viewer',
      (id) => live(ALICE, 'updateAudience', id, { audience: PRIVATE }),
      { viewer: 'noAccess', serve: true, again: 'ended' },
      (id) => live(ALICE, 'updateAudience', id, { audience: TEAM_AUDIENCE }),
    ],
    [
      'the viewer leaves the team',
      () => leaveTeam(BOB),
      { viewer: 'noAccess', serve: true },
      null,
    ],
    [
      'the person serving it leaves the team',
      () => leaveTeam(ALICE),
      { viewer: 'gone', serve: false },
      null,
    ],
    [
      'the account serving it is disabled',
      () => setStatus(ALICE, 'INACTIVE'),
      { viewer: 'gone', serve: false, again: 'ended' },
      () => setStatus(ALICE, 'ACTIVE'),
    ],
    [
      'live artifacts are switched off',
      () => (process.env[OFF] = 'true'),
      { viewer: 'disabled', serve: false, again: 'allowed' },
      () => delete process.env[OFF],
    ],
    [
      'it is taken down',
      (id) => live(DAVE, 'takedown', id, spam),
      { viewer: 'ended', serve: false, again: 'ended' },
      (id) => live(DAVE, 'takedown', id, { action: { type: 'restore' } }),
    ],
    [
      'it is unshared',
      (id) => did(ALICE, 'unshare', { artifactId: id }),
      { viewer: 'gone', serve: false },
      null,
    ],
  ])(
    'puts viewers out at the next check when %s',
    async (_name, change, after, undo) => {
      const { id } = await shareOk(ALICE, TEAM_AUDIENCE);
      await report(id);
      const session = await enter(BOB, id);
      await change(id);
      expect(await noCode(BOB, id)).not.toBe('allowed');
      expect(await check(id, session)).toBe(after.viewer);
      expect(await report(id)).toBe(after.serve);
      if (undo === null) return;
      await undo(id);
      expect(await check(id, session)).toBe(after.again);
      await report(id);
      await enter(BOB, id);
    },
  );

  it('puts link visitors out when the link closes, not the people it is shared with', async () => {
    setOrgPublic(true);
    const { id } = await shareOk(ALICE, ORG_AUDIENCE, 1, { public: true });
    await report(id);
    const enterAll = async () => [
      await enter(null, id),
      await enter(EVE, id),
      await enter(CAROL, id),
    ];
    const closings: [() => unknown, () => unknown][] = [
      [() => setOrgPublic(false), () => setOrgPublic(true)],
      [
        () => (process.env[SWITCHES[1]] = '1'),
        () => delete process.env[SWITCHES[1]],
      ],
      [
        () => live(ALICE, 'setPublic', id, { public: false }),
        () => live(ALICE, 'setPublic', id, { public: true }),
      ],
    ];
    for (const [close, reopen] of closings) {
      const sessions = await enterAll();
      await close();
      const answers: string[] = [];
      for (const session of sessions) answers.push(await check(id, session));
      expect(answers).toEqual(['noAccess', 'noAccess', 'allowed']);
      expect(await noCode(null, id)).toBe(NONE);
      await reopen();
    }
  });

  it('tells the gateway at once about an unshare or takedown, and doesn’t depend on it', async () => {
    const { id } = await shareOk(ALICE, TEAM_AUDIENCE);
    const page = await publish(ALICE, TEAM_AUDIENCE);
    await live(DAVE, 'takedown', id, spam);
    await did(ALICE, 'unshare', { artifactId: id });
    await did(ALICE, 'unshare', { artifactId: page.id });
    expect(revoked).toEqual([
      [id, 'takenDown'],
      [id, 'unshared'],
    ]);
    gateway.mockRejectedValue(new Error('connect ECONNREFUSED'));
    const { id: next } = await shareOk(ALICE, TEAM_AUDIENCE);
    expect(await did(ALICE, 'unshare', { artifactId: next })).toEqual({
      unshared: true,
    });
  });

  it('is online while its latest connection keeps reporting', async () => {
    const { id } = await shareOk(ALICE, TEAM_AUDIENCE);
    const online = async () =>
      (await live(BOB, 'get', id)).artifact.live.connected;
    const start = Date.now() - 10_000;
    const at = (ms: number) => new Date(start + ms);
    await report(id, { at: at(0) });
    await report(id, { by: 2, at: at(5_000) });
    await report(id, { by: 1, at: at(1_000) });
    await report(id, { by: 1, state: 'disconnected' });
    expect(await online()).toBe(true);
    expect(sourceRow(id).connectionId).toBe(connection(2));
    sourceRow(id).presenceSeenAt = new Date(
      Date.now() - LIVE_ARTIFACT_PRESENCE_STALE_MS - 1_000,
    );
    expect(await online()).toBe(false);
    expect(await noCode(BOB, id)).toBe(OFFLINE);
    const ended = new Date();
    await report(id, { by: 2, state: 'disconnected', at: ended });
    await report(id, { by: 2, at: new Date(ended.getTime() - 1_000) });
    expect(await online()).toBe(false);
    expect((await live(BOB, 'get', id)).artifact.live.lastConnectedAt).toEqual(
      ended.toISOString(),
    );
    fakeStore.t.sharedArtifactLiveSource = [];
    expect((await live(BOB, 'get', id)).artifact.live).toEqual({
      connected: false,
      lastConnectedAt: null,
      publicLinkOffForInactivityAt: null,
      servedByCaller: false,
    });
    expect(await noCode(BOB, id)).toBe(OFFLINE);
    expect(await report(id)).toBe(false);
  });

  it('loses its public link after 30 days offline, until its owner turns it on again', async () => {
    setOrgPublic(true);
    const old = new Date(
      Date.now() - LIVE_ARTIFACT_PUBLIC_LINK_INACTIVITY_MS - 60_000,
    );
    const recent = new Date(old.getTime() + 3_600_000);
    const make = async (port: number, isPublic: boolean, seen: Params) => {
      const { id } = await shareOk(ALICE, ORG_AUDIENCE, port, {
        public: isPublic,
      });
      Object.assign(sourceRow(id), seen);
      if (isPublic) rowOf(id).publishedAt = old;
      return id;
    };
    const offline = await make(1, true, { lastConnectedAt: old });
    const never = await make(2, true, { createdAt: old });
    const lately = await make(3, true, { lastConnectedAt: recent });
    await make(4, false, { lastConnectedAt: old });
    const page = await publish(ALICE, ORG_AUDIENCE, { link: true });
    rowOf(page.id).publishedAt = old;
    fakeStore.t.shareEvent.length = 0;
    const sweep = async (dryRun = false) =>
      (await runSharedArtifactGc({ dryRun })).live.publicLinksTurnedOff;
    const links = () =>
      fakeStore.t.sharedArtifact
        .filter((a) => a.isPublic)
        .map((a) => a.externalId);
    expect(await sweep(true)).toBe(0);
    expect(await sweep()).toBe(2);
    expect(links()).toEqual([lately, page.id]);
    expect(
      fakeStore.t.shareEvent.map((e) => [e.entityExternalId, e.actorUserId]),
    ).toEqual([
      [offline, null],
      [never, null],
    ]);
    expect(events()).toEqual(['REVOKED:PUBLIC', 'REVOKED:PUBLIC']);
    const { artifact } = await live(CAROL, 'get', offline);
    expect(artifact).toMatchObject({
      shareScope: 'organization',
      public: { enabled: false },
      live: { publicLinkOffForInactivityAt: expect.any(String) },
    });
    const on = await live(ALICE, 'setPublic', offline, { public: true });
    expect(on.artifact.live.publicLinkOffForInactivityAt).toBeNull();
    expect(await sweep()).toBe(0);
    expect(links()).toContain(offline);
  });

  it('ends viewers nothing has checked for a day, and forgets them after a week', async () => {
    const { id } = await shareOk(ALICE, TEAM_AUDIENCE);
    await report(id);
    const [idle, fresh] = [await enter(BOB, id), await enter(BOB, id)];
    const HOUR = 3_600_000;
    sessionRow(idle).lastCheckedAt = new Date(Date.now() - 25 * HOUR);
    expect((await runSharedArtifactGc()).live.viewerSessionsEnded).toBe(1);
    expect(await check(id, idle)).toBe('ended');
    expect(await check(id, fresh)).toBe('allowed');
    sessionRow(idle).endedAt = new Date(Date.now() - 8 * 24 * HOUR);
    expect((await runSharedArtifactGc()).live.viewerSessionsDeleted).toBe(1);
  });

  it('has no content to read, revise or republish, and older clients can’t change it', async () => {
    setOrgPublic(true);
    const { id } = await shareOk(ALICE, ORG_AUDIENCE, 1, { public: true });
    for (const poster of [false, true]) {
      const response = await read(id, as(BOB), { poster });
      expect(response.status).toBe(404);
      expectInert(response);
      expect(JSON.parse(response.bytes.toString())).toEqual({
        error: { code: 'core.sharedArtifact.live.noContent' },
      });
    }
    expect(refusalOf(await stage(ALICE, HTML, revisionOf(id)))).toBe(
      NO_CONTENT,
    );
    const refusals: [number, Op, Params, string][] = [
      [ALICE, 'grant.create', automation('a1'), NO_CONTENT],
      [
        ALICE,
        'republish',
        {
          grantId: uuidFor('u', 1),
          uploadId: uuidFor('u', 2),
          automationId: 'a1',
        },
        NO_CONTENT,
      ],
      [ALICE, 'setPublic', { public: false }, NONE],
      [ALICE, 'updateAudience', { audience: PRIVATE }, NONE],
      [DAVE, 'takedown', spam, NONE],
    ];
    for (const [user, op, params, answer] of refusals)
      expect([
        op,
        await denied(user, op, { artifactId: id, ...params }),
      ]).toEqual([op, answer]);
    expect(rowOf(id)).toMatchObject({ isPublic: true, takenDownAt: null });
  });

  it('is named on its public page and preview, never where it runs', async () => {
    const { id } = await shareOk(ALICE, PRIVATE, 1, { public: true });
    expect(await readSharedArtifactForPage(null, id)).toBeNull();
    const brand = resolveBrandById('canopy');
    const metadata = async (userId: number | null) => {
      const viewer = await resolveSharedArtifactReadViewer(
        userId === null ? null : accountUser(userId),
      );
      const artifact = await readAnySharedArtifactForPage(viewer, id);
      if (artifact?.kind !== 'live' || brand === null)
        throw new Error('not live');
      expect(artifact.live.source).toBeUndefined();
      const origin = new URL('https://example.com');
      return buildSharedArtifactPageMetadata({ brand, origin, artifact });
    };
    const shown = await metadata(null);
    expect(shown.openGraph?.title).toMatch(/^Dashboard/);
    expect(shown.openGraph?.description).toMatch(/^Live app shared on /);
    await live(ALICE, 'setPublic', id, { public: false });
    expect(await readAnySharedArtifactForPage(null, id)).toBeNull();
    expect((await metadata(ALICE)).openGraph?.title).not.toMatch(/Dashboard/);
    const none: string[] = [];
    expect(
      buildContentSecurityPolicy({
        nonce: 'n',
        isDev: false,
        mode: 'enforce',
        liveArtifactFormAction: liveArtifactHandoffFormAction(DOMAIN),
        contribution: {
          scriptSources: none,
          styleSources: none,
          fontSources: none,
          connectSources: none,
          connectSourcesTrailing: none,
          frameSources: none,
          formActionSources: none,
        },
      }),
    ).toContain(`form-action 'self' https://*.${DOMAIN};`);
  });

  class RouteRefusal extends Error {
    public constructor(public readonly payload: CanopyErrorPayload) {
      super('refused');
    }
  }
  const isOp = (name: string): name is Op =>
    `core.sharedArtifact.${name}` in ALL;

  function webClient(viewer: number | null) {
    const operation = async (method: string, params: unknown) => {
      const op = method.replace('core.sharedArtifact.', '');
      if (viewer === null || !isOp(op) || typeof params !== 'object')
        throw new Error(`unexpected ${method}`);
      const outcome = await call(viewer, op, { ...params }, 'browser');
      if (!outcome.ok) throw new RouteRefusal(outcome.error);
      return outcome.result;
    };
    const client = createWebSharedArtifactsClient({
      query: operation,
      instruct: operation,
      ...(viewer === null && {
        viewerCodeSignedOut: (body: unknown) =>
          postSignedOutLiveArtifactViewerCode(body, async (path, init) => {
            expect(path).toBe(LIVE_ARTIFACT_VIEWER_CODE_PATH);
            return askForCode(JSON.parse(String(init?.body)).artifactId);
          }),
      }),
      fetchContent: () => Promise.reject(new Error('no content')),
    });
    const { live: calls } = client;
    if (calls?.viewerCode === undefined) throw new Error('no live client');
    return { client, ...calls, viewerCode: calls.viewerCode };
  }
  const readLive = async (viewer: number, id: string) => {
    const artifact = AnySharedArtifactSchema.parse(
      await webClient(viewer).get(id),
    );
    if (artifact.kind !== 'live') throw new Error('not live');
    return artifact;
  };

  it('is listed, opened and reshared from the web app', async () => {
    setOrgPublic(true);
    const { id } = await shareOk(ALICE, TEAM_AUDIENCE);
    const [alice, bob] = [webClient(ALICE), webClient(BOB)];
    const visitor = webClient(null);
    const refused = (kind: string) => expect.objectContaining({ kind });
    await expect(bob.client.get(id)).rejects.toEqual(refused(NONE));
    expect((await bob.client.list({ view: 'sharedWithMe' })).artifacts).toEqual(
      [],
    );
    expect((await bob.list({ view: 'sharedWithMe' })).artifacts).toMatchObject([
      { id, kind: 'live', live: { connected: false } },
    ]);
    await expect(webClient(EVE).get(id)).rejects.toEqual(refused(NONE));
    await expect(bob.viewerCode(id)).rejects.toMatchObject({
      live: 'notConnected',
    });
    await report(id);
    const handoff = await bob.viewerCode(id);
    const origin = `https://${id}.${DOMAIN}`;
    expect(liveArtifactHandoffAction(id, handoff)).toBe(
      `${origin}${LIVE_ARTIFACT_HANDOFF_PATH}`,
    );
    expect(
      liveArtifactHandoffAction(id, { origin: origin.replace('s:', ':') }),
    ).toBeNull();
    expect(liveArtifactHandoffAction(uuidFor('u', 9), handoff)).toBeNull();

    await expect(visitor.viewerCode(id)).rejects.toEqual(refused(NONE));
    const change = { artifactId: id, idempotencyKey: 'k' };
    const opened = await alice.setPublic({ ...change, public: true });
    if (opened.kind !== 'live') throw new Error('not live');
    expect(sharedArtifactAccess(opened)).toEqual({ kind: 'public' });
    expect((await visitor.viewerCode(id)).origin).toBe(origin);
    const narrowed = await applyLiveArtifactAccess({
      client: alice.client,
      artifact: opened,
      next: { kind: 'private' },
      keys: new SharedArtifactAccessKeys(),
    });
    expect(sharedArtifactAccess(narrowed)).toEqual({ kind: 'private' });
    await alice.viewerCode(id);
    for (const other of [bob, visitor])
      await expect(other.viewerCode(id)).rejects.toEqual(refused(NONE));
    const reason = (userId?: string) =>
      sharedArtifactShareUnavailable({
        artifact: opened,
        viewer: {
          signedIn: true,
          organizationIds: [],
          ...(userId && { userId }),
        },
        personalWorkInOrganization: false,
      }).private;
    expect([
      reason(uuidFor('u', ALICE)),
      reason(uuidFor('u', DAVE)),
      reason(),
    ]).toEqual([
      undefined,
      SHARED_ARTIFACT_PANEL_COPY.justMeCreatorOnly,
      SHARED_ARTIFACT_PANEL_COPY.justMeUnknownViewer,
    ]);
  });

  it('is renamed from the web app, and keeps the name when its app is shared again', async () => {
    const { id } = await shareOk(ALICE, TEAM_AUDIENCE);
    const before = await readLive(ALICE, id);
    const change = { artifactId: id, title: 'Staging', idempotencyKey: 'r' };
    const { client } = webClient(ALICE);
    expect(await client.rename(change)).toEqual({
      ...before,
      title: 'Staging',
    });
    expect(await share(ALICE, TEAM_AUDIENCE)).toMatchObject({
      result: { created: false, artifact: { id, title: 'Staging' } },
    });
    await expect(webClient(BOB).client.rename(change)).rejects.toMatchObject({
      kind: NONE,
    });
    await live(DAVE, 'takedown', id, spam);
    await expect(
      client.rename({ ...change, idempotencyKey: 'r2' }),
    ).rejects.toMatchObject({ code: 'core.sharedArtifact.takenDown' });
  });

  it('is listed on a phone without where it runs, and has no content there', async () => {
    allowOnPhones(ALICE, BOB, EVE);
    const { id } = await shareOk(ALICE, TEAM_AUDIENCE);
    await report(id);
    for (const [user, view] of [
      [ALICE, 'mine'],
      [BOB, 'sharedWithMe'],
    ] as const) {
      const { artifacts } = (await phone(user, 'list', `view=${view}`)).json();
      const details = (await phone(user, 'artifact', id)).json();
      expect(artifacts).toHaveLength(1);
      for (const seen of [artifacts[0], details]) {
        expect(seen).toMatchObject({ id, live: { connected: true } });
        expect(seen.live.source).toBeUndefined();
      }
    }
    for (const route of ['content', 'poster'] as const) {
      const refused = await phone(BOB, route, id);
      expect([refused.status, refused.json()]).toEqual([
        404,
        { error: { code: 'core.sharedArtifact.live.noContent' } },
      ]);
    }
    expect((await phone(EVE, 'artifact', id)).status).toBe(404);
  });

  it('shows its page offline, opening or taken down, and no code in the page itself', async () => {
    const { id } = await shareOk(ALICE, TEAM_AUDIENCE);
    const { client } = webClient(BOB);
    const page = async (viewer = BOB) => {
      const props: ComponentProps<typeof SharedArtifactsHostProvider> = {
        host: {
          client,
          capabilities: { view: true, create: false },
          viewer: { signedIn: true, organizationIds: [] },
          frame: { network: 'web', openLink: () => undefined },
          resolvePdfAssets: resolveWebPdfPreviewAssets,
          absoluteUrl: (path) => `https://example.com${path}`,
          copyText: async () => true,
          signInHref: (path) => path,
          openArtifact: () => undefined,
        },
        children: createElement(SharedArtifactViewer, {
          artifactId: id,
          initialLive: await readLive(viewer, id),
        }),
      };
      return renderToStaticMarkup(
        createElement(SharedArtifactsHostProvider, props),
      );
    };
    const offline = await page();
    expect(offline).toContain(LIVE_ARTIFACT_COPY.offlineTitle);
    expect(offline).toContain('live-artifact-offline-retry');
    await report(id);
    const opening = await page();
    expect(opening).toContain(LIVE_ARTIFACT_COPY.openingLabel);
    expect(opening).toContain('role="status"');
    for (const absent of [
      'shared-artifact-more',
      'live-artifact-handoff',
      'name="code"',
      DOMAIN,
    ])
      expect(opening).not.toContain(absent);
    await live(DAVE, 'takedown', id, spam);
    expect(await page(ALICE)).toContain('shared-artifact-taken-down');
  });

  it('shows in the share panel whether the app is online, and why not', async () => {
    const { id } = await shareOk(ALICE, PRIVATE);
    const { client } = webClient(ALICE);
    type PanelProps = Parameters<typeof SharedArtifactShareDialog>[0];
    const panel = (
      artifact: NonNullable<PanelProps['subject']['artifact']>,
      liveStatus?: PanelProps['liveStatus'],
    ) =>
      renderToStaticMarkup(
        createElement(SharedArtifactShareDialog, {
          subject: { artifact },
          client,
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
            userId: uuidFor('u', ALICE),
          },
          ...(liveStatus && { liveStatus }),
        }),
      );
    const offline = await readLive(ALICE, id);
    const html = panel(offline);
    for (const shown of [
      LIVE_ARTIFACT_COPY.panelOffline,
      SHARE_PANEL_COPY.privateStatus,
      '(you)',
      'share-artifact-stop-sharing',
    ])
      expect(html).toContain(shown);
    for (const absent of ['share-artifact-audience', 'share-artifact-settings'])
      expect(html).not.toContain(absent);
    const link = {
      ...offline.live,
      publicLinkOffForInactivityAt: new Date().toISOString(),
    };
    expect(html).not.toContain(LIVE_ARTIFACT_COPY.publicLinkOffForInactivity);
    expect(panel({ ...offline, live: link })).toContain(
      LIVE_ARTIFACT_COPY.publicLinkOffForInactivity,
    );
    await report(id);
    expect(panel(await readLive(ALICE, id))).toContain(
      LIVE_ARTIFACT_COPY.panelOnline,
    );
    const status = {
      connected: false,
      port: 5173,
      offlineReason: null,
      lastConnectedAt: null,
    };
    expect(panel(offline, status)).toContain(
      LIVE_ARTIFACT_COPY.panelConnecting,
    );
    expect(panel(offline, { ...status, connected: true })).toContain(
      LIVE_ARTIFACT_COPY.panelOnline,
    );
    const stopped = panel(offline, {
      ...status,
      offlineReason: 'notListening',
      lastConnectedAt: new Date(Date.now() - 300_000).toISOString(),
    });
    expect(stopped).toContain(
      LIVE_ARTIFACT_OFFLINE_REASON_COPY.notListening(5173),
    );
    expect(stopped).toContain('Last online');
    const { artifact } = await did(ALICE, 'get', {
      artifactId: (await publish(ALICE, PRIVATE)).id,
    });
    expect(panel(artifact)).not.toContain('share-artifact-live-status');
    expect(sharedArtifactAccess(artifact)).toEqual({ kind: 'none' });
  });

  it('offers the selected organization’s teams, or none in Personal', () => {
    const [ACME, GLOBEX, PERSONAL] = [1, 2, 3].map((n) => uuidFor('o', n));
    const offered = (context: WorkspaceContext) => {
      const share = liveArtifactShareContext({
        context,
        personalOrganizationId: PERSONAL,
      });
      const state = shareAccessOptionsFor({
        loaded: {
          account: {
            connected: true,
            capabilities: ['teams-v1', 'organizations-v1'],
            hasTeam: true,
            hasOrganization: true,
            personalOrganizationId: PERSONAL,
          },
          teams: [
            { id: 'team-acme', name: 'Acme support', organizationId: ACME },
            { id: 'team-globex', name: 'Globex ops', organizationId: GLOBEX },
          ],
          organizations: [
            { id: ACME, name: 'Acme' },
            { id: GLOBEX, name: 'Globex' },
            { id: PERSONAL, name: 'Personal' },
          ],
          personal: share.context?.kind === 'personal',
        },
        offered: LIVE_ARTIFACT_SHARE_ACCESS,
        current: { kind: 'none' },
        ...(share.context && { context: share.context }),
      });
      if (state.status !== 'ready') throw new Error(state.status);
      return [
        share.publicLinkOrganizationId,
        ...state.options.map(({ access }) =>
          'target' in access ? access.target.id : access.kind,
        ),
      ];
    };
    const selected = (organizationId: string): WorkspaceContext => ({
      kind: 'organization',
      organizationId,
    });
    expect(offered(selected(ACME))).toEqual([
      ACME,
      'private',
      'team-acme',
      ACME,
      'public',
    ]);
    expect(offered(selected(GLOBEX))).toEqual([
      GLOBEX,
      'private',
      'team-globex',
      GLOBEX,
      'public',
    ]);
    for (const personal of [{ kind: 'personal' } as const, selected(PERSONAL)])
      expect(offered(personal)).toEqual([null, 'private', 'public']);
  });

  it.each([
    ['http://localhost:5173/app', 5173],
    ['http://127.0.0.1:3000', 3000],
    ['http://[::1]:8080/', 8080],
    ['http://app.localhost:4000', 4000],
    ['http://localhost/', 80],
    ['https://example.com:5173', null],
    ['file:///tmp/index.html', null],
    ['http://10.0.0.2:5173', null],
  ])('can be shared from the in-app browser at %s: port %s', (url, port) => {
    expect(liveArtifactPagePort(url)).toBe(port);
  });
});
