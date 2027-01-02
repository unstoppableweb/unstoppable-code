import type { HostedSlackThreadSource } from '@canopy/protocol/remote-control/channels';
import type { ProjectDiscoveryCaller } from '../../project-discovery';
import { logMainProcessWarn } from '../../lib/main-process-logging';
import {
  slackSourceBotId,
  type SlackThreadSourceState,
} from './slack-agent-thread-note';

export async function readSlackThreadSourceState(
  source: HostedSlackThreadSource,
  chatId: string,
): Promise<SlackThreadSourceState> {
  const [{ DiscoveryError }, { resolveAuthorizedChatRead }, bots] =
    await Promise.all([
      import('../../project-discovery/errors'),
      import('../../project-discovery/chat-target'),
      import('../../project-discovery/bots/target'),
    ]);
  const caller: ProjectDiscoveryCaller = { kind: 'app_advisor', chatId };
  const botId = slackSourceBotId(source.projectId);
  try {
    if (botId === null)
      await resolveAuthorizedChatRead(
        {
          projectId: source.projectId,
          taskId: source.worktreeId,
          chatId: source.chatId,
        },
        caller,
      );
    else {
      const { context } = await bots.resolveBotReadBinding(
        {
          type: 'bots.get_last_user_message',
          botId,
          taskId: source.worktreeId,
          chatId: source.chatId,
        },
        caller,
      );
      if (context.address.chatId !== source.chatId) return 'gone';
    }
    return 'available';
  } catch (error) {
    if (
      error instanceof DiscoveryError &&
      (error.code === 'not_found' || error.code === 'unknown_bot')
    )
      return 'gone';
    logMainProcessWarn('Slack thread source check failed', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return 'unconfirmed';
  }
}
