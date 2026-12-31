import type { WorkflowRunStarter } from './workflow-run-model';

export type WorkflowRunInitiator =
  | { readonly kind: 'user' | 'hook' | 'portal' | 'automation' }
  | { readonly kind: 'app_advisor' | 'agent' }
  | {
      readonly kind: 'webhook';
      readonly bindingId: string;
      readonly runId: string;
      readonly bindingName?: string;
    };

export interface WorkflowRunStarterSource {
  readonly initiator?: WorkflowRunInitiator | null;
  readonly event?: string | null;
  readonly hook?: boolean;
  readonly automationsAreScheduled?: boolean;
}

export function workflowRunStarterOf({
  initiator,
  event,
  hook = false,
  automationsAreScheduled = false,
}: WorkflowRunStarterSource): WorkflowRunStarter {
  if (hook || initiator?.kind === 'hook') return 'hook';
  switch (event) {
    case 'plan_ready':
      return 'plan-approved';
    case 'task_ready':
      return 'task-ready';
    case 'workflow':
      return 'workflow';
    default:
      break;
  }
  switch (initiator?.kind) {
    case 'portal':
      return 'remote-control';
    case 'app_advisor':
      return 'app-advisor';
    case 'agent':
      return 'chat';
    case 'webhook':
      return 'webhook';
    case 'automation':
      return automationsAreScheduled ? 'schedule' : 'automation';
    default:
      return 'manual';
  }
}
