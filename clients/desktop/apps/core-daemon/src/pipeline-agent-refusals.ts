import type { NoAppRefusalCode } from './no-app-answers';

export const AGENT_STEPS_WITHOUT_APP = {
  harness: 'claude',
  os: 'linux',
  accountType: 'subscription',
} as const;

const DAEMON_AGENT_STEP_REFUSALS = {
  system_unsupported:
    'Without the desktop app, workflow steps that use a model run only on Linux. Open the desktop app, then run the workflow again.',
  launch_unsupported:
    'This run was started with settings that only the desktop app can use. Open the desktop app, then run the workflow again.',
  step_unsupported:
    'This workflow has a step that needs the desktop app. Open the desktop app, then run the workflow again.',
  agent_unsupported:
    "Without the desktop app, workflow steps run only on Claude's own models. Choose a Claude model for this step, or open the desktop app.",
  model_undecided:
    "This step's model isn't known before the workflow starts, so it needs the desktop app. Name a model in the step, or open the desktop app.",
  model_not_saved:
    "This step takes its model from an input, and inputs aren't saved with a run. Start the workflow again.",
  model_alias_unsupported:
    'This step uses a model alias, which needs the desktop app. Name a model in the step, or open the desktop app.',
  plugins_unsupported:
    'This workflow uses a plugin collection, which needs the desktop app. Open the desktop app, then run the workflow again.',
  account_variable_unsupported:
    'A variable set in the workflow or your shell changes which account or model Claude uses. Remove it, or open the desktop app.',
  step_variable_unsupported:
    'A variable set in the workflow or your shell changes how Claude runs. Remove it, or open the desktop app.',
  project_required:
    'Without the desktop app, workflow steps that use a model need a project. Choose a project for the workflow, then run it again.',
  organization_unsupported:
    "Without the desktop app, workflow steps that use a model can't run for an organization. Open the desktop app, then run the workflow again.",
  owner_unknown:
    "Couldn't tell who owns this work, so no model was used. Open the desktop app, then run the workflow again.",
  owner_unreadable:
    "Couldn't read who owns this work, so no model was used. Run the workflow again. If that doesn't help, open the desktop app.",
  owner_changed:
    'This work now belongs to someone else, so the workflow stopped. Start the workflow again for its new owner.',
  work_changed:
    'The agent or model of this step is not the one the workflow started with. Start the workflow again.',
  account_unreadable:
    "Couldn't confirm the cloud account on this computer, so no model was used. Run the workflow again. If that doesn't help, open the desktop app.",
  account_changed:
    'Another cloud account is now used on this computer, so the workflow stopped. Log in with the first account to go on, or start the workflow again.',
  payer_unsupported:
    "This work can't use the Claude login on this computer. Open the desktop app, then run the workflow again.",
  payer_unreadable:
    "Couldn't check who pays for this work, so no model was used. Run the workflow again.",
  payer_changed:
    'Claude is now logged in with another account, so the workflow stopped. Log in with the first account to go on, or start the workflow again.',
  sign_in_missing:
    "Claude isn't logged in on this computer. Log in to Claude as the user that runs the service, then run the workflow again.",
  sign_in_only_in_app:
    "The background service can't use the Claude login on this computer. Log in with a Claude subscription as the user that runs the service, then run the workflow again.",
  sign_in_unreadable:
    "Couldn't confirm the Claude login on this computer. Run the workflow again.",
  model_policy_blocked:
    "Your organization doesn't allow this model. Choose another model for the step, then run the workflow again.",
  model_policy_unreadable:
    "Couldn't read your organization's model rules, so no model was used. Run the workflow again. If that doesn't help, open the desktop app.",
  gateway_required:
    'This work must go through an AI gateway, which only the desktop app can use. Open the desktop app, then run the workflow again.',
  gateway_unreadable:
    "Couldn't read the AI gateway settings, so no model was used. Run the workflow again. If that doesn't help, open the desktop app.",
  shell_only_in_app:
    'The desktop app has used this server before, and only the app knows your shell settings. Open the desktop app, then run the workflow again.',
  shell_unreadable:
    "Couldn't tell whether the desktop app has used this server before, so your shell settings may be missing. Open the desktop app, then run the workflow again.",
  shell_unusable:
    "A shell setting on this computer is too long or has a character that isn't allowed. Correct it, restart the background service, then run the workflow again.",
  capabilities_unsupported:
    "The background service can't load every skill, plugin or MCP server chosen for this work. Open the desktop app, then run the workflow again.",
  capabilities_unreadable:
    "Couldn't read which skills and plugins are chosen for this work. Open the desktop app, then run the workflow again.",
  program_missing:
    'The background service is missing a program it needs for this step. Install the service again, then run the workflow again.',
  resources_missing:
    'The background service is missing files it needs for this step. Install the service again, then run the workflow again.',
} as const satisfies Readonly<Record<NoAppRefusalCode, string>> &
  Readonly<Record<string, string>>;

export type DaemonAgentStepRefusalCode =
  keyof typeof DAEMON_AGENT_STEP_REFUSALS;

export interface DaemonAgentStepRefusal {
  readonly kind: 'refused';
  readonly code: DaemonAgentStepRefusalCode;
  readonly reason: string;
  readonly step?: { readonly jobId: string; readonly stepIndex: number };
}

export class DaemonAgentStepRefusedError extends Error {
  declare readonly cause?: unknown;
  readonly refusal: DaemonAgentStepRefusal;

  constructor(
    code: DaemonAgentStepRefusalCode,
    detail: {
      readonly step?: DaemonAgentStepRefusal['step'];
      readonly variable?: string;
      readonly cause?: unknown;
    } = {},
  ) {
    const { variable } = detail;
    const reason =
      variable === undefined
        ? DAEMON_AGENT_STEP_REFUSALS[code]
        : `${DAEMON_AGENT_STEP_REFUSALS[code]} The variable is ${variable.slice(0, 200)}.`;
    super(reason);
    if (detail.cause !== undefined)
      Object.defineProperty(this, 'cause', {
        value: detail.cause,
        configurable: true,
        writable: true,
      });
    this.name = 'DaemonAgentStepRefusedError';
    this.refusal = {
      kind: 'refused',
      code,
      reason,
      ...(detail.step && { step: detail.step }),
    };
  }
}
