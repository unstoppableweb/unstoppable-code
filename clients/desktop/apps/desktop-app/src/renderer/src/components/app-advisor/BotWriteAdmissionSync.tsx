import { useEffect } from 'react';
import { useSharedBotsSnapshot } from '@canopy/app-state/bots';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { activeBotProjectId } from '@/lib/bots/active-bot';
import { leaveOrchestratorPrimary } from '@/lib/bots/leave-orchestrator-primary';
import {
  applyBotWriteAdmission,
  botsExperimentOn,
  isCustomBotWriteAdmitted,
} from '@/stores/chat/bot-write-admission';
import {
  ensureLabsExperimentsSubscription,
  isLabsExperimentEnabled,
  useLabsExperimentsStore,
} from '@/stores/labsExperimentsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

/**
 * Keeps the Bot renderer's write guard on the registry this window reads
 * (BOTS-09). When the shown custom Bot stops being admitted (archived,
 * deleted, or Bots turned off), the renderer goes back to the default Bot
 * rather than keep a page it can no longer write for. A first read that has
 * not arrived yet leaves the page alone. When Bots turns off, the
 * Orchestrator page also leaves the Orchestrator's Primary chat.
 */
export function BotWriteAdmissionSync(): null {
  const snapshot = useSharedBotsSnapshot();
  // Only a ready Labs snapshot says Bots is off; one still loading does not.
  const botsOff = useLabsExperimentsStore(
    (state) =>
      state.snapshot?.ready === true &&
      !isLabsExperimentEnabled(state.snapshot, BOTS_EXPERIMENT_ID),
  );
  useEffect(() => {
    ensureLabsExperimentsSubscription();
  }, []);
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
  useEffect(() => {
    if (!botsOff) return;
    void leaveOrchestratorPrimary().catch((error: unknown) => {
      reportClientAppError(error);
    });
  }, [botsOff]);
  return null;
}
