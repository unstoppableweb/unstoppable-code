import {
  formatPageUnavailableMessage,
  getPageAvailability,
} from '@/lib/navigation/page-availability';
import { useNavigationStore } from '@/stores/navigationStore';

export function requestAgentEditor(agentId: string): void {
  const availability = getPageAvailability('plugins');
  if (!availability.available) {
    throw new Error(formatPageUnavailableMessage(availability));
  }
  useNavigationStore.getState().openAgentReveal({ agentId, mode: 'edit' });
}
