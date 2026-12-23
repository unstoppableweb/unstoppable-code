import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { getFeatureFlagService } from '../feature-flags';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isSlackConversationsChat } from '../remote-control/host/hosted-orchestrator-desktop';
import { slackThreadUpdatesSupported } from './slack-thread-updates';
import { orchestratorPrompts } from './system-prompt-lazy';

export interface SlackTurnGuidanceDeps {
  flagEnabled(): boolean;
  isSlackChat(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): Promise<boolean>;
  /**
   * The web has said it takes thread-update wakes (slack work tracking), so
   * the tracking guidance's status markers reach a worker that reads them.
   */
  threadUpdatesSupported(): boolean;
}

const DEFAULT_DEPS: SlackTurnGuidanceDeps = {
  // A synchronous in-memory read. The person's Slack requests preference is
  // deliberately not checked: a turn queued just before they turn it off
  // still gets the guidance.
  flagEnabled: () =>
    getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests.key,
    ),
  isSlackChat: isSlackConversationsChat,
  threadUpdatesSupported: slackThreadUpdatesSupported,
};

/**
 * The Slack-turn guidance for a turn in a Slack tab (CAN-7608): the
 * Orchestrator's, or a custom Bot's own Slack conversation (CAN-9804), or
 * null: the tracking text once the web has said it supports updates,
 * today's text otherwise. The tab check runs only with the flag on.
 * Fail-open: a read failure logs a warning and leaves the guidance out,
 * never failing the turn.
 */
export async function slackTurnGuidanceFor(
  projectId: string,
  worktreeId: string,
  chatId: string,
  deps: SlackTurnGuidanceDeps = DEFAULT_DEPS,
): Promise<string | null> {
  try {
    if (!deps.flagEnabled()) return null;
    if (!(await deps.isSlackChat(projectId, worktreeId, chatId))) return null;
    return deps.threadUpdatesSupported()
      ? orchestratorPrompts().SLACK_TRACKING_TURN_GUIDANCE
      : orchestratorPrompts().SLACK_TURN_GUIDANCE;
  } catch (error) {
    logMainProcessWarn('Slack turn guidance check failed', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return null;
  }
}
