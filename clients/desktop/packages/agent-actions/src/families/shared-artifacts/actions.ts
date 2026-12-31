import { z } from 'zod';
import {
  MAX_LIVE_ARTIFACT_PORT,
  MAX_SHARED_ARTIFACT_TITLE_LENGTH,
  MIN_LIVE_ARTIFACT_PORT,
  SHARED_ARTIFACT_SITE_REFUSAL_REASONS,
} from '@canopy/protocol/shared-artifacts';

export const SHARED_ARTIFACT_ACTION_TYPES = [
  'shared_artifact.republish',
  'shared_artifact.publish',
  'shared_artifact.list_audiences',
] as const;

const visualSource = z.strictObject({
  type: z.literal('visual'),
  visualId: z.string().trim().min(1).max(4096),
});
const fileSource = z.strictObject({
  type: z.literal('file'),
  path: z.string().trim().min(1).max(4096),
});

const source = z.discriminatedUnion('type', [visualSource, fileSource]);

const localPortSource = z.strictObject({
  type: z.literal('localPort'),
  port: z
    .number()
    .int()
    .min(MIN_LIVE_ARTIFACT_PORT)
    .max(MAX_LIVE_ARTIFACT_PORT),
  artifactId: z.uuid().optional(),
});

const publishSource = z.discriminatedUnion('type', [
  visualSource,
  fileSource,
  localPortSource,
]);

const audience = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('private') }),
  z.strictObject({ scope: z.literal('team'), teamId: z.uuid() }),
  z.strictObject({
    scope: z.literal('organization'),
    organizationId: z.uuid(),
  }),
]);

export const sharedArtifactActionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('shared_artifact.republish'),
    artifactId: z.uuid().optional(),
    source,
  }),
  z.strictObject({
    type: z.literal('shared_artifact.publish'),
    source: publishSource,
    title: z
      .string()
      .trim()
      .min(1)
      .max(MAX_SHARED_ARTIFACT_TITLE_LENGTH)
      .optional(),
    audience: audience.optional(),
    public: z.boolean().optional(),
  }),
  z.strictObject({ type: z.literal('shared_artifact.list_audiences') }),
]);

export type SharedArtifactAction = z.output<typeof sharedArtifactActionSchema>;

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
export type AgentLiveArtifactSource = z.output<typeof localPortSource>;
export type AgentSharedArtifactAudience = z.output<typeof audience>;

export interface AgentSharedArtifactRepublishRequest {
  readonly artifactId?: string;
  readonly source: AgentSharedArtifactSource;
}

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

export type SharedArtifactRepublishOutcome =
  | {
      readonly status: 'published' | 'unchanged';
      readonly artifactId: string;
      readonly revisionNumber: number;
    }
  | {
      readonly status: 'refused';
      readonly reason: SharedArtifactRepublishRefusal;
      readonly page?: string;
    };

export interface AgentSharedArtifactPublishRequest {
  readonly source: AgentSharedArtifactSource;
  readonly title?: string;
  readonly audience?: AgentSharedArtifactAudience;
  readonly public?: boolean;
}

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
      readonly status: 'created' | 'updated' | 'unchanged';
      readonly artifactId: string;
      readonly title: string;
      readonly revisionNumber: number;
      readonly url: string;
      readonly access: SharedArtifactPublishedAccess;
      readonly publicLinkPaused?: true;
    }
  | {
      readonly status: 'refused';
      readonly reason: SharedArtifactPublishRefusal;
      readonly page?: string;
      readonly artifactId?: string;
      readonly url?: string;
      readonly contentPublished?: true;
    };

export interface AgentLiveArtifactPublishRequest {
  readonly port: number;
  readonly artifactId?: string;
  readonly title?: string;
  readonly audience?: AgentSharedArtifactAudience;
  readonly public?: boolean;
}

export const LIVE_ARTIFACT_PUBLISH_REFUSALS = [
  'notListening',
  'portNotInWorkspace',
  'portOwnershipUnavailable',
  'liveArtifactsDisabled',
  'tooManyLiveArtifacts',
  'portInUse',
  'portSharedByPerson',
  'audienceRequired',
  'audienceUnavailable',
  'publicSharingDisabled',
  'publicationDisabled',
  'takenDown',
  'notFound',
  'surface_unavailable',
] as const;
export type LiveArtifactPublishRefusal =
  (typeof LIVE_ARTIFACT_PUBLISH_REFUSALS)[number];

export type LiveArtifactPublishOutcome =
  | {
      readonly status: 'created' | 'repointed' | 'updated' | 'unchanged';
      readonly artifactId: string;
      readonly title: string;
      readonly url: string;
      readonly access: SharedArtifactPublishedAccess;
      readonly live: {
        readonly port: number;
        readonly connected: boolean;
      };
    }
  | {
      readonly status: 'refused';
      readonly reason: LiveArtifactPublishRefusal;
      readonly artifactId?: string;
      readonly url?: string;
    };

export interface SharedArtifactAudienceOption {
  readonly scope: 'team' | 'organization';
  readonly id: string;
  readonly name: string;
  readonly organizationId?: string;
  readonly organizationName?: string;
}

export type SharedArtifactListAudiencesOutcome =
  | {
      readonly status: 'listed';
      readonly audiences: readonly SharedArtifactAudienceOption[];
      readonly truncated?: true;
    }
  | { readonly status: 'refused'; readonly reason: 'surface_unavailable' };
