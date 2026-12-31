import type { SlackLinkAttentionReason } from '@canopy/protocol/settings/account-slack-link';
import { messagingThisComputerSetupFailedText } from '../messaging/this-computer-setup';
import type {
  SlackConnectThisComputerRefusal,
  SlackLinkStartRefusal,
} from './slack-settings-host';

export const SLACK_MENTION = '@unstoppable';

export const SLACK_CARD_TITLE = 'Slack';

export const SLACK_UNAVAILABLE_TEXT =
  "Slack isn't available for this account yet.";

export const SLACK_NOT_OFFERED_NEXT_STEP_TEXT =
  'You can still give your agents work by starting a task here.';

export function slackConnectRowText(thisComputer: boolean): string {
  return `Mention ${SLACK_MENTION} to start work on ${thisComputer ? 'this computer' : 'your computer'}`;
}

export const SLACK_ANOTHER_WORKSPACE_TITLE = 'Another Slack workspace';
export const SLACK_ANOTHER_WORKSPACE_TEXT =
  "Add a workspace you're a member of";

export const SLACK_CONNECT_DIALOG_TITLE = 'Connect Slack';

export function slackLinkTitle(workspace: string): string {
  return `${workspace} · ${SLACK_CARD_TITLE}`;
}

export const SLACK_ADD_TO_SLACK_LABEL = 'Add to Slack';

export const SLACK_CONSENT_THIS_COMPUTER = 'this computer';
export const SLACK_CONSENT_UNPICKED = 'the computer you choose';

export function slackConsentText(where: string): string {
  return `When you mention ${SLACK_MENTION} in Slack, your agents on ${where} can start work. Only your own posts can start work.`;
}

export function slackNewWorkspaceText(appName: string): string {
  return `Is your workspace new to ${appName}?`;
}

export const SLACK_ADD_FIRST_LINK_LABEL = 'Add it to Slack first.';

export const SLACK_CONNECTED_ANNOUNCEMENT = 'Slack is connected.';

export const SLACK_UNNAMED_WORKSPACE_LABEL = 'Slack workspace';

export const SLACK_UNNAMED_WORKSPACE_PHRASE = 'this Slack workspace';

export function slackActiveLinkText(computerName: string | null): string {
  const where = computerName === null ? 'this computer' : computerName;
  return `Starts work on ${where}`;
}

export function slackOfflineLinkText(
  computerName: string,
  appName: string,
  canChange: boolean,
): string {
  const fix = canChange
    ? 'or change computer'
    : 'or on another computer to move Slack there';
  return `${computerName} is offline, so your mentions can't start work. Open ${appName} on it, ${fix}.`;
}

export const SLACK_UNPAIRED_CHANGE_TEXT =
  'Its computer is no longer paired for agents. Change computer to keep using Slack.';

export const SLACK_CHANGE_COMPUTER_LABEL = 'Change computer';
export const SLACK_USE_THIS_COMPUTER_LABEL = 'Use this computer';

export function slackMoveRefusalText(
  reason: 'computer_not_paired' | 'failed',
): string {
  return reason === 'computer_not_paired'
    ? 'That computer is no longer paired for agents. Pick another or pair it again.'
    : "Couldn't change computer. Try again.";
}

export function slackMovedElsewhereText(
  computerName: string,
  appName: string,
): string {
  return `Mentions now start work on ${computerName}. If it isn't listening for Slack yet, open ${appName} on it and select Turn on.`;
}

export function slackAttentionText(
  reason: SlackLinkAttentionReason | null,
  appName: string,
): string {
  switch (reason) {
    case 'not_installed':
      return `${appName} is no longer in this Slack workspace. Add it again (a Slack admin may need to approve it), then connect again.`;
    case 'desktop_unpaired':
      return 'Its computer is no longer paired for agents. Connect again to pair it.';
    case 'account_inactive':
      return "Your account can't take Slack requests right now.";
    case 'not_enabled':
      return SLACK_UNAVAILABLE_TEXT;
    case 'connection_invalid':
    case 'client_disabled':
    case null:
      return 'This connection stopped working. Connect again to fix it.';
  }
}

export function slackShortStateText(
  state:
    | { readonly kind: 'offline'; readonly computerName: string }
    | {
        readonly kind: 'attention';
        readonly reason: SlackLinkAttentionReason | null;
      },
  appName: string,
): string {
  if (state.kind === 'offline')
    return `${state.computerName} is offline, so your mentions can't start work`;
  switch (state.reason) {
    case 'not_installed':
      return `${appName} is no longer in this Slack workspace`;
    case 'desktop_unpaired':
      return 'Its computer is no longer paired for agents';
    case 'account_inactive':
      return "Your account can't take Slack requests right now";
    case 'not_enabled':
      return SLACK_UNAVAILABLE_TEXT;
    case 'connection_invalid':
    case 'client_disabled':
    case null:
      return 'This connection stopped working';
  }
}

export const SLACK_CALLBACK_OUTCOMES = [
  'linked',
  'cancelled',
  'not_installed',
  'failed',
  'expired',
  'unavailable',
  'forwarded_workspace',
  'computer_not_paired',
  'too_many_attempts',
] as const;
export type SlackCallbackOutcome = (typeof SLACK_CALLBACK_OUTCOMES)[number];

export function isSlackCallbackOutcome(
  value: string | null,
): value is SlackCallbackOutcome {
  return SLACK_CALLBACK_OUTCOMES.some((outcome) => outcome === value);
}

export type SlackCallbackNoticeOutcome = Exclude<
  SlackCallbackOutcome,
  'linked'
>;

export function slackCallbackOutcomeText(
  outcome: SlackCallbackNoticeOutcome,
  appName: string,
): string {
  switch (outcome) {
    case 'cancelled':
      return 'Slack login was cancelled.';
    case 'not_installed':
      return `Add ${appName} to your Slack workspace first. A Slack admin may need to approve it. Then connect again.`;
    case 'failed':
      return "Couldn't connect Slack. Try again.";
    case 'expired':
      return 'The Slack login took too long. Try again.';
    case 'unavailable':
      return SLACK_UNAVAILABLE_TEXT;
    case 'forwarded_workspace':
      return 'This Slack workspace connects to staging. Connect Slack from staging instead.';
    case 'computer_not_paired':
    case 'too_many_attempts':
      return slackStartRefusalText(outcome);
  }
}

export function slackStartRefusalText(
  reason: Exclude<SlackLinkStartRefusal, 'intent_invalid'>,
): string {
  switch (reason) {
    case 'unavailable':
      return SLACK_UNAVAILABLE_TEXT;
    case 'computer_not_paired':
      return 'That computer is no longer paired for agents. Pick another or pair it again.';
    case 'too_many_attempts':
      return 'Too many unfinished Slack connections. Wait a few minutes and try again.';
    case 'failed':
      return "Couldn't start Slack login. Try again.";
  }
}

export function slackConnectRefusalText(
  reason: SlackConnectThisComputerRefusal,
  appName: string,
): string {
  switch (reason) {
    case 'identity_changed':
      return 'Your account changed while connecting. Try again.';
    case 'too_many_attempts':
      return 'Too many unfinished Slack connections. Wait a few minutes and try again.';
    case 'browser_failed':
      return "Couldn't open your browser. Try again.";
    default:
      return messagingThisComputerSetupFailedText(reason, 'slack', appName);
  }
}

export const SLACK_CONNECT_UNFINISHED_TITLE = "Connecting didn't finish.";
export const SLACK_CONTINUE_IN_BROWSER_TEXT =
  'Finish logging in with Slack in your browser.';

export const SLACK_AGENT_CONNECTED_TEXT = 'Connected';
export const SLACK_AGENT_LOAD_FAILED_TEXT =
  "Couldn't load your Slack connection";

export const SLACK_AGENT_NOT_CONNECTED_TEXT = 'Not connected';

export function slackAgentNotListeningText(computerName: string): string {
  return `${computerName} isn't listening for Slack messages`;
}
