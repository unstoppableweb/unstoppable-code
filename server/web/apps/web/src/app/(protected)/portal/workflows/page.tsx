import type { Metadata } from 'next';
import type { JSX } from 'react';
// The copy module alone: the components barrel is client-only.
import { WORKFLOWS_PAGE_TITLE } from '@canopy/ui-shared/components/page-header-copy';
import { WebWorkflowsRunsPage } from '@/components/workflows/web-workflows-runs-page';
import { resolveWebWorkflowsUser } from './workflows-access';

export const metadata: Metadata = { title: WORKFLOWS_PAGE_TITLE };

/**
 * Workflows › Runs on the web (CAN-6341): the account's cloud runs, and the
 * run `?run=` names open over them.
 */
export default async function PortalWorkflowsPage(): Promise<JSX.Element> {
  await resolveWebWorkflowsUser();
  return <WebWorkflowsRunsPage />;
}
