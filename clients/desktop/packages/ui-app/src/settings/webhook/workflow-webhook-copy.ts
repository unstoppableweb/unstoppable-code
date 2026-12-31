import type {
  WorkflowWebhookBindingState,
  WorkflowWebhookComputerRefusal,
} from '@canopy/protocol/settings/account-workflow-webhooks';
import type {
  WorkflowWebhookDestination,
  WorkflowWebhookPublishRefusal,
  WorkflowWebhookQueuePolicy,
  WorkflowWebhookRunState,
} from '@canopy/protocol/workflow-webhooks';

// Settings → Connections → Webhooks, and the workflow Library's Trigger tab:
// the copy the approved interactive UX reference (personal-webhook-ux.html,
// December 5, 2026) settled for message and workflow webhooks.

export const WEBHOOKS_SECTION_TITLE = 'Webhooks';

export const MESSAGE_WEBHOOKS_TITLE = 'Message webhooks';
export const MESSAGE_WEBHOOKS_TEXT =
  'Send messages to your agent and get a response';
export const WORKFLOW_WEBHOOKS_TITLE = 'Workflow webhooks';
export const WORKFLOW_WEBHOOKS_TEXT =
  'Run a workflow with your inputs and get results';
/** The Trigger tab's row, where the workflow is already chosen. */
export const WORKFLOW_WEBHOOKS_TRIGGER_TEXT =
  'Run this workflow with your inputs and get results';
export const WEBHOOK_ADD_LABEL = 'Add';
export const WEBHOOK_MANAGE_LABEL = 'Manage';
export const WORKFLOW_WEBHOOKS_EMPTY_TEXT = 'No webhooks yet.';

export const WORKFLOW_WEBHOOK_WIZARD_TITLE = 'Create workflow binding';
export const WORKFLOW_WEBHOOK_STEPS = [
  'Workflow',
  'Inputs & results',
  'Behavior',
  'Review',
] as const;

export function workflowWebhookStepTitle(
  step: number,
  workflowFixed: boolean,
): string {
  switch (step) {
    case 0:
      return workflowFixed ? 'Choose where it runs' : 'Choose the workflow';
    case 1:
      return 'Define inputs and results';
    case 2:
      return 'Set waiting behavior';
    default:
      return 'Review and enable';
  }
}

export const BINDING_NAME_LABEL = 'Binding name';
export const BINDING_NAME_HELP = 'Name it after the requests it will handle.';
export const COMPUTER_LABEL = 'Computer';
export const COMPUTER_HELP = 'Must be online to configure this binding.';
export const WORKFLOW_LABEL = 'Workflow';
export const WORKFLOW_HELP = 'Saved workflows with a Manual trigger.';
export const WORKFLOW_FIXED_HELP = "Selected from this workflow's Trigger tab.";
export const DESTINATION_LABEL = 'Run in';
export const PROJECT_LABEL = 'Project';
export const TASK_LABEL = 'Task';

export const INPUTS_TITLE = 'Inputs';
export const INPUTS_TEXT = 'Values come from the request or are fixed here.';
export const INPUTS_NONE_TEXT = 'This workflow has no inputs.';
export const INPUT_SOURCE_LABEL = 'Value comes from';
export const INPUT_SOURCE_REQUEST = 'Request';
export const INPUT_SOURCE_FIXED = 'Fixed value';
export const INPUT_SOURCE_DEFAULT = 'Default value';
export const INPUT_FIXED_HELP = 'Requests cannot override this value.';
export const INPUT_RETAINED_HELP =
  'Kept on the computer from the reviewed revision. Enter a value to replace it.';
export const RESULTS_TITLE = 'Results to return';
export const RESULTS_TEXT =
  'These selected results go to the caller and its optional callback.';
export const RESULTS_NONE_TEXT =
  'This workflow declares no job outputs, so requests return status only.';
export const RESULTS_MATRIX_TEXT =
  'Outputs of a matrix job have one value per variant and cannot be returned.';
export const RESULT_DECODE_LABEL = 'Return as';

export const BUSY_LABEL = 'When a run is already active';
export const BUSY_HELP = 'One request runs at a time for this binding.';
export const OFFLINE_LABEL = 'When the computer is offline';
export const DEADLINE_LABEL = 'Maximum time in queue';
export const DEADLINE_HELP =
  'Requests expire if they have not started by this deadline.';

export const CONSENT_LABEL =
  'Allow this binding to run the reviewed workflow automatically.';
export const CONSENT_HELP =
  'Requests use the selected inputs and destination. Any workflow approval prompts are still answered in the app.';
export const REVIEW_AGAIN_NOTE =
  "If this workflow changes, you'll review it again before new requests can run.";
export const ENABLE_LABEL = 'Enable binding';
export const ENABLING_LABEL = 'Enabling…';
export const CONTINUE_LABEL = 'Continue';
export const BACK_LABEL = 'Back';
export const CANCEL_LABEL = 'Cancel';
export const DONE_LABEL = 'Done';

export const ENABLED_TITLE = 'Workflow binding enabled';
export const ENABLED_TEXT = 'Connect your external tool to start using it.';
export const CREATE_TOKEN_TITLE = 'Create workflow token';
export const CREATE_TOKEN_SECTION = 'Create a token for your tool';
export const CREATE_TOKEN_TEXT =
  'Each token starts this binding and reads its own requests. You can revoke it from Manage.';
export const TOKEN_NAME_LABEL = 'Token name';
export const TOKEN_NAME_HELP =
  'Create separate tokens for tools you want to revoke independently.';
export const BACK_TO_SETTINGS_LABEL = 'Back to settings';
export const BACK_TO_WORKFLOW_LABEL = 'Back to workflow';

export const TOKEN_CREATED_TITLE = 'Token created';
export const TOKEN_CREATED_TEXT = "Copy it now. It won't be shown again.";
export const EXAMPLE_REQUEST_LABEL = 'Example request';
export const TOKEN_CREATED_CONTRACT =
  'Your tool receives a run ID immediately. Poll its status URL or receive signed lifecycle events at the callback URL.';

export const MANAGE_TITLE = 'Manage workflow webhook';
export const MANAGE_TOKENS_LABEL = 'Manage tokens';
export const DISABLE_LABEL = 'Disable binding';
export const DISABLING_LABEL = 'Disabling…';
export const REVIEW_AND_ENABLE_LABEL = 'Review and enable';
export const REVIEW_CHANGES_LABEL = 'Review workflow changes';
export const FINISH_SETUP_LABEL = 'Finish setup';
export const DISABLE_FOOTNOTE =
  'Disabling prevents pending work from starting. A run already in progress continues.';
export const RECENT_RUNS_TITLE = 'Recent requests';
export const OPEN_RUN_LABEL = 'Open run';

export const TOKENS_TITLE = 'Workflow tokens';
export const TOKENS_TEXT = 'Each token is restricted to this workflow binding.';
export const TOKENS_NONE_TEXT = 'No tokens yet.';
export const CREATE_TOKEN_LABEL = 'Create token';

export const CHANGES_TITLE = 'Review workflow changes';
export const CHANGES_TEXT =
  'New requests are paused until you approve the updated workflow.';
export const CHANGES_CONSENT =
  'Allow this binding to run the updated workflow automatically.';
export const APPROVE_REVISION_LABEL = 'Approve new revision';
export const CHANGES_PENDING_FACT =
  'Requests for the previous revision fail with a revision-change reason.';
export const CHANGES_RUNNING_FACT =
  'Continues using the revision it started with.';

export const DISABLE_TITLE = 'Disable this binding?';
export const DISABLE_TEXT =
  'New requests will be refused and pending requests will not start.';
export const DISABLE_DETAIL =
  'A workflow already running continues. You can manage it in Runs.';

export function bindingStateLabel(state: WorkflowWebhookBindingState): string {
  switch (state) {
    case 'pending':
      return 'Setup incomplete';
    case 'enabled':
      return 'Enabled';
    case 'needs_review':
      return 'Needs review';
    case 'disabled':
      return 'Disabled';
  }
}

export function bindingStateTone(
  state: WorkflowWebhookBindingState,
): 'success' | 'warning' | 'neutral' {
  switch (state) {
    case 'enabled':
      return 'success';
    case 'needs_review':
    case 'pending':
      return 'warning';
    case 'disabled':
      return 'neutral';
  }
}

export function bindingStateNote(state: WorkflowWebhookBindingState): string {
  switch (state) {
    case 'pending':
      return "Setup didn't finish. Finish it to record this binding on its computer.";
    case 'enabled':
      return 'Requests can run the reviewed workflow automatically.';
    case 'needs_review':
      return 'The workflow has changed. New requests cannot run until you review the new revision.';
    case 'disabled':
      return 'New requests are refused. Pending requests will not start.';
  }
}

export const NEEDS_REVIEW_LIST_NOTE =
  'The workflow changed. Review it before new requests can run.';

export function offlineListNote(
  offline: 'refuse' | 'wait',
  deadlineMs: number,
): string {
  return offline === 'wait'
    ? `This computer is offline. Requests wait up to ${deadlineText(deadlineMs)}.`
    : 'This computer is offline. New requests are refused until it reconnects.';
}

export function deadlineText(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  }
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}

export function busyText(busy: WorkflowWebhookQueuePolicy['busy']): string {
  return busy === 'queue' ? 'Wait in queue' : 'Refuse new requests';
}

export function offlineText(
  offline: WorkflowWebhookQueuePolicy['offline'],
): string {
  return offline === 'wait' ? 'Wait until reconnecting' : 'Refuse new requests';
}

export function behaviorSummary(policy: WorkflowWebhookQueuePolicy): string {
  const busy =
    policy.busy === 'queue'
      ? 'Wait for earlier work to finish.'
      : 'If work is active, return a busy error.';
  const offline =
    policy.offline === 'wait'
      ? `If the computer is offline, wait up to ${deadlineText(policy.deadlineMs)}.`
      : 'If the computer is offline, return an error.';
  return `${busy} ${offline}`;
}

export function destinationKindLabel(
  kind: WorkflowWebhookDestination['kind'],
): string {
  switch (kind) {
    case 'project':
      return 'Project folder';
    case 'task':
      return 'Existing task';
    case 'global':
      return 'No project';
  }
}

export function computerRefusalText(
  reason: WorkflowWebhookComputerRefusal,
): string {
  switch (reason) {
    case 'computer_not_paired':
      return "That computer isn't set up for agents anymore. Choose another.";
    case 'computer_offline':
      return 'That computer is offline. It must be online to configure a binding.';
    case 'computer_unsupported':
      return "That computer's app is too old for workflow webhooks. Update it, then try again.";
    case 'computer_unreachable':
      return "Couldn't reach that computer. Check that it's online and try again.";
    case 'not_available':
      return "Workflow webhooks aren't available for this account.";
  }
}

export function publishRefusalText(
  reason:
    | WorkflowWebhookPublishRefusal
    | WorkflowWebhookComputerRefusal
    | 'too_many_bindings'
    | 'binding_not_found'
    | 'binding_disabled'
    | 'publication_in_progress',
  message: string,
): string {
  switch (reason) {
    case 'workflow_missing':
      return 'That workflow is no longer saved on the computer.';
    case 'workflow_changed':
      return 'The workflow changed while you were reviewing it. Review the current version.';
    case 'workflow_ineligible':
    case 'destination_invalid':
    case 'inputs_invalid':
    case 'outputs_invalid':
      return message;
    case 'too_many_bindings':
      return 'You already have 50 workflow bindings. Remove one to add another.';
    case 'binding_not_found':
      return 'That binding no longer exists.';
    case 'binding_disabled':
      return 'The binding was turned off while this change was saving, so it stays off. Save again to turn it back on.';
    case 'publication_in_progress':
      return 'Another change to this binding is saving. Try again in a minute.';
    case 'publication_superseded':
      return 'A later change replaced this one. Review the binding again.';
    default:
      return computerRefusalText(reason);
  }
}

export const INELIGIBLE_TEXT: Readonly<Record<string, string>> = {
  no_manual_trigger:
    "This workflow has no Manual trigger, so a webhook can't start it.",
  invalid_definition: 'This workflow has errors. Fix them in its editor first.',
  unsaved: 'Save this workflow before adding a webhook.',
  shared_not_installed:
    'A shared workflow runs from a reviewed local copy. Install it first.',
  read_only: "This workflow can't be bound from here.",
};

export function runStateLabel(state: WorkflowWebhookRunState): string {
  switch (state) {
    case 'queued':
      return 'Queued';
    case 'starting':
      return 'Starting';
    case 'running':
      return 'Running';
    case 'needs_approval':
      return 'Needs approval';
    case 'waiting_for_input':
      return 'Waiting for input';
    case 'reconciling':
      return 'Reconnecting';
    case 'succeeded':
      return 'Succeeded';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
    case 'expired':
      return 'Expired';
  }
}

/** The shown-once dialog's example: the token and binding ID stay literal. */
export function workflowWebhookCurlExample(
  runsUrl: string,
  inputs: Readonly<Record<string, unknown>>,
): string {
  const body = JSON.stringify(
    { inputs, callbackUrl: 'https://automation.example/workflow-events' },
    null,
    2,
  );
  return [
    `curl -X POST ${runsUrl} \\`,
    '  -H "Authorization: Bearer cwh_…" \\',
    '  -H "Idempotency-Key: incident-4821" \\',
    '  -H "Content-Type: application/json" \\',
    `  -d '${body}'`,
  ].join('\n');
}

export function sampleInputValue(type: string, name: string): unknown {
  switch (type) {
    case 'number':
      return 1;
    case 'boolean':
      return true;
    case 'json':
      return {};
    default:
      return `example-${name}`;
  }
}
