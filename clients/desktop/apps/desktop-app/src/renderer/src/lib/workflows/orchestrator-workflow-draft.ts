import { useNavigationStore } from '@/stores/navigationStore';

/**
 * Opens the new-workflow draft for a Bot that New workflow in the
 * Orchestrator window's Workflows panel asked for (CAN-7371). Settings
 * covers the shell, so the draft would open behind it: close it first, as
 * other routes that open a page from elsewhere do.
 */
export function openOrchestratorWorkflowDraft(botId: string): void {
  const navigation = useNavigationStore.getState();
  navigation.closeSettings();
  navigation.openAutomationDraft({ botId });
}
