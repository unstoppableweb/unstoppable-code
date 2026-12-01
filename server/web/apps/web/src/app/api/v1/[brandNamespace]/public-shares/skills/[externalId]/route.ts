import { v1Route } from '@/lib/observability/api-route';
import { requireBrandForRoute } from '@/lib/brand';
import { getMarketplaceSkillShare } from '@/lib/plugin-marketplaces/marketplace-skills';
import { getPublicSkillShare } from '@/lib/skills/skill-service';
import type { PublicSkillShareSnapshot } from '@canopy/protocol';
import { readPipelinePackageClientVersion } from '@/lib/pipelines/pipeline-package-auth';

interface PublicShareRouteContext {
  params: Promise<{ brandNamespace: string; externalId: string }>;
}

/**
 * Anonymous pinned-snapshot resolve for the desktop deep-link landing view
 * (CAN-2361). Serves the same data the public `/share/skills/<id>` page
 * renders — the pinned share snapshot, never the live skill — so the desktop
 * app can show exactly the version the recipient saw on the web. Unknown,
 * revoked, and tombstoned-owner shares are one uniform 404.
 */
export const GET = v1Route(
  '[brandNamespace]/public-shares/skills/[externalId]',
  async (
    request: Request,
    { params }: PublicShareRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const { externalId } = await params;
    const publisherShare = await getMarketplaceSkillShare(
      brandOrResponse.id,
      externalId,
    );
    const share = publisherShare ?? (await getPublicSkillShare(externalId));
    if (!share) {
      return Response.json({ error: 'Share not found' }, { status: 404 });
    }

    // Serve the package only to a client that can read it. Unlike the pipeline
    // route this does not answer 426: a pipeline is not runnable without its
    // package, but a skill's SKILL.md installs fine on its own, so an older
    // desktop gets the definition-only projection it already understands
    // instead of being refused the skill.
    const clientVersion = readPipelinePackageClientVersion(request);
    const packageReadable =
      share.package !== undefined &&
      clientVersion !== null &&
      clientVersion >= (share.packageClientVersion ?? 1);

    // A publisher adapter is unusable without its support tree. Never send
    // an older client a definition-only wrapper.
    if (publisherShare && !packageReadable)
      return Response.json(
        { error: 'Update the desktop app to install this skill package.' },
        { status: 426, headers: { 'Cache-Control': 'no-store' } },
      );

    const body: PublicSkillShareSnapshot = {
      ...(publisherShare
        ? {
            publisher: {
              name: publisherShare.publisher.name,
              sourceUrl: publisherShare.publisher.sourceUrl,
              license: publisherShare.publisher.license,
              pluginName: publisherShare.publisher.pluginName,
            },
          }
        : {}),
      entity: 'skill',
      externalId: externalId.toLowerCase(),
      name: share.pinnedName,
      description: share.pinnedDescription,
      rawSkill: share.pinnedRawSkill,
      contentHash: share.pinnedContentHash,
      dependencies: share.pinnedDependencies,
      ...(packageReadable
        ? { distributionMode: share.distributionMode, package: share.package }
        : {}),
      authorUsername: share.authorUsername,
      updatedAt: share.updatedAt,
    };
    return Response.json(body, {
      headers: { 'Cache-Control': 'no-store' },
    });
  },
);
