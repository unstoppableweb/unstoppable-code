export type WorkflowsTabId =
  | 'workflows'
  | 'workflows-schedule'
  | 'workflows-library';

export const WORKFLOWS_TABS: readonly WorkflowsTabId[] = [
  'workflows',
  'workflows-schedule',
  'workflows-library',
];

export const WORKFLOWS_TAB_LABELS: Readonly<Record<WorkflowsTabId, string>> = {
  workflows: 'Runs',
  'workflows-schedule': 'Schedule',
  'workflows-library': 'Library',
};
