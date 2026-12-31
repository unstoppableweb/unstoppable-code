import { builtinActionId } from './step-catalog';

export type WorkflowSetupLayout = 'ask-an-agent' | 'start-chat' | 'action-form';

const SETUP_LAYOUTS: ReadonlyMap<string, WorkflowSetupLayout> = new Map([
  ['agent-prompt', 'ask-an-agent'],
  ['send-agent-message', 'start-chat'],
  ['quality-gate', 'action-form'],
  ['github-create-pr', 'action-form'],
  ['http-request', 'action-form'],
  ['request-input', 'action-form'],
  ['run-pipeline', 'action-form'],
]);

export function workflowSetupLayout(
  uses: string | undefined,
): WorkflowSetupLayout | null {
  if (uses === undefined) return null;
  const action = builtinActionId(uses);
  return action === null ? null : (SETUP_LAYOUTS.get(action) ?? null);
}
