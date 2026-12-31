// CAN-8015: the spec-first core.sharedArtifact contract. CAN-8016 serves it
// from the web core only; until then no composed registry carries it.
import { CANOPY_INSTRUCTION_DEFINITIONS, CANOPY_QUERY_DEFINITIONS } from '..';
import {
  CORE_ARTIFACT_QUERY_DEFINITIONS,
  CORE_SHARED_ARTIFACT_INSTRUCTIONS,
  CORE_SHARED_ARTIFACT_QUERIES,
  SHARED_ARTIFACT_ERROR_CODES,
  SHARED_ARTIFACT_GRANTS,
  SharedArtifactKindSchema,
  SharedArtifactReportReasonSchema,
  SharedArtifactRevisionSchema,
  SharedArtifactSchema,
  SharedArtifactShareScopeSchema,
} from '../core';
import {
  MAX_SHARED_ARTIFACT_AUTOMATION_ID_LENGTH,
  MAX_SHARED_ARTIFACT_AUTOMATION_LABEL_LENGTH,
  MAX_SHARED_ARTIFACT_BYTES,
  MAX_SHARED_ARTIFACT_REPORT_DETAIL_LENGTH,
  MAX_SHARED_ARTIFACT_RETAINED_REVISIONS,
  MAX_SHARED_ARTIFACT_TITLE_LENGTH,
  SHARED_ARTIFACT_KINDS,
  SHARED_ARTIFACT_LIST_DEFAULT_LIMIT,
  SHARED_ARTIFACT_LIST_MAX_LIMIT,
  SHARED_ARTIFACT_MEDIA_TYPES,
  SHARED_ARTIFACT_ORGANIZATION_QUOTA_BYTES,
  SHARED_ARTIFACT_PERSONAL_QUOTA_BYTES,
  SHARED_ARTIFACT_MEDIA_TYPE_HEADER,
  SHARED_ARTIFACT_REPORT_PATH,
  SHARED_ARTIFACT_REPORT_REASONS,
  SHARED_ARTIFACT_SHARE_SCOPES,
  isSharedArtifactMediaTypeForKind,
  sharedArtifactContentPath,
  sharedArtifactPosterPath,
  sharedArtifactSharePath,
  sharedArtifactUploadPath,
  MAX_SHARED_ARTIFACT_POSTER_BYTES,
  MAX_SHARED_ARTIFACT_POSTER_DIMENSION,
  SHARED_ARTIFACT_POSTER_MEDIA_TYPES,
  MAX_SHARED_ARTIFACT_SITE_HREF_LENGTH,
  MAX_SHARED_ARTIFACT_SITE_PAGES,
  MAX_SHARED_ARTIFACT_SITE_PAGE_PATH_LENGTH,
  MAX_SHARED_ARTIFACT_SITE_PAGE_PATH_SEGMENTS,
  SHARED_ARTIFACT_SITE_BUNDLE_VERSION,
  SHARED_ARTIFACT_SITE_ENTRY_PATH,
  SHARED_ARTIFACT_SITE_MEDIA_TYPE,
  SHARED_ARTIFACT_SITE_REFUSAL_REASONS,
  findSharedArtifactSitePage,
  isSharedArtifactSiteRefusalReason,
  normalizeSharedArtifactSitePagePath,
  parseSharedArtifactSiteBundle,
  resolveSharedArtifactSiteLink,
  resolveSharedArtifactSiteNavigation,
  serializeSharedArtifactSiteBundle,
  sharedArtifactSitePagePath,
  type SharedArtifactSiteBundle,
} from '../../shared-artifacts';

const queries = CORE_SHARED_ARTIFACT_QUERIES;
const instructions = CORE_SHARED_ARTIFACT_INSTRUCTIONS;
const all = { ...queries, ...instructions };
type OperationName = keyof typeof all;

const ARTIFACT = '7b0c3a52-1f7e-4a54-9a59-1f3c9d1e2b40';
const REVISION = '1c9e2f4a-3b5d-4e6f-8a7b-9c0d1e2f3a4b';
const UPLOAD = '2d0f3a5b-4c6e-4f70-9b8c-0d1e2f3a4b5c';
const GRANT = '3e1a4b6c-5d7f-4081-8c9d-1e2f3a4b5c6d';
const USER = '4f2b5c7d-6e80-4192-9dae-2f3a4b5c6d7e';
const TEAM = 'b4d6f0a2-6c1e-4b0e-8f3d-2a9c7e5d1f60';
const ORG = '0d9a8c7b-6e5f-4a3b-9c2d-1e0f9a8b7c6d';
const REPORT = '5a3c6d8e-7f91-42a3-8ebf-3a4b5c6d7e8f';
const AT = '2026-11-26T09:00:00.000Z';
const HASH = 'a'.repeat(64);
const meta = { _meta: { idempotencyKey: 'key-1' } };

const actor = { userId: USER, name: 'Ada' };
const revision = {
  id: REVISION,
  revisionNumber: 1,
  sha256: HASH,
  byteLength: 1024,
  mediaType: 'text/html',
  author: actor,
  createdAt: AT,
};
const artifact = {
  id: ARTIFACT,
  kind: 'html',
  mediaType: 'text/html',
  title: 'Launch notes',
  shareScope: 'team',
  owner: {
    type: 'team',
    teamId: TEAM,
    name: 'Platform',
    organization: { id: ORG, name: 'Acme' },
  },
  createdBy: actor,
  createdAt: AT,
  updatedAt: AT,
  public: { enabled: false, publishedAt: null, unpublishedAt: null },
  latestRevision: revision,
  revisionCount: 1,
  takedown: null,
  viewCounts: { total: 3, unique: 2 },
  permissions: {
    canEdit: true,
    canChangeAudience: true,
    canSetPublic: true,
    canUnshare: true,
    canViewAnalytics: true,
    canTakedown: false,
  },
  publicSharingAllowed: true,
};
const grant = {
  id: GRANT,
  artifactId: ARTIFACT,
  grantedBy: actor,
  automation: { id: 'automation-1', label: 'Nightly report' },
  createdAt: AT,
  lastUsedAt: null,
  revokedAt: null,
};
const upload = {
  id: UPLOAD,
  uploadPath: `/api/v1/shared-artifacts/uploads/${UPLOAD}`,
  expiresAt: AT,
  maxBytes: 1024,
};

const stageRequest = {
  target: { type: 'new' },
  kind: 'html',
  mediaType: 'text/html',
  byteLength: 1024,
  sha256: HASH,
  ...meta,
};
const commitRequest = {
  uploadId: UPLOAD,
  mode: {
    type: 'create',
    title: 'Launch notes',
    audience: { scope: 'team', teamId: TEAM },
  },
  ...meta,
};

const REQUESTS: Record<OperationName, Record<string, unknown>> = {
  'core.sharedArtifact.get': { artifactId: ARTIFACT },
  'core.sharedArtifact.list': { view: 'mine' },
  'core.sharedArtifact.stage': stageRequest,
  'core.sharedArtifact.stagePoster': {
    uploadId: UPLOAD,
    poster: { mediaType: 'image/png', byteLength: 2048, sha256: HASH },
    ...meta,
  },
  'core.sharedArtifact.commit': commitRequest,
  'core.sharedArtifact.republish': {
    artifactId: ARTIFACT,
    grantId: GRANT,
    uploadId: UPLOAD,
    automationId: 'automation-1',
    ...meta,
  },
  'core.sharedArtifact.updateAudience': {
    artifactId: ARTIFACT,
    audience: { scope: 'organization', organizationId: ORG },
    ...meta,
  },
  'core.sharedArtifact.setPublic': {
    artifactId: ARTIFACT,
    public: true,
    ...meta,
  },
  'core.sharedArtifact.unshare': { artifactId: ARTIFACT, ...meta },
  'core.sharedArtifact.report': {
    artifactId: ARTIFACT,
    reason: 'spam',
    detail: 'Advertising.',
    ...meta,
  },
  'core.sharedArtifact.takedown': {
    artifactId: ARTIFACT,
    action: { type: 'take_down', reason: 'malware_or_phishing' },
    ...meta,
  },
  'core.sharedArtifact.grant.create': {
    artifactId: ARTIFACT,
    automation: { id: 'automation-1', label: 'Nightly report' },
    ...meta,
  },
  'core.sharedArtifact.grant.revoke': {
    artifactId: ARTIFACT,
    grantId: GRANT,
    ...meta,
  },
};

const C = SHARED_ARTIFACT_ERROR_CODES;
const DECLARED_CODES: Record<OperationName, readonly string[]> = {
  'core.sharedArtifact.get': [C.storageUnavailable],
  'core.sharedArtifact.list': [C.storageUnavailable],
  'core.sharedArtifact.stage': [
    C.tooLarge,
    C.quotaExceeded,
    C.publicationDisabled,
    C.grantRequired,
    C.unsupportedContent,
    C.takenDown,
    C.storageUnavailable,
  ],
  'core.sharedArtifact.stagePoster': [
    C.publicationDisabled,
    C.uploadNotReady,
    C.storageUnavailable,
  ],
  'core.sharedArtifact.commit': [
    C.tooLarge,
    C.quotaExceeded,
    C.publicationDisabled,
    C.publicSharingDisabled,
    C.uploadNotReady,
    C.unsupportedContent,
    C.takenDown,
    C.storageUnavailable,
  ],
  'core.sharedArtifact.republish': [
    C.tooLarge,
    C.quotaExceeded,
    C.publicationDisabled,
    C.grantRequired,
    C.uploadNotReady,
    C.unsupportedContent,
    C.takenDown,
    C.storageUnavailable,
  ],
  'core.sharedArtifact.updateAudience': [
    C.quotaExceeded,
    C.takenDown,
    C.storageUnavailable,
  ],
  'core.sharedArtifact.setPublic': [
    C.publicSharingDisabled,
    C.takenDown,
    C.storageUnavailable,
  ],
  'core.sharedArtifact.unshare': [C.storageUnavailable],
  'core.sharedArtifact.report': [C.storageUnavailable],
  'core.sharedArtifact.takedown': [C.storageUnavailable],
  'core.sharedArtifact.grant.create': [C.storageUnavailable],
  'core.sharedArtifact.grant.revoke': [C.storageUnavailable],
};

const SECRETS = [
  'objectKey',
  'encryptedDataKey',
  'encryptionKeyVersion',
  'storageKey',
  'url',
  'signedUrl',
  'downloadUrl',
];

const params = (name: OperationName, value: unknown): boolean =>
  all[name].params.safeParse(value).success;

describe('core.sharedArtifact contract (CAN-8015)', () => {
  it('defines thirteen operations with their kinds, idempotency and grants', () => {
    expect(Object.keys(queries).sort()).toEqual([
      'core.sharedArtifact.get',
      'core.sharedArtifact.list',
    ]);
    expect(Object.keys(instructions).sort()).toEqual(
      [
        'core.sharedArtifact.commit',
        'core.sharedArtifact.grant.create',
        'core.sharedArtifact.grant.revoke',
        'core.sharedArtifact.report',
        'core.sharedArtifact.republish',
        'core.sharedArtifact.setPublic',
        'core.sharedArtifact.stage',
        'core.sharedArtifact.stagePoster',
        'core.sharedArtifact.takedown',
        'core.sharedArtifact.unshare',
        'core.sharedArtifact.updateAudience',
      ].sort(),
    );
    expect(SHARED_ARTIFACT_GRANTS).toEqual({
      read: 'core.sharedArtifact.read',
      write: 'core.sharedArtifact.write',
      moderate: 'core.sharedArtifact.moderate',
    });
    for (const definition of Object.values(queries)) {
      expect(definition.kind).toBe('query');
      expect(definition.idempotency).toBe('inherent');
      expect(definition.requiredGrants).toEqual([SHARED_ARTIFACT_GRANTS.read]);
    }
    for (const [name, definition] of Object.entries(instructions)) {
      expect(definition.kind).toBe('instruction');
      expect(definition.idempotency).toBe('keyed');
      expect(definition.requiredGrants).toEqual([
        name === 'core.sharedArtifact.takedown'
          ? SHARED_ARTIFACT_GRANTS.moderate
          : SHARED_ARTIFACT_GRANTS.write,
      ]);
    }
    for (const definition of Object.values(all)) {
      expect(definition.domain).toBe('sharedArtifact');
      expect(definition.placement).toBe('core-only');
      expect(definition.version).toBe(1);
    }
  });

  it('requires an idempotency key on every instruction and none on a query', () => {
    for (const [name, request] of Object.entries(REQUESTS) as [
      OperationName,
      Record<string, unknown>,
    ][]) {
      expect(params(name, request)).toBe(true);
      if (name in instructions) {
        const unkeyed = Object.fromEntries(
          Object.entries(request).filter(([key]) => key !== '_meta'),
        );
        expect(params(name, unkeyed)).toBe(false);
        expect(params(name, { ...request, _meta: {} })).toBe(false);
      } else {
        expect(params(name, { ...request, ...meta })).toBe(false);
      }
      expect(params(name, { ...request, unknown: true })).toBe(false);
    }
  });

  it('is spec-first: no composed registry serves it, and core.artifact is unchanged', () => {
    for (const name of Object.keys(queries))
      expect(Object.hasOwn(CANOPY_QUERY_DEFINITIONS, name)).toBe(false);
    for (const name of Object.keys(instructions))
      expect(Object.hasOwn(CANOPY_INSTRUCTION_DEFINITIONS, name)).toBe(false);
    expect(Object.keys(CORE_ARTIFACT_QUERY_DEFINITIONS).sort()).toEqual([
      'core.artifact.get',
      'core.artifact.list',
    ]);
  });

  it('pins the limits, kinds, media types, scopes and report reasons', () => {
    expect(MAX_SHARED_ARTIFACT_BYTES).toBe(8 * 1024 * 1024);
    expect(MAX_SHARED_ARTIFACT_RETAINED_REVISIONS).toBe(20);
    expect(SHARED_ARTIFACT_ORGANIZATION_QUOTA_BYTES).toBe(1024 * 1024 * 1024);
    expect(SHARED_ARTIFACT_PERSONAL_QUOTA_BYTES).toBe(100 * 1024 * 1024);
    expect(MAX_SHARED_ARTIFACT_TITLE_LENGTH).toBe(256);
    expect(SHARED_ARTIFACT_LIST_DEFAULT_LIMIT).toBe(20);
    expect(SHARED_ARTIFACT_LIST_MAX_LIMIT).toBe(50);
    expect(MAX_SHARED_ARTIFACT_REPORT_DETAIL_LENGTH).toBe(1000);
    expect(MAX_SHARED_ARTIFACT_AUTOMATION_ID_LENGTH).toBe(128);
    expect(MAX_SHARED_ARTIFACT_AUTOMATION_LABEL_LENGTH).toBe(256);
    expect(SHARED_ARTIFACT_MEDIA_TYPES).toEqual({
      html: ['text/html'],
      markdown: ['text/markdown'],
      image: [
        'image/png',
        'image/jpeg',
        'image/gif',
        'image/webp',
        'image/svg+xml',
      ],
      pdf: ['application/pdf'],
      site: ['application/vnd.canopy.site+json'],
    });
    expect([...SHARED_ARTIFACT_KINDS]).toEqual(
      SharedArtifactKindSchema.options,
    );
    expect([...SHARED_ARTIFACT_KINDS]).toEqual([
      'html',
      'markdown',
      'image',
      'pdf',
      'site',
    ]);
    expect([...SHARED_ARTIFACT_REPORT_REASONS]).toEqual(
      SharedArtifactReportReasonSchema.options,
    );
    expect([...SHARED_ARTIFACT_REPORT_REASONS]).toEqual([
      'malware_or_phishing',
      'illegal_content',
      'harassment',
      'private_information',
      'spam',
      'other',
    ]);
    expect([...SHARED_ARTIFACT_SHARE_SCOPES]).toEqual([
      'private',
      'team',
      'organization',
    ]);
    expect(SharedArtifactShareScopeSchema.options).toEqual([
      'private',
      'team',
      'organization',
    ]);
  });

  it('matches media types exactly against their kind', () => {
    for (const kind of SHARED_ARTIFACT_KINDS)
      for (const mediaType of SHARED_ARTIFACT_MEDIA_TYPES[kind])
        expect(isSharedArtifactMediaTypeForKind(kind, mediaType)).toBe(true);
    expect(isSharedArtifactMediaTypeForKind('html', 'text/markdown')).toBe(
      false,
    );
    expect(isSharedArtifactMediaTypeForKind('pdf', 'image/png')).toBe(false);
    expect(isSharedArtifactMediaTypeForKind('html', 'TEXT/HTML')).toBe(false);
    expect(
      isSharedArtifactMediaTypeForKind('html', 'text/html; charset=utf-8'),
    ).toBe(false);
    expect(isSharedArtifactMediaTypeForKind('image', 'image/svg+xml')).toBe(
      true,
    );
    for (const kind of ['html', 'markdown', 'pdf'] as const)
      expect(isSharedArtifactMediaTypeForKind(kind, 'image/svg+xml')).toBe(
        false,
      );
    // A site takes only the bundle type, and the bundle type only a site.
    for (const kind of SHARED_ARTIFACT_KINDS)
      expect(
        isSharedArtifactMediaTypeForKind(kind, SHARED_ARTIFACT_SITE_MEDIA_TYPE),
      ).toBe(kind === 'site');
    expect(isSharedArtifactMediaTypeForKind('site', 'text/html')).toBe(false);
    expect(isSharedArtifactMediaTypeForKind('site', 'application/json')).toBe(
      false,
    );
  });

  it('stages any positive byte length so the server answers tooLarge', () => {
    const stage = (overrides: Record<string, unknown>): boolean =>
      params('core.sharedArtifact.stage', { ...stageRequest, ...overrides });
    expect(stage({ byteLength: MAX_SHARED_ARTIFACT_BYTES })).toBe(true);
    expect(stage({ byteLength: MAX_SHARED_ARTIFACT_BYTES + 1 })).toBe(true);
    for (const byteLength of [0, -1, 1.5])
      expect(stage({ byteLength })).toBe(false);
    expect(stage({ sha256: 'A'.repeat(64) })).toBe(false);
    expect(stage({ sha256: 'a'.repeat(63) })).toBe(false);
    expect(stage({ target: { type: 'revision', artifactId: ARTIFACT } })).toBe(
      true,
    );
    expect(
      stage({
        target: { type: 'revision', artifactId: ARTIFACT, grantId: GRANT },
      }),
    ).toBe(true);
    expect(stage({ target: { type: 'revision' } })).toBe(false);
    expect(stage({ target: { type: 'new', artifactId: ARTIFACT } })).toBe(
      false,
    );
  });

  it('bounds revision byte length and number', () => {
    const parse = (overrides: Record<string, unknown>): boolean =>
      SharedArtifactRevisionSchema.safeParse({ ...revision, ...overrides })
        .success;
    expect(parse({})).toBe(true);
    expect(parse({ byteLength: MAX_SHARED_ARTIFACT_BYTES })).toBe(true);
    expect(parse({ byteLength: MAX_SHARED_ARTIFACT_BYTES + 1 })).toBe(false);
    expect(parse({ byteLength: 0 })).toBe(false);
    expect(parse({ revisionNumber: 0 })).toBe(false);
    expect(
      parse({ republish: { grantId: null, automationLabel: 'Nightly' } }),
    ).toBe(true);
    expect(parse({ author: { userId: null, name: null } })).toBe(true);
  });

  it('never carries a storage key, a wrapped key or a URL to a client', () => {
    const stage = instructions['core.sharedArtifact.stage'];
    for (const secret of SECRETS) {
      expect(
        SharedArtifactSchema.safeParse({ ...artifact, [secret]: 'x' }).success,
      ).toBe(false);
      expect(
        SharedArtifactRevisionSchema.safeParse({ ...revision, [secret]: 'x' })
          .success,
      ).toBe(false);
      expect(
        stage.result.safeParse({ upload: { ...upload, [secret]: 'x' } })
          .success,
      ).toBe(false);
    }
    expect(stage.result.safeParse({ upload }).success).toBe(true);
    expect(sharedArtifactUploadPath(UPLOAD)).toBe(upload.uploadPath);
    for (const uploadPath of [
      `https://canopy.example/api/v1/shared-artifacts/uploads/${UPLOAD}`,
      `//canopy.example/api/v1/shared-artifacts/uploads/${UPLOAD}`,
      `https://storage.googleapis.com/bucket/artifacts/${UPLOAD}?X-Goog-Signature=x`,
      `/api/v1/shared-artifacts/${UPLOAD}/content`,
      `/api/v1/shared-artifacts/uploads/${UPLOAD}?token=x`,
      `/api/v1/shared-artifacts/uploads/not-an-id`,
    ])
      expect(
        stage.result.safeParse({ upload: { ...upload, uploadPath } }).success,
      ).toBe(false);
  });

  it('describes a poster and a page count without a storage key or URL (CAN-8231)', () => {
    const stage = instructions['core.sharedArtifact.stage'];
    expect(SHARED_ARTIFACT_POSTER_MEDIA_TYPES).toEqual([
      'image/png',
      'image/webp',
    ]);
    expect(MAX_SHARED_ARTIFACT_POSTER_BYTES).toBe(512 * 1024);
    expect(MAX_SHARED_ARTIFACT_POSTER_DIMENSION).toBe(1280);
    const poster = {
      mediaType: 'image/png',
      byteLength: 2048,
      sha256: 'b'.repeat(64),
    };
    expect(
      SharedArtifactRevisionSchema.safeParse({
        ...revision,
        poster,
        pageCount: 3,
      }).success,
    ).toBe(true);
    for (const bad of [
      { ...poster, mediaType: 'image/svg+xml' },
      { ...poster, mediaType: 'image/jpeg' },
      { ...poster, byteLength: MAX_SHARED_ARTIFACT_POSTER_BYTES + 1 },
      { ...poster, byteLength: 0 },
      ...SECRETS.map((secret) => ({ ...poster, [secret]: 'x' })),
    ])
      expect(
        SharedArtifactRevisionSchema.safeParse({ ...revision, poster: bad })
          .success,
      ).toBe(false);
    for (const pageCount of [0, MAX_SHARED_ARTIFACT_SITE_PAGES + 1, 1.5])
      expect(
        SharedArtifactRevisionSchema.safeParse({ ...revision, pageCount })
          .success,
      ).toBe(false);
    // Posters are staged only after their content (CAN-8247): `stage`
    // refuses a declared poster and never answers a poster upload.
    expect(
      params('core.sharedArtifact.stage', {
        target: { type: 'new' },
        kind: 'html',
        mediaType: 'text/html',
        byteLength: 10,
        sha256: 'a'.repeat(64),
        poster,
        _meta: { idempotencyKey: 'k' },
      }),
    ).toBe(false);
    expect(
      stage.result.safeParse({ upload, posterUpload: upload }).success,
    ).toBe(false);
    // A poster staged after its content (CAN-8238): the content upload's id
    // and a declared poster, answered with an upload on the upload route.
    const stagePoster = instructions['core.sharedArtifact.stagePoster'];
    expect(
      params('core.sharedArtifact.stagePoster', {
        uploadId: UPLOAD,
        poster,
        _meta: { idempotencyKey: 'k' },
      }),
    ).toBe(true);
    for (const bad of [
      { uploadId: UPLOAD, _meta: { idempotencyKey: 'k' } },
      { uploadId: 'not-a-uuid', poster, _meta: { idempotencyKey: 'k' } },
      { uploadId: UPLOAD, poster },
      {
        uploadId: UPLOAD,
        poster: { ...poster, mediaType: 'image/jpeg' },
        _meta: { idempotencyKey: 'k' },
      },
      {
        uploadId: UPLOAD,
        poster: { ...poster, byteLength: MAX_SHARED_ARTIFACT_POSTER_BYTES + 1 },
        _meta: { idempotencyKey: 'k' },
      },
    ])
      expect(params('core.sharedArtifact.stagePoster', bad)).toBe(false);
    expect(stagePoster.result.safeParse({ posterUpload: upload }).success).toBe(
      true,
    );
    expect(stagePoster.result.safeParse({}).success).toBe(false);
    expect(
      stagePoster.result.safeParse({
        posterUpload: {
          ...upload,
          uploadPath: `/api/v1/shared-artifacts/${ARTIFACT}/poster`,
        },
      }).success,
    ).toBe(false);
    expect(sharedArtifactPosterPath(ARTIFACT)).toBe(
      `/api/v1/shared-artifacts/${ARTIFACT}/poster`,
    );
    expect(sharedArtifactPosterPath('a/b')).toBe(
      '/api/v1/shared-artifacts/a%2Fb/poster',
    );
  });

  it('keeps analytics, revisions and grants optional', () => {
    const withoutCounts = Object.fromEntries(
      Object.entries(artifact).filter(([key]) => key !== 'viewCounts'),
    );
    expect(SharedArtifactSchema.safeParse(withoutCounts).success).toBe(true);
    for (const revisionCount of [0, 21])
      expect(
        SharedArtifactSchema.safeParse({ ...artifact, revisionCount }).success,
      ).toBe(false);
    expect(
      SharedArtifactSchema.safeParse({ ...artifact, revisionCount: 20 })
        .success,
    ).toBe(true);
    expect(
      SharedArtifactSchema.safeParse({
        ...artifact,
        createdBy: { userId: null, name: null },
        public: { enabled: true, publishedAt: AT, unpublishedAt: null },
        takedown: { takenDownAt: AT, reason: 'spam' },
        publicSharingAllowed: false,
      }).success,
    ).toBe(true);
    for (const owner of [
      { type: 'user', userId: USER, name: null },
      { type: 'organization', organizationId: ORG, name: 'Acme' },
    ])
      expect(
        SharedArtifactSchema.safeParse({ ...artifact, owner }).success,
      ).toBe(true);
    expect(
      SharedArtifactSchema.safeParse({
        ...artifact,
        owner: { type: 'system', name: 'Canopy' },
      }).success,
    ).toBe(false);
    const get = queries['core.sharedArtifact.get'];
    expect(get.result.safeParse({ artifact }).success).toBe(true);
    expect(
      get.result.safeParse({
        artifact,
        revisions: [revision],
        republishGrants: [grant],
      }).success,
    ).toBe(true);
    expect(
      get.result.safeParse({
        artifact,
        revisions: Array.from({ length: 21 }, () => revision),
      }).success,
    ).toBe(false);
  });

  it('requires the audience id for team and organization only', () => {
    const update = (audience: unknown): boolean =>
      params('core.sharedArtifact.updateAudience', {
        artifactId: ARTIFACT,
        audience,
        ...meta,
      });
    expect(update({ scope: 'private' })).toBe(true);
    expect(update({ scope: 'team', teamId: TEAM })).toBe(true);
    expect(update({ scope: 'organization', organizationId: ORG })).toBe(true);
    expect(update({ scope: 'team' })).toBe(false);
    expect(update({ scope: 'organization' })).toBe(false);
    expect(update({ scope: 'private', teamId: TEAM })).toBe(false);
    expect(update({ scope: 'private', organizationId: ORG })).toBe(false);
    expect(update({ scope: 'public' })).toBe(false);
  });

  it('shapes the commit mode and takedown action unions', () => {
    const commit = (mode: unknown): boolean =>
      params('core.sharedArtifact.commit', { ...commitRequest, mode });
    expect(commit({ type: 'revise' })).toBe(true);
    expect(commit({ type: 'revise', title: 'New title' })).toBe(true);
    expect(commit({ type: 'create', audience: { scope: 'private' } })).toBe(
      false,
    );
    expect(commit({ type: 'create', title: 'Launch notes' })).toBe(false);
    // CAN-8225: a create may start with its public link on.
    const create = {
      type: 'create',
      title: 'Launch notes',
      audience: { scope: 'organization', organizationId: ORG },
    };
    expect(commit({ ...create, public: true })).toBe(true);
    expect(commit({ ...create, public: false })).toBe(true);
    expect(commit({ ...create, public: 'yes' })).toBe(false);
    expect(commit({ type: 'revise', public: true })).toBe(false);
    const takedown = (action: unknown): boolean =>
      params('core.sharedArtifact.takedown', {
        artifactId: ARTIFACT,
        action,
        ...meta,
      });
    expect(takedown({ type: 'take_down', reason: 'spam', note: 'n' })).toBe(
      true,
    );
    expect(takedown({ type: 'take_down' })).toBe(false);
    expect(takedown({ type: 'restore' })).toBe(true);
    expect(takedown({ type: 'restore', note: 'Reviewed.' })).toBe(true);
    expect(takedown({ type: 'restore', reason: 'spam' })).toBe(false);
  });

  it('bounds titles, page sizes, notes and automation fields', () => {
    const create = (title: string): boolean =>
      params('core.sharedArtifact.commit', {
        ...commitRequest,
        mode: { ...commitRequest.mode, title },
      });
    expect(create('x'.repeat(MAX_SHARED_ARTIFACT_TITLE_LENGTH))).toBe(true);
    for (const title of ['', '   ', 'x'.repeat(257)])
      expect(create(title)).toBe(false);

    const list = (limit: number): boolean =>
      params('core.sharedArtifact.list', { view: 'mine', limit });
    expect(list(1)).toBe(true);
    expect(list(50)).toBe(true);
    expect(list(0)).toBe(false);
    expect(list(51)).toBe(false);
    expect(
      params('core.sharedArtifact.list', {
        view: 'organizationPublic',
        organizationId: ORG,
        cursor: 'next',
      }),
    ).toBe(true);
    expect(params('core.sharedArtifact.list', { view: 'everything' })).toBe(
      false,
    );

    const long = 'x'.repeat(MAX_SHARED_ARTIFACT_REPORT_DETAIL_LENGTH + 1);
    const ok = 'x'.repeat(MAX_SHARED_ARTIFACT_REPORT_DETAIL_LENGTH);
    const report = (detail: string): boolean =>
      params('core.sharedArtifact.report', {
        ...REQUESTS['core.sharedArtifact.report'],
        detail,
      });
    expect(report(ok)).toBe(true);
    expect(report(long)).toBe(false);
    const note = (value: string): boolean =>
      params('core.sharedArtifact.takedown', {
        artifactId: ARTIFACT,
        action: { type: 'restore', note: value },
        ...meta,
      });
    expect(note(ok)).toBe(true);
    expect(note(long)).toBe(false);

    const automation = (id: string, label: string): boolean =>
      params('core.sharedArtifact.grant.create', {
        artifactId: ARTIFACT,
        automation: { id, label },
        ...meta,
      });
    const id = 'i'.repeat(MAX_SHARED_ARTIFACT_AUTOMATION_ID_LENGTH);
    const label = 'l'.repeat(MAX_SHARED_ARTIFACT_AUTOMATION_LABEL_LENGTH);
    expect(automation(id, label)).toBe(true);
    expect(automation(`${id}i`, label)).toBe(false);
    expect(automation(id, `${label}l`)).toBe(false);
    expect(
      params('core.sharedArtifact.republish', {
        ...REQUESTS['core.sharedArtifact.republish'],
        automationId: `${id}i`,
      }),
    ).toBe(false);
  });

  it('declares exactly its typed refusal codes on each operation', () => {
    const allCodes = Object.values(SHARED_ARTIFACT_ERROR_CODES);
    expect(allCodes).toHaveLength(9);
    for (const [name, definition] of Object.entries(all) as [
      OperationName,
      (typeof all)[OperationName],
    ][]) {
      const declared = DECLARED_CODES[name];
      for (const code of allCodes)
        expect({
          name,
          code,
          accepted: definition.error.safeParse({
            kind: 'failed_precondition',
            message: 'Refused.',
            code,
            retry: { kind: 'never' },
          }).success,
        }).toEqual({ name, code, accepted: declared.includes(code) });
      expect(
        definition.error.safeParse({
          kind: 'not_found',
          message: 'Not found.',
          code: 'core.artifact.notFound',
          retry: { kind: 'never' },
        }).success,
      ).toBe(false);
      expect(
        definition.error.safeParse({
          kind: 'not_found',
          message: 'Not found.',
          retry: { kind: 'never' },
        }).success,
      ).toBe(true);
    }
  });

  it('builds the share, content and upload paths with encoded ids', () => {
    expect(sharedArtifactSharePath(ARTIFACT)).toBe(
      `/share/artifacts/${ARTIFACT}`,
    );
    expect(sharedArtifactContentPath(ARTIFACT)).toBe(
      `/api/v1/shared-artifacts/${ARTIFACT}/content`,
    );
    expect(sharedArtifactUploadPath(UPLOAD)).toBe(
      `/api/v1/shared-artifacts/uploads/${UPLOAD}`,
    );
    expect(sharedArtifactSharePath('a/b')).toBe('/share/artifacts/a%2Fb');
    expect(sharedArtifactContentPath('a/b')).toBe(
      '/api/v1/shared-artifacts/a%2Fb/content',
    );
    expect(sharedArtifactUploadPath('a/b')).toBe(
      '/api/v1/shared-artifacts/uploads/a%2Fb',
    );
    // The signed-out report route and the content route's media type header
    // (CAN-8016) are shared strings, so shared UI and the routes agree.
    expect(SHARED_ARTIFACT_REPORT_PATH).toBe(
      '/api/v1/shared-artifacts/reports',
    );
    expect(SHARED_ARTIFACT_MEDIA_TYPE_HEADER).toBe(
      'x-canopy-artifact-media-type',
    );
  });

  it('returns grants and reports in their DTO shapes', () => {
    expect(
      instructions['core.sharedArtifact.grant.create'].result.safeParse({
        grant,
      }).success,
    ).toBe(true);
    expect(
      instructions['core.sharedArtifact.grant.revoke'].result.safeParse({
        grant: {
          ...grant,
          grantedBy: { userId: null, name: null },
          revokedAt: AT,
        },
      }).success,
    ).toBe(true);
    expect(
      instructions['core.sharedArtifact.report'].result.safeParse({
        report: {
          id: REPORT,
          artifactId: ARTIFACT,
          reason: 'other',
          createdAt: AT,
        },
      }).success,
    ).toBe(true);
    expect(
      instructions['core.sharedArtifact.unshare'].result.safeParse({
        unshared: false,
      }).success,
    ).toBe(true);
  });
});

describe('site bundles (CAN-8079)', () => {
  const page = (path: string, html = path): { path: string; html: string } => ({
    path,
    html,
  });
  const bundleOf = (paths: readonly string[]): SharedArtifactSiteBundle => {
    const parsed = parseSharedArtifactSiteBundle(
      serializeSharedArtifactSiteBundle(paths.map((path) => page(path))),
    );
    if (!parsed.ok) throw new Error(parsed.reason);
    return parsed.bundle;
  };
  const document = (value: unknown): string => JSON.stringify(value);

  it('pins the site kind constants and the local refusal details', () => {
    expect(SHARED_ARTIFACT_SITE_MEDIA_TYPE).toBe(
      'application/vnd.canopy.site+json',
    );
    expect(SHARED_ARTIFACT_SITE_BUNDLE_VERSION).toBe(1);
    expect(SHARED_ARTIFACT_SITE_ENTRY_PATH).toBe('index.html');
    expect(MAX_SHARED_ARTIFACT_SITE_PAGES).toBe(50);
    expect(MAX_SHARED_ARTIFACT_SITE_PAGE_PATH_LENGTH).toBe(512);
    expect(MAX_SHARED_ARTIFACT_SITE_PAGE_PATH_SEGMENTS).toBe(16);
    expect(MAX_SHARED_ARTIFACT_SITE_HREF_LENGTH).toBe(2048);
    expect([...SHARED_ARTIFACT_SITE_REFUSAL_REASONS]).toEqual([
      'entryMissing',
      'folderTooLarge',
      'tooManyPages',
      'invalidPagePath',
      'invalidPageEncoding',
      'moduleImport',
      'referenceOutsideFolder',
      'referenceNotFound',
      'assetLimitExceeded',
      'unsupportedReference',
    ]);
    expect(isSharedArtifactSiteRefusalReason('moduleImport')).toBe(true);
    expect(isSharedArtifactSiteRefusalReason('tooLarge')).toBe(false);
    expect(isSharedArtifactSiteRefusalReason(undefined)).toBe(false);
  });

  it('serializes deterministically, whatever the input order', () => {
    const pages = [page('b.html'), page('index.html'), page('B/a.html')];
    const text = serializeSharedArtifactSiteBundle(pages);
    expect(serializeSharedArtifactSiteBundle([...pages].reverse())).toBe(text);
    // Code-unit order: upper case sorts before lower case.
    expect(text).toBe(
      '{"version":1,"entry":"index.html","pages":[{"path":"B/a.html","html":"B/a.html"},{"path":"b.html","html":"b.html"},{"path":"index.html","html":"index.html"}]}',
    );
    expect(parseSharedArtifactSiteBundle(text)).toMatchObject({ ok: true });
  });

  it('refuses every malformed bundle without throwing', () => {
    const valid = {
      version: 1,
      entry: 'index.html',
      pages: [page('index.html')],
    };
    const cases: [string, string][] = [
      ['not json', 'malformed'],
      ['[]', 'malformed'],
      ['null', 'malformed'],
      [document({ ...valid, extra: true }), 'unknownKey'],
      [document({ version: 1, entry: 'index.html' }), 'unknownKey'],
      [
        '{"version":1,"entry":"index.html","pages":[{"path":"index.html","html":"x"}],"__proto__":{"x":1}}',
        'unknownKey',
      ],
      [
        '{"version":1,"entry":"index.html","pages":[{"path":"index.html","html":"x","__proto__":{}}]}',
        'unknownKey',
      ],
      [document({ ...valid, version: 2 }), 'unsupportedVersion'],
      [document({ ...valid, version: '1' }), 'unsupportedVersion'],
      [document({ ...valid, entry: 'home.html' }), 'invalidEntry'],
      [document({ ...valid, pages: {} }), 'malformed'],
      [document({ ...valid, pages: [] }), 'pageCount'],
      [
        document({
          ...valid,
          pages: [
            page('index.html'),
            ...Array.from({ length: 50 }, (_, index) =>
              page(`p${String(index)}.html`),
            ),
          ],
        }),
        'pageCount',
      ],
      [
        document({ ...valid, pages: [{ path: 'index.html', html: 1 }] }),
        'invalidPage',
      ],
      [document({ ...valid, pages: ['index.html'] }), 'invalidPage'],
      [
        document({ ...valid, pages: [page('index.html'), page('../a.html')] }),
        'invalidPagePath',
      ],
      [
        document({
          ...valid,
          pages: [page('index.html'), page('café.html')],
        }),
        'invalidPagePath',
      ],
      [
        document({
          ...valid,
          pages: [page('index.html'), page('A.html'), page('a.html')],
        }),
        'duplicatePagePath',
      ],
      [
        document({ ...valid, pages: [page('index.html'), page('index.html')] }),
        'duplicatePagePath',
      ],
      [document({ ...valid, pages: [page('a.html')] }), 'entryMissing'],
    ];
    for (const [text, reason] of cases)
      expect(parseSharedArtifactSiteBundle(text)).toEqual({
        ok: false,
        reason,
      });
    const fifty = Array.from({ length: 49 }, (_, index) =>
      page(`p${String(index)}.html`),
    );
    expect(
      parseSharedArtifactSiteBundle(
        serializeSharedArtifactSiteBundle([page('index.html'), ...fifty]),
      ),
    ).toMatchObject({ ok: true });
  });

  it('normalizes page paths: NFC, .html only, no traversal, bounded', () => {
    const normalize = normalizeSharedArtifactSitePagePath;
    expect(normalize('docs/a b.html')).toBe('docs/a b.html');
    expect(normalize('café.html')).toBe('café.html');
    for (const invalid of [
      '',
      '/a.html',
      'a/../b.html',
      './a.html',
      'a//b.html',
      'a\\b.html',
      'a\u0000.html',
      'a\u007f.html',
      'a.HTML',
      'a.htm',
      '.html',
      'docs/',
      1,
      null,
    ])
      expect(normalize(invalid)).toBeNull();
    const deepest = `${'a/'.repeat(15)}a.html`;
    expect(normalize(deepest)).toBe(deepest);
    expect(normalize(`a/${deepest}`)).toBeNull();
    const longest = `${'a'.repeat(507)}.html`;
    expect(normalize(longest)).toBe(longest);
    expect(normalize(`a${longest}`)).toBeNull();
  });

  it('resolves links against the current page with URL semantics', () => {
    const resolve = resolveSharedArtifactSiteLink;
    expect(resolve('docs/a.html', 'b.html')).toEqual({
      path: 'docs/b.html',
      fragment: null,
    });
    expect(resolve('docs/a.html', '../index.html#top')).toEqual({
      path: 'index.html',
      fragment: 'top',
    });
    // `..` past the root clamps at the root; root-absolute is site-relative.
    expect(resolve('docs/a.html', '../../../b.html')).toEqual({
      path: 'b.html',
      fragment: null,
    });
    expect(resolve('docs/a.html', '/b.html')).toEqual({
      path: 'b.html',
      fragment: null,
    });
    // A directory link is its index page; a query is dropped.
    expect(resolve('index.html', 'docs/')).toEqual({
      path: 'docs/index.html',
      fragment: null,
    });
    expect(resolve('docs/a.html', '?q=1')).toEqual({
      path: 'docs/a.html',
      fragment: null,
    });
    expect(resolve('docs/a.html', '#part%20two')).toEqual({
      path: 'docs/a.html',
      fragment: 'part two',
    });
    expect(resolve('index.html', 'a%20b.html')).toEqual({
      path: 'a b.html',
      fragment: null,
    });
    expect(resolve('index.html', '%2e%2e/a.html')).toEqual({
      path: 'a.html',
      fragment: null,
    });
    for (const ignored of [
      'a%2Fb.html',
      'a%zz.html',
      '//elsewhere.example/a.html',
      'https://elsewhere.example/a.html',
      'mailto:a@example.com',
      'javascript:void(0)',
      'data:text/html,x',
      'a.pdf',
      'style.css',
      `${'a'.repeat(MAX_SHARED_ARTIFACT_SITE_HREF_LENGTH)}.html`,
    ])
      expect(resolve('index.html', ignored)).toBeNull();
  });

  it('finds pages exactly, then case-insensitively', () => {
    const bundle = bundleOf(['index.html', 'About.html', 'café.html']);
    expect(findSharedArtifactSitePage(bundle, 'About.html')?.path).toBe(
      'About.html',
    );
    expect(findSharedArtifactSitePage(bundle, 'about.html')?.path).toBe(
      'About.html',
    );
    expect(findSharedArtifactSitePage(bundle, 'café.html')?.path).toBe(
      'café.html',
    );
    expect(findSharedArtifactSitePage(bundle, 'missing.html')).toBeNull();
  });

  it('decides every navigation outcome', () => {
    const bundle = bundleOf(['index.html', 'About.html', 'docs/index.html']);
    const navigate = (current: string, href: string): unknown =>
      resolveSharedArtifactSiteNavigation(bundle, current, href);
    expect(navigate('index.html', 'about.html#team')).toEqual({
      kind: 'page',
      path: 'About.html',
      fragment: 'team',
    });
    expect(navigate('index.html', 'docs/')).toEqual({
      kind: 'page',
      path: 'docs/index.html',
      fragment: null,
    });
    expect(navigate('About.html', 'About.html#x')).toEqual({
      kind: 'samePage',
      fragment: 'x',
    });
    expect(navigate('index.html', './')).toEqual({
      kind: 'samePage',
      fragment: null,
    });
    expect(navigate('index.html', 'gone.html')).toEqual({
      kind: 'missing',
      path: 'gone.html',
    });
    // From a missing page, links still resolve against its path.
    expect(navigate('docs/gone.html', '../index.html')).toEqual({
      kind: 'page',
      path: 'index.html',
      fragment: null,
    });
    expect(navigate('index.html', 'https://example.com/')).toEqual({
      kind: 'ignored',
    });
    expect(navigate('index.html', 'report.pdf')).toEqual({ kind: 'ignored' });
  });

  it('builds page addresses that round-trip through link resolution', () => {
    expect(sharedArtifactSitePagePath(ARTIFACT, 'index.html')).toBe(
      sharedArtifactSharePath(ARTIFACT),
    );
    expect(sharedArtifactSitePagePath(ARTIFACT, 'docs/index.html')).toBe(
      `/share/artifacts/${ARTIFACT}/docs/index.html`,
    );
    const awkward = 'a b/c#d?e%fé.html';
    const address = sharedArtifactSitePagePath(ARTIFACT, awkward);
    expect(address).toBe(
      `/share/artifacts/${ARTIFACT}/a%20b/c%23d%3Fe%25f%C3%A9.html`,
    );
    const pagePath = address.slice(`/share/artifacts/${ARTIFACT}/`.length);
    expect(resolveSharedArtifactSiteLink('index.html', `/${pagePath}`)).toEqual(
      {
        path: awkward,
        fragment: null,
      },
    );
  });
});
