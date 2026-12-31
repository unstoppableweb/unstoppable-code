export type WorkflowKind = 'automation' | 'pipeline' | 'watcher';

export const WORKFLOW_ITEM_LABEL = 'Workflow';

export const WORKFLOW_ITEM_LABEL_PLURAL = 'Workflows';

export const WORKFLOW_KIND_LABELS: Readonly<Record<WorkflowKind, string>> = {
  automation: 'Scheduled',
  pipeline: 'On demand',
  watcher: 'Watcher',
};

export const SCHEDULED_WORKFLOW_ITEM_LABEL = `${WORKFLOW_KIND_LABELS.automation} ${WORKFLOW_ITEM_LABEL.toLowerCase()}`;

export const WORKFLOW_TYPE_TAB_LABELS: Readonly<
  Record<Exclude<WorkflowKind, 'watcher'>, string>
> = {
  pipeline: 'Workflows',
  automation: 'Scheduled workflows',
};

const WORKFLOW_SEARCH_ALIASES: Readonly<
  Record<Exclude<WorkflowKind, 'watcher'>, string>
> = {
  pipeline: 'pipeline',
  automation: 'automation',
};

export function workflowSearchAlias(kind: string): string | undefined {
  return kind === 'pipeline' || kind === 'automation'
    ? WORKFLOW_SEARCH_ALIASES[kind]
    : undefined;
}
