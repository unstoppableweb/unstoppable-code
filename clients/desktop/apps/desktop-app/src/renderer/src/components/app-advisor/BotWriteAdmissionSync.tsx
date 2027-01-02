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
import { useLabsExperimentKnownOff } from '@/stores/labsExperimentsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

export function BotWriteAdmissionSync(): null {
  const snapshot = useSharedBotsSnapshot();
  const botsOff = useLabsExperimentKnownOff(BOTS_EXPERIMENT_ID);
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
