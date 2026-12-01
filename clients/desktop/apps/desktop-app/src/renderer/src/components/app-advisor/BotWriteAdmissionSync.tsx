import { useEffect } from 'react';
import { useSharedBotsSnapshot } from '@canopy/app-state/bots';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { activeBotProjectId } from '@/lib/bots/active-bot';
import {
  applyBotWriteAdmission,
  botsExperimentOn,
  isCustomBotWriteAdmitted,
} from '@/stores/chat/bot-write-admission';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

/**
 * Keeps the Bot renderer's write guard on the registry this window reads
 * (BOTS-09). When the shown custom Bot stops being admitted (archived,
 * deleted, or Bots turned off), the renderer goes back to the default Bot
 * rather than keep a page it can no longer write for. A first read that has
 * not arrived yet leaves the page alone.
 */
export function BotWriteAdmissionSync(): null {
  const snapshot = useSharedBotsSnapshot();
  useEffect(() => {
    applyBotWriteAdmission(snapshot);
    const projectId = activeBotProjectId();
    if (
      projectId === APP_ADVISOR_PROJECT_ID ||
      isCustomBotWriteAdmitted(projectId) ||
      (snapshot.status !== 'ready' && botsExperimentOn())
    )
      return;
    void useStandaloneChatStore
      .getState()
      .initializeScoped(APP_ADVISOR_PROJECT_ID)
      .catch((error: unknown) => {
        reportClientAppError(error);
      });
  }, [snapshot]);
  return null;
}
