import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { findWorkerRoot } from '../agent-runs/turn-runs';
import { errorCategory } from '../lib/error-category';
import { logMainProcessWarn } from '../lib/main-process-logging';

async function prepareInDaemon(botId: BotId): Promise<void> {
  if (botId === APP_ADVISOR_BOT_ID) {
    const { scaffoldAppAdvisorHomeInDaemon } =
      await import('../lib/daemon-app-advisor-route');
    return scaffoldAppAdvisorHomeInDaemon();
  }
  const { getDaemonPipelineOwnerClient } =
    await import('../canopy-runtime/electron-daemon-owner');
  const client = await getDaemonPipelineOwnerClient();
  await client.instruction('core.bots.home.prepare', { botId });
}

export const findPreparedBotTurnRoot: typeof findWorkerRoot = async (
  scope,
  ...rest
) => {
  const botId = botIdForProjectId(scope.workspaceId);
  if (botId !== null)
    await prepareInDaemon(botId).catch((error: unknown) => {
      logMainProcessWarn("[bots] A Bot's home could not be prepared", {
        error: errorCategory(error),
      });
    });
  return findWorkerRoot(scope, ...rest);
};
