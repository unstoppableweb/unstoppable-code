import { z } from 'zod';
import { isDigestsEnabled } from '@/lib/feature-flags/digests';
import {
  DigestProfileError,
  listDigestProfileAudiences,
  setDigestProfileFeature,
} from '@/lib/digests/digest-profile-service';
import {
  DigestReadError,
  getOrgDigest,
  getUserDigest,
  rotateOrgDigestShareSlug,
  rotateUserDigestShareSlug,
  setOrgDigestSharing,
  setUserDigestSharing,
} from '@/lib/digests/digest-read-service';
import { defineTool } from '../../define-tool';
import { resolveOrganizationTarget } from '../../organization-target';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type ToolError,
} from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';

const canonicalUuid = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );

const shareLinkAction = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('set-sharing'),
    sharingEnabled: z.boolean(),
    organizationId: canonicalUuid.optional(),
  }),
  z.strictObject({
    kind: z.literal('rotate'),
    currentShareSlug: canonicalUuid,
    organizationId: canonicalUuid.optional(),
  }),
  z.strictObject({
    kind: z.literal('set-profile-feature'),
    organizationId: canonicalUuid,
    featured: z.boolean(),
  }),
]);

const sharingInput = z.strictObject({
  digestId: canonicalUuid,
  action: shareLinkAction,
});

// Only the share state: a report body could exceed the result size limit and
// turn a saved change into a reported failure.
const sharedDigestFields = {
  externalId: canonicalUuid,
  sharingEnabled: z.boolean(),
  shareSlug: canonicalUuid,
};
const sharedDigestSchema = z.strictObject({
  ...sharedDigestFields,
  shareUrl: z.url(),
});
// Drops the report fields the digest service also returns; the headline
// names the digest on the confirmation page.
const sharedDigestSource = z.object({
  ...sharedDigestFields,
  sharePath: z.string(),
  headline: z.string().nullable(),
});

const sharingOutput = z.strictObject({
  result: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('share-link'),
      digest: sharedDigestSchema,
    }),
    z.strictObject({
      kind: z.literal('profile-feature'),
      profileFeature: z.strictObject({
        organizationId: canonicalUuid,
        featured: z.boolean(),
      }),
    }),
  ]),
});

type SharingInput = z.infer<typeof sharingInput>;
type SharingAction = SharingInput['action'];
type SharedDigest = z.infer<typeof sharedDigestSource>;
type SharingOutput = z.infer<typeof sharingOutput>;

const sharingTargetResolvers = [
  {
    argument: 'digestId',
    resourceKind: 'digest',
    resolution: 'server_authoritative',
  },
  {
    argument: 'organizationId',
    resourceKind: 'organization',
    resolution: 'server_authoritative',
  },
] as const;

function safeDisplayName(value: string, fallback: string): string {
  const cleaned = value
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return [...cleaned].slice(0, 120).join('') || fallback;
}

function notFound(): ToolError {
  return toolError('not_found', 'The digest was not found.');
}

function disabled(): ToolError {
  return toolError('tool_disabled', 'Digest sharing is not available.');
}

function mapServiceError(error: unknown): ToolError | null {
  if (error instanceof DigestReadError) {
    return error.status === 404
      ? notFound()
      : toolError('internal_error', 'The digest could not be updated.');
  }
  if (error instanceof DigestProfileError) {
    if (error.status === 404) return notFound();
    if (error.status === 403) {
      return toolError(
        'capability_missing',
        "This organization's plan doesn't include Teams.",
      );
    }
    return toolError('internal_error', 'The digest could not be updated.');
  }
  return null;
}

function laneFor(
  action: SharingAction,
): 'digest-detail-share' | 'org-digest-detail-share' | 'digest-list' {
  if (action.kind === 'set-profile-feature') return 'digest-list';
  return action.organizationId === undefined
    ? 'digest-detail-share'
    : 'org-digest-detail-share';
}

async function requireLane(action: SharingAction): Promise<ToolError | null> {
  try {
    return (await isDigestsEnabled(laneFor(action))) ? null : disabled();
  } catch {
    return disabled();
  }
}

async function authorizeOrganizationAction(
  action: SharingAction,
  context: ServerAuthorizedToolContext,
): Promise<
  | { ok: true; organizationName: string }
  | { ok: false; error: ToolError }
  | null
> {
  const organizationId = action.organizationId;
  if (organizationId === undefined) return null;

  const profileAction = action.kind === 'set-profile-feature';
  const target = await resolveOrganizationTarget(context, organizationId, {
    access: 'write',
    // Granting a personal digest on an organization profile is restricted to
    // org owners. Revoking remains available to any current member so an
    // existing grant can always be withdrawn.
    minRole: profileAction ? (action.featured ? 'OWNER' : null) : 'ADMIN',
  });
  return target.ok
    ? { ok: true, organizationName: target.organization.name }
    : { ok: false, error: target.error };
}

async function getDigestForAction(
  digestId: string,
  action: SharingAction,
  context: ServerAuthorizedToolContext,
): Promise<SharedDigest> {
  if (
    action.kind === 'set-profile-feature' ||
    action.organizationId === undefined
  ) {
    return sharedDigestSource.parse(
      await getUserDigest(context.user.id, digestId),
    );
  }
  return sharedDigestSource.parse(
    await getOrgDigest(context.user.id, action.organizationId, digestId),
  );
}

function outputForDigest(
  digest: SharedDigest,
  context: ServerAuthorizedToolContext,
): SharingOutput {
  const { externalId, sharingEnabled, shareSlug, sharePath } = digest;
  return {
    result: {
      kind: 'share-link',
      digest: {
        externalId,
        sharingEnabled,
        shareSlug,
        shareUrl: new URL(sharePath, context.origin).href,
      },
    },
  };
}

function outputForProfileFeature(input: {
  organizationId: string;
  featured: boolean;
}): SharingOutput {
  return {
    result: {
      kind: 'profile-feature',
      profileFeature: input,
    },
  };
}

function outcome(
  output: SharingOutput,
  text: string,
): { ok: true; output: SharingOutput; text: string } {
  return { ok: true, output, text };
}

async function prepareSharing(
  input: SharingInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const laneError = await requireLane(input.action);
  if (laneError !== null) return { ok: false, error: laneError };

  try {
    const organization = await authorizeOrganizationAction(
      input.action,
      context,
    );
    if (organization !== null && !organization.ok) return organization;
    const digest = await getDigestForAction(
      input.digestId,
      input.action,
      context,
    );
    const resolvedTargets = [
      {
        resourceKind: 'digest',
        displayName: safeDisplayName(digest.headline ?? '', 'this digest'),
      },
    ];
    if (organization !== null && organization.ok) {
      resolvedTargets.push({
        resourceKind: 'organization',
        displayName: safeDisplayName(
          organization.organizationName,
          'this organization',
        ),
      });
    }
    return { ok: true, resolvedTargets };
  } catch (error) {
    return {
      ok: false,
      error:
        mapServiceError(error) ??
        toolError(
          'internal_error',
          'The sharing action could not be prepared.',
        ),
    };
  }
}

async function reconcileSharing(
  input: SharingInput,
  context: ServerAuthorizedToolContext,
): Promise<
  | ReturnType<typeof toolErrorResult>
  | ReturnType<typeof toolSuccessResult>
  | null
> {
  const laneError = await requireLane(input.action);
  if (laneError !== null) return toolErrorResult(laneError);

  try {
    const organization = await authorizeOrganizationAction(
      input.action,
      context,
    );
    if (organization !== null && !organization.ok) {
      return toolErrorResult(organization.error);
    }

    if (input.action.kind === 'set-profile-feature') {
      const audiences = await listDigestProfileAudiences(
        context.user.id,
        input.digestId,
      );
      const current = audiences.find(
        (audience) => audience.organizationId === input.action.organizationId,
      );
      if (current === undefined || current.featured !== input.action.featured) {
        return null;
      }
      return toolSuccessResult(
        outputForProfileFeature({
          organizationId: current.organizationId,
          featured: current.featured,
        }),
        current.featured
          ? 'The digest is featured on the organization profile.'
          : 'The digest is no longer featured on the organization profile.',
      );
    }

    const digest = await getDigestForAction(
      input.digestId,
      input.action,
      context,
    );
    if (input.action.kind === 'rotate') {
      // Rotation's intended effect is to invalidate the submitted bearer URL.
      // A different current slug proves that outcome, including after the
      // handler committed but lost its response. Never rotate again here.
      return digest.shareSlug === input.action.currentShareSlug
        ? null
        : toolSuccessResult(
            outputForDigest(digest, context),
            'The digest share link was rotated.',
          );
    }
    if (digest.sharingEnabled !== input.action.sharingEnabled) return null;
    return toolSuccessResult(
      outputForDigest(digest, context),
      digest.sharingEnabled
        ? 'The public digest share link is enabled.'
        : 'The public digest share link is disabled.',
    );
  } catch (error) {
    const mapped = mapServiceError(error);
    return mapped === null ? null : toolErrorResult(mapped);
  }
}

/** Changes a digest's public link or its caller-owned personal profile grant. */
export const digestsSharingSet = defineTool({
  name: 'digests_sharing_set',
  server: 'account',
  title: 'Change digest sharing',
  description:
    'Enables or disables a digest public link, rotates its current link, or features your personal digest on an organization profile. Sharing controls are disabled by default; anyone with an enabled public link can view the report.',
  group: 'digests',
  access: 'write',
  requiredScope: 'digests:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  featureGates: ['digests:sharing'],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'sharing',
    action: 'Change sharing for {digest}',
    effects: [
      'Enabling a public link lets anyone who has the link view this digest.',
      'Disabling a public link rotates its URL so previously shared links stop working.',
      'Featuring a personal digest shares it with eligible members of the selected organization.',
      'Rotating a public link immediately invalidates the current URL.',
    ],
    targetResolvers: [...sharingTargetResolvers],
  },
  markers: {
    defaultOff: true,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: true,
    actsOnRemote: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/digests/sharing.test.ts',
    testCase:
      'matches the digest sharing routes and services for personal, org, and profile actions',
  },
  shippingPreconditions: [],
  shippingSlice: 'S3',
  input: sharingInput,
  output: sharingOutput,
  prepare: prepareSharing,
  reconcile: reconcileSharing,
  run: async (input, context) => {
    const laneError = await requireLane(input.action);
    if (laneError !== null) return { ok: false, error: laneError };

    try {
      const organization = await authorizeOrganizationAction(
        input.action,
        context,
      );
      if (organization !== null && !organization.ok) {
        return { ok: false, error: organization.error };
      }

      if (input.action.kind === 'set-profile-feature') {
        const profileFeature = await setDigestProfileFeature({
          ownerUserId: context.user.id,
          digestExternalId: input.digestId,
          organizationExternalId: input.action.organizationId,
          featured: input.action.featured,
        });
        return outcome(
          outputForProfileFeature(profileFeature),
          profileFeature.featured
            ? 'The digest is featured on the organization profile.'
            : 'The digest is no longer featured on the organization profile.',
        );
      }

      const digest =
        input.action.kind === 'rotate'
          ? input.action.organizationId === undefined
            ? await rotateUserDigestShareSlug(
                context.user.id,
                input.digestId,
                input.action.currentShareSlug,
              )
            : await rotateOrgDigestShareSlug(
                context.user.id,
                input.action.organizationId,
                input.digestId,
                input.action.currentShareSlug,
              )
          : input.action.organizationId === undefined
            ? await setUserDigestSharing(
                context.user.id,
                input.digestId,
                input.action.sharingEnabled,
              )
            : await setOrgDigestSharing(
                context.user.id,
                input.action.organizationId,
                input.digestId,
                input.action.sharingEnabled,
              );

      return outcome(
        outputForDigest(sharedDigestSource.parse(digest), context),
        input.action.kind === 'rotate'
          ? 'The digest share link was rotated.'
          : input.action.sharingEnabled
            ? 'The public digest share link is enabled.'
            : 'The public digest share link is disabled.',
      );
    } catch (error) {
      return {
        ok: false,
        error:
          mapServiceError(error) ??
          toolError(
            'internal_error',
            'The sharing action could not be completed.',
          ),
      };
    }
  },
});
