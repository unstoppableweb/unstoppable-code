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
  return buildBrandMetadata({ brand, origin, index: false, follow: false });
}

export default async function PortalProjectTemplateInstallResumePage({
  params,
  searchParams,
}: PageProps): Promise<JSX.Element> {
  const { templateId } = await params;
  const raw = (await searchParams)?.[INSTALL_RESUME_HASH_PARAM];
  if (typeof raw !== 'string' || !isWorkspaceTemplateContentHash(raw)) {
    redirect(workspaceTemplateSharePath(templateId));
  }

  return (
    <PublicPageShell>
      <ResumeWorkspaceTemplateInstall shareId={templateId} contentHash={raw} />
    </PublicPageShell>
  );
}
