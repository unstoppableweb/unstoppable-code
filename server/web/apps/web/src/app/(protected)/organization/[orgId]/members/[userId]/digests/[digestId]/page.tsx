import type { JSX } from 'react';
import { notFound } from 'next/navigation';
import { OrganizationMemberDigestPage } from '@canopy/ui-app/settings/digests/OrganizationMemberDigestPage';
import { requireDigestPageViewer } from '@/lib/digests/digest-page-viewer';
import { readFeaturedMemberDigest } from '@/lib/settings/digest-page-data';
import { loadMemberProfilePageData } from '../../member-profile-page-data';

interface FeaturedMemberDigestPageProps {
  params: Promise<{ orgId: string; userId: string; digestId: string }>;
}

export default async function FeaturedMemberDigestPage({
  params,
}: FeaturedMemberDigestPageProps): Promise<JSX.Element> {
  const { orgId, userId, digestId } = await params;
  const { userId: viewerUserId } = await requireDigestPageViewer('digest-list');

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
