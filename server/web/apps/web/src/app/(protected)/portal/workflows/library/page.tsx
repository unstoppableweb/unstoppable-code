import type { Metadata } from 'next';
import type { JSX } from 'react';
import { WORKFLOWS_PAGE_TITLE } from '@canopy/ui-shared/components/page-header-copy';
import { WebWorkflowsLibraryPage } from '@/components/workflows/web-workflows-library-page';
import { resolveWebWorkflowsUser } from '../workflows-access';

export const metadata: Metadata = { title: WORKFLOWS_PAGE_TITLE };

export default async function PortalWorkflowsLibraryPage(): Promise<JSX.Element> {
  await resolveWebWorkflowsUser();
  return <WebWorkflowsLibraryPage />;
}
