import type { Metadata } from 'next';
import type { JSX } from 'react';
// The copy module alone: the components barrel is client-only.
import { WORKFLOWS_PAGE_TITLE } from '@canopy/ui-shared/components/page-header-copy';
import { WebWorkflowsLibraryPage } from '@/components/workflows/web-workflows-library-page';
import { resolveWebWorkflowsUser } from '../workflows-access';

export const metadata: Metadata = { title: WORKFLOWS_PAGE_TITLE };

/**
 * Workflows › Library on the web (CAN-6341): the workflows a cloud run can
 * use, each started from the cloud Run dialog.
 */
export default async function PortalWorkflowsLibraryPage(): Promise<JSX.Element> {
  await resolveWebWorkflowsUser();
  return <WebWorkflowsLibraryPage />;
}
