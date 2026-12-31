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
  threadUpdatesSupported(): boolean;
}

const DEFAULT_DEPS: SlackTurnGuidanceDeps = {
  flagEnabled: () =>
    getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests.key,
    ),
  isSlackChat: isSlackConversationsChat,
  threadUpdatesSupported: slackThreadUpdatesSupported,
};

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
