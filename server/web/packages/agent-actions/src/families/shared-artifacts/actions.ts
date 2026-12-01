import { z } from 'zod';
import { SHARED_ARTIFACT_SITE_REFUSAL_REASONS } from '@canopy/protocol/shared-artifacts';

export const SHARED_ARTIFACT_ACTION_TYPES = [
  'shared_artifact.republish',
] as const;

/**
 * `shared_artifact.republish` (CAN-8019): publish new content to the shared
 * artifact this automation run was given. The source is the same shape as
 * `sharing.open_dialog`'s artifact target, resolved against the calling
 * chat's own scope. It names no title, audience, automation or grant: the
 * host reads the automation from its own run state and the grant from the
 * automation's binding, never from arguments.
 */
export const sharedArtifactRepublishActionSchema = z.strictObject({
  type: z.literal('shared_artifact.republish'),
  /** Optional: omitted uses the run's bound artifact; present must equal it. */
  artifactId: z.uuid().optional(),
  source: z.discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('visual'),
      visualId: z.string().trim().min(1).max(4096),
    }),
    z.strictObject({
      type: z.literal('file'),
      path: z.string().trim().min(1).max(4096),
    }),
  ]),
});

export type SharedArtifactRepublishAction = z.output<
  typeof sharedArtifactRepublishActionSchema
>;

/** What the port publishes; the host supplies the automation and grant. */
export interface AgentSharedArtifactRepublishRequest {
  readonly artifactId?: string;
  readonly source:
    | { readonly type: 'visual'; readonly visualId: string }
    | { readonly type: 'file'; readonly path: string };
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
