import { builtinActionId } from './step-catalog';

/**
 * The Setup layouts the Designer's details panel draws, by the bundled
 * action a step runs (CAN-7836, decision 1). A step whose action has none
 * shows today's key/value editor.
 */
export type WorkflowSetupLayout = 'ask-an-agent' | 'start-chat' | 'action-form';

const SETUP_LAYOUTS: ReadonlyMap<string, WorkflowSetupLayout> = new Map([
  ['agent-prompt', 'ask-an-agent'],
  ['send-agent-message', 'start-chat'],
  // Plain-value inputs, drawn from the action's spec (phase 05).
  ['quality-gate', 'action-form'],
  ['github-create-pr', 'action-form'],
  ['http-request', 'action-form'],
  // Phase 05b: Ask for input's fields as rows, and Run another workflow's
  // picker and typed inputs (the host fills in its workflows).
  ['request-input', 'action-form'],
  ['run-pipeline', 'action-form'],
]);

/** The Setup layout for a step's `uses`, or null for the fallback editor. */
export function workflowSetupLayout(
  uses: string | undefined,
): WorkflowSetupLayout | null {
  if (uses === undefined) return null;
  const action = builtinActionId(uses);
  return action === null ? null : (SETUP_LAYOUTS.get(action) ?? null);
}
