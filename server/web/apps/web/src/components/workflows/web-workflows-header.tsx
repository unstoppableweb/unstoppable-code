'use client';

import { useRouter } from 'next/navigation';
import type { JSX } from 'react';
import {
  PageHeader,
  WORKFLOWS_PAGE_DESCRIPTION,
  WORKFLOWS_PAGE_TITLE,
  WorkflowsTabBar,
} from '@canopy/ui-shared/components';
import type { WorkflowsTabId } from '@canopy/ui-shared/lib';
import { WORKFLOWS_PAGE_HREF } from '@/components/remote-control/sidebar-nav-actions';
import { WORKFLOWS_LIBRARY_HREF } from './web-workflows-paths';

/** Web has no schedules of its own yet: Runs and Library only. */
const WEB_WORKFLOWS_TABS: readonly WorkflowsTabId[] = [
  'workflows',
  'workflows-library',
];

const TAB_HREFS: Readonly<Partial<Record<WorkflowsTabId, string>>> = {
  workflows: WORKFLOWS_PAGE_HREF,
  'workflows-library': WORKFLOWS_LIBRARY_HREF,
};

/**
 * The web Workflows heading and its Runs | Library tabs (CAN-6341), the
 * shared tab bar desktop's page uses. Each tab is its own route.
 */
export function WebWorkflowsHeader({
  tab,
}: {
  readonly tab: WorkflowsTabId;
}): JSX.Element {
  const router = useRouter();
  return (
    <PageHeader
      inset="none"
      title={WORKFLOWS_PAGE_TITLE}
      description={WORKFLOWS_PAGE_DESCRIPTION}
      tabs={
        <WorkflowsTabBar
          value={tab}
          tabs={WEB_WORKFLOWS_TABS}
          onChange={(next): void => {
            const href = TAB_HREFS[next];
            if (next !== tab && href !== undefined) router.push(href);
          }}
        />
      }
    />
  );
}
