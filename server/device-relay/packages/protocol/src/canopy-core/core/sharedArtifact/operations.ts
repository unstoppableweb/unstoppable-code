import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CanopyRequestMetadataSchema } from '../../common';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import {
  MAX_SHARED_ARTIFACT_AUTOMATION_ID_LENGTH,
  MAX_SHARED_ARTIFACT_AUTOMATION_LABEL_LENGTH,
  MAX_SHARED_ARTIFACT_BYTES,
  MAX_SHARED_ARTIFACT_POSTER_BYTES,
  MAX_SHARED_ARTIFACT_REPORT_DETAIL_LENGTH,
  MAX_SHARED_ARTIFACT_RETAINED_REVISIONS,
  MAX_SHARED_ARTIFACT_TITLE_LENGTH,
  SHARED_ARTIFACT_ALL_MEDIA_TYPES,
  SHARED_ARTIFACT_KINDS,
  MAX_SHARED_ARTIFACT_SITE_PAGES,
  SHARED_ARTIFACT_LIST_MAX_LIMIT,
  SHARED_ARTIFACT_POSTER_MEDIA_TYPES,
  SHARED_ARTIFACT_REPORT_REASONS,
  SHARED_ARTIFACT_SHARE_SCOPES,
  SHARED_ARTIFACT_LIVE_KIND,
  MAX_LIVE_ARTIFACT_PORT,
  MIN_LIVE_ARTIFACT_PORT,
  SHARED_ARTIFACT_MAX_EMAILS_PER_ADD,
  SHARED_ARTIFACT_MAX_PEOPLE,
} from '../../../shared-artifacts';
import { DEVICE_ID_PATTERN } from '../../../device-relay/device-id';
import { LiveSharePersonProfileSchema } from '../liveShare/operations';

const isoInstant = z.iso.datetime({ offset: true });
const cursor = z.string().min(1).max(512);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const title = z.string().trim().min(1).max(MAX_SHARED_ARTIFACT_TITLE_LENGTH);
const automationId = z
  .string()
  .min(1)
  .max(MAX_SHARED_ARTIFACT_AUTOMATION_ID_LENGTH);
const automationLabel = z
  .string()
  .trim()
  .min(1)
  .max(MAX_SHARED_ARTIFACT_AUTOMATION_LABEL_LENGTH);
const note = z.string().min(1).max(MAX_SHARED_ARTIFACT_REPORT_DETAIL_LENGTH);
const stagedMediaType = z.string().min(1).max(128);
const revisionByteLength = z
  .number()
  .int()
  .min(1)
  .max(MAX_SHARED_ARTIFACT_BYTES);

export const SharedArtifactPosterSchema = z.strictObject({
  mediaType: z.enum(SHARED_ARTIFACT_POSTER_MEDIA_TYPES),
  byteLength: z.number().int().min(1).max(MAX_SHARED_ARTIFACT_POSTER_BYTES),
  sha256,
});
export type SharedArtifactPoster = z.output<typeof SharedArtifactPosterSchema>;

const keyedMeta = {
  _meta: CanopyRequestMetadataSchema.extend({
    idempotencyKey: z.string().min(1).max(512),
  }),
};

export const SharedArtifactKindSchema = z.enum(SHARED_ARTIFACT_KINDS);
export const SharedArtifactMediaTypeSchema = z.enum(
  SHARED_ARTIFACT_ALL_MEDIA_TYPES,
);
export const SharedArtifactShareScopeSchema = z.enum(
  SHARED_ARTIFACT_SHARE_SCOPES,
);
export const SharedArtifactReportReasonSchema = z.enum(
  SHARED_ARTIFACT_REPORT_REASONS,
);

export const SharedArtifactOwnerSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('user'),
    userId: z.uuid(),
    name: z.string().nullable(),
  }),
  z.strictObject({
    type: z.literal('team'),
    teamId: z.uuid(),
    name: z.string().nullable(),
    organization: z.strictObject({
      id: z.uuid(),
      name: z.string().nullable(),
    }),
  }),
  z.strictObject({
    type: z.literal('organization'),
    organizationId: z.uuid(),
    name: z.string().nullable(),
  }),
]);
export type SharedArtifactOwner = z.output<typeof SharedArtifactOwnerSchema>;

export const SharedArtifactActorSchema = z.strictObject({
  userId: z.uuid().nullable(),
  name: z.string().nullable(),
});
export type SharedArtifactActor = z.output<typeof SharedArtifactActorSchema>;

export const SharedArtifactRevisionSchema = z.strictObject({
  id: z.uuid(),
  revisionNumber: z.number().int().min(1),
  sha256,
  byteLength: revisionByteLength,
  mediaType: SharedArtifactMediaTypeSchema,
  author: SharedArtifactActorSchema,
  createdAt: isoInstant,
  poster: SharedArtifactPosterSchema.optional(),
  pageCount: z
    .number()
    .int()
    .min(1)
    .max(MAX_SHARED_ARTIFACT_SITE_PAGES)
    .optional(),
  republish: z
    .strictObject({
      grantId: z.uuid().nullable(),
      automationLabel: z
        .string()
        .max(MAX_SHARED_ARTIFACT_AUTOMATION_LABEL_LENGTH),
    })
    .optional(),
});
export type SharedArtifactRevision = z.output<
  typeof SharedArtifactRevisionSchema
>;

export const SharedArtifactRepublishGrantSchema = z.strictObject({
  id: z.uuid(),
  artifactId: z.uuid(),
  grantedBy: SharedArtifactActorSchema,
  automation: z.strictObject({ id: automationId, label: automationLabel }),
  createdAt: isoInstant,
  lastUsedAt: isoInstant.nullable(),
  revokedAt: isoInstant.nullable(),
});
export type SharedArtifactRepublishGrant = z.output<
  typeof SharedArtifactRepublishGrantSchema
>;

export const SharedArtifactReportSchema = z.strictObject({
  id: z.uuid(),
  artifactId: z.uuid(),
  reason: SharedArtifactReportReasonSchema,
  createdAt: isoInstant,
});
export type SharedArtifactReport = z.output<typeof SharedArtifactReportSchema>;

export const SharedArtifactPermissionsSchema = z.strictObject({
  canEdit: z.boolean(),
  canChangeAudience: z.boolean(),
  canSetPublic: z.boolean(),
  canUnshare: z.boolean(),
  canViewAnalytics: z.boolean(),
  canTakedown: z.boolean(),
});
export type SharedArtifactPermissions = z.output<
  typeof SharedArtifactPermissionsSchema
>;

const sharedArtifactCommonShape = {
  id: z.uuid(),
  title,
  shareScope: SharedArtifactShareScopeSchema,
  owner: SharedArtifactOwnerSchema,
  createdBy: SharedArtifactActorSchema,
  createdAt: isoInstant,
  updatedAt: isoInstant,
  public: z.strictObject({
    enabled: z.boolean(),
    publishedAt: isoInstant.nullable(),
    unpublishedAt: isoInstant.nullable(),
  }),
  takedown: z
    .strictObject({
      takenDownAt: isoInstant,
      reason: SharedArtifactReportReasonSchema,
    })
    .nullable(),
  viewCounts: z
    .strictObject({
      total: z.number().int().min(0),
      unique: z.number().int().min(0),
    })
    .optional(),
  permissions: SharedArtifactPermissionsSchema,
  publicSharingAllowed: z.boolean(),
};

export const SharedArtifactSchema = z.strictObject({
  ...sharedArtifactCommonShape,
  kind: SharedArtifactKindSchema,
  mediaType: SharedArtifactMediaTypeSchema,
  latestRevision: SharedArtifactRevisionSchema,
  revisionCount: z
    .number()
    .int()
    .min(1)
    .max(MAX_SHARED_ARTIFACT_RETAINED_REVISIONS),
});
export type SharedArtifact = z.output<typeof SharedArtifactSchema>;

const localId = z.string().min(1).max(256);

export const LiveArtifactWorkspaceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('project'),
    projectId: localId,
    taskId: localId,
  }),
  z.strictObject({ kind: z.literal('bot'), botId: localId, taskId: localId }),
]);

export const LiveArtifactPortSchema = z
  .number()
  .int()
  .min(MIN_LIVE_ARTIFACT_PORT)
  .max(MAX_LIVE_ARTIFACT_PORT);

export const LiveArtifactSourceSchema = z.strictObject({
  type: z.literal('localPort'),
  workspace: LiveArtifactWorkspaceSchema,
  port: LiveArtifactPortSchema,
});

export const LiveArtifactDeviceIdSchema = z.string().regex(DEVICE_ID_PATTERN);

export const LiveArtifactSchema = z.strictObject({
  ...sharedArtifactCommonShape,
  kind: z.literal(SHARED_ARTIFACT_LIVE_KIND),
  live: z.strictObject({
    connected: z.boolean(),
    lastConnectedAt: isoInstant.nullable(),
    publicLinkOffForInactivityAt: isoInstant.nullable(),
    servedByCaller: z.boolean(),
    source: z
      .strictObject({
        deviceId: LiveArtifactDeviceIdSchema,
        workspace: LiveArtifactWorkspaceSchema,
        port: LiveArtifactPortSchema,
      })
      .optional(),
  }),
});
export type LiveArtifact = z.output<typeof LiveArtifactSchema>;

export const AnySharedArtifactSchema = z.discriminatedUnion('kind', [
  SharedArtifactSchema,
  LiveArtifactSchema,
]);
export type AnySharedArtifact = z.output<typeof AnySharedArtifactSchema>;

export const SharedArtifactAudienceInputSchema = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('private') }),
  z.strictObject({ scope: z.literal('team'), teamId: z.uuid() }),
  z.strictObject({
    scope: z.literal('organization'),
    organizationId: z.uuid(),
  }),
]);
export type SharedArtifactAudienceInput = z.output<
  typeof SharedArtifactAudienceInputSchema
>;

const artifactResult = z.strictObject({ artifact: SharedArtifactSchema });
export type SharedArtifactResult = z.output<typeof artifactResult>;
const anyArtifactResult = z.strictObject({ artifact: AnySharedArtifactSchema });
export type AnySharedArtifactResult = z.output<typeof anyArtifactResult>;
export const AnySharedArtifactResultSchema = anyArtifactResult;

const includeLive = z.boolean().optional();

export const SharedArtifactGetParamsSchema = z.strictObject({
  artifactId: z.uuid(),
  includeLive,
});
export type SharedArtifactGetParams = z.output<
  typeof SharedArtifactGetParamsSchema
>;

export const SharedArtifactGetResultSchema = z.strictObject({
  artifact: SharedArtifactSchema,
  revisions: z
    .array(SharedArtifactRevisionSchema)
    .max(MAX_SHARED_ARTIFACT_RETAINED_REVISIONS)
    .optional(),
  republishGrants: z.array(SharedArtifactRepublishGrantSchema).optional(),
});
export type SharedArtifactGetResult = z.output<
  typeof SharedArtifactGetResultSchema
>;

export const AnySharedArtifactGetResultSchema = z.union([
  SharedArtifactGetResultSchema,
  z.strictObject({ artifact: LiveArtifactSchema }),
]);
export type AnySharedArtifactGetResult = z.output<
  typeof AnySharedArtifactGetResultSchema
>;

export const SHARED_ARTIFACT_LIST_VIEWS = [
  'mine',
  'sharedWithMe',
  'organizationPublic',
] as const;

export const SharedArtifactListParamsSchema = z.strictObject({
  view: z.enum(SHARED_ARTIFACT_LIST_VIEWS),
  organizationId: z.uuid().optional(),
  cursor: cursor.optional(),
  limit: z.number().int().min(1).max(SHARED_ARTIFACT_LIST_MAX_LIMIT).optional(),
  includeLive,
});
export type SharedArtifactListParams = z.output<
  typeof SharedArtifactListParamsSchema
>;

export const SharedArtifactListResultSchema = z.strictObject({
  artifacts: z.array(SharedArtifactSchema),
  nextCursor: cursor.nullable(),
});
export type SharedArtifactListResult = z.output<
  typeof SharedArtifactListResultSchema
>;

export const AnySharedArtifactListResultSchema = z.strictObject({
  artifacts: z.array(AnySharedArtifactSchema),
  nextCursor: cursor.nullable(),
});
export type AnySharedArtifactListResult = z.output<
  typeof AnySharedArtifactListResultSchema
>;

export const SharedArtifactStageParamsSchema = z.strictObject({
  target: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('new') }),
    z.strictObject({
      type: z.literal('revision'),
      artifactId: z.uuid(),
      grantId: z.uuid().optional(),
    }),
  ]),
  kind: SharedArtifactKindSchema,
  mediaType: stagedMediaType,
  byteLength: z.number().int().min(1),
  sha256,
  ...keyedMeta,
});
export type SharedArtifactStageParams = z.output<
  typeof SharedArtifactStageParamsSchema
>;

const uploadPath = z
  .string()
  .regex(
    /^\/api\/v1\/shared-artifacts\/uploads\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );

export const SharedArtifactUploadSchema = z.strictObject({
  id: z.uuid(),
  uploadPath,
  expiresAt: isoInstant,
  maxBytes: revisionByteLength,
});
export type SharedArtifactUpload = z.output<typeof SharedArtifactUploadSchema>;

export const SharedArtifactStageResultSchema = z.strictObject({
  upload: SharedArtifactUploadSchema,
});
export type SharedArtifactStageResult = z.output<
  typeof SharedArtifactStageResultSchema
>;

export const SharedArtifactStagePosterParamsSchema = z.strictObject({
  uploadId: z.uuid(),
  poster: SharedArtifactPosterSchema,
  ...keyedMeta,
});
export type SharedArtifactStagePosterParams = z.output<
  typeof SharedArtifactStagePosterParamsSchema
>;

export const SharedArtifactStagePosterResultSchema = z.strictObject({
  posterUpload: SharedArtifactUploadSchema,
});
export type SharedArtifactStagePosterResult = z.output<
  typeof SharedArtifactStagePosterResultSchema
>;

export const SharedArtifactCommitParamsSchema = z.strictObject({
  uploadId: z.uuid(),
  mode: z.discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('create'),
      title,
      audience: SharedArtifactAudienceInputSchema,
      public: z.boolean().optional(),
    }),
    z.strictObject({ type: z.literal('revise'), title: title.optional() }),
  ]),
  ...keyedMeta,
});
export type SharedArtifactCommitParams = z.output<
  typeof SharedArtifactCommitParamsSchema
>;

export const SharedArtifactRepublishParamsSchema = z.strictObject({
  artifactId: z.uuid(),
  grantId: z.uuid(),
  uploadId: z.uuid(),
  automationId,
  ...keyedMeta,
});
export type SharedArtifactRepublishParams = z.output<
  typeof SharedArtifactRepublishParamsSchema
>;

export const SharedArtifactUpdateAudienceParamsSchema = z.strictObject({
  artifactId: z.uuid(),
  audience: SharedArtifactAudienceInputSchema,
  includeLive,
  ...keyedMeta,
});
export type SharedArtifactUpdateAudienceParams = z.output<
  typeof SharedArtifactUpdateAudienceParamsSchema
>;

export const SharedArtifactSetPublicParamsSchema = z.strictObject({
  artifactId: z.uuid(),
  public: z.boolean(),
  includeLive,
  ...keyedMeta,
});
export type SharedArtifactSetPublicParams = z.output<
  typeof SharedArtifactSetPublicParamsSchema
>;

export const SharedArtifactRenameParamsSchema = z.strictObject({
  artifactId: z.uuid(),
  title,
  ...keyedMeta,
});
export type SharedArtifactRenameParams = z.output<
  typeof SharedArtifactRenameParamsSchema
>;

export const SharedArtifactUnshareParamsSchema = z.strictObject({
  artifactId: z.uuid(),
  ...keyedMeta,
});
export type SharedArtifactUnshareParams = z.output<
  typeof SharedArtifactUnshareParamsSchema
>;

export const SharedArtifactUnshareResultSchema = z.strictObject({
  unshared: z.boolean(),
});
export type SharedArtifactUnshareResult = z.output<
  typeof SharedArtifactUnshareResultSchema
>;

export const SharedArtifactReportBodySchema = z.strictObject({
  artifactId: z.uuid(),
  reason: SharedArtifactReportReasonSchema,
  detail: note.optional(),
});
export type SharedArtifactReportBody = z.output<
  typeof SharedArtifactReportBodySchema
>;

export const SharedArtifactReportParamsSchema =
  SharedArtifactReportBodySchema.extend(keyedMeta);
export type SharedArtifactReportParams = z.output<
  typeof SharedArtifactReportParamsSchema
>;

export const SharedArtifactReportResultSchema = z.strictObject({
  report: SharedArtifactReportSchema,
});
export type SharedArtifactReportResult = z.output<
  typeof SharedArtifactReportResultSchema
>;

export const SharedArtifactTakedownParamsSchema = z.strictObject({
  artifactId: z.uuid(),
  action: z.discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('take_down'),
      reason: SharedArtifactReportReasonSchema,
      note: note.optional(),
    }),
    z.strictObject({ type: z.literal('restore'), note: note.optional() }),
  ]),
  includeLive,
  ...keyedMeta,
});
export type SharedArtifactTakedownParams = z.output<
  typeof SharedArtifactTakedownParamsSchema
>;

export const SharedArtifactGrantCreateParamsSchema = z.strictObject({
  artifactId: z.uuid(),
  automation: z.strictObject({ id: automationId, label: automationLabel }),
  ...keyedMeta,
});
export type SharedArtifactGrantCreateParams = z.output<
  typeof SharedArtifactGrantCreateParamsSchema
>;

export const SharedArtifactGrantRevokeParamsSchema = z.strictObject({
  artifactId: z.uuid(),
  grantId: z.uuid(),
  ...keyedMeta,
});
export type SharedArtifactGrantRevokeParams = z.output<
  typeof SharedArtifactGrantRevokeParamsSchema
>;

export const SharedArtifactGrantResultSchema = z.strictObject({
  grant: SharedArtifactRepublishGrantSchema,
});
export type SharedArtifactGrantResult = z.output<
  typeof SharedArtifactGrantResultSchema
>;

export const SharedArtifactPersonProfileSchema = LiveSharePersonProfileSchema;
export type SharedArtifactPersonProfile = z.output<
  typeof SharedArtifactPersonProfileSchema
>;

export const SharedArtifactPersonSchema = z.strictObject({
  id: z.uuid(),
  email: z.string().min(3).max(256),
  addedAt: isoInstant,
  invitedBy: SharedArtifactActorSchema,
  profile: SharedArtifactPersonProfileSchema.optional(),
});
export type SharedArtifactPerson = z.output<typeof SharedArtifactPersonSchema>;

export const SharedArtifactPeopleSchema = z.strictObject({
  people: z.array(SharedArtifactPersonSchema).max(SHARED_ARTIFACT_MAX_PEOPLE),
  maxPeople: z.literal(SHARED_ARTIFACT_MAX_PEOPLE),
});
export type SharedArtifactPeople = z.output<typeof SharedArtifactPeopleSchema>;

export const SharedArtifactPeopleListParamsSchema = z.strictObject({
  artifactId: z.uuid(),
});
export type SharedArtifactPeopleListParams = z.output<
  typeof SharedArtifactPeopleListParamsSchema
>;

export const SHARED_ARTIFACT_PERSON_REFUSALS = [
  'limit',
  'outsideOrganization',
  'rateLimited',
  'self',
  'invalid',
] as const;
export type SharedArtifactPersonRefusal =
  (typeof SHARED_ARTIFACT_PERSON_REFUSALS)[number];

export const SharedArtifactPeopleAddParamsSchema = z.strictObject({
  artifactId: z.uuid(),
  emails: z
    .array(z.string().trim().min(1).max(256))
    .min(1)
    .max(SHARED_ARTIFACT_MAX_EMAILS_PER_ADD),
});
export type SharedArtifactPeopleAddParams = z.output<
  typeof SharedArtifactPeopleAddParamsSchema
>;

export const SharedArtifactPeopleAddResultSchema =
  SharedArtifactPeopleSchema.extend({
    refused: z
      .array(
        z.strictObject({
          email: z.string().max(256),
          reason: z.enum(SHARED_ARTIFACT_PERSON_REFUSALS),
        }),
      )
      .max(SHARED_ARTIFACT_MAX_EMAILS_PER_ADD),
  });
export type SharedArtifactPeopleAddResult = z.output<
  typeof SharedArtifactPeopleAddResultSchema
>;

export const SharedArtifactPeopleRemoveParamsSchema = z.strictObject({
  artifactId: z.uuid(),
  personId: z.uuid(),
});
export type SharedArtifactPeopleRemoveParams = z.output<
  typeof SharedArtifactPeopleRemoveParamsSchema
>;

export const SharedArtifactPeopleRemoveResultSchema =
  SharedArtifactPeopleSchema.extend({
    removed: z.boolean(),
  });
export type SharedArtifactPeopleRemoveResult = z.output<
  typeof SharedArtifactPeopleRemoveResultSchema
>;

export const SHARED_ARTIFACT_ERROR_CODES = {
  tooLarge: 'core.sharedArtifact.tooLarge',
  quotaExceeded: 'core.sharedArtifact.quotaExceeded',
  publicSharingDisabled: 'core.sharedArtifact.publicSharingDisabled',
  publicationDisabled: 'core.sharedArtifact.publicationDisabled',
  grantRequired: 'core.sharedArtifact.grantRequired',
  uploadNotReady: 'core.sharedArtifact.uploadNotReady',
  unsupportedContent: 'core.sharedArtifact.unsupportedContent',
  takenDown: 'core.sharedArtifact.takenDown',
  storageUnavailable: 'core.sharedArtifact.storageUnavailable',
} as const;

export const LIVE_ARTIFACT_ERROR_CODES = {
  disabled: 'core.sharedArtifact.live.disabled',
  tooMany: 'core.sharedArtifact.live.tooMany',
  notConnected: 'core.sharedArtifact.live.notConnected',
  noContent: 'core.sharedArtifact.live.noContent',
  notLive: 'core.sharedArtifact.live.notLive',
  portInUse: 'core.sharedArtifact.live.portInUse',
  otherComputer: 'core.sharedArtifact.live.otherComputer',
} as const;

export const LIVE_ARTIFACT_ERROR_CODE_KINDS = {
  [LIVE_ARTIFACT_ERROR_CODES.disabled]: 'failed_precondition',
  [LIVE_ARTIFACT_ERROR_CODES.tooMany]: 'resource_exhausted',
  [LIVE_ARTIFACT_ERROR_CODES.notConnected]: 'failed_precondition',
  [LIVE_ARTIFACT_ERROR_CODES.noContent]: 'failed_precondition',
  [LIVE_ARTIFACT_ERROR_CODES.notLive]: 'failed_precondition',
  [LIVE_ARTIFACT_ERROR_CODES.portInUse]: 'already_exists',
  [LIVE_ARTIFACT_ERROR_CODES.otherComputer]: 'failed_precondition',
} as const;

export const SHARED_ARTIFACT_ERROR_CODE_KINDS = {
  [SHARED_ARTIFACT_ERROR_CODES.tooLarge]: 'failed_precondition',
  [SHARED_ARTIFACT_ERROR_CODES.quotaExceeded]: 'resource_exhausted',
  [SHARED_ARTIFACT_ERROR_CODES.publicSharingDisabled]: 'failed_precondition',
  [SHARED_ARTIFACT_ERROR_CODES.publicationDisabled]: 'failed_precondition',
  [SHARED_ARTIFACT_ERROR_CODES.grantRequired]: 'permission_denied',
  [SHARED_ARTIFACT_ERROR_CODES.uploadNotReady]: 'failed_precondition',
  [SHARED_ARTIFACT_ERROR_CODES.unsupportedContent]: 'invalid_argument',
  [SHARED_ARTIFACT_ERROR_CODES.takenDown]: 'failed_precondition',
  [SHARED_ARTIFACT_ERROR_CODES.storageUnavailable]: 'unavailable',
} as const;

export const SHARED_ARTIFACT_GRANTS = {
  read: 'core.sharedArtifact.read',
  write: 'core.sharedArtifact.write',
  moderate: 'core.sharedArtifact.moderate',
} as const;

const BASE = {
  plane: 'core',
  domain: 'sharedArtifact',
  version: 1,
  placement: 'core-only',
} as const;

const C = SHARED_ARTIFACT_ERROR_CODES;
const L = LIVE_ARTIFACT_ERROR_CODES;

export const CORE_SHARED_ARTIFACT_QUERIES = defineCanopyQueryRegistry('core', {
  'core.sharedArtifact.get': defineCanopyQuery({
    ...BASE,
    version: 2,
    requiredGrants: ['core.sharedArtifact.read'],
    idempotency: 'inherent',
    params: SharedArtifactGetParamsSchema,
    result: AnySharedArtifactGetResultSchema,
    error: inherentOperationErrorSchema([C.storageUnavailable]),
  }),
  'core.sharedArtifact.list': defineCanopyQuery({
    ...BASE,
    version: 2,
    requiredGrants: ['core.sharedArtifact.read'],
    idempotency: 'inherent',
    params: SharedArtifactListParamsSchema,
    result: AnySharedArtifactListResultSchema,
    error: inherentOperationErrorSchema([C.storageUnavailable]),
  }),
  'core.sharedArtifact.viewer.list': defineCanopyQuery({
    ...BASE,
    requiredGrants: ['core.sharedArtifact.read'],
    idempotency: 'inherent',
    params: SharedArtifactPeopleListParamsSchema,
    result: SharedArtifactPeopleSchema,
    error: inherentOperationErrorSchema([C.storageUnavailable]),
  }),
});

export const CORE_SHARED_ARTIFACT_INSTRUCTIONS =
  defineCanopyInstructionRegistry('core', {
    'core.sharedArtifact.stage': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.sharedArtifact.write'],
      idempotency: 'keyed',
      params: SharedArtifactStageParamsSchema,
      result: SharedArtifactStageResultSchema,
      error: keyedOperationErrorSchema([
        C.tooLarge,
        C.quotaExceeded,
        C.publicationDisabled,
        C.grantRequired,
        C.unsupportedContent,
        C.takenDown,
        C.storageUnavailable,
        L.noContent,
      ]),
    }),
    'core.sharedArtifact.stagePoster': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.sharedArtifact.write'],
      idempotency: 'keyed',
      params: SharedArtifactStagePosterParamsSchema,
      result: SharedArtifactStagePosterResultSchema,
      error: keyedOperationErrorSchema([
        C.publicationDisabled,
        C.uploadNotReady,
        C.storageUnavailable,
      ]),
    }),
    'core.sharedArtifact.commit': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.sharedArtifact.write'],
      idempotency: 'keyed',
      params: SharedArtifactCommitParamsSchema,
      result: artifactResult,
      error: keyedOperationErrorSchema([
        C.tooLarge,
        C.quotaExceeded,
        C.publicationDisabled,
        C.publicSharingDisabled,
        C.uploadNotReady,
        C.unsupportedContent,
        C.takenDown,
        C.storageUnavailable,
      ]),
    }),
    'core.sharedArtifact.republish': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.sharedArtifact.write'],
      idempotency: 'keyed',
      params: SharedArtifactRepublishParamsSchema,
      result: artifactResult,
      error: keyedOperationErrorSchema([
        C.tooLarge,
        C.quotaExceeded,
        C.publicationDisabled,
        C.grantRequired,
        C.uploadNotReady,
        C.unsupportedContent,
        C.takenDown,
        C.storageUnavailable,
        L.noContent,
      ]),
    }),
    'core.sharedArtifact.updateAudience': defineCanopyInstruction({
      ...BASE,
      version: 2,
      requiredGrants: ['core.sharedArtifact.write'],
      idempotency: 'keyed',
      params: SharedArtifactUpdateAudienceParamsSchema,
      result: anyArtifactResult,
      error: keyedOperationErrorSchema([
        C.quotaExceeded,
        C.takenDown,
        C.storageUnavailable,
        L.tooMany,
      ]),
    }),
    'core.sharedArtifact.setPublic': defineCanopyInstruction({
      ...BASE,
      version: 2,
      requiredGrants: ['core.sharedArtifact.write'],
      idempotency: 'keyed',
      params: SharedArtifactSetPublicParamsSchema,
      result: anyArtifactResult,
      error: keyedOperationErrorSchema([
        C.publicSharingDisabled,
        C.takenDown,
        C.storageUnavailable,
      ]),
    }),
    'core.sharedArtifact.rename': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.sharedArtifact.write'],
      idempotency: 'keyed',
      params: SharedArtifactRenameParamsSchema,
      result: anyArtifactResult,
      error: keyedOperationErrorSchema([C.takenDown, C.storageUnavailable]),
    }),
    'core.sharedArtifact.unshare': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.sharedArtifact.write'],
      idempotency: 'keyed',
      params: SharedArtifactUnshareParamsSchema,
      result: SharedArtifactUnshareResultSchema,
      error: keyedOperationErrorSchema([C.storageUnavailable]),
    }),
    'core.sharedArtifact.report': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.sharedArtifact.write'],
      idempotency: 'keyed',
      params: SharedArtifactReportParamsSchema,
      result: SharedArtifactReportResultSchema,
      error: keyedOperationErrorSchema([C.storageUnavailable]),
    }),
    'core.sharedArtifact.takedown': defineCanopyInstruction({
      ...BASE,
      version: 2,
      requiredGrants: ['core.sharedArtifact.moderate'],
      idempotency: 'keyed',
      params: SharedArtifactTakedownParamsSchema,
      result: anyArtifactResult,
      error: keyedOperationErrorSchema([C.storageUnavailable]),
    }),
    'core.sharedArtifact.grant.create': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.sharedArtifact.write'],
      idempotency: 'keyed',
      params: SharedArtifactGrantCreateParamsSchema,
      result: SharedArtifactGrantResultSchema,
      error: keyedOperationErrorSchema([C.storageUnavailable, L.noContent]),
    }),
    'core.sharedArtifact.grant.revoke': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.sharedArtifact.write'],
      idempotency: 'keyed',
      params: SharedArtifactGrantRevokeParamsSchema,
      result: SharedArtifactGrantResultSchema,
      error: keyedOperationErrorSchema([C.storageUnavailable]),
    }),
    'core.sharedArtifact.viewer.add': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.sharedArtifact.write'],
      idempotency: 'inherent',
      params: SharedArtifactPeopleAddParamsSchema,
      result: SharedArtifactPeopleAddResultSchema,
      error: inherentOperationErrorSchema([C.takenDown, C.storageUnavailable]),
    }),
    'core.sharedArtifact.viewer.remove': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.sharedArtifact.write'],
      idempotency: 'inherent',
      params: SharedArtifactPeopleRemoveParamsSchema,
      result: SharedArtifactPeopleRemoveResultSchema,
      error: inherentOperationErrorSchema([C.storageUnavailable]),
    }),
  });
