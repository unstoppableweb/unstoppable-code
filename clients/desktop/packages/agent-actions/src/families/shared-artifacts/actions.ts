import { z } from 'zod';
import {
  MAX_SHARED_ARTIFACT_TITLE_LENGTH,
  SHARED_ARTIFACT_SITE_REFUSAL_REASONS,
} from '@canopy/protocol/shared-artifacts';

export const SHARED_ARTIFACT_ACTION_TYPES = [
  'shared_artifact.republish',
  'shared_artifact.publish',
  'shared_artifact.list_audiences',
] as const;

/** A `vis_` id this chat showed, or a workspace file or site folder. */
const source = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('visual'),
    visualId: z.string().trim().min(1).max(4096),
  }),
  z.strictObject({
    type: z.literal('file'),
    path: z.string().trim().min(1).max(4096),
  }),
]);

/**
 * Who can open an artifact, as the person chose it: only themselves, one of
 * their teams, or their organization. The ids come from
 * `shared_artifact.list_audiences`; the server checks membership.
 */
const audience = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('private') }),
  z.strictObject({ scope: z.literal('team'), teamId: z.uuid() }),
  z.strictObject({
    scope: z.literal('organization'),
    organizationId: z.uuid(),
  }),
]);

/**
 * `shared_artifact.republish` (CAN-8019): publish new content to the shared
 * artifact this automation run was given. The source is the same shape as
 * `sharing.open_dialog`'s artifact target, resolved against the calling
 * chat's own scope. It names no title, audience, automation or grant: the
 * host reads the automation from its own run state and the grant from the
 * automation's binding, never from arguments.
 *
 * `shared_artifact.publish`: publish a source as a shared artifact for the
 * audience the person chose, with no dialog. The first publish of a source
 * creates the artifact; a later one updates its content and access in place,
 * so the link stays the same.
 *
 * `shared_artifact.list_audiences`: the teams and organizations the signed-in
 * person can share with, so the agent can ask them which one.
 */
export const sharedArtifactActionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('shared_artifact.republish'),
    /** Optional: omitted uses the run's bound artifact; present must equal it. */
    artifactId: z.uuid().optional(),
    source,
  }),
  z.strictObject({
    type: z.literal('shared_artifact.publish'),
    source,
    title: z
      .string()
      .trim()
      .min(1)
      .max(MAX_SHARED_ARTIFACT_TITLE_LENGTH)
      .optional(),
    /** Required for a new artifact; omitted keeps an existing one's access. */
    audience: audience.optional(),
    /** Turns the anyone-with-the-link URL on or off; omitted keeps it. */
    public: z.boolean().optional(),
  }),
  z.strictObject({ type: z.literal('shared_artifact.list_audiences') }),
]);

export type SharedArtifactAction = z.output<typeof sharedArtifactActionSchema>;

/**
 * The Orchestrator's `shared_artifact.publish` and `list_audiences` (the
 * surface a Slack or Bot turn uses). It has no worktree of its own, so a
 * file publish names the task whose workspace holds the file with
 * `projectId` and `worktreeId`, as its `pipeline.run` does; main validates
 * the pair and strips it before the shared action runs. Without them, the
 * source resolves in the Orchestrator chat itself (a visual it showed).
 */
export const appAdvisorSharedArtifactActionSchema = z
  .discriminatedUnion('type', [
    sharedArtifactActionSchema.options[1].extend({
      projectId: z.string().min(1).optional(),
      worktreeId: z.string().min(1).optional(),
    }),
    sharedArtifactActionSchema.options[2],
  ])
  .superRefine((action, ctx) => {
    if (action.type !== 'shared_artifact.publish') return;
    if ((action.projectId === undefined) !== (action.worktreeId === undefined))
      ctx.addIssue({
        code: 'custom',
        path: ['projectId'],
        message:
          'Name the task holding the file with both projectId and worktreeId, or neither for a visual this chat showed.',
      });
  });
export type AppAdvisorSharedArtifactAction = z.output<
  typeof appAdvisorSharedArtifactActionSchema
>;

export type SharedArtifactRepublishAction = Extract<
  SharedArtifactAction,
  { type: 'shared_artifact.republish' }
>;
export type SharedArtifactPublishAction = Extract<
  SharedArtifactAction,
  { type: 'shared_artifact.publish' }
>;

export type AgentSharedArtifactSource = z.output<typeof source>;
export type AgentSharedArtifactAudience = z.output<typeof audience>;

/** What the port publishes; the host supplies the automation and grant. */
export interface AgentSharedArtifactRepublishRequest {
  readonly artifactId?: string;
  readonly source: AgentSharedArtifactSource;
}

/**
 * Why a republish published nothing. `grantRequired` covers every reason the
 * call holds no grant (no automation run, no binding, another artifact or
 * account, or a server refusal), so a caller can't tell them apart.
 * `surface_unavailable`: the feature is off, nobody is signed in, or the
 * network failed. The site details (CAN-8079) say why a folder couldn't be
 * prepared as a site; they refine `unsupportedContent` and are never sent to
 * the server.
 */
export const SHARED_ARTIFACT_REPUBLISH_REFUSALS = [
  'grantRequired',
  'tooLarge',
  'unsupportedContent',
  'quotaExceeded',
  'publicationDisabled',
  'takenDown',
  'uploadNotReady',
  'notFound',
  'surface_unavailable',
  ...SHARED_ARTIFACT_SITE_REFUSAL_REASONS,
] as const;
export type SharedArtifactRepublishRefusal =
  (typeof SHARED_ARTIFACT_REPUBLISH_REFUSALS)[number];

/** The port's answer: a publication, a no-op, or a typed refusal. */
export type SharedArtifactRepublishOutcome =
  | {
      readonly status: 'published' | 'unchanged';
      readonly artifactId: string;
      readonly revisionNumber: number;
    }
  | {
      readonly status: 'refused';
      readonly reason: SharedArtifactRepublishRefusal;
      /** A site refusal's failing page, site-relative (CAN-8079, R13). */
      readonly page?: string;
    };

/** What `shared_artifact.publish` asks the port to do. */
export interface AgentSharedArtifactPublishRequest {
  readonly source: AgentSharedArtifactSource;
  readonly title?: string;
  readonly audience?: AgentSharedArtifactAudience;
  readonly public?: boolean;
}

/**
 * Why a publish published nothing, or stopped partway. `audienceRequired`:
 * a new artifact needs the person's choice of audience. `audienceUnavailable`:
 * the account can't share with that team or organization.
 * `publicSharingDisabled`: the organization doesn't allow public links.
 */
export const SHARED_ARTIFACT_PUBLISH_REFUSALS = [
  'audienceRequired',
  'audienceUnavailable',
  'publicSharingDisabled',
  'tooLarge',
  'unsupportedContent',
  'quotaExceeded',
  'publicationDisabled',
  'takenDown',
  'uploadNotReady',
  'notFound',
  'surface_unavailable',
  ...SHARED_ARTIFACT_SITE_REFUSAL_REASONS,
] as const;
export type SharedArtifactPublishRefusal =
  (typeof SHARED_ARTIFACT_PUBLISH_REFUSALS)[number];

/** Who can open the artifact now, by the share panel's General access rule. */
export type SharedArtifactPublishedAccess =
  | { readonly audience: 'private' }
  | {
      readonly audience: 'team' | 'organization';
      readonly id: string;
      readonly name: string | null;
    }
  | { readonly audience: 'public' };

export type SharedArtifactPublishOutcome =
  | {
      /** created: a new artifact; updated: new content or access; unchanged: neither. */
      readonly status: 'created' | 'updated' | 'unchanged';
      readonly artifactId: string;
      readonly title: string;
      readonly revisionNumber: number;
      readonly url: string;
      readonly access: SharedArtifactPublishedAccess;
      /** The public link is on but the organization has paused public links. */
      readonly publicLinkPaused?: true;
    }
  | {
      readonly status: 'refused';
      readonly reason: SharedArtifactPublishRefusal;
      readonly page?: string;
      /**
       * Set when the artifact exists but an access change failed, so the
       * agent can say what is live.
       */
      readonly artifactId?: string;
      readonly url?: string;
      /** The new content is live; only the access change failed. */
      readonly contentPublished?: true;
    };

/** One place the signed-in person can share to. */
export interface SharedArtifactAudienceOption {
  readonly scope: 'team' | 'organization';
  readonly id: string;
  readonly name: string;
  /** For a team, the organization it belongs to. */
  readonly organizationId?: string;
  readonly organizationName?: string;
}

export type SharedArtifactListAudiencesOutcome =
  | {
      readonly status: 'listed';
      readonly audiences: readonly SharedArtifactAudienceOption[];
      /** More teams or organizations exist than one list holds. */
      readonly truncated?: true;
    }
  | { readonly status: 'refused'; readonly reason: 'surface_unavailable' };
