import { z } from 'zod';
import { DEVICE_ID_PATTERN } from '../../../device-relay/device-id';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

/**
 * Live share (CAN-10166, parent CAN-10118): an owner invites people by email
 * to watch one worktree or Cowork work entry on their computer, including
 * chats created later (D1). The grant lives on the web server; viewers reach
 * the owner's computer through the device relay with a live-share token
 * minted only for a live grant. Served by the web core only; the desktop
 * dispatcher and the daemon don't register these definitions and answer
 * `capability_unavailable`, and desktop calls the web core as the signed-in
 * account (docs/live-share.md).
 *
 * Every operation is naturally idempotent: creating a share for the same
 * entry returns it, adding an email already on it returns that viewer, and
 * removing what is gone reports it gone.
 */

/** People per share, pending invites included (D13). */
export const LIVE_SHARE_MAX_VIEWERS = 10;
/** Shared-with-me page size: 50 by default, at most 100. */
export const LIVE_SHARE_LIST_DEFAULT_LIMIT = 50;
export const LIVE_SHARE_LIST_MAX_LIMIT = 100;

const isoInstant = z.iso.datetime({ offset: true });
const cursor = z.string().min(1).max(512);

export const LIVE_SHARE_KINDS = ['worktree', 'coworkEntry'] as const;
export const LiveShareKindSchema = z.enum(LIVE_SHARE_KINDS);
export type LiveShareKind = z.output<typeof LiveShareKindSchema>;

/** A share as its owner sees it. */
export const LiveShareSchema = z.strictObject({
  shareId: z.uuid(),
  kind: LiveShareKindSchema,
  title: z.string().min(1).max(256),
  /** The owning organization; null for a personal share. */
  organizationId: z.uuid().nullable(),
  /** The owner's relay device that hosts the entry. */
  hostDeviceId: z.string().regex(DEVICE_ID_PATTERN),
  /** The entry's host-local id: a worktree id or a Cowork work entry id. */
  entryId: z.string().min(1).max(256),
  createdAt: isoInstant,
});
export type LiveShare = z.output<typeof LiveShareSchema>;

/**
 * What a live-share read may carry beyond its original result (CAN-10562).
 * The original results are strict objects, so the web core adds a field
 * only when the request names it in `features`: a desktop on an earlier
 * version never asks. A web core on an earlier version refuses the unknown
 * `features` param (`invalid_argument`), and the desktop asks again without
 * it, so mixed versions always work.
 */
export const LIVE_SHARE_READ_FEATURES = {
  /**
   * `viewer.list`: each accepted person's `profile`. `sharedWithMe.list`:
   * the `accountAvatarUrlPrefix` a profile's avatar must start with.
   */
  identity: 'identity',
  /**
   * `sharedWithMe.list`: each share's `activityAt` and whether the caller has
   * `opened` it (CAN-10740), for the viewer's unread and new-invite dots.
   */
  activity: 'activity',
} as const;

/** A read's `features`: unknown names are ignored, so later ones add fields. */
const readFeatures = z.array(z.string().min(1).max(64)).max(16).optional();

/** Whether a read's params ask for `feature`. */
export function liveShareReadAsks(
  params: { readonly features?: readonly string[] | undefined },
  feature: string,
): boolean {
  return (params.features ?? []).includes(feature);
}

/**
 * Who an accepted person is (CAN-10562): their account's display name and
 * avatar, and whether they are outside the share's organization. Only for a
 * grant whose person has opened the share (`sharedWithMe.open`), so
 * adding an email never tells the owner it has an account. A personal share
 * marks nobody external.
 */
export const LiveSharePersonProfileSchema = z.strictObject({
  /** The account's display name; absent when it has none. */
  name: z.string().trim().min(1).max(256).optional(),
  /**
   * The account's uploaded avatar, under the web's account-avatar URL
   * prefix; absent otherwise (initials are shown instead).
   */
  image: z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .optional(),
  /** Outside the share's organization: shown with the email and External. */
  external: z.boolean(),
});
export type LiveSharePersonProfile = z.output<
  typeof LiveSharePersonProfileSchema
>;

/**
 * A person on a share, as its owner sees them. An email the owner entered
 * reads the same whether it matched an account, so the owner never learns who
 * has one. `viewerId` stays the same when a pending invite is claimed.
 */
export const LiveShareViewerSchema = z.strictObject({
  viewerId: z.uuid(),
  email: z.string().min(3).max(256),
  addedAt: isoInstant,
  /**
   * Who they are, once they opened the share (CAN-10562); only when the
   * read asked for {@link LIVE_SHARE_READ_FEATURES.identity}. A pending
   * invite, and a grant not opened yet, never carry one.
   */
  profile: LiveSharePersonProfileSchema.optional(),
});
export type LiveShareViewer = z.output<typeof LiveShareViewerSchema>;

/**
 * A desktop local workspace id, bounded the way the desktop bounds it for
 * project instance claims (`boundedLocalWorkspaceId`).
 */
export const LiveShareWorkspaceClientLocalIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);

export const LiveShareCreateParamsSchema = z.strictObject({
  kind: LiveShareKindSchema,
  hostDeviceId: z.string().regex(DEVICE_ID_PATTERN),
  entryId: z.string().min(1).max(256),
  title: z.string().trim().min(1).max(256),
  /**
   * The entry's workspace on the host: its local workspace id, as the desktop
   * sends it when it claims an organization project instance
   * (`localWorkspaceId`). The server derives the share's organization from
   * the owner's project binding for this workspace (CAN-10118, D28), never
   * from the desktop. Fixed when the share is first created. The request has
   * no organization field; a strict schema refuses one.
   */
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
  /** False when the share was already gone. */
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
  /** False when the person was already off the share. */
  removed: z.boolean(),
});

export const LiveShareViewerListResultSchema = z.strictObject({
  viewers: z.array(LiveShareViewerSchema).max(LIVE_SHARE_MAX_VIEWERS),
  maxViewers: z.literal(LIVE_SHARE_MAX_VIEWERS),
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

/** A live share the caller can watch now, as their "Shared with you" list shows it. */
export const LiveShareSharedWithMeSchema = z.strictObject({
  shareId: z.uuid(),
  /** The caller's grant: what a live-share relay token is minted for. */
  grantId: z.uuid(),
  kind: LiveShareKindSchema,
  title: z.string().min(1).max(256),
  owner: z.strictObject({
    userId: z.uuid(),
    name: z.string(),
    image: z.string().optional(),
  }),
  /** The owning organization; null for a personal share. */
  organization: z.strictObject({ id: z.uuid(), name: z.string() }).nullable(),
  /** The owner's device the viewer connects to. */
  hostDeviceId: z.string().regex(DEVICE_ID_PATTERN),
  sharedAt: isoInstant,
  /**
   * When the owner's computer last reported activity in the entry
   * (`share.touch`, CAN-10740); null when it never has. Only when the read
   * asked for {@link LIVE_SHARE_READ_FEATURES.activity}.
   */
  activityAt: isoInstant.nullable().optional(),
  /**
   * Whether the caller has opened the share (`sharedWithMe.open`); a share
   * never opened is a new invite. Only when the read asked for
   * {@link LIVE_SHARE_READ_FEATURES.activity}.
   */
  opened: z.boolean().optional(),
});
export type LiveShareSharedWithMe = z.output<
  typeof LiveShareSharedWithMeSchema
>;

export const LiveShareSharedWithMeResultSchema = z.strictObject({
  shares: z.array(LiveShareSharedWithMeSchema),
  nextCursor: cursor.nullable(),
  /**
   * Where this web serves account avatars (CAN-10562), only when the read
   * asked for {@link LIVE_SHARE_READ_FEATURES.identity}: a viewer loads a
   * person's avatar from another person's computer only when its URL starts
   * with this, so a share's owner can't make the viewer's computer fetch
   * anything else. Absent when the web has no avatar store configured.
   */
  accountAvatarUrlPrefix: z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .optional(),
  /**
   * The web's time of this read (CAN-10740), only when the read asked for
   * {@link LIVE_SHARE_READ_FEATURES.activity}: a viewer compares each
   * share's `activityAt` with when it last had the share open in the web's
   * time, never its own clock's.
   */
  readAt: isoInstant.optional(),
});
export type LiveShareSharedWithMeResult = z.output<
  typeof LiveShareSharedWithMeResultSchema
>;

/**
 * The caller opened a share they were invited to (CAN-10562): from now on
 * their grant counts as accepted, and their profile reaches the share's
 * owner and other viewers. Sent by the viewer's desktop when the person opens
 * the share, never by the background presence connection, so being invited
 * and having the app running tells the owner nothing.
 */
export const LiveShareSharedWithMeOpenParamsSchema = z.strictObject({
  grantId: z.uuid(),
});
export type LiveShareSharedWithMeOpenParams = z.output<
  typeof LiveShareSharedWithMeOpenParamsSchema
>;

export const LiveShareSharedWithMeOpenResultSchema = z.strictObject({
  /** True when this call recorded the acceptance; false when it already was. */
  accepted: z.boolean(),
});
export type LiveShareSharedWithMeOpenResult = z.output<
  typeof LiveShareSharedWithMeOpenResultSchema
>;

/**
 * The owner's computer saw activity in a shared entry (CAN-10740): a chat
 * turn, a message or a new chat. The web records its own time, so the
 * entry's viewers can mark it unread in "Shared with you". Only the share's
 * owner can touch it; anything else reads as not_found.
 */
export const LiveShareTouchParamsSchema = z.strictObject({
  shareId: z.uuid(),
});
export type LiveShareTouchParams = z.output<typeof LiveShareTouchParamsSchema>;

export const LiveShareTouchResultSchema = z.strictObject({
  /**
   * False when the share's activity was recorded moments ago: the web keeps
   * at most one write per share every {@link LIVE_SHARE_TOUCH_MIN_INTERVAL_MS}.
   */
  touched: z.boolean(),
});
export type LiveShareTouchResult = z.output<typeof LiveShareTouchResultSchema>;

/** A share's activity is written at most this often (CAN-10740). */
export const LIVE_SHARE_TOUCH_MIN_INTERVAL_MS = 10_000;

/**
 * The caller removes a share from their own "Shared with you" list
 * (CAN-10738). Only the list changes: the owner's grant stands, the owner
 * is told nothing, and the owner adding this person again brings it back.
 */
export const LiveShareSharedWithMeDismissParamsSchema = z.strictObject({
  grantId: z.uuid(),
});
export type LiveShareSharedWithMeDismissParams = z.output<
  typeof LiveShareSharedWithMeDismissParamsSchema
>;

export const LiveShareSharedWithMeDismissResultSchema = z.strictObject({
  /** True when this call removed it; false when it already was. */
  dismissed: z.boolean(),
});
export type LiveShareSharedWithMeDismissResult = z.output<
  typeof LiveShareSharedWithMeDismissResultSchema
>;

/** Operation-specific error codes. */
export const LIVE_SHARE_ERROR_CODES = {
  /** A share holds at most LIVE_SHARE_MAX_VIEWERS people, pending invites included. */
  viewerLimit: 'core.liveShare.viewerLimit',
  /** The organization turned off sharing outside the organization. */
  outsideSharingDisabled: 'core.liveShare.outsideSharingDisabled',
  /** Too many people added in the last hour. */
  rateLimited: 'core.liveShare.rateLimited',
  storeUnavailable: 'core.liveShare.storeUnavailable',
  /**
   * The server can't confirm who owns the entry's workspace: its project
   * binding is released, detached, malformed or ambiguous, or the owner left
   * its organization. Nothing is shared and nobody can be added (D28).
   */
  workspaceUnverified: 'core.liveShare.workspaceUnverified',
  /**
   * The entry's workspace now belongs to another organization (or none) than
   * the share does, so nobody can be added. End the share and share again.
   */
  organizationChanged: 'core.liveShare.organizationChanged',
} as const;

/** Owners' writes and reads of their own shares. */
export const LIVE_SHARE_OWNER_GRANT = 'core.liveShare.owner';
/** A person's own "Shared with you" list. */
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

// Web-core only. Do not compose into desktop or daemon definitions.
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

// Web-core only. Do not compose into desktop or daemon definitions.
export const CORE_LIVE_SHARE_INSTRUCTIONS = defineCanopyInstructionRegistry(
  'core',
  {
    'core.liveShare.share.create': defineCanopyInstruction({
      ...BASE,
      // Version 2 (CAN-10169): the workspace replaced the desktop-named
      // organization. No released desktop called version 1.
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
        // The share's workspace binding no longer stands (CAN-10177).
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
