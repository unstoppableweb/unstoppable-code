import type { JSX } from 'react';
import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import {
  isWorkspaceTemplateContentHash,
  workspaceTemplateSharePath,
} from '@canopy/protocol';
import { PublicPageShell } from '@/components/profile/PublicPageShell';
import { INSTALL_RESUME_HASH_PARAM } from '@/components/remote-control/plugins/project-templates/install-resume-path';
import { ResumeWorkspaceTemplateInstall } from '@/components/remote-control/plugins/project-templates/ResumeWorkspaceTemplateInstall';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { buildBrandMetadata } from '@/lib/metadata';
import { getRequestOrigin } from '@/lib/request-origin';

interface PageProps {
  params: Promise<{ templateId: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

export async function generateMetadata(): Promise<Metadata> {
  const [brand, origin] = await Promise.all([
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  // Never indexable: this is a one-visitor waypoint in the middle of a sign-in
  // round trip, not content. The detail it resumes is the indexable surface.
  return buildBrandMetadata({ brand, origin, index: false, follow: false });
}

/**
 * Resume target for a project-template install that crossed sign-in.
 *
 * Two placement rules are load-bearing:
 *
 * - One segment BELOW the public detail. The public-Marketplace predicate
 *   admits exact list and detail shapes only, so a visitor with no session is
 *   bounced to `/login?callbackURL=<this path + search>` by the proxy and
 *   `/auth-complete` returns them here afterwards. That bounce is the whole
 *   mechanism that carries the install across sign-in.
 * - OUTSIDE `(protected)`, so that layout's PENDING gate — which drops the
 *   callbackURL — never runs on it. The dynamic segment keeps the detail
 *   route's name (`templateId`), as sibling routes at one path must.
 *
 * Nothing here touches the database: the page only validates the pinned hash
 * and hands off to a client component that runs the install as a POST server
 * action, which checks the session, the share's current visibility and the
 * content hash again. A GET render has no side effect.
 */
export default async function PortalProjectTemplateInstallResumePage({
  params,
  searchParams,
}: PageProps): Promise<JSX.Element> {
  const { templateId } = await params;
  const raw = (await searchParams)?.[INSTALL_RESUME_HASH_PARAM];
  // A missing, repeated, or malformed pin means we cannot prove what the
  // visitor reviewed, and installing anyway would quietly give up the review
  // guarantee. Send them to the detail to read it and press the button.
  if (typeof raw !== 'string' || !isWorkspaceTemplateContentHash(raw)) {
    redirect(workspaceTemplateSharePath(templateId));
  }

  return (
    <PublicPageShell>
      <ResumeWorkspaceTemplateInstall shareId={templateId} contentHash={raw} />
    </PublicPageShell>
  );
}
