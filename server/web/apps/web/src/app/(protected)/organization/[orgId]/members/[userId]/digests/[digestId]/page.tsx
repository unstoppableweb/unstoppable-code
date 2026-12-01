import type { JSX } from 'react';
import { notFound } from 'next/navigation';
import { OrganizationMemberDigestPage } from '@canopy/ui-app/settings/digests/OrganizationMemberDigestPage';
import { requireDigestPageViewer } from '@/lib/digests/digest-page-viewer';
import { readFeaturedMemberDigest } from '@/lib/settings/digest-page-data';
import { loadMemberProfilePageData } from '../../member-profile-page-data';

interface FeaturedMemberDigestPageProps {
  params: Promise<{ orgId: string; userId: string; digestId: string }>;
}

/**
 * `/organization/:orgId/members/:userId/digests/:digestId` — a personal digest
 * its owner deliberately featured on their profile for THIS organization.
 *
 * Authorization lives entirely in `getFeaturedMemberDigest`: viewer and subject
 * must both be current members of the same non-deleted org, and the digest must
 * be a READY personal digest with a live feature row. Every failure is a 404,
 * so the URL cannot confirm that a digest or a membership exists.
 *
 * The projection is share-safe by construction — the service calls the
 * `includeCosts: false / share: true / includeShareLink: false` serializer
 * rather than the owner view — and the shared page renders it with inert
 * links, no Share control and no cadence-settings link: the viewer owns
 * neither.
 */
export default async function FeaturedMemberDigestPage({
  params,
}: FeaturedMemberDigestPageProps): Promise<JSX.Element> {
  const { orgId, userId, digestId } = await params;
  // `digest-list` is the surface the member-profile Digests tab and its list
  // API both evaluate, so this destination cannot bucket away from the link
  // that reaches it.
  const { userId: viewerUserId } = await requireDigestPageViewer('digest-list');

  // The service raises `DigestProfileError`, which is not a Next navigation
  // signal; `readFeaturedMemberDigest` reports it as `not_found` so the
  // "every failure is a 404" contract above holds. It also walks Older/Newer
  // over exactly what THIS ROUTE can serve (`scope: 'featured'`), and is
  // shared with the hosted settings endpoint (`organization.memberDigest`).
  const [report, profile] = await Promise.all([
    readFeaturedMemberDigest({
      viewerUserId,
      organizationExternalId: orgId,
      memberExternalId: userId,
      digestExternalId: digestId,
    }),
    loadMemberProfilePageData(orgId, userId),
  ]);
  if (report.status !== 'ok') {
    notFound();
  }

  return (
    <OrganizationMemberDigestPage
      route={{
        scope: 'organization',
        organizationId: profile.org.id,
        page: 'members',
        userId: profile.member.id,
        digestId,
      }}
      page={{
        kind: 'organization.memberDigest',
        data: {
          org: { id: profile.org.id, name: profile.org.name },
          member: { id: profile.member.id, name: profile.member.name },
          digest: report.data.digest,
          neighbors: report.data.neighbors,
        },
      }}
    />
  );
}
