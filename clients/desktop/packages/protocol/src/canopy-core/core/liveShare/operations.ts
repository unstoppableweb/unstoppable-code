import { z } from 'zod';
import { DEVICE_ID_PATTERN } from '../../../device-relay/device-id';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

export const LIVE_SHARE_MAX_VIEWERS = 10;
export const LIVE_SHARE_LIST_DEFAULT_LIMIT = 50;
export const LIVE_SHARE_LIST_MAX_LIMIT = 100;

const isoInstant = z.iso.datetime({ offset: true });
const cursor = z.string().min(1).max(512);

export const LIVE_SHARE_KINDS = ['worktree', 'coworkEntry'] as const;
export const LiveShareKindSchema = z.enum(LIVE_SHARE_KINDS);
export type LiveShareKind = z.output<typeof LiveShareKindSchema>;

export const LiveShareSchema = z.strictObject({
  shareId: z.uuid(),
  kind: LiveShareKindSchema,
  title: z.string().min(1).max(256),
  organizationId: z.uuid().nullable(),
  hostDeviceId: z.string().regex(DEVICE_ID_PATTERN),
  entryId: z.string().min(1).max(256),
  createdAt: isoInstant,
});
export type LiveShare = z.output<typeof LiveShareSchema>;

export const LIVE_SHARE_READ_FEATURES = {
  identity: 'identity',
  activity: 'activity',
  audience: 'audience',
} as const;

export const LIVE_SHARE_ACCESS_KINDS = [
  'invited',
  'organization',
  'team',
] as const;
export const LiveShareAccessKindSchema = z.enum(LIVE_SHARE_ACCESS_KINDS);
export type LiveShareAccessKind = z.output<typeof LiveShareAccessKindSchema>;

export const LiveShareAudienceSchema = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('invited') }),
  z.strictObject({
    scope: z.literal('organization'),
    organization: z.strictObject({
      id: z.uuid(),
      name: z.string().max(256),
    }),
  }),
  z.strictObject({
    scope: z.literal('team'),
    team: z.strictObject({ id: z.uuid(), name: z.string().max(256) }),
  }),
]);
export type LiveShareAudience = z.output<typeof LiveShareAudienceSchema>;

export const LiveShareAudienceInputSchema = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('invited') }),
  z.strictObject({ scope: z.literal('organization') }),
  z.strictObject({ scope: z.literal('team'), teamId: z.uuid() }),
]);
export type LiveShareAudienceInput = z.output<
  typeof LiveShareAudienceInputSchema
>;

const readFeatures = z.array(z.string().min(1).max(64)).max(16).optional();

export function liveShareReadAsks(
  params: { readonly features?: readonly string[] | undefined },
  feature: string,
): boolean {
  return (params.features ?? []).includes(feature);
}

export const LiveSharePersonProfileSchema = z.strictObject({
  name: z.string().trim().min(1).max(256).optional(),
  image: z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .optional(),
  external: z.boolean(),
});
export type LiveSharePersonProfile = z.output<
  typeof LiveSharePersonProfileSchema
>;

export const LiveShareViewerSchema = z.strictObject({
  viewerId: z.uuid(),
  email: z.string().min(3).max(256),
  addedAt: isoInstant,
  profile: LiveSharePersonProfileSchema.optional(),
  access: LiveShareAccessKindSchema.optional(),
});
export type LiveShareViewer = z.output<typeof LiveShareViewerSchema>;

export const LiveShareWorkspaceClientLocalIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);

export const LiveShareCreateParamsSchema = z.strictObject({
  kind: LiveShareKindSchema,
  hostDeviceId: z.string().regex(DEVICE_ID_PATTERN),
  entryId: z.string().min(1).max(256),
  title: z.string().trim().min(1).max(256),
  workspaceClientLocalId: LiveShareWorkspaceClientLocalIdSchema,
});
export type LiveShareCreateParams = z.output<
  typeof LiveShareCreateParamsSchema
>;

export const LiveShareRefParamsSchema = z.strictObject({ shareId: z.uuid() });
export type LiveShareRefParams = z.output<typeof LiveShareRefParamsSchema>;

export const LiveShareViewerListParamsSchema = LiveShareRefParamsSchema.extend({
  features: readFeatures,
});
export type LiveShareViewerListParams = z.output<
  typeof LiveShareViewerListParamsSchema
>;

export const LiveShareDeleteResultSchema = z.strictObject({
  deleted: z.boolean(),
});

export const LiveShareViewerAddParamsSchema = z.strictObject({
  shareId: z.uuid(),
  email: z.string().trim().min(3).max(256),
});
export type LiveShareViewerAddParams = z.output<
  typeof LiveShareViewerAddParamsSchema
>;

export const LiveShareViewerRemoveParamsSchema = z.strictObject({
  shareId: z.uuid(),
  viewerId: z.uuid(),
});
export type LiveShareViewerRemoveParams = z.output<
  typeof LiveShareViewerRemoveParamsSchema
>;

export const LiveShareViewerRemoveResultSchema = z.strictObject({
  removed: z.boolean(),
});

export const LiveShareViewerListResultSchema = z.strictObject({
  viewers: z.array(LiveShareViewerSchema).max(LIVE_SHARE_MAX_VIEWERS),
  maxViewers: z.literal(LIVE_SHARE_MAX_VIEWERS),
  audience: LiveShareAudienceSchema.optional(),
  organizationId: z.uuid().nullable().optional(),
});
export type LiveShareViewerListResult = z.output<
  typeof LiveShareViewerListResultSchema
>;

export const LiveShareSharedWithMeParamsSchema = z.strictObject({
  cursor: cursor.optional(),
  limit: z.number().int().min(1).max(LIVE_SHARE_LIST_MAX_LIMIT).optional(),
  features: readFeatures,
});
export type LiveShareSharedWithMeParams = z.output<
  typeof LiveShareSharedWithMeParamsSchema
>;

export const LiveShareSharedWithMeSchema = z.strictObject({
  shareId: z.uuid(),
  grantId: z.uuid(),
  kind: LiveShareKindSchema,
  title: z.string().min(1).max(256),
  owner: z.strictObject({
    userId: z.uuid(),
    name: z.string(),
    image: z.string().optional(),
  }),
  organization: z.strictObject({ id: z.uuid(), name: z.string() }).nullable(),
  hostDeviceId: z.string().regex(DEVICE_ID_PATTERN),
  sharedAt: isoInstant,
  activityAt: isoInstant.nullable().optional(),
  opened: z.boolean().optional(),
  access: LiveShareAccessKindSchema.optional(),
});
export type LiveShareSharedWithMe = z.output<
  typeof LiveShareSharedWithMeSchema
>;

export const LiveShareSharedWithMeResultSchema = z.strictObject({
  shares: z.array(LiveShareSharedWithMeSchema),
  nextCursor: cursor.nullable(),
  accountAvatarUrlPrefix: z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .optional(),
  readAt: isoInstant.optional(),
});
export type LiveShareSharedWithMeResult = z.output<
  typeof LiveShareSharedWithMeResultSchema
>;

export const LiveShareSharedWithMeOpenParamsSchema = z.strictObject({
  grantId: z.uuid(),
});
export type LiveShareSharedWithMeOpenParams = z.output<
  typeof LiveShareSharedWithMeOpenParamsSchema
>;

export const LiveShareSharedWithMeOpenResultSchema = z.strictObject({
  accepted: z.boolean(),
});
export type LiveShareSharedWithMeOpenResult = z.output<
  typeof LiveShareSharedWithMeOpenResultSchema
>;

export const LiveShareTouchParamsSchema = z.strictObject({
  shareId: z.uuid(),
});
export type LiveShareTouchParams = z.output<typeof LiveShareTouchParamsSchema>;

export const LiveShareTouchResultSchema = z.strictObject({
  touched: z.boolean(),
});
export type LiveShareTouchResult = z.output<typeof LiveShareTouchResultSchema>;

export const LiveShareAudienceSetParamsSchema = z.strictObject({
  shareId: z.uuid(),
  audience: LiveShareAudienceInputSchema,
});
export type LiveShareAudienceSetParams = z.output<
  typeof LiveShareAudienceSetParamsSchema
>;

export const LiveShareAudienceSetResultSchema = z.strictObject({
  audience: LiveShareAudienceSchema,
});
export type LiveShareAudienceSetResult = z.output<
  typeof LiveShareAudienceSetResultSchema
>;

export const LIVE_SHARE_TOUCH_MIN_INTERVAL_MS = 10_000;

export const LiveShareSharedWithMeDismissParamsSchema = z.strictObject({
  grantId: z.uuid(),
});
export type LiveShareSharedWithMeDismissParams = z.output<
  typeof LiveShareSharedWithMeDismissParamsSchema
>;

export const LiveShareSharedWithMeDismissResultSchema = z.strictObject({
  dismissed: z.boolean(),
});
export type LiveShareSharedWithMeDismissResult = z.output<
  typeof LiveShareSharedWithMeDismissResultSchema
>;

export const LIVE_SHARE_ERROR_CODES = {
  viewerLimit: 'core.liveShare.viewerLimit',
  outsideSharingDisabled: 'core.liveShare.outsideSharingDisabled',
  rateLimited: 'core.liveShare.rateLimited',
  storeUnavailable: 'core.liveShare.storeUnavailable',
  workspaceUnverified: 'core.liveShare.workspaceUnverified',
  organizationChanged: 'core.liveShare.organizationChanged',
  audienceUnavailable: 'core.liveShare.audienceUnavailable',
} as const;

export const LIVE_SHARE_OWNER_GRANT = 'core.liveShare.owner';
export const LIVE_SHARE_VIEWER_GRANT = 'core.liveShare.viewer';

const BASE = {
  plane: 'core',
  domain: 'liveShare',
  version: 1,
  placement: 'core-only',
} as const;

const ownerErrors = inherentOperationErrorSchema([
  LIVE_SHARE_ERROR_CODES.storeUnavailable,
]);

export const CORE_LIVE_SHARE_QUERIES = defineCanopyQueryRegistry('core', {
  'core.liveShare.viewer.list': defineCanopyQuery({
    ...BASE,
    requiredGrants: ['core.liveShare.owner'],
    idempotency: 'inherent',
    params: LiveShareViewerListParamsSchema,
    result: LiveShareViewerListResultSchema,
    error: ownerErrors,
  }),
  'core.liveShare.sharedWithMe.list': defineCanopyQuery({
    ...BASE,
    requiredGrants: ['core.liveShare.viewer'],
    idempotency: 'inherent',
    params: LiveShareSharedWithMeParamsSchema,
    result: LiveShareSharedWithMeResultSchema,
    error: inherentOperationErrorSchema([
      LIVE_SHARE_ERROR_CODES.storeUnavailable,
    ]),
  }),
});

export const CORE_LIVE_SHARE_INSTRUCTIONS = defineCanopyInstructionRegistry(
  'core',
  {
    'core.liveShare.share.create': defineCanopyInstruction({
      ...BASE,
      version: 2,
      requiredGrants: ['core.liveShare.owner'],
      idempotency: 'inherent',
      params: LiveShareCreateParamsSchema,
      result: LiveShareSchema,
      error: inherentOperationErrorSchema([
        LIVE_SHARE_ERROR_CODES.workspaceUnverified,
        LIVE_SHARE_ERROR_CODES.organizationChanged,
        LIVE_SHARE_ERROR_CODES.storeUnavailable,
      ]),
    }),
    'core.liveShare.share.delete': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.liveShare.owner'],
      idempotency: 'inherent',
      params: LiveShareRefParamsSchema,
      result: LiveShareDeleteResultSchema,
      error: ownerErrors,
    }),
    'core.liveShare.share.touch': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.liveShare.owner'],
      idempotency: 'inherent',
      params: LiveShareTouchParamsSchema,
      result: LiveShareTouchResultSchema,
      error: ownerErrors,
    }),
    'core.liveShare.viewer.add': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.liveShare.owner'],
      idempotency: 'inherent',
      params: LiveShareViewerAddParamsSchema,
      result: LiveShareViewerSchema,
      error: inherentOperationErrorSchema([
        LIVE_SHARE_ERROR_CODES.viewerLimit,
        LIVE_SHARE_ERROR_CODES.outsideSharingDisabled,
        LIVE_SHARE_ERROR_CODES.rateLimited,
        LIVE_SHARE_ERROR_CODES.workspaceUnverified,
        LIVE_SHARE_ERROR_CODES.organizationChanged,
        LIVE_SHARE_ERROR_CODES.storeUnavailable,
      ]),
    }),
    'core.liveShare.viewer.remove': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.liveShare.owner'],
      idempotency: 'inherent',
      params: LiveShareViewerRemoveParamsSchema,
      result: LiveShareViewerRemoveResultSchema,
      error: ownerErrors,
    }),
    'core.liveShare.sharedWithMe.open': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.liveShare.viewer'],
      idempotency: 'inherent',
      params: LiveShareSharedWithMeOpenParamsSchema,
      result: LiveShareSharedWithMeOpenResultSchema,
      error: inherentOperationErrorSchema([
        LIVE_SHARE_ERROR_CODES.viewerLimit,
        LIVE_SHARE_ERROR_CODES.storeUnavailable,
      ]),
    }),
    'core.liveShare.share.audience.set': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.liveShare.owner'],
      idempotency: 'inherent',
      params: LiveShareAudienceSetParamsSchema,
      result: LiveShareAudienceSetResultSchema,
      error: inherentOperationErrorSchema([
        LIVE_SHARE_ERROR_CODES.audienceUnavailable,
        LIVE_SHARE_ERROR_CODES.workspaceUnverified,
        LIVE_SHARE_ERROR_CODES.organizationChanged,
        LIVE_SHARE_ERROR_CODES.storeUnavailable,
      ]),
    }),
    'core.liveShare.sharedWithMe.dismiss': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.liveShare.viewer'],
      idempotency: 'inherent',
      params: LiveShareSharedWithMeDismissParamsSchema,
      result: LiveShareSharedWithMeDismissResultSchema,
      error: inherentOperationErrorSchema([
        LIVE_SHARE_ERROR_CODES.storeUnavailable,
      ]),
    }),
  },
);
