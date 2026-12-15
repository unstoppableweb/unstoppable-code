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
 * A person on a share, as its owner sees them. An email the owner entered
 * reads the same whether it matched an account, so the owner never learns who
 * has one. `viewerId` stays the same when a pending invite is claimed.
 */
export const LiveShareViewerSchema = z.strictObject({
  viewerId: z.uuid(),
  email: z.string().min(3).max(256),
  addedAt: isoInstant,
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
});
export type LiveShareSharedWithMe = z.output<
  typeof LiveShareSharedWithMeSchema
>;

export const LiveShareSharedWithMeResultSchema = z.strictObject({
  shares: z.array(LiveShareSharedWithMeSchema),
  nextCursor: cursor.nullable(),
});
export type LiveShareSharedWithMeResult = z.output<
  typeof LiveShareSharedWithMeResultSchema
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
    params: LiveShareRefParamsSchema,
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
  },
);
