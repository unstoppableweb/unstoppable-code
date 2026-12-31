import { EMPTY_WORKFLOW_RUN_FILTERS } from '@canopy/ui-app/workflows';
import { useNavigationStore } from '@/stores/navigationStore';
import { useWorkflowsViewStore } from '@/stores/workflowsViewStore';

export function openPipelineRuns(name: string): void {
  const view = useWorkflowsViewStore.getState();
  view.setRunsScrollTop(0);
  view.setRunsQuery(name);
  view.setRunsFilters({ ...EMPTY_WORKFLOW_RUN_FILTERS, kind: 'pipeline' });
  useNavigationStore.getState().navigate('workflows');
}
