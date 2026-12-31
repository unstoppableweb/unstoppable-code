import { Suspense, useEffect, useMemo, useRef, type JSX } from 'react';
import { LoadingRegion } from '@canopy/ui-shared/components';
import { loadOnOpen } from '@/lib/load-on-open';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { PipelinesPageProps } from './PipelinesPage';
import type { WorkflowsTabId } from '@canopy/ui-shared/lib';
import {
  scrollSectionToTop,
  useSidebarSectionRoot,
} from '@canopy/ui-app/sidebar';
import {
  AUTOMATIONS_OPEN_TAB_EVENT,
  isLegacyAutomationsTab,
  openLegacyAutomationsTab,
} from '@/lib/navigation/workflows-navigation';
import {
  desktopSectionRoot,
  useNavigationStore,
} from '@/stores/navigationStore';
import { WorkflowsTabContext } from '../workflows/workflowsTabContext';

const PipelinesPage = loadOnOpen<PipelinesPageProps>(() =>
  import('./PipelinesPage').then((m) => m.PipelinesPage),
);

const AutomationsPage = loadOnOpen(() =>
  import('./AutomationsPage').then((m) => m.AutomationsPage),
);

const WorkflowsTabs = loadOnOpen(() =>
  import('../workflows/WorkflowsTabs').then((m) => m.WorkflowsTabs),
);

const WorkflowEditHost = loadOnOpen(() =>
  import('../workflows/edit/WorkflowEditHost').then((m) => m.WorkflowEditHost),
);

const partLoading = <LoadingRegion layout="fill" delayMs={100} />;

export interface WorkflowsPageProps {
  readonly tab: WorkflowsTabId;
}

export function WorkflowsPage({ tab }: WorkflowsPageProps): JSX.Element {
  const workflowEdit = useNavigationStore((state) => state.workflowEdit);
  const keyboardTarget = useRef<WorkflowsTabId | null>(null);
  const tabContext = useMemo(() => ({ tab, keyboardTarget }), [tab]);
  const pageRef = useRef<HTMLDivElement>(null);
  useSidebarSectionRoot(
    desktopSectionRoot,
    tab === 'workflows' && workflowEdit === undefined,
    (): void => scrollSectionToTop(pageRef.current),
  );
  useEffect(() => {
    if (keyboardTarget.current !== null && keyboardTarget.current !== tab) {
      keyboardTarget.current = null;
    }
  }, [tab]);
  useEffect(() => {
    for (const part of [PipelinesPage, AutomationsPage, WorkflowsTabs]) {
      void part.load().catch(reportClientAppError);
    }
  }, []);
  useEffect(() => {
    const listener = (event: Event): void => {
      if (!(event instanceof CustomEvent)) return;
      const detail: unknown = event.detail;
      if (typeof detail !== 'object' || detail === null) return;
      const requested: unknown = Reflect.get(detail, 'tab');
      if (isLegacyAutomationsTab(requested)) {
        openLegacyAutomationsTab(requested);
      }
    };
    window.addEventListener(AUTOMATIONS_OPEN_TAB_EVENT, listener);
    return (): void => {
      window.removeEventListener(AUTOMATIONS_OPEN_TAB_EVENT, listener);
    };
  }, []);

  return (
    <WorkflowsTabContext.Provider value={tabContext}>
      <div ref={pageRef} className="h-full w-full" data-testid="page-workflows">
        <Suspense fallback={null}>
          <PipelinesPage
            fallback={partLoading}
            renderList={(pipelines) => (
              <AutomationsPage
                fallback={partLoading}
                renderBody={(automations) =>
                  workflowEdit ? (
                    <WorkflowEditHost
                      fallback={partLoading}
                      target={workflowEdit}
                      pipelines={pipelines}
                      automations={automations}
                    />
                  ) : (
                    <WorkflowsTabs
                      fallback={partLoading}
                      tab={tab}
                      pipelines={pipelines}
                      automations={automations}
                    />
                  )
                }
              />
            )}
          />
        </Suspense>
      </div>
    </WorkflowsTabContext.Provider>
  );
}
