import type { JSX } from 'react';
import { notFound } from 'next/navigation';
import { OrganizationDigestsPage } from '@canopy/ui-app/settings/digests/OrganizationDigestsPage';
import { requireDigestPageViewer } from '@/lib/digests/digest-page-viewer';
import { readOrganizationDigestArchive } from '@/lib/settings/digest-page-data';
import { toOrganizationTeamPageDto } from '@/lib/settings/organization-team-page-data';
import { loadTeamPageData } from '../team-page-data';

interface OrgDigestsPageProps {
  params: Promise<{ orgId: string }>;
}

/**
 * `/organization/[orgId]/digests` — the org's digest archive, visible to any
 * member and rendered inside the normal organization page shell so it keeps
 * the org switcher, overview header, and page header instead of being a
 * detached settings-only page. The shared team-page loader owns UUID,
 * Teams-flag, membership, and lapsed-org behavior; the read service
 * independently scopes the rows so the page and API cannot drift on data
 * authorization.
 */
export default async function OrgDigestsPage({
  params,
}: OrgDigestsPageProps): Promise<JSX.Element> {
  const { orgId } = await params;
  // `org-digest-list` is the SAME surface the left nav gates on
  // (`loadTeamPageData` → `team.digestsEnabled`), so a deep link into this
  // archive can no longer resolve differently from the row that points at it.
  const [{ userId }, team] = await Promise.all([
    requireDigestPageViewer('org-digest-list'),
    loadTeamPageData(orgId),
  ]);

  // A lapsed org renders the shell's standard lapsed panel, exactly as Feed
  // and Statistics do — `digests` is deliberately outside LAPSED_LIVE_TABS.
  // The archive read is still skipped (`archive` is null): the point of the
  // lapse is that org features pause. Members can read the archive but cannot
  // request a digest — the POST route 403s for them — so `request` is null
  // and the form is only mounted for editors. The read is shared with the
  // hosted settings endpoint (`organization.digests` page data).
  const archive = await readOrganizationDigestArchive(userId, orgId, team);
  if (archive.status !== 'ok') {
    notFound();
  }

  // The shared Digests page renders the archive from the same
  // `organization.digests` DTO desktop receives.
  return (
    <OrganizationDigestsPage
      route={{ scope: 'organization', organizationId: orgId, page: 'digests' }}
      page={{
        kind: 'organization.digests',
        data: { ...toOrganizationTeamPageDto(team), archive: archive.data },
      }}
    />
  );
}
