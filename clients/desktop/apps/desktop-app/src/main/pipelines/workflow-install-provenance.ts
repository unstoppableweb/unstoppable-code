import { AsyncLocalStorage } from 'node:async_hooks';
import {
  workflowProvenanceEvent,
  type WorkflowProvenanceAuthor,
  type WorkflowProvenanceEvent,
} from '@canopy/protocol/pipelines';

const installAuthor = new AsyncLocalStorage<WorkflowProvenanceAuthor>();

export const HOST_WORKFLOW_INSTALL_AUTHOR: WorkflowProvenanceAuthor = {
  actor: { kind: 'system', reason: 'install' },
  via: 'desktop',
};

export function withWorkflowInstallAuthor<T>(
  author: WorkflowProvenanceAuthor,
  run: () => T,
): T {
  return installAuthor.run(author, run);
}

export function workflowInstallEvent(
  created: boolean,
  at: string,
): WorkflowProvenanceEvent {
  return workflowProvenanceEvent(
    created ? 'created' : 'edited',
    installAuthor.getStore() ?? HOST_WORKFLOW_INSTALL_AUTHOR,
    { at },
  );
}
