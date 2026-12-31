import { useNavigationStore } from '@/stores/navigationStore';

export function openOrchestratorWorkflowDraft(botId: string): void {
  const navigation = useNavigationStore.getState();
  navigation.closeSettings();
  navigation.openAutomationDraft({ botId });
}
